# pi-model-fallback

Pi 的模型回落（fallback）扩展：注册虚拟模型 `router/fallback`，当主模型不可用或失败时按配置链自动切换到备用模型。

## 安装

从 GitHub 安装为 Pi Package：

```bash
pi install git:github.com/yaodashanren/pi-model-fallback
```

从 npm 安装（发布到 npm 后可用）：

```bash
pi install npm:pi-model-fallback
```

临时加载：

```bash
pi -e npm:pi-model-fallback
```

本地开发试用（在仓库根目录）：

```bash
pi -e ./model-fallback.ts
```

> 需要 Pi 1.10+。扩展不打包 Pi 宿主依赖，`@earendil-works/pi-coding-agent` 与 `@earendil-works/pi-ai` 通过 `peerDependencies` 由 Pi 提供。

## 启用

- 手动启用：`/fallback use`，当前会话切到 `router/fallback`。
- 新会话默认：`/fallback default`，写入 Pi 的 `settings.json`（修改前备份为 `settings.json.bak-model-fallback`）。
- 自动激活（默认开启）：在 `/model` 选择物理模型后，自动把它设为主模型并切回 `router/fallback`；新会话若当前不是虚拟模型也会自动切换。
- 关闭自动激活：`/fallback auto off`。关闭后选择物理模型不会被切走，配置保持在 `model-fallback.json`。

> 注意：自动激活开启时，重启或恢复会话若当前是物理模型，也会被自动切回 `router/fallback`。若希望保留物理模型，请先执行 `/fallback auto off`。

`Ctrl+P` 循环切换物理模型时不会强制切回虚拟模型（避免在物理模型间循环卡死），仅提示可用 `/fallback use` 重新启用。

## 底部状态栏

扩展会通过 `ctx.ui.setStatus` 在 Pi 底部状态栏显示当前实际模型，例如：

- 使用物理模型：`Current model: p/new`
- 使用回落链：`Current model: p/primary (fallback active)`

当路由实际切到备用模型时，状态栏会同步更新为正在使用的备用模型；新一轮用户消息回到主模型、修改主模型配置或重置配置时也会立即刷新。

## 配置

配置文件位于 `<agent-dir>/model-fallback.json`（`agent-dir` 默认为 `~/.pi/agent`）：

```json
{
  "primary": "opencode-go/deepseek-v4.1-flash",
  "fallbacks": ["zai-coding-cn/glm-5.3-flash"],
  "triesPerModel": 1,
  "autoActivate": true
}
```

字段：

- `primary`：主模型，格式 `provider/model-id`。
- `fallbacks`：备用模型列表，按顺序回落并自动去重。
- `triesPerModel`：同一模型最多尝试次数（默认 `1`，首次失败即换下一个）。
- `autoActivate`：是否在选择物理模型/会话启动时自动切到虚拟模型（缺省 `true`）。

通过在 `/model` 中选择某个物理模型触发自动激活时，该模型会成为 `primary` 并从 `fallbacks` 中移除（会话启动时的自动切换不会改写配置）。

## 命令

| 命令 | 说明 |
| --- | --- |
| `/fallback` | 打开交互式菜单（TUI/RPC 原生对话框），覆盖全部设置项；无 UI 环境时改为输出状态 |
| `/fallback status` | 查看回落链、凭证状态、自动激活开关与当前会话模型状态 |
| `/fallback primary <provider/model>` | 设置主模型 |
| `/fallback add <provider/model>` | 添加备用模型 |
| `/fallback rm <provider/model>` | 移除备用模型 |
| `/fallback tries <n>` | 设置同一模型重试上限 |
| `/fallback pick [add]` | 交互选择主模型或备用模型 |
| `/fallback use` | 当前会话切到 `router/fallback` |
| `/fallback default` | 将 `router/fallback` 设为新会话默认模型 |
| `/fallback auto [on\|off]` | 查看或开关自动激活 |
| `/fallback reset` | 恢复默认配置 |

在交互界面直接输入 `/fallback` 会打开主菜单：Status、Set primary model、Add fallback model、Remove fallback model、Set retries per model、Auto-activate 开关、Use router/fallback in this session、Set as default for new sessions、Reset to defaults、Close。选择模型用方向键；重试次数用输入框并校验正整数；默认与重置前有确认框。操作完成后自动回到主菜单，选择 Close 或按 Esc 退出。上述子命令仍保留作为快捷方式。

## 路由行为

- 新用户消息：清空计数，从主模型开始（优先带凭证的候选；本机没有任何配置模型时退回上一个成功模型或首个可用模型）。
- 工具续写（continuation）：沿用上一轮成功的模型，保住 prompt cache。
- 自动重试（retry）：同一模型失败达到 `triesPerModel` 后切换到下一个候选，一轮试完从头开始。
- 压缩摘要等 direct 请求：优先主模型，无凭证时退回上一个成功模型。

## 前提与故障排查

- 至少一个配置模型（或可用模型）需要有 provider 凭证，否则路由会报 `No available models: check /fallback configuration and provider credentials`。
- 虚拟模型未注册：执行 `pi -e ./model-fallback.ts --list-models router` 应看到 `router/fallback`。
- 自动切换失败（缺少凭证或虚拟模型未注册）：会收到错误通知；此时可先配置 provider 凭证再执行 `/fallback use`。
- 底部状态栏模型名不更新：确认当前 Pi 为交互界面，且扩展已随会话加载；状态栏 key 为 `model-fallback`。
- 如果希望 `/model` 选择物理模型时不被切走，执行 `/fallback auto off`。
- `session_start` 自动切换不会把当前物理模型写入配置；只有 `/model` 手动选择物理模型才会更新 `primary`。

## 作者

- [yaodashanren](https://github.com/yaodashanren)
- 仓库：[yaodashanren/pi-model-fallback](https://github.com/yaodashanren/pi-model-fallback)

## 开发与测试

需要 Node.js >= 22.19.0（原生 TypeScript type stripping），无需安装依赖：

```bash
node --test test/*.test.ts
npm pack --dry-run
pi -e . --list-models router
```
