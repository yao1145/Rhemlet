# Rhemlet engine architecture map

**English** · [中文](architecture-map-ch.md)

Follow a document from the default `@rhemlet/engine` entry to a slider update. Paths start at the engine repository root. See the [public API](../reference/public-api-en.md) for signatures and [Compiler V3](compiler-v3-en.md) for frontend selection and projection.

## System overview

```mermaid
flowchart TD
  Host["App / Editor / Demo"] --> S["Standard default entries"]
  Host --> L["Lite instance"]
  S --> A["Built-in components and services"]
  L --> B["Host plugins and themes"]
  A --> C["Compiler config and session"]
  B --> C
  A --> V["React implementations, views and styles"]
  B --> V
  Source["Rhemlet source"] --> C
  C --> F["JS or Rust/Wasm frontend"]
  F --> K["Shared grammar, semantics and publication"]
  K --> D["LocalDocument and diagnostics"]
  D --> R["Runtime and state snapshots"]
  D --> View["React document view"]
  R --> View
  V --> View
  View --> UI["Browser / SSR"]
  UI --> X["Static HTML / offline bundle / print"]
  D --> X
```

The engine owns the language, compiler, runtime, SDK, React views and export. Editor owns CodeMirror, editor UI and its Worker. Demo owns examples, the site and deployment. Both hosts use public package entries. The compilation section covers failure paths.

| Entry | Default assembly | Use |
| --- | --- | --- |
| `@rhemlet/engine` and `@rhemlet/engine/react` | Standard, 49 official components, full language and view services, automatic backend selection | Default compiler APIs and React documents |
| `@rhemlet/engine/lite` | Empty registry, CommonMark, core Rhemlet syntax, macros, expressions, JS sessions, runtime and React | Customize compilation and views with `createRhemlet` |
| `@rhemlet/engine/lite/compiler` | Empty registry or supplied `config`, compiler plugins | Compile and edit without React using `createRhemletCompiler` |
| `@rhemlet/engine/compiler`, `compiler/standard` and `compiler/session` | Minimal one-shot compiler, standard one-shot compiler and retained sessions respectively | Existing compiler-only consumers |
| `@rhemlet/engine/react/minimal` and `@rhemlet/engine/react/packed` | Streamlined 19-component preset with GFM, KaTeX math, synchronous code highlighting and JS sessions; and a React host assembled from packs | Use a streamlined interactive-document entry or select components through packs |

`plugins/standard` registers the official component set. For full language and rendering support in Lite, also select the six services below. The default entries assemble the implementations directly through `standardAssembly`, `standardViews` and the default preset.

## Instances and engine plugins

`createSessionAssembly` maps `EngineServices` to parser and semantic services. Lite starts with empty services and presets. Standard uses `standardServices` with the default preset. Minimal uses `minimalServices` (`gfm`, `math`), `minimalViews` (`math`, `highlight`), `minimalAssembly`, and `JavaScriptSession` with the 19-component minimal preset. The legacy single-pass factories use this same pipeline. `compileLocal` retains the synchronous V3 one-shot projection path.

**Entry migration** — `@rhemlet/engine/compiler` and `@rhemlet/engine/compiler/standard` are deprecated. For new code use `createRhemletCompiler` from `@rhemlet/engine/lite/compiler` or `compileLocal` from the root for Standard. The legacy factories retain frozen `CompileResult` values. Read `result.ok`, `result.document` and `result.diagnostics` on the new `LocalCompileResult`. Replace `@rhemlet/engine/react/packed` with `@rhemlet/engine/lite` and `presets/default/packs/react/*` with `plugins/standard/*`.

