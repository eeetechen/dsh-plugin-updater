/**
 * @eeetechen12138/dsh-plugin-updater — client half.
 *
 * Renders the update watermark and the restart reminder in the shell overlay:
 *
 * - While the host pass runs (or waits for hooked sessions), a small
 *   click-through pill sits in the bottom-right corner: "Updating plugins…".
 * - When the last pass left packages that need a restart, the pill stays and
 *   lists them until the app restarts (memory-only on the host).
 *
 * The client polls `GET /plugin-updater/state` — but only while something is
 * visible, or every 30 seconds as a cheap idle probe, so an idle host pays
 * almost nothing. Both the Desktop renderer and the web profile reach the
 * route: the Desktop shell forwards every app-origin request to the host.
 */
window.__ModuleLoader__.load({
  id: '@eeetechen12138/dsh-plugin-updater',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const STATE_ROUTE = '/plugin-updater/state'
    const ACTIVE_POLL_MS = 2000
    const IDLE_POLL_MS = 30_000

    /** Resolve a plugin path against the page base (Desktop loads over dsh-app://). */
    function stateUrl() {
      const base = globalThis.document?.baseURI
      if (base === undefined) return STATE_ROUTE
      try {
        const url = new URL(STATE_ROUTE, base)
        return `${url.pathname}${url.search}`
      } catch {
        return STATE_ROUTE
      }
    }

    async function readState(signal) {
      const response = await fetch(stateUrl(), { signal, credentials: 'same-origin' })
      if (!response.ok) throw new Error(`state route ${response.status}`)
      return await response.json()
    }

    /** One visible pill; purely decorative placement, no pointer interception. */
    function Pill({ tone, title, sub }) {
      const isDark = typeof document !== 'undefined'
        && typeof getComputedStyle === 'function'
        && getComputedStyle(document.documentElement).colorScheme === 'dark'
      const cssText = [
        'position: fixed',
        'right: 14px',
        'bottom: 14px',
        'z-index: 2147483000',
        'max-width: 420px',
        'padding: 7px 12px',
        'border-radius: 10px',
        'font: 12px/1.45 system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
        'color: var(--dsw-alias-label-secondary, #5c6570)',
        'background: color-mix(in srgb, var(--dsw-alias-bg-float, #fff) 86%, transparent)',
        tone === 'notice'
          ? 'box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-label-brand, #4f6ef7) 45%, transparent)'
          : 'box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-label-tertiary, #8b93a1) 32%, transparent)',
        'backdrop-filter: blur(6px)',
        'pointer-events: none',
        'user-select: none',
        'white-space: pre-line',
      ].join(';')
      return h('div', {
        'data-plugin-updater': tone,
        role: 'status',
        'aria-live': tone === 'notice' ? 'assertive' : 'polite',
        style: cssText,
      }, h('div', { style: 'font-weight: 600' }, title), sub ? h('div', null, sub) : null)
    }

    function UpdaterOverlay() {
      const [state, setState] = React.useState(null)
      const [failed, setFailed] = React.useState(false)
      // Latest values for the poll scheduler without re-subscribing the effect.
      const latest = React.useRef({ state: null, failed: false })
      React.useEffect(() => {
        const controller = new AbortController()
        let stopped = false
        let timer
        // Poll fast while a pass/wait is visible or a restart reminder holds;
        // poll slowly otherwise so a newly started pass appears by itself.
        const schedule = () => {
          const { state: current, failed: failedNow } = latest.current
          const busy = current !== null && (current.phase !== 'idle' || (current.restartRequired ?? []).length > 0)
          timer = setTimeout(loop, (busy || failedNow ? ACTIVE_POLL_MS : IDLE_POLL_MS))
        }
        const loop = async () => {
          if (stopped) return
          try {
            const next = await readState(controller.signal)
            if (!stopped) { setFailed(false); setState(next); latest.current = { state: next, failed: false } }
          } catch {
            if (!stopped) { setFailed(true); latest.current = { state: latest.current.state, failed: true } }
          }
          if (!stopped) schedule()
        }
        loop()
        return () => { stopped = true; controller.abort(); clearTimeout(timer) }
      }, [])

      if (state === null) return null
      const restarting = state.restartRequired ?? []
      if (state.phase === 'running') {
        const updated = (state.last ?? []).filter(row => row.outcome === 'updated').length
        return h(Pill, {
          tone: 'busy',
          title: '正在更新插件 / Updating plugins…',
          sub: updated > 0 ? `${updated} updated` : undefined,
        })
      }
      if (state.phase === 'waiting') {
        return h(Pill, {
          tone: 'busy',
          title: '插件更新等待会话结束 / Update waiting for sessions',
          sub: state.waitingFor > 0 ? `${state.waitingFor} running` : state.detail || undefined,
        })
      }
      if (restarting.length > 0) {
        return h(Pill, {
          tone: 'notice',
          title: '插件已更新，重启后生效 / Restart required',
          sub: restarting.join(', '),
        })
      }
      return null
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'plugin-updater.watermark',
          order: 90,
          label: () => 'plugin-updater',
        }, UpdaterOverlay))
      },
    }
  },
})
