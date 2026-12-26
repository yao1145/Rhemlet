# ReactiveMD 0.12.1

**English** · [中文](release-0.12.1-ch.md)

> Archived release notes retain the package names and commands of that release. For current Rhemlet installation instructions, see the [README](../../README.md).

This patch for 0.12.0 adds Compiler V3 HTML islands for static Markdown, defers code and math highlighting, splits the shared stylesheets, and reduces progressive rendering and Worker transport costs.

- Compiler V3 emits contiguous static Markdown runs as sanitized, chunked HTML island nodes in Rust/Wasm. Headings, paragraphs, rules, lists, blockquotes, GFM tables and optionally fenced code blocks become `htmlIsland` nodes; reactive syntax, components, math, raw HTML, entities, images, footnotes, unsafe URLs and ambiguous inline Markdown stay as React nodes. `LocalReactiveDocument` enables islands by default under V3 when source navigation, URL policy, image resolution, tracing, streaming and embedding are not active; pass `htmlIslands: false` to opt out. The `htmlIslands` compile option accepts `true` or `includeCodeBlocks`, `locale` and `staticMode`, and `LocalNode.islandMeta` carries block counts, estimated heights, heading metadata and code flags. See the [public API reference](../reference/public-api-en.md) for the option and node metadata.
- The React renderer mounts islands through `HtmlIslandView` with first-screen chunking, copy controls, heading source locations, deferred off-screen code highlighting and SSR output. Split `reactive-md/styles/core.css`, `reactive-md/styles/math.css` and `reactive-md/styles/visuals.css` entries let hosts load document core styles, KaTeX with external woff2 fonts, and visual pack styles independently; `reactive-md/styles.css` keeps the complete bundle. `LocalReactiveDocumentV2Lazy` loads code highlighting on demand.
- Code highlighting defers off-screen uncached fences after the first two frames with a shared IntersectionObserver and idle queue, while compile-time KaTeX validation and React rendering share a bounded LRU cache (512 entries and 4 MiB). Progressive rendering estimates wrapped CJK and Latin lines and applies wider screen-only off-screen containment with print overrides.
- Worker transport and compilation preserve `htmlIslands` in snapshots and option keys, remove the `compileOptions.observer` fast-path guards, and speed up plain compiled data and flat Worker transport. The Wasm ABI is 10; the embedded module and the external asset move with the engine package.
- The companion editor is `reactive-md-editor@0.5.1` with engine peer `^0.12.1`; it builds its analysis Worker from engine 0.12.1 with an unchanged editor API. On the 2026-12-22 Rocky Linux baseline, `Standard (minimal)` saves 220.6 KiB gzip of initial JavaScript and 117.5 ms (-12.9%) to two frames compared with `Standard (default)` on the named 60-section fixture; library bundles measure `reactive-md/lite` at 264.44 KiB gzip, `reactive-md/lite/compiler` at 201.04 KiB gzip and `reactive-md/react/minimal` at 520.29 KiB gzip. See the [performance overview](../development/performance-overview-en.md) and the condensed summaries in `benchmarks/`.

Install the matching engine and editor when using a bundled author-analysis Worker:

```sh
npm install reactive-md@0.12.1 reactive-md-editor@0.5.1 react@^19.0.0 react-dom@^19.0.0
```

Deploy the page and Worker assets together. Rebuild precompiled documents and standalone HTML if they were built with a different engine package. The syntax revision remains `local-draft-4`, the SDK contract remains `0.7.0`, and the component and theme protocols are unchanged. For the previous release, read the [0.12.0 release notes](release-0.12.0-en.md). See the [public API reference](../reference/public-api-en.md), the [engine architecture map](../development/architecture-map-en.md), the [compiler and Worker integration](../integration/compiler-en.md) and the [compatibility guide](../compatibility/compatibility-en.md) for the applicable paths.
