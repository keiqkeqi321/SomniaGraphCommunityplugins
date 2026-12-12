# SomniaGraphCommunityplugins

存放 SomniaGraph 官方维护的社区插件。主工程 [somniagraph-ts](https://github.com/keiqkeqi321/somniagraph-ts) 只保留随安装包分发的内置插件和格式示例，不保留这些插件的源码。

## 目录约定

每个插件一个目录，放在 `plugins/` 下，根目录有 `plugin.json`，Skill 放在 `skills/<名称>/SKILL.md`，由清单的 `skills: "./skills"` 声明。目录结构与主工程 `examples/plugins/` 下的示例相同，格式规则见主工程的 `docs/plugins.md`。

## 插件

| 插件 | 版本 | 说明 |
| --- | --- | --- |
| [`zcode-generation`](plugins/zcode-generation) | 1.0.3 | 通过 ZCode 登录使用 Seedream 生图、Seedance 生视频和 Hyper3D 生成 3D 模型。安装前请阅读该插件 README 的「使用风险」 |

## 打包与上架

打包和校验工具都在主工程里，本仓库不另带一份。在主工程根目录运行：

```powershell
npm run build:packages
node scripts/plugin.mjs package <本仓库路径>/plugins/<插件名>
```

产物在主工程的 `var/plugin-builds/<插件名>-<版本>.zip`，在 Cloud Console 的「插件包」页上传。同名同版本发布后不可替换，改动插件前先升 `plugin.json` 的版本号。
