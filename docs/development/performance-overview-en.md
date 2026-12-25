# Performance overview

**English** · [中文](performance-overview-ch.md)

This document records the current ReactiveMD performance baseline from the 2026-12-25 run on the uniform Linux server, covering cross-assembly browser cold start and LCP, three real long documents (Compiler V3), 45 compiler stress cases, 24 block-edit types, Worker transport, runtime updates, sustained editing memory, and a dedicated inline Base64 image budget and LCP matrix. Historical summaries remain in `benchmarks/` and are referenced in the milestone table at the end.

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
- **Build under test**: `reactive-md 0.12.2` (commit `dc67f3d`, adding LCP and Worker/prepared rendering decoupling, inline Base64 image budget isolation and source reuse, PDF/print parity, and the capabilities manifest and CLI APIs to the 2026-12-22 baseline).
- **Condensed summaries**: [cross-assembly cold start](../../benchmarks/performance-assemblies-2026-12-25.json), [real long documents V3](../../benchmarks/performance-real-long-docs-2026-12-25.json), [10-stage full matrix](../../benchmarks/performance-overview-2026-12-25.json), and [LCP and inline Base64](../../benchmarks/performance-lcp-base64-2026-12-25.json).
- **Methodology**: Node stress cases run in isolated child processes (1 GiB old-space cap). Default counts are 3 warmups / 15 samples; browser Worker uses 2 warmups / 5 samples; cross-assembly cold start uses 1 warmup / 9 interleaved fresh contexts; real long documents use 1 warmup / 7 fresh contexts. P95 uses nearest rank. Default `compileLocal(source)` caches the latest default-assembly snapshot and returns an independent plain copy on identical source, so "First ms" measures cold compilation in a fresh process while "Steady median" measures repeated calls; `-raised` cases pass explicit limits and recompile every call. RSS is the process high-water mark; post-GC heap is retained heap. Single-core throughput on this server is lower than the earlier Windows desktop, so absolute timings are not directly compared across machines.

## 2. Cross-assembly browser cold start

Library production bundle sizes (`npm run test:lite-size`, React externalized, Vite minified): `reactive-md/lite` **266.65 KiB** gzip, `reactive-md/lite/compiler` **202.80 KiB** gzip, and `reactive-md/react/minimal` **522.64 KiB** gzip.

Full application Vite production bundles (including React and ReactDOM) served over local HTTP into fresh Chromium contexts (60-section article, 9 interleaved rounds; `lite-empty` uses a component-free reactive document, while the other four use the same document with `<panel>`, `<slider>`, `<number>`, `<toggle>`, GFM tables, KaTeX math, and code fences):

| Assembly | Initial JS gzip (KiB) | Initial CSS gzip (KiB) | Route | Module ready P50 (ms) | Compile + mount P50 (ms) | Mount P50 / P95 (ms) | Two frames P50 / P95 (ms) | LCP P50 / P95 (ms) | First interaction P50 (ms) |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `lite-empty` | 333.52 | 285.70 | `js` | 206.7 | 161.0 | 370.7 / 467.0 | 379.1 / 479.9 | 404.0 / 496.0 | — |
| `lite-minimal-js` | 590.72 | 285.70 | `js` | 362.5 | 315.6 | 674.5 / 725.7 | 744.1 / 804.9 | 736.0 / 776.0 | 30.3 |
| `lite-minimal-v3` (no `html`) | 666.69 | 285.70 | `rust-blocks` | 374.6 | 343.7 | 718.5 / 766.7 | 788.8 / 826.8 | 772.0 / 820.0 | 36.3 |
| `standard-minimal` | 589.57 | 285.70 | `js` | 378.2 | 329.4 | 701.4 / 763.8 | 768.4 / 829.5 | 748.0 / 812.0 | 34.1 |
| `standard-default` | 809.46 | 292.90 | `auto` | 460.0 | 302.1 | 777.7 / 797.5 | 837.3 / 877.8 | 832.0 / 852.0 | 28.9 |

`standard-minimal` matches manually composed `lite-minimal-js` in bundle size and end-to-end latency, saving **219.9 KiB gzip** of initial JS and **68.9 ms (-8.2%)** to two frames compared with `standard-default`. `lite-minimal-v3` stays on `rust-blocks` without the `html` (`parse5`) plugin.

## 3. Real long documents (Compiler V3)

Measured on the three real long documents in `test_docs/` with `backend: 'v3'` across isolated Node processes and fresh production browser contexts (`progressive` mounting enabled, 7 samples):

| Document | Bytes / UTF-16 chars | Node cold / session first (ms) | Node warm edit P50 / P95 (ms) | Route / edit route | Node peak RSS (MiB) | Browser first DOM P50 (ms) | Browser full DOM P50 / P95 (ms) | Browser two frames P50 / P95 (ms) | First interaction P50 (ms) |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| `Long doc.reactive.md` | 803 KB / 273,631 | 30.2 / 18.2 | 3.0 / 4.2 | `rust-blocks` / `shared-edit` | 193.0 | 104.8 | 182.1 / 193.4 | 193.8 / 216.3 | — |
| `Long md.reactive.md` | 238 KB / 164,774 | 116.0 / 118.7 | 13.8 / 26.3 | `rust-blocks` / `presentation` | 212.2 | 112.6 | 248.9 / 267.2 | 289.0 / 306.0 | — |
| `Multi conponents.reactive.md` | 108 KB / 49,840 | 185.6 / 102.1 | 3.5 / 4.7 | `rust-blocks` / `presentation` | 195.3 | 254.6 | 505.4 / 563.1 | 642.7 / 728.6 | 24.4 |

## 4. Full compilation and extreme inputs (45 cases)

