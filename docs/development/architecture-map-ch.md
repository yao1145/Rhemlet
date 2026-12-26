# Rhemlet 引擎架构图谱

**中文** · [English](architecture-map-en.md)

从 `@rhemlet/engine` 的默认入口到一次滑块更新，本文沿数据流标出各阶段的输入、输出与源码位置。路径以引擎仓库为根。调用签名见[公开 API](../reference/public-api-ch.md)，前端选择与投影策略见[编译器 V3](compiler-v3-ch.md)。

## 总体架构

```mermaid
flowchart TD
  Host["应用 / Editor / Demo"] --> S["Standard 默认入口"]
  Host --> L["Lite 实例"]
  S --> A["预装组件与引擎服务"]
  L --> B["宿主选择的插件与主题"]
  A --> C["编译配置与会话"]
  B --> C
  A --> V["React 实现、视图服务与样式"]
  B --> V
  Source["Rhemlet 源码"] --> C
  C --> F["JS 或 Rust/Wasm 前端"]
  F --> K["共享语法、语义与发布"]
  K --> D["LocalDocument 与诊断"]
  D --> R["运行时与状态快照"]
  D --> View["React 文档视图"]
  R --> View
  V --> View
  View --> UI["浏览器 / SSR"]
  UI --> X["静态 HTML / 离线包 / 打印"]
  D --> X
```

引擎仓库提供语言、编译器、运行时、SDK、React 视图和导出。Editor 管理 CodeMirror、编辑器 UI 与编辑器 Worker。Demo 管理示例、站点和部署。两个宿主均通过公开包入口接入。图中的编译失败分支在下文单独展开。

| 入口 | 默认装配 | 使用场景 |
| --- | --- | --- |
| `@rhemlet/engine`、`@rhemlet/engine/react` | Standard，49 个官方组件、完整语言与视图能力、自动选择后端 | 默认编译 API 与 React 文档 |
| `@rhemlet/engine/lite` | 空组件表、CommonMark、Rhemlet 基础语法、宏、表达式、JS 会话、运行时、React | 用 `createRhemlet` 定制编译与视图 |
| `@rhemlet/engine/lite/compiler` | 空组件表或传入的 `config`，支持编译插件 | 用 `createRhemletCompiler` 在无 React 环境编译和持续编辑 |
| `@rhemlet/engine/compiler`、`compiler/standard`、`compiler/session` | 分别提供最小单次编译、标准单次编译、有状态会话 | 已有纯编译消费者 |
| `@rhemlet/engine/react/minimal`、`@rhemlet/engine/react/packed` | 19 个组件精简预设（含 GFM、KaTeX 数学、同步代码高亮与 JS 会话）、按包组装的 React 宿主 | 精简交互文档入口，或按包控制组件范围 |

`plugins/standard` 只注册官方组件集合。在 Lite 中需要完整语言和渲染能力时，还要选择下节的六项引擎服务。默认入口通过 `standardAssembly`、`standardViews` 和默认预设直接装配这些实现。

## 实例与引擎插件

`createSessionAssembly` 统一将 `EngineServices` 转成解析与语义服务。Lite 从空服务和空预设开始。Standard 使用 `standardServices` 与默认预设；Minimal 使用 `minimalServices`（`gfm`、`math`）、`minimalViews`（`math`、`highlight`）、`minimalAssembly` 与 `JavaScriptSession` 搭配 19 个组件的精简预设。兼容单遍工厂共用同一管线。`compileLocal` 保留同步 V3 单次投影快路径。

**入口迁移**　`@rhemlet/engine/compiler` 与 `@rhemlet/engine/compiler/standard` 已弃用。新项目按需编译用 `createRhemletCompiler`（`@rhemlet/engine/lite/compiler`），完整语言用根入口 `compileLocal`。原工厂继续返回冻结的 `CompileResult`。迁移时用 `result.ok`、`result.document` 和 `result.diagnostics` 读取 `LocalCompileResult`。`@rhemlet/engine/react/packed` 改用 `@rhemlet/engine/lite`，`presets/default/packs/react/*` 改用 `plugins/standard/*`。

```mermaid
flowchart TD
  P["createRhemlet 输入"] --> E["含 engine 的插件"]
  P --> M["预设包、组件包、单个组件"]
  P --> T["themes / fonts / resources"]
  E --> I["installEnginePlugins"]
  I --> A["createLiteEngine"]
  I --> V["数学、代码、HTML 视图服务"]
  M --> H["createReactHost"]
  T --> H
  H --> C["config"]
  H --> R["reactConfig / css / notices"]
  C --> A
  A --> O["compile / createSession"]
  A --> D["rhemlet.Document"]
  V --> D
  R --> D
```

