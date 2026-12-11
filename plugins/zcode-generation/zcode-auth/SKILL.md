---
name: zcode-auth
description: 检查、登录和核实 ZCode 身份。在使用 Seedream 生图、Seedance 生视频或 Hyper3D 3D 建模之前，或这三个工具报告需要登录时使用。
---

本插件不附带运行依赖。所有命令通过已有 shell 工具运行，按当前本机执行权限进行。脚本从不输出凭证，不要向用户索取 token，也不要读取或改动 ZCode 自己的凭据文件。

登录优先级由脚本决定：本机 ZCode 已登录就直接复用，无需在本插件再登录；本机没有可用登录时才走下面的登录流程，它不要求安装 ZCode。

## 检查

先运行本地检查，不发请求：

```sh
node "${PLUGIN_DIR}/scripts/zcode-auth.mjs" status
```

| 退出码 | 含义 | 下一步 |
| --- | --- | --- |
| 0 | 可用，`source` 说明用的是哪一份登录（`zcode` 或 `plugin`） | 可以使用生成类技能 |
| 3 | 运行依赖缺失 | 执行 `setup`，完成后再次 `status` |
| 4 | 没有可用的登录 | 执行下面的登录流程 |
| 2 | 用法错误 | 修正参数 |

加 `--json` 得到结构化结果。

## 安装运行依赖

依赖缺失时运行 `node "${PLUGIN_DIR}/scripts/zcode-auth.mjs" setup`。它需要 Node.js 18 或更高版本和 npm，经本机权限链把固定版本的 `@napi-rs/keyring` 安装到受管数据目录的 `tools/zcode-generation/` 下（未注入受管目录时是 `~/.somnia/tools/zcode-generation/`），以脚本输出的 `deps_dir` 为准，不修改插件目录，也不修改 PATH。Node.js 或 npm 缺失时，结合设备与用户需求选择合适的安装方式准备；安装失败、网络不可用时报告实际原因，不声称就绪。

## 登录

本机没有可用的登录时，走和 ZCode 客户端「浏览器授权」相同的登录流程，不要求安装 ZCode。授权链接约 5 分钟有效，整个过程只发起一次。

1. 发起：`node "${PLUGIN_DIR}/scripts/zcode-auth.mjs" login start`。默认登录 Z.ai 中国区账号（`zai_cn`），也就是 ZCode 国内版所用的账号；用户说明自己是 Z.ai 国际账号时加 `--provider zai`，是 BigModel 开放平台账号时加 `--provider bigmodel`。脚本会尝试在默认浏览器打开授权页，加 `--no-browser` 可以禁止。
2. 把输出里的 `authorize_url` 原样交给用户，用 Markdown 链接显示，并转述 `guide`：在浏览器里登录后会出现“ZCode would like to access your Z.ai account / ZCode 授权请求”，需要勾选协议并点“继续 / Continue / 同意”，页面跳到 zcode.z.ai 的结果页才算完成。不要改写链接，不要替用户操作登录页，也不要重复发起，重复发起会让前一个链接失效。
3. 用户确认完成后运行 `node "${PLUGIN_DIR}/scripts/zcode-auth.mjs" login wait`，按结果的 `state` 处理：
   - `ready`：登录成功，已核实，可以继续任务。
   - `pending`：服务端还没有收到授权，可以接着等，不需要重新发起。`polls` 大于 0 说明轮询正常、用户还没有完成授权，问清浏览器最后停在哪个页面；`polls` 为 0 说明连不上登录服务。用户完成后再运行一次 `login wait`。
   - 退出码 4：本次登录已超时或失效，从第 1 步重新开始。
   - 退出码 5：登录的账号没有 Coding Plan，或不是套餐所在的账号。如实告诉用户；要换账号时重新运行 `login start`。

`login wait` 默认最多等 90 秒，到时间返回 `pending` 和剩余时间 `remaining_sec`，链接还有效时接着运行即可。`--timeout-sec` 可以调整，但不要超过前台命令的时间限制。

授权没有完成时，按用户在浏览器里看到的现象处理：

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 授权页上的账号不是带套餐的那个 | 浏览器里登录的是别的账号 | 请用户在授权页点“切换账号”，或换 `--provider` 重新发起 |
| 自动打开的页面提示缺少参数，或地址在第一个 `&` 处就结束了 | 浏览器收到的链接不完整 | 请用户改用 `authorize_url` 手动打开；仍不完整就加 `--no-browser` 重新发起，再把链接交给用户 |
| 点“同意 / 继续”后提示跳转应用失败 | 多半是页面由不完整的链接打开；完整链接下仍如此时原因不明 | 先确认用户用的是完整链接；是的话换 `--provider` 重新发起，还不行就如实告诉用户 |
| 页面一直停在登录页 | 还没有登录 | 请用户先登录，登录后才会出现授权请求 |

需要确认身份和剩余额度时运行 `node "${PLUGIN_DIR}/scripts/zcode-auth.mjs" verify`。它调用免费的额度接口，返回 `quota`（已用、上限、剩余）；退出码 4 表示登录已失效，需要重新登录，5 表示账号没有 Coding Plan，重新登录解决不了，如实告诉用户。

用户要求退出时运行 `node "${PLUGIN_DIR}/scripts/zcode-auth.mjs" logout`，它只清除本插件保存的登录，不影响本机 ZCode 自己的登录。

登录信息保存在 `~/.somnia/zcode-auth`，用系统凭据库里的密钥加密，绑定当前系统用户。
