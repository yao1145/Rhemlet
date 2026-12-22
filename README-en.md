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

## Reactive · One slider, a whole page in sync

Paste the example into the [Playground](https://yaozi.raricy.com/) and move the slider from **2 Hz** to **3 Hz**. The sentence changes from **4** cycles to **6**. Now count the peaks.

[![Markdown beside a live preview. As frequency rises from 1 to 5 Hz, the sentence and sine wave show 2 to 10 cycles.](demonstration/assets/wave.gif)](https://yaozi.raricy.com/)

The slider gets its name from `bind="f"`. The sentence uses `{{ f * 2 }}` to count cycles, and the equation uses the same `f` to draw the curve.

## Extensive · Lessons, AI answers and data reports

### In the classroom · Can eight sine waves make a square wave?

Ask students to predict whether adding harmonics will smooth out the spikes near a jump. Then have them move the slider from one term to eight, slide the probe along the curve and compare the flat sections with the jumps. A short quiz rounds out the lesson. [Open the Fourier lesson source](examples/local/scenarios/classroom.reactive.md)

![The orange Fourier sum approaches the blue square wave as the term count rises from one to eight. Moving the probe updates the sum.](demonstration/assets/fourier.gif)

### In an AI chat · Give the answer a slider

> The workshop costs $100 per person. Write a ReactiveMD estimate that lets me adjust attendance from 1 to 20 people.

This demo simulates a model streaming a reply. ReactiveMD renders each part as it arrives. Once the estimate is ready, move the slider from 8 to 12 people. The total changes from $800 to $1,200 right in the browser, without another model call. [See a simulated stream](examples/integration/streaming/main.js) · [Integrate chat sessions](examples/integration/chat-session/index.mjs)

![A simulated streamed reply becomes a working estimate. Increasing attendance from 8 to 12 updates the total from $800 to $1,200.](demonstration/assets/quote.gif)

### In a data report · How much does the cutoff change the mean?

A lab report contains three measurements, 10, 20 and 30. Lower the cutoff from 20 to 10. Sample A reappears in the table and line chart, and the mean drops from 25 to 20. Readers can see exactly which observation changed the result. [Open the sample report source](examples/local/structured-samples.reactive.md)

![Lowering the cutoff from 20 to 10 adds sample A to the table and chart and lowers the mean from 25 to 20.](demonstration/assets/report.gif)

### More ways to use ReactiveMD

| [Plan a workshop](examples/local/minimal-budget.reactive.md) | [Explore a budget](examples/local/charts.reactive.md) |
| --- | --- |
| ![Workshop plan, participant count and budget slider](demonstration/assets/budget.png) | ![Donut chart showing how four categories share a total of 620](demonstration/assets/share.png) |
| Let a client pick a plan and change the headcount. The estimate updates and a badge tells them when they’re over budget. | Put a Markdown table inside `<chart>`. Use expressions in the cells to let readers compare costs as the team grows. |

- **Explain a process.** Let readers select a node to see what happens at that step. [Explore the diagram](examples/local/diagram.reactive.md).
- **Build your own tag.** Give a React component a name, bindings and a place in the editor’s insertion menu. [Create a component](docs/integration/component-development-en.md).

## Portable · Send one HTML file

Export interactive HTML from the Playground and send it to your class. Students can open the file in a browser and experiment with the wave even when the classroom is offline. Keep the `.reactive.md` source for your next lesson.

For the command line, save the example as `wave.reactive.md` and use Node.js 22.12 or later.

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
