# dsh-plugin-updater

A background auto-updater for **DeepSeek Harness (DSH)** plugins.
It keeps every other registry-installed plugin at its newest version — on **dsh-desktop** and on the **command-line web host** (`dsh --profile web`) alike.

- npm: [`@eeetechen12138/dsh-plugin-updater`](https://www.npmjs.com/package/@eeetechen12138/dsh-plugin-updater)
- GitHub: [eeetechen/dsh-plugin-updater](https://github.com/eeetechen/dsh-plugin-updater)

> npm's unscoped name `dsh-plugin-updater` was already taken, so the package is published under the author's npm scope. The DSH row and client module use the full scoped package name.

## Features

- **Every 30 minutes (configurable)** a pass checks installed third-party plugins and upgrades them to the newest version the running DSH accepts.
- **Wait for running sessions.** When a pass fires while sessions are active, nothing is installed yet: one hook is attached to every running session. As each session finishes its hook is released; when the last hook is reclaimed the pass starts automatically.
- **Retract hooks first.** Every new trigger begins by dropping the previous hooks and their `agent/status` listener before re-inspecting the host.
- **No 24-hour wait.** pnpm's default `minimumReleaseAge` is bypassed for the duration of each update: the profile's `pnpm-workspace.yaml` gets `minimumReleaseAge: 0`, then is restored byte-for-byte afterwards. Each freshly updated `name@version` is recorded in `minimumReleaseAgeExclude`, so later normal plugin operations (installing or removing another plugin) still pass pnpm's lockfile supply-chain check instead of rejecting the new release for being under 24 hours old.
- **Newest version, including fresh releases and prereleases.** Stable releases are preferred; if only a prerelease is newer it is taken too (both configurable).
- **Background watermark.** While a pass is running or waiting for sessions a small click-through pill is shown in the bottom-right corner of the GUI. It disappears when the pass ends.
- **Restart reminder.** Plugins whose new version only takes effect after a restart remain listed in the watermark. The reminder lives in memory only, so the restart clears it naturally.
- **Nothing dangerous touched.** Official bundles, `link:`/`file:` development checkouts, Git-pinned packages, management bundles, and the updater itself are skipped.

## Install

```bash
# dsh-desktop (default profile)
dsh plugin add @eeetechen12138/dsh-plugin-updater

# command-line web host
dsh plugin --profile web add @eeetechen12138/dsh-plugin-updater
```

The first pass runs shortly after the plugin starts (about 20 seconds later); after that it runs every `intervalMinutes`.

## Configuration

Add or edit the plugin row in your profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: '@eeetechen12138/dsh-plugin-updater'
      name: '@eeetechen12138/dsh-plugin-updater'
      config:
        intervalMinutes: 30
        releaseAgeBypass: true
        includePrereleases: true
        updateSelf: false
```

| Key | Default | Meaning |
|---|---|---|
| `intervalMinutes` | `30` | Minutes between checks (minimum 5, maximum 1440). |
| `releaseAgeBypass` | `true` | Install releases younger than pnpm's 24-hour fresh-release window. |
| `includePrereleases` | `true` | Fall back to the newest prerelease when no stable release is newer. |
| `updateSelf` | `false` | Allow updating the updater itself (normally skipped because its own code is executing). |

## How it works

1. The timer triggers the update pass. The very first step is always **retracting all hooks and the status listener**.
2. The host asks the `agents` service for running sessions.
   - **Some sessions are running:** the pass enters `waiting`, attaches one hook per running session, and listens for `agent/status`. Each finished session releases its hook. When no hook is waiting any more, the pass launches by itself.
   - **No session is running:** the pass shows the watermark and launches immediately.
3. For every registry-installed third-party plugin the updater asks the plugin manager for available versions, picks the newest installable one, and calls `updateBundle`. On success the installed `name@version` is added to `minimumReleaseAgeExclude` in `pnpm-workspace.yaml` so the profile's lockfile remains valid under normal pnpm policy afterwards.
4. Results are classified as `updated`, `restart-required`, `up-to-date`, `failed`, or `skipped`. Plugins that require a restart are kept in memory for the persistent reminder.
5. The watermark is cleared when the pass ends; a restart reminder remains until DSH restarts.

The UI polls `GET /plugin-updater/state` every 2 seconds while something is visible and every 30 seconds otherwise. The Desktop renderer forwards app-origin requests to the same host route as the web profile, so both surfaces behave identically.

## Compatibility

- DeepSeek Harness `^0.3.0-rc.4` (the `engines.dsh` field).
- `dsh-desktop` and `dsh --profile web`.
- Only Node.js built-ins are imported by the host half; the client half is a plain browser module shipped as `client.js`.

## Development

```bash
git clone https://github.com/eeetechen/dsh-plugin-updater.git
cd dsh-plugin-updater

# link a local checkout into a profile
dsh plugin --profile web add link:$PWD
```

The package layout is intentionally small:

| File | Purpose |
|---|---|
| `index.js` | Host plugin: timer, hook state machine, update pass, `/plugin-updater/state` route |
| `client.js` | Browser module: `shell.overlay` watermark and restart reminder |
| `cordis.patch.yml` | Bundle patch declaring the DSH row and default configuration |
| `locale/*.json`, `icon.svg`, `docs/DETAIL.md` | Plugin details, icon and localized descriptions |

## 中文说明

`@eeetechen12138/dsh-plugin-updater` 是一个自动更新其他 DSH 插件的插件：

- 插件后台每 30 分钟（可配置）触发一次更新；每次触发先撤回上一轮钩子及监听状态，再检查当前是否有正在运行的会话。
- 如果有会话在跑，本轮暂不执行，而是给每个运行中的会话挂一个钩子；会话结束钩子即被收回，全部钩子收回后自动开始更新。
- 如果没有会话在跑，界面右下角显示「正在更新插件」水印并开始后台检查更新，把其他插件升级到最新版；更新期间不受 pnpm 默认 24 小时新版本等待期限制，结束后逐字节还原 `pnpm-workspace.yaml` 中的 `minimumReleaseAge`；成功安装的新版本 `name@version` 会写入 profile 的 `minimumReleaseAgeExclude`，这样之后正常安装或卸载其他插件时，pnpm 的锁文件策略检查也不会因为该版本发布不足 24 小时而报错。
- 更新结束清除水印；需要重启 DSH 才能生效的插件会在右下角保留提醒。提醒只存在内存里，重启后自然消失。
- 默认不更新自身，也不动官方、`link:`、`file:`、Git 固定的插件和管理类插件。

安装命令：

```bash
dsh plugin add @eeetechen12138/dsh-plugin-updater
dsh plugin --profile web add @eeetechen12138/dsh-plugin-updater
```

由于 npm 上无作用域的 `dsh-plugin-updater` 已被他人占用，本插件发布在作者 npm scope 下，完整包名为 `@eeetechen12138/dsh-plugin-updater`。

## License

[MIT](./LICENSE) © 2026 eeetechen
