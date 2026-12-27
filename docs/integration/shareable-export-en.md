# Shareable documents and static export

**English** · [中文](shareable-export-ch.md)

This guide covers the single-file HTML exporter introduced with `local-draft-2`. It complements [Local mode integration](local-integration-en.md), the [syntax reference](../reference/local-interaction-syntax-en.md), [Source revisions and migration](../compatibility/source-versioning-en.md) and the [0.4.0 release notes](../releases/release-0.4.0-en.md).

## Output modes

Interactive exports save the Rhemlet state baseline, capability flags and `sourceSemantics: "mixed-rmd-v1"`. The runtime’s legacy reader preserves the original interpretation of older exports. Static output uses the selected state without executing author scripts. See [HTML compatibility](../reference/html-compatibility-en.md).

When calling `createShareableHtml` directly, render `staticMarkup` with the same CSS and Extended HTML grants as the export. The function rejects a snapshot that still uses a capability disabled for the export. When you assemble your own HTML around a runtime script, pass the script through `escapeInlineScript` (`@rhemlet/engine` or `@rhemlet/engine/export`): it prevents `</script` from closing the element and the `<!--` + `<script` sequence from entering the HTML tokenizer's double-escaped state without changing string, template or regular expression values.

**Interactive HTML** is one self-contained `.html` file. It embeds the original source, the standalone browser runtime, React 19, the current stylesheet and print styles. Readers can open it through `file://` without Node.js, React, the @rhemlet/engine package or network access.

Large interactive runtimes are losslessly gzip-compressed and stored as Base64 inside the file. The inline loader decompresses them without a network request or a new CSP permission, with a bundled JavaScript fallback. The document markup, styles, source and saved state remain readable in the HTML; third-party license notices are retained in an inert template, with each package’s attribution and version listed. An identical MIT grant and warranty can be printed once beneath different copyright lines; variants and distinct notices stay separate. For a directly inspectable runtime, pass `runtimeEncoding: "plain"` to `createShareableHtml` / `createLocalShareableHtml`, or use `--runtime-encoding plain` in the CLI.

The first rendered pass is static. After the embedded runtime hydrates it, controls become interactive. With JavaScript disabled the same static values, tables, formulas and charts remain readable. Refreshing restores the exported baseline; the reader's changes are not persisted.

**Static HTML** (`--mode static`) renders the document with read-only visual controls, disclosures, syntax-highlighted code blocks, formulas, and visuals without executable scripts or interactive `<input>`, `<select>`, `<textarea>`, and `<button>` elements. Action chrome such as copy buttons and panel reset controls is omitted, making the output suited to archives, static sites, email attachments, and PDF printing.

**Static PDF** (preview) prints the static HTML through Chromium. All three formats use the same React renderer and evaluate conditional content, interpolations, tables, formulas, and charts against the selected state. [PDF export](pdf-export-en.md) covers the print engine, CLI flags and the current preview scope.

### Full and Simplify

`rhemlet build lesson.rmd -o lesson.html` produces the **full** offline export. The CLI examines the complete compiled document, including initially hidden branches. Plain prose and fixed formulas keep their rendered HTML and need no JavaScript. Forms and the 19 basic components use their normal React implementations with the matching, verified precompiled IR. They do not embed the Rust/Wasm compiler, author-script VM, KaTeX typesetter, code highlighter or diagram engine. Fixed formulas are typeset during export, including those first shown after an interaction. Full embeds the KaTeX CSS and WOFF2 fonts only when needed. Static mode remains script-free.

```sh
rhemlet build lesson.rmd --profile simplify -o lesson-light.html
```

**Simplify** makes the same feature selection and permits external styles. It links the exact released core/print CSS only when those files match the local styles byte-for-byte. Documents containing fixed math use KaTeX’s version-pinned CDN stylesheet and its fonts. Stylesheet links have SRI and anonymous CORS; no source, values or executable JavaScript are sent to or fetched from the CDN. A reader needs the network for the linked styles. If the CDN is unavailable the saved body and formula MathML are still present; use Full for guaranteed offline appearance.

The small interactive player stays inline: it contains the pin for this exact document and the frozen formula table. An external player would need a separately versioned, integrity-checked bootstrap contract; an older CDN script is not a substitute.

