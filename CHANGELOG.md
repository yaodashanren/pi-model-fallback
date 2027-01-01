# Changelog

## [0.1.3] - 2027-01-01

- 明确新会话启动时的会话级主模型规则：当 Pi 起始模型为物理模型（`settings.json` 的 `defaultModel` 或 `--model`）时，自动激活会把它作为本会话主模型并切到 `router/fallback`，不再忽略刚保存的默认模型而退回配置 `primary`；起始模型已是 `router/fallback` 时仍使用配置 `primary`。会话主模型仅记录在会话日志中，不改写 `model-fallback.json` 的全局 `primary`。

## [0.1.2] - 2026-12-29

- 修复非自动重试错误（例如 401/403、API key 过期）不会回落的问题：扩展监听 `message_end` 捕获助手错误，并在 `agent_before_settle` 请求一次内部续写，直接切换到回落链中的下一个候选模型；整条链都失败后停止并提示，不再静默结束。
- 修复 `/model` 选择物理模型作为会话级主模型时丢失配置原 `primary` 的问题：原 `primary` 会保留在备用链末尾。
- 补充失败计数与候选选择纯函数及宿主事件级回归测试（非自动重试回落、链耗尽停止、自动重试路径互不干扰、会话级主模型链保留原 primary）。

## [0.1.1] - 2026-12-27

- 调整 `/model` 选择物理模型的行为：不再写入全局 `model-fallback.json` 的 `primary`，改为记录在当前会话日志中的会话级主模型；恢复该会话时保留该选择，新开会话则回到配置中的默认 `primary`。显式 `/fallback primary` 仍会持久化配置并清除会话级选择。

## [0.1.0] - 2026-12-18

- 新增 `router/fallback` 虚拟模型：按 `primary -> fallbacks...` 回落，支持每模型重试次数、工具续写沿用成功模型以保住 prompt cache。
- 新增自动激活：`/model` 选择物理模型或新会话启动时自动切换到 `router/fallback`；支持 `/fallback auto on|off`。
- 新增 Pi Package 发布元数据与 README、LICENSE、CHANGELOG，要求 Node.js >= 22.19.0。
- 新增宿主事件级集成测试（session_start、/model 收养、Ctrl+P cycle、auto on/off 持久化）。
- 新增交互式菜单：`/fallback` 无参数打开原生对话框主菜单，覆盖模型选择、重试次数、自动激活开关、启用虚拟模型、设为默认与重置；保留原有子命令快捷方式。
- 新增底部状态栏当前模型显示：通过 `ctx.ui.setStatus` 显示物理模型或 fallback 实际路由模型，并随路由切换、配置修改、自动激活与会话启动刷新。