Public `compileLocal()` path (default node budget 10,000; `-raised` cases use 250,000):

| Case ID | Chars | Result / nodes | First ms | Steady median / P95 ms | First peak RSS MiB |
| --- | ---: | --- | ---: | ---: | ---: |
| plain-10000 | 10000 | ok / 2 | 13.79 | 0.01 / 0.06 | 75.59 |
| plain-100000 | 100000 | ok / 2 | 16.83 | 0.02 / 0.08 | 74.21 |
| plain-500000 | 500000 | ok / 2 | 40.38 | 0.03 / 0.07 | 79.25 |
| plain-1000000 | 1000000 | ok / 2 | 37.93 | 0.02 / 0.05 | 81.10 |
| plain-1000001 | 1000001 | local.budget.document | 14.01 | 2.43 / 3.37 | 76.96 |
| article-10 | 1598 | ok / 161 | 40.48 | 0.48 / 0.92 | 75.91 |
| article-100 | 15550 | ok / 1601 | 80.67 | 2.48 / 9.88 | 75.88 |
| article-600 | 94050 | ok / 9601 | 164.65 | 14.89 / 19.04 | 95.08 |
| article-2000 | 315852 | local.budget.nodes | 265.69 | 90.32 / 112.86 | 113.70 |
| article-2000-raised | 315852 | ok / 32001 | 383.37 | 144.82 / 194.49 | 119.37 |
| controls-1000 | 68779 | ok / 1000 | 67.26 | 6.13 / 10.02 | 79.54 |
| controls-5000 | 352779 | ok / 5000 | 579.16 | 41.17 / 67.14 | 128.21 |
| controls-10000 | 707779 | ok / 10000 | 1109.00 | 110.05 / 143.04 | 154.05 |
| controls-10001 | 707852 | local.budget.nodes | 156.87 | 71.06 / 96.92 | 94.81 |
| controls-12000 | 853779 | local.budget.nodes | 152.29 | 89.91 / 129.61 | 94.85 |
| controls-10000-raised | 707779 | ok / 10000 | 973.15 | 614.35 / 737.22 | 145.30 |
| controls-12000-raised | 853779 | ok / 12000 | 1193.61 | 796.09 / 885.81 | 160.60 |
| shared-controls-5000 | 270000 | ok / 5000 | 489.99 | 16.94 / 21.31 | 121.86 |
| conflicting-controls-5000 | 329999 | local.initial.duplicate-peers | 385.44 | 151.74 / 190.55 | 116.48 |
| expressions-1000 | 21960 | ok / 4001 | 51.65 | 5.59 / 12.95 | 81.70 |
| expressions-5000 | 113960 | local.budget.nodes | 146.55 | 43.60 / 61.09 | 94.48 |
| expressions-5000-raised | 113960 | ok / 20001 | 303.91 | 137.50 / 173.19 | 110.62 |
| paragraphs-1000 | 6000 | ok / 2000 | 36.63 | 2.74 / 4.62 | 79.79 |
| paragraphs-5000 | 30000 | ok / 10000 | 68.99 | 13.90 / 19.86 | 81.94 |
| paragraphs-10000 | 60000 | local.budget.nodes | 73.15 | 20.59 / 39.77 | 90.08 |
| paragraphs-20000 | 120000 | local.budget.nodes | 90.77 | 25.82 / 45.58 | 88.40 |
| paragraphs-100000 | 600000 | local.budget.nodes | 89.01 | 32.00 / 48.91 | 90.43 |
| paragraphs-100000-raised | 600000 | ok / 200000 | 1113.15 | 882.91 / 1140.61 | 239.70 |
| formatted-paragraphs-5000 | 285000 | local.budget.nodes | 175.06 | 73.18 / 93.67 | 103.47 |
| formatted-paragraphs-5000-raised | 285000 | ok / 40000 | 196.16 | 108.19 / 129.88 | 107.87 |
| containers-50 | 956 | ok / 52 | 34.72 | 0.34 / 0.45 | 75.96 |
| containers-100 | 1906 | ok / 102 | 47.06 | 0.51 / 0.69 | 76.73 |
| containers-101 | 1925 | local.budget.nesting | 135.20 | 31.20 / 43.71 | 83.09 |
| containers-1000 | 19006 | local.budget.nesting | 490.38 | 268.65 / 330.11 | 114.14 |
| unclosed-1000 | 9004 | local.budget.nesting | 307.14 | 152.69 / 191.10 | 92.34 |
| markdown-depth-100 | 204 | ok / 102 | 47.00 | 0.25 / 0.33 | 76.84 |
| markdown-depth-500 | 1004 | ok / 502 | 85.42 | 0.95 / 2.20 | 84.23 |
| markdown-depth-1000 | 2004 | ok / 1002 | 153.82 | 1.01 / 1.81 | 89.38 |
| markdown-depth-1500 | 3004 | local.budget.markdown-depth | 58.32 | 11.45 / 15.91 | 80.46 |
| markdown-depth-2000 | 4004 | local.budget.markdown-depth | 102.81 | 14.03 / 31.98 | 82.87 |
| markdown-depth-5000 | 10004 | local.budget.markdown-depth | 138.27 | 28.49 / 36.72 | 93.75 |
| math-1000 | 16000 | ok / 2000 | 61.26 | 2.96 / 10.35 | 80.60 |
| table-1000 | 28910 | ok / 5008 | 156.63 | 7.03 / 12.12 | 88.15 |
| computed-chain-1000 | 45839 | ok / 3 | 178.69 | 2.98 / 4.37 | 89.71 |
| computed-chain-5000 | 237839 | ok / 3 | 486.19 | 12.23 / 16.32 | 122.42 |

