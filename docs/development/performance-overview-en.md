# Performance overview

**English** · [中文](performance-overview-ch.md)

This document records the current ReactiveMD performance baseline from the 2026-12-22 run on a uniform Linux server, covering cross-assembly browser cold start, three real long documents (Compiler V3), 45 compiler stress cases, 24 block-edit types, Worker transport, runtime updates, and sustained editing memory. Historical Windows summaries remain in `benchmarks/` and are referenced in the milestone table at the end.

## Local comparison

The README compares published npm packages on Windows x64, Intel Core Ultra 5 125H, Node.js 22.19.0 (2026-12-22). The Linux matrix below uses a separate machine and protocol.

### Full-document processing

Node.js ran each API synchronously with its default settings after imports and setup. The columns show P50 / P95 in milliseconds over 50 runs. The same input produces different artifacts. All timings exclude DOM rendering.

| AST and component pipelines | Output | Novel | Study notes |
| --- | --- | ---: | ---: |
| ReactiveMD 0.12.1 · `compileLocal` | Interactive document | 4.79 / 8.32 | 20.61 / 30.73 |
| remark-parse 11.0.0 · unified 11.0.5 `parse` | mdast | 80.41 / 108.03 | 124.90 / 168.16 |
| @mdx-js/mdx 3.1.1 · `compileSync` | JavaScript module source | 88.36 / 122.85 | Incompatible syntax |

MDX rejected the study notes at line 3684, column 158 of the first revision. The benchmark kept the input intact. MDX timings include converting the result to a string and exclude module execution.

| Markdown-to-HTML baselines | Output | Novel | Study notes |
| --- | --- | ---: | ---: |
| markdown-it 15.2.0 · `render` | HTML string | 5.15 / 11.02 | 14.29 / 18.93 |
| Marked 18.4.4 · `parse` | HTML string | 8.77 / 13.53 | 22.16 / 29.61 |

### Single-character edits

Each revision replaces one UTF-16 code unit at offset 136815 in the 273,631-unit novel. The session reuses prior work. The other calls process each full revision. Totals sum 50 Node.js calls per tool, excluding input construction and waits.

| AST and component pipelines | Total (ms) | P50 (ms) | P95 (ms) |
| --- | ---: | ---: | ---: |
| ReactiveMD · reused session | 56.77 | 1.08 | 1.47 |
| ReactiveMD · full compile | 256.18 | 4.71 | 8.51 |
| remark-parse | 4,551.42 | 89.79 | 118.58 |
| @mdx-js/mdx | 4,927.42 | 94.10 | 126.85 |

| HTML string baselines | Total (ms) | P50 (ms) | P95 (ms) |
| --- | ---: | ---: | ---: |
| markdown-it | 351.84 | 6.98 | 10.83 |
| Marked | 487.60 | 9.30 | 13.52 |

### Browser frame intervals

Headless Edge 135 on the same machine ran 10 warm-ups and 50 edits per path. The isolated test started one edit inside a requestAnimationFrame callback and waited for both the result and the next frame before continuing. The frame metric measures the interval to the next callback using its timestamp. The work metric measures wall time to the result, including messaging for the Worker. These tests exclude editor controls and preview rendering.

| Execution path | Result P95 (ms) | Frame interval P95 (ms) |
| --- | ---: | ---: |
| ReactiveMD · incremental session on main thread | 1.3 | 16.8 |
| ReactiveMD · LocalCompileScheduler, Worker, zero delay | 3.3 | 16.8 |
| ReactiveMD · full compile on main thread | 5.5 | 16.8 |
| remark-parse · main thread | 38.0 | 33.4 |
| HTML baseline · markdown-it on main thread | 5.1 | 16.8 |
| HTML baseline · Marked on main thread | 8.7 | 16.8 |