Diagrams, plots, highlighted code, macros, source recovery, author scripts, custom registries and unrecognized features currently retain the full offline host. No control changes to a screenshot. The CLI reports the reason when a requested Simplify export falls back. The inert notices template contains the retained playback/asset notices; stock scripts and their licenses are not added to a reader-only file.

For SDK or Demo integrations, call `inspectShareableExport({source, compiled, mode, compileOptions})` before loading assets. Pass `profile` and `simplifyAssets` to `createShareableHtml`; the Node asset manifest provides `simplify-runtime`, `core-css`, `print-css`, `offline-math-css` and `adaptive-notices`. Set `simplifyAssets.css` to core CSS, a newline, then print CSS; `mathCss` to the offline math CSS; and `notices` to the parsed adaptive notices JSON **only for stock assets**. For custom notices, omit the subset or include your notices in each applicable subset. Keep the original `css` and `runtimeScript` for fallback. A host that defers the full script can retry only on `error.code === "RHEMLET_FULL_RUNTIME_REQUIRED"`. `onProfileResolved` reports the actual profile, assembly, network requirement and fallback reason. Without alternate assets the existing SDK calls keep their full offline behavior.

## CLI

The package exposes the `@rhemlet/engine` command. HTML builds require React 19 and React DOM in the project that installs the package; `lint` and `migrate` do not.

```sh
rhemlet build doc.rmd -o doc.html
rhemlet build doc.rmd -o doc.html --mode static
rhemlet build doc.rmd -o doc.html --state-file doc.state.json
rhemlet build doc.rmd -o doc.html --component-state-file game.state.json
rhemlet build doc.rmd -o doc.html --assets omit
rhemlet lint "docs/**/*.rmd"
rhemlet lint "docs/**/*.rmd" --json --strict
```

Build options:

| Option | Meaning |
| --- | --- |
| `-o, --output <file>` | Required output path. Its parent directory must already exist. |
| `--mode interactive\|static` | HTML defaults to `interactive`. PDF uses `static`. |
| `--format html\|pdf` | File format. Defaults to HTML. |
| `--project-root <dir>` | Use the minimal preset and discover `plugin/` and `theme/` in a trusted project directory. Requires Vite. |
| `--state-file <json>` | Use a validated `rhemlet-state/v1` file as the starting and reset baseline. |
| `--document-expressions <json>` | A [document function contract](expression-extensions-en.md) shared with `lint`, UTF-8 JSON up to 64 KiB. |
| `--component-state-file <json>` | Embed a validated `rhemlet-component-state/v1` sidecar in interactive HTML. Static output rejects it. |
| `--document-id <id>` | Stable document identity used to scope component state. Default: the source digest. |
| `--random-seed <uint32>` | Document-level component random seed. |
| `--assets inline\|omit` | Inline verified local raster images (default) or leave the renderer's alt fallback. |
| `--asset-root <dir>` | Additional local directory that relative image paths may resolve inside. |
| `--locale en\|zh` | Renderer labels and validation messages. Default: `en`. |
| `--color-scheme auto\|light\|dark` | Document color mode. Default: `auto`. |
| `--title <text>` | Override the HTML title. The first heading or the input filename is used otherwise. |
| `--strict` | Fail on compiler warnings; with `--assets omit`, fail when images are omitted. |

Exit codes are separate so build automation can distinguish failures:

| Code | Meaning |
| --- | --- |
| `0` | Success |
| `2` | Usage or argument error |
| `3` | Document compile, render, React, or packaged-artifact failure |
| `4` | Input/output file failure |
| `5` | Asset or security-policy failure |

Pass `--state-file` to select the export state. PDF builds need the optional print engine; see [PDF export](pdf-export-en.md).

## Migrating source

`rhemlet migrate` moves one source revision declaration to `local-draft-4`:

```sh
rhemlet migrate old.rmd --from local-draft-1 -o new.rmd
rhemlet migrate old.rmd --check --json
```

By default it prints the migrated source to standard output. `-o` creates a new file with exclusive creation and refuses any existing path, including the input. `--check` never writes. `--json` prints a structured report and nothing else. `--accept-semantic-changes` allows the text-control length change and reports warnings; `--locale en|zh` selects the display language.

A migration exits `1` when blocked and `0` on success. `--check` exits `1` when changes are needed or blocked, and `0` when the source is current. Usage and I/O errors exit `2`. The command does not overwrite in place and has no batch or `--write` mode. See [Source revisions and migration](../compatibility/source-versioning-en.md) for the checks, preserved bytes and state-digest consequences.

