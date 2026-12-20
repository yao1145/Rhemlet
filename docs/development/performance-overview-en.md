# Performance overview

**English** · [中文](performance-overview-ch.md)

This document records the current ReactiveMD performance baseline from the 2026-12-20 run on a uniform Linux server, covering cross-assembly browser cold start, three real long documents (Compiler V3), 45 compiler stress cases, 24 block-edit types, Worker transport, runtime updates, and sustained editing memory. Historical Windows summaries remain in `benchmarks/` and are referenced in the milestone table at the end.

## 1. Measurement environment and methodology

Starting 2026-12-20, the performance matrix runs serially on a dedicated Linux server (`rocky`) to reduce desktop background variance.

- **Environment**: Rocky Linux x64, Intel Xeon Processor (Skylake, IBRS), 4 vCPUs, 3.6 GiB RAM, Node v22.23.5, headless Chromium 156.0.8078.4, 1440×1000 viewport.
- **Build under test**: the `reactive-md 0.12.0` candidate (recorded in the raw summaries under the pre-release package version `0.11.3`), including pluggable Lite capabilities, streamlined `Standard (minimal)`, the narrowed V3 `nativeHtml` guard, and upfront node-budget early-exit.
- **Condensed summaries**: [cross-assembly cold start](../../benchmarks/performance-assemblies-2026-12-20.json), [real long documents V3](../../benchmarks/performance-real-long-docs-2026-12-20.json), and [10-stage full matrix](../../benchmarks/performance-overview-2026-12-20.json).
- **Methodology**: Node stress cases run in isolated child processes (1 GiB old-space cap). Default counts are 3 warmups / 15 samples; browser Worker uses 2 warmups / 5 samples; cross-assembly cold start uses 1 warmup / 9 interleaved fresh contexts; real long documents use 1 warmup / 7 fresh contexts. P95 uses nearest rank. Default `compileLocal(source)` caches the latest default-assembly snapshot and returns an independent plain copy on identical source, so "First ms" measures cold compilation in a fresh process while "Steady median" measures repeated calls; `-raised` cases pass explicit limits and recompile every call. RSS is the process high-water mark; post-GC heap is retained heap. Single-core throughput on this server is lower than the earlier Windows desktop, so absolute timings are not directly compared across machines.

## 2. Cross-assembly browser cold start

Library production bundle sizes (`npm run test:lite-size`, React externalized, Vite minified): `reactive-md/lite` **261.56 KiB** gzip, `reactive-md/lite/compiler` **200.82 KiB** gzip, and `reactive-md/react/minimal` **517.14 KiB** gzip.

Full application Vite production bundles (including React and ReactDOM) served over local HTTP into fresh Chromium contexts (60-section article, 9 interleaved rounds; `lite-empty` uses a component-free reactive document, while the other four use the same document with `<panel>`, `<slider>`, `<number>`, `<toggle>`, GFM tables, KaTeX math, and code fences):

| Assembly | Initial JS gzip (KiB) | Initial CSS gzip (KiB) | Route | Module ready P50 (ms) | Compile + mount P50 (ms) | Mount P50 / P95 (ms) | Two frames P50 / P95 (ms) | First interaction P50 (ms) |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| `lite-empty` | 327.99 | 284.88 | `js` | 207.1 | 177.2 | 381.3 / 450.0 | 409.0 / 461.1 | — |
| `lite-minimal-js` | 583.75 | 284.88 | `js` | 382.4 | 356.5 | 735.0 / 886.4 | 798.1 / 943.0 | 60.3 |
| `lite-minimal-v3` (no `html`) | 632.78 | 284.88 | `rust-blocks` | 389.6 | 358.1 | 731.6 / 818.3 | 795.7 / 881.8 | 57.4 |
| `standard-minimal` | 583.08 | 284.88 | `js` | 382.3 | 348.8 | 737.8 / 773.2 | 804.1 / 876.0 | 49.1 |
| `standard-default` | 776.37 | 292.00 | `auto` | 482.7 | 370.8 | 853.7 / 918.5 | 926.9 / 985.3 | 55.0 |

`standard-minimal` matches manually composed `lite-minimal-js` in bundle size and end-to-end latency, saving **193.3 KiB gzip** of initial JS and **122.8 ms (-13.2%)** to two frames compared with `standard-default`. `lite-minimal-v3` stays on `rust-blocks` without the `html` (`parse5`) plugin.

## 3. Real long documents (Compiler V3)

Measured on the three real long documents in `test_docs/` with `backend: 'v3'` across isolated Node processes and fresh production browser contexts (`progressive` mounting enabled, 7 samples):

