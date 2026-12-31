# Public API reference

**English** · [中文](public-api-ch.md)

This page lists every public interface Rhemlet offers to external developers: package entries, the command line, browser protocols and the editor package. Use it to choose an entry before reading the topic documents.

Three packages exist. Each has its own version and release workflow.

| Package | Version | Responsibility |
| --- | --- | --- |
| `@rhemlet/engine` | `0.12.2` | Compiler, runtime, authoring services, SDK, React and SSR rendering, export, build adapters |
| `@rhemlet/editor` | `0.5.2` | CodeMirror 6 source editor, toolbar, editor-side navigation |
| `rhemlet-demo` | private | Website, examples and deployment. No public API |

The engine ships ESM only and targets Node.js 22.12 or newer in Node builds. React 19 and Vite 8 are optional peers, each used by a subset of the entries.

## Quick index

| Entry | Kind | React | Node-only | One-line purpose |
| --- | --- | --- | --- | --- |
| `@rhemlet/engine` | ESM | No | No | Full core surface: one-shot and streaming compile, incremental sessions, runtime, state, Worker, shareable HTML |
| `@rhemlet/engine/compiler` | ESM | No | No | One-shot semantic compiler without the default preset (deprecated) |
| `@rhemlet/engine/compiler/standard` | ESM | No | No | One-shot compiler with GFM, native HTML, KaTeX and the default preset (deprecated) |
| `@rhemlet/engine/compiler/session` | ESM | No | No | Stateful per-document compile session with block reuse and disposal |
| `@rhemlet/engine/scan` | ESM | No | No | Read-only source analysis returning tokens, bindings and UTF-16 ranges |
| `@rhemlet/engine/worker-pool` | ESM | No | No | Compile multiple documents with a bounded Worker queue |
| `@rhemlet/engine/worker-client` | ESM | No | No | Worker-first Standard compile scheduler with on-demand asynchronous fallback |
| `@rhemlet/engine/react` | ESM | Yes | No | React document renderer and component development API |
| `@rhemlet/engine/react/worker-render` | ESM | Yes | No | Standard renderer and runtime helpers for already compiled documents, without the source compiler |
| `@rhemlet/engine/react/prepared` | ESM | Yes | No | Experimental browser IR-prepared Standard views and prepared host |
| `@rhemlet/engine/react/code-highlights` | ESM | No | No | Optional, renderer-only Worker hints for fenced code |
| `@rhemlet/engine/react/unstyled` | ESM | Yes | No | The same renderer without the stylesheet side effect |
| `@rhemlet/engine/react/minimal` | ESM | Yes | No | Streamlined 19-component renderer with GFM, KaTeX, code highlighting, and JS sessions |
| `@rhemlet/engine/lite` | ESM | Yes | No | Compile and render with a per-instance plugin registry that starts empty |
| `@rhemlet/engine/lite/compiler` | ESM | No | No | Create an independent Lite compiler and edit sessions |
| `@rhemlet/engine/plugins/{math,html,highlight,gfm,planner}` | ESM | No | No | Install typesetting, HTML, highlighting, GFM or block planning |
| `@rhemlet/engine/plugins/{compiler-v3,compiler-v3-external}` | ESM | No | No | Select bundled Wasm or supply a preloaded module |
| `@rhemlet/engine/plugins/standard` | ESM | Yes | No | Install all 49 Standard components |
| `@rhemlet/engine/plugins/standard/<pack>` | ESM | Yes | No | Install a component group and its style resources |
| `@rhemlet/engine/plugins/standard/component/<name>` | ESM | Yes | No | Install one component by tag name |
| `@rhemlet/engine/react/packed` | ESM | Yes | No | Compose and render explicitly selected React presets (deprecated) |
| `@rhemlet/engine/react/static` | ESM | Yes | No | Render a compiler-proven static document without a runtime or compile session |
| `@rhemlet/engine/react/static/server` | ESM | Yes | Yes | Render the same static view to hydratable server markup |
| `@rhemlet/engine/react/server` | ESM | Yes | Yes | Strict SSR adapter returning markup or diagnostics |
| `@rhemlet/engine/react/runtime` | ESM | Yes | No | Component-facing React hooks: timers, frames, swipe, keys, state |
| `@rhemlet/engine/sdk` | ESM | No | No | Component, preset and theme manifests with validation |
| `@rhemlet/engine/contracts` | ESM | No | No | Pure cross-stage types and helpers: limits, component kernel, schema, colors and HTML names |
| `@rhemlet/engine/presets/default` | ESM | No | No | The 49-component default preset as plain data |
| `@rhemlet/engine/presets/default/packs` | ESM | No | No | Four named subsets of the default preset |
| `@rhemlet/engine/presets/default/packs/react/<pack>` | ESM | Yes | No | React implementation and CSS resources for `controls`, `layout`, `data` or `visuals` (deprecated) |
| `@rhemlet/engine/presets/minimal` | ESM | No | No | The 19-component minimal preset |
| `@rhemlet/engine/presets/minimal/react` | ESM | Yes | No | React implementations for the minimal preset |
| `@rhemlet/engine/plugins/*` | ESM | Yes | No | Eight optional official component packages |
| `@rhemlet/engine/authoring` | ESM | No | No | Analysis, completion, rename, formatting, catalog, capability manifest, toolbar commands |
| `@rhemlet/engine/mcp` | ESM | No | Yes | Agent toolkit and zero-dependency MCP JSON-RPC 2.0 stdio server |
| `@rhemlet/engine/export` | ESM | No | Partly | Export preflight, shareable HTML, bundle sealing, restoration rules |
| `@rhemlet/engine/export-assets` | ESM | No | Yes | Locate the stylesheets, notices and runtime that an export embeds |
| `@rhemlet/engine/build` | ESM | No | Yes | Build a standalone interactive bundle through Vite |
| `@rhemlet/engine/vite` | ESM | No | Yes | Vite plugin for directory discovery and virtual modules |
| `@rhemlet/engine/vite/client` | types | — | — | Declarations for the virtual modules |
| `@rhemlet/engine/standalone` | ESM | Yes | No | Programmatic mount API for the bundled standalone runtime |
| `@rhemlet/engine/standalone/host` | ESM | Yes | No | The same mount API bound to a fixed React configuration |
| `@rhemlet/engine/testing` | ESM | No | No | Manifest and behavior compliance runners |
| `@rhemlet/engine/testing/react` | ESM | Yes | Yes | Static and SSR compliance runners |
| `@rhemlet/engine/testing/browser` | ESM | No | No | Browser lifecycle compliance with an optional Playwright driver |
| `@rhemlet/engine/runtime` | ESM | No | No | Document identity, seeds, random, scheduler, component-state registry, network channels |
| `@rhemlet/engine/runtime/browser` | ESM | No | No | `localStorage` persistence, page-hide flush, HTTP/SSE, WebSocket, WebRTC adapters |
| `@rhemlet/engine/observability` | ESM | No | No | Observe compilation, Workers and rendering, and produce diagnostic and performance reports |
| `@rhemlet/engine/pdf` | ESM | No | Yes | Preview: render prepared static HTML to PDF bytes through Playwright |
| `@rhemlet/engine/styles.css` | CSS | — | — | Document, component and theme styles |
| `@rhemlet/engine/styles/minimal.css` | CSS | — | — | Styles for the minimal preset |
| `@rhemlet/engine/styles/core.css` | CSS | — | — | Core document, control and theme styles |
| `@rhemlet/engine/styles/math.css` | CSS | — | — | KaTeX math styles and external woff2 fonts |
| `@rhemlet/engine/styles/visuals.css` | CSS | — | — | Chart, plot, diagram and gallery styles |
| `@rhemlet/engine/screen.css` | CSS | — | — | Alias of `styles.css` |
| `@rhemlet/engine/print.css` | CSS | — | — | Print layout; load after `styles.css` |
| `@rhemlet/engine/notices` | file | — | — | Generated third-party notices |
| `@rhemlet/engine/assets/standalone.js` | IIFE | — | — | Prebuilt browser runtime exposing `Rhemlet` |
| `@rhemlet/engine/package.json` | file | — | — | Package metadata |

## Compilation and the core runtime

### Embedding and multiple documents

`LocalCompileOptions.embedding` defaults to `{ expressions: 'evaluate', onUnsupported: 'error', allowImages: true, allowInteractive: true, allowExternalSlots: false }`. `expressions: 'literal'` preserves interpolation delimiters in text and compatible string attributes. Use the compile `config` to select the component registry. HTML permissions come from the existing capability flags.

With `onUnsupported: 'fallback'`, unsupported nodes and node-level errors in attributes, component structure, plots, tables, and navigation fall back to escaped source. `node.fallback` records the diagnostic code and UTF-16 range. The compiler rechecks dependencies and builds runtime metadata from the surviving nodes. Headings keep their anchors, and the first valid explicit anchor keeps its ID when another repeats it. Resource budget errors, including extended HTML limits, fail compilation.

