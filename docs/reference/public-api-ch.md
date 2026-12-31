# 公开接口参考

**中文** · [English](public-api-en.md)

本页汇总 Rhemlet 对外部开发者开放的全部接口：包入口、命令行、浏览器协议和编辑器包。选择入口时先查这里，再看对应主题文档。

工作区包含三个包，各自独立版本、独立发布流程。

| 包 | 版本 | 职责 |
| --- | --- | --- |
| `@rhemlet/engine` | `0.12.2` | 编译器、运行时、作者服务、SDK、React 与 SSR 渲染、导出、构建适配 |
| `@rhemlet/editor` | `0.5.2` | CodeMirror 6 源码编辑器、工具栏、编辑器侧导航 |
| `rhemlet-demo` | 私有 | 站点、示例与部署，不提供对外接口 |

引擎只提供 ESM 入口，Node 侧要求 Node.js 22.12 或更新版本。React 19 与 Vite 8 都是可选 peer，各自只服务一部分入口。

## 快速索引

| 入口 | 类型 | 需要 React | 仅 Node | 一句话用途 |
| --- | --- | --- | --- | --- |
| `@rhemlet/engine` | ESM | 否 | 否 | 完整核心面：单次与流式编译、增量会话、运行时、状态、Worker、可分享 HTML |
| `@rhemlet/engine/compiler` | ESM | 否 | 否 | 单次语义编译，不带默认预设（已弃用） |
| `@rhemlet/engine/compiler/standard` | ESM | 否 | 否 | 单次编译，带 GFM、原生 HTML、KaTeX 与默认预设（已弃用） |
| `@rhemlet/engine/compiler/session` | ESM | 否 | 否 | 有状态的逐文档编译会话，复用未变块并可销毁 |
| `@rhemlet/engine/scan` | ESM | 否 | 否 | 只读源码分析，返回标记、绑定与 UTF-16 范围 |
| `@rhemlet/engine/worker-pool` | ESM | 否 | 否 | 通过有界 Worker 队列编译多份文档 |
| `@rhemlet/engine/worker-client` | ESM | 否 | 否 | 以 Worker 优先的 Standard 编译调度器，按需异步加载回退 |
| `@rhemlet/engine/react` | ESM | 是 | 否 | React 文档渲染器与组件开发接口 |
| `@rhemlet/engine/react/worker-render` | ESM | 是 | 否 | 面向已编译文档的 Standard 渲染器与运行时辅助，不引入源码编译器 |
| `@rhemlet/engine/react/prepared` | ESM | 是 | 否 | 实验性浏览器 IR 预准备 Standard 视图与宿主 |
| `@rhemlet/engine/react/code-highlights` | ESM | 否 | 否 | 可选的 Worker 代码块高亮预处理，仅供渲染器使用 |
| `@rhemlet/engine/react/unstyled` | ESM | 是 | 否 | 同一渲染器，但不产生样式表副作用 |
| `@rhemlet/engine/react/minimal` | ESM | 是 | 否 | 精简版 19 组件渲染器，内置 GFM、KaTeX、同步代码高亮与 JS 会话 |
| `@rhemlet/engine/lite` | ESM | 是 | 否 | 创建空注册表，按实例安装插件并编译和渲染文档 |
| `@rhemlet/engine/lite/compiler` | ESM | 否 | 否 | 创建独立的 Lite 编译器和编辑会话 |
| `@rhemlet/engine/plugins/{math,html,highlight,gfm,planner}` | ESM | 否 | 否 | 分别提供公式、HTML、代码高亮、GFM 和分块规划 |
| `@rhemlet/engine/plugins/{compiler-v3,compiler-v3-external}` | ESM | 否 | 否 | 选择内嵌 Wasm 或传入已加载的模块 |
| `@rhemlet/engine/plugins/standard` | ESM | 是 | 否 | 安装 Standard 全部 49 个组件 |
| `@rhemlet/engine/plugins/standard/<pack>` | ESM | 是 | 否 | 安装一组组件及其样式资源 |
| `@rhemlet/engine/plugins/standard/component/<name>` | ESM | 是 | 否 | 按标签名安装单个组件 |
| `@rhemlet/engine/react/packed` | ESM | 是 | 否 | 组合和渲染宿主选定的 React 预设（已弃用） |
| `@rhemlet/engine/react/static` | ESM | 是 | 否 | 渲染编译器判定可静态输出的文档，无需运行时或编译会话 |
| `@rhemlet/engine/react/static/server` | ESM | 是 | 是 | 将同一静态视图渲染为可水合的服务端标记 |
| `@rhemlet/engine/react/server` | ESM | 是 | 是 | 严格 SSR 适配器，返回标记或诊断 |
| `@rhemlet/engine/react/runtime` | ESM | 是 | 否 | 面向组件的 React hooks：计时、帧、滑动、按键、状态 |
| `@rhemlet/engine/sdk` | ESM | 否 | 否 | 组件、预设与主题清单定义及校验 |
| `@rhemlet/engine/contracts` | ESM | 否 | 否 | 纯跨阶段类型与辅助函数：资源上限、组件内核、schema、颜色与 HTML 名称 |
| `@rhemlet/engine/presets/default` | ESM | 否 | 否 | 49 个组件的默认预设（纯数据） |
| `@rhemlet/engine/presets/default/packs` | ESM | 否 | 否 | 默认预设的四个命名子集 |
| `@rhemlet/engine/presets/default/packs/react/<pack>` | ESM | 是 | 否 | `controls`、`layout`、`data` 或 `visuals` 的 React 实现与 CSS 资源（已弃用） |
| `@rhemlet/engine/presets/minimal` | ESM | 否 | 否 | 19 个组件的精简预设 |
| `@rhemlet/engine/presets/minimal/react` | ESM | 是 | 否 | 精简预设的 React 实现 |
| `@rhemlet/engine/plugins/*` | ESM | 是 | 否 | 八个可选官方组件包 |
| `@rhemlet/engine/authoring` | ESM | 否 | 否 | 分析、补全、重命名、格式化、目录、能力清单、工具栏命令 |
| `@rhemlet/engine/mcp` | ESM | 否 | 是 | Agent 工具集与零依赖 MCP JSON-RPC 2.0 stdio 服务 |
| `@rhemlet/engine/export` | ESM | 否 | 部分 | 导出预检、可分享 HTML、bundle 封印、恢复要求 |
| `@rhemlet/engine/export-assets` | ESM | 否 | 是 | 定位导出所需的样式表、notices 与运行时 |
| `@rhemlet/engine/build` | ESM | 否 | 是 | 通过 Vite 构建离线交互 bundle |
| `@rhemlet/engine/vite` | ESM | 否 | 是 | 目录发现与虚拟模块的 Vite 插件 |
| `@rhemlet/engine/vite/client` | 类型 | — | — | 虚拟模块的声明 |
| `@rhemlet/engine/standalone` | ESM | 是 | 否 | 独立运行时的编程式挂载接口 |
| `@rhemlet/engine/standalone/host` | ESM | 是 | 否 | 绑定固定 React 配置的挂载接口 |
| `@rhemlet/engine/testing` | ESM | 否 | 否 | 清单与行为合规运行器 |
| `@rhemlet/engine/testing/react` | ESM | 是 | 是 | 静态与 SSR 合规运行器 |
| `@rhemlet/engine/testing/browser` | ESM | 否 | 否 | 浏览器生命周期合规，可选 Playwright 驱动 |
| `@rhemlet/engine/runtime` | ESM | 否 | 否 | 文档标识、种子、随机、调度、组件状态注册表、网络通道 |
| `@rhemlet/engine/runtime/browser` | ESM | 否 | 否 | `localStorage` 持久化、页面隐藏刷写、HTTP/SSE、WebSocket、WebRTC 适配 |
| `@rhemlet/engine/observability` | ESM | 否 | 否 | 观察编译、Worker 和渲染事件，生成诊断与性能报告 |
| `@rhemlet/engine/pdf` | ESM | 否 | 是 | 预览：将准备好的静态 HTML 渲染为 PDF 字节 |
| `@rhemlet/engine/styles.css` | CSS | — | — | 文档、组件与主题样式 |
| `@rhemlet/engine/styles/minimal.css` | CSS | — | — | 精简预设所需样式 |
| `@rhemlet/engine/styles/core.css` | CSS | — | — | 文档、控件与主题核心样式 |
| `@rhemlet/engine/styles/math.css` | CSS | — | — | KaTeX 公式样式与外置 woff2 字体 |
| `@rhemlet/engine/styles/visuals.css` | CSS | — | — | 图表、绘图、图解与图库样式 |
| `@rhemlet/engine/screen.css` | CSS | — | — | `styles.css` 的别名 |
| `@rhemlet/engine/print.css` | CSS | — | — | 打印布局，在 `styles.css` 之后加载 |
| `@rhemlet/engine/notices` | 文件 | — | — | 生成的第三方声明 |
| `@rhemlet/engine/assets/standalone.js` | IIFE | — | — | 预构建浏览器运行时，暴露 `Rhemlet` |
| `@rhemlet/engine/package.json` | 文件 | — | — | 包元数据 |

## 编译与核心运行时

### 嵌入与多文档编译

`LocalCompileOptions.embedding` 的默认值是 `{ expressions: 'evaluate', onUnsupported: 'error', allowImages: true, allowInteractive: true, allowExternalSlots: false }`。`expressions: 'literal'` 在正文和兼容的字符串属性中保留插值定界符。通过编译 `config` 选择组件注册表，通过现有 HTML 权限字段控制原生 HTML 能力。

启用 `onUnsupported: 'fallback'` 后，受限节点和存在局部属性、组块结构、绘图、表格或导航错误的节点会降级为转义后的原文。`node.fallback` 记录诊断码和 UTF-16 范围。编译器重新检查依赖，并根据剩余节点生成运行时元数据。标题保留自己的锚点，显式锚点 ID 重复时保留第一个有效定义。资源预算超限仍会使编译失败，包括扩展 HTML 的上限。

成功编译会写入 `document.requiresRuntime` 和 `document.usedComponents`。单次编译入口的 `program` 也有这两个字段。宿主可用 `usedComponents` 在渲染前预加载组件实现和 CSS。清单按最终节点树中的首次出现顺序去重，覆盖内置、SDK 和已声明的旧式宿主组件，包含条件分支中的组件，排除编译时移除的声明、已降级为原文的节点和外部槽位名。旧编译产物可能缺少该字段。

