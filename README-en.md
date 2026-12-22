# ReactiveMD

[简体中文](README-ch.md) · [Playground](https://yaozi.raricy.com/) · [Examples](examples/local/README.md) · [Docs](docs/README.md) · [npm](https://www.npmjs.com/package/reactive-md)

**Interactive Markdown documents that run on the reader's device.**

ReactiveMD (RMD) turns ordinary Markdown into a small application with named inputs, live calculations, charts, tables, diagrams, quizzes and formula-driven plots. Authors write tags and expressions in the document. Readers can interact with it on their own device, with no server, account or build step. Export the finished document as a single HTML file that still works offline.

https://github.com/user-attachments/assets/5624cdd9-ddaf-4c3b-a132-f22d32fdfb2a

**[Try it in your browser →](https://yaozi.raricy.com/)**　·　[Download the original (1080p, 60 fps)](https://github.com/yao1145/ReactiveMD/raw/refs/heads/main/demonstration/ReactiveMD-Resonance-EN.mp4)

## Human-friendly · Start with a sentence

How many waves fit in two seconds? Write the question in Markdown, add a slider for frequency, and put the answer right in the sentence. Headings, bold text and LaTeX formulas work the way you’d expect.

```markdown
# Wave lab

<slider bind="f" label="Frequency" initial="2" min="1" max="5" step="0.5">

**{{ f }} Hz** means **{{ f * 2 }} cycles** in two seconds.

<plot min="0" max="2" label="Signal" x-label="Time (s)">
$$ y = \sin(2\pi f x) $$
</plot>
```

Three pieces of syntax connect the sentence to the graph.

- `<slider bind="f" …>` gives the reader a control and names its value `f`.
- `{{ f }}` inserts the current value into prose. Write `{{ f * 2 }}` to show a calculation instead.
- `<plot>…</plot>` draws a LaTeX equation between `$$` delimiters. The `f` in the equation follows the slider.

## Reactive · Drag, hover and click

Paste the example into the [Playground](https://yaozi.raricy.com/) and move the slider from **2 Hz** to **3 Hz**. The sentence changes from **4** cycles to **6**. Now count the peaks.

[![Markdown beside a live preview. As frequency rises from 1 to 5 Hz, the sentence and sine wave show 2 to 10 cycles.](demonstration/assets/wave.gif)](https://yaozi.raricy.com/)

### Timeline · Which tasks can overlap?

Hover over a task or focus it with Tab to read its notes. The reference list takes 15 minutes, but it fits entirely inside the drafting window. [Open the 45-minute plan](examples/local/planning.reactive.md)

![Focusing each task reveals its notes below the timeline. Drafting and collecting references overlap.](demonstration/assets/timeline.gif)

### Diagram · Where did that price come from?

Change the headcount from 4 to 8. Then select **Input**, **Compute** and **Display** to follow the calculation from 8 people to a total of $640. [Open the interactive diagram source](examples/local/showcase/flow.reactive.md)

![The three nodes update with the headcount. Selecting a node reveals how the estimate is calculated.](demonstration/assets/diagram.gif)

## Extensive · Lessons, AI answers and data reports

### In the classroom · Can eight sine waves make a square wave?

Ask students to predict whether adding harmonics will smooth out the spikes near a jump. Then have them move the slider from one term to eight, slide the probe along the curve and compare the flat sections with the jumps. A short quiz rounds out the lesson. [Open the Fourier lesson source](examples/local/scenarios/classroom.reactive.md)

![The orange Fourier sum approaches the blue square wave as the term count rises from one to eight. Moving the probe updates the sum.](demonstration/assets/fourier.gif)

### In an AI chat · Give the answer a slider

> The workshop costs $100 per person. Write a ReactiveMD estimate that lets me adjust attendance from 1 to 20 people.

This demo simulates a model streaming a reply. ReactiveMD renders each part as it arrives. Once the estimate is ready, move the slider from 8 to 12 people. The total changes from $800 to $1,200 right in the browser, without another model call. [See a simulated stream](examples/integration/streaming/main.js) · [Integrate chat sessions](examples/integration/chat-session/index.mjs)

![A simulated streamed reply becomes a working estimate. Increasing attendance from 8 to 12 updates the total from $800 to $1,200.](demonstration/assets/quote.gif)

### Data report · When did social traffic overtake search?

Drag the slider from March to December. In July, social referrals pull ahead of search for the month. Does that put them ahead for the year so far? Compare the area chart with the donut. Both use the same 12 months of sample data. [Open the traffic report source](examples/local/recipes/traffic.reactive.md)

![A slider expands the reporting period from 3 to 12 months. Monthly visits and traffic shares update for search, social and direct traffic.](demonstration/assets/report.gif)

### More ways to use ReactiveMD

**[Sci-Fi theme](https://yaozi.raricy.com/?example=sci-fi-theme)** · Plan an orbital outpost. Adjust the crew size and watch the monthly cost and crew load change on a gridded console. [Explore the theme](examples/sci-fi-theme/README.md)

[![Orbital outpost planner with the Sci-Fi theme, crew slider and annual billing switch](demonstration/assets/sci-fi.png)](https://yaozi.raricy.com/?example=sci-fi-theme)

| [Bitcoin plugin](https://yaozi.raricy.com/?example=network-questionnaire) | [2048 plugin](https://yaozi.raricy.com/?example=games) |
| --- | --- |
| ![BTC/USDT quote card with 24-hour high, low and turnover](demonstration/assets/bitcoin.png) | ![2048 board with score and directional controls](demonstration/assets/2048.png) |
| `<bitcoin>` streams BTC/USDT quotes over a WebSocket connection provided by the host. [Plugin source](https://github.com/yao1145/ReactiveMD-Demo/tree/main/plugin/bitcoin) | Click the `<game-2048>` board and use the arrow keys or swipe to merge tiles. [Plugin source](examples/game-2048-package/README.md) |

[Plan a workshop](examples/local/minimal-budget.reactive.md) · [Build your own component](docs/integration/component-development-en.md)

## Portable · From raw data to a shareable document

Import a **CSV** file or a **JSON** array of records in the [Playground](https://yaozi.raricy.com/). The data becomes an editable snapshot inside the document. Add a chart, set the reporting period and choose what to send.

| Format | What the recipient can do |
| --- | --- |
| Interactive HTML | Open one file offline and keep exploring the data with the slider. |
| [PDF (preview)](docs/integration/pdf-export-en.md) | Print or archive the report with the selected values and charts. |
| Markdown source | Download the editable `.md` file, revise the formulas and track changes in Git. |

For the command line, save the wave example as `wave.reactive.md` and use Node.js 22.12 or later.

```sh
npm install reactive-md@0.12.1
npx reactive-md build wave.reactive.md -o wave.html
```

Open `wave.html` in a browser. For a fixed snapshot, add `--mode static`. [Export guide](docs/integration/shareable-export-en.md)

<details>
<summary><strong>Embed the same document in React 19</strong></summary>

Pass the Markdown string as `source`.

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