Successful compilations report `document.requiresRuntime` and `document.usedComponents` (also on the single-pass compiler's `program`). Use `usedComponents` to preload implementations and select CSS before rendering. It lists distinct component names in first-use order from the published tree, including built-in, SDK and declared legacy host components. It includes components in conditional branches and omits declarations removed by the compiler, source fallbacks, and external slot names. Older documents may omit the field.

Pass a document with `requiresRuntime: false` to `LocalStaticDocumentView` from `@rhemlet/engine/react/static` or `renderLocalStaticMarkup` from `@rhemlet/engine/react/static/server`. The server function returns markup and diagnostics on success, and structured diagnostics on failure. The literal profile supports `<if when="true">` and `<if when="false">`. Components whose manifest declares static rendering can use the matching `reactConfig` when their attributes are literal. Components without an implementation show a placeholder.

Legacy `hostComponents` with literal attributes and no runtime dependencies also work in both static entry points. Pass the existing `hostData` and `hostRenderer(node, data, ctx)` directly. The callback receives the original node, including its ID and source range, and a read-only `ctx.runtime` projection. `ctx.mode` is `'static'` and `ctx.setValue()` returns `false`. Synchronous data is looked up as `kind:ref`. Only `undefined` means missing.

For missing keyed data, pass a stable `resolveHostData({ kind, ref, signal })` callback. The server and first client render show the same loading placeholder, and resolution starts after hydration. Changing the lookup or removing the node aborts its pending request. A missing value, resolver failure, or synchronous renderer exception affects only that node. In the browser, a node boundary also handles errors thrown by the React subtree returned by the renderer. During SSR, errors thrown by that subtree fail the server render. Use the same synchronous data, renderer and resolver presence for SSR and hydration.

Enable `allowExternalSlots` for `<external slot="references" />`. The host can supply content synchronously through `renderExternalSlot({ name, locale, range })`. `resolveExternalSlot({ name, signal })` can return a React component or a promise, and is invoked after mounting in the browser. Server rendering with a resolver emits a stable loading placeholder. Slots with no host renderer show an unavailable placeholder. Choose permitted slot names in the host before loading any implementation. If one slot renderer throws, the slot reports the failure through `onDiagnostics` and shows the unavailable placeholder while normal siblings keep rendering. Keep the slot renderer or resolver stable across renders; the loader caches by resolver identity, and an inline function restarts the request. Server rendering and client hydration must use the same slot strategy so the first client render matches the server markup. See the [static embed example](../../examples/integration/README.md#static-embed).

`createLocalRuntimePool()` from `@rhemlet/engine` provides leases scoped to compatible document and runtime options. Release each lease when the consumer unmounts, or use `LocalPooledDocumentView` to tie lease ownership to the React lifecycle.

`stableComponentKeys` preserves React slots across append-only updates when the rendered parent, sibling index, node type and component name stay the same. React retains the instance when the rendered component type also stays the same. Inserts, deletes and reordering can remount a component or leave its state at the old slot when the replacement has the same type and name. Moving a node to another rendered parent mounts a new instance there. Slots that disappear unmount.

### `@rhemlet/engine/worker-pool`

`createLocalCompilePool()` accepts `{ documentId, revision, source, options, sourcePhase, priority }`. Revisions increase per document. A source beyond the document body length limit (counting inline Markdown Base64 images as short references) is rejected as `source-too-large` before it enters the queue. The default `latest` policy rejects replaced tasks with `LocalCompilePoolTaskError.kind === 'superseded'`. A newer final supersedes an older pending final for the same document; a newer streaming snapshot only supersedes older streaming snapshots and queues behind a final. Use `all` for ordered delivery and handle `backpressure` when its queue fills. Call `release(documentId)` when a document is permanently closed; it cancels that document's pending tasks and forgets its revision chain and baselines so the ID can be reused. A Worker that negotiates `patch-v1` can reuse a compatible final baseline for the same document. The pool retries with full source if the Worker no longer holds the baseline. Pass a `LocalObserver` to read pool events, then forward an outcome's trace ID, document ID and revision as `trace` on the React view to correlate loading and mount events.

The pool sets `reuseSource: true` on full Worker requests. For documents longer than 100,000 UTF-16 code units, a supporting Worker can answer with `sourceOmitted: true` and an empty `document.source`; the pool and scheduler restore the source from the matching request before validation. Peers that omit `reuseSource` receive complete documents as before.

Base priority is clamped to `[-10, 10]` and defaults to `0`. Each 100 ms of queue time adds one point. `setPriority` updates the document's queued requests and leaves in-flight work running.

Call `pool.hold()` while scrolling to pause dispatch of document compiles, including full retries and local fallback. Already dispatched work may finish, and pool warmup and idle recycling continue. The pool still accepts, supersedes and cancels queued requests under the normal policy and capacity. `pool.resume()` resumes dispatch with the existing priorities and queue age. Both calls are idempotent.

### `@rhemlet/engine/worker-client`

Worker-first Standard compile client that keeps the compiler out of the page's startup module graph. Value exports are `LocalCompileScheduler`, `compileFailureDiagnostic`, `localCompileOptionsKey`, `localWorkerOptionsKey`, `LOCAL_COMPILE_DELAY_MS` and `LOCAL_COMPILE_PREPARATION_DELAY_MS`; scheduler option and Worker protocol types are also exported. Use `startCompilerV3Worker` from the compiler Worker entry inside the Worker.

The scheduler exchanges complete results, `patch-v1` patches, flat results and optional author analysis with the Worker. If the Worker cannot be created, crashes or times out (`timeoutMs`, default 30,000 ms), it dynamically imports a built-in Standard session fallback. Unlike the root `LocalCompileScheduler`, the first built-in fallback result is asynchronous and can arrive after `schedule()` returns. Observe `onResult` and `onPendingChange` (and `onModeChange` for `'worker'` to `'fallback'` transitions); cancelled or superseded results are never delivered. Precache the fallback chunks when first-visit offline recovery must work, and avoid statically importing the root compiler on the same page when the goal is to skip its startup cost. The root `@rhemlet/engine` scheduler and `compileLocal` keep their existing behavior. See [compiler and Worker integration](../integration/compiler-en.md).

### `@rhemlet/engine`

The full core surface. No React, no stylesheet, no DOM.

| Area | Exports |
| --- | --- |
| One-shot compile | `compileLocal`, `LocalCompileResult`, `LocalCompileOptions` |
| Compilation cache identity | `localCompileCacheKey`, `LocalCompileCacheKeyOptions`, `localCompileOptionsKey` |
| Incremental editing | `createLocalCompileSession`, `LocalCompileSession`, `LocalIncrementalStats` |
| Streaming source | `LocalSourcePhase`, `LocalCompileStatus`; phased session and scheduler arguments |
| Runtime | `createLocalRuntime`, `updateLocalRuntime`, `notifyLocalRuntime`, `LocalRuntime`, `LocalSnapshot` |
| Expressions and math | `compileExpression`, `LocalExpressionError`, `compileLatex`, `compilePlotFormula`, `plotFormulaKind`, `implicitGridSize`, `samplePlot`, `sampleImplicit`, `sampleParametric`, `samplePolar` |
| Diagnostics | `formatLocalDiagnostic`, `LOCAL_DIAGNOSTIC_CODES`, `isLocalDiagnosticCode`, `localDiagnosticTemplate`, `localDiagnosticTemplateKeys` |
| State files | `createLocalStateFile`, `parseLocalState`, `resolveLocalState`, `applyLocalState`, `exportLocalState`, `importLocalState`, `serializeLocalState`, `LOCAL_STATE_FORMAT` |
| State retention | `planLocalStateRetention`, `applyLocalStateRetention` |
| Source versions | `inspectLocalSourceVersion`, `checkLocalUpgrade`, `migrateLocalSource`, `LOCAL_SYNTAX_VERSION` |
| Authoring (re-export) | `analyzeLocalSource`, `completeLocalSource`, `renameLocalBinding`, `formatLocalSource` |
| Background compile | `LocalCompileScheduler`, `startLocalCompileWorker`, `LOCAL_COMPILE_DELAY_MS`, `LOCAL_COMPILE_PREPARATION_DELAY_MS`, `compileFailureDiagnostic`, `localWorkerOptionsKey`, `LocalCompileOutcome`, `LocalCompileRequest`, `LocalCompileResponse` |
| Result patches | `LOCAL_RESULT_PATCH_PROTOCOL`, `diffSourceEdit`, `applySourceEdit`, `encodeLocalResultPatch`, `applyLocalResultPatch` |
| Themes | `LOCAL_THEME_PROTOCOL`, `DEFAULT_LOCAL_THEME`, `resolveLocalTheme`, `isLocalThemeName` |
| HTML envelope | `createShareableHtml`, `resolveLocalStateBaseline`, `SHAREABLE_HTML_FORMAT`, `SHAREABLE_HTML_FORMAT_V2`, `serializeForScript`, `escapeInlineScript` |
| Component state | `LOCAL_STATE_FORMAT`, `localSourceDigest`, plus the `./export/component-state` surface |

Use this entry when a host compiles, runs and persists documents in memory. `compileLocal()` is the one-shot full compiler; `createLocalCompileSession()` reuses unchanged Markdown blocks across edits; `createLocalRuntime()` owns parameters, subscriptions and disposal. The runtime writes no storage, cookies or network on its own.

`LocalCompileOptions.sourcePhase` marks a snapshot as `streaming` or `final`; sessions accept `compile(source, options?, phase?)` and `compileShared(source, options?, phase?)`, and `LocalCompileScheduler.schedule(source, options?, hint?, phase?)` takes the same phase, with `final` bypassing the debounce. Explicit phases add `status` (`partial`, `valid`, `recovered`, `failed`), and streaming results may add `transientDiagnostics`; transient diagnostics never appear in `diagnostics`. Worker full requests and responses echo `sourcePhase` when a phase was declared (on the request or the options object); phase-less legacy jobs omit it. `LocalCompileOutcome.sourcePhase` reports it, revisions stay monotonic, and streaming results never become patch baselines. One-shot `compileLocal` and the compiler entries remain final-only.

`LocalCompileOptions.htmlIslands` enables the Compiler V3 HTML island emitter. The value `true` or an options object with `includeCodeBlocks`, `locale` and `staticMode` turns contiguous static Markdown runs into sanitized, chunked `htmlIsland` nodes with `islandMeta`; reactive syntax, components, math, raw HTML and ambiguous inline Markdown remain React nodes. `LocalReactiveDocument` enables islands by default under V3 when source navigation, URL policy, image resolution, tracing, streaming and embedding are not active; pass `htmlIslands: false` to keep the full React node tree. V2 ignores the option.

Confirmed Markdown raster image destinations using `data:image/(png|jpeg|gif|webp);base64,` are substituted with short `rmd-image:N` references before Markdown syntax parsing. `MAX_LOCAL_DOCUMENT_LENGTH` (1,000,000 UTF-16 code units) and syntax-node/parse-work budgets apply to that substituted body, while decoded bytes are bounded separately by `MAX_INLINE_IMAGE_BYTES` (16 MiB per image) and `MAX_INLINE_TOTAL_BYTES` (128 MiB total) from `@rhemlet/engine/contracts`; limit errors report `local.budget` with message keys `local.budget.inlineImage` or `local.budget.inlineTotal`. Image nodes omit `url` and carry `inlineImageRange?: SourceRange` into the original source; all published node and diagnostic ranges refer to original UTF-16 offsets. Code blocks, escaped constructs and ordinary links count as body text. `LocalDocumentView` accepts `inlineImageBlobs?: boolean` to decode accepted inline data URLs of at least 65,536 characters into Blob object URLs near the viewport in interactive browser previews (requires `blob:` in CSP `img-src`); HTML export keeps data URLs. See [local mode integration](../integration/local-integration-en.md).

Use `captureLocalMacroState(runtime)` to save a macro document's private controls, or pass a compiled document and snapshot to `createLocalMacroStateFile(document, snapshot.state)`. Both produce a `rhemlet-macro-state/v1` file. Call `applyLocalState(runtime, state, { macroState })` to restore public parameters and private controls in one transaction. Restoration requires the exact UTF-16LE source digest, compilation configuration, and complete private binding set.

### `@rhemlet/engine/compiler`

**Entry migration** — `@rhemlet/engine/compiler` and `@rhemlet/engine/compiler/standard` are deprecated. For new code use `createRhemletCompiler` from `@rhemlet/engine/lite/compiler` or `compileLocal` from the root for Standard. The legacy factories retain frozen `CompileResult` values. Read `result.ok`, `result.document` and `result.diagnostics` on the new `LocalCompileResult`. Replace `@rhemlet/engine/react/packed` with `@rhemlet/engine/lite` and `presets/default/packs/react/*` with `plugins/standard/*`.

A single-pass compiler with no component preset. It keeps CommonMark, Rhemlet structure, expressions, bindings, semantic checks and budgets. It creates no session, Worker, timer or cache, and loads no React, CSS, theme implementation or preset.

```ts
import { createCompiler } from '@rhemlet/engine/compiler';

const result = createCompiler().compile('# Notes\n\nPlain Markdown.');
```

Capabilities the minimal assembly does not install produce an explicit capability diagnostic instead of silently changing meaning. For example `enableCss` reports `local.capability.html`.

### `@rhemlet/engine/compiler/standard`

The same result contract, wired to the full experience: the default preset, GFM, native HTML parsing and repair, Lezer block planning, the KaTeX display precheck and plot formula semantics. Use it when a host wants one-shot compilation with the complete language but without sessions, Workers or React.

Both factories validate options at creation and freeze a snapshot. Invalid configuration throws `CompilerConfigurationError`. Results carry `status: 'valid' | 'recovered' | 'failed'`, plus `ok`, `document`, `diagnostics`, `program`, `recoveries` and check coverage.

### `@rhemlet/engine/compiler/session`

| Export | Purpose |
| --- | --- |
| `createLocalCompileSession` | Create one incremental session per document |
| `LocalCompileSession` | `compile`, `compileShared`, `stats`, `prepare`, `clear` and `dispose` |
| `LocalIncrementalStats` | Mode, block and timing counters for the last compile |
| `localCompileCacheKey` | Cache identity for a source snapshot, compile options, configuration, phase and policy version |
| `localCompileOptionsKey` | Identity for compile options alone |

```ts
import { createLocalCompileSession } from '@rhemlet/engine/compiler/session';

const session = createLocalCompileSession();
const result = session.compile('<number bind="count" label="Count" initial="1">\n\nTotal: {{ count }}', undefined, 'final');
console.log(result.status, session.stats.mode);
session.dispose();
```

The entry may load the parser and the standard compile assembly. It loads no React, CSS, DOM, Worker scheduling, or authoring service, catalog or command modules; the standard assembly may carry preset authoring data such as localized titles, keywords and insertion text. Cache identity remains source + option key + component configuration key. Compiled document objects are not promised as a cross-version serialization format.

### `@rhemlet/engine/scan`

| Export | Purpose |
| --- | --- |
| `analyzeLocalSource` | Read-only analysis of tags, attributes, interpolations, bindings and diagnostics |
| `AuthorToken`, `AuthorBinding`, `AuthorAnalysis` | Result types; every `range` is a UTF-16 source offset |

```ts
import { analyzeLocalSource } from '@rhemlet/engine/scan';

const analysis = analyzeLocalSource('<number bind="count" label="Count">');
for (const token of analysis.tokens) console.log(token.kind, token.range);
```

The entry returns data only: completion, rename, formatting, insertion templates, catalog and toolbar commands stay in `@rhemlet/engine/authoring`. Its graph may include the pure parser, source ranges, compile options, diagnostics and preset authoring data; it excludes the catalog and command services, React, CSS and the incremental session.

## React rendering

### `@rhemlet/engine/react`

| Export | Purpose |
| --- | --- |
| `LocalReactiveDocument` | Compiles a `source` string and owns the runtime; the usual entry for an article |
| `LocalDocumentView` | Renders a host-compiled `LocalDocument` with a host-owned `LocalRuntime` |
| `createReactConfig`, `createReactHost` | Bind component manifests to React implementations |
| `defineReactComponent`, `defineReactComponentPackage`, `defineReactPreset`, `defaultReactPresetPackage` | Package formats for external and official components |
| `reportLocalComponentError`, `safeLocalComponentEvent`, `LocalReactExtensionMissingError`, `validateLocalReactExtensions` | Component error and lifecycle helpers |
| Component context types | `LocalComponentContext`, `LocalComponentRuntime`, `LocalComponentServices`, `LocalComponentBindingHandle`, `LocalComponentContent` and the related value, table, option and locale types |
| Adapter primitives | `compileExpression`, `compileLatex`, `compilePlotFormula`, `samplePlot`, `sampleImplicit`, `sampleParametric`, `samplePolar`, `layoutDiagram`, `diagramEdgePath`, `TableSurface`, `LatexView`, limits and formatting helpers |
| Adapter utilities | `useComponentView`, `useWriter`, `useDisabled`, `useResetToken`, `useSourceAttributes`, `useValidationField`, `useValidationHint`, `formatNumber`, `snapToStep` and the other `component-utils` helpers |

`LocalReactiveDocument` also accepts `sourcePhase?: 'streaming' | 'final'` and `onTransientDiagnostics?: (diagnostics: Diagnostic[]) => void`. While streaming it renders in static mode and defers side effects; `final` restores the host's interaction mode. See [Streaming source compilation](../integration/local-integration-en.md#streaming-source-compilation). Renderer props are described in [Local mode integration](../integration/local-integration-en.md). Neither component accepts `className`, `style` or children.

### `@rhemlet/engine/react/worker-render`

Presentation side of Standard for an already compiled `LocalDocument`, including results from `@rhemlet/engine/worker-client`. Exports `LocalDocumentView` (rendering `document` with the full Standard views), `createReactHost`, `createLocalRuntime`, `updateLocalRuntime`, `notifyLocalRuntime`, `planLocalStateRetention`, `applyLocalStateRetention`, and the related props, runtime, state-retention and node types. It does not export `LocalReactiveDocument`, source compilation, Worker server or export APIs, and its module graph excludes them. Import `@rhemlet/engine/styles.css` once in the application shell; this entry injects no CSS. Rendering is synchronous and uses the same Standard components, math and HTML views as `@rhemlet/engine/react`.

### `@rhemlet/engine/react/prepared`

Experimental browser-only IR-prepared Standard entry. Exports `prepareWorkerDocument(document, host?)`, `PreparedDocumentView`, `createPreparedWorkerHost`, `createLocalRuntime`, `updateLocalRuntime`, `notifyLocalRuntime`, `planLocalStateRetention` and `applyLocalStateRetention`, plus `PreparedWorkerDocument` and host types. `createPreparedWorkerHost(input?)` keeps the default preset, config and resources of the eager Standard host while loading stock component implementations on demand.

`prepareWorkerDocument` inspects compiled IR (including initially hidden branches), not source strings, and requests required math, HTML and highlight services together with the stock component views actually used. Plain prose or already warmed combinations return synchronously; other combinations return a promise. Unknown or opaque extensions and snapshots lacking per-component contracts take the conservative eager path. Store a monotonically increasing token per Worker result and publish the prepared value only while its token is still current, then render `<PreparedDocumentView prepared={prepared} runtime={runtime} />` with a runtime for the same document. Keep the previous document and report or retry on chunk load failure. With Vite, import `host` from `virtual:rhemlet/prepared-host` so the page does not also statically import the eager Standard host. Eager Standard, SSR, export and standalone entries are unchanged.

### `@rhemlet/engine/react/unstyled`

The identical React surface without importing `styles.css`. Hosts that inject the stylesheet themselves, or render inside a shadow root, use this entry.

### `@rhemlet/engine/react/code-highlights`

To overlap highlighting with editor layout, call `prepareLocalCodeHighlights(document.nodes)` in a Worker **after** posting the ordinary compile result. Iterate the returned batches. Transfer each `LocalCodeHighlights` packet with `[hints.tape.buffer]` as the transfer list. Yield between batches and stop iterating when a newer revision arrives. On the main thread, call `acceptLocalCodeHighlights(document.nodes, hints)` only for the **same document and revision**, using the same package version. Send hints on a separate message channel or consume them before the compiler protocol handler.

The payload contains source offsets and a table of token classes, not HTML. The renderer escapes the local source. Preparation covers only explicit, supported root-level code blocks (up to 256 blocks and 200,000 characters per batch; 20,000 per block). No view waits for this optional cache: late, missing or malformed entries use the synchronous path. The binary layout is internal, not a storage format.

### `@rhemlet/engine/react/minimal`

Minimal includes 19 components, GFM, KaTeX with mhchem, and synchronous code highlighting. The directly exported `LocalReactiveDocument` uses JS sessions and displays native HTML as escaped text. `createReactHost()` and `createReactConfig()` use the minimal preset.

Use `createRhemlet()` to add Lite plugins to the minimal preset. This example enables native HTML, Lezer block planning, and Rust/Wasm V3. Each is independent, so import and register only the plugins you need.

```tsx
import { createRhemlet } from '@rhemlet/engine/react/minimal';
import { html } from '@rhemlet/engine/plugins/html';
import { planner } from '@rhemlet/engine/plugins/planner';
import { compilerV3 } from '@rhemlet/engine/plugins/compiler-v3';
import '@rhemlet/engine/styles/minimal.css';

const rhemlet = createRhemlet({ plugins: [html, planner, compilerV3] });
export const Preview = ({ source }: { source: string }) => <rhemlet.Document source={source} />;
```

`rhemlet.Document`, `rhemlet.DocumentView`, `rhemlet.compile()`, and `rhemlet.createSession()` share the instance configuration. With V3 installed, set `compilerBackend="v2"` on `rhemlet.Document` to select JS. Use `compilerV3WithModule` for external Wasm. Extended HTML still requires host permission. Registering a built-in plugin (`gfm`, `math`, or `highlight`) twice throws an error.

### `@rhemlet/engine/react/server`

`renderLocalStaticDocument` runs capability preflight, validates the installed contracts and returns either markup or structured diagnostics. Its markup is the intended `staticMarkup` input for static and offline export; keeping React text boundaries lets the standalone runtime hydrate the same tree.

### `@rhemlet/engine/react/runtime`

Hooks for component implementations: `useTicker`, `useFrame`, `useSwipe` with `classifySwipe`, `useKeys` with `isEditableTarget`, and `useComponentState`. The entry imports no renderer and no compiler.

## Rhemlet Lite

Standard installs the official plugins by default. Lite starts with an empty component registry. `createRhemlet({ plugins })` accepts engine capabilities, React preset packages, component packages and individual implementations from `defineReactComponent`. Each instance keeps a fixed registry. Creation reports missing dependencies and incompatible registrations.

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

- `rhemlet.Document` accepts `source`, `mode`, `sourcePhase` and `compileOptions`. Create the instance outside the render function to reuse the session. Set `mode="static"` for static output.
- `rhemlet.compile(source, options?, selection?)` returns a `LocalCompileResult`. Use `rhemlet.createSession({ backend: 'auto' })` per document. It exposes `compile(source, options?, phase?)`, `stats`, `clear()` and `dispose()`. Check `diagnostics` for unregistered tags and syntax fallback.
- The compiler and renderer share `rhemlet.config`. Pass `rhemlet.compileOptions` to a Worker and `rhemlet.reactConfig` to an existing view. Supply themes, fonts and resources during creation. Load `rhemlet.css` alongside the application's document styles. Official controls use CSS modules supplied by `@rhemlet/engine/styles/minimal.css`. Use `@rhemlet/engine/styles.css` for the full Standard design.
- The groups are `controls`, `layout`, `data` and `visuals`. Install `data` alongside `visuals`. Individual plugins also need their child tags, such as `option` for `select`. The full `@rhemlet/engine/plugins/standard` plugin preserves the default configuration fingerprint. Add `@rhemlet/engine/plugins/network` for submissions.

### Installing engine capabilities

`createRhemlet()` provides CommonMark, Rhemlet declarations, expressions, macros, incremental JS compilation, a reactive runtime and a React document. Import each capability by name. Each instance accepts one plugin per capability.

| Subpath under `@rhemlet/engine/plugins/` | Export | Behavior |
| --- | --- | --- |
| `math` | `math` | Adds KaTeX, chemistry notation and compile-time display checks. Formulas default to text. Expression evaluation works independently |
| `highlight` | `highlight` | Adds syntax highlighting. Code blocks default to escaped text with a copy action |
| `html` | `html` | Adds native tags, entities, tables, fragment repair and sanitization. Lite defaults to text fallback or diagnostics. Host grants still govern extended HTML, CSS and scripts |
| `gfm` | `gfm` | Adds pipe tables, strikethrough, task lists, footnotes and autolinks |
| `planner` | `planner` | Adds Lezer block planning to the shared Markdown parser |
| `compiler-v3` | `compilerV3` | Bundles Wasm with JS fallback. Lite defaults to JS. Select `backend: 'v2'` to force JS |

To migrate from the previous Lite assembly, add `math, highlight, html, gfm, planner, compilerV3` to the existing component list for full syntax and rendering. `plugins/standard` installs the official components. The default `@rhemlet/engine` and `@rhemlet/engine/react` entries supply the complete Standard assembly. Load KaTeX styles and fonts in your application for typeset formulas.

For compilation alone, `createRhemletCompiler({ plugins, config })` exposes the same `compile` and `createSession` methods. Pass `rhemlet.config` to reuse the component manifests. Capability plugins contain functions, so import and install matching plugins inside a Worker. Highlighting is renderer-only.

For independent Wasm caching, serve the package asset `@rhemlet/engine/compiler/v3.wasm` at the URL below. Choose `compilerV3WithModule` in place of the embedded `compilerV3`. The loader verifies integrity and returns `null` on failure, selecting JS for the session.

```ts
import { createRhemletCompiler } from '@rhemlet/engine/lite/compiler';
import { gfm } from '@rhemlet/engine/plugins/gfm';
import { compilerV3WithModule, loadCompilerV3Module } from '@rhemlet/engine/plugins/compiler-v3-external';

const wasm = await loadCompilerV3Module('/assets/rhemlet-compiler-v3.wasm');
const compiler = createRhemletCompiler({ plugins: [gfm, compilerV3WithModule(wasm)] });
const result = compiler.compile('~~Draft~~');
```

### Worker and stateless view

Install compiler plugins inside the Worker with `startRhemletWorker` from `@rhemlet/engine/lite/worker`. Send `rhemlet.compileOptions` on full requests. Create a runtime with `rhemlet.createRuntime(document)`, pass both to `rhemlet.DocumentView`, and call `runtime.dispose()` on close. Pass the same `reactConfig`, `views` and `resources` to `await renderLocalStaticDocument(...)` from `@rhemlet/engine/lite/server`. The Lite adapter loads the strict HTML checker only if the rendered markup contains a possible error marker; Standard SSR remains synchronous. For offline pages, `mountAll(root, rhemlet)` from `@rhemlet/engine/lite/standalone` recompiles the source with the installed plugins. The `math` plugin supplies plot formula validation.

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

## Component SDK and presets

Use `createRhemlet({ plugins })` from `@rhemlet/engine/lite` to compose React packs. Compile with `host.compileOptions`, render with `host.reactConfig` and load `host.css` alongside the document base styles. `deriveLocalReactPreset(pack, { include })` or `{ exclude }` selects semantic manifests and React implementations together, retaining the styles those manifests reference. `deriveLocalPreset` selects the semantic manifests for compiler-only use. Both preserve declared preset dependencies. Use the individual pack imports to control the bundle graph.

To omit unselected implementations within a pack, import the components individually:

```ts
import { createRhemlet } from '@rhemlet/engine/lite';
import card from '@rhemlet/engine/plugins/standard/component/card';
import badge from '@rhemlet/engine/plugins/standard/component/badge';
import '@rhemlet/engine/presets/default/packs/css/resources/layout.css';

const host = createRhemlet({ plugins: [card, badge] });
```

Each entry provides one manifest and its React implementation. Include any structural components used by the document, such as `column` for a `data-table` with explicit columns. Components outside the selected schema follow the compiler's unknown component or embedding fallback rules. Filtering an imported aggregate pack selects the registry; direct imports let the bundler omit sibling views.

Use `@rhemlet/engine/presets/default/packs/css/<pack>.css` for a whole pack, or load only the resource files needed by your subset. `packStyleManifest` from `@rhemlet/engine/presets/default/packs/styles` maps component names to style IDs, packs to CSS files and resource IDs, and resource IDs to CSS files and selectors. Use the `file` values as package specifiers. A resource may serve several components or packs; load a shared resource once. Load these files alongside the document base styles, or use `host.css` for the selected resources instead.

`createDeferredReactConfig(config, { components, resolver, resolveSync })` pairs an existing compiler config with React implementations. Pre-registered implementations take precedence. Optional `resolveSync({ name, definition })` can serve an already loaded implementation during SSR and in the browser; use the same lookup on both sides. The async `resolver({ name, definition, signal })` starts after mount, shares one request per definition, and receives an abort signal when its last subscriber leaves. SSR emits a stable loading placeholder for unresolved implementations. In `LocalStaticDocumentView`, custom components also need a matching contract that declares static, noninteractive rendering, and the compiled document must be runtime free.

### `@rhemlet/engine/sdk`

| Group | Exports |
| --- | --- |
| Definition | `defineLocalComponent`, `readLocalComponentManifest`, manifest limits, protocol constants |
| Configuration | `createLocalConfig`, `readLocalConfig`, `localConfigKey`, `snapshotLocalConfig`, `localComponentConfigKey`, `validateLocalDocumentConfig` |
| Registry | `getLocalComponentRegistry`, `getLocalComponentDefinition`, `localComponentSchemas` |
| Presets | `defineLocalPreset`, `readLocalPresetPackage`, `localPresetDigest` |
| Themes | `defineLocalTheme`, `composeLocalTheme`, `collectLocalThemeCss`, `isLocalInlineCss`, `LocalStyleResource` |
| Assembly | `localAssemblyIdentity`, `localAssemblySeal`, `localConfigKeyMatches` |
| Compatibility | `LOCAL_COMPAT_PROFILES`, `findLocalCompatProfile`, `localCompatProfiles` |
| Props and bindings | `resolveLocalComponentProps`, `resolveLocalComponentProp`, `resolveLocalComponentBindingConstraints`, `localBindingAttributeNames`, `localComponentHostBinding` (supports dynamic read-only `kind: 'table'` props resolved to frozen `LocalTable` snapshots) |
| Data types | `LocalTable`, `LocalRecord`, `LocalField`, `LocalScalar` |
| Versions and protocols | `LOCAL_SDK_VERSION`, `LOCAL_COMPONENT_PROTOCOL`, `LOCAL_PRESET_PROTOCOL`, `LOCAL_REACT_PRESET_PROTOCOL`, `LOCAL_CONFIG_PROTOCOL`, `LOCAL_CONFIG_PROTOCOL_V2`, `LOCAL_EXTENSIONS_PROTOCOL`, `LOCAL_ASSEMBLY_PROTOCOL`, `localVersionSatisfies`, `parseLocalVersionRange` |
| Style contract | `LOCAL_STYLE_CONTRACT`, `LOCAL_STYLE_LAYERS`, `LOCAL_THEME_STYLE_LAYER`, `LOCAL_STYLE_LAYER_ORDER` |

Manifests are plain, serializable data. Registration validates identities, names, protocols, dependencies and budgets, then copies and freezes. `readLocalConfig` revalidates a serialized configuration and recomputes its semantic key, so a host can round-trip configuration through JSON safely.

### `@rhemlet/engine/contracts`

The pure cross-stage types and helpers shared by the SDK, the language core and component packages. The entry imports no other engine layer.

| Group | Exports |
| --- | --- |
| Limits | `MAX_LOCAL_DOCUMENT_LENGTH`, `MAX_INLINE_IMAGE_BYTES`, `MAX_INLINE_TOTAL_BYTES`, `DEFAULT_MAX_LOCAL_RAW_BODY_CHARS`, `MAX_LOCAL_RAW_BODY_CHARS`, `MAX_LOCAL_HOST_COMPONENTS`, plot and data-table limits, `isLocalEmail` |
| Component kernel | `KernelComponentSchema`, `NormalizedComponent`, `normalizeComponent`, `kernelStructure`, `kernelRules`, `kernelAttributeIssues`, `kernelNumericConstraints` and the related binding and value types |
| Schema, values and names | `SourceRange`, `LocalValue`, `LocalValueKind`, `LocalHostBindingSchema`, `LOCAL_KERNEL_DECLARATIONS`, `localize`, `defaultLocalize`, `isLocalColor`, `LOCAL_HTML_NAMES`, `localHtmlAlign` |

### Built-in presets

| Entry | Contents |
| --- | --- |
| `@rhemlet/engine/presets/default` | `defaultPreset`, id `rhemlet/default`, 49 components: `input`, `textarea`, `number`, `slider`, `range-slider`, `coordinate`, `toggle`, `checkbox`, `date`, `select`, `choices`, `radio-group`, `multi-select`, `option`, `counter`, `timer`, `checklist`, `progress`, `jump`, `anchor`, `text`, `section`, `quiz`, `panel`, `card`, `grid`, `gallery`, `gallery-item`, `tabs`, `tab`, `steps`, `step`, `accordion`, `disclosure`, `if`, `else`, `alert`, `badge`, `tooltip`, `validation`, `data-table`, `column`, `table`, `chart`, `plot`, `timeline`, `diagram`, `node`, `edge` |
| `@rhemlet/engine/presets/default/packs` | `controlsPack` (19), `layoutPack` (21), `dataPack` (4), `visualsPack` (5) |
| `@rhemlet/engine/presets/minimal` | `minimalPreset`, id `rhemlet/minimal`, 19 components: `input`, `textarea`, `number`, `slider`, `toggle`, `date`, `select`, `option`, `jump`, `anchor`, `text`, `section`, `panel`, `card`, `grid`, `if`, `else`, `alert`, `badge` |
| `@rhemlet/engine/presets/minimal/react` | `minimalReactPresetPackage`: React implementations for those 19 components |

Packs are ordinary presets. Select one or more packs for a packed React host. `visualsPack` declares a dependency on `dataPack`; pass both when using the visuals pack. `column` belongs to `dataPack` because it is a data-table child, so `layoutPack` and `dataPack` can be combined in packed and common React hosts. Hosts still reject duplicate entries with conflicting contracts or implementations.

### Optional plugin packages

Each `@rhemlet/engine/plugins/<name>` entry exports a React preset package as its default export.

| Entry | Preset id | Components | Declared base |
| --- | --- | --- | --- |
| `@rhemlet/engine/plugins/forms` | `rhemlet/forms` | `range-slider`, `checkbox`, `choices`, `radio-group`, `multi-select`, `counter`, `timer`, `checklist`, `progress`, `quiz` | requires `rhemlet/minimal` |
| `@rhemlet/engine/plugins/network` | `rhemlet/network` | `submit-button` | none; works with every base |
| `@rhemlet/engine/plugins/navigation` | `rhemlet/navigation` | `tabs`, `tab`, `steps`, `step`, `accordion`, `disclosure`, `tooltip`, `validation` | none declared |
| `@rhemlet/engine/plugins/data` | `rhemlet/data` | `data-table`, `column`, `table`, `timeline` | none declared |
| `@rhemlet/engine/plugins/chart` | `rhemlet/chart` | `chart`, `column` | none declared |
| `@rhemlet/engine/plugins/plot` | `rhemlet/plot` | `coordinate`, `plot` | none declared |
| `@rhemlet/engine/plugins/diagram` | `rhemlet/diagram` | `diagram`, `node`, `edge` | none declared |
| `@rhemlet/engine/plugins/gallery` | `rhemlet/gallery` | `gallery`, `gallery-item` | none declared |

Every component except `submit-button` already exists in `defaultPreset`. Installing a plugin on top of the default preset therefore fails registration with a duplicate-id error. Pair these plugins with `minimalPreset` or with packs that exclude the overlapping components. `plugins/forms` requires the minimal preset explicitly and reports a missing-dependency error without it.

This is the supported way to keep a small install: start from `minimalPreset`, add packs and plugins the document actually uses, and register the matching React packages.

## Authoring tools

### `@rhemlet/engine/authoring`

Import `importLocalDataset` from `@rhemlet/engine/authoring`. Call `importLocalDataset(bytes, { format: 'csv' })` or pass `format: 'json'` to generate editable `dataset` and `data-table` source. Input is a string or UTF-8 bytes. CSV uses a header row. JSON uses an array of objects with matching fields. Set `name`, `key` and ordered `types` to override defaults. The importer infers types and picks the first unique nonempty column, adding row IDs if needed. It trims cells and treats blank strings as missing. Multiline cells, nested objects and failed conversions throw errors.

DOM-free and React-free, so it runs in a Worker or a server process.

| Group | Exports |
| --- | --- |
| Source services | `analyzeLocalSource`, `completeLocalSource`, `renameLocalBinding`, `formatLocalSource`, `localSignatureAt`, `localQuickFixForDiagnostic`, `localDefinitionAt`, `localReferencesAt`, `localPrepareRenameAt`, `localDocumentSymbols` |
| Catalog | `createLocalComponentCatalog`, `createLocalComponentCatalogForOptions`, `filterLocalComponentCatalog`, `localComponentCatalogGroups`, `localComponentCatalogKey`, `localComponentHelp`, `localCatalogAncestors`, `createLocalAuthoringLookup` |
| Capabilities | `LOCAL_CAPABILITY_MANIFEST_FORMAT`, `createLocalCapabilityManifest` |
| Insertion | `insertLocalComponent`, `insertLocalComponentFromOptions`, `validateLocalComponentInsertTemplates` |
| Schema | `LOCAL_COMPONENTS`, `LOCAL_COMPONENT_NAMES`, `getLocalComponent`, `getPropDefault`, `localComponentNames`, `suggestComponent`, `suggestAttribute`, `closestName` and the schema types |
| Native catalog | `NATIVE_COMPONENTS`, `NATIVE_COMPONENTS_ZH`, `NATIVE_COMPONENT_GROUPS`, `EXTENDED_NATIVE_COMPONENTS`, `getNativeComponentCatalog`, `renderNativeSnippet` |
| Toolbar commands | `formatBold`, `formatItalic`, `formatStrike`, `formatInlineCode`, `formatHeading`, `formatBulletList`, `formatOrderedList`, `formatTaskList`, `formatQuote`, `indentSelection`, `outdentSelection`, `insertLink`, `insertImage`, `insertCodeBlock`, `insertTable`, `insertDivider`, `insertText`, `insertTemplate`, `readFormatState` |

Pass the same `LocalCompileOptions` used for rendering, so diagnostics, host components, limits and HTML mode stay consistent. Analysis ranges refer to the source version that produced them. A host that only needs read-only analysis can import `analyzeLocalSource` from `@rhemlet/engine/scan` and skip the catalog, templates and commands above.

`createLocalCapabilityManifest(options?)` returns a frozen, JSON-serializable `rhemlet-capabilities/v1` manifest describing the active versions, config keys and seal, themes, font aliases, syntax rules (including default macros, field scope and typed datasets), registered components and kernel declarations, built-in functions (with structured `parameters` and `returns`), host functions (preserving `version` and typed `dependencies`), diagnostic codes, and protocol-aware compiled examples. `options.preset` resolves the corresponding config when `compileOptions.config` is omitted and throws `TypeError` on conflicting configs or unregistered `options.theme` values. Options also include `locale` (`'en'` or `'zh'`) and `includeExamples` and `includeDiagnostics` flags.

Symbol navigation takes an `AuthorAnalysis` (and offsets in UTF-16 code units for that source) and returns plain ranges: `localDefinitionAt(analysis, offset)` returns the declaration of a binding with exactly one declaration or a macro's `nameRange`, returning `undefined` for multi-declaration bindings and host functions without source declarations; `localReferencesAt(analysis, offset, { includeDeclaration })` returns sorted, deduplicated binding or macro references (or function call sites, with `isDeclaration: false`) with `includeDeclaration` defaulting to `true`; `localPrepareRenameAt(analysis, offset)` returns `{ name, range }` only for uniquely declared bindings; `localDocumentSymbols(analysis, document?)` lists headings from `document.nodes` (skipping code, math, fallback, comment, raw-body and author script/style subtrees), macros, declared bindings and called host functions sorted by `range.start`. Types are `LocalSymbolKind` (`'binding' | 'macro' | 'function' | 'heading'`), `LocalSymbolLocation`, `LocalSymbolReference` and `LocalDocumentSymbol`. `AuthorAnalysis.macros` entries (`AuthorMacroDefinition`) now also carry optional `nameRange` and `uses` ranges for the macro name attribute and `<use macro="...">` references.

## Export and deployment

### `@rhemlet/engine/export`

| Export | Purpose |
| --- | --- |
| `createLocalExportPlan` | Preflight a target (`static`, `ssr`, `offline`) before any output exists: capabilities, resources, themes, bundle seal |
| `createLocalShareableHtml` | Produce single-file HTML with the host's prebuilt bundle |
| `defineLocalStandaloneBundle` | Bind an explicitly built script to the installed manifest set and seal it |
| `createLocalBundleManifest`, `createLocalRestorationRequirements`, `validateLocalRestorationRequirements`, `localThemeContractDigest`, `localExportContentDigest` | Bundle and restoration metadata |
| `resolveLocalComponentStateExport` | Validate a component-state sidecar against the document before embedding |
| `readLocalExportResources` | Validate and normalize host style resources |
| `escapeInlineScript` | Escape JavaScript source for an inline `<script>` element without changing string, template or regular expression values |
| `prepareLocalPrintHtml`, `waitForLocalPrintImages` | Prepare static HTML for printing |
| `validateLocalComponentContracts`, `validateLocalExtensionRequirements` | Contract checks shared with the CLI |

Content digests detect mismatches. They are not signatures.

### `@rhemlet/engine/export-assets`

`listExportAssets()`, `resolveExportAsset(id)`, `readExportAsset(id)` over a frozen manifest with protocol `rhemlet-export-assets/v1`.

| Id | Specifier |
| --- | --- |
| `base-css` | `@rhemlet/engine/styles.css` |
| `print-css` | `@rhemlet/engine/print.css` |
| `notices` | `@rhemlet/engine/notices` |
| `package-json` | `@rhemlet/engine/package.json` |
| `runtime` | `@rhemlet/engine/assets/standalone.js` |

Read assets through this entry. Tarball layout and file names change between releases; the ids and protocol do not.

### `@rhemlet/engine/build`

Node adapter that reads only modules the host names explicitly, so third-party code stays a host dependency. Because the host entry is also bundled for the browser, Node built-in imports are rejected with `local.build.host-browser`.

| Export | Purpose |
| --- | --- |
| `preflightLocalStandaloneBuild` | Validate the host entry, config key, React implementations, capabilities and resources without running Vite |
| `buildLocalStandaloneBundle` | Produce the IIFE script, seal, resources, assets, CSS and notices |
| `discoverLocalProjectExtensions`, `buildLocalProjectHost` | Discover `theme/` and `plugin/` entries and build Node, Webview (`__RHM_WEBVIEW_MODULES__`) and standalone host artifacts in a temporary cache; accepts optional `vite` and `resolveExternal` hooks |
| `readLocalBuildHost`, `createLocalStandaloneEntrySource`, `VIRTUAL_HOST_ENTRY`, `VIRTUAL_HOST_MODULE` | Host entry loading and the generated entry module |
| `collectLocalBuildResources`, `readLocalBuildBudgets`, `readLocalStyleResourceInputs`, `DEFAULT_LOCAL_BUILD_BUDGETS` | Resource collection and budgets |
| `collectLocalBuildNotices` | Notice aggregation |
| `resolveLocalVite`, `LocalViteApi` | Optional Vite peer resolution |
| `LocalBuildError`, `LOCAL_BUILD_PROTOCOL` | Diagnostics and `rhemlet-build/v1` |

`discoverLocalProjectExtensions(projectRoot, { themeDir?, pluginDir? })` resolves canonical project and `theme`/`plugin` directory paths (defaults `theme` and `plugin`) and returns a frozen `LocalProjectDiscovery` with discovered files, plugins, themes and assets. `buildLocalProjectHost(options)` builds a trusted project host outside the Vite dev-server lifecycle. Directory options take `projectRoot`, optional `themeDir`/`pluginDir`, `defaultPreset` (`true`, `false` or `'minimal'`), and `fonts`; manual options take `projectRoot` and `extensions` (mutually exclusive with `themeDir`, `pluginDir`, `defaultPreset` and `fonts`). Entry and directory paths must be relative paths inside `projectRoot`. Temporary Node ESM host files are written to a fresh `rmd-project-host-` directory under `cacheDir` or `os.tmpdir()` and deleted before returning; nothing is written into `projectRoot`. The result contains `mode` (`'directories'` or `'manual'`), `projectRoot`, the imported `host`, optional `discovery`, sorted `watchFiles`, and optional `webviewBundle` (IIFE global `RhemletProjectHost` reading externals from `globalThis.__RHM_WEBVIEW_MODULES__`), `standaloneBundle` and `standaloneDiagnostics` (which collects `local.extension.export-capability` failures instead of throwing). `@rhemlet/engine` and `react`/`react-dom` imports in the Node host are externalized and resolved through the project's `createRequire` and `@rhemlet/engine` package exports, with CJS-safe anchors when `import.meta.url` is not a `file:` URL. Pass `vite` (`LocalViteSource`) or `resolveExternal(specifier)` (mapping bare specifiers to file paths or `file:` URLs) to customize resolution.

### `@rhemlet/engine/vite` and `@rhemlet/engine/vite/client`

`rhemlet(options)` registers one Vite plugin.

| Option | Effect |
| --- | --- |
| none | Directory mode: discover `theme/*` and `plugin/*` under the Vite root |
| `themeDir`, `pluginDir` | Alternate discovery roots |
| `defaultPreset: false \| 'minimal'` | Start with no preset or the core set |
| `includeMinimal: true` | Also expose the `-minimal-host` and `-minimal-bundle` virtual modules |
| `extensions: './extensions.ts'` | Manual mode: one module exporting `host = createReactHost(...)` |

Directory and manual options are mutually exclusive. `loadLocalDirectoryHost` exposes the discovery result to hosts that want it outside the plugin lifecycle.

`@rhemlet/engine/vite/client` declares five virtual modules: `virtual:rhemlet/host`, `virtual:rhemlet/prepared-host`, `virtual:rhemlet/bundle`, `virtual:rhemlet-minimal-host` and `virtual:rhemlet-minimal-bundle`. The host module exports `host`, `config`, `reactConfig`, `resources`, `css`, `notices`, `discovery` and `extensions` (`discovery` and `extensions` are populated according to mode). The bundle module default-exports `LocalStandaloneBuild` or `{ error, diagnostics }`. The plugin also resolves its internal registration virtual modules and invalidates host, prepared-host and bundle modules on watched file changes.

`virtual:rhemlet/prepared-host` exports the same names as `virtual:rhemlet/host`. In non-minimal directory mode its `host` is built with `createPreparedWorkerHost` from `@rhemlet/engine/react/prepared`; in manual mode it re-exports `virtual:rhemlet/host`, and minimal directory mode uses `@rhemlet/engine/react/minimal`. SSR, export and offline standalone builds never select the prepared host. In non-minimal directory mode `virtual:rhemlet/host` imports `createReactHost` from `@rhemlet/engine/react/worker-render` so ordinary page hosts avoid the source compiler. The exception is an existing `resolve.alias` entry with exact string `find: '@rhemlet/engine/react'` (or a RegExp matching `@rhemlet/engine/react` but not `@rhemlet/engine/react/worker-render`) that is not overridden by a separate alias for `@rhemlet/engine/react/worker-render`: that configuration keeps importing from `@rhemlet/engine/react` so project-local React facade source aliases stay on one SDK. Package-wide aliases and ordinary installs without that facade alias use `@rhemlet/engine/react/worker-render`.

### `@rhemlet/engine/pdf`

**Preview.** `renderLocalPdf(html, options)` returns PDF bytes. `checkLocalPdfSupport(options)` checks Playwright and Chromium availability without throwing. Both accept an optional `playwright` driver or async loader (`LocalPlaywrightSource`) and fall back to `playwright-core` when `playwright` is absent. Options cover paper format, orientation, margins, background printing, `executablePath` and a strict mode. The CLI loads this entry on demand, so Playwright and Chromium are only required for PDF output. [PDF export](../integration/pdf-export-en.md) documents the CLI flags, the Node API and the current preview scope.

## Browser runtime

### `@rhemlet/engine/standalone`

| Export | Purpose |
| --- | --- |
| `mount`, `mountAll`, `isRhemletMounted`, `RHEMLET_MOUNTED_ATTRIBUTE` | Programmatic mounting and mount detection |
| `parseMountPayload` | Validate an `application/rhemlet+json` payload |
| `RhemletMountError` | Typed mount failure |
| `RHEMLET_DIAGNOSTICS_EVENT`, `RHEMLET_STATE_CHANGE_EVENT` | Event names emitted by the element and auto-mounts |

This entry performs no automatic mount and registers no implicit components. A host that builds its own page uses it.

Interactive HTML accepts a `macroState` sidecar. Render the initial markup with the same public and private values used in the payload. The standalone runtime restores those values before its first render. Read a fresh sidecar with `handle.getMacroState()`. Ordinary SSR and static HTML use author defaults for private macro values.

### `@rhemlet/engine/standalone/host`

The same mounting functions bound to a fixed React configuration from the host bundle. No compiler surface and no auto-mount.

### Prebuilt runtime: `@rhemlet/engine/assets/standalone.js`

An IIFE that exposes the global `Rhemlet` and mounts `application/rhemlet+json` payloads once on load. It also registers the `<rhemlet-doc>` custom element.

| Interface | Members |
| --- | --- |
| Global | `Rhemlet.mount(element, options)`, `Rhemlet.mountAll(root)`, `Rhemlet.isRhemletMounted()` |
| Handle | `getState()`, `unmount()` |
| Element attributes | `src`, `source`, `locale`, `color-scheme`, `theme` |
| Element properties | `source`, `state`, `documentId`, `randomSeed`, `componentState`, `urlPolicy`, `imageResolver`, `themes` |
| Element events | `rhemlet-diagnostics`, `rhemlet-state-change` |

`src` fetches with cancellation; an explicit `source` avoids network access. Disconnecting the element aborts fetches, removes subscriptions and the React root, and disposes the runtime. The element uses Light DOM. `<script type="text/@rhemlet/engine">` text is not interpreted.

## Runtime services

### `@rhemlet/engine/runtime`

| Group | Exports |
| --- | --- |
| Identity | `componentStateKey`, `localSourceDigest`, `normalizeDocumentId`, `normalizeStateKey`, `resolveDocumentId`, `resolveComponentSeed`, `deriveSeed`, `fnv1a32`, `toUint32` |
| Randomness | `createRandom`, `deriveRandom`, `nextRandom`, `normalizeRandomState`, `randomBool`, `randomInt`, `shuffleRandom`, `LOCAL_RANDOM_ALGORITHM`, `LOCAL_RANDOM_VERSION` |
| Scheduling | `createLocalScheduler` with `LocalClock`, `LocalSchedulerPorts`, `LocalTickerOptions` |
| Component state | `createLocalComponentStateRegistry`, `parseLocalComponentStateDocument`, `LOCAL_COMPONENT_STATE_FORMAT`, `LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT` and the budget constants |
| Runtime services | `createLocalRuntimeServices`, `createDetachedRuntimeServices` |
| Network contract | `ComponentNetwork`, `NetworkChannel`, `SubmitAdapter`, `SubscribeAdapter`, `ChannelValidator`, `ChannelError`, `StreamEvent`, `DEFAULT_NETWORK_MAX_BYTES` |

### `@rhemlet/engine/runtime/browser`

| Group | Exports |
| --- | --- |
| Storage | `createLocalBrowserStateStorage`, `LOCAL_COMPONENT_STATE_STORAGE_PREFIX`, `LocalWebStorageLike` |
| Lifecycle | `flushComponentStateOnPageHide` |
| HTTP and SSE | `httpSubmit`, `sseStream` |
| Duplex | `webSocketChannel`, `webRtcChannel`, `jsonDuplexCodec`, `DEFAULT_DUPLEX_ACK_TIMEOUT_MS`, `DEFAULT_DUPLEX_MESSAGE_BYTES` |

Storage and transport objects are resolved lazily, so importing this entry in a server build touches no `window`, `localStorage`, `fetch` or `EventSource`.

## Testing tools

| Entry | Exports | Dependency |
| --- | --- | --- |
| `@rhemlet/engine/testing` | `runLocalManifestCompliance`, `runLocalBehaviorCompliance`, `readLocalBehaviorSpec`, `createLocalComplianceReport`, `compareLocalComplianceParity`, `describeLocalComplianceCase`, protocol constants | none |
| `@rhemlet/engine/testing/react` | `readLocalReactSpec`, `runLocalReactCompliance`, `checkLocalComplianceMarkup`, `REACT_COMPLIANCE_CAPABILITIES` | React 19 + react-dom 19 |
| `@rhemlet/engine/testing/browser` | `readLocalBrowserSpec`, `runLocalBrowserCompliance`, `createPlaywrightBrowserDriver`, driver and phase types | a browser context |

The three suites produce the same `LocalComplianceReport` shape. A declared capability counts as satisfied only when a case tagged with that capability passed. `compareLocalComplianceParity` compares two suite results by case id, status and observed values, which is how an external alias of a default contract is checked against the built-in implementation.

## Stylesheets

| Entry | Purpose |
| --- | --- |
| `@rhemlet/engine/styles.css` | Component, theme and document layers in the published cascade order |
| `@rhemlet/engine/styles/minimal.css` | The subset for the minimal preset |
| `@rhemlet/engine/styles/core.css` | Core document, control and theme styles without KaTeX, Mafs or visual packs |
| `@rhemlet/engine/styles/math.css` | KaTeX math styles with external woff2 fonts; load alongside `core.css` |
| `@rhemlet/engine/styles/visuals.css` | Chart, plot, diagram and gallery styles; load alongside `core.css` |
| `@rhemlet/engine/screen.css` | Alias of `styles.css` |
| `@rhemlet/engine/print.css` | Print rules; load after `styles.css` |
| `@rhemlet/engine/notices` | Generated `THIRD_PARTY_NOTICES.md` |

Component styles are emitted as CSS files, never injected by the JavaScript entries. Import the stylesheet once where the document renders.

## Command line

`@rhemlet/engine` is the package binary.

| Command | Purpose | Exit codes |
| --- | --- | --- |
| `build <doc> -o <out>` | Compile one document into self-contained HTML or PDF, with state files, inlined images and optional project discovery | 0, 3, 4, 5 |
| `capabilities [options]` | Emit a JSON capability manifest (`rhemlet-capabilities/v1`) for a preset or project | 0, 2, 3, 4 |
| `mcp [options]` | Start the MCP JSON-RPC 2.0 stdio server exposing Rhemlet agent tools | 0, 2, 3 |
| `lint [--json] [--warnings-as-errors] [--locale] [options] <file... \| ->` | Compile and report diagnostics without changing files; supports `--preset`, `--project-root`, `--theme-dir`, `--plugin-dir`, `--extensions` and `--document-expressions` | 0 clean, 1 diagnostics, 2 usage or read error |
| `migrate <file \| ->` | Rewrite syntax revision metadata, with `--check`, `--json`, `--accept-semantic-changes` | 0, 1, 2 |
| `check <package>` | Validate an installed preset or component package without a browser run | 0, 2, 3, 4 |
| `init component \| preset <dir>` | Generate a runnable package scaffold | 0, 2, 4 |

Documented exit codes: 0 success, 2 usage, 3 compile/render/build failure, 4 I/O, 5 asset or security policy.

`build` accepts `--format html|pdf`, `--mode interactive|static`, `--document-expressions`, `--state-file`, `--component-state-file`, `--document-id`, `--random-seed`, `--assets inline|omit`, `--asset-root`, `--locale`, `--color-scheme`, `--title`, `--strict` and the `--pdf-*` family.

## Editor package

### `@rhemlet/editor`

| Export | Purpose |
| --- | --- |
| `ReactiveMarkdownEditor` (alias `ReactiveMarkdownCodeEditor`) | Controlled CodeMirror 6 source editor |
| `ReactiveMarkdownEditorHandle` | `focus`, `selectRange`, `getSelection`, `getSource`, `getEditorElement`, `getVisibleRanges`, `insertText`, `undo`, `redo` |
| `MobileDocBar` | Narrow-screen document bar |
| Types | `EditorAuthorAnalysis`, `EditorTransaction`, `SourceChange`, `EditorEdit`, `EditorSelection`, `EditorImageInsertRequest`, `EditorViewMode`, `EditorComponentMode`, `EditorTheme`, `EditorLocale`, `EditorSurface` |

The component is controlled: `value` and `onChange` are required. It renders source only and does not compile a preview. Props include `locale`, `theme`, `preview`, `viewMode`, `height`, `readOnly`, `disabled`, `documentKey`, `diagnostics`, `document`, `toolbar`, `authoring`, `onExport`, `analysis`, `onTransaction`, `onInsertImage`, `onSelectionChange`, `createCompletionWorker` and `createAnalysisWorker`.

### `@rhemlet/editor/codemirror`

The same component under the migration specifier, for hosts moving from `@rhemlet/engine/editor/codemirror`.

### `@rhemlet/editor/commands`

The DOM-free toolbar commands, re-exported from `@rhemlet/engine/authoring`, with the editor's edit and selection types. Use it when a host wants text transformations without the component tree.

### Editor stylesheets

`@rhemlet/editor/styles.css` and its alias `@rhemlet/editor/codemirror/styles.css` carry the component, CodeMirror and mobile styles, scoped to the editor root.

## Protocol and version constants

| Constant | Value | Scope |
| --- | --- | --- |
| Package version | `0.12.2` | Engine releases |
| SDK contract | `0.7.0` (`LOCAL_SDK_VERSION`) | Component, preset and configuration manifests |
| Capability manifest | `rhemlet-capabilities/v1` (`LOCAL_CAPABILITY_MANIFEST_FORMAT`) | Capability manifest JSON |
| Syntax revision | `local-draft-4` (`LOCAL_SYNTAX_VERSION`) | Document source |
| State file | `rhemlet-state/v1` (`LOCAL_STATE_FORMAT`) | Exported parameters |
| Macro state | `rhemlet-macro-state/v1` (`LOCAL_MACRO_STATE_FORMAT`) | Private controls for the exact source and compilation configuration |
| Component state | `rhemlet-component-state/v1` | Component-state sidecar |
| HTML envelope | `rhemlet-html/v1`, `rhemlet-html/v2` | Single-file export |
| Bundle manifest | `rhemlet-bundle/v1` | Sealed standalone bundle |
| Restoration | `rhemlet-restore/v1` | Export-side contract requirements |
| Export assets | `rhemlet-export-assets/v1` | Asset manifest |
| Build manifest | `rhemlet-build/v1` | Standalone build output |
| Diagnostic report | `rhemlet-diagnostic/v1` | Diagnostic report format version |
| Component protocol | `rhemlet-component/v1`, `component-protocol-3` | Component contribution |
| Theme protocol | `rhemlet-theme-1` | Document themes |
| Editor package | `0.5.2` | Editor releases, peer `@rhemlet/engine: ^0.12.2` |

Each constant is versioned independently: a package release can ship a new HTML envelope without moving the syntax revision, and a new theme protocol does not change the SDK contract.

## Observability

Import `LocalObserver`, `LocalTraceEvent`, `createDiagnosticReport`, `createLocalPerformanceReport` and `formatLocalDiagnostic` from `@rhemlet/engine/observability`. Supply an observer through `compileLocal(source, { observer })` or `new LocalCompileScheduler({ observer, createWorker, onResult })`. Observer callbacks receive independent copies, and callback exceptions are isolated from compilation.

`createLocalPerformanceReport(events)` summarizes up to the last 512 events by trace, document revision, Worker pool and slot, and component name. It separates successful durations from failure, cancellation and budget rejection counts. Each `requestId` contributes one terminal outcome, so a timeout followed by a successful fallback counts once as a success. `pools` shows readiness, and `workers` shows spawn, warmup, queue, busy and completed idle intervals. Phase timings are present when the compiler or Worker measured them.

`component-load-start` and `component-load-end` measure actual async resolver calls. `component-load-wait-end` records how each subscribed revision finished waiting for the same `loadId`, including when one revision leaves while other subscribers remain. Pass the compile trace ID, document ID and revision in the view's `trace` prop to join these events with rendering. `documentRender` and `componentRender` separate mount latency, mounted lifetime, and the interval from React's layout cleanup to passive cleanup (`unmountMs`). `render-unmount.durationMs` remains an alias for mounted lifetime. Retained components emit `render-retained` on a streaming-to-final update, and development effect replays have their own counters.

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
const source = '# Example';
const result = compileLocal(source, { observer });
const report = createDiagnosticReport(source, { diagnostics: result.diagnostics, events });
```

Diagnostics expose optional `phase`, `messageKey`, `recoverable` and scalar `details`. Existing codes retain their meanings. English and Chinese templates for Worker, export and resource diagnostics are exported as `LOCAL_OBSERVABILITY_MESSAGES`. `LocalTraceEvent` covers compile, Worker and export stages; the `export-cancel` type records an export that stops, and diagnostic reports accept its `cancelled` and `printed` statuses. Worker requests carry `traceId`, `sourceRevision`, and `requestId`, which equals the transport `id`. Recovery requests preserve the source revision and trace. The scheduler defaults to a 30,000 ms timeout, configurable through `timeoutMs`, and falls back to main-thread compilation on transport failure.

A `createWorker` factory that throws is reported once, on the first task that runs on the fallback thread, as a `worker-error` trace with code `local.worker.startup` and status `failed`. The event reuses that task's `traceId` and `sourceRevision` and carries the bounded reason in the optional `detail` field. Later tasks do not repeat it. `detail` is observer-only free text.

Reports use schema `rhemlet-diagnostic/v1` and include package/protocol versions, runtime environment, source byte count and digest, registered diagnostic codes, ranges, selected budget details and the latest 50 events. Browser reports include user agent and platform. Node reports include Node version and platform. Hosts may supply editor, React and Vite versions through `options.package`. Report serialization is bounded to 64 KiB by removing oldest events and then trailing diagnostics. Free-text messages, source, diagnostic parameters, resource owner paths and the trace `detail` field are omitted. The host controls copying, storage and transmission.

## Where to read next

| Task | Document |
| --- | --- |
| Embed a document in an app | [Local mode integration](../integration/local-integration-en.md) |
| Write a component package | [Extension SDK](../integration/extension-sdk-en.md) and the [component protocol](../reference/component-protocol-en.md) |
| Add a theme | [Theme protocol](theme-protocol-en.md) |
| Export or host standalone HTML | [Shareable documents and static export](../integration/shareable-export-en.md) |
| Wire a Vite project | [Directory discovery](../integration/directory-discovery-en.md) |
| Drive an editor | [React source editor](../integration/editor-en.md) and [author tools](../integration/author-tools-en.md) |
| Compile once without a runtime | [One-shot compilation](../integration/compiler-en.md) |
| Check compatibility before upgrading | [Versions and compatibility](../compatibility/compatibility-en.md) |
