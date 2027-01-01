# @yaosu/pi-model-fallback

Pi 的模型回落（fallback）扩展：注册虚拟模型 `router/fallback`，当主模型不可用或失败时按配置链自动切换到备用模型。

## 安装

### 前提

- Pi 1.10 或更新版本。
- Node.js >= 22.19.0（扩展使用原生 TypeScript，无需另外构建）。
- 至少配置好一个模型 provider 的凭证（扩展只负责路由，不提供模型凭证）。

### 方式一：从 GitHub 安装（推荐）

在任意目录执行：

```bash
pi install git:github.com/yaodashanren/pi-model-fallback
```

可固定到某个分支、tag 或 commit：

```bash
pi install git:github.com/yaodashanren/pi-model-fallback@main
pi install git:github.com/yaodashanren/pi-model-fallback@v0.1.1
```

安装会写入 Pi 的全局配置 `~/.pi/agent/settings.json` 的 `packages` 列表，之后每次启动 `pi` 都会自动加载。重启 Pi 后生效。

### 方式二：从本地目录安装

先获取代码（`git clone` 或直接复制整个项目目录），然后在项目根目录执行：

```bash
cd /path/to/pi-model-fallback
pi install .
```

也可以指定绝对路径：

```bash
pi install /path/to/pi-model-fallback
```

> 注意：本地安装记录的是该目录的绝对路径，安装后不要删除或移动这个目录，否则 Pi 启动时会提示找不到该包。

### 方式三：临时加载（不修改全局配置）

每次启动时手动加载，适合试用：

```bash
pi -e /path/to/pi-model-fallback
# 或直接加载入口文件
pi -e /path/to/pi-model-fallback/model-fallback.ts
```

### 方式四：从 npm 安装（发布到 npm 后可用）

```bash
pi install npm:@yaosu/pi-model-fallback
```

### 验证安装

重启 `pi`（临时加载方式需带 `-e` 启动）后，在 Pi 中输入：

```text
/fallback status
```

能看到当前回落链配置即说明扩展已加载；底部状态栏还会出现 `Current model: ...` 一行。

非交互环境可检查虚拟模型是否注册：

```bash
pi --list-models router
```

输出中应包含 `router/fallback`。

### 管理已安装的包

```bash
pi list                                  # 查看已安装的 Pi Package
pi update --extensions                   # 更新已安装的包
pi remove git:github.com/yaodashanren/pi-model-fallback   # 卸载
```

### 首次配置

安装并重启后，在 Pi 中执行 `/fallback` 打开菜单设置主模型和备用模型，或直接运行 `/fallback use` 使用默认配置。配置文件保存在 `~/.pi/agent/model-fallback.json`，不会随安装自动从其他机器带过来。

## 启用

- 手动启用：`/fallback use`，当前会话切到 `router/fallback`。
- 新会话默认：`/fallback default`，写入 Pi 的 `settings.json`（修改前备份为 `settings.json.bak-model-fallback`）。
- 自动激活（默认开启）：在 `/model` 选择物理模型后，自动切回 `router/fallback`，并把该模型作为**仅当前会话生效**的主模型（优先于配置中的 `primary`）；新会话若当前不是虚拟模型也会自动切换。
- 关闭自动激活：`/fallback auto off`。关闭后选择物理模型不会被切走，配置保持在 `model-fallback.json`。

> 注意：自动激活开启时，重启或恢复会话若当前是物理模型，也会被自动切回 `router/fallback`。若希望保留物理模型，请先执行 `/fallback auto off`。
>
> `/model` 的临时选择只记录在当前会话中：恢复该会话会保留，新开会话则回到配置中的 `primary`；需要永久修改主模型请用 `/fallback primary`。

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

通过在 `/model` 中选择某个物理模型触发自动激活时，该模型仅作为当前会话的主模型（从 `fallbacks` 中移除重复项并优先路由，配置原 `primary` 保留在备用链末尾），不会写入配置文件；会话恢复时沿用该选择，新会话回到配置的 `primary`。永久修改主模型请使用 `/fallback primary`（或菜单中的 `Set primary model…`），它会写入配置并清除会话级选择。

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
- 非自动重试错误（例如 401/403、API key 过期等 Pi 不会自动重试的错误）：扩展在 `agent_before_settle` 捕获失败并请求一次内部续写，按同样规则切换到下一个候选；整条回落链都失败后通知用户并停止，不会无限循环。
- 压缩摘要等 direct 请求：优先主模型，无凭证时退回上一个成功模型。

## 前提与故障排查

- 至少一个配置模型（或可用模型）需要有 provider 凭证，否则路由会报 `No available models: check /fallback configuration and provider credentials`。
- 虚拟模型未注册：执行 `pi -e ./model-fallback.ts --list-models router` 应看到 `router/fallback`。
- 自动切换失败（缺少凭证或虚拟模型未注册）：会收到错误通知；此时可先配置 provider 凭证再执行 `/fallback use`。
- 底部状态栏模型名不更新：确认当前 Pi 为交互界面，且扩展已随会话加载；状态栏 key 为 `model-fallback`。
- 如果希望 `/model` 选择物理模型时不被切走，执行 `/fallback auto off`。
- `session_start` 自动激活与 `/model` 手动选择物理模型都不会改写 `model-fallback.json` 的全局 `primary`，只在当前会话日志中记录会话级主模型，对该会话（含恢复后）生效。
- 新会话启动时的主模型规则（`autoActivate: true`）：若 Pi 起始模型是某个物理模型（来自 `settings.json` 的 `defaultModel` 或 `--model`），扩展会把它作为本会话主模型再切到 `router/fallback`；若起始模型本身已是 `router/fallback`（例如用过 `/fallback default`），则使用 `model-fallback.json` 里的 `primary`。
- 注意：`/model` 选择器里的“保存默认”（`Ctrl+S`）会改写共享的 `settings.json`（Pi 本体行为），影响所有新会话；只想改当前会话请直接回车，或全局改 fallback 主模型用 `/fallback primary`。

## 作者

- [yaosu](https://github.com/yaodashanren)
- 仓库：[yaodashanren/pi-model-fallback](https://github.com/yaodashanren/pi-model-fallback)

## 开发与测试

需要 Node.js >= 22.19.0（原生 TypeScript type stripping），无需安装依赖：

```bash
node --test test/*.test.ts
npm pack --dry-run
pi -e . --list-models router
```