## 5. Long-document incremental editing and parser pipeline

### Long-document block-type edits (24 cases)

Each target block sits in the middle of 1,000 ordinary paragraphs, measured in isolated processes with alternating full and session runs (including public snapshot assembly):

| Target block | Single block ms | Full doc ms | Session median / P95 ms | Final mode | Reused blocks |
| --- | ---: | ---: | ---: | --- | ---: |
| Plain paragraph (~512 chars) | 0.42 | 6.21 | 3.42 / 6.78 | incremental | 1998 |
| Plain paragraph (~8 Ki chars) | 0.52 | 6.28 | 3.42 / 4.74 | incremental | 1998 |
| Formatted paragraph (~512 chars) | 1.02 | 8.97 | 11.24 / 22.78 | incremental | 1998 |
| Level-2 heading (~80 chars) | 0.37 | 6.40 | 3.41 / 12.54 | incremental | 2000 |
| Bullet list (20 items) | 1.31 | 7.47 | 4.18 / 9.79 | incremental | 1998 |
| Bullet list (100 items) | 3.29 | 8.80 | 7.28 / 14.85 | incremental | 1998 |
| Ordered list (20 items) | 1.22 | 7.34 | 5.09 / 13.65 | incremental | 1998 |
| Markdown table (20×4) | 1.64 | 7.62 | 10.45 / 38.48 | incremental | 2000 |
| Markdown table (100×4) | 5.43 | 10.08 | 9.75 / 32.42 | incremental | 2000 |
| Markdown table (200×4) | 6.08 | 12.45 | 14.27 / 21.73 | incremental | 2000 |
| Blockquote (10 paragraphs) | 6.80 | 8.83 | 8.46 / 25.40 | incremental | 1000 |
| Fenced code (60 lines) | 0.50 | 6.93 | 3.42 / 9.55 | incremental | 1998 |
| Fenced code (300 lines) | 0.50 | 6.98 | 3.83 / 4.99 | incremental | 1998 |
| Indented code (60 lines) | 0.41 | 7.57 | 12.02 / 29.46 | full | 0 |
| Display math (20 items) | 7.98 | 8.78 | 9.60 / 22.23 | incremental | 1998 |
| Display math (80 items) | 20.78 | 9.30 | 9.99 / 27.34 | incremental | 1998 |
| Expression paragraph (20 interpolations) | 1.66 | 10.73 | 10.92 / 23.04 | incremental | 2000 |
| Slider initial value edit | 0.44 | 8.13 | 11.96 / 23.79 | incremental | 1998 |
| Panel body (50 paragraphs) | 2.24 | 10.05 | 3.56 / 14.34 | incremental | 2000 |
| ReactiveMD table (20×4) | 2.15 | 11.10 | 3.64 / 4.35 | incremental | 2000 |
| Bar chart data (20 rows) | 2.52 | 10.66 | 9.97 / 17.75 | incremental | 2000 |
| Plot formula (1 curve) | 2.30 | 9.48 | 9.66 / 16.66 | incremental | 2000 |
| Diagram node body (20 nodes) | 1.42 | 8.16 | 11.87 / 20.85 | incremental | 1998 |
| Fence delimiter edit (60 lines) | 0.38 | 6.13 | 3.97 / 8.66 | incremental | 1998 |

### Full vs incremental session comparison

| Document | Full median ms | Session median ms | Initial session ms | Compiled / reused blocks | Route |
| --- | ---: | ---: | ---: | ---: | --- |
| paragraphs-5000 | 22.48 | 14.78 | 149.85 | 1 / 9998 | `presentation` |
| formatted-paragraphs-1000 | 26.73 | 12.06 | 62.03 | 3 / 1996 | `shared-edit` |
| article-600 | 48.75 | 47.99 | 196.92 | 3 / 3598 | `shared-edit` |
| article-2000 | 166.11 | 143.08 | 256.22 | 3 / 11998 | `shared-edit` |

### Mixed parsing, pure-block scaling, and context recovery

| Mixed parser case | Median / P95 ms | Peak RSS MiB | Pure-block case | Median / P95 ms | Peak RSS MiB |
| --- | ---: | ---: | --- | ---: | ---: |
| ordinary-1000 | 5.22 / 11.13 | 90.68 | bullet-100 | 3.50 / 10.67 | 85.57 |
| mixed-80 | 7.98 / 13.84 | 103.63 | bullet-500 | 10.20 / 30.52 | 112.75 |
| table-1000 | 14.73 / 44.53 | 127.48 | bullet-1500 | 35.25 / 86.93 | 140.99 |
| component-table-500 | 6.37 / 10.46 | 94.47 | table-100 | 4.20 / 19.45 | 90.54 |
| component-dynamic-table-500 | 3.79 / 10.95 | 90.99 | table-500 | 14.60 / 39.17 | 125.77 |
| controls-5000 | 40.87 / 57.92 | 145.36 | table-1000 | 23.81 / 49.01 | 134.81 |
| indented-line-16000 | 0.03 / 0.03 | 76.64 | component-table-100 | 6.42 / 20.42 | 90.63 |
| indented-line-64000 | 0.07 / 0.10 | 78.32 | component-table-500 | 19.27 / 32.61 | 123.27 |
| indented-line-256000 | 0.03 / 0.03 | 79.59 | — | — | — |
| over-budget-list-50000 | 22.78 / 37.60 | 103.60 | — | — | — |

After 200 consecutive component-context edits followed by a prose edit: context-edit median / P95 is **7.31 / 15.14 ms** (max 1 recompiled block), and prose recovery takes **6.16 ms** (1 block compiled, 2,002 blocks reused).

## 6. Worker transport, row patches, and runtime stages

