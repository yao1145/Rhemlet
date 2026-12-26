# Rhemlet 0.12.0

**中文** · [English](release-0.12.0-en.md)

本次次版本将引擎插件化为三种装配，新增结构化数据与交互宏支持，并降低各装配的启动与包体积开销。

## 引擎插件化与三种装配

- `@rhemlet/engine/lite` 通过 `createRhemlet()` 从空组件注册表启动，内置 CommonMark、Rhemlet 声明、表达式、宏、JS 增量编译、运行时与 React；引擎能力和组件按需安装。能力插件位于 `@rhemlet/engine/plugins/`（`math`、`highlight`、`html`、`gfm`、`planner`、`compiler-v3`、`compiler-v3-external`），组件插件位于 `@rhemlet/engine/plugins/standard` 及官方组件包。Lite 同时提供 `@rhemlet/engine/lite/compiler`、`@rhemlet/engine/lite/worker`、`@rhemlet/engine/lite/server` 和 `@rhemlet/engine/lite/standalone` 入口。
- `Standard (minimal)`（`@rhemlet/engine/react/minimal`）是精简的 19 组件装配，内置 GFM、KaTeX 数学、同步代码高亮与 JS 会话，并与完整的默认组件和服务解耦。
- `Standard (default)`（`@rhemlet/engine/react` 与根入口 `@rhemlet/engine`）仍是开箱可用的完整装配，提供 49 个组件、完整语言与自动后端选择。三种装配共用 `src/assemblies/` 中的编译与运行时核心。
- 旧入口 `@rhemlet/engine/compiler`、`@rhemlet/engine/compiler/standard`、`@rhemlet/engine/react/packed` 与 `@rhemlet/engine/presets/default/packs/react/*` 带有 `@deprecated` 标记。新项目使用 `@rhemlet/engine/lite/compiler`、`@rhemlet/engine/lite`、`@rhemlet/engine/plugins/standard/*` 与 `@rhemlet/engine/plugins/standard/component/*`。

**Minimal 行为变化。** `@rhemlet/engine/react/minimal` 现在默认使用 JS 会话，忽略 `compilerBackend`，原生 HTML 按转义文本显示。需要完整 HTML 或 Rust/Wasm V3 编译器时，从 `@rhemlet/engine/react/minimal` 通过 `createRhemlet` 添加 `html`、`planner` 或 `compiler-v3` 插件，或使用 `@rhemlet/engine/react` 获得 Standard。

## 结构化数据与交互宏

- `<dataset>` 接受 `types` 属性，列出 `string`、`number`、`boolean` 列类型。类型化记录支持字段访问、`filter`、`map`、稳定排序 `sortBy`、`summarize` 与 `lookup`，并可作为 `data-table` 和 `chart` 的 `rows`。空单元格读作 `null`，记录值接入现有的数组、表格与图表路径。
- `@rhemlet/engine/authoring` 的 `importLocalDataset` 将 CSV 或 JSON 快照导入为可编辑的 `<dataset>` 与 `<data-table>` 源码。参见[示例报告](../../examples/local/structured-samples.rmd)与[结构化数据 RFC](../development/structured-data-ch.md)。
- 交互宏在 `local-draft-4` 下默认启用；`<macro>` 与 `<use>` 不再需要源码前导区指令。

## 性能与兼容性

- `Standard (minimal)` 降低常见交互文档的初始 JS 体积与启动开销。在 2026-12-20 的 Rocky Linux 基线上，它相对 `Standard (default)` 在指定的 60 节夹具上节省 193.3 KiB gzip 初始 JavaScript，并缩短至两帧耗时 122.8 ms（-13.2%）。库侧生产包体积为 `@rhemlet/engine/lite` 261.56 KiB gzip、`@rhemlet/engine/lite/compiler` 200.82 KiB gzip、`@rhemlet/engine/react/minimal` 517.14 KiB gzip。详见[性能测试总览](../development/performance-overview-ch.md)与 `benchmarks/` 中的浓缩摘要。
- 编译器 V3 收窄 `nativeHtml` 守卫，并在超节点预算的解析中提前结束。内嵌 Wasm 通过原生字节 API 解码，Lite 适配器边界、宿主适配器和共享编译器装配得到统一与加固。
- 配套编辑器为 `@rhemlet/editor@0.5.0`，引擎 peer 为 `^0.12.0`（由 0.4.2 升级）。它新增 `onInsertImage` 与 `onSelectionChange` 钩子、供 CSP 受限宿主使用的 `createCompletionWorker`，将内置 CodeMirror 包移入 `devDependencies`，并校验 vendor 归档。
- 协议保持不变：语法 `local-draft-4`、SDK `0.7.0`、组块协议 `component-protocol-3`、主题协议 `rhemlet-theme-1`。现有文档源码与状态文件无需迁移。

使用捆绑作者分析 Worker 时，请安装匹配的引擎和编辑器：

```sh
npm install @rhemlet/engine@0.12.0 @rhemlet/editor@0.5.0 react@^19.0.0 react-dom@^19.0.0
```

页面与 Worker 资源需一起部署。用不同引擎包构建过的预编译文档与 standalone HTML 需要重建。上一版本说明见 [0.11.3 发布说明](release-0.11.3-ch.md)。适用路径见[公开接口参考](../reference/public-api-ch.md)、[引擎架构图谱](../development/architecture-map-ch.md)、[语法规范](../reference/local-interaction-syntax-ch.md)、[兼容性说明](../compatibility/compatibility-ch.md)和 [React 源码编辑器](../integration/editor-ch.md)。
