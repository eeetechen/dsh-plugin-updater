# dsh-plugin-updater

**DeepSeek Harness（DSH）** 插件的后台自动更新器。
它让其他所有通过插件源（registry）安装的插件始终保持最新版本——**dsh-desktop** 与**命令行 Web 宿主**（`dsh --profile web`）同样支持。

[English](./README.md) | 简体中文

- npm：[`@eeetechen12138/dsh-plugin-updater`](https://www.npmjs.com/package/@eeetechen12138/dsh-plugin-updater)
- GitHub：[eeetechen/dsh-plugin-updater](https://github.com/eeetechen/dsh-plugin-updater)

> npm 上无作用域的包名 `dsh-plugin-updater` 已被占用，因此本插件发布在作者的 npm scope 下。DSH 中的插件行和客户端模块均使用带 scope 的完整包名。

## 功能特性

- **每 30 分钟检查一次（可配置）**：每轮检查会查看已安装的第三方插件，并把它们升级到当前运行的 DSH 所能接受的最新版本。
- **等待运行中的会话**：如果触发时有会话正在运行，本轮不会安装任何东西，而是为每个运行中的会话挂上一个钩子。每个会话结束时释放自己的钩子；当最后一个钩子被收回时，本轮更新自动开始。
- **先撤回钩子**：每次新的触发都会先移除上一轮的钩子及其 `agent/status` 监听器，然后再重新检查宿主。
- **无需等待 24 小时**：每轮更新期间都会临时绕过 pnpm 默认的 `minimumReleaseAge` 限制——将 profile 的 `pnpm-workspace.yaml` 中的 `minimumReleaseAge` 设为 `0`，更新结束后再逐字节还原。每个刚更新的 `name@version` 都会记入 `minimumReleaseAgeExclude`，这样之后正常的插件操作（安装或卸载其他插件）仍能通过 pnpm 的锁文件供应链检查，不会因为新版本发布不足 24 小时而被拒绝。
- **获取最新版本，包括刚发布的版本和预发布版本**：优先选择稳定版；如果只有预发布版本更新，也会采用（两者均可配置）。
- **后台水印**：当一轮更新正在运行或正在等待会话结束时，GUI 右下角会显示一个小巧的、鼠标可穿透的提示条。本轮结束时提示条消失。
- **重启提醒**：新版本需要重启才能生效的插件会继续保留在水印中。提醒只保存在内存里，因此重启后自然清除。
- **不碰危险的东西**：官方 bundle、`link:`/`file:` 开发用检出目录、Git 固定版本包、管理类 bundle，以及更新器自身都会被跳过。

## 安装

```bash
# dsh-desktop（默认 profile）
dsh plugin add @eeetechen12138/dsh-plugin-updater

# 命令行 web 宿主
dsh plugin --profile web add @eeetechen12138/dsh-plugin-updater
```

插件启动后不久（约 20 秒后）会执行第一轮更新，之后每隔 `intervalMinutes` 分钟运行一次。

## 配置

在你的 profile 的 `cordis.patch.yml` 中添加或编辑该插件的配置行：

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

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `intervalMinutes` | `30` | 两次检查之间的间隔分钟数（最小 5，最大 1440）。 |
| `releaseAgeBypass` | `true` | 允许安装发布至今尚不足 pnpm 24 小时新版本窗口的版本。 |
| `includePrereleases` | `true` | 没有更新的稳定版时，回退到最新的预发布版本。 |
| `updateSelf` | `false` | 允许更新更新器自身（通常跳过，因为它自己的代码正在运行）。 |

## 工作原理

1. 定时器触发更新轮次。第一步始终是**撤回所有钩子及状态监听器**。
2. 宿主向 `agents` 服务查询正在运行的会话。
   - **有会话正在运行**：本轮进入 `waiting` 状态，为每个运行中的会话挂一个钩子，并监听 `agent/status`。每个结束的会话释放自己的钩子；当不再有等待中的钩子时，本轮自动启动。
   - **没有会话在运行**：本轮立即显示水印并启动。
3. 对于每个通过插件源安装的第三方插件，更新器向插件管理器查询可用版本，选择最新的可安装版本，然后调用 `updateBundle`。成功后会把已安装的 `name@version` 加入 `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude`，这样该 profile 的锁文件在之后的常规 pnpm 策略下仍然有效。
4. 结果分为 `updated`（已更新）、`restart-required`（需要重启）、`up-to-date`（已是最新）、`failed`（失败）或 `skipped`（已跳过）。需要重启的插件会保存在内存中用于持续提醒。
5. 本轮结束时清除水印；重启提醒会一直保留到 DSH 重启。

有内容需要显示时，UI 每 2 秒轮询一次 `GET /plugin-updater/state`，其余时间每 30 秒轮询一次。Desktop 渲染进程会把同源请求转发到同一个宿主路由，因此两种运行方式的行为完全一致。

## 兼容性

- DeepSeek Harness `^0.3.0-rc.4`（`engines.dsh` 字段）。
- `dsh-desktop` 与 `dsh --profile web`。
- 宿主端只导入 Node.js 内置模块；客户端部分是随包发布的纯浏览器模块 `client.js`。

## 开发

```bash
git clone https://github.com/eeetechen/dsh-plugin-updater.git
cd dsh-plugin-updater

# 把本地检出的代码链接进某个 profile
dsh plugin --profile web add link:$PWD
```

包结构刻意保持精简：

| 文件 | 用途 |
|---|---|
| `index.js` | 宿主插件：定时器、钩子状态机、更新轮次、`/plugin-updater/state` 路由 |
| `client.js` | 浏览器模块：`shell.overlay` 水印与重启提醒 |
| `cordis.patch.yml` | Bundle 补丁：声明 DSH 配置行与默认配置 |
| `locale/*.json`、`icon.svg`、`docs/DETAIL.md` | 插件详情、图标与本地化描述 |

## 许可证

[MIT](./LICENSE) © 2026 eeetechen