| Document | Bytes / UTF-16 chars | Node cold / session first (ms) | Node warm edit P50 / P95 (ms) | Route / edit route | Node peak RSS (MiB) | Browser first DOM P50 (ms) | Browser full DOM P50 / P95 (ms) | Browser two frames P50 / P95 (ms) | First interaction P50 (ms) |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| `Long doc.reactive.md` | 803 KB / 273,631 | 36.8 / 19.7 | 3.7 / 9.8 | `rust-blocks` / `shared-edit` | 190.3 | 94.4 | 187.1 / 219.3 | 210.8 / 238.0 | — |
| `Long md.reactive.md` | 238 KB / 164,774 | 63.7 / 150.0 | 18.5 / 31.5 | `rust-blocks` / `presentation` | 214.0 | 172.3 | 515.7 / 532.7 | 595.4 / 609.7 | — |
| `Multi conponents.reactive.md` | 108 KB / 49,840 | 190.2 / 102.9 | 4.2 / 12.9 | `rust-blocks` / `presentation` | 196.9 | 270.3 | 573.3 / 595.6 | 757.2 / 789.1 | 32.6 |

## 4. Full compilation and extreme inputs (45 cases)

Public `compileLocal()` path (default node budget 10,000; `-raised` cases use 250,000):

| Case ID | Chars | Result / nodes | First ms | Steady median / P95 ms | First peak RSS MiB |
| --- | ---: | --- | ---: | ---: | ---: |
| plain-10000 | 10000 | ok / 2 | 12.14 | 0.02 / 0.05 | 75.00 |
| plain-100000 | 100000 | ok / 2 | 16.45 | 0.02 / 0.06 | 73.55 |
| plain-500000 | 500000 | ok / 2 | 31.50 | 0.03 / 0.07 | 79.21 |
| plain-1000000 | 1000000 | ok / 2 | 36.35 | 0.02 / 0.16 | 79.82 |
| plain-1000001 | 1000001 | local.budget.document | 10.95 | 0.35 / 0.95 | 74.49 |
| article-10 | 1598 | ok / 161 | 54.57 | 0.62 / 0.71 | 75.09 |
| article-100 | 15550 | ok / 1601 | 60.46 | 3.24 / 5.03 | 76.85 |
| article-600 | 94050 | ok / 9601 | 225.62 | 21.46 / 34.14 | 93.33 |
| article-2000 | 315852 | local.budget.nodes | 235.56 | 95.07 / 141.04 | 115.84 |
| article-2000-raised | 315852 | ok / 32001 | 364.88 | 160.16 / 228.91 | 118.18 |
| controls-1000 | 68779 | ok / 1000 | 54.00 | 7.52 / 9.08 | 80.34 |
| controls-5000 | 352779 | ok / 5000 | 713.44 | 57.86 / 80.81 | 130.36 |
| controls-10000 | 707779 | ok / 10000 | 1297.08 | 122.24 / 159.83 | 158.32 |
| controls-10001 | 707852 | local.budget.nodes | 145.75 | 77.88 / 100.62 | 95.02 |
| controls-12000 | 853779 | local.budget.nodes | 202.67 | 89.64 / 118.87 | 94.38 |
| controls-10000-raised | 707779 | ok / 10000 | 1071.74 | 668.72 / 765.05 | 147.74 |
| controls-12000-raised | 853779 | ok / 12000 | 1354.99 | 873.75 / 946.92 | 160.72 |
| shared-controls-5000 | 270000 | ok / 5000 | 418.79 | 19.52 / 25.14 | 118.21 |
| conflicting-controls-5000 | 329999 | local.initial.duplicate-peers | 425.06 | 165.82 / 197.88 | 119.58 |
| expressions-1000 | 21960 | ok / 4001 | 56.96 | 8.37 / 18.00 | 79.87 |
| expressions-5000 | 113960 | local.budget.nodes | 148.99 | 38.30 / 64.39 | 98.34 |
| expressions-5000-raised | 113960 | ok / 20001 | 329.34 | 134.34 / 176.01 | 117.02 |
| paragraphs-1000 | 6000 | ok / 2000 | 26.43 | 3.48 / 5.11 | 79.46 |
| paragraphs-5000 | 30000 | ok / 10000 | 91.65 | 20.32 / 31.77 | 85.82 |
| paragraphs-10000 | 60000 | local.budget.nodes | 78.52 | 17.58 / 35.45 | 89.06 |
| paragraphs-20000 | 120000 | local.budget.nodes | 125.66 | 30.03 / 45.80 | 85.50 |
| paragraphs-100000 | 600000 | local.budget.nodes | 104.06 | 35.09 / 50.84 | 87.49 |
| paragraphs-100000-raised | 600000 | ok / 200000 | 1285.48 | 929.30 / 1237.80 | 242.86 |
| formatted-paragraphs-5000 | 285000 | local.budget.nodes | 166.65 | 87.28 / 110.86 | 102.67 |
| formatted-paragraphs-5000-raised | 285000 | ok / 40000 | 251.09 | 102.17 / 150.35 | 107.58 |
| containers-50 | 956 | ok / 52 | 34.13 | 0.44 / 0.91 | 73.24 |
| containers-100 | 1906 | ok / 102 | 42.96 | 1.43 / 1.91 | 76.78 |
| containers-101 | 1925 | local.budget.nesting | 134.08 | 35.52 / 61.54 | 84.38 |
| containers-1000 | 19006 | local.budget.nesting | 648.98 | 272.93 / 332.82 | 113.70 |
| unclosed-1000 | 9004 | local.budget.nesting | 363.13 | 168.15 / 197.53 | 92.04 |
| markdown-depth-100 | 204 | ok / 102 | 65.56 | 0.70 / 0.88 | 76.66 |
| markdown-depth-500 | 1004 | ok / 502 | 94.69 | 1.06 / 1.84 | 81.97 |
| markdown-depth-1000 | 2004 | ok / 1002 | 164.68 | 1.58 / 3.97 | 87.54 |
| markdown-depth-1500 | 3004 | local.budget.markdown-depth | 74.30 | 12.06 / 16.09 | 83.35 |
| markdown-depth-2000 | 4004 | local.budget.markdown-depth | 102.85 | 17.98 / 36.36 | 84.48 |
| markdown-depth-5000 | 10004 | local.budget.markdown-depth | 171.55 | 27.23 / 40.71 | 95.54 |
| math-1000 | 16000 | ok / 2000 | 70.44 | 4.04 / 10.42 | 79.25 |
| table-1000 | 28910 | ok / 5008 | 118.00 | 11.15 / 14.59 | 90.79 |
| computed-chain-1000 | 45839 | ok / 3 | 167.89 | 3.62 / 4.74 | 88.00 |
| computed-chain-5000 | 237839 | ok / 3 | 555.80 | 15.20 / 20.47 | 123.73 |