```mermaid
flowchart TD
  P["createRhemlet input"] --> E["Plugins with engine"]
  P --> M["Presets, component packages, individual components"]
  P --> T["themes / fonts / resources"]
  E --> I["installEnginePlugins"]
  I --> A["createLiteEngine"]
  I --> V["Math, code and HTML view services"]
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

`src/lite.tsx` sorts inputs by `engine`, `preset`, `components` and individual implementation. `src/engine-plugins.ts` checks service methods, rejects duplicate capabilities and freezes an instance snapshot. `src/lite-engine.ts` binds the registry and services to every compile. Passing `config` or `hostComponents` again in instance compile options throws. Create a new instance to switch plugin sets.

| Module under `@rhemlet/engine/plugins/` | Stage | Installed | Omitted |
| --- | --- | --- | --- |
| `gfm` | Markdown grammar | Tables, tasks, strikethrough, footnotes and autolinks | CommonMark and Rhemlet grammar |
| `planner` | Block planning | Lezer suggests boundaries for the parser to check | Shared parser selects boundaries |
| `html` | Parsing, semantics, view | Native tags, entities, repair, sanitization, extended fragments and isolated pages | Text fallback or capability diagnostics |
| `math` | Semantics, view | KaTeX preflight, typesetting and chemistry | Literal formulas, expression evaluation remains available |
| `highlight` | React code blocks | Language-specific highlighting | Escaped code with copy support |
| `compiler-v3` or `compiler-v3-external` | Session backend | Embedded Wasm or a preloaded module | JS session |

`createRhemletCompiler({ config: rhemlet.config, plugins: [gfm] })` reproduces the compiler setup in the example below. The configuration carries component definitions and theme data. The caller supplies engine plugins separately. Highlighting runs only in views. The HTML plugin provides processing services. Compile options bound CSS, JavaScript and extended HTML permissions, and `capabilityGrants` can narrow them further.

## Source to compile result

```mermaid
flowchart TD
  S["Source, options, phase"] --> A["Validate config, limits and permissions"]
  A --> B{"Session backend"}
  B --> J["JavaScript frontend"]
  B --> W["Rust/Wasm scan and projection"]
  W -->|Projection accepted| P["Block or region results"]
  W -->|Shared grammar needed| G["Shared document grammar"]
  W -->|Module or session failure| J
  J --> G
  G --> P
  P --> M["Attributes, scope, macros, declarations and bindings"]
  M --> E["Expressions, dependencies, constraints and contracts"]
  E --> Q{"Publishable"}
  Q -->|Yes| D["LocalDocument and diagnostics"]
  Q -->|No| X["Failure and diagnostics"]
  A -->|Invalid options| X
```

1. `src/assemblies/create-session-assembly.ts` binds the `SessionAssembly` contract to configuration readers, option checks, component lookup, semantic services and cache keys. `src/compiler/core/session/` coordinates revisions. `rhm.compile` uses one session and releases it in `finally`. `rhemlet.createSession` retains work across edits to a single document.
2. Lite starts in JS. Standard selects the backend automatically. With V3 installed, `backend: 'v2'` explicitly selects JS. For external Wasm, `loadCompilerV3Module(url, signal)` verifies and compiles a host-served copy of `@rhemlet/engine/compiler/v3.wasm`. Pass the result to `compilerV3WithModule`. Loading failures return `null`. On backend failure, the dispatcher replays the current full source in JS with the same assembly. Rejecting a projection changes only the parsing route for that revision.
3. `core/syntax/` and `core/incremental/` manage source, checkpoints, table rows and local edits. `core/semantics/` lowers syntax to bindings, computations and dependencies, then reuses semantic results according to dependency changes. A declaration edit elsewhere can require new expression checks in a reused block.
4. `core/publication/` manages snapshot ownership. Public `LocalCompileResult` values distinguish success and failure with `ok`. On success, `document` carries portable source, nodes, bindings and extension requirements. Source offsets use UTF-16 units. React can use the internal read-only `compileShared` path to preserve unchanged node identity.

## Rendering, edits and interaction

```mermaid
sequenceDiagram
  participant H as Host
  participant D as Document
  participant C as Compiler session
  participant R as Runtime
  participant V as Node views
  H->>D: Source and options
  D->>C: compileShared or compile
  C-->>D: Document and diagnostics
  D->>R: Create runtime
  D->>V: Document, runtime and view config
  V->>R: Subscribe to parameters and expressions
  V->>R: Slider writes n = 7
  R-->>V: New snapshot, interpolation becomes 21
  H->>D: Edit prose
  D->>C: Compile next revision
  C-->>D: New document
  D->>R: Try to retain compatible bindings
  D->>V: Commit new views
  R-->>V: Notify affected subscribers
