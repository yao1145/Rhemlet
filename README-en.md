# ReactiveMD

[简体中文](README-ch.md) · [Playground](https://yaozi.raricy.com/) · [Examples](examples/local/README.md) · [Docs](docs/README.md) · [npm](https://www.npmjs.com/package/reactive-md)

**Interactive Markdown documents that run on the reader's device.**

ReactiveMD (RMD) extends Markdown with input controls, expressions and interactive components. A single document can combine prose, calculations, charts, tables, diagrams and quizzes. Interactions run locally in the browser. Readers can open a self-contained HTML export offline without an account, a server or a build step.

https://github.com/user-attachments/assets/5624cdd9-ddaf-4c3b-a132-f22d32fdfb2a

**[Try it in your browser →](https://yaozi.raricy.com/)**　·　[Download the original (1080p, 60 fps)](https://github.com/yao1145/ReactiveMD/raw/refs/heads/main/demonstration/ReactiveMD-Resonance-EN.mp4)

## Human-friendly · Markdown syntax and expressions

RMD uses HTML-style tags for components and double braces for expressions. In this example, a single frequency parameter drives both the cycle count in the text and the sine wave in the plot.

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

When an input changes, ReactiveMD recalculates dependent expressions and updates the views that use them. Changing the frequency from 2 Hz to 3 Hz updates the cycle count from 4 to 6 and redraws the curve.

[![Markdown beside a live preview. As frequency rises from 1 to 5 Hz, the sentence and sine wave show 2 to 10 cycles.](demonstration/assets/wave.gif)](https://yaozi.raricy.com/)

### Interactive timelines

`<timeline>` renders a Markdown table as a schedule. Each bar shows a task’s start time and duration. Hovering over a task or focusing it with the keyboard reveals its notes. [Timeline example](examples/local/planning.reactive.md)

![Focusing each task reveals its notes below the timeline. Drafting and collecting references overlap.](demonstration/assets/timeline.gif)

### Interactive diagrams

`<diagram>` supports dynamic node labels and selectable nodes. Labels can display input values and calculated results. Selecting a node updates a bound parameter that other parts of the document can use to display the corresponding explanation. [Diagram example](examples/local/showcase/flow.reactive.md)

![The three nodes update with the headcount. Selecting a node reveals how the estimate is calculated.](demonstration/assets/diagram.gif)

## Extensive · Built-in components and extensions

### Interactive courseware

Mathematical notation, function plots and quizzes can share a single lesson. The Fourier series example compares a square wave with its partial sums. Two sliders control the number of terms and the point at which the sum is evaluated. [Fourier series example](examples/local/scenarios/classroom.reactive.md)

![The orange Fourier sum approaches the blue square wave as the term count rises from one to eight. Moving the probe updates the sum.](demonstration/assets/fourier.gif)

### Streaming AI responses

Chat applications can preview RMD as a model generates it. Once generation finishes, embedded controls and calculations run locally. In this simulated stream, changing the participant count recalculates the estimate without another model request. [Streaming example](examples/integration/streaming/main.js) · [Chat integration](examples/integration/chat-session/index.mjs)

![A simulated streamed reply becomes a working estimate. Increasing attendance from 8 to 12 updates the total from $800 to $1,200.](demonstration/assets/quote.gif)

### Data analysis and visualization

A typed dataset can supply multiple charts, tables and summary values. In the traffic report, one date filter updates the monthly trends, the share of visits by source and the total visit count across 12 months of sample data. [Traffic report example](examples/local/recipes/traffic.reactive.md) · [Budget calculator](examples/local/minimal-budget.reactive.md)

![A slider expands the reporting period from 3 to 12 months. Monthly visits and traffic shares update for search, social and direct traffic.](demonstration/assets/report.gif)

### Custom themes

ReactiveMD supports custom themes for typography, colors, spacing and component styles. Once the host registers a theme, authors can select it at the top of a document with a declaration such as `<theme name="sci-fi">`. [Theme protocol](docs/reference/theme-protocol-en.md) · [Sci-Fi demo](https://yaozi.raricy.com/?example=sci-fi-theme) · [Theme source](examples/sci-fi-theme/README.md)

[![Orbital outpost planner with the Sci-Fi theme, crew slider and annual billing switch](demonstration/assets/sci-fi.png)](https://yaozi.raricy.com/?example=sci-fi-theme)

### Custom component plugins

ReactiveMD supports custom component plugins that add new tags to Markdown. Developers declare properties and bindings in a manifest and implement the component in React. Once the host registers the plugin, authors can use its tags alongside built-in components. [Plugin development guide](docs/integration/component-development-en.md)

| [Bitcoin plugin](https://yaozi.raricy.com/?example=network-questionnaire) | [2048 plugin](https://yaozi.raricy.com/?example=games) |
| --- | --- |
| ![BTC/USDT quote card with 24-hour high, low and turnover](demonstration/assets/bitcoin.png) | ![2048 board with score and directional controls](demonstration/assets/2048.png) |
| `<bitcoin>` streams BTC/USDT quotes over a WebSocket connection provided by the host. [Plugin source](https://github.com/yao1145/ReactiveMD-Demo/tree/main/plugin/bitcoin) | `<game-2048>` maintains game state and handles keyboard and touch input. [Plugin source](examples/game-2048-package/README.md) |

## Portable · Data import and document export

The [Playground](https://yaozi.raricy.com/) imports CSV files and JSON arrays of records as editable datasets. The document stores a snapshot of the imported data, so calculations and charts can run independently of the original file.

| Export format | Contents and use |
| --- | --- |
| Interactive HTML | A self-contained file with the document, styles and runtime for offline interaction. |
| [PDF (preview)](docs/integration/pdf-export-en.md) | A printable snapshot of the document at the selected parameter values. |
| Markdown source | An editable `.md` file for collaboration and version control. |

### Command-line export

The following commands export the wave example saved as `wave.reactive.md`. The CLI requires Node.js 22.12 or later.

```sh
npm install reactive-md@0.12.1
npx reactive-md build wave.reactive.md -o wave.html
```

The CLI generates an interactive HTML file by default. The `--mode static` option produces a static snapshot. [Export guide](docs/integration/shareable-export-en.md)

<details>
<summary><strong>React 19 integration</strong></summary>

`LocalReactiveDocument` accepts Markdown source through its `source` prop and manages compilation and rendering.

```tsx
import { LocalReactiveDocument } from 'reactive-md/react'
import 'reactive-md/styles.css'

export function Article({ source }: { source: string }) {
  return <LocalReactiveDocument source={source} />
}
```

[React integration](docs/integration/local-integration-en.md) · [Source editor](docs/integration/editor-en.md) · [Compiler](docs/integration/compiler-en.md)

</details>

---

[First document](docs/guides/local-guide-en.md) · [Syntax](docs/reference/local-interaction-syntax-en.md) · [Performance](docs/development/performance-overview-en.md) · [Compatibility](docs/compatibility/compatibility-en.md) · [0.12.1 release notes](docs/releases/release-0.12.1-en.md)

This repository contains the language engine. The [editor](https://github.com/yao1145/ReactiveMD-Editor) and [Playground](https://github.com/yao1145/ReactiveMD-Demo) live in separate repositories.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)

<h2 align="center"><a href="https://yaozi.raricy.com/">Ready to explore? Try ReactiveMD!</a></h2>