`requiresRuntime: false` 的文档可交给 `@rhemlet/engine/react/static` 的 `LocalStaticDocumentView`，或 `@rhemlet/engine/react/static/server` 的 `renderLocalStaticMarkup`。后者成功时返回标记和诊断，失败时返回结构化诊断。字面模式支持 `<if when="true">` 和 `<if when="false">`。属性均为字面值且 manifest 声明支持静态渲染的组件可通过匹配的 `reactConfig` 渲染。缺少实现时显示占位。

使用 `hostComponents` 声明且属性为字面值、无需运行时的旧式宿主组件也支持这两个静态入口。直接传入已有的 `hostData` 和 `hostRenderer(node, data, ctx)`。回调收到原始节点及其 ID 和源范围，`ctx.runtime` 提供只读投影，`ctx.mode` 为 `'static'`，`ctx.setValue()` 返回 `false`。视图按 `kind:ref` 查找同步数据，只有 `undefined` 表示缺失。

查不到同步数据时，可传入引用稳定的 `resolveHostData({ kind, ref, signal })`。服务端和客户端首帧显示同一个加载占位，水合后才开始请求。查找参数变化或节点卸载时会取消未完成的请求。数据缺失、resolver 失败和 renderer 回调同步抛错时，只降级当前节点。浏览器还会逐节点处理 renderer 返回的 React 子树渲染异常。子树在 SSR 中抛出异常时，服务端渲染返回失败。SSR 和水合应使用一致的同步数据、renderer 和 resolver 配置。

