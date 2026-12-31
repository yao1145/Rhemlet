# Rhemlet 0.13.0

**English** · [中文](release-0.13.0-ch.md)

`@rhemlet/engine@0.13.0` (2026-12-31) adopts `v1` as the current syntax identifier while keeping `local-draft-4` sources and state files valid. It adds six lightweight data-transform and statistics builtins, dynamic read-only `kind: 'table'` SDK component props, capability-tailored offline and simplified HTML exports, and incremental compilation and tolerant-reader performance improvements. The companion editor is `@rhemlet/editor@0.6.0` with engine peer `^0.13.0`, building its analysis Worker from engine `0.13.0`. SDK, component and theme protocols are unchanged, and the Wasm ABI stays at `10`.

## Highlights

- `v1` syntax adoption with `local-draft-4` compatibility: `LOCAL_SYNTAX_VERSION` is now `'v1'`. Existing `<!-- rhemlet: local-draft-4 -->` and `<!-- reactive-md: local-draft-4 -->` declarations (including `+ macros`) remain valid.
- Data-transform and statistics builtins plus read-only table props: adds `select`, `derive`, `variance`, `stddev`, `median` and `quantile` expression builtins, and dynamic read-only `kind: 'table'` component props resolved to frozen `LocalTable` snapshots.
- Capability-tailored offline and simplified HTML export: `rhemlet build` inspects the complete compiled document and ships only the runtime pieces the document uses, adding `--profile simplify` and lossless gzip runtime encoding.
- Compiler V3 and preview performance: preserves V3 fast paths across non-default compile options, retains checkpoints in clean loose previews, and reuses verified prose shifts in tolerant readers.

## Added

- Six generic lightweight expression builtins registered in `VARIABLE_FUNCTION_NAMES`, capability manifests, authoring completions and bilingual reference docs:
  - `select(table, ...columns)` projects unique literal column names in argument order while preserving row order.
  - `derive(table, name, expression)` appends one row-scoped scalar column (including nullable branches with an inferable base type).
  - `variance(values, mode?)` computes sample variance (`n - 1`, `null` when length < 2) or `'population'` variance (`n`, `0` for length 1, `null` when empty) using Welford accumulation that rejects non-finite intermediates.
  - `stddev(values, mode?)` returns the square root of `variance(values, mode?)`.
  - `median(values)` returns `quantile(values, 0.5)`.
  - `quantile(values, p)` performs linear interpolation at `(n - 1) * p` on a sorted copy for finite `p` in `[0, 1]`.
- Public SDK support for dynamic read-only `kind: 'table'` component props resolved to frozen `LocalTable` snapshots across manifest validation, compiler type-checking, React/SSR rendering, Worker option snapshots and export. `@rhemlet/engine/sdk` now exports `LocalTable`, `LocalRecord`, `LocalField` and `LocalScalar`.
- Adaptive offline and simplified HTML exports:
  - `rhemlet build` defaults to the **full** offline profile, inspecting the complete compiled document (including initially hidden branches). Plain prose and fixed formulas emit script-free HTML. Forms and the 19 basic components run on a compact React player with verified precompiled IR without embedding the Rust/Wasm compiler, author-script VM, KaTeX typesetter, code highlighter or diagram engine. KaTeX CSS and WOFF2 fonts are embedded only when needed.
  - `rhemlet build --profile simplify` links matching released core/print CSS and version-pinned KaTeX stylesheets/fonts with SRI and anonymous CORS, keeping the small interactive player inline. Documents using diagrams, plots, highlighted code, macros, source recovery, author scripts, custom registries or unrecognized features retain the full offline host and report the fallback reason.
  - Large interactive runtimes are losslessly gzip-compressed as Base64 with an inline decompressor and bundled JavaScript fallback. Pass `runtimeEncoding: 'plain'` (or `--runtime-encoding plain` in the CLI) for an uncompressed runtime.
  - `inspectShareableExport({ source, compiled, mode, compileOptions })` lets SDK and Demo integrations inspect export requirements before loading assets. `createShareableHtml` accepts `profile` and `simplifyAssets`; the asset manifest adds `simplify-runtime`, `core-css`, `print-css`, `offline-math-css` and `adaptive-notices`.

## Changed

