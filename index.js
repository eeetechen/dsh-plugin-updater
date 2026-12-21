/**
 * @eeetechen12138/dsh-plugin-updater — Host half.
 *
 * Keeps every other installed bundle at its newest registry version:
 *
 * - A timer fires every `intervalMinutes` (default 30).
 * - On every trigger the previous pending hooks and their listening state are
 *   cleared first (the "retract all hooks" step), then the host is inspected
 *   for running agents. While any agent is running, the run is deferred and
 *   one hook is attached per running session; when every hooked session has
 *   finished (and no new one started), the update run starts by itself.
 * - When no session runs, the web UI watermark is shown ("updating plugins…")
 *   and the update pass begins immediately.
 * - Every pass updates registry-installed third-party bundles to the newest
 *   version the running DSH accepts — including prereleases and releases
 *   younger than pnpm's 24-hour fresh-release window (`minimumReleaseAge`
 *   is set to 0 only for the duration of each pnpm run and restored after;
 *   each freshly updated `name@version` is then recorded in the profile's
 *   `minimumReleaseAgeExclude`, so later ordinary plugin operations still
 *   pass pnpm's lockfile policy check).
 * - When the pass ends, the watermark is cleared. A bundle whose new version
 *   needs a restart keeps a visible reminder in the UI until the next
 *   restart; the reminder is memory-only, so a restart clears it naturally.
 *
 * The plugin never updates itself (its own files are executing) and never
 * touches official, linked, or management bundles.
 */

/** Extract the inner ChangeResult from an update answer, in-process or Remote. */
export function extractChange(update) {
  if (update === null || typeof update !== 'object') return {}
  // Remote answer: { ok: true, value: PluginUpdateResult } | { ok: false, error }
  if ('ok' in update) {
    if (update.ok !== true) return { changed: false, application: 'failed', error: update.error }
    const inner = update.value
    if (inner !== null && typeof inner === 'object' && 'result' in inner) return inner.result ?? {}
    return inner ?? {}
  }
  // In-process PluginUpdateResult: { from, to, step, result, restore? }
  if ('result' in update) return update.result ?? {}
  return update
}

/** Extract a listVersions answer, in-process or Remote. */
export function extractListed(list) {
  if (list !== null && typeof list === 'object' && 'ok' in list) {
    if (list.ok !== true) return { status: 'refused', problem: 'unknown', reason: list.error?.message ?? 'unavailable', attempts: [] }
    return list.value ?? { status: 'refused', problem: 'unknown', reason: 'unavailable', attempts: [] }
  }
  return list
}

/** Extract a listBundles answer, in-process or Remote. */
export function extractBundles(listed) {
  if (listed !== null && typeof listed === 'object' && 'ok' in listed) {
    return listed.ok ? (Array.isArray(listed.value) ? listed.value : []) : []
  }
  return Array.isArray(listed) ? listed : []
}

/** Services used directly at apply time: timer helpers, and webServer (injected below). */
export const inject = ['profileContext', 'timer']

import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

/**
 * No Config export: the row's config is read as-is and defaults are applied
 * in code. A `link:` installation keeps this directory outside the profile's
 * dependency graph, so a static `@deepseek-ai/schemastery` import would fail
 * to resolve at load; the loader simply skips validation without Config.
 */

const SELF_NAME = '@eeetechen12138/dsh-plugin-updater'
const STATE_ROUTE = '/plugin-updater/state'
const MIN_INTERVAL_MINUTES = 5
const MAX_INTERVAL_MINUTES = 24 * 60

/** Apply defaults to a raw row config. */
function resolveConfig(config) {
  const source = config !== null && typeof config === 'object' ? config : {}
  return {
    intervalMinutes: numberOr(source.intervalMinutes, 30),
    releaseAgeBypass: source.releaseAgeBypass !== false,
    includePrereleases: source.includePrereleases !== false,
    updateSelf: source.updateSelf === true,
  }
}

function numberOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** Async pause; retried updates back off while a recomposition settles. */
function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * The whole state machine. Kept as one object so the /state route can publish
 * a consistent snapshot and the client can render it without any protocol.
 */