启用 `allowExternalSlots` 后，可用 `<external slot="references" />` 声明宿主槽位。通过 `renderExternalSlot({ name, locale, range })` 同步提供内容，或由 `resolveExternalSlot({ name, signal })` 在浏览器挂载后返回 React 组件或 Promise。服务端在配置 resolver 时输出稳定的加载占位。未提供宿主渲染器的槽位显示不可用占位。宿主先确定允许的槽位名称，再加载对应实现。单个槽位渲染函数抛出异常时，该槽位通过 `onDiagnostics` 报告错误并显示不可用占位，正常兄弟节点继续渲染。槽位渲染函数或 resolver 必须在多次渲染间保持稳定；loader 按 resolver 身份缓存，内联函数会重新发起请求。服务端渲染与客户端水合必须采用同一槽位策略，确保首帧标记一致。见[静态嵌入示例](../../examples/integration/README-ch.md#静态嵌入)。

从 `@rhemlet/engine` 导入 `createLocalRuntimePool()`，可在兼容的文档与运行时选项之间复用租约。消费方卸载时释放租约，也可使用 `LocalPooledDocumentView` 由 React 生命周期管理租约。

`stableComponentKeys` 在追加更新时保留渲染父级、同级索引、节点类型和组件名均未变化的 React 槽位。实际渲染的 React 组件类型也相同时会保留实例。插入、删除和重排可能让组件重新挂载，也可能让同类型、同名的替换节点接到原槽位的状态。节点移到不同的渲染父级时，会在新父级下挂载新实例。消失的槽位会卸载。

### `@rhemlet/engine/worker-pool`

`createLocalCompilePool()` 接收 `{ documentId, revision, source, options, sourcePhase, priority }`，每份文档的 revision 递增。超过文档正文长度上限（内嵌 Markdown Base64 图片按短引用计数）的源码在入队前即以 `source-too-large` 拒绝。默认 `latest` 策略以 `superseded` 拒绝被取代的任务；同一文档的新 final 会取代较早的待处理 final，新流式快照只取代较早的流式快照并排在 final 之后。需要逐个处理 revision 时使用 `all`，并处理队列满时的 `backpressure`。文档永久关闭后调用 `release(documentId)`：取消该文档待处理的任务，并清除其 revision 链和基线，之后可复用同一 ID。协商支持 `patch-v1` 的 Worker 可复用同一文档的兼容最终稿基线；基线被回收时，池会以完整源码重试。传入 `LocalObserver` 可读取池事件，再将结果的 trace ID、文档 ID 和 revision 作为 `trace` 传给 React 视图，即可关联装载与挂载事件。

池会在完整 Worker 请求中设置 `reuseSource: true`。对超过 100,000 个 UTF-16 代码单元的文档，支持该字段的 Worker 可以返回 `sourceOmitted: true` 与空的 `document.source`，池与调度器在结果校验前用对应请求中的源码补回。未声明 `reuseSource` 的对端照常收到完整文档。

基础优先级限在 `[-10, 10]`，默认值为 `0`，每排队 100 毫秒加一分。`setPriority` 更新该文档已排队的请求，正在运行的任务继续执行。

滚动时可调用 `pool.hold()` 暂停派发文档编译，包括全量重试和本地 fallback。已派发的任务可以完成，池的预热和空闲回收继续运行。池仍按原有策略和容量接收、替换和取消任务。调用 `pool.resume()` 后，按现有优先级和排队时长恢复派发。两个方法都可重复调用。

### `@rhemlet/engine/worker-client`

以 Worker 优先的 Standard 编译客户端，不在页面启动模块图中引入编译器。值导出包括 `LocalCompileScheduler`、`compileFailureDiagnostic`、`localCompileOptionsKey`、`localWorkerOptionsKey`、`LOCAL_COMPILE_DELAY_MS` 与 `LOCAL_COMPILE_PREPARATION_DELAY_MS`，同时导出调度器选项和 Worker 协议类型。Worker 内部使用编译器 Worker 入口的 `startCompilerV3Worker`。

调度器与 Worker 交换完整结果、`patch-v1` 补丁、扁平结果和可选的作者分析。Worker 无法创建、崩溃或超过 `timeoutMs`（默认 30,000 ms）时，它会按需动态导入内置 Standard 会话回退。与根入口 `LocalCompileScheduler` 不同，首次内置回退结果是异步的，可能在 `schedule()` 返回后才完成。请通过 `onResult` 与 `onPendingChange` 观察结果（用 `onModeChange` 观察 `'worker'` 到 `'fallback'` 切换）；已取消或被取代的结果不会派发。需要在首次离线访问时恢复 Worker 故障时，请预缓存回退分块；若目标是省去编译器启动开销，同一页面不要再静态导入根入口编译器。根入口 `@rhemlet/engine` 的调度器与 `compileLocal` 行为不变。见[编译器与 Worker 接入](../integration/compiler-ch.md)。

### `@rhemlet/engine`

完整核心面。不依赖 React，不引入样式表，不需要 DOM。

| 领域 | 导出 |
| --- | --- |
| 单次编译 | `compileLocal`、`LocalCompileResult`、`LocalCompileOptions` |
| 编译缓存身份 | `localCompileCacheKey`、`LocalCompileCacheKeyOptions`、`localCompileOptionsKey` |
| 增量编辑 | `createLocalCompileSession`、`LocalCompileSession`、`LocalIncrementalStats` |
| 流式源码 | `LocalSourcePhase`、`LocalCompileStatus`；会话与调度器的阶段参数 |
| 运行时 | `createLocalRuntime`、`updateLocalRuntime`、`notifyLocalRuntime`、`LocalRuntime`、`LocalSnapshot` |
| 表达式与数学 | `compileExpression`、`LocalExpressionError`、`compileLatex`、`compilePlotFormula`、`plotFormulaKind`、`implicitGridSize`、`samplePlot`、`sampleImplicit`、`sampleParametric`、`samplePolar` |
| 诊断 | `formatLocalDiagnostic`、`LOCAL_DIAGNOSTIC_CODES`、`isLocalDiagnosticCode`、`localDiagnosticTemplate`、`localDiagnosticTemplateKeys` |
| 状态文件 | `createLocalStateFile`、`parseLocalState`、`resolveLocalState`、`applyLocalState`、`exportLocalState`、`importLocalState`、`serializeLocalState`、`LOCAL_STATE_FORMAT` |
| 状态保留 | `planLocalStateRetention`、`applyLocalStateRetention` |
| 源码版本 | `inspectLocalSourceVersion`、`checkLocalUpgrade`、`migrateLocalSource`、`LOCAL_SYNTAX_VERSION` |
| 作者服务（再导出） | `analyzeLocalSource`、`completeLocalSource`、`renameLocalBinding`、`formatLocalSource` |
| 后台编译 | `LocalCompileScheduler`、`startLocalCompileWorker`、`LOCAL_COMPILE_DELAY_MS`、`LOCAL_COMPILE_PREPARATION_DELAY_MS`、`compileFailureDiagnostic`、`localWorkerOptionsKey`、`LocalCompileOutcome`、`LocalCompileRequest`、`LocalCompileResponse` |
| 结果补丁 | `LOCAL_RESULT_PATCH_PROTOCOL`、`diffSourceEdit`、`applySourceEdit`、`encodeLocalResultPatch`、`applyLocalResultPatch` |
| 主题 | `LOCAL_THEME_PROTOCOL`、`DEFAULT_LOCAL_THEME`、`resolveLocalTheme`、`isLocalThemeName` |
| HTML 信封 | `createShareableHtml`、`resolveLocalStateBaseline`、`SHAREABLE_HTML_FORMAT`、`SHAREABLE_HTML_FORMAT_V2`、`serializeForScript`、`escapeInlineScript` |
| 组件状态 | `localSourceDigest` 及 `./export/component-state` 一族 |

宿主在内存中编译、运行并持久化文档时用这个入口。`compileLocal()` 是一次性完整编译器；`createLocalCompileSession()` 在连续编辑中复用未变动的 Markdown 块；`createLocalRuntime()` 持有参数、订阅与销毁。运行时本身不写存储、Cookie 或网络。

`LocalCompileOptions.sourcePhase` 把快照标记为 `streaming` 或 `final`；会话接受 `compile(source, options?, phase?)` 和 `compileShared(source, options?, phase?)`，`LocalCompileScheduler.schedule(source, options?, hint?, phase?)` 使用同一阶段，`final` 跳过防抖。显式阶段结果增加 `status`（`partial`、`valid`、`recovered`、`failed`），流式结果还可带 `transientDiagnostics`；暂态诊断不会出现在 `diagnostics` 中。Worker 的完整请求与响应在声明了阶段时回显 `sourcePhase`（请求字段或 options 对象均可）；未声明阶段的旧客户端省略该字段。`LocalCompileOutcome.sourcePhase` 报告该阶段，修订号保持单调递增，流式结果永不建立补丁基线。一次性 `compileLocal` 与编译器入口仍只做最终编译。

`LocalCompileOptions.htmlIslands` 启用 Compiler V3 HTML island 生成器。取值为 `true` 或包含 `includeCodeBlocks`、`locale` 与 `staticMode` 的对象时，连续的静态 Markdown 区段会成为经清理、分块的 `htmlIsland` 节点并附带 `islandMeta`；响应式语法、组件、公式、原生 HTML 与有歧义的行内 Markdown 保留为 React 节点。`LocalReactiveDocument` 在未启用源码导航、URL 策略、图片解析、跟踪、流式编译与嵌入时，于 V3 下默认启用 island；传入 `htmlIslands: false` 可保留完整 React 节点树。V2 忽略该选项。

语法确认属于 `data:image/(png|jpeg|gif|webp);base64,` 的 Markdown 位图图片目标会在 Markdown 语法解析前替换为短 `rmd-image:N` 引用。`MAX_LOCAL_DOCUMENT_LENGTH`（1,000,000 个 UTF-16 代码单元）以及语法节点、解析工作量预算作用于替换后的正文；解码后的字节数另由 `@rhemlet/engine/contracts` 中的 `MAX_INLINE_IMAGE_BYTES`（单张 16 MiB）与 `MAX_INLINE_TOTAL_BYTES`（合计 128 MiB）约束，超限报告 `local.budget` 诊断，消息键为 `local.budget.inlineImage` 或 `local.budget.inlineTotal`。图片节点不写入 `url`，而是记录指向原文的 `inlineImageRange?: SourceRange`；发布的节点与诊断范围都换算回原文 UTF-16 偏移。代码块、转义构造和普通链接按正文计数。`LocalDocumentView` 接受 `inlineImageBlobs?: boolean`，在浏览器交互预览中把长度达到 65,536 字符且校验通过的位图 data URL 在视口附近解码为 Blob 对象 URL（需要 CSP `img-src` 允许 `blob:`）；HTML 导出仍使用 data URL。见[本地模式集成](../integration/local-integration-ch.md)。

宏文档可用 `captureLocalMacroState(runtime)` 保存私有控件值。有编译文档与快照时，可调用 `createLocalMacroStateFile(document, snapshot.state)`。这两种方式都生成 `rhemlet-macro-state/v1` 文件。调用 `applyLocalState(runtime, state, { macroState })` 可在同一事务中恢复普通参数与宏私有状态。恢复要求源码的 UTF-16LE SHA-256 摘要、编译配置和全部宏私有绑定匹配。

### `@rhemlet/engine/compiler`

**入口迁移**　`@rhemlet/engine/compiler` 与 `@rhemlet/engine/compiler/standard` 已弃用。新项目按需编译用 `createRhemletCompiler`（`@rhemlet/engine/lite/compiler`），完整语言用根入口 `compileLocal`。原工厂继续返回冻结的 `CompileResult`。迁移时用 `result.ok`、`result.document` 和 `result.diagnostics` 读取 `LocalCompileResult`。`@rhemlet/engine/react/packed` 改用 `@rhemlet/engine/lite`，`presets/default/packs/react/*` 改用 `plugins/standard/*`。

单次编译器，不安装任何组件预设。保留 CommonMark、Rhemlet 结构、表达式、绑定、语义检查与资源预算。它不创建会话、Worker、定时器或缓存，也不加载 React、CSS、主题实现或预设。

```ts
import { createCompiler } from '@rhemlet/engine/compiler';

const result = createCompiler().compile('# Notes\n\nPlain Markdown.');
```

精简装配未提供的语言能力会给出明确的能力诊断，而不是静默改变语义。例如 `enableCss` 报 `local.capability.html`。

### `@rhemlet/engine/compiler/standard`

结果契约相同，但装配完整语言能力：默认预设、GFM、原生 HTML 解析与修复、Lezer 块规划、KaTeX 显示预检与绘图公式语义。宿主需要一次性完整编译、又不想引入会话、Worker 或 React 时使用它。

两个工厂都在创建时校验选项并冻结快照。非法配置抛出 `CompilerConfigurationError`。结果带 `status: 'valid' | 'recovered' | 'failed'`，以及 `ok`、`document`、`diagnostics`、`program`、`recoveries` 和检查覆盖信息。

### `@rhemlet/engine/compiler/session`

| 导出 | 用途 |
| --- | --- |
| `createLocalCompileSession` | 为每份文档创建一个增量会话 |
| `LocalCompileSession` | `compile`、`compileShared`、`stats`、`prepare`、`clear` 与 `dispose` |
| `LocalIncrementalStats` | 最近一次编译的模式、块数与耗时计数 |
| `localCompileCacheKey` | 缓存身份，涵盖源码快照、编译选项、配置、阶段和策略版本 |
| `localCompileOptionsKey` | 仅标识编译选项 |

```ts
import { createLocalCompileSession } from '@rhemlet/engine/compiler/session';

const session = createLocalCompileSession();
const result = session.compile('<number bind="count" label="数量" initial="1">\n\n合计：{{ count }}', undefined, 'final');
console.log(result.status, session.stats.mode);
session.dispose();
```

入口会加载解析器与标准编译装配。它不加载 React、CSS、DOM、Worker 调度，也不加载作者目录/命令等服务模块；标准装配可能携带预设作者数据（本地化标题、关键词与插入文本）。缓存身份仍为源码 + 选项键 + 组件配置键。编译文档对象不承诺跨版本序列化兼容。

### `@rhemlet/engine/scan`

| 导出 | 用途 |
| --- | --- |
| `analyzeLocalSource` | 只读分析标签、属性、插值、绑定与诊断 |
| `AuthorToken`、`AuthorBinding`、`AuthorAnalysis` | 结果类型；每个 `range` 都是 UTF-16 源码偏移 |

```ts
import { analyzeLocalSource } from '@rhemlet/engine/scan';

const analysis = analyzeLocalSource('<number bind="count" label="数量">');
for (const token of analysis.tokens) console.log(token.kind, token.range);
```

入口只返回数据：补全、重命名、格式化、插入模板、目录和工具栏命令仍在 `@rhemlet/engine/authoring`。其依赖图可以包含纯解析器、源码范围、编译选项、诊断与预设作者数据；不包含目录与命令服务、React、CSS 和增量会话。

## React 渲染

### `@rhemlet/engine/react`

| 导出 | 用途 |
| --- | --- |
| `LocalReactiveDocument` | 直接接收 `source` 字符串并托管运行时，文章场景的常用入口 |
| `LocalDocumentView` | 渲染宿主已编译的 `LocalDocument` 与宿主自有的 `LocalRuntime` |
| `createReactConfig`、`createReactHost` | 把组件清单绑定到 React 实现 |
| `defineReactComponent`、`defineReactComponentPackage`、`defineReactPreset`、`defaultReactPresetPackage` | 外部组件与官方组件的打包格式 |
| `reportLocalComponentError`、`safeLocalComponentEvent`、`LocalReactExtensionMissingError`、`validateLocalReactExtensions` | 组件错误与生命周期辅助 |
| 组件上下文类型 | `LocalComponentContext`、`LocalComponentRuntime`、`LocalComponentServices`、`LocalComponentBindingHandle`、`LocalComponentContent` 及值、表格、选项、本地化类型 |
| 适配原语 | `compileExpression`、`compileLatex`、`compilePlotFormula`、`samplePlot`、`sampleImplicit`、`sampleParametric`、`samplePolar`、`layoutDiagram`、`diagramEdgePath`、`TableSurface`、`LatexView`、各类上限与格式化函数 |
| 适配工具 | `useComponentView`、`useWriter`、`useDisabled`、`useResetToken`、`useSourceAttributes`、`useValidationField`、`useValidationHint`、`formatNumber`、`snapToStep` 等 `component-utils` 成员 |

`LocalReactiveDocument` 还接受 `sourcePhase?: 'streaming' | 'final'` 和 `onTransientDiagnostics?: (diagnostics: Diagnostic[]) => void`。流式期间以静态模式渲染并暂缓副作用，`final` 恢复宿主交互模式。见[流式源码编译](../integration/local-integration-ch.md#流式源码编译)。渲染器属性见[本地模式集成](../integration/local-integration-ch.md)。两个组件都不接受 `className`、`style` 或子元素。

### `@rhemlet/engine/react/worker-render`

Standard 面向已编译 `LocalDocument`（包括 `@rhemlet/engine/worker-client` 结果）的渲染侧入口。导出 `LocalDocumentView`（以完整 Standard 视图渲染 `document`）、`createReactHost`、`createLocalRuntime`、`updateLocalRuntime`、`notifyLocalRuntime`、`planLocalStateRetention`、`applyLocalStateRetention` 以及相关的 props、运行时、状态保留和节点类型。它不导出 `LocalReactiveDocument`、源码编译、Worker 服务端或导出 API，模块依赖图也不包含这些模块。请在应用外壳导入一次 `@rhemlet/engine/styles.css`，本入口不注入样式。渲染同步进行，使用与 `@rhemlet/engine/react` 相同的 Standard 组件、公式与 HTML 视图。

### `@rhemlet/engine/react/prepared`

实验性的浏览器 IR 预准备 Standard 入口。导出 `prepareWorkerDocument(document, host?)`、`PreparedDocumentView`、`createPreparedWorkerHost`、`createLocalRuntime`、`updateLocalRuntime`、`notifyLocalRuntime`、`planLocalStateRetention`、`applyLocalStateRetention`，以及 `PreparedWorkerDocument` 和宿主类型。`createPreparedWorkerHost(input?)` 保持与即时加载 Standard 宿主相同的默认预设、配置和资源，同时按需加载内置组件实现。

`prepareWorkerDocument` 检查编译后的 IR（含初始隐藏分支）而不是源码字符串，并同时请求所需的 math、HTML、highlight 服务与实际用到的内置组件视图。纯正文或已预热的组合同步返回；其他组合返回 Promise。未知或不透明扩展以及缺少逐组件契约的快照走保守的即时加载路径。每次收到 Worker 结果时递增令牌，只在令牌仍然匹配时发布 prepared 值，再用同一文档的运行时渲染 `<PreparedDocumentView prepared={prepared} runtime={runtime} />`。分块加载失败时保留上一版并报告或重试。使用 Vite 时从 `virtual:rhemlet/prepared-host` 导入 `host`，避免同一页面再静态导入即时加载的 Standard 宿主。原有 Standard、SSR、导出与独立运行入口不变。

### `@rhemlet/engine/react/unstyled`

React 接口完全相同，但不导入 `styles.css`。宿主自行注入样式表，或在 Shadow DOM 内渲染时使用。

### `@rhemlet/engine/react/code-highlights`

若要让代码高亮与编辑器布局并行，在 Worker **发出正常编译结果后**调用 `prepareLocalCodeHighlights(document.nodes)`。逐批迭代返回结果，发送每批 `LocalCodeHighlights` 对象时用 `[hints.tape.buffer]` 转移缓冲区。每批之后让出事件循环，收到新修订时停止迭代。主线程只对**同一文档的同一修订**调用 `acceptLocalCodeHighlights(document.nodes, hints)`，两端须使用同一包版本。请使用独立消息通道，或在编译协议处理器之前消费这类消息。

消息只含源码偏移和标记类别表，不含 HTML。渲染器会对本地源码做转义。预处理只覆盖显式指定受支持语言的根级代码块，每批最多 256 块、20 万字符，每块最多 2 万字符。视图不等待预处理；提示缺失、迟到或格式有误时，同步路径照常工作。二进制布局属于内部实现，不可用作持久化格式。

### `@rhemlet/engine/react/minimal`

Minimal 内置 19 个组件、GFM、KaTeX（含 mhchem）和同步代码高亮。直接导出的 `LocalReactiveDocument` 固定使用 JS 会话，原生 HTML 按转义文本显示。`createReactHost()` 和 `createReactConfig()` 使用精简预设。

通过 `createRhemlet()` 在精简预设上按需安装 Lite 插件。以下示例启用原生 HTML、Lezer 分块规划和 Rust/Wasm V3。三项相互独立，只需导入和注册所需的插件。

```tsx
import { createRhemlet } from '@rhemlet/engine/react/minimal';
import { html } from '@rhemlet/engine/plugins/html';
import { planner } from '@rhemlet/engine/plugins/planner';
import { compilerV3 } from '@rhemlet/engine/plugins/compiler-v3';
import '@rhemlet/engine/styles/minimal.css';

const rhemlet = createRhemlet({ plugins: [html, planner, compilerV3] });
export const Preview = ({ source }: { source: string }) => <rhemlet.Document source={source} />;
```

`rhemlet.Document`、`rhemlet.DocumentView`、`rhemlet.compile()` 和 `rhemlet.createSession()` 共享实例配置。安装 V3 后可在 `rhemlet.Document` 上用 `compilerBackend="v2"` 指定 JS，外置 Wasm 可选用 `compilerV3WithModule`。扩展 HTML 仍需宿主授权。重复注册内置的 `gfm`、`math` 或 `highlight` 会抛出错误。

### `@rhemlet/engine/react/server`

`renderLocalStaticDocument` 先做能力预检、校验已安装契约，再返回标记或结构化诊断。返回的标记就是静态导出与离线导出所需的 `staticMarkup`；保留 React 文本边界，独立运行时才能水合同一棵树。

### `@rhemlet/engine/react/runtime`

面向组件实现的 hooks：`useTicker`、`useFrame`、`useSwipe`（含 `classifySwipe`）、`useKeys`（含 `isEditableTarget`）、`useComponentState`。该入口不引入渲染器，也不引入编译器。

## Rhemlet Lite

默认的 Standard 由官方插件组成。Lite 从空组件注册表启动。`createRhemlet({ plugins })` 接受引擎能力、React 预设包、组件包或 `defineReactComponent` 返回的实现。每个实例固定一份注册表，组件冲突或缺少依赖会在创建时报告。

```tsx
import { createRhemlet, defineReactComponentPackage } from '@rhemlet/engine/lite';
import { math } from '@rhemlet/engine/plugins/math';
import { highlight } from '@rhemlet/engine/plugins/highlight';
import layout from '@rhemlet/engine/plugins/standard/layout';

const note = defineReactComponentPackage({
  id: 'demo/note', name: 'note', version: '1.0.0',
  capabilities: { interactive: true, static: true, ssr: true, offline: true },
  css: '.demo-note { color: teal }',
  render: () => <strong className="demo-note">Preview</strong>,
});

const rhemlet = createRhemlet({ plugins: [math, highlight, layout, note] });
const session = rhemlet.createSession();
try {
  session.compile('# Draft');
  session.compile('# Draft\n\n<note>');
} finally {
  session.dispose();
}
```

- `rhemlet.Document` 接收 `source`、`mode`、`sourcePhase` 和 `compileOptions`。在组件外创建实例，避免每次渲染重建会话。用 `mode="static"` 输出静态内容。
- `rhemlet.compile(source, options?, selection?)` 返回 `LocalCompileResult`。`rhemlet.createSession({ backend: 'auto' })` 为单篇文档复用编译结果，支持 `compile(source, options?, phase?)`、`stats`、`clear()` 和 `dispose()`。未注册标签遵循现有诊断与回退规则，可检查 `diagnostics`。
- 编译和视图共用 `rhemlet.config`。向 Worker 传递 `rhemlet.compileOptions`，向已有视图传递 `rhemlet.reactConfig`。在创建实例时配置主题、字体和资源。把 `rhemlet.css` 与应用的文档样式一起加载。官方控件依赖的 CSS 模块包含在 `@rhemlet/engine/styles/minimal.css`，完整 Standard 外观使用 `@rhemlet/engine/styles.css`。
- 组件组为 `controls`、`layout`、`data` 和 `visuals`。使用 `visuals` 时一并安装 `data`。按标签安装时也要选择所需子标签，例如 `select` 和 `option`。完整插件 `@rhemlet/engine/plugins/standard` 保留默认配置指纹，网络提交另选 `@rhemlet/engine/plugins/network`。

### 按需安装引擎能力

`createRhemlet()` 默认包含 CommonMark、Rhemlet 声明、表达式、宏、JS 增量编译、响应式运行时和 React 文档。每个能力独立导入，使用下表中的具名导出。每种能力在同一实例中只能安装一次。

| 子路径（相对 `@rhemlet/engine/plugins/`） | 导出 | 用途与默认行为 |
| --- | --- | --- |
| `math` | `math` | 启用 KaTeX、化学式和编译期排版检查。默认按文本展示公式。表达式计算独立运行 |
| `highlight` | `highlight` | 启用代码语法高亮。默认显示转义后的代码，保留复制功能 |
| `html` | `html` | 启用原生标签、实体、表格、片段修复和净化。默认使用文本回退或诊断。扩展 HTML、CSS、脚本仍受宿主授权控制 |
| `gfm` | `gfm` | 启用管道表格、删除线、任务列表、脚注和自动链接 |
| `planner` | `planner` | 使用 Lezer 提供分块建议。默认走共享 Markdown 解析器 |
| `compiler-v3` | `compilerV3` | 包含 Wasm 后端。默认和加载失败时均可使用 JS。`backend: 'v2'` 显式选择 JS |

从上一版 Lite 迁移时，在原组件列表中加入 `math, highlight, html, gfm, planner, compilerV3` 可恢复完整语言和渲染能力。`plugins/standard` 安装官方组件。默认入口 `@rhemlet/engine` 和 `@rhemlet/engine/react` 由 Standard 负责完整装配。公式外观使用应用加载的 KaTeX 样式和字体。

只需编译时，`createRhemletCompiler({ plugins, config })` 提供同样的 `compile` 和 `createSession`。可传入 `rhemlet.config` 复用组件清单。能力插件包含函数，需要在 Worker 内单独导入并安装。高亮只适用于渲染端。

如需独立缓存 Wasm，把包中的 `@rhemlet/engine/compiler/v3.wasm` 部署到下例的 URL。选择 `compilerV3WithModule` 代替内嵌的 `compilerV3`。加载器校验文件完整性，失败时返回 `null`，会话自动使用 JS。

```ts
import { createRhemletCompiler } from '@rhemlet/engine/lite/compiler';
import { gfm } from '@rhemlet/engine/plugins/gfm';
import { compilerV3WithModule, loadCompilerV3Module } from '@rhemlet/engine/plugins/compiler-v3-external';

const wasm = await loadCompilerV3Module('/assets/rhemlet-compiler-v3.wasm');
const compiler = createRhemletCompiler({ plugins: [gfm, compilerV3WithModule(wasm)] });
const result = compiler.compile('~~Draft~~');
```

### Worker 与无状态视图

`@rhemlet/engine/lite/worker` 的 `startRhemletWorker` 在 Worker 内安装编译插件。完整请求传递 `rhemlet.compileOptions`。主线程用 `rhemlet.createRuntime(document)` 创建运行时，把两者交给 `rhemlet.DocumentView`，关闭文档时调用 `runtime.dispose()`。把同一组 `reactConfig`、`views` 与 `resources` 传给 `@rhemlet/engine/lite/server` 的 `await renderLocalStaticDocument(...)`。Lite 的输出包含疑似错误占位符时才加载 HTML 结构校验器；Standard SSR 保持同步。离线页面用 `@rhemlet/engine/lite/standalone` 的 `mountAll(root, rhemlet)` 按当前插件重新编译源文。绘图公式校验由 `math` 插件提供。

```ts
// worker.ts
import { startRhemletWorker } from '@rhemlet/engine/lite/worker';
import { gfm } from '@rhemlet/engine/plugins/gfm';

startRhemletWorker(undefined, { plugins: [gfm] });
```

```tsx
// App.tsx
import { createRoot } from 'react-dom/client';
import { createRhemlet } from '@rhemlet/engine/lite';
import { gfm } from '@rhemlet/engine/plugins/gfm';

const root = createRoot(document.getElementById('root')!);
const rhemlet = createRhemlet({ plugins: [gfm] });
const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
worker.postMessage({ id: 1, source: '~~Draft~~', options: rhemlet.compileOptions });

worker.onmessage = ({ data }) => {
  if (data.id !== 1 || !data.ok || !data.result?.ok) return;
  const { document } = data.result;
  const runtime = rhemlet.createRuntime(document);
  root.render(<rhemlet.DocumentView document={document} runtime={runtime} />);
  window.addEventListener('pagehide', () => {
    root.unmount();
    runtime.dispose();
    worker.terminate();
  }, { once: true });
};
```

## 组件 SDK 与预设

通过 `@rhemlet/engine/lite` 的 `createRhemlet({ plugins })` 组合所选 React 包。编译传入 `host.compileOptions`，渲染传入 `host.reactConfig`，并将 `host.css` 与文档基础样式一起加载。`deriveLocalReactPreset(pack, { include })` 或 `{ exclude }` 同时选取语义清单和 React 实现，保留清单引用的样式。仅编译时可用 `deriveLocalPreset` 选择语义清单。两者均保留预设声明的依赖。按需导入各 pack 以控制打包依赖。

要让构建工具裁掉同一 pack 中未选的组件，直接导入单组件入口：

```ts
import { createRhemlet } from '@rhemlet/engine/lite';
import card from '@rhemlet/engine/plugins/standard/component/card';
import badge from '@rhemlet/engine/plugins/standard/component/badge';
import '@rhemlet/engine/presets/default/packs/css/resources/layout.css';

const host = createRhemlet({ plugins: [card, badge] });
```

每个入口提供一个组件的语义清单和 React 实现。文档用到的结构组件也要纳入，例如带显式列定义的 `data-table` 需要 `column`。未选组件走编译器的未知组件或嵌入降级规则。筛选已导入的整个 pack 只改变注册集合；直接导入单组件入口才会缩小构建依赖。

整个 pack 的样式可从 `@rhemlet/engine/presets/default/packs/css/<pack>.css` 导入。只选几个组件时，可通过 `@rhemlet/engine/presets/default/packs/styles` 的 `packStyleManifest` 查组件对应的样式 ID，以及 pack 和资源对应的 CSS 路径与选择器。用 `file` 字段作为导入路径，每份共享资源只加载一次。独立 CSS 与文档基础样式一起使用；也可以用 `host.css` 提供所选资源。

用 `createDeferredReactConfig(config, { components, resolver, resolveSync })` 为已有编译配置提供 React 实现。预注册的实现优先使用；可选的 `resolveSync({ name, definition })` 在 SSR 和浏览器中同步查找已加载的实现，两端应使用同一查找规则。异步 `resolver({ name, definition, signal })` 在挂载后运行，相同定义共享请求，最后一个订阅者离开时收到中止信号。SSR 为未就绪的组件输出稳定占位。`LocalStaticDocumentView` 还要求自定义组件的契约支持静态渲染、无交互能力，且编译结果无需运行时。

### `@rhemlet/engine/sdk`

| 分组 | 导出 |
| --- | --- |
| 定义 | `defineLocalComponent`、`readLocalComponentManifest`、清单上限常量、协议常量 |
| 配置 | `createLocalConfig`、`readLocalConfig`、`localConfigKey`、`snapshotLocalConfig`、`localComponentConfigKey`、`validateLocalDocumentConfig` |
| 注册表 | `getLocalComponentRegistry`、`getLocalComponentDefinition`、`localComponentSchemas` |
| 预设 | `defineLocalPreset`、`readLocalPresetPackage`、`localPresetDigest` |
| 主题 | `defineLocalTheme`、`composeLocalTheme`、`collectLocalThemeCss`、`isLocalInlineCss`、`LocalStyleResource` |
| 装配 | `localAssemblyIdentity`、`localAssemblySeal`、`localConfigKeyMatches` |
| 兼容档位 | `LOCAL_COMPAT_PROFILES`、`findLocalCompatProfile`、`localCompatProfiles` |
| 属性与绑定 | `resolveLocalComponentProps`、`resolveLocalComponentProp`、`resolveLocalComponentBindingConstraints`、`localBindingAttributeNames`、`localComponentHostBinding`（支持解析为冻结 `LocalTable` 快照的动态只读 `kind: 'table'` 属性） |
| 数据类型 | `LocalTable`、`LocalRecord`、`LocalField`、`LocalScalar` |
| 版本与协议 | `LOCAL_SDK_VERSION`、`LOCAL_COMPONENT_PROTOCOL`、`LOCAL_PRESET_PROTOCOL`、`LOCAL_REACT_PRESET_PROTOCOL`、`LOCAL_CONFIG_PROTOCOL`、`LOCAL_CONFIG_PROTOCOL_V2`、`LOCAL_EXTENSIONS_PROTOCOL`、`LOCAL_ASSEMBLY_PROTOCOL`、`localVersionSatisfies`、`parseLocalVersionRange` |
| 样式契约 | `LOCAL_STYLE_CONTRACT`、`LOCAL_STYLE_LAYERS`、`LOCAL_THEME_STYLE_LAYER`、`LOCAL_STYLE_LAYER_ORDER` |

清单是可序列化的纯数据。注册时校验身份、名称、协议、依赖与预算，然后复制并冻结。`readLocalConfig` 会重新校验序列化后的配置并重算语义键，因此宿主可以安全地让配置在 JSON 中往返。

### `@rhemlet/engine/contracts`

SDK、语言核心与组件包共用的纯跨阶段类型和辅助函数。该入口不引入其他引擎层。

| 分组 | 导出 |
| --- | --- |
| 资源上限 | `MAX_LOCAL_DOCUMENT_LENGTH`、`MAX_INLINE_IMAGE_BYTES`、`MAX_INLINE_TOTAL_BYTES`、`DEFAULT_MAX_LOCAL_RAW_BODY_CHARS`、`MAX_LOCAL_RAW_BODY_CHARS`、`MAX_LOCAL_HOST_COMPONENTS`、绘图与数据表上限、`isLocalEmail` |
| 组件内核 | `KernelComponentSchema`、`NormalizedComponent`、`normalizeComponent`、`kernelStructure`、`kernelRules`、`kernelAttributeIssues`、`kernelNumericConstraints` 及相关绑定与值类型 |
| Schema、值与名称 | `SourceRange`、`LocalValue`、`LocalValueKind`、`LocalHostBindingSchema`、`LOCAL_KERNEL_DECLARATIONS`、`localize`、`defaultLocalize`、`isLocalColor`、`LOCAL_HTML_NAMES`、`localHtmlAlign` |

### 内置预设

| 入口 | 内容 |
| --- | --- |
| `@rhemlet/engine/presets/default` | `defaultPreset`，id `rhemlet/default`，49 个组件：`input`、`textarea`、`number`、`slider`、`range-slider`、`coordinate`、`toggle`、`checkbox`、`date`、`select`、`choices`、`radio-group`、`multi-select`、`option`、`counter`、`timer`、`checklist`、`progress`、`jump`、`anchor`、`text`、`section`、`quiz`、`panel`、`card`、`grid`、`gallery`、`gallery-item`、`tabs`、`tab`、`steps`、`step`、`accordion`、`disclosure`、`if`、`else`、`alert`、`badge`、`tooltip`、`validation`、`data-table`、`column`、`table`、`chart`、`plot`、`timeline`、`diagram`、`node`、`edge` |
| `@rhemlet/engine/presets/default/packs` | `controlsPack`（19）、`layoutPack`（21）、`dataPack`（4）、`visualsPack`（5） |
| `@rhemlet/engine/presets/minimal` | `minimalPreset`，id `rhemlet/minimal`，19 个组件：`input`、`textarea`、`number`、`slider`、`toggle`、`date`、`select`、`option`、`jump`、`anchor`、`text`、`section`、`panel`、`card`、`grid`、`if`、`else`、`alert`、`badge` |
| `@rhemlet/engine/presets/minimal/react` | `minimalReactPresetPackage`：上述 19 个组件的 React 实现 |

packs 是普通预设，可为 packed React 宿主选择一个或多个。`visualsPack` 声明依赖 `dataPack`；使用 visuals pack 时需一并传入。`column` 是 data-table 的子组件，因此归属于 `dataPack`；`layoutPack` 与 `dataPack` 可在 packed 或普通 React 宿主中组合。同名组件的契约或实现冲突时，宿主仍会报配置错误。

### 可选插件包

每个 `@rhemlet/engine/plugins/<name>` 以默认导出提供一份 React 预设包。

| 入口 | 预设 id | 组件 | 声明的基座 |
| --- | --- | --- | --- |
| `@rhemlet/engine/plugins/forms` | `rhemlet/forms` | `range-slider`、`checkbox`、`choices`、`radio-group`、`multi-select`、`counter`、`timer`、`checklist`、`progress`、`quiz` | 依赖 `rhemlet/minimal` |
| `@rhemlet/engine/plugins/network` | `rhemlet/network` | `submit-button` | 无，可与任意基座共用 |
| `@rhemlet/engine/plugins/navigation` | `rhemlet/navigation` | `tabs`、`tab`、`steps`、`step`、`accordion`、`disclosure`、`tooltip`、`validation` | 未声明 |
| `@rhemlet/engine/plugins/data` | `rhemlet/data` | `data-table`、`column`、`table`、`timeline` | 未声明 |
| `@rhemlet/engine/plugins/chart` | `rhemlet/chart` | `chart`、`column` | 未声明 |
| `@rhemlet/engine/plugins/plot` | `rhemlet/plot` | `coordinate`、`plot` | 未声明 |
| `@rhemlet/engine/plugins/diagram` | `rhemlet/diagram` | `diagram`、`node`、`edge` | 未声明 |
| `@rhemlet/engine/plugins/gallery` | `rhemlet/gallery` | `gallery`、`gallery-item` | 未声明 |

除 `submit-button` 外，这些组件都已存在于 `defaultPreset`。把插件叠加在默认预设上会触发重复 id 注册错误。正确做法是与 `minimalPreset` 或排除重叠组件的 packs 搭配。`plugins/forms` 明确要求精简预设，缺少时直接报依赖缺失。

控制安装体积的推荐路径：从 `minimalPreset` 起步，按文档实际使用情况加 packs 与插件，再登记对应的 React 包。

## 作者工具

### `@rhemlet/engine/authoring`

从 `@rhemlet/engine/authoring` 导入 `importLocalDataset`。调用 `importLocalDataset(bytes, { format: 'csv' })` 或传入 `format: 'json'`，返回可编辑的 `dataset` 和 `data-table` 源码。输入为字符串或 UTF-8 字节。CSV 使用首行表头，JSON 使用字段一致的对象数组。可指定 `name`、`key` 和按列排列的 `types`。默认推断列类型，选取首个非空且唯一的列作键，必要时生成行号。导入会去掉单元格首尾空白，空字符串视为缺失。多行单元格、嵌套对象和类型转换错误会抛出异常。

不依赖 DOM，也不依赖 React，因此可以在 Worker 或服务端进程中运行。

| 分组 | 导出 |
| --- | --- |
| 源码服务 | `analyzeLocalSource`、`completeLocalSource`、`renameLocalBinding`、`formatLocalSource`、`localSignatureAt`、`localQuickFixForDiagnostic`、`localDefinitionAt`、`localReferencesAt`、`localPrepareRenameAt`、`localDocumentSymbols` |
| 目录 | `createLocalComponentCatalog`、`createLocalComponentCatalogForOptions`、`filterLocalComponentCatalog`、`localComponentCatalogGroups`、`localComponentCatalogKey`、`localComponentHelp`、`localCatalogAncestors`、`createLocalAuthoringLookup` |
| 能力清单 | `LOCAL_CAPABILITY_MANIFEST_FORMAT`、`createLocalCapabilityManifest` |
| 插入 | `insertLocalComponent`、`insertLocalComponentFromOptions`、`validateLocalComponentInsertTemplates` |
| 结构定义 | `LOCAL_COMPONENTS`、`LOCAL_COMPONENT_NAMES`、`getLocalComponent`、`getPropDefault`、`localComponentNames`、`suggestComponent`、`suggestAttribute`、`closestName` 及相关 schema 类型 |
| 内置目录 | `NATIVE_COMPONENTS`、`NATIVE_COMPONENTS_ZH`、`NATIVE_COMPONENT_GROUPS`、`EXTENDED_NATIVE_COMPONENTS`、`getNativeComponentCatalog`、`renderNativeSnippet` |
| 工具栏命令 | `formatBold`、`formatItalic`、`formatStrike`、`formatInlineCode`、`formatHeading`、`formatBulletList`、`formatOrderedList`、`formatTaskList`、`formatQuote`、`indentSelection`、`outdentSelection`、`insertLink`、`insertImage`、`insertCodeBlock`、`insertTable`、`insertDivider`、`insertText`、`insertTemplate`、`readFormatState` |

传入与渲染相同的 `LocalCompileOptions`，诊断、宿主组件、资源上限与 HTML 模式才能保持一致。分析返回的范围只对生成它的那份源码有效。只需要只读分析的宿主可以从 `@rhemlet/engine/scan` 引入 `analyzeLocalSource`，不必带上这里的目录、模板和命令。

`createLocalCapabilityManifest(options?)` 返回冻结、可 JSON 序列化的 `rhemlet-capabilities/v1` 能力清单，包含版本信息、配置键与装配封印、主题、字体别名、语法规则（含默认宏、字段作用域与类型化数据集）、已注册组件与内核声明、内置函数（含结构化 `parameters` 与 `returns`）、宿主函数（保留 `version` 与带类型的 `dependencies`）、诊断码以及按协议生成的严格编译示例。省略 `compileOptions.config` 时，`options.preset` 会解析对应配置；与配置冲突或传入未注册的 `options.theme` 时抛出 `TypeError`。其他选项包括 `locale`（`'en'` 或 `'zh'`）以及 `includeExamples`、`includeDiagnostics` 开关。

符号导航接收 `AuthorAnalysis`（偏移量使用对应源码的 UTF-16 代码单元），返回纯数据范围：`localDefinitionAt(analysis, offset)` 返回恰有一个声明的绑定或宏 `nameRange` 的声明位置，对多声明绑定和没有源码声明位置的宿主函数返回 `undefined`；`localReferencesAt(analysis, offset, { includeDeclaration })` 返回按位置排序、去重的绑定或宏引用（或函数调用点，`isDeclaration` 为 `false`），`includeDeclaration` 默认为 `true`；`localPrepareRenameAt(analysis, offset)` 只对唯一声明的绑定返回 `{ name, range }`；`localDocumentSymbols(analysis, document?)` 汇总 `document.nodes` 中的标题（跳过代码、公式、回退、注释、raw-body 与作者脚本/样式子树）、宏、已声明绑定和被调用的宿主函数，按 `range.start` 排序。类型导出包括 `LocalSymbolKind`（`'binding' | 'macro' | 'function' | 'heading'`）、`LocalSymbolLocation`、`LocalSymbolReference` 与 `LocalDocumentSymbol`。`AuthorAnalysis.macros` 条目（`AuthorMacroDefinition`）新增可选的 `nameRange` 与 `uses` 范围，分别对应宏名属性和 `<use macro="...">` 引用。

## 导出与部署

### `@rhemlet/engine/export`

| 导出 | 用途 |
| --- | --- |
| `createLocalExportPlan` | 在产生任何输出之前预检目标（`static`、`ssr`、`offline`）：能力、资源、主题、bundle 封印 |
| `createLocalShareableHtml` | 使用宿主预构建 bundle 生成单文件 HTML |
| `defineLocalStandaloneBundle` | 把显式构建的脚本绑定到已安装清单并封印 |
| `createLocalBundleManifest`、`createLocalRestorationRequirements`、`validateLocalRestorationRequirements`、`localThemeContractDigest`、`localExportContentDigest` | bundle 与恢复元数据 |
| `resolveLocalComponentStateExport` | 在嵌入之前按文档校验组件状态 sidecar |
| `readLocalExportResources` | 校验并规范化宿主样式资源 |
| `escapeInlineScript` | 为内联 `<script>` 转义 JavaScript 源码，不改变字符串、模板或正则中的值 |
| `prepareLocalPrintHtml`、`waitForLocalPrintImages` | 为打印准备静态 HTML |
| `validateLocalComponentContracts`、`validateLocalExtensionRequirements` | 与 CLI 共用的契约检查 |

内容摘要用于发现不一致，不是签名。

### `@rhemlet/engine/export-assets`

`listExportAssets()`、`resolveExportAsset(id)`、`readExportAsset(id)`，基于协议 `rhemlet-export-assets/v1` 的冻结清单。

| id | specifier |
| --- | --- |
| `base-css` | `@rhemlet/engine/styles.css` |
| `print-css` | `@rhemlet/engine/print.css` |
| `notices` | `@rhemlet/engine/notices` |
| `package-json` | `@rhemlet/engine/package.json` |
| `runtime` | `@rhemlet/engine/assets/standalone.js` |

请通过这个入口读取资源。tarball 结构与文件名会随版本变化，而 id 与协议保持不变。

### `@rhemlet/engine/build`

Node 适配器，只读取宿主显式指定的模块，第三方代码始终是宿主自身的依赖。入口模块同时会打进浏览器 bundle，因此 Node 内置模块导入会以 `local.build.host-browser` 拒绝。

| 导出 | 用途 |
| --- | --- |
| `preflightLocalStandaloneBuild` | 在不运行 Vite 的情况下校验宿主入口、配置键、React 实现、能力与资源 |
| `buildLocalStandaloneBundle` | 产出 IIFE 脚本、封印、资源、资产、CSS 与 notices |
| `discoverLocalProjectExtensions`、`buildLocalProjectHost` | 发现 `theme/` 与 `plugin/` 入口，并在临时缓存中构建 Node、Webview（`__RHM_WEBVIEW_MODULES__`）与离线宿主产物；支持可选的 `vite` 与 `resolveExternal` 回调 |
| `readLocalBuildHost`、`createLocalStandaloneEntrySource`、`VIRTUAL_HOST_ENTRY`、`VIRTUAL_HOST_MODULE` | 宿主入口加载与生成的入口模块 |
| `collectLocalBuildResources`、`readLocalBuildBudgets`、`readLocalStyleResourceInputs`、`DEFAULT_LOCAL_BUILD_BUDGETS` | 资源收集与预算 |
| `collectLocalBuildNotices` | notices 汇总 |
| `resolveLocalVite`、`LocalViteApi` | 可选 Vite peer 解析 |
| `LocalBuildError`、`LOCAL_BUILD_PROTOCOL` | 诊断与 `rhemlet-build/v1` |

`discoverLocalProjectExtensions(projectRoot, { themeDir?, pluginDir? })` 解析规范化后的项目与 `theme`/`plugin` 目录路径（默认 `theme` 和 `plugin`），返回冻结的 `LocalProjectDiscovery`，包含发现的文件、插件、主题和资源。`buildLocalProjectHost(options)` 在 Vite dev server 生命周期之外为受信任项目构建宿主。目录模式选项接收 `projectRoot`、可选的 `themeDir`/`pluginDir`、`defaultPreset`（`true`、`false` 或 `'minimal'`）与 `fonts`；手动模式接收 `projectRoot` 和 `extensions`（与 `themeDir`、`pluginDir`、`defaultPreset`、`fonts` 互斥）。入口和目录路径必须是 `projectRoot` 内的相对路径。临时 Node ESM 宿主文件写入 `cacheDir` 或 `os.tmpdir()` 下新建的 `rmd-project-host-` 目录，并在返回前删除，绝不写入 `projectRoot`。返回值包含 `mode`（`'directories'` 或 `'manual'`）、`projectRoot`、导入得到的 `host`、可选的 `discovery`、排序后的 `watchFiles`，以及可选的 `webviewBundle`（IIFE 全局 `RhemletProjectHost`，从 `globalThis.__RHM_WEBVIEW_MODULES__` 读取外部依赖）、`standaloneBundle` 和 `standaloneDiagnostics`（收集 `local.extension.export-capability` 失败而不是抛错）。Node 宿主中的 `@rhemlet/engine` 与 `react`/`react-dom` 导入保持外部化，通过项目的 `createRequire` 与 `@rhemlet/engine` 包 `exports` 解析；当 `import.meta.url` 不是 `file:` URL 时也能在 CJS 安全的前提下解析锚点。可传入 `vite`（`LocalViteSource`）或 `resolveExternal(specifier)`（把裸说明符映射为文件路径或 `file:` URL）自定义解析。

### `@rhemlet/engine/vite` 与 `@rhemlet/engine/vite/client`

`rhemlet(options)` 注册一个 Vite 插件。

| 选项 | 作用 |
| --- | --- |
| 无 | 目录模式：在 Vite root 下发现 `theme/*` 与 `plugin/*` |
| `themeDir`、`pluginDir` | 指定其他发现根目录 |
| `defaultPreset: false \| 'minimal'` | 从无预设或核心组件集起步 |
| `includeMinimal: true` | 额外暴露 `-minimal-host` 与 `-minimal-bundle` 虚拟模块 |
| `extensions: './extensions.ts'` | 手动模式：一个导出 `host = createReactHost(...)` 的模块 |

目录选项与手动选项互斥。`loadLocalDirectoryHost` 让宿主在插件生命周期之外拿到同一份发现结果。

`@rhemlet/engine/vite/client` 声明五个虚拟模块：`virtual:rhemlet/host`、`virtual:rhemlet/prepared-host`、`virtual:rhemlet/bundle`、`virtual:rhemlet-minimal-host` 与 `virtual:rhemlet-minimal-bundle`。host 模块导出 `host`、`config`、`reactConfig`、`resources`、`css`、`notices`、`discovery` 和 `extensions`（`discovery` 与 `extensions` 的取值随模式而定）。bundle 模块默认导出 `LocalStandaloneBuild` 或 `{ error, diagnostics }`。插件还会解析内部注册虚拟模块，并在受监听文件变化时使 host、prepared-host 和 bundle 模块失效。

`virtual:rhemlet/prepared-host` 导出的名称与 `virtual:rhemlet/host` 相同。非 minimal 目录模式下，其 `host` 由 `@rhemlet/engine/react/prepared` 的 `createPreparedWorkerHost` 创建；手动模式下它重导出 `virtual:rhemlet/host`；minimal 目录模式使用 `@rhemlet/engine/react/minimal`。SSR、导出和离线 standalone 构建永不选用 prepared host。非 minimal 目录模式下，`virtual:rhemlet/host` 从 `@rhemlet/engine/react/worker-render` 导入 `createReactHost`，让普通页面宿主避开源码编译器。例外是已存在的 `resolve.alias` 条目为精确字符串 `find: '@rhemlet/engine/react'`（或匹配 `@rhemlet/engine/react` 但不匹配 `@rhemlet/engine/react/worker-render` 的正则），且没有被针对 `@rhemlet/engine/react/worker-render` 的独立别名覆盖：此时保持从 `@rhemlet/engine/react` 导入，使项目本地的 React facade 源码别名留在同一个 SDK 上。包级别名和没有该 facade 别名的普通安装仍使用 `@rhemlet/engine/react/worker-render`。

### `@rhemlet/engine/pdf`

**预览。** `renderLocalPdf(html, options)` 返回 PDF 字节。`checkLocalPdfSupport(options)` 检测 Playwright 与 Chromium 可用性且不抛异常。两者均支持可选的 `playwright` 驱动或异步加载函数（`LocalPlaywrightSource`），在缺少 `playwright` 时回退到 `playwright-core`。选项覆盖纸张、方向、页边距、背景打印、`executablePath` 与严格模式。CLI 按需加载该入口，只有输出 PDF 时才需要 Playwright 与 Chromium。[PDF 导出](../integration/pdf-export-ch.md)介绍 CLI 参数、Node API 与当前的预览范围。

## 浏览器运行时

### `@rhemlet/engine/standalone`

| 导出 | 用途 |
| --- | --- |
| `mount`、`mountAll`、`isRhemletMounted`、`RHEMLET_MOUNTED_ATTRIBUTE` | 编程式挂载与挂载状态检测 |
| `parseMountPayload` | 校验 `application/rhemlet+json` 载荷 |
| `RhemletMountError` | 带类型的挂载失败 |
| `RHEMLET_DIAGNOSTICS_EVENT`、`RHEMLET_STATE_CHANGE_EVENT` | 元素与自动挂载发出的事件名 |

该入口不自动挂载，也不隐式注册组件，适合自建页面的宿主。

交互 HTML 可通过 `macroState` 携带私有状态。导出时，用同一组普通参数和宏状态渲染首屏。独立挂载在首屏前恢复该状态，`handle.getMacroState()` 可读取新快照。普通 SSR 和静态 HTML 使用宏的作者初值。

### `@rhemlet/engine/standalone/host`

同样的挂载函数，但绑定宿主 bundle 里固定的 React 配置。不带编译器面，也不自动挂载。

### 预构建运行时：`@rhemlet/engine/assets/standalone.js`

IIFE 产物，暴露全局 `Rhemlet`，加载时对 `application/rhemlet+json` 载荷执行一次挂载，并注册 `<rhemlet-doc>` 自定义元素。

| 接口 | 成员 |
| --- | --- |
| 全局 | `Rhemlet.mount(element, options)`、`Rhemlet.mountAll(root)`、`Rhemlet.isRhemletMounted()` |
| handle | `getState()`、`unmount()` |
| 元素属性 | `src`、`source`、`locale`、`color-scheme`、`theme` |
| 元素属性对象 | `source`、`state`、`documentId`、`randomSeed`、`componentState`、`urlPolicy`、`imageResolver`、`themes` |
| 元素事件 | `rhemlet-diagnostics`、`rhemlet-state-change` |

`src` 通过 `fetch` 读取并可取消；显式提供 `source` 则完全不触网。元素断开连接会中止请求、移除订阅与 React root，并销毁运行时。元素使用 Light DOM。`<script type="text/@rhemlet/engine">` 中的文本不会被解析。

## 运行时服务

### `@rhemlet/engine/runtime`

| 分组 | 导出 |
| --- | --- |
| 标识 | `componentStateKey`、`localSourceDigest`、`normalizeDocumentId`、`normalizeStateKey`、`resolveDocumentId`、`resolveComponentSeed`、`deriveSeed`、`fnv1a32`、`toUint32` |
| 随机 | `createRandom`、`deriveRandom`、`nextRandom`、`normalizeRandomState`、`randomBool`、`randomInt`、`shuffleRandom`、`LOCAL_RANDOM_ALGORITHM`、`LOCAL_RANDOM_VERSION` |
| 调度 | `createLocalScheduler` 与 `LocalClock`、`LocalSchedulerPorts`、`LocalTickerOptions` |
| 组件状态 | `createLocalComponentStateRegistry`、`parseLocalComponentStateDocument`、`LOCAL_COMPONENT_STATE_FORMAT`、`LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT` 及各预算常量 |
| 运行时服务 | `createLocalRuntimeServices`、`createDetachedRuntimeServices` |
| 网络契约 | `ComponentNetwork`、`NetworkChannel`、`SubmitAdapter`、`SubscribeAdapter`、`ChannelValidator`、`ChannelError`、`StreamEvent`、`DEFAULT_NETWORK_MAX_BYTES` |

### `@rhemlet/engine/runtime/browser`

`@rhemlet/engine/runtime/browser` 在纯运行时之上补充浏览器能力：

| 分组 | 导出 |
| --- | --- |
| 存储 | `createLocalBrowserStateStorage`、`LOCAL_COMPONENT_STATE_STORAGE_PREFIX`、`LocalWebStorageLike` |
| 生命周期 | `flushComponentStateOnPageHide` |
| HTTP 与 SSE | `httpSubmit`、`sseStream` |
| 双工 | `webSocketChannel`、`webRtcChannel`、`jsonDuplexCodec`、`DEFAULT_DUPLEX_ACK_TIMEOUT_MS`、`DEFAULT_DUPLEX_MESSAGE_BYTES` |

存储与传输对象都是延迟解析的，因此在服务端构建中导入该入口不会触碰 `window`、`localStorage`、`fetch` 或 `EventSource`。

## 测试工具

| 入口 | 导出 | 依赖 |
| --- | --- | --- |
| `@rhemlet/engine/testing` | `runLocalManifestCompliance`、`runLocalBehaviorCompliance`、`readLocalBehaviorSpec`、`createLocalComplianceReport`、`compareLocalComplianceParity`、`describeLocalComplianceCase`、协议常量 | 无 |
| `@rhemlet/engine/testing/react` | `readLocalReactSpec`、`runLocalReactCompliance`、`checkLocalComplianceMarkup`、`REACT_COMPLIANCE_CAPABILITIES` | React 19 + react-dom 19 |
| `@rhemlet/engine/testing/browser` | `readLocalBrowserSpec`、`runLocalBrowserCompliance`、`createPlaywrightBrowserDriver` 及驱动、阶段类型 | 一个浏览器上下文 |

三套结果共用 `LocalComplianceReport` 结构。声明的能力只有在带该能力标签的用例通过后才算满足。`compareLocalComplianceParity` 按用例 id、状态与观测值比较两份结果，用于把默认契约的外部别名实现与内置实现对照。

## 样式表

| 入口 | 用途 |
| --- | --- |
| `@rhemlet/engine/styles.css` | 按发布级联顺序排列的组件、主题与文档层 |
| `@rhemlet/engine/styles/minimal.css` | 精简预设所需的子集 |
| `@rhemlet/engine/styles/core.css` | 不含 KaTeX、Mafs 与可视包的核心文档、控件与主题样式 |
| `@rhemlet/engine/styles/math.css` | KaTeX 公式样式与外置 woff2 字体，与 `core.css` 搭配 |
| `@rhemlet/engine/styles/visuals.css` | 图表、绘图、图解与图库样式，与 `core.css` 搭配 |
| `@rhemlet/engine/screen.css` | `styles.css` 的别名 |
| `@rhemlet/engine/print.css` | 打印规则，在 `styles.css` 之后加载 |
| `@rhemlet/engine/notices` | 生成的 `THIRD_PARTY_NOTICES.md` |

组件样式以 CSS 文件形式产出，JavaScript 入口不会自动注入。请在文档渲染处导入一次样式表。

## 命令行

`@rhemlet/engine` 是该包的二进制入口。

| 命令 | 用途 | 退出码 |
| --- | --- | --- |
| `build <doc> -o <out>` | 将单个文档编译为自包含 HTML 或 PDF，支持状态文件、内联图片与项目发现 | 0、3、4、5 |
| `capabilities [options]` | 为指定预设或项目输出 JSON 能力清单（`rhemlet-capabilities/v1`） | 0、2、3、4 |
| `mcp [options]` | 启动暴露 Rhemlet Agent 工具的 MCP JSON-RPC 2.0 stdio 服务 | 0、2、3 |
| `lint [--json] [--warnings-as-errors] [--locale] [选项] <file... \| ->` | 编译并报告诊断，不修改文件；支持 `--preset`、`--project-root`、`--theme-dir`、`--plugin-dir`、`--extensions` 与 `--document-expressions` | 0 干净，1 有诊断，2 用法或读取错误 |
| `migrate <file \| ->` | 重写语法修订元数据，支持 `--check`、`--json`、`--accept-semantic-changes` | 0、1、2 |
| `check <package>` | 校验已安装的预设或组件包，不运行浏览器 | 0、2、3、4 |
| `init component \| preset <dir>` | 生成可运行的包脚手架 | 0、2、4 |

退出码含义：0 成功，2 用法错误，3 编译/渲染/构建失败，4 I/O 错误，5 资源或安全策略错误。

`build` 支持 `--format html|pdf`、`--mode interactive|static`、`--document-expressions`、`--state-file`、`--component-state-file`、`--document-id`、`--random-seed`、`--assets inline|omit`、`--asset-root`、`--locale`、`--color-scheme`、`--title`、`--strict` 以及 `--pdf-*` 系列。

## 编辑器包

### `@rhemlet/editor`

| 导出 | 用途 |
| --- | --- |
| `ReactiveMarkdownEditor`（别名 `ReactiveMarkdownCodeEditor`） | 受控的 CodeMirror 6 源码编辑器 |
| `ReactiveMarkdownEditorHandle` | `focus`、`selectRange`、`getSelection`、`getSource`、`getEditorElement`、`getVisibleRanges`、`insertText`、`undo`、`redo` |
| `MobileDocBar` | 窄屏文档栏 |
| 类型 | `EditorAuthorAnalysis`、`EditorTransaction`、`SourceChange`、`EditorEdit`、`EditorSelection`、`EditorImageInsertRequest`、`EditorViewMode`、`EditorComponentMode`、`EditorTheme`、`EditorLocale`、`EditorSurface` |

组件是受控组件，`value` 与 `onChange` 必填。它只渲染源码，不编译预览。属性包括 `locale`、`theme`、`preview`、`viewMode`、`height`、`readOnly`、`disabled`、`documentKey`、`diagnostics`、`document`、`toolbar`、`authoring`、`onExport`、`analysis`、`onTransaction`、`onInsertImage`、`onSelectionChange`、`createCompletionWorker`、`createAnalysisWorker`。

### `@rhemlet/editor/codemirror`

同一组件在迁移期 specifier 下的路径，面向从 `@rhemlet/engine/editor/codemirror` 迁来的宿主。

### `@rhemlet/editor/commands`

无 DOM 依赖的工具栏命令，从 `@rhemlet/engine/authoring` 再导出，并附上编辑器的编辑与选区类型。宿主只需要文本变换、不需要组件树时使用。

### 编辑器样式表

`@rhemlet/editor/styles.css` 及其别名 `@rhemlet/editor/codemirror/styles.css` 包含组件、CodeMirror 与移动端样式，全部作用域限定在编辑器根节点。

## 协议与版本常量

| 常量 | 值 | 作用范围 |
| --- | --- | --- |
| 包版本 | `0.12.2` | 引擎发布 |
| SDK 契约 | `0.7.0`（`LOCAL_SDK_VERSION`） | 组件、预设与配置清单 |
| 能力清单 | `rhemlet-capabilities/v1`（`LOCAL_CAPABILITY_MANIFEST_FORMAT`） | 能力清单 JSON |
| 语法修订 | `local-draft-4`（`LOCAL_SYNTAX_VERSION`） | 文档源码 |
| 状态文件 | `rhemlet-state/v1`（`LOCAL_STATE_FORMAT`） | 导出的参数 |
| 宏状态 | `rhemlet-macro-state/v1`（`LOCAL_MACRO_STATE_FORMAT`） | 对应确切源码和编译配置的私有控件值 |
| 组件状态 | `rhemlet-component-state/v1` | 组件状态 sidecar |
| HTML 信封 | `rhemlet-html/v1`、`rhemlet-html/v2` | 单文件导出 |
| bundle 清单 | `rhemlet-bundle/v1` | 封印的独立 bundle |
| 恢复要求 | `rhemlet-restore/v1` | 导出侧契约要求 |
| 导出资源 | `rhemlet-export-assets/v1` | 资源清单 |
| 构建清单 | `rhemlet-build/v1` | 独立构建产物 |
| 诊断报告 | `rhemlet-diagnostic/v1` | 诊断报告的格式版本 |
| 组件协议 | `rhemlet-component/v1`、`component-protocol-3` | 组件贡献 |
| 主题协议 | `rhemlet-theme-1` | 文档主题 |
| 编辑器包 | `0.5.2` | 编辑器发布，peer `@rhemlet/engine: ^0.12.2` |

每个常量独立演进：一次包发布可以引入新的 HTML 信封而不动语法修订，新的主题协议也不会改变 SDK 契约。

## 可观察性

从 `@rhemlet/engine/observability` 导入 `LocalObserver`、`LocalTraceEvent`、`createDiagnosticReport`、`createLocalPerformanceReport` 和 `formatLocalDiagnostic`。通过 `compileLocal(source, { observer })` 或 `new LocalCompileScheduler({ observer, createWorker, onResult })` 订阅事件。回调接收独立副本，回调异常由调用边界隔离。

`createLocalPerformanceReport(events)` 汇总最近最多 512 条事件，按 trace、文档 revision、Worker 池和槽位、组件名聚合。成功时长、失败、取消和预算拒绝分别统计。每个 `requestId` 只记一个终态，超时后回退编译成功只计一次成功。`pools` 显示池的就绪耗时与状态；`workers` 显示启动、预热、排队、忙碌及已结束的空闲区间。编译阶段耗时仅在实际采集时出现。

`component-load-start` 和 `component-load-end` 统计实际的异步 resolver 调用。`component-load-wait-end` 用同一个 `loadId` 记录各订阅 revision 的等待结果，包括某个 revision 退出、其余订阅者仍在等待的情况。将编译 trace ID、文档 ID 和 revision 传给视图的 `trace`，即可关联这些事件与渲染。`documentRender` 和 `componentRender` 分别汇总挂载延迟、挂载存活时间，以及从 React layout effect 清理到 passive effect 清理的间隔 `unmountMs`。`render-unmount.durationMs` 仍代表存活时间。组件在流式快照切换到最终稿时若保持挂载，会发出 `render-retained`；开发环境的 effect 重放单独计数。

```ts
import { compileLocal } from '@rhemlet/engine';
import { createDiagnosticReport, type LocalObserver, type LocalTraceEvent } from '@rhemlet/engine/observability';

const events: LocalTraceEvent[] = [];
const observer: LocalObserver = {
  onDiagnostic(diagnostic) { console.warn(diagnostic.code, diagnostic.phase); },
  onTrace(event) {
    events.push(event);
    if (events.length > 50) events.shift();
  },
};
const source = '# 示例';
const result = compileLocal(source, { observer });
const report = createDiagnosticReport(source, { diagnostics: result.diagnostics, events });
```

诊断新增可选的 `phase`、`messageKey`、`recoverable` 和标量 `details` 字段。现有诊断码保留原有语义。Worker、导出和资源诊断的中英文模板通过 `LOCAL_OBSERVABILITY_MESSAGES` 导出。`LocalTraceEvent` 覆盖编译、Worker 和导出阶段；`export-cancel` 类型记录中止的导出，诊断报告接受其 `cancelled` 和 `printed` 状态。Worker 请求携带 `traceId`、`sourceRevision` 和与传输 `id` 相同的 `requestId`。完整请求重试保留源码修订和 trace。调度器默认超时为 30,000 毫秒，可通过 `timeoutMs` 配置，传输失败后回退到主线程编译。

`createWorker` 工厂抛错时，调度器在首个于主线程回退执行的任务上发出一次 `worker-error` 事件，码为 `local.worker.startup`，状态为 `failed`。该事件复用此任务的 `traceId` 和 `sourceRevision`，并通过可选的 `detail` 字段携带经过截断的原因。后续任务不再重复。`detail` 仅为观察者可见的自由文本。

报告采用 `rhemlet-diagnostic/v1` schema，包含包与协议版本、运行环境、源码字节数和摘要、已注册诊断码、源码位置、选定预算字段及最近 50 条事件。浏览器环境包含 user agent 和平台，Node 环境包含 Node 版本和平台。宿主通过 `options.package` 提供 Editor、React 和 Vite 版本。序列化报告上限为 64 KiB，超限时依次移除最早事件和末尾诊断。报告省略源码正文、自由文本消息、诊断参数、资源 owner 路径和 trace 的 `detail` 字段。宿主负责复制、存储和传输。

## 下一步读什么

| 任务 | 文档 |
| --- | --- |
| 在应用中嵌入文档 | [本地模式集成](../integration/local-integration-ch.md) |
| 编写组件包 | [扩展 SDK](../integration/extension-sdk-ch.md) 与[组件协议](../reference/component-protocol-ch.md) |
| 添加主题 | [主题协议](theme-protocol-ch.md) |
| 导出或托管独立 HTML | [分享与静态导出](../integration/shareable-export-ch.md) |
| 接入 Vite 项目 | [目录发现](../integration/directory-discovery-ch.md) |
| 驱动编辑器 | [React 源码编辑器](../integration/editor-ch.md) 与[作者工具](../integration/author-tools-ch.md) |
| 不引入运行时的单次编译 | [单次编译](../integration/compiler-ch.md) |
| 升级前确认兼容性 | [版本与兼容性](../compatibility/compatibility-ch.md) |