## 5. Long-document incremental editing and parser pipeline

### Long-document block-type edits (24 cases)

Each target block sits in the middle of 1,000 ordinary paragraphs, measured in isolated processes with alternating full and session runs (including public snapshot assembly):

| Target block | Single block ms | Full doc ms | Session median / P95 ms | Final mode | Reused blocks |
| --- | ---: | ---: | ---: | --- | ---: |
| Plain paragraph (~512 chars) | 0.66 | 7.33 | 4.73 / 11.88 | incremental | 1998 |
| Plain paragraph (~8 Ki chars) | 0.67 | 6.24 | 4.22 / 7.58 | incremental | 1998 |
| Formatted paragraph (~512 chars) | 1.52 | 8.50 | 12.78 / 31.57 | incremental | 1998 |
| Level-2 heading (~80 chars) | 0.37 | 7.89 | 4.29 / 9.79 | incremental | 2000 |
| Bullet list (20 items) | 1.45 | 9.19 | 6.17 / 11.19 | incremental | 1998 |
| Bullet list (100 items) | 3.29 | 12.20 | 9.90 / 30.86 | incremental | 1998 |
| Ordered list (20 items) | 2.60 | 9.87 | 5.63 / 9.67 | incremental | 1998 |
| Markdown table (20×4) | 1.38 | 10.97 | 13.49 / 37.28 | incremental | 2000 |
| Markdown table (100×4) | 4.28 | 10.70 | 13.11 / 29.99 | incremental | 2000 |
| Markdown table (200×4) | 7.34 | 14.04 | 15.54 / 19.88 | incremental | 2000 |
| Blockquote (10 paragraphs) | 6.59 | 11.09 | 11.17 / 22.55 | incremental | 1000 |
| Fenced code (60 lines) | 0.41 | 6.96 | 4.40 / 11.91 | incremental | 1998 |
| Fenced code (300 lines) | 0.94 | 8.33 | 5.22 / 21.28 | incremental | 1998 |
| Indented code (60 lines) | 0.38 | 8.30 | 15.94 / 46.84 | full | 0 |
| Display math (20 items) | 7.17 | 13.14 | 14.83 / 25.24 | incremental | 1998 |
| Display math (80 items) | 22.89 | 20.97 | 22.44 / 32.90 | incremental | 1998 |
| Expression paragraph (20 interpolations) | 1.92 | 11.87 | 9.41 / 26.04 | incremental | 2000 |
| Slider initial value edit | 0.82 | 9.67 | 10.31 / 30.30 | incremental | 1998 |
| Panel body (50 paragraphs) | 2.51 | 12.10 | 4.86 / 12.28 | incremental | 2000 |
| ReactiveMD table (20×4) | 2.92 | 12.28 | 4.50 / 6.75 | incremental | 2000 |
| Bar chart data (20 rows) | 4.61 | 15.16 | 15.38 / 29.15 | incremental | 2000 |
| Plot formula (1 curve) | 2.45 | 11.76 | 11.88 / 27.21 | incremental | 2000 |
| Diagram node body (20 nodes) | 1.66 | 9.56 | 14.99 / 21.58 | incremental | 1998 |
| Fence delimiter edit (60 lines) | 0.34 | 8.27 | 4.98 / 13.72 | incremental | 1998 |

