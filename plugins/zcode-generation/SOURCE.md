# Sources

本插件的脚本是新写的，但其中的协议细节移植自下列 Apache-2.0 许可的来源。没有复制这些项目的文件，只按其公开的实现还原了线上格式与流程。

## ZCode（源码）

- 仓库：https://github.com/zai-org/ZCode
- 版本：v4.0.0 源码同步，提交 `a4b4445141eb7d3b3e99eada9292775383bfc44e`（2026-11-23）
- 许可：Apache License 2.0，Copyright 2026 Z.AI Co., Ltd，全文见同目录的 `LICENSE-ZCode.txt`

| 本插件中的位置 | 移植内容 | ZCode 源文件 |
| --- | --- | --- |
| `scripts/lib/keyring.mjs` | 凭据加密格式（AES-256-GCM、base64url 的 iv / tag / 密文）与系统凭据库条目的命名方式 | `packages/shared/src/credential-security/systemCredentialCipher.ts` |
| `scripts/lib/zcode-store.mjs` | 共享凭据库的键名，以及套餐凭证在「直接登录」和「关联 BigModel 账号」两种情形下的取值规则 | `packages/services/src/oauth/repo/oauthCredentialRepo.ts`、`packages/services/src/official-mcp/officialMcpCredentials.ts` |
| `scripts/lib/auth.mjs` | 身份头的拼法；额度接口的响应结构 | `officialMcpCredentials.ts`、`packages/services/src/usage-stats/providers/zcodeMcpQuotaProvider.ts` |
| `scripts/lib/login.mjs` | 登录流程：`POST /oauth/cli/init`、轮询 `GET /oauth/cli/poll/{flow_id}`、截止时间换算、瞬时错误重试、打开浏览器 | `apps/zcode-cli/packages/adapters/src/auth/cli-oauth.ts`、`browser.ts`、`apps/zcode-cli/packages/bootstrap/src/auth-login.ts`、`auth-login-polling.ts` |
| `scripts/lib/login.mjs` | ready 响应里 Z.ai 账号关联的 BigModel 套餐凭据字段 | `packages/services/src/oauth/providers/zaiProviderAdapter.ts`（`readLinkedBigModel`）、`docs/zcode-login-rework.md` |
| `icon.png` | 图标：ZCode 的应用图标，只去掉了四周的透明留白 | `packages/desktop/build/icon.png` |

## ZCode 官方插件（接口协议）

随 ZCode 分发的官方 MCP 插件，`plugin.json` 均声明 Apache-2.0。下列接口路径、请求体字段、业务码文案与重试口径来自各自的 `mcp/server.mjs`：

| 本插件中的位置 | 来源插件 | 版本 |
| --- | --- | --- |
| `scripts/seedream.mjs` | `image-generation` | 0.1.2 |
| `scripts/seedance.mjs` | `video-generation` | 0.3.0 |
| `scripts/hyper3d.mjs` | `hyper3d-3d` | 0.1.0 |

## 与上游的差异

- 上游由 ZCode 宿主在每次调用时注入身份；本插件没有宿主，改为脚本自行读取凭据，因此多了 `zcode-auth` 这一步。
- 上游从 MCP 请求的 `_meta` 取身份头；本插件从凭据库取。
- 只支持个人版套餐、系统凭据库来源的 `enc:v2:os` 凭据格式和 `https://zcode.z.ai` 站点；团队版、旧格式和由环境变量提供密钥的情形不在支持范围内。
- 打开浏览器的方式与 ZCode CLI 的 `browser.ts` 不同：Windows 上不经 `cmd.exe` 的 `start`，改用系统目录里的 `rundll32 url.dll,FileProtocolHandler`。授权链接带 `&`，经 cmd 会在第一个 `&` 处被截断。