### Row-level reuse and patch cost (Node Worker handler)

| Case | Worker median ms | Compile ms | Encode ms | Clone ms | Patch apply ms | Response B | Shared nodes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| list-equal | 21.21 | 9.00 | 12.00 | 0.10 | 2.33 | 906 | 6001 |
| list-shift | 14.93 | 9.00 | 5.00 | 0.83 | 3.10 | 24184 | 3005 |
| table-equal | 12.86 | 6.00 | 7.00 | 0.10 | 1.22 | 890 | 3508 |
| table-shift | 8.77 | 5.00 | 4.00 | 0.44 | 1.34 | 12693 | 1761 |
| dynamic-list-equal | 46.88 | 29.00 | 14.00 | 0.11 | 2.45 | 957 | 8002 |
| dynamic-list-shift | 48.42 | 34.00 | 11.00 | 0.80 | 3.95 | 24283 | 4007 |
| dynamic-table-equal | 16.12 | 8.00 | 6.00 | 0.10 | 1.09 | 950 | 3509 |
| dynamic-table-shift | 14.65 | 10.00 | 5.00 | 0.46 | 1.29 | 12758 | 1762 |
| paragraphs-equal | 0.64 | 0.00 | 0.00 | 0.06 | 0.54 | 887 | 1602 |
| paragraphs-shift | 2.20 | 1.00 | 1.00 | 0.65 | 0.93 | 19269 | 802 |
| list-rewrite | 53.51 | 9.00 | 41.00 | 6.60 | 10.80 | 203342 | 3004 |

### Real browser module Worker

| Case | Worker median / P95 ms | Round-trip median / P95 ms | Outcome |
| --- | ---: | ---: | --- |
| article-100 | — | — | ok |
| article-600 | — | — | ok |
| controls-1000 | — | — | ok |
| controls-5000 | — | — | ok |
| controls-10000 | — | — | ok |
| paragraphs-5000 | — | — | ok |
| plain-1000000 | — | — | ok |
| markdown-depth-500 | — | — | ok |
| markdown-depth-1000 | — | — | `RangeError` (native `postMessage` stack limit) |
| markdown-depth-2000 | — | — | `local.budget.markdown-depth` |

Protocol recovery checks (`protocol`) all passed, covering legacy Workers, stale responses, invalidated baselines, corrupted patches, option switches, cancelled preparation, and concurrent submissions.

### Runtime, formula, and visual update stages (Chromium Vite fixture)

| Stage | Median ms | P95 ms |
| --- | ---: | ---: |
| `compile:interactive-article` | 1.7000 | 3.3000 |
| `update:runtime-set` | 0.0007 | 0.0020 |
| `plot:3-curves-200-samples` | 0.8750 | 1.3350 |
| `render:final` | 12.5000 | 18.9000 |
| `interaction:update-plot-render` | 27.9000 | 37.2000 |
| `render:footnote-list` | 4.3000 | 8.9000 |
| `locality:100-sections` | 11.6000 | 23.9000 |
| `locality:1-section` | 5.4000 | 8.0000 |
| `locality:unreferenced` | 5.1000 | 9.6000 |
| `visuals:10-tables` | 34.7000 | 44.9000 |
| `visuals:1-table` | 7.5000 | 14.1000 |
| `visuals:unreferenced` | 4.0000 | 6.1000 |
| `charts:4-charts` | 26.5000 | 37.1000 |
| `charts:1-chart` | 9.3000 | 15.2000 |
| `charts:unreferenced` | 2.9000 | 5.3000 |

## 7. Sustained editing memory and current limits

### Sustained editing memory (Node explicit GC)

| Scenario | Count / size | Post-GC retained MiB | After dispose MiB | Steady heap growth MiB | Wall s |
| --- | --- | ---: | ---: | ---: | ---: |
| longEdit | 500 edits | 16.452 | 13.828 | -0.977 | 12.05 |
| longRows | 500 edits | 14.571 | 12.374 | -1.080 | 5.59 |
| cacheEviction | 260 runs | 23.000 | 13.656 | — | 4.68 |
| rapidDocumentReset | 120 resets | 15.624 | 14.497 | — | 1.35 |
| longText | 1,000,000 chars | 14.744 | 14.710 | — | 0.33 |
| manyComponents | 5,000 controls / 352,779 chars | 30.284 | 14.159 | — | 0.95 |
| deepContainers | 1,000 / 1,001 levels | — | 13.813 | — | 0.41 |

### Current limits

- **Cold-start dominant cost**: Module evaluation and React/layout dominate initial browser load; `standard-minimal` saves 219.9 KiB gzip of initial JS and 68.9 ms to two frames relative to `standard-default`.
- **Over-budget rejection**: Upfront node-budget early-exit keeps large node-overflow rejections (`paragraphs-100000`, `formatted-paragraphs-5000`, `article-2000`, `over-budget-list-50000`) at 89–266 ms cold; deep container nesting overflows (`containers-1000`) still scan the tag stack linearly (490.38 ms cold).
- **Very large incremental windows**: On `article-2000` (316K chars), the 3-block `shared-edit` incremental path takes 143.08 ms vs 166.11 ms for a fresh compile; plain-paragraph appends take the 1-block `presentation` route (`paragraphs-5000` 14.78 ms vs 22.48 ms).
- **Deep Worker transfer**: 500-level Markdown transfers directly over native `postMessage` in Chromium 156, while 1000-level nesting hits the call-stack limit; the public scheduler negotiates `flat-v1` flat encoding to avoid stack overflow.
- **Cross-repo stages**: `render` and `cm6` live in the Demo and Editor repositories and are excluded from this engine matrix.

