# Plugin updater (`@eeetechen12138/dsh-plugin-updater`)

English | [简体中文](../README.zh-CN.md)

## Installation

Published on npm as [`@eeetechen12138/dsh-plugin-updater`](https://www.npmjs.com/package/@eeetechen12138/dsh-plugin-updater):

```bash
# dsh-desktop (default profile)
dsh plugin add @eeetechen12138/dsh-plugin-updater

# command-line web host
dsh plugin --profile web add @eeetechen12138/dsh-plugin-updater
```

The source lives at [eeetechen/dsh-plugin-updater](https://github.com/eeetechen/dsh-plugin-updater).

## What it does

`@eeetechen12138/dsh-plugin-updater` keeps every other installed plugin at its newest version:

- A **30-minute timer** (configurable) checks every registry-installed
  third-party bundle and updates it to the newest version the running DSH
  accepts.
- Updates are **never held back by pnpm's 24-hour fresh-release window**:
  during each update run the profile's `minimumReleaseAge` is set to `0` and
  restored exactly afterwards, so a version published minutes ago installs
  immediately. Each successfully updated `name@version` is then added to the
  profile's `minimumReleaseAgeExclude`, so later ordinary plugin operations
  (installing or removing another plugin) still pass pnpm's lockfile policy
  check instead of rejecting the fresh update.
- **Running sessions always win.** When the timer fires while sessions are
  running, the pass is deferred and one hook is attached per running session.
  When every hooked session has finished — and the last hook is reclaimed —
  the update pass starts by itself. Each new trigger first retracts the
  previous hooks and their listening state.
- While the pass runs (or waits), a **background watermark** ("Updating
  plugins…") sits in the bottom-right corner of the web GUI — on
  `dsh-desktop` and on the command-line `dsh --profile web` alike.
- When the pass ends, the watermark is cleared. Bundles whose new version
  needs a **restart keep a visible reminder** in the same corner until the
  app restarts; the reminder is memory-only, so the restart clears it.

## What it never touches

- Itself (its own code is running), unless `updateSelf: true` is configured.
- Official bundles shipped with DSH, linked (`link:`/`file:`) development
  checkouts, Git-pinned bundles, and management bundles — only registry
  packages installed under their own name are updatable.

## Configuration

Edit the row in your profile's `cordis.patch.yml` (or the plugin's settings):

| Key | Default | Meaning |
|---|---|---|
| `intervalMinutes` | `30` | Minutes between checks (minimum 5). |
| `releaseAgeBypass` | `true` | Install releases younger than the 24-hour fresh-release window. |
| `includePrereleases` | `true` | Also take the newest prerelease when no stable release is newer. |
| `updateSelf` | `false` | Allow updating the updater itself. |

## How the UI talks to the host

The host publishes `GET /plugin-updater/state` (authenticated like every host
route). The client half polls it every 2 seconds while something is visible
and every 30 seconds otherwise. The Desktop renderer forwards every
app-origin request to the host, so the same route works on both surfaces.

## Verification

- On `dsh-desktop`: the watermark appears while a pass runs; a running
  session defers the pass and it starts when the session ends; a restart
  reminder persists until restart.
- On `dsh --profile web`: identical behavior over the browser.

## Limitations

- The restart reminder cannot restart the app for you; Desktop owns its own
  process lifecycle.
- A pass triggered while offline simply fails its registry lookups and
  retries at the next tick.
