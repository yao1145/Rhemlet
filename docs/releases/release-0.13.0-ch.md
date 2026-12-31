# Rhemlet 0.13.0

**中文** · [English](release-0.13.0-en.md)

`@rhemlet/engine@0.13.0`（2026-12-31）将当前语法标识更新为 `v1`，同时继续接受 `local-draft-4` 源码与状态文件。本版本新增 6 个轻量数据变换与统计内置函数、动态只读 `kind: 'table'` SDK 组件属性、按文档能力裁剪的离线与简化 HTML 导出，以及增量编译与容错阅读器的性能优化。配套编辑器为 `@rhemlet/editor@0.6.0`，引擎 peer 为 `^0.13.0`，分析 Worker 使用引擎 `0.13.0` 构建。SDK、组块和主题协议保持不变，Wasm ABI 仍为 `10`。

## 核心亮点

- 采用 `v1` 语法标识并兼容 `local-draft-4`：`LOCAL_SYNTAX_VERSION` 现为 `'v1'`。既有 `<!-- rhemlet: local-draft-4 -->` 与 `<!-- reactive-md: local-draft-4 -->` 声明（含 `+ macros`）继续有效。
- 数据变换与统计内置函数及只读表格属性：新增 `select`、`derive`、`variance`、`stddev`、`median`、`quantile` 表达式函数，以及解析为冻结 `LocalTable` 快照的动态只读 `kind: 'table'` 组件属性。
- 按文档能力裁剪的离线与简化 HTML 导出：`rhemlet build` 检查完整编译结果并只打包文档用到的运行时，新增 `--profile simplify` 与无损 gzip 运行时编码。
- Compiler V3 与预览性能：在非默认编译选项下保留 V3 快速路径，在无错误的宽松预览中保留检查点，并在容错阅读器中复用已验证的正文偏移。

## 新增

- 在 `VARIABLE_FUNCTION_NAMES`、能力清单、作者补全与中英文参考文档中注册 6 个通用轻量表达式内置函数：
  - `select(table, ...columns)` 按参数顺序投影不重复的字面量列名，保持行顺序。
  - `derive(table, name, expression)` 在末尾追加一列行作用域标量（含可推断基础类型的可空分支）。
  - `variance(values, mode?)` 计算样本方差（`n - 1`，长度 < 2 返回 `null`）或总体方差 `'population'`（`n`，长度为 1 返回 `0`，空数组返回 `null`），使用 Welford 递推并拒绝非有限中间值。
  - `stddev(values, mode?)` 返回 `variance(values, mode?)` 的平方根。
  - `median(values)` 等价于 `quantile(values, 0.5)`。
  - `quantile(values, p)` 在排序副本上对有限 `p ∈ [0, 1]` 按 `(n - 1) * p` 做线性插值。
- 公开 SDK 支持动态只读 `kind: 'table'` 组件属性，在清单校验、编译器类型检查、React/SSR 渲染、Worker 选项快照与导出中统一解析为冻结 `LocalTable` 快照。`@rhemlet/engine/sdk` 导出 `LocalTable`、`LocalRecord`、`LocalField` 与 `LocalScalar`。
- 自适应离线与简化 HTML 导出：
  - `rhemlet build` 默认生成 **full** 离线导出，检查完整编译结果（含初始隐藏分支）。纯正文与静态公式输出无脚本 HTML；表单与 19 个基础组件运行在精简 React 播放器与校验后的预编译 IR 上，不嵌入 Rust/Wasm 编译器、作者脚本 VM、KaTeX 排版器、代码高亮器或图解引擎。仅在需要时内嵌 KaTeX CSS 与 WOFF2 字体。
  - `rhemlet build --profile simplify` 链接字节匹配的已发布 core/print CSS 及锁定版本的 KaTeX 样式表与字体（附带 SRI 与匿名 CORS），仅内联精简交互播放器。使用图解、函数图像、高亮代码、宏、源码恢复、作者脚本、自定义注册表或未识别特性的文档保留完整离线宿主并报告回退原因。
  - 较大的交互式运行时以 Base64 形式无损 gzip 压缩存储，并附带内联解压器与内置 JavaScript 回退。传入 `runtimeEncoding: 'plain'`（或 CLI 参数 `--runtime-encoding plain`）可输出未压缩运行时。
  - `inspectShareableExport({ source, compiled, mode, compileOptions })` 供 SDK 与 Demo 在加载资源前检查导出需求。`createShareableHtml` 接受 `profile` 与 `simplifyAssets`；资源清单新增 `simplify-runtime`、`core-css`、`print-css`、`offline-math-css` 与 `adaptive-notices`。

## 变更

