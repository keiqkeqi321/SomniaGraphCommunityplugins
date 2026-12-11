# zcode-generation

SomniaGraph 官方社区插件，带鉴权的多 Skill 组合。四个 Skill 同属一个插件，在「应用插件」整体启停。

| 组件 | Skill | 用途 |
| --- | --- | --- |
| `zcode-auth` | `zcode-auth` | 检查、登录、核实 ZCode 身份 |
| `seedream` | `seedream` | 按文字生成图片，或按参考图改图 |
| `seedance` | `seedance` | 按文字生成短视频 |
| `hyper3d` | `hyper3d` | 生成 3D 模型、智能低模、重新贴图、绑骨与动画 |

## 使用风险

安装前请了解：

- **消耗额度**：生成任务消耗你自己的 ZCode Coding Plan 额度。
- **不在指定工具清单内**：本插件是非官方实现，SomniaGraph 也不在智谱 Coding Plan 的指定工具清单内。按智谱的[使用须知](https://docs.bigmodel.cn/cn/coding-plan/usage-notes)，“GLM Coding Plan 仅限在指定工具与产品环境中使用，用于非支持工具将被限制权益”；[指定工具清单](https://docs.bigmodel.cn/cn/coding-plan/tool/others.md)以智谱官网为准。账号可能因此被限制，是否使用请自行判断。
- **读取本机 ZCode 的登录**：本机 ZCode 已登录时，只读使用它的登录凭据，不写入；没有时在浏览器里登录 Z.ai 账号，结果加密保存在 `~/.somnia/zcode-auth`。
- **依赖内部接口**：调用的是 ZCode 的内部接口，按其开源实现还原；对方调整后可能失效，需要随插件版本更新。

## 鉴权

脚本调用的是 ZCode 服务端的工具接口，身份来自请求头里的两组凭证：ZCode 登录的 JWT 和套餐凭证。取用顺序：

1. 本机 ZCode 已登录时，直接读它的共享凭据库（只读，不写入），不需要在本插件再登录。
2. 本机没有可用登录，或 ZCode 的登录已被服务端判定失效时，改用本插件自己保存的登录。
3. 两份都没有时，由 Agent 加载 `zcode-auth` 引导用户登录：走 ZCode 客户端「浏览器授权」同款的登录流程（发起、浏览器授权、轮询），不要求安装 ZCode。默认登录 Z.ai 中国区账号，与 ZCode 国内版一致；Z.ai 国际账号和 BigModel 开放平台账号用 `--provider` 指定。登录结果保存在 `~/.somnia/zcode-auth`，用系统凭据库里的密钥加密。

凭证只在脚本运行时读入内存，不打印、不写日志、不进命令行参数。安装和启用插件不等于已登录或已订阅；生成任务消耗用户 ZCode Coding Plan 的额度。

## 运行依赖

插件只分发 Skill 与脚本，不携带 `node_modules`。运行需要 Node.js 18 或更高版本，以及固定版本的 `@napi-rs/keyring`（访问系统凭据库的原生模块）。后者由 `zcode-auth` 的 `setup` 经现有本机权限链按需安装到受管数据目录的 `tools/zcode-generation/` 下（未注入受管目录时是 `~/.somnia/tools/zcode-generation/`），不修改插件目录，也不修改 PATH。

本机参考素材和输出位置都限定在工作区内。当前只支持个人版 Coding Plan，团队版需要的 Organization / Project 头尚未实现。

## 打包

打包工具在主工程里。在 [somniagraph-ts](https://github.com/keiqkeqi321/somniagraph-ts) 的根目录运行，路径指向本仓库的本地克隆：

```powershell
npm run build:packages
node scripts/package-plugin.mjs <本仓库路径>/plugins/zcode-generation
```

产物在主工程的 `var/plugin-builds/zcode-generation-<版本>.zip`。在 Cloud Console「插件包」上传，App「应用插件」安装。同名同版本发布后不可替换，改动前先升 `plugin.json` 的版本号。安装后 Skill 名带 `p_zcode-generation_` 前缀，`${PLUGIN_DIR}` 被替换为该版本的插件内容目录。

## 验证

在本仓库根目录运行：

```powershell
node plugins/zcode-generation/scripts/zcode-auth.mjs status
node plugins/zcode-generation/scripts/zcode-auth.mjs setup
node plugins/zcode-generation/scripts/zcode-auth.mjs verify
node plugins/zcode-generation/scripts/hyper3d.mjs animations
```

前三条依次是本地检查、安装依赖、向服务端核实身份；最后一条查询预设动画库。这些都不消耗生成额度。各生成命令加 `--dry-run` 只校验参数。

## 来源

鉴权与请求协议移植自 ZCode 开源实现及其官方插件，均为 Apache-2.0，出处和许可见 [SOURCE.md](SOURCE.md) 与 [LICENSE-ZCode.txt](LICENSE-ZCode.txt)。