## 8. LCP and inline Base64 image budgets

Measured on `rocky` with bundled Chromium (`PLAYWRIGHT_CHANNEL` unset) on Vite production bundles served over local HTTP at a 1440×1000 viewport: 1 warmup and 9 interleaved fresh-context samples per active pair, nearest-rank P95. Limits come from `src/contracts/limits.ts`: `MAX_LOCAL_DOCUMENT_LENGTH` = 1,000,000 UTF-16 code units of substituted body (each inline raster destination replaced by `rmd-image:<i>`), `MAX_INLINE_IMAGE_BYTES` = 16 MiB decoded per image (inclusive), and `MAX_INLINE_TOTAL_BYTES` = 128 MiB total. Code fences and ordinary links still count toward body length. Blob preview (`inlineImageBlobs: true`) applies on `InlineImagePreview` only when the data URL reaches 65,536 UTF-16 code units and `IntersectionObserver` (`rootMargin: 400px`) brings it near the viewport; below that length the view keeps the data URL.

### Scenario and budget parameters

| Scenario | Source chars | Body code units after substitution | Images / decoded bytes | `inlineImageBlobs` | Expected compile result |
| --- | ---: | ---: | --- | --- | --- |
| `baseline-prose` | 9,168 | 9,168 | 0 / 0.00 MiB | `false` | `ok` |
| `prose-120k-no-images` | 115,316 | 115,316 | 0 / 0.00 MiB | `false` | `ok` |
| `single-32kib-blobs` | 52,906 | 9,203 | 1 / 0.03 MiB | `true` | `ok` |
| `single-256kib-blobs` | 358,742 | 9,203 | 1 / 0.25 MiB | `true` | `ok` |
| `single-256kib-data-url` | 358,742 | 9,203 | 1 / 0.25 MiB | `false` | `ok` |
| `single-1mib-blobs` | 1,407,318 | 9,203 | 1 / 1 MiB | `true` | `ok` |
| `single-1mib-data-url` | 1,407,318 | 9,203 | 1 / 1 MiB | `false` | `ok` |
| `four-256kib-viewport-blobs` | 1,407,444 | 9,288 | 4 / 1 MiB | `true` | `ok` |
| `four-256kib-viewport-data-url` | 1,407,444 | 9,288 | 4 / 1 MiB | `false` | `ok` |
| `hero-1mib-below-fold-data-url` | 2,805,611 | 9,340 | 5 / 2 MiB | `false` | `ok` |
| `hero-1mib-below-fold-blobs` | 2,805,611 | 9,340 | 5 / 2 MiB | `true` | `ok` |
| `over-budget-16mib-guard` | 22,384,296 | 9,201 | 1 / 16.00 MiB | `false` | `local.budget.inlineImage` |

All sources, including the over-budget guard (~22.4 MB Base64), remain below the source ceiling that enables inline-image parsing, so their body lengths after substitution are around 12k UTF-16 code units (well under 1,000,000). Over-budget rejection is therefore caused by the per-image byte budget, not the document character budget.

### Browser LCP, mount, and image decode (31 active pairs)

Primary `lcpMs` is read before any synthetic input after required images satisfy `complete && naturalWidth > 0` (and viewport minimums) and the last LCP entry stays unchanged across three painted frames (`PerformanceObserver` registered with `buffered: true` before document scripts). `compileAndMountMs` measures schedule-to-DOM-commit through the documented mount boundary of each pipeline; `local-reactive` compiles on the main thread via `LocalReactiveDocument` (`progressive: false`) and does not expose `inlineImageBlobs`, so it runs only the `inlineImageBlobs: false` scenarios (omitted pairs are listed in the JSON under `skippedRendererScenarioPairs`). Counts are medians.