```

`src/react/rendering/document/LocalReactiveDocumentCore.tsx` owns the session and runtime. `LocalDocumentViewCore.tsx` checks document and implementation contracts and prepares locale, fonts, anchors, footnotes, network and render context. `render-nodes.tsx` dispatches Markdown, expressions and components by node type and reads snapshots through `useSyncExternalStore`.

| Event | Compiler session | Runtime and views |
| --- | --- | --- |
| Source edit | Retain session and submit a revision | `updateLocalRuntime` attempts state retention and notifies after React commits. Failed migration creates a fresh runtime |
| Control change | Go directly to runtime | Check parameter values, update computations and snapshots, refresh affected nodes |
| Compile key or backend changes | Create a session | Independently check runtime identity and document compatibility |
| Runtime key, `documentId` or `randomSeed` changes | Reuse according to compile key | Flush persisted state and recreate the runtime |
| `sourcePhase="streaming"` | Use provisional snapshots and report transient diagnostics separately | Read-only static preview with interaction, network and component effects paused |
| `sourcePhase="final"` | Confirm final semantics | Restore host mode and show diagnostics or tolerant text fallback on failure |
| Unmount | Release internal session | Clean up subscriptions, state and runtime. Call `dispose()` on caller-owned sessions |

`src/local/runtime/runtime-core.ts` handles parameters, external values, computations and notifications. `src/local/runtime/retention-core.ts` determines which values survive migration. `src/runtime-services/` supplies component state, identity and networking. External input, control interaction and source edits follow separate update paths.

## Component mounting

```mermaid
flowchart TD
  P["Preset / package / component"] --> M["Component manifest"]
  P --> F["render / renderStatic"]
  P --> CSS["Style resources"]
  M --> C["createAssemblyConfig"]
  C --> L["LocalConfig registry and key"]
  L --> K["Compile tags, attributes, bindings and children"]
  L --> R["createReactConfigWithDefaults"]
  F --> R
  K --> D["Nodes and extension requirements"]
  D --> V["Check manifests and implementation digests"]
  R --> V
  V --> X["Render context and implementation"]
  L --> S["selectLocalResources"]
  CSS --> S
  S --> Y["rhemlet.resources and rhemlet.css"]
```

- **Declare**. `defineLocalComponent` describes identity, version, tag, properties, structure and capabilities. `defineReactComponent` attaches render functions. `defineReactComponentPackage` accepts a manifest, implementation and CSS together. `defineReactPreset` groups implementations and `deriveLocalReactPreset` selects a subset.
- **Register**. `src/react/packed-host.ts` starts with an empty preset and deduplicates implementations across presets when IDs, digests and render functions match. `src/react/package-core.ts` collects packages and individual components, resolves dependencies and applies conflict and replacement rules. `src/react/sdk-core.tsx` aligns implementations with manifests.
- **Render**. The compiler produces nodes according to registered tag rules. The view checks document requirements against installed definitions and selects implementations for the render mode. Configuration data can travel to a Worker. Functions stay in the environment that executes them.
- **Select**. `plugins/standard` provides all 49 components. The groups are `controls`, `layout`, `data` and `visuals`. The last requires `data`. Import one tag from `plugins/standard/component/<name>` and include required children such as `option` for `select`. Install `plugins/network` separately for network submission.

## Themes, fonts and styles

```mermaid
flowchart TD
  T["defineLocalTheme / composeLocalTheme"] --> H["Package or host themes"]
  H --> R["resolveLocalTheme"]
  M["Leading theme declaration"] --> N["document.theme and themeRange"]
  N --> R
  R --> A["Article data-rhm-theme"]
  F["Host and theme font aliases"] --> B["LocalFontAliasesContext"]
  N --> B
  Mode["colorScheme / host / system"] --> D["data-color-scheme"]
  H --> C["Select and deduplicate resources"]
  S["Component styles and explicit resources"] --> C
  C --> Y["Host loads base CSS and rhemlet.css"]
  A --> O["Document styles"]
  B --> O
  D --> O
  Y --> O
