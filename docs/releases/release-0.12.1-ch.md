# ReactiveMD 0.12.1

**中文** · [English](release-0.12.1-en.md)

> 历史发布记录，保留当时的包名与命令。当前 Rhemlet 的安装方式见[中文指南](../../README-ch.md)。

本补丁基于 0.12.0，为静态 Markdown 加入 Compiler V3 HTML Islands，延迟代码与公式高亮，拆分共享样式表，并降低渐进渲染与 Worker 传输开销。

- Compiler V3 用 Rust/Wasm 把连续的静态 Markdown 区段生成经清理、分块的 HTML island 节点。标题、段落、分隔线、列表、引用、GFM 表格和可选的围栏代码块成为 `htmlIsland` 节点；响应式语法、组件、公式、原生 HTML、实体、图片、脚注、不安全 URL 与有歧义的行内 Markdown 保留为 React 节点。`LocalReactiveDocument` 在未启用源码导航、URL 策略、图片解析、跟踪、流式编译与嵌入时，于 V3 下默认启用 HTML island；传入 `htmlIslands: false` 可关闭。`htmlIslands` 编译选项接受 `true` 或 `includeCodeBlocks`、`locale` 与 `staticMode`，`LocalNode.islandMeta` 携带块数量、估算高度、标题元数据与代码标记。选项与节点元数据见[公开接口参考](../reference/public-api-ch.md)。
- React 渲染器通过 `HtmlIslandView` 挂载 island，提供首屏分块、复制按钮、标题源码位置、屏外代码延迟高亮与 SSR 输出。拆分后的 `reactive-md/styles/core.css`、`reactive-md/styles/math.css` 与 `reactive-md/styles/visuals.css` 入口让宿主分别加载文档核心样式、带外置 woff2 字体的 KaTeX 以及可视组件样式；`reactive-md/styles.css` 保留完整样式包。`LocalReactiveDocumentV2Lazy` 按需加载代码高亮。
- 代码高亮在前两帧之后，通过共享的 IntersectionObserver 与空闲队列延迟加载屏外未缓存代码围栏；编译期 KaTeX 校验与 React 渲染共享有界 LRU 缓存（512 项、4 MiB）。渐进渲染估算折行的 CJK 与拉丁文本行数，并扩大仅屏幕生效的屏外收纳规则，同时保留打印覆盖。
- Worker 传输与编译在快照和选项键中保留 `htmlIslands`，移除 `compileOptions.observer` 快速路径守卫，并加速普通编译数据与扁平 Worker 传输。Wasm ABI 为 10，内嵌模块与外置资产随引擎包一起更新。
- 配套编辑器为 `reactive-md-editor@0.5.1`，引擎 peer 为 `^0.12.1`；它使用引擎 0.12.1 构建分析 Worker，编辑器 API 不变。在 2026-12-22 Rocky Linux 基线上，`Standard (minimal)` 在列出的 60 节夹具上相比 `Standard (default)` 节省 220.6 KiB gzip 初始 JavaScript 与 117.5 ms（-12.9%）至两帧时间；库产物中 `reactive-md/lite` 为 264.44 KiB gzip，`reactive-md/lite/compiler` 为 201.04 KiB gzip，`reactive-md/react/minimal` 为 520.29 KiB gzip。详见[性能概览](../development/performance-overview-ch.md)与 `benchmarks/` 中的精简摘要。

使用捆绑作者分析 Worker 时，请安装匹配的引擎和编辑器：

```sh
npm install reactive-md@0.12.1 reactive-md-editor@0.5.1 react@^19.0.0 react-dom@^19.0.0
```

页面与 Worker 资源需一起部署。用不同引擎包构建过的预编译文档与 standalone HTML 需要重建。语法修订仍为 `local-draft-4`，SDK 契约仍为 `0.7.0`，组块与主题协议不变。上一版本说明见 [0.12.0 发布说明](release-0.12.0-ch.md)。适用路径见[公开接口参考](../reference/public-api-ch.md)、[引擎架构图](../development/architecture-map-ch.md)、[编译器与 Worker 接入](../integration/compiler-ch.md)和[兼容性说明](../compatibility/compatibility-ch.md)。