`src/lite.tsx` 按 `engine`、`preset`、`components` 和单个实现分流。`src/engine-plugins.ts` 检查服务方法，拒绝重复能力，再冻结实例快照。`src/lite-engine.ts` 把清单与服务绑定到每次编译。实例级 `compileOptions` 若再传入 `config` 或 `hostComponents` 会抛错。切换插件组合时创建新实例。

| `@rhemlet/engine/plugins/` 下的模块 | 注入阶段 | 安装后 | 省略时 |
| --- | --- | --- | --- |
| `gfm` | Markdown 语法 | 表格、任务、删除线、脚注、自动链接 | CommonMark 与 Rhemlet 语法 |
| `planner` | 分块规划 | Lezer 建议候选边界，解析器确认 | 共享解析器自行确定边界 |
| `html` | 解析、语义、视图 | 原生标签、实体、修复、净化、扩展片段和隔离页面 | 文本回退或能力诊断 |
| `math` | 语义、视图 | KaTeX 预检、公式排版、化学式 | 公式原文，表达式求值仍可用 |
| `highlight` | React 代码块 | 按语言高亮 | 转义代码并保留复制功能 |
| `compiler-v3` 或 `compiler-v3-external` | 会话后端 | 内嵌 Wasm 或预加载模块 | JS 会话 |

`createRhemletCompiler({ config: rhemlet.config, plugins: [gfm] })` 可复制下文示例的编译环境。`config` 携带组件定义和主题等数据，引擎插件由调用者另行提供。高亮只在视图生效。HTML 插件提供处理能力，宿主通过编译选项设定 CSS、JavaScript、扩展 HTML 的上限，再由 `capabilityGrants` 收紧权限。

## 从源码到编译结果

```mermaid
flowchart TD
  S["源码、选项、阶段"] --> A["校验配置、资源限制与权限"]
  A --> B{"会话后端"}
  B --> J["JavaScript 前端"]
  B --> W["Rust/Wasm 扫描与投影"]
  W -->|投影可用| P["块或区域结果"]
  W -->|当前修订需共享语法| G["共享文档语法"]
  W -->|模块或会话故障| J
  J --> G
  G --> P
  P --> M["属性、作用域、宏、声明与绑定"]
  M --> E["表达式、依赖、约束与组件契约"]
  E --> Q{"可发布"}
  Q -->|是| D["LocalDocument 与诊断"]
  Q -->|否| X["失败与诊断"]
  A -->|选项非法| X
```

1. `src/assemblies/session-assembly.ts` 提供配置读取、选项校验、组件查找、语义服务及缓存键。`src/compiler/core/session/` 组织修订。`rhm.compile` 借用一次会话，在 `finally` 中释放。`rhemlet.createSession` 把复用范围延长到同一文档的多次编辑。
2. Lite 默认用 JS。Standard 自动选择后端。安装 V3 后，可用 `backend: 'v2'` 显式选择 JS。外置方式先用 `loadCompilerV3Module(url, signal)` 校验并编译宿主部署的 `@rhemlet/engine/compiler/v3.wasm`，再传给 `compilerV3WithModule`。加载失败返回 `null`。调度器遇到后端故障会用相同装配在 JS 中重放当前完整源码。某次投影被拒绝只影响该修订的解析路径。
3. `core/syntax/` 与 `core/incremental/` 管理源码、块检查点、表格行和局部编辑。`core/semantics/` 把语法节点转换为运行所需的绑定、计算和依赖数据，按依赖变化复用语义结果。复用了语法块，仍可能因为其他位置的声明变化而重检表达式。
4. `core/publication/` 管理快照所有权。公开的 `LocalCompileResult` 以 `ok` 区分成功和失败。成功时 `document` 包含源文、节点、绑定和扩展需求等可传输数据。源码位置以 UTF-16 为单位。React 内部可使用只读的 `compileShared` 保留未变节点的对象身份。

## 渲染、编辑与交互