```

1. `src/sdk/theme.ts` validates and freezes themes. Composition retargets base selectors to the new theme name and appends overrides in order. The SDK rewrites `@font-face` declarations and family references with theme-specific names.
2. Register a theme with `createRhemlet({ themes: [paper] })`. A leading `<theme name="paper">` selects it for the document. Omission selects `default`. If a name is missing or ambiguous, or the protocol or color modes are incompatible, `src/themes/document-theme.ts` emits a warning and selects the default theme.
3. `colorScheme` accepts explicit `light` or `dark`. In `auto` mode, SSR and initial hydration use light. After mounting, the view checks the document root’s `data-theme`, the nearest ancestor preference and then the OS. Theme and color scheme use separate root attributes.
4. Resources follow registry references, explicit resources and theme CSS, deduplicated by ID. Missing required styles or conflicting content for one ID fail assembly. The host loads base styles and injects `rhemlet.css`. `src/themes/contract.ts` orders normal declarations as `rhm.reset → rhm.defaults → rhm.components → rhm.themes → rhm.overrides`. Formula display also needs KaTeX styles and fonts. See the [theme protocol](../reference/theme-protocol-en.md).

## Working example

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

This example mounts `Report` once. For multiple documents using the same instance, move the style element to their common parent. On first compile, `gfm` recognizes strikethrough, `slider` registers `n`, the theme selector matches the heading and the interpolation displays 6. Moving the slider to 7 updates the result to 21. Editing the heading retains 7 while the binding stays compatible.

## Workers, incremental transport and editors

Install compiler plugins inside the Worker with `startRhemletWorker` from `@rhemlet/engine/lite/worker`. Send `rhemlet.compileOptions` on full requests. Create a runtime with `rhemlet.createRuntime(document)`, pass both to `rhemlet.DocumentView`, and call `runtime.dispose()` on close. Pass the same `reactConfig`, `views` and `resources` to `await renderLocalStaticDocument(...)` from `@rhemlet/engine/lite/server`. For offline pages, `mountAll(root, rhemlet)` from `@rhemlet/engine/lite/standalone` recompiles the source with the installed plugins. The `math` plugin supplies plot formula validation.

```mermaid
sequenceDiagram
  participant H as Editor or host
  participant P as Scheduler or pool
  participant W as Compiler Worker
  participant S as Document session
  H->>P: documentId, revision, source, phase
  P->>W: Full source or edit against confirmed base
  alt Compatible base missing
    W-->>P: Request full source
    P->>W: Full source
  end
  W->>S: Compile current full text
  S-->>W: Result and statistics
  W-->>P: Full result or result patch
  P-->>H: Result tagged with revision
  H->>P: Close document and release base