export class Updater {
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    this.intervalMinutes = Math.min(
      Math.max(Math.round(config.intervalMinutes ?? 30), MIN_INTERVAL_MINUTES),
      MAX_INTERVAL_MINUTES,
    )
    /** 'idle' | 'waiting' | 'running' — the pass-level phase shown by the watermark. */
    this.phase = 'idle'
    /** Why the current phase is what it is, for the watermark subtitle. */
    this.detail = ''
    /** Session ids this pass is hooked on, as `Map<id, 'waiting'|'done'>`. */
    this.hooks = new Map()
    /** Result rows of the last finished pass. */
    this.last = []
    /** Packages the current/last pass decided need a restart, for the reminder. */
    this.restartRequired = []
    /** When the current pass started (epoch ms), 0 when idle/waiting. */
    this.startedAt = 0
    /** Update pass generation counter; a trigger invalidates the previous pass. */
    this.generation = 0
    /** Whether a trigger is scheduled to run once all hooks resolve. */
    this.pending = false
    /** Whether a pass is executing right now (guards re-entry). */
    this.running = false
    /** AbortController for the running pass, disposed with the plugin. */
    this.abort = new AbortController()
    this.ctx.effect(() => () => this.abort.abort(), 'plugin-updater: pass abort')
    /** Hook disposer re-registered per pass; kept so a new pass can retract it. */
    this.statusDisposer = null
    /** Whether the plugin-lifetime effect for the hook listener is registered. */
    this.ownedStatusListener = false
  }

  /** Snapshot published to the client; JSON-safe only. */
  snapshot() {
    return {
      phase: this.phase,
      detail: this.detail,
      hooks: [...this.hooks.entries()].map(([id, state]) => ({ id, state })),
      waitingFor: [...this.hooks.entries()].filter(([, state]) => state === 'waiting').length,
      last: this.last,
      restartRequired: this.restartRequired,
      startedAt: this.startedAt,
      intervalMinutes: this.intervalMinutes,
      at: Date.now(),
    }
  }

  /** Agents service, or undefined when the host exposes none. */
  agents() {
    try {
      return this.ctx.get('agents')
    } catch {
      return undefined
    }
  }

  /** The plugin-manager service, or undefined on a host that manages no profile. */
  manager() {
    try {
      return this.ctx.get('pluginManager')
    } catch {
      return undefined
    }
  }

  /** profileContext, or undefined outside a dsh-launched profile. */
  profile() {
    try {
      return this.ctx.get('profileContext')
    } catch {
      return undefined
    }
  }

  /** Ids of the currently running agents, [] when unavailable. */
  runningAgentIds() {
    const service = this.agents()
    if (service === undefined) return []
    try {
      const list = service.list()
      if (!Array.isArray(list)) return []
      return list
        .filter(agent => agent !== null && typeof agent === 'object' && agent.status === 'running')
        .map(agent => (typeof agent.id === 'string' && agent.id !== '' ? agent.id : ''))
        .filter(id => id !== '')
    } catch {
      return []
    }
  }

  /**
   * The trigger: called by the interval timer. Retracts the previous hooks
   * and their listening state first, then either starts the pass or hooks the
   * currently running sessions.
   */
  trigger(source) {
    if (this.running) return
    this.retractHooks()
    this.generation += 1
    this.pending = true
    this.phase = 'waiting'
    const running = this.runningAgentIds()
    if (running.length === 0) {
      this.detail = ''
      this.hooks.clear()
      this.launch(source)
      return
    }
    for (const id of running) this.hooks.set(id, 'waiting')
    this.detail = `waiting for ${running.length} running session${running.length === 1 ? '' : 's'}`
    this.listenForHooks()
    // A session may finish between the snapshot above and the listener attach;
    // the listener's own bookkeeping resolves that race on the next event, and
    // the settle probe below covers the silent case.
    this.settleIfUnhooked()
  }

  /** Attach (idempotently) the agent-status listener that reclaims hooks. */
  listenForHooks() {
    if (this.statusDisposer !== null) return
    this.statusDisposer = this.ctx.on('agent/status', ({ agent, status }) => {
      const id = typeof agent?.id === 'string' ? agent.id : undefined
      if (id === undefined || !this.hooks.has(id)) return
      if (status === 'running') {
        // The session started new work before the pass could begin.
        this.hooks.set(id, 'waiting')
        return
      }
      this.hooks.set(id, 'done')
      this.settleIfUnhooked()
    }, { global: true })
    // The disposer must be removed when the plugin unloads, not only when a
    // new pass retracts it.
    if (!this.ownedStatusListener) {
      this.ownedStatusListener = true
      this.ctx.effect(() => () => this.retractHooks(), 'plugin-updater: hook listener')
    }
  }

  /** Retract every hook and the listener that maintains them. */
  retractHooks() {
    this.hooks.clear()
    if (this.statusDisposer !== null) {
      try {
        this.statusDisposer()
      } catch {
        // A disposed listener is already gone.
      }
      this.statusDisposer = null
    }
  }

  /** Launch the pass when every hook has been reclaimed. */
  settleIfUnhooked() {
    if (!this.pending) return
    for (const state of this.hooks.values()) if (state === 'waiting') return
    this.launch('hooks released')
  }

  /** Start one update pass (guarded against re-entry). */
  launch(source) {
    if (this.running || this.abort.signal.aborted) {
      this.pending = false
      return
    }
    this.retractHooks()
    this.running = true
    this.pending = false
    this.phase = 'running'
    this.startedAt = Date.now()
    this.detail = source
    this.runPass(this.generation)
      .catch(error => {
        this.ctx.logger.error('plugin-updater: pass failed: %s', error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        this.running = false
        this.phase = 'idle'
        this.startedAt = 0
        this.detail = ''
      })
  }

  /**
   * One full update pass. Returns the collected per-package outcomes.
   */
  async runPass(generation) {
    const results = []
    const restartRequired = []
    const manager = this.manager()
    const profile = this.profile()
    if (manager === undefined || profile === undefined) {
      this.last = [{ name: SELF_NAME, outcome: 'skipped', reason: 'no plugin manager on this host' }]
      return
    }
    let bundles
    try {
      bundles = await manager.listBundles({})
    } catch (error) {
      this.last = [{ name: SELF_NAME, outcome: 'skipped', reason: `listBundles failed: ${error instanceof Error ? error.message : String(error)}` }]
      return
    }
    const listed = extractBundles(bundles)
    const updatable = listed.filter(bundle =>
      bundle !== null && typeof bundle === 'object'
      && bundle.update === 'registry'
      && bundle.installed === true
      && bundle.enabled !== false
      && (this.config.updateSelf === true || bundle.name !== SELF_NAME))
    this.ctx.logger.info('plugin-updater: pass over %d updatable bundle(s)', updatable.length)
    const bypass = this.config.releaseAgeBypass !== false
    for (const bundle of updatable) {
      if (this.abort.signal.aborted || generation !== this.generation) break
      const result = await this.updateOne(manager, profile, bundle, bypass)
      results.push(result)
      if (result.restart) restartRequired.push(result.name)
    }
    this.last = results
    this.restartRequired = restartRequired
    if (restartRequired.length > 0) {
      this.ctx.logger.warn('plugin-updater: restart needed for: %s', restartRequired.join(', '))
    }
    return results
  }

  /** Update one bundle to its newest acceptable version. */
  async updateOne(manager, profile, bundle, bypass) {
    const name = bundle.name
    const from = bundle.version ?? '?'
    const base = { name, from, to: from, outcome: 'up-to-date' }
    let list
    try {
      list = await manager.listVersions(name, {})
    } catch (error) {
      return { ...base, outcome: 'skipped', reason: `listVersions failed: ${error instanceof Error ? error.message : String(error)}` }
    }
    const answer = extractListed(list)
    if (answer === null || typeof answer !== 'object' || answer.status !== 'listed') {
      const problem = answer?.problem ?? 'unknown'
      if (problem === 'not-updatable') return { ...base, outcome: 'skipped', reason: 'not updatable' }
      return { ...base, outcome: 'skipped', reason: `versions unavailable (${problem})` }
    }
    const versions = Array.isArray(answer.versions) ? answer.versions : []
    // Newest first: prefer the newest stable compatible, else the newest
    // prerelease compatible when includePrereleases allows it.
    const installable = versions.filter(version => version !== null && typeof version === 'object'
      && version.bundle === true && version.incompatible === undefined && version.deprecated === undefined)
    const stable = installable.find(version => version.prerelease !== true)
    const candidate = stable ?? (this.config.includePrereleases === false ? undefined : installable[0])
    if (candidate === undefined) return base
    const target = typeof candidate.version === 'string' ? candidate.version : undefined
    if (target === undefined) return { ...base, outcome: 'skipped', reason: 'no version string' }
    // A profile recomposition triggered by our own installation can still be
    // running (hmr.runExclusive): retry the update briefly instead of failing.
    const attempts = 3
    for (let attempt = 1; ; attempt += 1) {
      const restore = bypass ? this.withReleaseAgeBypass(profile) : () => {}
      let update
      try {
        update = await manager.updateBundle(name, target)
        restore()
      } catch (error) {
        restore()
        const message = error instanceof Error ? error.message : String(error)
        if (attempt < attempts && /cannot be nested|disposed/i.test(message)) {
          await delay(attempt * 2000)
          continue
        }
        return { ...base, to: target, outcome: 'failed', reason: message }
      }
      const change = extractChange(update)
      const application = change.application ?? 'failed'
      const errorText = change.error?.diagnostic ?? (change.error ? String(change.error.code ?? 'error') : undefined)
      if (application === 'failed' && attempt < attempts && errorText !== undefined
        && /cannot be nested|HMR is disposed|lock/i.test(errorText)) {
        await delay(attempt * 2000)
        continue
      }
      if (application === 'applied' && change.changed !== false) {
        if (bypass) this.rememberFreshRelease(profile, name, target)
        this.ctx.logger.info('plugin-updater: %s %s -> %s', name, from, target)
        return { ...base, to: target, outcome: 'updated' }
      }
      if (application === 'restart-required') {
        if (bypass) this.rememberFreshRelease(profile, name, target)
        this.ctx.logger.info('plugin-updater: %s %s -> %s (restart required)', name, from, target)
        return { ...base, to: target, outcome: 'updated', restart: true, reason: change.restartReason }
      }
      if (application === 'overridden') return { ...base, to: target, outcome: 'skipped', reason: 'overridden by a higher layer' }
      if (application === 'cancelled') return { ...base, to: target, outcome: 'cancelled' }
      return { ...base, to: target, outcome: 'failed', reason: errorText ?? application }
    }
  }

  /**
   * Set `minimumReleaseAge: 0` in the profile's pnpm-workspace.yaml for the
   * duration of one pnpm run and return a restore function. The original
   * bytes (or their absence) are restored exactly after the pnpm run.
   * `minimumReleaseAgeExclude` entries added by `rememberFreshRelease` remain:
   * they are what keeps later ordinary plugin operations (which run under the
   * profile's real release-age policy) from rejecting the freshly updated
   * packages in pnpm-lock.yaml.
   */
  withReleaseAgeBypass(profile) {
    const path = join(profile.dir, 'pnpm-workspace.yaml')
    let original
    try {
      original = existsSync(path) ? readFileSync(path, 'utf8') : undefined
    } catch {
      return () => {}
    }
    // A profile without pnpm-workspace.yaml cannot be bypassed through it;
    // the update simply respects the fresh-release window there.
    if (original === undefined) return () => {}
    const text = original ?? ''
    let next
    if (/^\s*minimumReleaseAge\s*:/m.test(text)) {
      next = text.replace(/^(\s*)minimumReleaseAge\s*:\s*\S+.*$/m, '$1minimumReleaseAge: 0')
    } else {
      next = `minimumReleaseAge: 0\n${text}`
    }
    if (next === text) return () => {}
    let restored = false
    const restore = () => {
      if (restored) return
      restored = true
      try {
        // The original existed: restore its exact bytes. (When it did not,
        // the write below failed the same way and no restore is owed.)
        this.writeFile(path, original)
      } catch (error) {
        this.ctx.logger.warn('plugin-updater: could not restore pnpm-workspace.yaml: %s', error instanceof Error ? error.message : String(error))
      }
    }
    try {
      this.writeFile(path, next)
    } catch (error) {
      // Without the bypass the update still runs; it may just respect the
      // fresh-release window. Log and continue.
      this.ctx.logger.warn('plugin-updater: could not set minimumReleaseAge: %s', error instanceof Error ? error.message : String(error))
      return () => {}
    }
    return restore
  }

  /**
   * Record `<name>@<version>` in the profile's `minimumReleaseAgeExclude`
   * after a successful bypass update. Without it the next normal pnpm
   * operation in the profile (for example installing or removing another
   * plugin) would fail its lockfile policy check until the package is 24
   * hours old. Existing bytes are preserved; one list item is inserted into
   * the existing block (or a new block appended when the key is missing).
   * Best effort: a failure only means that policy check stays strict.
   */
  rememberFreshRelease(profile, name, version) {
    const path = join(profile.dir, 'pnpm-workspace.yaml')
    let original
    try {
      original = existsSync(path) ? readFileSync(path, 'utf8') : undefined
    } catch {
      return
    }
    if (original === undefined) return
    if (typeof name !== 'string' || name === '' || typeof version !== 'string' || version === '') return
    const spec = `${name}@${version}`
    const keyPattern = /^(?:minimumReleaseAgeExclude|minimum-release-age-exclude):\s*(?:#.*)?$/
    const escaped = spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const quoted = `['"]?${escaped}['"]?`
    // Already listed on its own (ignoring arbitrary whitespace and quotes)?
    if (new RegExp(`^\\s*-\\s+${quoted}\\s*(?:#.*)?$`, 'm').test(original)) return
    const eol = original.includes('\r\n') ? '\r\n' : '\n'
    const lines = original.split(/\r?\n/)
    const keyIndex = lines.findIndex(line => keyPattern.test(line))
    const item = `  - '${spec}'`
    let next
    if (keyIndex >= 0) {
      // The block runs while lines are indented (list items) or blank.
      let end = keyIndex + 1
      while (end < lines.length && (/^\s/.test(lines[end]) || lines[end].trim() === '')) end += 1
      let insertAt = end
      while (insertAt > keyIndex + 1 && lines[insertAt - 1].trim() === '') insertAt -= 1
      lines.splice(insertAt, 0, item)
      next = lines.join(eol)
    } else {
      const separator = original === '' || original.endsWith('\n') ? '' : eol
      next = `${original}${separator}minimumReleaseAgeExclude:${eol}${item}${eol}`
    }
    if (next === original) return
    try {
      this.writeFile(path, next)
    } catch (error) {
      this.ctx.logger.warn('plugin-updater: could not add %s to minimumReleaseAgeExclude: %s', spec, error instanceof Error ? error.message : String(error))
    }
  }

  /** Write a file, best effort; the caller tolerates failures. */
  writeFile(path, text) {
    writeFileSync(path, text)
  }

  rmFile(path) {
    rmSync(path, { force: true })
  }
}

/**
 * Plugin entry: register the timer, the /state route, and the pass machine.
 */
export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)
  const updater = new Updater(ctx, config)
  ctx.provide('pluginUpdater', {
    snapshot: () => updater.snapshot(),
    trigger: source => updater.trigger(source ?? 'manual'),
  })
  // Every trigger starts by retracting the previous hooks; the interval is
  // the only automatic trigger source.
  const timer = ctx.interval(() => updater.trigger('interval'), updater.intervalMinutes * 60 * 1000)
  ctx.effect(() => () => { try { timer() } catch {} }, 'plugin-updater: interval timer')
  // The web GUI watermark state: one authenticated GET, polled by the client
  // half while it is visible. Works on the web host and on Desktop, whose
  // renderer forwards every app-origin request to this host.
  ctx.inject(['webServer'], scope => {
    const dispose = scope.webServer.register({
      kind: 'exact',
      path: STATE_ROUTE,
      auth: 'required',
      handler: (request, response) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          response.writeHead(405, { 'content-type': 'text/plain' })
          response.end('method not allowed')
          return
        }
        const body = JSON.stringify(updater.snapshot())
        response.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        response.end(body)
      },
    })
    scope.effect(() => dispose, 'plugin-updater: state route')
  })
  // Give the first pass a moment to let the host settle, then fire once so a
  // freshly started DSH converges without waiting half an hour.
  const initial = ctx.timeout(() => updater.trigger('startup'), 20_000)
  ctx.effect(() => () => { try { initial() } catch {} }, 'plugin-updater: initial pass timer')
}

export default { apply, inject, resolveConfig }