- Current syntax identifier is `v1`. `examples/conformance/v1.json` ships the conformance suite for `v1`. For legacy `local-draft-4` declarations, `declaredVersion` preserves `'local-draft-4'`, while `effectiveVersion` and the compiled `syntaxVersion` report `'v1'`. The migration tool treats `local-draft-4` and `v1` as equivalent, returns `needsMigration: false` and preserves the original text. New state files write `v1`; readers continue to accept `local-draft-4` and still verify the source digest.
- Third-party license notices in exported HTML live in an inert template containing only the notices for retained playback and asset pieces, with identical MIT grants deduplicated beneath separate copyright lines.
- READMEs list the VS Code extension (`rhemlet.rhemlet-vscode`) in the ecosystem table and embed updated 720p films.
- The performance overview adds an option boundary matrix covering Compiler V3 fast paths across non-default compile options.

## Performance

- Preserves Compiler V3 fast paths across non-default compile options in one-shot compilation, incremental session edits and live edits (`src/compiler/core/incremental/document-edit.ts`, `src/compiler/core/session/compiler.ts`, `src/compiler/frontends/wasm/live-edit.ts`, `one-shot.ts` and `sdk-one-shot.ts`).
- Retains checkpoints in clean loose previews (`strict: false`), avoiding unnecessary full reparses when editing clean documents in preview mode.
- Reuses verified prose shifts in tolerant readers (`src/react/rendering/document/LocalDocumentViewCore.tsx` and `range-reuse.ts`).

## Compatibility and protocols

- Package pairing: `@rhemlet/engine@0.13.0` pairs with `@rhemlet/editor@0.6.0` (engine peer `^0.13.0`). Editor `0.6.0` builds its analysis Worker from engine `0.13.0`. The compatibility manifest records `previous` as engine `0.12.2` with editor `0.5.2` (`enginePeer` `^0.12.2`).
- Syntax revision: `LOCAL_SYNTAX_VERSION` is `'v1'`, accepting both `v1` and legacy `local-draft-4` declarations and state files. Existing documents using `local-draft-4` require no edits.
- Other protocols are unchanged: SDK contract `0.7.0` (`LOCAL_SDK_VERSION`), component protocol `component-protocol-3` (`rhemlet-component/v1`), theme protocol `rhemlet-theme-1` (`LOCAL_THEME_PROTOCOL`), parameter state `rhemlet-state/v1`, macro state `rhemlet-macro-state/v1`, precompiled IR `rhemlet-ir/v1` and Worker patch protocol `patch-v1`.
- Wasm ABI and runtime requirements: `ABI_VERSION` remains `10` in `compiler-v3/src/lib.rs`, unchanged since `0.12.2`. Node `>=22.12.0`, ESM-only packaging, React `^19.0.0` and optional Vite `^8.0.0` peers are unchanged.

Further detail is in the [public API reference](../reference/public-api-en.md), the [syntax specification](../reference/local-interaction-syntax-en.md), the [shareable export guide](../integration/shareable-export-en.md), the [source versioning guide](../compatibility/source-versioning-en.md) and the [compatibility guide](../compatibility/compatibility-en.md). For the previous release, read the [0.12.2 release notes](release-0.12.2-en.md).

## Upgrade notes

Install the matching engine and editor when using a bundled author-analysis Worker:

```sh
npm install @rhemlet/engine@0.13.0 @rhemlet/editor@0.6.0 react@^19.0.0 react-dom@^19.0.0
```

- Upgrade engine and editor together. Editor `0.6.0` sets its engine peer to `^0.13.0` and builds its analysis Worker from engine `0.13.0`.
- Deploy page assets, compile Worker scripts and any external Wasm asset URLs from the same `0.13.0` build.
- Rebuild precompiled `.rmdc` files (`rhemlet-ir/v1`) and standalone HTML generated by earlier versions. `readLocalPrecompiled` returns `{ ok: false, reason: 'version' }` when `header.engine` differs from `0.13.0`, and interactive standalone HTML seals offline IR with `LOCAL_ENGINE_VERSION`.
- Existing `.rmd` sources declaring `local-draft-4` and their `rhemlet-state/v1` parameter files remain valid without migration. New state files emit syntax version `v1`.
- Extension packages that declare `@rhemlet/engine` as a peer dependency should update their range to include `^0.13.0`. The four workspace example fixtures (`game-2048-package`, `tetris-package`, `sci-fi-theme`, `p4-discount-selector`) now declare `"@rhemlet/engine": "^0.13.0"`.