```mermaid
sequenceDiagram
  participant H as 宿主
  participant D as 文档组件
  participant C as 编译会话
  participant R as 运行时
  participant V as 节点视图
  H->>D: source 与选项
  D->>C: compileShared 或 compile
  C-->>D: 文档与诊断
  D->>R: 创建运行时
  D->>V: 文档、运行时与视图配置
  V->>R: 订阅参数和表达式
  V->>R: 滑块写入 n = 7
  R-->>V: 新快照，插值更新到 21
  H->>D: 修改正文
  D->>C: 编译下一修订
  C-->>D: 新文档
  D->>R: 尝试保留兼容绑定
  D->>V: 提交新视图
  R-->>V: 通知已变化的订阅
```

`src/react/rendering/document/LocalReactiveDocumentCore.tsx` 管理会话和运行时。`LocalDocumentViewCore.tsx` 检查文档与实现契约，建立语言、字体、锚点、脚注、网络和渲染上下文。`render-nodes.tsx` 根据节点类型分派 Markdown、表达式和组件，通过 `useSyncExternalStore` 读取订阅快照。

| 事件 | 编译会话 | 运行时与视图 |
| --- | --- | --- |
| 修改源码 | 保留会话，提交新修订 | `updateLocalRuntime` 尝试沿用状态，React 提交后通知。迁移失败时新建运行时 |
| 修改控件值 | 直接进入运行时 | 校验参数、更新计算与订阅快照，刷新相关节点 |
| 编译键或后端改变 | 新建会话 | 独立检查运行时键与文档兼容性 |
| 运行时键、`documentId` 或 `randomSeed` 改变 | 按编译键判断复用 | 刷新持久化状态并重建运行时 |
| `sourcePhase="streaming"` | 使用临时快照，单独报告暂态诊断 | 只读静态预览，暂停交互、网络和组件副作用 |
| `sourcePhase="final"` | 重新确认最终语义 | 恢复宿主选择的模式，失败时展示诊断或容错文本 |
| 卸载 | 释放内部会话 | 清理订阅、状态和运行时。调用者自建的会话需自行 `dispose()` |

`src/local/runtime/runtime-core.ts` 负责参数、外部值、计算与通知。`src/local/runtime/retention-core.ts` 判断哪些旧值可迁移。`src/runtime-services/` 提供组件状态、身份和网络服务。外部输入、控件交互和源文编辑各有独立的更新入口。

## 组件如何挂载

```mermaid
flowchart TD
  P["预设 / 组件包 / 单组件"] --> M["组件清单"]
  P --> F["render / renderStatic"]
  P --> CSS["样式资源"]
  M --> C["createAssemblyConfig"]
  C --> L["LocalConfig 注册表与配置键"]
  L --> K["编译标签、属性、绑定与子节点"]
  L --> R["createReactConfigWithDefaults"]
  F --> R
  K --> D["节点与扩展需求"]
  D --> V["校验清单与实现摘要"]
  R --> V
  V --> X["渲染上下文与组件实现"]
  L --> S["selectLocalResources"]
  CSS --> S
  S --> Y["rhemlet.resources 和 rhemlet.css"]
```

- **声明**　`defineLocalComponent` 描述身份、版本、标签、属性、结构和能力。`defineReactComponent` 绑定渲染函数。`defineReactComponentPackage` 可以一次提供清单、实现和 CSS。`defineReactPreset` 组合一组实现，`deriveLocalReactPreset` 按需筛选。
- **注册**　`src/react/packed-host.ts` 从空预设开始，合并预设间 ID、摘要和渲染函数均相同的实现。`src/react/package-core.ts` 汇总包和独立组件，按依赖、冲突和替换策略生成配置。`src/react/sdk-core.tsx` 将渲染实现对齐到清单。
- **使用**　编译器按已安装的标签规则生成节点。视图用已安装的定义检查文档需求，再按模式调用实现。传输到 Worker 的是配置数据，函数保留在执行它们的环境。
- **选择粒度**　`plugins/standard` 提供全部 49 个组件。分组有 `controls`、`layout`、`data`、`visuals`，其中 `visuals` 依赖 `data`。单标签从 `plugins/standard/component/<name>` 导入。按需补齐子标签，如 `select` 与 `option`。网络提交可另装 `plugins/network`。

## 主题、字体与样式如何生效

```mermaid
flowchart TD
  T["defineLocalTheme / composeLocalTheme"] --> H["包内主题或宿主 themes"]
  H --> R["resolveLocalTheme"]
  M["文首 theme 声明"] --> N["document.theme 和 themeRange"]
  N --> R
  R --> A["article 的 data-rhm-theme"]
  F["宿主和主题字体别名"] --> B["LocalFontAliasesContext"]
  N --> B
  Mode["colorScheme / 宿主 / 系统"] --> D["data-color-scheme"]
  H --> C["样式资源选择与去重"]
  S["组件样式和显式资源"] --> C
  C --> Y["宿主加载基础 CSS 与 rhemlet.css"]
  A --> O["文档样式"]
  B --> O
  D --> O
  Y --> O
```