| Renderer | Scenario | Compile + mount P50 / P95 ms | Two frames P50 / P95 ms | LCP P50 / P95 ms | Decoded / DOM images | Blob / data URL images |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `worker-prepared` | `baseline-prose` | 340.6 / 383.7 | 581.3 / 643.9 | 604.0 / 664.0 | 0 / 0 | 0 / 0 |
| `worker-prepared` | `prose-120k-no-images` | 442.7 / 459.1 | 702.2 / 743.5 | 720.0 / 768.0 | 0 / 0 | 0 / 0 |
| `worker-prepared` | `single-32kib-blobs` | 375.3 / 414.2 | 648.8 / 684.2 | 680.0 / 728.0 | 1 / 1 | 0 / 1 |
| `worker-prepared` | `single-256kib-blobs` | 411.3 / 473.6 | 679.3 / 752.5 | 720.0 / 804.0 | 1 / 1 | 1 / 0 |
| `worker-prepared` | `single-256kib-data-url` | 407.0 / 465.1 | 651.6 / 735.4 | 684.0 / 764.0 | 1 / 1 | 0 / 1 |
| `worker-prepared` | `single-1mib-blobs` | 409.2 / 443.1 | 699.3 / 748.3 | 752.0 / 800.0 | 1 / 1 | 1 / 0 |
| `worker-prepared` | `single-1mib-data-url` | 411.6 / 458.6 | 726.7 / 761.9 | 780.0 / 812.0 | 1 / 1 | 0 / 1 |
| `worker-prepared` | `four-256kib-viewport-blobs` | 404.3 / 453.4 | 683.7 / 779.4 | 732.0 / 824.0 | 4 / 4 | 4 / 0 |
| `worker-prepared` | `four-256kib-viewport-data-url` | 429.9 / 472.3 | 733.8 / 764.9 | 772.0 / 816.0 | 4 / 4 | 0 / 4 |
| `worker-prepared` | `hero-1mib-below-fold-data-url` | 446.3 / 454.3 | 795.4 / 844.2 | 840.0 / 888.0 | 1 / 5 | 0 / 5 |
| `worker-prepared` | `hero-1mib-below-fold-blobs` | 428.2 / 469.2 | 745.0 / 775.0 | 804.0 / 860.0 | 1 / 1 | 1 / 0 |
| `worker-prepared` | `over-budget-16mib-guard` | 408.6 / 460.1 | 879.0 / 889.7 | 888.0 / 900.0 | 0 / 0 | 0 / 0 |
| `worker-render` | `baseline-prose` | 338.7 / 359.6 | 798.5 / 862.1 | 824.0 / 884.0 | 0 / 0 | 0 / 0 |
| `worker-render` | `prose-120k-no-images` | 451.3 / 504.0 | 921.9 / 1013.7 | 940.0 / 1036.0 | 0 / 0 | 0 / 0 |
| `worker-render` | `single-32kib-blobs` | 383.5 / 460.8 | 835.9 / 922.3 | 864.0 / 952.0 | 1 / 1 | 0 / 1 |
| `worker-render` | `single-256kib-blobs` | 388.5 / 427.9 | 887.5 / 937.2 | 944.0 / 980.0 | 1 / 1 | 1 / 0 |
| `worker-render` | `single-256kib-data-url` | 403.4 / 417.5 | 857.7 / 920.6 | 884.0 / 952.0 | 1 / 1 | 0 / 1 |
| `worker-render` | `single-1mib-blobs` | 399.5 / 458.6 | 872.4 / 963.4 | 924.0 / 1020.0 | 1 / 1 | 1 / 0 |
| `worker-render` | `single-1mib-data-url` | 415.1 / 464.4 | 916.0 / 993.6 | 964.0 / 1040.0 | 1 / 1 | 0 / 1 |
| `worker-render` | `four-256kib-viewport-blobs` | 410.3 / 435.3 | 906.0 / 982.4 | 956.0 / 1052.0 | 4 / 4 | 4 / 0 |
| `worker-render` | `four-256kib-viewport-data-url` | 437.7 / 521.8 | 940.6 / 1091.9 | 988.0 / 1140.0 | 4 / 4 | 0 / 4 |
| `worker-render` | `hero-1mib-below-fold-data-url` | 462.0 / 474.9 | 975.6 / 1063.5 | 1024.0 / 1116.0 | 1 / 5 | 0 / 5 |
| `worker-render` | `hero-1mib-below-fold-blobs` | 447.6 / 500.3 | 943.3 / 1041.7 | 996.0 / 1096.0 | 1 / 1 | 1 / 0 |
| `worker-render` | `over-budget-16mib-guard` | 416.0 / 488.7 | 1047.8 / 1160.5 | 1060.0 / 1164.0 | 0 / 0 | 0 / 0 |
| `local-reactive` | `baseline-prose` | 114.5 / 132.1 | 689.9 / 740.7 | 716.0 / 768.0 | 0 / 0 | 0 / 0 |
| `local-reactive` | `prose-120k-no-images` | 148.3 / 175.2 | 714.9 / 816.0 | 736.0 / 836.0 | 0 / 0 | 0 / 0 |
| `local-reactive` | `single-256kib-data-url` | 201.3 / 229.8 | 743.2 / 807.7 | 776.0 / 856.0 | 1 / 1 | 0 / 1 |
| `local-reactive` | `single-1mib-data-url` | 215.0 / 255.1 | 804.6 / 852.3 | 856.0 / 912.0 | 1 / 1 | 0 / 1 |
| `local-reactive` | `four-256kib-viewport-data-url` | 231.3 / 261.3 | 840.8 / 929.9 | 884.0 / 980.0 | 4 / 4 | 0 / 4 |
| `local-reactive` | `hero-1mib-below-fold-data-url` | 254.2 / 283.8 | 844.4 / 966.8 | 896.0 / 1016.0 | 1 / 5 | 0 / 5 |
| `local-reactive` | `over-budget-16mib-guard` | 176.8 / 211.4 | 893.1 / 975.1 | 908.0 / 988.0 | 0 / 0 | 0 / 0 |

### Warm prose edit, Worker wire traffic, and image retention

A warm edit inserts a fixed marker at a paragraph boundary far from image spans. Worker wire sizes are UTF-8 `JSON.stringify` proxies computed after timing completes (never serializing inside the timed window). The last four columns are: warm-edit request JSON KiB (median), initial response JSON KiB (median), source UTF-16 characters sent on the warm-edit wire (request / response document source), and images before the edit offset retaining both DOM node and `src` (retained / before-edit count).