- 当前语法标识为 `v1`，并随包提供 `examples/conformance/v1.json` 一致性用例。读取旧 `local-draft-4` 声明时，`declaredVersion` 保留 `'local-draft-4'`，`effectiveVersion` 和编译结果的 `syntaxVersion` 返回 `'v1'`。迁移工具将 `local-draft-4` 与 `v1` 视为等价修订，返回 `needsMigration: false` 并保留原文。新状态文件写入 `v1`；读取端继续接受 `local-draft-4` 并校验源码摘要。
- 导出 HTML 中的第三方许可声明存放在惰性模板中，仅保留实际随文件分发的播放器与资源声明；相同的 MIT 授权与免责声明合并展示在各自版权行之下。
- README 生态表格补充 VS Code 扩展（`rhemlet.rhemlet-vscode`），并更新内嵌 720p 演示视频。
- 性能总览新增选项边界矩阵，覆盖非默认编译选项下的 Compiler V3 快速路径。

## 性能

- 在单次编译、增量会话编辑与实时编辑中保留非默认编译选项下的 Compiler V3 快速路径（`src/compiler/core/incremental/document-edit.ts`、`src/compiler/core/session/compiler.ts`、`src/compiler/frontends/wasm/live-edit.ts`、`one-shot.ts` 与 `sdk-one-shot.ts`）。
- 在无错误的宽松预览（`strict: false`）中保留检查点，避免编辑干净文档时触发不必要的全量重解析。
- 在容错阅读器中复用已验证的正文偏移（`src/react/rendering/document/LocalDocumentViewCore.tsx` 与 `range-reuse.ts`）。

## 兼容性与协议

- 包配对：`@rhemlet/engine@0.13.0` 与 `@rhemlet/editor@0.6.0` 配对（引擎 peer 为 `^0.13.0`）。编辑器 `0.6.0` 的分析 Worker 使用引擎 `0.13.0` 构建。兼容性清单将 `previous` 记录为引擎 `0.12.2` 搭配编辑器 `0.5.2`（`enginePeer` 为 `^0.12.2`）。
- 语法修订：`LOCAL_SYNTAX_VERSION` 为 `'v1'`，同时接受 `v1` 与旧名称 `local-draft-4` 的声明和状态文件。既有 `local-draft-4` 文档无需修改。
- 其他协议保持不变：SDK 契约 `0.7.0`（`LOCAL_SDK_VERSION`）、组块协议 `component-protocol-3`（`rhemlet-component/v1`）、主题协议 `rhemlet-theme-1`（`LOCAL_THEME_PROTOCOL`）、参数状态 `rhemlet-state/v1`、宏状态 `rhemlet-macro-state/v1`、预编译 IR `rhemlet-ir/v1` 与 Worker 补丁协议 `patch-v1`。
- Wasm ABI 与运行环境：`compiler-v3/src/lib.rs` 中的 `ABI_VERSION` 保持 `10`，自 `0.12.2` 以来未变。Node `>=22.12.0`、纯 ESM 打包、React `^19.0.0` 及可选 Vite `^8.0.0` peer 均保持不变。

更多细节见[公开接口参考](../reference/public-api-ch.md)、[语法规范](../reference/local-interaction-syntax-ch.md)、[分享与静态导出](../integration/shareable-export-ch.md)、[源码修订与迁移](../compatibility/source-versioning-ch.md)和[兼容性说明](../compatibility/compatibility-ch.md)。上一版本见 [0.12.2 发布说明](release-0.12.2-ch.md)。

## 升级说明

使用捆绑作者分析 Worker 时，请安装匹配的引擎和编辑器：

```sh
npm install @rhemlet/engine@0.13.0 @rhemlet/editor@0.6.0 react@^19.0.0 react-dom@^19.0.0
```

- 同时升级引擎和编辑器。编辑器 `0.6.0` 将引擎 peer 设为 `^0.13.0`，并用引擎 `0.13.0` 构建分析 Worker。
- 页面资源、编译 Worker 脚本以及外置 Wasm 资产 URL 请从同一份 `0.13.0` 构建产物一起部署。
- 请重建由旧版本生成的预编译 `.rmdc` 文件（`rhemlet-ir/v1`）和交互式 standalone HTML。`header.engine` 与 `0.13.0` 不同时，`readLocalPrecompiled` 返回 `{ ok: false, reason: 'version' }`；交互式 standalone HTML 也使用 `LOCAL_ENGINE_VERSION` 封印离线 IR。
- 声明 `local-draft-4` 的既有 `.rmd` 源码及其 `rhemlet-state/v1` 参数文件无需迁移即可继续使用；新导出的状态文件写入语法版本 `v1`。
- 声明 `@rhemlet/engine` 为 peer 依赖的扩展包应将范围更新至包含 `^0.13.0`。仓库内 4 个示例夹具（`game-2048-package`、`tetris-package`、`sci-fi-theme`、`p4-discount-selector`）已更新为 `"@rhemlet/engine": "^0.13.0"`。
