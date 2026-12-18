# Changelog

## [0.1.0] - 2026-12-18

- 新增 `router/fallback` 虚拟模型：按 `primary -> fallbacks...` 回落，支持每模型重试次数、工具续写沿用成功模型以保住 prompt cache。
- 新增自动激活：`/model` 选择物理模型或新会话启动时自动切换到 `router/fallback`；支持 `/fallback auto on|off`。
- 新增 Pi Package 发布元数据与 README、LICENSE、CHANGELOG，要求 Node.js >= 22.19.0。
- 新增宿主事件级集成测试（session_start、/model 收养、Ctrl+P cycle、auto on/off 持久化）。
