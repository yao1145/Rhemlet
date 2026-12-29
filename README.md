# Rhemlet

[![npm version](https://img.shields.io/npm/v/%40rhemlet%2Fengine?logo=npm&logoColor=white&color=cb3837)](https://www.npmjs.com/package/@rhemlet/engine)
[![MIT license](https://img.shields.io/github/license/yao1145/Rhemlet?color=168579)](LICENSE)
[![CI](https://img.shields.io/github/actions/workflow/status/yao1145/Rhemlet/ci.yml?branch=main&label=CI)](https://github.com/yao1145/Rhemlet/actions/workflows/ci.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

[简体中文](README-ch.md) · [Playground](https://yaozi.raricy.com/) · [Examples](examples/local/README.md) · [Docs](docs/README.md) · [Quick Start](#quick-start)

**Interactive Markdown documents that run on the reader's device.**

Rhemlet extends Markdown with input controls, expressions and interactive components. A single document can combine prose, calculations, charts, tables, diagrams and quizzes. Interactions run locally in the browser. Readers can open a self-contained HTML export offline without an account, a server or a build step.

https://github.com/user-attachments/assets/fb371531-aca2-456b-9746-2fbb1cbc4fbb

**[Try it in your browser →](https://yaozi.raricy.com/)** · [Watch (1:24, 720p)](https://raw.githubusercontent.com/yao1145/Rhemlet/main/demonstration/Rhemlet-Resonance-EN-Web.mp4) · [Download (1080p, 60 fps)](https://github.com/yao1145/Rhemlet/raw/refs/heads/main/demonstration/Rhemlet-Resonance-EN.mp4)

## Quick Start

### Playground

Open the [interactive lesson](https://yaozi.raricy.com/?example=classroom) in the Playground to edit the source, preview changes and export HTML.

### CLI

Save the [wave example](#human-friendly--markdown-syntax-and-expressions) as `wave.rmd`, then run these commands with Node.js 22.12 or later.

```sh
npm install @rhemlet/engine
npx rhemlet build wave.rmd -o wave.html
```

The CLI generates an interactive HTML file by default. The `--mode static` option produces a static snapshot. [Export guide](docs/integration/shareable-export-en.md)

<details>
<summary><strong>React 19 integration</strong></summary>

Install `@rhemlet/engine` in a React 19 project.

```sh
npm install @rhemlet/engine
```

`LocalReactiveDocument` accepts Markdown source through its `source` prop and manages compilation and rendering.

```tsx
import { LocalReactiveDocument } from '@rhemlet/engine/react'
import '@rhemlet/engine/styles.css'

export function Article({ source }: { source: string }) {
  return <LocalReactiveDocument source={source} />
}
```

[React integration](docs/integration/local-integration-en.md) · [Source editor](docs/integration/editor-en.md) · [Compiler](docs/integration/compiler-en.md)

</details>

## Human-friendly · Markdown syntax and expressions

Rhemlet uses HTML-style tags for components and double braces for expressions. In this example, a single frequency parameter drives both the cycle count in the text and the sine wave in the plot.

```markdown
# Wave lab

<slider bind="f" label="Frequency" initial="2" min="1" max="5" step="0.5">

**{{ f }} Hz** means **{{ f * 2 }} cycles** in two seconds.

<plot min="0" max="2" label="Signal" x-label="Time (s)">
$$ y = \sin(2\pi f x) $$
</plot>
```

- **Binding.** `bind="f"` assigns the slider’s current value to the parameter `f`.
- **Expressions.** `{{ f }}` displays the value of `f`. `{{ f * 2 }}` calculates the number of cycles in two seconds.
- **Formula plots.** `<plot>` renders a LaTeX equation enclosed in `$$` over the interval specified by `min` and `max`.

## Reactive · Shared state and interactive views

When an input changes, Rhemlet recalculates dependent expressions and updates the views that use them. Changing the frequency from 2 Hz to 3 Hz updates the cycle count from 4 to 6 and redraws the curve.

[![Markdown beside a live preview. As frequency rises from 1 to 5 Hz, the sentence and sine wave show 2 to 10 cycles.](demonstration/assets/wave.gif)](https://yaozi.raricy.com/)

### Interactive timelines

`<timeline>` renders a Markdown table as a schedule. Each bar shows a task’s start time and duration. Hovering over a task or focusing it with the keyboard reveals its notes. [Timeline example](examples/local/planning.rmd)

![Focusing each task reveals its notes below the timeline. Drafting and collecting references overlap.](demonstration/assets/timeline.gif)

### Interactive diagrams

`<diagram>` supports dynamic node labels and selectable nodes. Labels can display input values and calculated results. Selecting a node updates a bound parameter that other parts of the document can use to display the corresponding explanation. [Diagram example](examples/local/showcase/flow.rmd)

![The three nodes update with the headcount. Selecting a node reveals how the estimate is calculated.](demonstration/assets/diagram.gif)

## Extensive · Built-in components and extensions

### Interactive courseware

Mathematical notation, function plots and quizzes can share a single lesson. The Fourier series example compares a square wave with its partial sums. Two sliders control the number of terms and the point at which the sum is evaluated. [Fourier series example](examples/local/scenarios/classroom.rmd)

![The orange Fourier sum approaches the blue square wave as the term count rises from one to eight. Moving the probe updates the sum.](demonstration/assets/fourier.gif)

### Streaming AI responses

Chat applications can preview Rhemlet as a model generates it. Once generation finishes, embedded controls and calculations run locally. In this simulated stream, changing the participant count recalculates the estimate without another model request. [Streaming example](examples/integration/streaming/main.js) · [Chat integration](examples/integration/chat-session/index.mjs)

![A simulated streamed reply becomes a working estimate. Increasing attendance from 8 to 12 updates the total from $800 to $1,200.](demonstration/assets/quote.gif)

### Data analysis and visualization

A typed dataset can supply multiple charts, tables and summary values. In the traffic report, one date filter updates the monthly trends, the share of visits by source and the total visit count across 12 months of sample data. [Traffic report example](examples/local/recipes/traffic.rmd) · [Budget calculator](examples/local/minimal-budget.rmd)

![A slider expands the reporting period from 3 to 12 months. Monthly visits and traffic shares update for search, social and direct traffic.](demonstration/assets/report.gif)

### Custom themes

Rhemlet supports custom themes for typography, colors, spacing and component styles. Once the host registers a theme, authors can select it at the top of a document with a declaration such as `<theme name="sci-fi">`. [Theme protocol](docs/reference/theme-protocol-en.md) · [Sci-Fi demo](https://yaozi.raricy.com/?example=sci-fi-theme) · [Theme source](examples/sci-fi-theme/README.md)

[![Increasing the crew size updates the supply route and costs. The Billing tab shows savings when annual billing is enabled.](demonstration/assets/sci-fi.gif)](https://yaozi.raricy.com/?example=sci-fi-theme)

### Custom component plugins

Rhemlet supports custom component plugins that add new tags to Markdown. Developers declare properties and bindings in a manifest and implement the component in React. Once the host registers the plugin, authors can use its tags alongside built-in components. [Plugin development guide](docs/integration/component-development-en.md)

<a href="https://yaozi.raricy.com/?example=network-questionnaire"><img width="49%" src="demonstration/assets/bitcoin.png" alt="BTC/USDT quote card with 24-hour high, low and turnover"></a> <a href="https://yaozi.raricy.com/?example=games"><img width="49%" src="demonstration/assets/2048.png" alt="2048 board with score and directional controls"></a>

- **[Bitcoin plugin](https://yaozi.raricy.com/?example=network-questionnaire)** — `<bitcoin>` streams BTC/USDT quotes over a WebSocket connection provided by the host. [Plugin source](https://github.com/yao1145/Rhemlet-Demo/tree/main/plugin/bitcoin)
- **[2048 plugin](https://yaozi.raricy.com/?example=games)** — `<game-2048>` maintains game state and handles keyboard and touch input. [Plugin source](examples/game-2048-package/README.md)

## Portable · Data import and document export

The [Playground](https://yaozi.raricy.com/) imports CSV files and JSON arrays of records as editable datasets. The document stores a snapshot of the imported data, so calculations and charts can run independently of the original file.

| Export format | Contents and use |
| --- | --- |
| Interactive HTML | A self-contained file with the document, styles and runtime for offline interaction. |
| [PDF (preview)](docs/integration/pdf-export-en.md) | A printable snapshot of the document at the selected parameter values. |
| Markdown source | An editable `.md` file for collaboration and version control. |

## Performance Overview

### Component mix by release

On the Component mix document, median full compilation time fell **81.2%** across releases, from **55.37 ms** in 0.11.0 to **10.39 ms** in 0.12.1.

[![From 0.11.0 to 0.12.1, median full compilation fell from 55.37 to 10.39 ms and session edits from 1.55 to 1.29 ms.](demonstration/assets/performance.png)](docs/development/performance-overview-en.md#component-mix-by-release)

### Full-document processing

Rhemlet compiled the novel in **4.79 ms** and the study notes in **20.61 ms** at P50. The chart groups tools by output. Rhemlet produces an interactive document, remark-parse builds a Markdown AST, and MDX generates JavaScript. Markdown-it and Marked provide Markdown-to-HTML baselines.

[![Circles show novel timings and diamonds show study notes. AST and component pipelines are grouped separately from HTML baselines.](demonstration/assets/markdown-comparison.png)](docs/development/performance-overview-en.md#full-document-processing)

### Incremental editing

Across 50 single-character replacements in the middle of a 273,631-character novel, reusing a compile session reduced total compile time by **77.8%**, from **256.18 ms** to **56.77 ms**. Per-edit P95 fell from 8.51 ms to **1.47 ms**.

[![Cumulative full and incremental compile times over 50 edits, followed by per-edit latency distributions for six paths on a log scale. Dark vertical lines show P95.](demonstration/assets/editing.png)](docs/development/performance-overview-en.md#single-character-edits)

**Browser scheduling.** Rhemlet can compile asynchronously in a Web Worker. In Edge, the P95 frame interval was 16.8 ms in the isolated Worker test and 216.7 ms in the React test page with a controlled textarea and preview. The latter delivered one final preview for 50 inputs. [Test setup, results and limitations](docs/development/performance-overview-en.md#local-comparison)

## Ecosystem

| Project | Role | Entry point |
| --- | --- | --- |
| [Rhemlet](https://github.com/yao1145/Rhemlet) | Markdown compiler, runtime, React renderer and export tools | [`@rhemlet/engine`](https://www.npmjs.com/package/@rhemlet/engine) |
| [Rhemlet Editor](https://github.com/yao1145/Rhemlet-Editor) | CodeMirror 6 editor with highlighting, completion and diagnostics | [`@rhemlet/editor`](https://www.npmjs.com/package/@rhemlet/editor) |
| [Rhemlet Playground](https://github.com/yao1145/Rhemlet-Demo) | Browser-based editor, example library and live preview | [Open Playground](https://yaozi.raricy.com/) |
| [Rhemlet for VS Code](https://github.com/yao1145/Rhemlet-VSCode) | VS Code extension with highlighting, live preview, diagnostics and offline export | [`rhemlet.rhemlet-vscode`](https://marketplace.visualstudio.com/items?itemName=rhemlet.rhemlet-vscode) |

## Documentation

[First document](docs/guides/local-guide-en.md) · [Syntax](docs/reference/local-interaction-syntax-en.md) · [Performance](docs/development/performance-overview-en.md) · [Compatibility](docs/compatibility/compatibility-en.md) · [0.12.2 release notes](docs/releases/release-0.12.2-en.md)

### Contributing and license

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)

<h2 align="center"><a href="https://yaozi.raricy.com/">Ready to explore? Try Rhemlet!</a></h2>