## Starting values and state files

By default, the exported baseline is the document's author initial values. This keeps builds repeatable and avoids leaking trial inputs.

A state file has this versioned shape:

```json
{
  "format": "rhemlet-state/v1",
  "syntax": "local-draft-4",
  "sourceDigest": "fnv1a32:0123abcd",
  "parameters": {
    "people": 7,
    "plan": "pro"
  },
  "generator": { "name": "example-host", "version": "1.0.0" }
}
```

Only public, serializable binding values are stored. The file identifies the document through `sourceDigest` and the language revision through `syntax`. Internal bindings (names beginning with `@`), revisions, node IDs, AST data, timers, open panels and focus are never persisted; internal snapshot keys and IDs are implementation details, not a storage format.

Resolution verifies the source digest, syntax revision, exact public parameter set and every value against the document's constraints. Unknown, missing or invalid parameters reject the file with a named diagnostic; a mismatched file is never partially applied. Slot controls such as `<range-slider>` are validated atomically.

Opening or refreshing an interactive export restores the exported values. Panel Reset also uses those values for public bindings. Private macro bindings reset to their authored defaults. When a control has ordered slots tied to a private macro binding, such as a range slider with a private endpoint, all related slots reset to their authored defaults together.

Hosts can create and apply the same file without the CLI:

```ts
import { exportLocalState, importLocalState } from '@rhemlet/engine';

const file = exportLocalState(runtime, { name: 'example-host', version: '1.0.0' });
const saved = JSON.stringify(file);

const diagnostics = importLocalState(runtime, saved);
```

`exportLocalState` reads public parameters only. `importLocalState` validates the source digest, syntax, parameter set and constraints before applying the values. A failed import leaves the runtime unchanged. Both are explicit host calls. Use `resolveLocalState(document, input)` to validate without touching a live runtime. Pass `{ externalValues }` as the third argument when a saved selection depends on host-provided options or row keys. A live import uses the runtime's current external values.

The demo's export dialog can download the current preview parameters as a state file for a later CLI build. The lower-level `createLocalStateFile`, `parseLocalState`, `applyLocalState` and `serializeLocalState` remain available from `@rhemlet/engine`.

## Component state sidecar

A parameter state file covers public parameters only. Games, checklists and custom components keep internal progress in a separate `rhemlet-component-state/v1` sidecar:

```json
{
  "format": "rhemlet-component-state-document/v1",
  "records": {
    "doc:fnv1a32%3A0123abcd:state:game": {
      "format": "rhemlet-component-state/v1",
      "component": "example/game",
      "componentVersion": "1.0.0",
      "stateVersion": 1,
      "key": "doc:fnv1a32%3A0123abcd:state:game",
      "documentId": "fnv1a32:0123abcd",
      "data": { "score": 12 },
      "random": { "algorithm": "mulberry32", "version": 1, "state": 123 }
    }
  }
}
```

An interactive export embeds the sidecar in the auto-mount payload; the runtime restores it before the first render. The static first screen is built from the same state, so hydration matches what the reader already sees.

- The default document identity is the source digest. After a source edit, records from an older sidecar are skipped because the identity no longer matches. To keep state across edits, give the component a `state-key` and pass a stable `--document-id`.
- Only records for components present in this document are embedded. Unknown components and identity mismatches produce warnings and are removed from the export; `--strict` turns warnings into failures.
- A structurally invalid sidecar or record is an error; the build exits with code `3`.
- Static output runs no component runtime, so `--component-state-file` cannot be combined with `--mode static`.
- `--document-id` and `--random-seed` also work without a sidecar; they set the identity and random stream of the exported HTML.

Hosts can produce or validate a sidecar with `createLocalComponentStateRegistry` from `@rhemlet/engine/runtime`, and filter records for one export identity with `resolveLocalComponentStateExport`. Persistence is a replaceable port: `@rhemlet/engine/runtime/browser` provides a Web Storage backend, and hosts may pass their own `componentStateStorage`. For high-frequency saves, pass `componentStateWriteDelayMs` (for example `200`): memory updates immediately, but the complete sidecar is serialized and stored at most once per window. Call `runtime.services.state.flush()` when the page is hidden or the runtime is replaced; `flushComponentStateOnPageHide` from `@rhemlet/engine/runtime/browser` wires the browser events.

## External data and host components