The [React editing fixture](https://github.com/yao1145/ReactiveMD/blob/a75a02899a56e9b5f8fb6c367233fc86675e6547/scripts/fixtures/editing-pipeline/browser.tsx) includes a controlled textarea, 20 ms scheduler delay, Worker, React preview, profiling and message instrumentation. At 1440 × 1000, the driver replaced one character with `setRangeText`, dispatched an input event and waited 100 ms after each dispatch. The first and last input starts were 9.52 seconds apart. Across 91 consecutive frame intervals, P95 reached **216.7 ms**. Input handler to next callback P95 was **198.2 ms**. The scheduler delivered one final result matching the last revision. A per-edit preview P95 cannot be estimated from one update. This measures the instrumented fixture as a whole and does not isolate the cost of individual components or measure the CodeMirror editor.

### Component mix by release

**Component mix.** Each release compiled the same 49,840-code-unit base document with a revision marker. Full compilation calls `compileLocal` with new source each time. Session edits use a separate `createLocalCompileSession()` per release, initialized with the base document. Only the revision number changes between edits.

| Release | Full compile P50 / P95 (ms) | Session edit P50 / P95 (ms) |
| --- | ---: | ---: |
| 0.11.0 | 55.37 / 77.85 | 1.55 / 3.31 |
| 0.11.3 | 12.06 / 20.60 | 1.54 / 6.32 |
| 0.12.1 | 10.39 / 19.08 | 1.29 / 2.92 |

**Node.js sampling.** Base inputs match the [recorded hashes](../../benchmarks/performance-real-long-docs-2026-12-22.json). Full-document runs insert `\n\nRevision NN.` at UTF-16 offsets 136906, 84018 and 24972 for the novel, notes and component mix. NN runs from 00 to 59. Single-character edits use U+4E00 through U+4E3B in order. Calls run serially, rotating the first tool each round and reversing order every full rotation. The component mix benchmark used a separate process with 12 warm-ups and 48 samples. The other Node.js tests used 10 warm-ups and 50 samples, with one additional MDX compatibility check per full-document fixture. Percentiles use nearest rank. The harness checks nonempty output and verifies that RMD returns the current source with zero diagnostics.

## 1. Measurement environment and methodology

Starting 2026-12-20, the performance matrix runs serially on a dedicated Linux server (`rocky`) to reduce desktop background variance.

- **Environment**: Rocky Linux x64, Intel Xeon Processor (Skylake, IBRS), 4 vCPUs, 3.6 GiB RAM, Node v22.23.5, headless Chromium 156.0.8078.4, 1440×1000 viewport.
- **Build under test**: `reactive-md 0.12.0` (commit `624f716`), adding the Compiler V3 HTML Islands emitter and React island renderer, deferred code and math highlighting, trimmed initial styles and progressive rendering updates, and Worker transport optimizations to the 2026-12-20 baseline.
- **Condensed summaries**: [cross-assembly cold start](../../benchmarks/performance-assemblies-2026-12-22.json), [real long documents V3](../../benchmarks/performance-real-long-docs-2026-12-22.json), and [10-stage full matrix](../../benchmarks/performance-overview-2026-12-22.json).
- **Methodology**: Node stress cases run in isolated child processes (1 GiB old-space cap). Default counts are 3 warmups / 15 samples; browser Worker uses 2 warmups / 5 samples; cross-assembly cold start uses 1 warmup / 9 interleaved fresh contexts; real long documents use 1 warmup / 7 fresh contexts. P95 uses nearest rank. Default `compileLocal(source)` caches the latest default-assembly snapshot and returns an independent plain copy on identical source, so "First ms" measures cold compilation in a fresh process while "Steady median" measures repeated calls; `-raised` cases pass explicit limits and recompile every call. RSS is the process high-water mark; post-GC heap is retained heap. Single-core throughput on this server is lower than the earlier Windows desktop, so absolute timings are not directly compared across machines.

## 2. Cross-assembly browser cold start

Library production bundle sizes (`npm run test:lite-size`, React externalized, Vite minified): `reactive-md/lite` **264.44 KiB** gzip, `reactive-md/lite/compiler` **201.04 KiB** gzip, and `reactive-md/react/minimal` **520.29 KiB** gzip.

Full application Vite production bundles (including React and ReactDOM) served over local HTTP into fresh Chromium contexts (60-section article, 9 interleaved rounds; `lite-empty` uses a component-free reactive document, while the other four use the same document with `<panel>`, `<slider>`, `<number>`, `<toggle>`, GFM tables, KaTeX math, and code fences):

| Assembly | Initial JS gzip (KiB) | Initial CSS gzip (KiB) | Route | Module ready P50 (ms) | Compile + mount P50 (ms) | Mount P50 / P95 (ms) | Two frames P50 / P95 (ms) | First interaction P50 (ms) |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| `lite-empty` | 330.90 | 285.05 | `js` | 220.8 | 175.6 | 394.3 / 439.9 | 402.8 / 453.5 | — |
| `lite-minimal-js` | 587.83 | 285.05 | `js` | 396.6 | 327.4 | 711.9 / 781.4 | 788.5 / 856.6 | 37.2 |
| `lite-minimal-v3` (no `html`) | 664.22 | 285.05 | `rust-blocks` | 395.5 | 364.8 | 764.6 / 911.0 | 828.8 / 998.9 | 35.8 |
| `standard-minimal` | 586.58 | 285.05 | `js` | 393.4 | 347.2 | 733.8 / 817.6 | 796.5 / 903.5 | 41.2 |
| `standard-default` | 807.18 | 292.17 | `auto` | 488.0 | 343.2 | 837.1 / 965.7 | 914.0 / 1063.8 | 35.9 |

`standard-minimal` matches manually composed `lite-minimal-js` in bundle size and end-to-end latency, saving **220.6 KiB gzip** of initial JS and **117.5 ms (-12.9%)** to two frames compared with `standard-default`. `lite-minimal-v3` stays on `rust-blocks` without the `html` (`parse5`) plugin.

## 3. Real long documents (Compiler V3)

Measured on the three real long documents in `test_docs/` with `backend: 'v3'` across isolated Node processes and fresh production browser contexts (`progressive` mounting enabled, 7 samples):

| Document | Bytes / UTF-16 chars | Node cold / session first (ms) | Node warm edit P50 / P95 (ms) | Route / edit route | Node peak RSS (MiB) | Browser first DOM P50 (ms) | Browser full DOM P50 / P95 (ms) | Browser two frames P50 / P95 (ms) | First interaction P50 (ms) |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| `Long doc.reactive.md` | 803 KB / 273,631 | 35.2 / 25.8 | 3.3 / 3.9 | `rust-blocks` / `shared-edit` | 189.7 | 114.0 | 186.7 / 205.1 | 198.8 / 218.3 | — |
| `Long md.reactive.md` | 238 KB / 164,774 | 100.6 / 191.6 | 24.3 / 42.0 | `rust-blocks` / `presentation` | 214.5 | 125.1 | 269.3 / 290.8 | 304.2 / 334.1 | — |
| `Multi conponents.reactive.md` | 108 KB / 49,840 | 186.0 / 89.8 | 3.5 / 6.1 | `rust-blocks` / `presentation` | 193.0 | 280.3 | 543.8 / 646.2 | 705.1 / 826.3 | 31.1 |

## 4. Full compilation and extreme inputs (45 cases)

Public `compileLocal()` path (default node budget 10,000; `-raised` cases use 250,000):

| Case ID | Chars | Result / nodes | First ms | Steady median / P95 ms | First peak RSS MiB |
| --- | ---: | --- | ---: | ---: | ---: |
| plain-10000 | 10000 | ok / 2 | 14.82 | 0.02 / 0.07 | 76.28 |
| plain-100000 | 100000 | ok / 2 | 16.49 | 0.02 / 0.05 | 73.45 |
| plain-500000 | 500000 | ok / 2 | 40.55 | 0.06 / 0.27 | 81.44 |
| plain-1000000 | 1000000 | ok / 2 | 36.52 | 0.03 / 0.07 | 81.43 |
| plain-1000001 | 1000001 | local.budget.document | 11.10 | 0.34 / 0.93 | 74.74 |
| article-10 | 1598 | ok / 161 | 40.34 | 0.55 / 0.79 | 75.76 |
| article-100 | 15550 | ok / 1601 | 72.09 | 2.24 / 4.10 | 76.90 |
| article-600 | 94050 | ok / 9601 | 177.34 | 17.79 / 23.33 | 97.68 |
| article-2000 | 315852 | local.budget.nodes | 262.48 | 106.04 / 137.47 | 116.09 |
| article-2000-raised | 315852 | ok / 32001 | 408.59 | 166.21 / 216.70 | 120.32 |
| controls-1000 | 68779 | ok / 1000 | 47.69 | 6.49 / 10.88 | 83.46 |
| controls-5000 | 352779 | ok / 5000 | 698.10 | 42.77 / 94.58 | 127.42 |
| controls-10000 | 707779 | ok / 10000 | 1111.71 | 100.11 / 135.40 | 159.35 |
| controls-10001 | 707852 | local.budget.nodes | 165.86 | 88.11 / 106.17 | 95.45 |
| controls-12000 | 853779 | local.budget.nodes | 189.37 | 90.64 / 105.45 | 97.92 |
| controls-10000-raised | 707779 | ok / 10000 | 1050.40 | 682.55 / 853.38 | 145.96 |
| controls-12000-raised | 853779 | ok / 12000 | 1211.06 | 872.93 / 964.71 | 163.13 |
| shared-controls-5000 | 270000 | ok / 5000 | 479.01 | 16.63 / 25.32 | 118.84 |
| conflicting-controls-5000 | 329999 | local.initial.duplicate-peers | 356.54 | 175.69 / 211.71 | 116.89 |
| expressions-1000 | 21960 | ok / 4001 | 46.64 | 5.48 / 13.34 | 79.05 |
| expressions-5000 | 113960 | local.budget.nodes | 136.01 | 36.29 / 50.79 | 95.03 |
| expressions-5000-raised | 113960 | ok / 20001 | 333.52 | 145.88 / 197.23 | 115.67 |
| paragraphs-1000 | 6000 | ok / 2000 | 27.22 | 2.58 / 4.55 | 78.20 |
| paragraphs-5000 | 30000 | ok / 10000 | 83.44 | 14.82 / 28.48 | 84.23 |
| paragraphs-10000 | 60000 | local.budget.nodes | 69.68 | 17.88 / 37.85 | 89.64 |
| paragraphs-20000 | 120000 | local.budget.nodes | 98.30 | 24.30 / 40.95 | 89.23 |
| paragraphs-100000 | 600000 | local.budget.nodes | 105.94 | 26.26 / 45.61 | 89.90 |
| paragraphs-100000-raised | 600000 | ok / 200000 | 1224.77 | 901.73 / 1083.88 | 240.34 |
| formatted-paragraphs-5000 | 285000 | local.budget.nodes | 174.99 | 67.68 / 96.50 | 104.31 |
| formatted-paragraphs-5000-raised | 285000 | ok / 40000 | 201.15 | 117.60 / 153.25 | 109.71 |
| containers-50 | 956 | ok / 52 | 32.47 | 0.32 / 0.35 | 74.23 |
| containers-100 | 1906 | ok / 102 | 42.62 | 0.52 / 0.74 | 75.14 |
| containers-101 | 1925 | local.budget.nesting | 137.58 | 35.12 / 48.53 | 83.40 |
| containers-1000 | 19006 | local.budget.nesting | 594.70 | 334.27 / 397.26 | 112.25 |
| unclosed-1000 | 9004 | local.budget.nesting | 320.01 | 187.42 / 218.38 | 91.09 |
| markdown-depth-100 | 204 | ok / 102 | 58.77 | 0.30 / 0.54 | 76.40 |
| markdown-depth-500 | 1004 | ok / 502 | 96.33 | 1.13 / 1.47 | 84.30 |
| markdown-depth-1000 | 2004 | ok / 1002 | 152.12 | 1.70 / 10.04 | 87.43 |
| markdown-depth-1500 | 3004 | local.budget.markdown-depth | 96.63 | 13.16 / 20.45 | 83.86 |
| markdown-depth-2000 | 4004 | local.budget.markdown-depth | 95.62 | 16.78 / 25.63 | 85.21 |
| markdown-depth-5000 | 10004 | local.budget.markdown-depth | 183.60 | 31.32 / 51.03 | 96.20 |
| math-1000 | 16000 | ok / 2000 | 76.19 | 2.76 / 12.40 | 81.65 |
| table-1000 | 28910 | ok / 5008 | 137.70 | 7.05 / 15.22 | 88.55 |
| computed-chain-1000 | 45839 | ok / 3 | 194.79 | 2.85 / 4.63 | 89.11 |
| computed-chain-5000 | 237839 | ok / 3 | 602.49 | 12.02 / 16.91 | 121.71 |

## 5. Long-document incremental editing and parser pipeline

### Long-document block-type edits (24 cases)

Each target block sits in the middle of 1,000 ordinary paragraphs, measured in isolated processes with alternating full and session runs (including public snapshot assembly):

| Target block | Single block ms | Full doc ms | Session median / P95 ms | Final mode | Reused blocks |
| --- | ---: | ---: | ---: | --- | ---: |
| Plain paragraph (~512 chars) | 0.46 | 6.48 | 3.92 / 5.22 | incremental | 1998 |
| Plain paragraph (~8 Ki chars) | 0.68 | 5.67 | 4.03 / 9.79 | incremental | 1998 |
| Formatted paragraph (~512 chars) | 2.79 | 7.77 | 12.18 / 21.59 | incremental | 1998 |
| Level-2 heading (~80 chars) | 0.70 | 6.68 | 3.53 / 13.55 | incremental | 2000 |
| Bullet list (20 items) | 1.46 | 7.85 | 4.42 / 16.37 | incremental | 1998 |
| Bullet list (100 items) | 3.55 | 10.83 | 12.18 / 24.98 | incremental | 1998 |
| Ordered list (20 items) | 1.47 | 9.01 | 5.06 / 12.34 | incremental | 1998 |
| Markdown table (20×4) | 1.65 | 9.84 | 13.56 / 34.67 | incremental | 2000 |
| Markdown table (100×4) | 5.74 | 9.07 | 13.19 / 47.13 | incremental | 2000 |
| Markdown table (200×4) | 5.93 | 11.29 | 17.03 / 34.01 | incremental | 2000 |
| Blockquote (10 paragraphs) | 6.29 | 11.88 | 10.85 / 20.22 | incremental | 1000 |
| Fenced code (60 lines) | 0.65 | 8.59 | 5.08 / 18.40 | incremental | 1998 |
| Fenced code (300 lines) | 0.65 | 7.98 | 4.85 / 16.70 | incremental | 1998 |
| Indented code (60 lines) | 0.47 | 8.01 | 17.84 / 30.79 | full | 0 |
| Display math (20 items) | 6.97 | 10.08 | 9.69 / 23.00 | incremental | 1998 |
| Display math (80 items) | 19.16 | 9.00 | 10.22 / 40.82 | incremental | 1998 |
| Expression paragraph (20 interpolations) | 2.69 | 10.70 | 13.00 / 21.17 | incremental | 2000 |
| Slider initial value edit | 0.74 | 8.47 | 10.49 / 22.67 | incremental | 1998 |
| Panel body (50 paragraphs) | 2.31 | 11.43 | 3.63 / 12.13 | incremental | 2000 |
| ReactiveMD table (20×4) | 3.17 | 14.51 | 4.72 / 6.58 | incremental | 2000 |
| Bar chart data (20 rows) | 2.45 | 11.48 | 10.76 / 23.98 | incremental | 2000 |
| Plot formula (1 curve) | 2.41 | 11.24 | 11.76 / 37.06 | incremental | 2000 |
| Diagram node body (20 nodes) | 1.73 | 8.09 | 13.39 / 24.77 | incremental | 1998 |
| Fence delimiter edit (60 lines) | 0.41 | 8.02 | 5.15 / 11.42 | incremental | 1998 |

### Full vs incremental session comparison

| Document | Full median ms | Session median ms | Initial session ms | Compiled / reused blocks | Route |
| --- | ---: | ---: | ---: | ---: | --- |
| paragraphs-5000 | 25.73 | 16.24 | 149.80 | 1 / 9998 | `presentation` |
| formatted-paragraphs-1000 | 35.29 | 12.37 | 90.20 | 3 / 1996 | `shared-edit` |
| article-600 | 66.56 | 52.54 | 189.92 | 3 / 3598 | `shared-edit` |
| article-2000 | 160.56 | 186.84 | 336.55 | 3 / 11998 | `shared-edit` |

### Mixed parsing, pure-block scaling, and context recovery

| Mixed parser case | Median / P95 ms | Peak RSS MiB | Pure-block case | Median / P95 ms | Peak RSS MiB |
| --- | ---: | ---: | --- | ---: | ---: |
| ordinary-1000 | 2.62 / 8.01 | 87.50 | bullet-100 | 4.30 / 16.06 | 86.34 |
| mixed-80 | 7.78 / 14.89 | 103.69 | bullet-500 | 10.76 / 25.32 | 112.75 |
| table-1000 | 20.44 / 35.84 | 119.64 | bullet-1500 | 33.76 / 75.01 | 141.55 |
| component-table-500 | 7.27 / 11.36 | 93.18 | table-100 | 4.70 / 13.88 | 87.27 |
| component-dynamic-table-500 | 3.97 / 10.59 | 92.84 | table-500 | 14.34 / 36.96 | 125.44 |
| controls-5000 | 50.11 / 67.42 | 147.04 | table-1000 | 36.65 / 62.67 | 136.36 |
| indented-line-16000 | 0.03 / 0.03 | 78.29 | component-table-100 | 5.86 / 15.16 | 88.52 |
| indented-line-64000 | 0.03 / 0.08 | 77.22 | component-table-500 | 20.38 / 27.88 | 127.33 |
| indented-line-256000 | 0.03 / 0.04 | 81.55 | — | — | — |
| over-budget-list-50000 | 21.68 / 39.99 | 104.58 | — | — | — |

After 200 consecutive component-context edits followed by a prose edit: context-edit median / P95 is **9.03 / 21.38 ms** (max 1 recompiled block), and prose recovery takes **6.01 ms** (1 block compiled, 2,002 blocks reused).

## 6. Worker transport, row patches, and runtime stages

### Row-level reuse and patch cost (Node Worker handler)

| Case | Worker median ms | Compile ms | Encode ms | Clone ms | Patch apply ms | Response B | Shared nodes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| list-equal | 28.13 | 17.00 | 10.00 | 0.14 | 3.46 | 907 | 6001 |
| list-shift | 18.98 | 12.00 | 6.00 | 0.89 | 4.26 | 24184 | 3005 |
| table-equal | 13.42 | 6.00 | 6.00 | 0.10 | 1.19 | 890 | 3508 |
| table-shift | 10.59 | 6.00 | 4.00 | 0.45 | 1.56 | 12693 | 1761 |
| dynamic-list-equal | 50.21 | 29.00 | 18.00 | 0.13 | 3.18 | 957 | 8002 |
| dynamic-list-shift | 46.23 | 32.00 | 12.00 | 0.80 | 3.96 | 24283 | 4007 |
| dynamic-table-equal | 18.87 | 10.00 | 6.00 | 0.13 | 1.23 | 951 | 3509 |
| dynamic-table-shift | 19.84 | 13.00 | 5.00 | 0.48 | 1.76 | 12760 | 1762 |
| paragraphs-equal | 0.79 | 0.00 | 0.00 | 0.08 | 0.56 | 887 | 1602 |
| paragraphs-shift | 2.47 | 1.00 | 1.00 | 0.71 | 0.99 | 19269 | 802 |
| list-rewrite | 60.91 | 13.00 | 47.00 | 7.20 | 12.01 | 203342 | 3004 |

### Real browser module Worker

| Case | Worker median / P95 ms | Round-trip median / P95 ms | Outcome |
| --- | ---: | ---: | --- |
| article-100 | 2.50 / 6.30 | 10.10 / 18.00 | ok |
| article-600 | 16.00 / 21.70 | 67.70 / 82.40 | ok |
| controls-1000 | 5.00 / 8.70 | 19.00 / 23.40 | ok |
| controls-5000 | 40.60 / 59.30 | 127.30 / 137.10 | ok |
| controls-10000 | 76.70 / 93.50 | 247.00 / 293.20 | ok |
| paragraphs-5000 | 13.60 / 16.20 | 51.70 / 57.00 | ok |
| plain-1000000 | 0.70 / 0.80 | 22.50 / 31.90 | ok |
| markdown-depth-500 | 0.50 / 0.50 | 2.40 / 3.30 | ok |
| markdown-depth-1000 | — | — | `RangeError` (native `postMessage` stack limit) |
| markdown-depth-2000 | 9.70 / 12.00 | 10.90 / 12.20 | `local.budget.markdown-depth` |

Protocol recovery checks (`protocol`) all passed, covering legacy Workers, stale responses, invalidated baselines, corrupted patches, option switches, cancelled preparation, and concurrent submissions.

### Runtime, formula, and visual update stages (Chromium Vite fixture)

| Stage | Median ms | P95 ms |
| --- | ---: | ---: |
| compile:interactive-article | 1.9000 | 6.6000 |
| update:runtime-set | 0.0006 | 0.0013 |
| plot:3-curves-200-samples | 0.8750 | 1.2250 |
| render:final | 12.9000 | 22.5000 |
| interaction:update-plot-render | 31.4000 | 49.0000 |
| render:footnote-list | 4.3000 | 6.4000 |
| locality:100-sections | 12.1000 | 19.6000 |
| locality:1-section | 5.2000 | 8.1000 |
| locality:unreferenced | 5.0000 | 10.2000 |
| visuals:10-tables | 37.9000 | 42.7000 |
| visuals:1-table | 7.8000 | 9.4000 |
| visuals:unreferenced | 4.6000 | 8.7000 |
| charts:4-charts | 27.3000 | 33.5000 |
| charts:1-chart | 10.4000 | 15.9000 |
| charts:unreferenced | 3.0000 | 5.1000 |

## 7. Sustained editing memory and current limits

### Sustained editing memory (Node explicit GC)

| Scenario | Count / size | Post-GC retained MiB | After dispose MiB | Steady heap growth MiB | Wall s |
| --- | --- | ---: | ---: | ---: | ---: |
| longEdit | 500 edits | 16.404 | 13.781 | -0.987 | 13.81 |
| longRows | 500 edits | 14.529 | 12.332 | -1.085 | 6.09 |
| cacheEviction | 260 runs | 22.995 | 13.651 | — | 5.13 |
| rapidDocumentReset | 120 resets | 15.589 | 14.461 | — | 1.30 |
| longText | 1,000,000 chars | 14.706 | 14.677 | — | 0.39 |
| manyComponents | 5,000 controls / 352,779 chars | 32.265 | 14.126 | — | 1.09 |
| deepContainers | 1,000 / 1,001 levels | — | 13.848 | — | 0.47 |

### Current limits

- **Cold-start dominant cost**: Module evaluation and React/layout dominate initial browser load; `standard-minimal` saves 220.6 KiB gzip of initial JS and 117.5 ms to two frames relative to `standard-default`.
- **Over-budget rejection**: Upfront node-budget early-exit brings large node-overflow rejections (`paragraphs-100000`, `formatted-paragraphs-5000`, `article-2000`, `over-budget-list-50000`) down to 22–106 ms; deep container nesting overflows (`containers-1000`) still scan the tag stack linearly.
- **Very large incremental windows**: On `article-2000` (315K chars), the 3-block `shared-edit` incremental path (186.84 ms) is slightly slower than a fresh compile (160.56 ms); plain-paragraph appends take the 1-block `presentation` route (`paragraphs-5000` 16.24 ms vs 25.73 ms).
- **Deep Worker transfer**: 500-level Markdown transfers directly over native `postMessage` in Chromium 156, while 1,000-level nesting still hits the call-stack limit; the public scheduler negotiates `flat-v1` flat encoding to avoid stack overflow.
- **Cross-repo stages**: `render` and `cm6` live in the Demo and Editor repositories and are excluded from this engine matrix.

## 8. Reproduction and optimization history

### Reproduction commands (Linux / Rocky)

```bash
npm run build
node scripts/benchmark-assemblies-browser.mjs --samples 9 --sections 60 --output artifacts/rocky/assemblies-browser.json
node scripts/benchmark-real-long-docs.mjs --docs-dir ../test_docs --samples 7 --output artifacts/rocky/real-long-docs.json
node scripts/benchmark-performance-overview.mjs --skip=render,cm6 --output=artifacts/rocky/overview
```

### Optimization milestones

| Round | Primary changes | Condensed historical summaries |
| --- | --- | --- |
| 2026-10-29 (0.9 / `4a8f1ea`) | Block-level incremental sessions, row-reuse patches, CM6 viewport editor, explicit-stack deep traversal, `flat-v1` transport | [overview-10-29](../../benchmarks/performance-overview-2026-10-29.json), [dynamic-depth](../../benchmarks/dynamic-depth-2026-10-29.json) |
| 2026-11-20 / 2026-12-06 (0.10 / `e50fb09`) | Same-source default snapshot cache, isolated prose fast path, single-binding write validation with lazy frozen snapshots, incremental control-label edits | [overview-11-20](../../benchmarks/performance-overview-2026-11-20.json), [overview-12-06](../../benchmarks/performance-overview-2026-12-06.json), [cold-runtime](../../benchmarks/performance-cold-runtime-2026-12-06.json), [control-edits](../../benchmarks/performance-control-edits-2026-12-06.json) |
| 2026-12-13 / 2026-12-17 (0.11.0–0.11.2 / `5fb5cbd`) | Checkpoint compiler and Rust/Wasm Compiler V3 as default (see [Compiler V3](compiler-v3-en.md)), retained Worker subtrees, deferred chart layout | [overview-12-17](../../benchmarks/performance-overview-2026-12-17.json) |
| 2026-12-20 (0.12.0 candidate / Rocky baseline) | Pluggable Lite capabilities, streamlined `Standard (minimal)`, narrowed V3 `nativeHtml` guard, upfront node-budget early-exit, unified Rocky Linux benchmark baseline | [assemblies-12-20](../../benchmarks/performance-assemblies-2026-12-20.json), [real-long-docs-12-20](../../benchmarks/performance-real-long-docs-2026-12-20.json), [overview-12-20](../../benchmarks/performance-overview-2026-12-20.json) |
| 2026-12-22 (0.12.0 / `624f716` / Rocky baseline) | Compiler V3 HTML Islands emitter and React renderer, deferred code and math highlighting, trimmed initial styles and progressive rendering updates, Worker transport optimizations | [assemblies-12-22](../../benchmarks/performance-assemblies-2026-12-22.json), [real-long-docs-12-22](../../benchmarks/performance-real-long-docs-2026-12-22.json), [overview-12-22](../../benchmarks/performance-overview-2026-12-22.json) |