| Renderer | Scenario | Edit to DOM P50 / P95 ms | Edit Worker round-trip P50 ms | Edit req KiB | Init resp KiB | Edit wire chars (req / resp) | Pre-edit DOM+src retained |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `worker-prepared` | `baseline-prose` | 67.3 / 81.8 | 37.7 | 0.3 | 49.3 | 0 / 0 | 0 / 0 |
| `worker-prepared` | `prose-120k-no-images` | 192.2 / 219.6 | 118.5 | 0.3 | 492.4 | 0 / 0 | 0 / 0 |
| `worker-prepared` | `single-32kib-blobs` | 65.8 / 71.0 | 47.8 | 0.3 | 92.9 | 0 / 0 | 1 / 1 |
| `worker-prepared` | `single-256kib-blobs` | 77.1 / 83.3 | 60.1 | 0.3 | 41.7 | 0 / 0 | 1 / 1 |
| `worker-prepared` | `single-256kib-data-url` | 71.3 / 86.3 | 54.2 | 0.3 | 41.7 | 0 / 0 | 1 / 1 |
| `worker-prepared` | `single-1mib-blobs` | 81.2 / 105.9 | 65.4 | 0.3 | 42.3 | 0 / 0 | 1 / 1 |
| `worker-prepared` | `single-1mib-data-url` | 78.3 / 100.9 | 58.5 | 0.3 | 42.3 | 0 / 0 | 1 / 1 |
| `worker-prepared` | `four-256kib-viewport-blobs` | 73.6 / 92.7 | 59.0 | 0.3 | 43.1 | 0 / 0 | 4 / 4 |
| `worker-prepared` | `four-256kib-viewport-data-url` | 82.3 / 91.2 | 62.4 | 0.3 | 43.1 | 0 / 0 | 4 / 4 |
| `worker-prepared` | `hero-1mib-below-fold-data-url` | 100.6 / 110.5 | 72.3 | 0.3 | 43.5 | 0 / 0 | 1 / 1 |
| `worker-prepared` | `hero-1mib-below-fold-blobs` | 108.6 / 119.7 | 83.3 | 0.3 | 43.5 | 0 / 0 | 1 / 1 |
| `worker-render` | `baseline-prose` | 63.8 / 74.3 | 36.5 | 0.3 | 49.3 | 0 / 0 | 0 / 0 |
| `worker-render` | `prose-120k-no-images` | 193.7 / 219.6 | 116.2 | 0.3 | 492.4 | 0 / 0 | 0 / 0 |
| `worker-render` | `single-32kib-blobs` | 70.9 / 78.9 | 47.0 | 0.3 | 92.9 | 0 / 0 | 1 / 1 |
| `worker-render` | `single-256kib-blobs` | 71.0 / 85.9 | 55.4 | 0.3 | 41.7 | 0 / 0 | 1 / 1 |
| `worker-render` | `single-256kib-data-url` | 76.9 / 84.1 | 60.6 | 0.3 | 41.7 | 0 / 0 | 1 / 1 |
| `worker-render` | `single-1mib-blobs` | 78.1 / 89.3 | 62.8 | 0.3 | 42.3 | 0 / 0 | 1 / 1 |
| `worker-render` | `single-1mib-data-url` | 76.0 / 88.9 | 61.2 | 0.3 | 42.3 | 0 / 0 | 1 / 1 |
| `worker-render` | `four-256kib-viewport-blobs` | 74.7 / 84.5 | 61.4 | 0.3 | 43.1 | 0 / 0 | 4 / 4 |
| `worker-render` | `four-256kib-viewport-data-url` | 76.1 / 106.4 | 60.9 | 0.3 | 43.1 | 0 / 0 | 4 / 4 |
| `worker-render` | `hero-1mib-below-fold-data-url` | 110.9 / 120.7 | 79.9 | 0.3 | 43.5 | 0 / 0 | 1 / 1 |
| `worker-render` | `hero-1mib-below-fold-blobs` | 108.0 / 113.5 | 82.2 | 0.3 | 43.5 | 0 / 0 | 1 / 1 |
| `local-reactive` | `baseline-prose` | 37.9 / 56.0 | — | 0.0 | 0.0 | 0 / 0 | 0 / 0 |
| `local-reactive` | `prose-120k-no-images` | 49.7 / 56.4 | — | 0.0 | 0.0 | 0 / 0 | 0 / 0 |
| `local-reactive` | `single-256kib-data-url` | 70.2 / 80.9 | — | 0.0 | 0.0 | 0 / 0 | 1 / 1 |
| `local-reactive` | `single-1mib-data-url` | 56.3 / 65.8 | — | 0.0 | 0.0 | 0 / 0 | 1 / 1 |
| `local-reactive` | `four-256kib-viewport-data-url` | 63.6 / 72.3 | — | 0.0 | 0.0 | 0 / 0 | 4 / 4 |
| `local-reactive` | `hero-1mib-below-fold-data-url` | 79.9 / 89.1 | — | 0.0 | 0.0 | 0 / 0 | 1 / 1 |

Warm edits negotiate `patch-v1`: requests carry `{from, to, insert}` edits with zero source characters on the wire, and responses carry source patches instead of the Base64 payload. Initial full loads above 100,000 source characters negotiate `reuseSource` and omit `document.source` from Worker responses (`sourceOmitted`). Images located before the edit offset keep their `node.id` and exact DOM `<img>` node and `src`; images after the edit offset can receive shifted sequential `node.id` values on full-recompile image sessions (reported per scenario in `perImageRetention` and `allAltsNodeAndSrcRetainedCount` in the JSON).

### Node compilation and IR size by scenario (backend `v3`)

| Scenario | Cold compile ms | Session first ms | Warm edit median / P95 ms | Edit route | IR nodes JSON KiB | Peak RSS MiB |
| --- | ---: | ---: | ---: | --- | ---: | ---: |
| `baseline-prose` | 43.73 | 9.78 | 1.24 / 1.63 | `presentation` | 33.24 | 355.78 |
| `prose-120k-no-images` | 62.01 | 57.67 | 6.52 / 23.89 | `presentation` | 429.23 | 354.55 |
| `single-32kib-blobs` | 119.30 | 33.81 | 0.96 / 1.21 | `presentation` | 34.12 | 324.38 |
| `single-256kib-blobs` | 116.42 | 38.65 | 16.20 / 21.53 | `rust-index` | 34.72 | 353.70 |
| `single-256kib-data-url` | 114.06 | 52.68 | 17.96 / 25.24 | `rust-index` | 34.72 | 331.57 |
| `single-1mib-blobs` | 111.43 | 60.56 | 19.44 / 28.66 | `js` | 35.33 | 331.41 |
| `single-1mib-data-url` | 129.14 | 69.59 | 16.53 / 24.83 | `js` | 35.33 | 331.86 |
| `four-256kib-viewport-blobs` | 125.97 | 65.42 | 16.48 / 33.10 | `js` | 36.04 | 304.26 |
| `four-256kib-viewport-data-url` | 126.03 | 60.52 | 20.33 / 27.05 | `js` | 36.04 | 352.07 |
| `hero-1mib-below-fold-data-url` | 127.72 | 49.52 | 19.28 / 35.72 | `js` | 36.37 | 326.17 |
| `hero-1mib-below-fold-blobs` | 130.02 | 74.85 | 19.30 / 28.82 | `js` | 36.37 | 316.01 |
| `over-budget-16mib-guard` | 196.64 | 128.38 | 71.30 / 109.23 | `js` | 0.00 | 446.68 |