1. `src/sdk/theme.ts` 校验并冻结主题。组合主题时，基础选择器重定向到新主题名，后续覆盖按声明顺序加入。主题内的 `@font-face` 和对应字体引用按主题名改写。
2. 在 `createRhemlet({ themes: [paper] })` 中登记主题。文首的 `<theme name="paper">` 选择整份文档的主题。省略时使用 `default`。`src/themes/document-theme.ts` 发现找不到名称、匹配重复、协议或模式不兼容时，产生警告并回退到默认主题。
3. `colorScheme` 可指定 `light` 或 `dark`。`auto` 在 SSR 与水合首帧使用浅色，挂载后依次读取文档根的 `data-theme`、最近祖先的模式属性和系统偏好。主题与深浅模式分别落在文档根元素上。
4. 资源按注册表引用、显式资源、主题 CSS 的顺序收集，相同 ID 去重。缺少必需样式或同一 ID 内容冲突会导致装配失败。宿主加载基础样式，并把 `rhemlet.css` 注入页面。`src/themes/contract.ts` 规定普通样式的层顺序为 `rhm.reset → rhm.defaults → rhm.components → rhm.themes → rhm.overrides`。公式另需 KaTeX 样式与字体。详见[主题协议](../reference/theme-protocol-ch.md)。

## 一个可运行的挂载示例

```tsx
import '@rhemlet/engine/styles/minimal.css';
import { createRhemlet } from '@rhemlet/engine/lite';
import { defineLocalTheme } from '@rhemlet/engine/sdk';
import { gfm } from '@rhemlet/engine/plugins/gfm';
import slider from '@rhemlet/engine/plugins/standard/component/slider';

const paper = defineLocalTheme({
  id: 'example/paper', name: 'paper', version: '1.0.0',
  css: [{
    id: 'example/paper.css',
    css: '[data-rhm-theme="paper"] h1 { letter-spacing: 0.04em }',
  }],
});
const rhemlet = createRhemlet({ plugins: [gfm, slider], themes: [paper] });
const source = [
  '<theme name="paper">',
  '# Report',
  '<slider label="Count" bind="n" initial="2" min="0" max="10">',
  '~~Old~~ Total {{ n * 3 }}',
].join('\n\n');

export function Report() {
  return (
    <>
      <style>{rhemlet.css}</style>
      <rhemlet.Document source={source} />
    </>
  );
}
```

这里的宿主只挂载一次 `Report`。多个文档复用同一个实例时，把 `style` 提到共同父级。首次编译时 `gfm` 识别删除线，`slider` 注册参数 `n`，主题选择器匹配标题，插值输出 6。把滑块移到 7 后，运行时把结果更新为 21。此时再编辑标题，绑定仍兼容就会保留 7。

## Worker、增量传输与编辑器

`@rhemlet/engine/lite/worker` 的 `startRhemletWorker` 在 Worker 内安装编译插件。完整请求传递 `rhemlet.compileOptions`。主线程用 `rhemlet.createRuntime(document)` 创建运行时，把两者交给 `rhemlet.DocumentView`，关闭文档时调用 `runtime.dispose()`。把同一组 `reactConfig`、`views` 与 `resources` 传给 `@rhemlet/engine/lite/server` 的 `await renderLocalStaticDocument(...)`。离线页面用 `@rhemlet/engine/lite/standalone` 的 `mountAll(root, rhemlet)` 按当前插件重新编译源文。绘图公式校验由 `math` 插件提供。

```mermaid
sequenceDiagram
  participant H as 编辑器或宿主
  participant P as 调度器或 Worker 池
  participant W as 编译 Worker
  participant S as 文档会话
  H->>P: documentId、revision、source、phase
  P->>W: 完整源码或基于已确认版本的编辑
  alt 缺少兼容基线
    W-->>P: 请求完整源码
    P->>W: 完整源码
  end
  W->>S: 用当前完整文本编译
  S-->>W: 结果与统计
  W-->>P: 完整结果或结果补丁
  P-->>H: 关联修订号的结果
  H->>P: 关闭文档并释放基线
```

