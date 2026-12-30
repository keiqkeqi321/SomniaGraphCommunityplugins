# Source

Copied from ZCode's official plugin `presentations` 0.2.10 (`zcode-plugins-official`),
licensed Apache-2.0 (see `skills/pptx/LICENSE.txt`). Copyright (c) 2026 Z.ai.

## Adaptations

The upstream plugin is written for the ZCode desktop host. This copy keeps the
document-production Skill and drops the parts that only exist in ZCode:

| Removed | Why |
| --- | --- |
| `skills/pptx-viewer` | Drives ZCode's side panel through its MCP tools (`open_document`, `read_document`, `show_in_viewer`); the panel and those tools do not exist here |
| `mcpServers.presentations` (a ZCode host process) and `ui.surfaces` | The viewer's MCP server is `ZCODE.exe` with a hard-coded install path |

| Rewritten | Why |
| --- | --- |
| `zcode-python` → `python3` / `python` | ZCode's preinstalled Python entry |
| `ZCODE_PREINSTALLED_TOOLS_AVAILABLE` and "Help → Preinstalled tools" | ZCode desktop's preinstalled-tool state |
| `$PPTX_SKILL_DIR/../../scripts/…` → `${PLUGIN_DIR}/scripts/…` | SomniaGraph installs each Skill into its own directory, so the climb out of it breaks |
| `::zcode-file-citation{…}` | ZCode's inline citation directive; replaced with a plain Markdown citation rule |

The shared `scripts/zcode_libreoffice.py` keeps its upstream file name. It needs only
the Python standard library and falls back to a system LibreOffice when no managed
entry is on `PATH`.