Compact IR excludes Base64 image bodies (`inlineImageRange` locates slices in the original source), so IR JSON stays compact even when raw source carries megabytes of Base64 characters.

### Renderer bundle sizes

| Renderer | Initial JS gzip KiB | Initial CSS gzip KiB | Non-initial JS gzip KiB | Worker JS gzip KiB |
| --- | ---: | ---: | ---: | ---: |
| `worker-prepared` | 247.44 | 292.90 | 1854.10 | — |
| `worker-render` | 592.75 | 292.90 | 1486.12 | — |
| `local-reactive` | 812.03 | 292.90 | 1254.20 | — |

### Budget boundary checks

- All budget checks in `budgetChecks` passed (`perImageExact16MiB`, `base64DestinationVsCodeFence`, `perImage16MiBPlusOneByte`): exactly 16,777,216 decoded bytes (16 MiB) compiles `ok`; +1 byte fails with `local.budget.inlineImage`.
- Image-destination Base64 compiles `ok` even above 1,000,000 raw source characters, whereas the identical byte payload inside a code fence fails with `local.budget.document`.
- The over-budget guard scenario renders zero `<img>` elements after budget rejection and still records a positive LCP from its diagnostic/fallback text.


## 9. Reproduction and optimization history

### Reproduction commands (Linux / Rocky)

```bash
npm run build
node scripts/benchmark-assemblies-browser.mjs --samples 9 --sections 60 --output artifacts/rocky/assemblies-browser.json
node scripts/benchmark-real-long-docs.mjs --docs-dir ../test_docs --samples 7 --output artifacts/rocky/real-long-docs.json
node scripts/benchmark-performance-overview.mjs --skip=render,cm6 --output=artifacts/rocky/overview
PLAYWRIGHT_CHANNEL='' node scripts/benchmark-lcp-base64.mjs --samples 9 --output artifacts/rocky/lcp-base64.json
```

### Optimization milestones

| Round | Primary changes | Condensed historical summaries |
| --- | --- | --- |
| 2026-10-29 (0.9 / `4a8f1ea`) | Block-level incremental sessions, row-reuse patches, CM6 viewport editor, explicit-stack deep traversal, `flat-v1` transport | [overview-10-29](../../benchmarks/performance-overview-2026-10-29.json), [dynamic-depth](../../benchmarks/dynamic-depth-2026-10-29.json) |
| 2026-11-20 / 2026-12-06 (0.10 / `e50fb09`) | Same-source default snapshot cache, isolated prose fast path, single-binding write validation with lazy frozen snapshots, incremental control-label edits | [overview-11-20](../../benchmarks/performance-overview-2026-11-20.json), [overview-12-06](../../benchmarks/performance-overview-2026-12-06.json), [cold-runtime](../../benchmarks/performance-cold-runtime-2026-12-06.json), [control-edits](../../benchmarks/performance-control-edits-2026-12-06.json) |
| 2026-12-13 / 2026-12-17 (0.11.0–0.11.2 / `5fb5cbd`) | Checkpoint compiler and Rust/Wasm Compiler V3 as default (see [Compiler V3](compiler-v3-en.md)), retained Worker subtrees, deferred chart layout | [overview-12-17](../../benchmarks/performance-overview-2026-12-17.json) |
| 2026-12-20 (0.12.0 candidate / Rocky baseline) | Pluggable Lite capabilities, streamlined `Standard (minimal)`, narrowed V3 `nativeHtml` guard, upfront node-budget early-exit, unified Rocky Linux benchmark baseline | [assemblies-12-20](../../benchmarks/performance-assemblies-2026-12-20.json), [real-long-docs-12-20](../../benchmarks/performance-real-long-docs-2026-12-20.json), [overview-12-20](../../benchmarks/performance-overview-2026-12-20.json) |
| 2026-12-22 (0.12.0 / `624f716` / Rocky baseline) | Compiler V3 HTML Islands emitter and React renderer, deferred code and math highlighting, trimmed initial styles and progressive rendering updates, Worker transport optimizations | [assemblies-12-22](../../benchmarks/performance-assemblies-2026-12-22.json), [real-long-docs-12-22](../../benchmarks/performance-real-long-docs-2026-12-22.json), [overview-12-22](../../benchmarks/performance-overview-2026-12-22.json) |
| 2026-12-25 (`0.12.2` / `dc67f3d` / Rocky baseline) | Inline Base64 image budget isolation and source reuse, LCP measurement and IR-prepared Worker rendering, PDF/print parity, capabilities manifest and CLI | [assemblies-12-25](../../benchmarks/performance-assemblies-2026-12-25.json), [real-long-docs-12-25](../../benchmarks/performance-real-long-docs-2026-12-25.json), [overview-12-25](../../benchmarks/performance-overview-2026-12-25.json), [lcp-base64-12-25](../../benchmarks/performance-lcp-base64-2026-12-25.json) |