`rhemlet.Document` 在本地持有会话。后台编译由宿主显式接入。单文档可用 `LocalCompileScheduler`，多文档用 `@rhemlet/engine/worker-pool` 的 `createLocalCompilePool`。`src/compiler/transport/` 处理协议、队列、编解码和补丁，`src/local/transport/worker-pool.ts` 负责池级调度。

- 池按文档跟踪递增修订号。默认 `latest` 合并过时任务，`all` 保留逐次处理并可能报告队列背压。协商 `patch-v1` 后可复用兼容的最终稿基线。流式快照只用于临时预览。关闭时调用 `release(documentId)`。
- 使用自定义 Lite Worker 时，在 Worker 内导入同一组编译插件并据配置创建编译器。主线程保留 React 实现。编辑器可另从 `@rhemlet/engine/authoring` 接入源码分析。作者脚本使用独立的 `src/local/runtime/author-script.worker.ts`。
- 排查编辑延迟时，先看 `session.stats.backend` 与 `route`，再看 `reusedBlocks`、`semanticTasks` 和 `sessionReason`。它们分别说明后端与当前路径、语法复用、语义工作和会话重建。跨线程与 React 呈现耗时需另看观察器事件。

## SSR、静态与离线交付

```mermaid
flowchart TD
  D["文档、配置、扩展需求"] --> P["createLocalExportPlan"]
  R["样式与资源"] --> P
  B["预构建的离线实现包"] --> P
  P -->|ssr| S["服务端渲染"]
  P -->|static| T["静态标记与状态"]
  P -->|offline| O["静态标记、状态与脚本"]
  T --> H["createLocalShareableHtml"]
  O --> H
  H --> F["静态 HTML / 打印"]
  H --> I["离线 HTML"]
  I --> V["校验恢复要求与实现"]
  V --> M["恢复运行时并水合或挂载"]
```

图中是带扩展的导出流程。普通 React SSR 可直接渲染 `rhemlet.Document`。`mode="static"` 可以用当前运行时值渲染只读内容。独立的 `@rhemlet/engine/react/static` 入口还会检查 `requiresRuntime === false` 和实际运行需求。

`src/export/plan.ts` 按目标检查组件能力、配置键、扩展摘要和资源。离线交付要求组件同时支持静态、交互、离线模式，并提供匹配的实现包。`createLocalShareableHtml` 校验源文与状态，把标记、样式和恢复信息写入 HTML。`src/standalone/session-core.tsx` 在打开离线文件时校验并恢复文档。`@rhemlet/engine/export-assets` 提供样式、打印资源和独立脚本等构建产物的访问入口。

## 体积边界与维护入口

```mermaid
flowchart LR
  E["公开 ESM 入口"] --> G["遍历静态依赖"]
  E --> B["Vite 生产构建"]
  G --> A["核对每个插件引入的依赖"]
  G --> Z["逐文件 gzip 求和"]
  B --> C["入口与静态 JS 分块"]
  C --> Q["逐块 gzip 合计 ≤ 280 KiB"]
```

`npm run build:lib` 后执行 `npm run test:lite-size`。`scripts/verify-lite.mjs` 保留空实例的完整返回值，检查 Lite 与纯编译入口的首屏生产 JS。React 和 React DOM 由宿主提供，CSS、字体、动态 Worker 与用户选择的插件单独计量。发布 ESM 静态图保留库分块，用于发现依赖泄漏。两种测量都按 1 KiB = 1024 字节计算。

| 要改动的部分 | 从这里开始 | 验证入口 |
| --- | --- | --- |
| 服务与入口 | `src/plugins/`、`src/engine-plugins.ts`、`src/assemblies/` | `tests/lite.test.tsx`、`npm run check:boundaries` |
| 语法、语义和复用 | `src/compiler/core/`、`src/compiler/frontends/`、`src/compiler/dispatch/` | `npm run test:compiler-entry`、编译器差分与会话测试 |
| 组件、主题与视图 | `src/sdk/`、`src/components/`、`src/themes/`、`src/react/rendering/` | `npm run test:theme:browser`、`npm run test:streaming:browser` |
| 包入口和分块 | `package.json`、`vite.lib.config.ts`、`scripts/sdk-chunks.ts` | `npm run test:lite-size`、`npm run test:boundary` |
| 公开契约与跨阶段行为 | `src/contracts/`、`src/local/types.ts`、`src/export/` | `npm run check` |

继续阅读[本地模块布局](local-module-layout-ch.md)、[组件开发参考](../integration/component-development-reference-ch.md)和[接入指南](../integration/local-integration-ch.md)。