### Full vs incremental session comparison

| Document | Full median ms | Session median ms | Initial session ms | Compiled / reused blocks | Route |
| --- | ---: | ---: | ---: | ---: | --- |
| paragraphs-5000 | 29.87 | 20.04 | 129.60 | 1 / 9998 | `presentation` |
| formatted-paragraphs-1000 | 35.13 | 15.68 | 76.90 | 3 / 1996 | `shared-edit` |
| article-600 | 61.08 | 49.92 | 183.06 | 3 / 3598 | `shared-edit` |
| article-2000 | 148.96 | 182.61 | 293.24 | 3 / 11998 | `shared-edit` |

### Mixed parsing, pure-block scaling, and context recovery

| Mixed parser case | Median / P95 ms | Peak RSS MiB | Pure-block case | Median / P95 ms | Peak RSS MiB |
| --- | ---: | ---: | --- | ---: | ---: |
| ordinary-1000 | 3.95 / 4.52 | 91.18 | bullet-100 | 5.71 / 8.88 | 85.22 |
| mixed-80 | 9.46 / 16.52 | 105.85 | bullet-500 | 11.98 / 27.06 | 113.78 |
| table-1000 | 18.95 / 34.28 | 122.02 | bullet-1500 | 37.66 / 73.21 | 138.26 |
| component-table-500 | 9.99 / 15.03 | 92.74 | table-100 | 4.69 / 12.51 | 88.99 |
| component-dynamic-table-500 | 6.04 / 14.62 | 92.65 | table-500 | 14.29 / 28.16 | 123.06 |
| controls-5000 | 54.35 / 98.05 | 144.32 | table-1000 | 31.89 / 57.14 | 135.61 |
| indented-line-16000 | 0.04 / 0.06 | 76.20 | component-table-100 | 7.98 / 22.05 | 91.11 |
| indented-line-64000 | 0.04 / 0.06 | 78.94 | component-table-500 | 19.85 / 40.77 | 125.34 |
| indented-line-256000 | 0.04 / 0.06 | 80.07 | — | — | — |
| over-budget-list-50000 | 25.99 / 29.88 | 106.90 | — | — | — |

After 200 consecutive component-context edits followed by a prose edit: context-edit median / P95 is **8.55 / 17.93 ms** (max 1 recompiled block), and prose recovery takes **12.34 ms** (1 block compiled, 2,002 blocks reused).

## 6. Worker transport, row patches, and runtime stages

### Row-level reuse and patch cost (Node Worker handler)

| Case | Worker median ms | Compile ms | Encode ms | Clone ms | Patch apply ms | Response B | Shared nodes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| list-equal | 29.67 | 20.00 | 8.00 | 0.09 | 2.57 | 907 | 6001 |
| list-shift | 14.71 | 10.00 | 5.00 | 0.75 | 3.08 | 24184 | 3005 |
| table-equal | 12.77 | 6.00 | 6.00 | 0.09 | 0.97 | 890 | 3508 |
| table-shift | 10.74 | 6.00 | 4.00 | 0.47 | 1.47 | 12693 | 1761 |
| dynamic-list-equal | 46.28 | 30.00 | 17.00 | 0.14 | 3.17 | 957 | 8002 |
| dynamic-list-shift | 51.58 | 37.00 | 14.00 | 0.88 | 4.93 | 24283 | 4007 |
| dynamic-table-equal | 14.97 | 9.00 | 5.00 | 0.10 | 1.03 | 950 | 3509 |
| dynamic-table-shift | 16.63 | 9.00 | 5.00 | 0.45 | 1.53 | 12759 | 1762 |
| paragraphs-equal | 0.63 | 0.00 | 0.00 | 0.06 | 0.54 | 887 | 1602 |
| paragraphs-shift | 2.04 | 1.00 | 1.00 | 0.62 | 0.86 | 19269 | 802 |
| list-rewrite | 53.86 | 9.00 | 45.00 | 6.42 | 10.65 | 203342 | 3004 |

