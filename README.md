# SomniaGraphCommunityplugins

存放 SomniaGraph 官方维护的社区插件。主工程 [somniagraph-ts](https://github.com/keiqkeqi321/somniagraph-ts) 只保留随安装包分发的内置插件和格式示例，不保留这些插件的源码。

## 目录约定

每个插件一个目录，放在 `plugins/` 下，根目录有 `plugin.json`。目录结构与主工程 `examples/plugins/` 下的示例相同，格式规则见主工程的 `docs/plugins.md`。

## 插件

| 插件 | 版本 | 说明 |
| --- | --- | --- |
| [`zcode-generation`](plugins/zcode-generation) | 1.0.2 | 通过 ZCode 登录使用 Seedream 生图、Seedance 生视频和 Hyper3D 生成 3D 模型。安装前请阅读该插件 README 的「使用风险」 |
| [`pdf`](plugins/pdf) | 0.2.11 | PDF 制作：报告、简历、海报、封面的排版与渲染输出，以及既有 PDF 的提取、合并、拆分与表单填写 |
| [`documents`](plugins/documents) | 0.2.10 | Word（DOCX）文档的制作、编辑、排版、审阅与批注 |
| [`spreadsheets`](plugins/spreadsheets) | 0.2.10 | Excel（XLSX）电子表格的制作、编辑、分析与图表 |
| [`presentations`](plugins/presentations) | 0.2.10 | PowerPoint（PPTX）演示文稿的制作、编辑与排版 |
| [`github`](plugins/github) | 0.1.4 | 基于 GitHub CLI 的工作流：提交、PR、Issue、Release、Actions、仓库与 Codespaces |
| [`gitlab`](plugins/gitlab) | 0.1.3 | 基于 GitLab CLI 的工作流：Merge Request、Issue、CI/CD、仓库、Release 与 API |
| [`alibaba-cloud-cli`](plugins/alibaba-cloud-cli) | 0.1.2 | 阿里云 CLI 工作流：凭证与 profile 配置，并安全执行云资源查询和操作 |
| [`lark-cli`](plugins/lark-cli) | 0.1.2 | 飞书 / Lark CLI 工作流：文档、表格、多维表格、日历、消息等资源 |
| [`cloudbase-skills`](plugins/cloudbase-skills) | 0.1.0 | 腾讯云 CloudBase 开发技能与 MCP 集成，覆盖 Web、小程序、数据库、云函数、云托管、存储与 AI 项目 |
| [`obsidian`](plugins/obsidian) | 0.1.2 | Obsidian 笔记写作：Bases、JSON Canvas、Excalidraw 与 Mermaid 图表，以及 Obsidian CLI 的准备与使用 |
| [`unity`](plugins/unity) | 0.1.6 | Unity 场景搭建、物体与资源编辑、C# 脚本编写，以及游戏原型的运行与调试 |
| [`godot`](plugins/godot) | 0.4.0 | 使用官方 Godot CLI 开发游戏，并在原版桌面编辑器中查看每轮场景与运行效果 |
| [`unreal-engine`](plugins/unreal-engine) | 0.1.3 | 连接本机 Unreal Editor，读写场景对象、蓝图、材质等编辑器状态，并扩展 UE 工具集 |
| [`blender`](plugins/blender) | 0.4.1 | 使用官方 Blender CLI，逐轮打开界面建模，实际看图后调整同一项目 |
| [`hyper3d-rodin`](plugins/hyper3d-rodin) | 0.1.1 | 用 Hyper3D Rodin 把文字或参考图片生成 3D 模型，拆分模型部件并下载到项目 |

这些插件按 [ZCode](https://github.com/zai-org/ZCode) 官方市场的同名插件收录，保留上游版本号、许可证与
`SOURCE.md` 的来源说明；为适配本宿主所做的改动记在各自的 `SOURCE.md`。

## 打包与上架

打包和校验工具都在主工程里，本仓库不另带一份。在主工程根目录运行：

```powershell
npm run build:packages
node scripts/plugin.mjs package <本仓库路径>/plugins/<插件名>
```

产物在主工程的 `var/plugin-builds/<插件名>-<版本>.zip`，在 Cloud Console 的「插件包」页上传。同名同版本发布后不可替换，改动插件前先升 `plugin.json` 的版本号。