A state file carries public writable parameters only. Values declared with `<external>` are host-owned, are never exported, and are not restored from a previous session. An export therefore renders external-dependent expressions with their local "data unavailable" state unless the host integration supplies values in its own environment. Static and SSR export follow the same rule; the file never fetches data at render time.

For `createLocalShareableHtml` with `mode: 'static'`, pass `externalValues` from the runtime that rendered `staticMarkup` when the saved parameters depend on host data. The exporter uses those values to validate the state and writes the rendered markup. Interactive exports validate against the data available to the standalone runtime.

Host components are also host-owned. A single-file export has no host renderer or host schema, so those tags fall back to the visible unavailable placeholder while the rest of the document keeps working. Do not rely on host components in documents intended to be portable.

## Images

### Browser

Use **Document images** in the demo to select files, or paste an image into the source editor. Accepted files create a Markdown reference at the selection and appear in the resource list. The list shows each source URL, format, size and whether the document references it; files can be replaced or removed. Imports are checked as a batch: an invalid file leaves the source and manifest unchanged.

PNG, JPEG, GIF and WebP are checked by content, declared MIME type and browser decoding. Limits are 8 MiB per image, 24 MiB total and 64 resources. SVG is unsupported. Resources are saved in IndexedDB for the current document and language; a storage warning means they remain available only for this page session.

The export dialog lists missing image references and lets you choose a local file for each one, including a local replacement for a remote URL. It never fetches remote images. All references must be supplied before HTML export. Both interactive and static exports inline the referenced files; unused resources stay out of the export. Markdown and state downloads contain no image files.

These browser resource controls apply to the Rhemlet route, including P0 `<img>` elements. Native HTML routing keeps its separate image policy.

### CLI

Offline export defaults to `--assets inline`:

- Only relative paths that resolve inside the document directory, or an explicit `--asset-root`, are read.
- Absolute paths, URL schemes, protocol-relative URLs, backslashes, path traversal and symlink escapes are rejected.
- Remote images are never fetched.
- PNG, JPEG, GIF and WebP are detected by file contents; SVG, forged MIME types and unknown formats are rejected.
- Files are limited to 8 MiB each, 24 MiB total and 64 distinct payloads. Identical content is deduplicated.
- Alt text is preserved. A failure stops the build by default. `--assets omit` is the explicit opt-out and leaves the alt fallback.

The renderer's global security boundary is unchanged: images are still rejected by default unless a host URL policy explicitly allows them. The exporter supplies a host policy and image resolver after it has verified each local file.

## Single-file security and printing

The HTML shell includes:

- a CSP that disallows connections, frames, objects, base URL changes and form submission while allowing the inline stylesheet/runtime and `data:` images;
- HTML- and script-context escaping for JSON, source, titles and license notices;
- the MIT and third-party notices in a non-executed `<template>`;
- no CDN or remote stylesheet, font or runtime.

Clicking an ordinary external link can still navigate, but opening the document itself performs no remote request. The exporter is not a sandbox for fully untrusted authors; use a sandboxed iframe when that threat model applies.

Printing does not require a temporary state switch. The current runtime values are rendered in print-only nodes, so `Ctrl+P` prints the state the reader currently sees. Print CSS forces a light paper theme, hides toolbars and controls, uses printer-owned page margins, keeps headings with following content, repeats table headers, wraps long code and URLs, and constrains charts to page width. Static HTML already contains only read-only values.

## Standalone runtime API

The build emits `dist-standalone/rhemlet-standalone.js` (IIFE, global `Rhemlet`) and `rhemlet-standalone.css`. Load the stylesheet and script as classic browser assets:

```html
<link rel="stylesheet" href="rhemlet-standalone.css">
<script src="rhemlet-standalone.js"></script>
```

Programmatic mounting:

```js
const handle = Rhemlet.mount(document.getElementById('doc'), {
  source: '# Hello\n\n<slider bind="n" label="Count" initial="2">\n\nValue: {{ n }}',
  locale: 'en',
  colorScheme: 'auto',
});
handle.getState(); // rhemlet-state/v1 snapshot
handle.unmount();
```

`Rhemlet.mountAll(root)` scans only once for safe auto-mount payloads:

```html
<div id="doc"></div>
<script type="application/rhemlet+json" data-rhemlet-auto>
{"version":1,"target":"doc","source":"# Hello","state":{"format":"rhemlet-state/v1","syntax":"local-draft-4","sourceDigest":"fnv1a32:01209266","parameters":{}},"locale":"en","colorScheme":"auto","hydrate":false}
</script>
```