```

`rhemlet.Document` owns a local session. The host opts into background compilation through `LocalCompileScheduler` for one document or `createLocalCompilePool` from `@rhemlet/engine/worker-pool` for many documents. `src/compiler/transport/` handles the protocol, scheduling, codecs and patches. `src/local/transport/worker-pool.ts` schedules work across the pool.

- The pool tracks increasing revision numbers per document. The default `latest` policy supersedes stale work. The `all` policy processes each revision and can report backpressure. Workers negotiating `patch-v1` can reuse a compatible final snapshot. Streaming snapshots serve temporary previews only. Call `release(documentId)` on close.
- For a custom Lite Worker, import the same compiler plugins inside the Worker and create the compiler with the supplied configuration. Keep React implementations on the main thread. Editors can also use `@rhemlet/engine/authoring` for source analysis. Author scripts use a separate `src/local/runtime/author-script.worker.ts`.
- To investigate editing latency, check `session.stats.backend` and `route`, followed by `reusedBlocks`, `semanticTasks` and `sessionReason`. These describe backend and revision route, syntax reuse, semantic work and session creation. Use observer events for transfer and React presentation timing.

## SSR, static and offline delivery

```mermaid
flowchart TD
  D["Document, config, extension requirements"] --> P["createLocalExportPlan"]
  R["Styles and resources"] --> P
  B["Prebuilt offline implementation bundle"] --> P
  P -->|ssr| S["Server rendering"]
  P -->|static| T["Static markup and state"]
  P -->|offline| O["Static markup, state and script"]
  T --> H["createLocalShareableHtml"]
  O --> H
  H --> F["Static HTML / print"]
  H --> I["Offline HTML"]
  I --> V["Check restoration requirements and implementations"]
  V --> M["Restore runtime and hydrate or mount"]
```

This diagram covers export with extensions. Ordinary React SSR can render `rhemlet.Document` directly. Use `mode="static"` to present read-only content with current runtime values. The standalone `@rhemlet/engine/react/static` entry also checks `requiresRuntime === false` and actual runtime requirements.

`src/export/plan.ts` checks component capabilities, config keys, extension digests and resources for each target. Offline delivery requires static, interactive and offline support plus a matching implementation bundle. `createLocalShareableHtml` validates source and state, then writes markup, styles and restoration data to HTML. `src/standalone/session-core.tsx` validates and restores the document on reopening. `@rhemlet/engine/export-assets` provides access to build outputs including styles, print resources and standalone scripts.

## Size boundaries and maintenance

```mermaid
flowchart LR
  E["Public ESM entry"] --> G["Traverse static imports"]
  E --> B["Vite production build"]
  G --> A["Check plugin dependencies"]
  G --> Z["Sum gzip per file"]
  B --> C["Entry and static JS chunks"]
  C --> Q["Sum gzip per chunk ≤ 280 KiB"]
```

Run `npm run build:lib` followed by `npm run test:lite-size`. `scripts/verify-lite.mjs` retains the complete empty instance and checks initial production JS for Lite and the compiler-only entry. The host supplies React and React DOM. Account for CSS, fonts, dynamic Workers and selected plugins separately. The published ESM graph retains library chunk boundaries to expose dependency leaks. Both measurements use 1024 bytes per KiB.

| Area | Start here | Verification |
| --- | --- | --- |
| Services and entries | `src/plugins/`, `src/engine-plugins.ts`, `src/assemblies/` | `tests/lite.test.tsx`, `npm run check:boundaries` |
| Grammar, semantics and reuse | `src/compiler/core/`, `src/compiler/frontends/`, `src/compiler/dispatch/` | `npm run test:compiler-entry`, differential and session tests |
| Components, themes and views | `src/sdk/`, `src/components/`, `src/themes/`, `src/react/rendering/` | `npm run test:theme:browser`, `npm run test:streaming:browser` |
| Package entries and chunks | `package.json`, `vite.lib.config.ts`, `scripts/sdk-chunks.ts` | `npm run test:lite-size`, `npm run test:boundary` |
| Public contracts and cross-stage behavior | `src/contracts/`, `src/local/types.ts`, `src/export/` | `npm run check` |

Continue with the [local module layout](local-module-layout-en.md), [component development reference](../integration/component-development-reference-en.md) and [integration guide](../integration/local-integration-en.md).
