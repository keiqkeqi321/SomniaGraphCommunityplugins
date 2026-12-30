# Source

Copied from ZCode's official plugin `unreal-engine` 0.1.3 (`zcode-plugins-official`), licensed MIT.
Copyright (c) 2026 Z.ai.

## Adaptations

The upstream plugin targets the ZCode host. This copy keeps the same Skills and changes:

- MCP 连接地址由 ${user_config.endpoint} 固定为 http://127.0.0.1:8000/mcp，技能正文中的 ZCode endpoint 设置说明改写为「在 设置 → MCP 改 URL」
