# ReactiveMD 0.12.0

**English** · [中文](release-0.12.0-ch.md)

> Archived release notes retain the package names and commands of that release. For current Rhemlet installation instructions, see the [README](../../README.md).

This minor release pluginizes the engine into three assemblies, adds structured data and interaction-macro support, and reduces startup and bundle size across assemblies.

## Pluginized engine and three assemblies

- `reactive-md/lite` starts from an empty component registry with `createRMD()`. CommonMark, RMD declarations, expressions, macros, incremental JS compilation, the runtime and React are included; engine capabilities and components are opt-in. Capability plugins live under `reactive-md/plugins/` (`math`, `highlight`, `html`, `gfm`, `planner`, `compiler-v3`, `compiler-v3-external`), and component plugins under `reactive-md/plugins/standard` and the official component packages. Lite also provides `reactive-md/lite/compiler`, `reactive-md/lite/worker`, `reactive-md/lite/server` and `reactive-md/lite/standalone`.
- `Standard (minimal)` (`reactive-md/react/minimal`) is a streamlined 19-component assembly with GFM, KaTeX math, synchronous code highlighting and JS sessions, decoupled from the full default components and services.
- `Standard (default)` (`reactive-md/react` and the root `reactive-md` entry) remains the full out-of-box assembly with 49 components, the complete language and automatic backend selection. All three assemblies share the compilation and runtime core in `src/assemblies/`.
- Legacy entries `reactive-md/compiler`, `reactive-md/compiler/standard`, `reactive-md/react/packed` and `reactive-md/presets/default/packs/react/*` carry `@deprecated` markers. New code uses `reactive-md/lite/compiler`, `reactive-md/lite`, `reactive-md/plugins/standard/*` and `reactive-md/plugins/standard/component/*`.

**Minimal behavior change.** `reactive-md/react/minimal` now defaults to JS sessions, ignores `compilerBackend`, and displays native HTML as escaped text. Add the `html`, `planner` or `compiler-v3` plugins through `createRMD` from `reactive-md/react/minimal` for full HTML or the Rust/Wasm V3 compiler, or use `reactive-md/react` for Standard.

## Structured data and interaction macros

- `<dataset>` accepts a `types` attribute with `string`, `number` and `boolean` columns. Typed records support field access, `filter`, `map`, stable `sortBy`, `summarize` and `lookup`, and feed `data-table` and `chart` rows. Empty cells become `null`, and record values integrate with the existing array, table and chart paths.
- `importLocalDataset` from `reactive-md/authoring` imports CSV or JSON snapshots as editable `<dataset>` and `<data-table>` source. See the [sample report](../../examples/local/structured-samples.rmd) and the [structured data RFC](../development/structured-data-en.md).
- Interaction macros are enabled by default under `local-draft-4`; `<macro>` and `<use>` no longer require a source directive in the document prologue.

## Performance and compatibility

- `Standard (minimal)` cuts the initial JS bundle and startup cost for common interactive documents. On the 2026-12-20 Rocky Linux baseline, it saves 193.3 KiB gzip of initial JavaScript and 122.8 ms (-13.2%) to two frames compared with `Standard (default)` on the named 60-section fixture. Library production bundles measure `reactive-md/lite` at 261.56 KiB gzip, `reactive-md/lite/compiler` at 200.82 KiB gzip and `reactive-md/react/minimal` at 517.14 KiB gzip. See the [performance overview](../development/performance-overview-en.md) and the condensed summaries in `benchmarks/`.
- Compiler V3 narrows the `nativeHtml` guard and exits over-budget parses before additional work. Embedded Wasm decodes through native byte APIs, and the Lite adapter boundaries, host adapters and shared compiler assembly are unified and hardened.
- The companion editor is `reactive-md-editor@0.5.0` with engine peer `^0.12.0` (moved from 0.4.2). It adds `onInsertImage` and `onSelectionChange` hooks, adds `createCompletionWorker` for CSP-sensitive completion Workers, moves bundled CodeMirror packages to `devDependencies`, and guards vendor archives.
- Protocols are unchanged: syntax `local-draft-4`, SDK `0.7.0`, component protocol `component-protocol-3` and theme protocol `reactive-md-theme-1`. Existing document sources and state files need no migration.

Install the matching engine and editor when using a bundled author-analysis Worker:

```sh
npm install reactive-md@0.12.0 reactive-md-editor@0.5.0 react@^19.0.0 react-dom@^19.0.0
```

Deploy the page and Worker assets together. Rebuild precompiled documents and standalone HTML if they were built with a different engine package. For the previous release, read the [0.11.3 release notes](release-0.11.3-en.md). See the [public API reference](../reference/public-api-en.md), the [engine architecture map](../development/architecture-map-en.md), the [syntax specification](../reference/local-interaction-syntax-en.md), the [compatibility guide](../compatibility/compatibility-en.md) and the [React source editor](../integration/editor-en.md) for the applicable paths.