Targets are resolved by `id`, never by an interpolated selector. Payload source is data, not executable markup. Raw `<script type="text/@rhemlet/engine">` text is deliberately not interpreted.

### `<rhemlet-doc>`

The IIFE registers a light-DOM custom element. Simple options are attributes; complex options are DOM properties.

```html
<rhemlet-doc src="./doc.rmd" locale="en" color-scheme="auto"></rhemlet-doc>
```

- Attributes: `src`, `source`, `locale`, `color-scheme`, `theme`.
- Properties: `source`, `state`, `documentId`, `randomSeed`, `componentState`, `urlPolicy`, `imageResolver`, `themes`.
- Events: `rhemlet-diagnostics` and `rhemlet-state-change`.
- `src` uses `fetch` with cancellation; an explicit source avoids network access.
- Disconnecting aborts fetches, removes subscriptions and the React root, and disposes the runtime. Two elements with the same source have independent state.

The element uses Light DOM so the existing document CSS, heading anchors and print styles apply. Shadow DOM is intentionally out of scope for this release.

## Export assets for hosts

Hosts that assemble exported or standalone HTML need the engine files themselves. `@rhemlet/engine/export-assets` is the supported way to find and read them:

```ts
import { listExportAssets, readExportAsset, resolveExportAsset } from '@rhemlet/engine/export-assets';

for (const asset of listExportAssets().assets) {
  console.log(asset.id, asset.specifier, asset.description);
}

const css = readExportAsset('base-css');
const runtimeUrl = resolveExportAsset('runtime'); // file URL
```

The manifest reports `protocol: 'rhemlet-export-assets/v1'` and a frozen entry list. Ids stay stable across releases:

| Id | Public specifier | Content |
| --- | --- | --- |
| `base-css` | `@rhemlet/engine/styles.css` | Document stylesheet |
| `print-css` | `@rhemlet/engine/print.css` | Print stylesheet |
| `notices` | `@rhemlet/engine/notices` | Third-party license notices |
| `package-json` | `@rhemlet/engine/package.json` | Package metadata, including the version exports record |
| `runtime` | `@rhemlet/engine/assets/standalone.js` | Standalone browser runtime |

`resolveExportAsset(id)` resolves the installed package through `import.meta.resolve` and returns a file URL; `readExportAsset(id)` returns the UTF-8 contents. Unknown ids throw a `TypeError`.

The stability contract covers the protocol string, the ids and the meaning of `specifier`. Tarball layout and the files behind an entry change between releases, so build tooling reads assets through this entry point instead of walking `node_modules/@rhemlet/engine`. The entry uses `node:fs` and belongs to Vite, build and CLI tooling; no browser, React, compiler or root entry imports it.

The demo's `vite.export-assets.ts` uses it to expose the stylesheet, print stylesheet, notices, package metadata and standalone runtime as build-time string modules.

## Security boundaries

- Core and React entry points keep React external. Only the standalone IIFE bundles React.
- The core entry remains React-free.
- State export and import use only public binding names and validated values.
- Exported HTML does not persist a reader's changes.
- The demo previews and exports images supplied through its document resource list. Missing references block HTML export until files are selected.
- The export format version is `rhemlet-html/v1`; inspect it in the generated meta tags.

## Bundle baseline

In the engine checkout, run `node scripts/verify-shareable.mjs` after building. It tests static-first hydration and reports the raw and gzip sizes. The current full-preset build sets the baseline for the current size limits.

| Artifact | Current baseline | Alarm |
| --- | --- | --- |
| `rhemlet-standalone.js` | 3.66 MiB / 1,135 KiB gzip | 4 MiB / 1,250 KiB gzip |
| `rhemlet-standalone.css` | 616 KiB / 293 KiB gzip | 680 KiB / 325 KiB gzip |

The generated HTML also contains the source, notices and any inlined images.

## Current scope

The CLI provides `build`, `lint`, and `migrate`. Export formats include interactive HTML, static HTML, and static PDF (preview). Standard HTML export supports state files and local raster inlining. Interactive HTML also supports component-state sidecars, standalone mount APIs, auto-mount, and the Web Component.


Single-file static-first hydration is covered by the Playwright Chromium checks and local Edge checks. Firefox, Safari/WebKit and general server-side hydration remain unverified and are not claimed as supported.