### Real browser module Worker

| Case | Worker median / P95 ms | Round-trip median / P95 ms | Outcome |
| --- | ---: | ---: | --- |
| article-100 | 2.10 / 3.60 | 9.80 / 16.70 | ok |
| article-600 | 19.20 / 24.70 | 75.50 / 77.00 | ok |
| controls-1000 | 6.10 / 7.90 | 17.80 / 22.20 | ok |
| controls-5000 | 42.70 / 50.10 | 132.10 / 143.00 | ok |
| controls-10000 | 79.70 / 104.10 | 233.10 / 268.60 | ok |
| paragraphs-5000 | 21.00 / 23.50 | 57.80 / 65.50 | ok |
| plain-1000000 | 0.60 / 1.10 | 40.00 / 44.90 | ok |
| markdown-depth-500 | 1.60 / 2.40 | 4.70 / 6.70 | ok |
| markdown-depth-1000 | — | — | `RangeError` (native `postMessage` stack limit) |
| markdown-depth-2000 | 14.40 / 17.00 | 14.60 / 17.20 | `local.budget.markdown-depth` |

Protocol recovery checks (`protocol`) all passed, covering legacy Workers, stale responses, invalidated baselines, corrupted patches, option switches, cancelled preparation, and concurrent submissions.

### Runtime, formula, and visual update stages (Chromium Vite fixture)

| Stage | Median ms | P95 ms |
| --- | ---: | ---: |
| compile:interactive-article | 2.1000 | 3.3000 |
| update:runtime-set | 0.0006 | 0.0016 |
| plot:3-curves-200-samples | 0.8450 | 1.5600 |
| render:final | 14.1000 | 24.8000 |
| interaction:update-plot-render | 29.3000 | 36.3000 |
| render:footnote-list | 4.2000 | 5.9000 |
| locality:100-sections | 12.6000 | 15.3000 |
| locality:1-section | 5.4000 | 10.4000 |
| locality:unreferenced | 5.1000 | 7.7000 |
| visuals:10-tables | 36.1000 | 64.5000 |
| visuals:1-table | 7.7000 | 14.5000 |
| visuals:unreferenced | 4.4000 | 8.5000 |
| charts:4-charts | 27.8000 | 39.4000 |
| charts:1-chart | 8.9000 | 15.2000 |
| charts:unreferenced | 3.0000 | 3.9000 |

## 7. Sustained editing memory and current limits

### Sustained editing memory (Node explicit GC)

| Scenario | Count / size | Post-GC retained MiB | After dispose MiB | Steady heap growth MiB | Wall s |
| --- | --- | ---: | ---: | ---: | ---: |
| longEdit | 500 edits | 16.304 | 13.685 | -0.923 | 11.63 |
| longRows | 500 edits | 14.446 | 12.252 | -1.013 | 5.52 |
| cacheEviction | 260 runs | 22.862 | 13.521 | — | 4.49 |
| rapidDocumentReset | 120 resets | 15.403 | 14.299 | — | 1.15 |
| longText | 1,000,000 chars | 14.548 | 14.522 | — | 0.29 |
| manyComponents | 5,000 controls / 352,779 chars | 30.095 | 13.974 | — | 0.97 |
| deepContainers | 1,000 / 1,001 levels | — | 13.692 | — | 0.42 |

### Current limits

- **Cold-start dominant cost**: Module evaluation and React/layout dominate initial browser load; `standard-minimal` saves 193.3 KiB gzip of initial JS and 122.8 ms to two frames relative to `standard-default`.
- **Over-budget rejection**: Upfront node-budget early-exit brings large node-overflow rejections (`paragraphs-100000`, `formatted-paragraphs-5000`, `article-2000`, `over-budget-list-50000`) down to 18–95 ms; deep container nesting overflows (`containers-1000`) still scan the tag stack linearly.
- **Very large incremental windows**: On `article-2000` (315K chars), the 3-block `shared-edit` incremental path (182.61 ms) is slightly slower than a fresh compile (148.96 ms); plain-paragraph appends take the 1-block `presentation` route (`paragraphs-5000` 20.04 ms vs 29.87 ms).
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
