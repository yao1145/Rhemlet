import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { parse, parseFragment } from 'parse5';
import { compileLocal } from '../src/local/compilation/compiler';
import { createLocalRuntime } from '../src/local/runtime/runtime';
import { createLocalStateFile } from '../src/local/runtime/state';
import { formatLocalDiagnostic } from '../src/local/configuration/diagnostics';
import * as html from '../src/local/html/html';
import {
  extendedFragmentDocument,
  extendedFragmentSandbox,
  sanitizeExtendedFragment,
} from '../src/local/html/extended-fragment';
import {
  normalizeHtmlDetailsChildren,
  splitHtmlDetailsChildren,
} from '../src/local/html/html-details';
import {
  LocalDocumentView,
  LocalReactiveDocument,
  type LocalUrlPolicy,
} from '../src/react/rendering/document/LocalDocumentView';
import { ExtendedHtmlFragment } from '../src/react/rendering/document/ExtendedHtmlFragment';
import { localWorkerOptionsKey, snapshotCompileOptions } from '../src/compiler/transport/worker-job';
import { prepareStandaloneDocument } from '../src/standalone/prepare';
import { createShareableHtml } from '../src/shareable';
import type { LocalCompileOptions, LocalHtmlPolicy, LocalNode } from '../src/local/types';

// parse5 normally repairs malformed HTML. Inject sentinel failures only for
// engine-failure boundary tests while passing everything else through.
vi.mock('parse5', async (importOriginal) => {
  const actual = await importOriginal<typeof import('parse5')>();
  return {
    ...actual,
    parseFragment: (source: any, options: any) => {
      if (typeof source === 'string' && source.startsWith('<table data-force-table-failure')) {
        throw new Error('Table parser failed');
      }
      return actual.parseFragment(source, options);
    },
    parse: (source: string, options: any) => {
      if (source.startsWith('<!-- force-parse-failure -->')) throw new Error('Parser failed');
      return actual.parse(source, options);
    },
    serializeOuter: (node: any, options: any) => {
      if (node.attrs?.some((attr: any) => attr.name === 'data-force-serialization-failure')) {
        throw new Error('Serializer failed');
      }
      return actual.serializeOuter(node, options);
    },
  };
});

type Mode = 'interactive' | 'static';

const attrs = (node: any): Record<string, string> =>
  Object.fromEntries((node?.attrs ?? []).map((attr: any) => [attr.name, attr.value]));
const classNames = (node: any): string[] =>
  (attrs(node).class ?? '').split(/\s+/).filter(Boolean);
const collect = (node: any, test: (node: any) => boolean): any[] => [
  ...(test(node) ? [node] : []),
  ...(node?.childNodes ?? []).flatMap((child: any) => collect(child, test)),
];
const elements = (node: any, tag: string): any[] => collect(node, (n) => n.tagName === tag);
const textOf = (node: any): string =>
  node?.nodeName === '#text'
    ? node.value ?? ''
    : (node?.childNodes ?? []).map(textOf).join('');
const flatText = (node: any): string => textOf(node).replace(/\s+/g, ' ').trim();
const flattenNodes = (nodes: LocalNode[]): LocalNode[] => nodes.flatMap((n) => [n, ...flattenNodes(n.children ?? [])]);

const extendedPolicy = (overrides: Partial<LocalHtmlPolicy> = {}): LocalHtmlPolicy => ({
  enableCss: true, enableJavaScript: false, enableExtendedHtml: true, ...overrides,
});

function renderDocument(
  source: string,
  options: { mode?: Mode; urlPolicy?: LocalUrlPolicy; allowWarnings?: boolean } = {},
) {
  const result = compileLocal(source);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  if (!options.allowWarnings) expect(result.diagnostics).toEqual([]);
  const runtime = createLocalRuntime(result.document);
  try {
    const markup = renderToStaticMarkup(
      <LocalDocumentView
        document={result.document}
        runtime={runtime}
        mode={options.mode ?? 'interactive'}
        urlPolicy={options.urlPolicy}
      />,
    );
    return { markup, tree: parseFragment(markup), document: result.document };
  } finally {
    runtime.dispose();
  }
}

interface DisclosurePresentation {
  label: string;
  expanded: string | null;
  panelHidden: boolean;
  panelText: string;
  static: boolean;
}

function disclosurePresentation(tree: any): DisclosurePresentation[] {
  return collect(tree, (node) => classNames(node).includes('local-disclosure')).map((disclosure) => {
    const heading = collect(
      disclosure,
      (node) => node.tagName === 'h3' && classNames(node).includes('local-disclosure-heading'),
    )[0];
    const trigger = collect(
      disclosure,
      (node) => node.tagName === 'button' && classNames(node).includes('local-disclosure-trigger'),
    )[0];
    const panel = collect(
      disclosure,
      (node) => classNames(node).includes('local-disclosure-panel'),
    )[0];
    const labelSpan = trigger
      ? (trigger.childNodes ?? []).find(
          (child: any) => child.tagName === 'span' && !classNames(child).includes('local-chevron'),
        )
      : undefined;
    return {
      label: flatText(labelSpan ?? trigger ?? heading),
      expanded: trigger ? attrs(trigger)['aria-expanded'] ?? null : null,
      panelHidden: panel ? Object.hasOwn(attrs(panel), 'hidden') : false,
      panelText: flatText(panel),
      static: classNames(disclosure).includes('local-static-disclosure'),
    };
  });
}

let nodeSerial = 0;
function makeNode(type: string, start: number, end: number, extra: Partial<LocalNode> = {}): LocalNode {
  nodeSerial += 1;
  return { type, id: `${type}-${nodeSerial}`, range: { start, end }, ...extra };
}

const MIXED_CAPABILITIES = [
  '<css>', 'h2 { color: #24549a; }', '</css>',
  '', '## People', '',
  '<slider bind="people" label="People" initial="2" min="1" max="20" css="max-width: 24rem; margin-block: 1rem">',
  '', 'People: {{ people }}', '',
  '<iframe title="Example" srcdoc="<p>Example</p>"></iframe>', '',
  '<javascript>', 'await rmd.set("people", 10)', '</javascript>',
].join('\n');

describe('details child normalization', () => {
  it('splits a summary out of a paragraph that also carries body text, without mutating input', () => {
    const before = makeNode('text', 0, 3, { value: 'pre' });
    const summary = makeNode('summary', 3, 15, { children: [makeNode('text', 12, 15, { value: '1145' })] });
    const after = makeNode('text', 15, 22, { value: ' tail' });
    const paragraph = makeNode('paragraph', 0, 22, { children: [before, summary, after] });
    const following = makeNode('paragraph', 22, 30, {
      children: [makeNode('text', 22, 30, { value: 'later' })],
    });
    const input = [paragraph, following];
    const snapshot = structuredClone(input);

    const { summary: extracted, body } = splitHtmlDetailsChildren(input);

    expect(extracted).toBe(summary);
    expect(body).toHaveLength(2);
    expect(body[0].type).toBe('paragraph');
    expect(body[0].id).toBe(paragraph.id);
    expect(body[0].children?.map((child) => child.id)).toEqual([before.id, after.id]);
    expect(body[0].range).toEqual({ start: 0, end: 22 });
    expect(body[1]).toBe(following);
    expect(input).toEqual(snapshot);
    expect(paragraph.children).toEqual([before, summary, after]);
  });

  it('narrows a split paragraph range to the remaining body text', () => {
    const summary = makeNode('summary', 0, 10, { children: [makeNode('text', 7, 10, { value: '1145' })] });
    const tail = makeNode('text', 10, 15, { value: '1145' });
    const paragraph = makeNode('paragraph', 0, 15, { children: [summary, tail] });

    const split = splitHtmlDetailsChildren([paragraph]);

    expect(split.summary).toBe(summary);
    expect(split.body).toHaveLength(1);
    expect(split.body[0].range).toEqual({ start: 10, end: 15 });
    expect(split.body[0].children).toEqual([tail]);
  });

  it('keeps every summary after the first one in the body', () => {
    const first = makeNode('summary', 0, 5);
    const middle = makeNode('text', 5, 10, { value: ' tail' });
    const second = makeNode('summary', 10, 15);
    const paragraph = makeNode('paragraph', 0, 15, { children: [first, middle, second] });

    const { summary, body } = splitHtmlDetailsChildren([paragraph]);

    expect(summary).toBe(first);
    expect(body).toHaveLength(1);
    expect(body[0].children).toEqual([middle, second]);
  });

  it('does not lift a nested details summary into the outer details', () => {
    const innerSummary = makeNode('summary', 2, 12, {
      children: [makeNode('text', 9, 12, { value: 'Inner' })],
    });
    const innerDetails = makeNode('details', 0, 20, { children: [innerSummary] });
    const outerBody = makeNode('paragraph', 20, 30, {
      children: [makeNode('text', 20, 30, { value: 'outer body' })],
    });

    const { summary, body } = splitHtmlDetailsChildren([innerDetails, outerBody]);

    expect(summary).toBeUndefined();
    expect(body).toEqual([innerDetails, outerBody]);

    const wrapped = makeNode('paragraph', 0, 30, { children: [innerDetails, outerBody] });
    expect(splitHtmlDetailsChildren([wrapped]).summary).toBeUndefined();
  });

  it('normalizes idempotently and keeps node identities stable', () => {
    const summary = makeNode('summary', 0, 10);
    const tail = makeNode('text', 10, 15, { value: '1145' });
    const paragraph = makeNode('paragraph', 0, 15, { children: [summary, tail] });

    const normalized = normalizeHtmlDetailsChildren([paragraph]);
    expect(normalized[0]).toBe(summary);
    expect(normalized[1].type).toBe('paragraph');
    expect(normalized[1].children).toEqual([tail]);

    const again = normalizeHtmlDetailsChildren(normalized);
    expect(again[0]).toBe(summary);
    expect(again[1]).toBe(normalized[1]);
    expect(again).toEqual(normalized);
  });
});

describe('HTML details rendering', () => {
  const noBlankLine = '<details>\n  <summary>1145</summary>\n  1145\n</details>';

  it('uses a summary wrapped with body text as the trigger and the rest as the panel', () => {
    const { tree } = renderDocument(noBlankLine);
    const [details] = disclosurePresentation(tree);

    expect(details).toMatchObject({
      label: '1145',
      expanded: 'false',
      panelHidden: true,
      panelText: '1145',
      static: false,
    });

    const panel = collect(tree, (item) => classNames(item).includes('local-disclosure-panel'))[0];
    expect(textOf(panel).match(/1145/g)).toHaveLength(1);
  });

  it('uses one empty-label accordion per details element', () => {
    const { tree } = renderDocument(noBlankLine);
    const accordions = collect(tree, (item) => classNames(item).includes('local-accordion'));

    expect(accordions).toHaveLength(1);
    expect(attrs(accordions[0])).toMatchObject({
      role: 'group',
      'aria-label': 'Accordion',
    });
    expect(collect(accordions[0], (item) => classNames(item).includes('local-disclosure'))).toHaveLength(1);
  });

  it('matches the equivalent accordion/disclosure presentation in interactive mode', () => {
    const native = disclosurePresentation(renderDocument(noBlankLine).tree);
    const rmd = disclosurePresentation(
      renderDocument('<accordion>\n\n<disclosure label="1145">\n\n1145\n\n</disclosure>\n\n</accordion>').tree,
    );

    expect(native).toEqual(rmd);
  });

  it('matches the equivalent accordion/disclosure presentation in static SSR', () => {
    const native = disclosurePresentation(renderDocument(noBlankLine, { mode: 'static' }).tree);
    const rmd = disclosurePresentation(
      renderDocument('<accordion>\n\n<disclosure label="1145">\n\n1145\n\n</disclosure>\n\n</accordion>', { mode: 'static' }).tree,
    );

    expect(native).toEqual(rmd);
    expect(native[0]).toMatchObject({ label: '1145', expanded: null, panelHidden: false, static: true });
  });

  it('keeps a blank-line source working with a direct summary child', () => {
    const { tree } = renderDocument('<details>\n<summary>1145</summary>\n\n1145\n\n</details>');
    expect(disclosurePresentation(tree)).toEqual([
      { label: '1145', expanded: 'false', panelHidden: true, panelText: '1145', static: false },
    ]);
  });

  it('preserves rich inline summary content in the trigger', () => {
    const { tree } = renderDocument(
      '<details open><summary>Read <strong>more</strong></summary>\n\nBody **text**\n</details>',
    );
    const trigger = collect(
      tree,
      (item) => item.tagName === 'button' && classNames(item).includes('local-disclosure-trigger'),
    )[0];
    const panel = collect(tree, (item) => classNames(item).includes('local-disclosure-panel'))[0];

    expect(flatText(trigger)).toContain('Read more');
    expect(collect(trigger, (item) => item.tagName === 'strong')).toHaveLength(1);
    expect(attrs(trigger)['aria-expanded']).toBe('true');
    expect(Object.hasOwn(attrs(panel), 'hidden')).toBe(false);
    expect(flatText(panel)).toContain('Body text');
  });

  it('keeps body text that follows a summary in the same paragraph', () => {
    const { tree } = renderDocument('<details>\n  <summary>Head</summary>\n  tail after\n</details>');
    const [details] = disclosurePresentation(tree);
    expect(details).toMatchObject({ label: 'Head', panelText: 'tail after' });
  });

  it('recurses into nested details without stealing the outer or inner summary', () => {
    const { tree } = renderDocument(
      '<details>\n\n<details><summary>Inner</summary>\n\ninner body\n</details>\n</details>',
      { mode: 'static' },
    );
    const details = disclosurePresentation(tree);

    expect(details).toHaveLength(2);
    expect(details[0].label).toBe('Details');
    expect(details[0].panelText).toContain('Inner');
    expect(details[1].label).toBe('Inner');
    expect(details[1].panelText).toContain('inner body');

    const labelled = disclosurePresentation(
      renderDocument(
        '<details>\n<summary>Outer</summary>\n\n<details>\n<summary>Inner</summary>\n\ninner\n</details>\n</details>',
        { mode: 'static' },
      ).tree,
    );
    expect(labelled.map((item) => item.label)).toEqual(['Outer', 'Inner']);
  });

  it('falls back to a details label when the summary is missing', () => {
    const { tree } = renderDocument('<details>\n\nOnly body\n</details>');
    expect(disclosurePresentation(tree)).toEqual([
      { label: 'Details', expanded: 'false', panelHidden: true, panelText: 'Only body', static: false },
    ]);
  });

  it.each([
    ['<details open>', 'true'],
    ['<details open="false">', 'true'],
    ['<details>', 'false'],
  ])('treats open as boolean presence: %s', (openTag, expected) => {
    const { tree } = renderDocument(`${openTag}<summary>A</summary>\n\nB\n</details>`);
    const [details] = disclosurePresentation(tree);
    const panel = collect(tree, (item) => classNames(item).includes('local-disclosure-panel'))[0];

    expect(details.expanded).toBe(expected);
    expect(Object.hasOwn(attrs(panel), 'hidden')).toBe(expected === 'false');
  });

  it('renders static mode without a button trigger and with every panel visible', () => {
    const { tree, markup } = renderDocument(
      '<details open><summary>Read <strong>more</strong></summary>\n\nBody\n</details>',
      { mode: 'static' },
    );
    const [details] = disclosurePresentation(tree);

    expect(markup).not.toContain('<button');
    const staticTriggers = collect(
      tree,
      (item) => item.tagName === 'span' && classNames(item).includes('local-static-disclosure-trigger'),
    );
    expect(staticTriggers).toHaveLength(1);
    expect(classNames(staticTriggers[0])).toContain('local-disclosure-trigger');
    expect(
      collect(staticTriggers[0], (item) => item.tagName === 'svg' && classNames(item).includes('local-chevron') && classNames(item).includes('is-open')),
    ).toHaveLength(1);
    expect(collect(tree, (item) => classNames(item).includes('local-disclosure-body'))).toHaveLength(1);
    expect(details).toMatchObject({
      label: 'Read more',
      expanded: null,
      panelHidden: false,
      panelText: 'Body',
      static: true,
    });
  });

  it('keeps P0 ids and data attributes on the disclosure', () => {
    const { tree } = renderDocument(
      '<details id="proof" data-test="kept" open><summary>A</summary>\n\nB\n</details>',
    );
    const disclosure = collect(tree, (item) => classNames(item).includes('local-disclosure'))[0];
    const disclosureAttrs = attrs(disclosure);

    expect(disclosureAttrs.id).toContain('proof');
    expect(disclosureAttrs['data-test']).toBe('kept');
  });
});

describe('V3 Rust HTML Islands', () => {
  it('compiles pure static Markdown into htmlIsland nodes when htmlIslands is enabled', () => {
    const source = [
      '# Title',
      '',
      'A paragraph with **bold**, *italic*, ~~strike~~, `inline()`, and [link](https://example.com).',
      '',
      '| Col A | Col B |',
      '| :--- | ---: |',
      '| `foo` | 42 |',
      '',
      '- item 1',
      '- item 2',
      '',
      '> quote text',
      '',
      '---',
      '',
      '```js',
      'const x = 1 < 2 && 3 > 0;',
      '```',
    ].join('\n');

    const standard = compileLocal(source);
    const islands = compileLocal(source, { htmlIslands: true });
    expect(standard.ok).toBe(true);
    expect(islands.ok).toBe(true);
    if (!islands.ok) return;

    expect(islands.document.requiresRuntime).toBe(false);
    expect(islands.document.nodes.length).toBeGreaterThan(0);
    expect(islands.document.nodes.every((n) => n.type === 'htmlIsland')).toBe(true);
    const htmlStr = islands.document.nodes.map((n) => n.value ?? '').join('');
    expect(htmlStr).toContain('<h1 id="__RHM_NS__title">Title</h1>');
    expect(htmlStr).toContain('<strong>bold</strong>');
    expect(htmlStr).toContain('<em>italic</em>');
    expect(htmlStr).toContain('<del>strike</del>');
    expect(htmlStr).toContain('<code class="md-inline-code">inline()</code>');
    expect(htmlStr).toContain('target="_blank" rel="noopener noreferrer"');
    expect(htmlStr).toContain('<table class="md-table">');
    expect(htmlStr).toContain('data-rhm-island-code="1"');
    expect(htmlStr).toContain('const x = 1 &lt; 2 &amp;&amp; 3 &gt; 0;');
  });

  it('bails out unsafe URLs to React so link rejection remains enforced', () => {
    const source = '# Safe\n\n[bad](javascript:alert(1))\n\nSafe paragraph after.';
    const res = compileLocal(source, { htmlIslands: true });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const htmlStr = res.document.nodes.filter((n) => n.type === 'htmlIsland').map((n) => n.value ?? '').join('');
    expect(htmlStr).not.toContain('javascript:');
    expect(res.document.nodes.some((n) => n.type === 'paragraph')).toBe(true);

    const rendered = renderToStaticMarkup(createElement(LocalReactiveDocument, { source }));
    expect(rendered).toContain('md-link-rejected');
    expect(rendered).not.toContain('href="javascript:');
  });

  it('renders mixed static HTML islands alongside interactive React controls seamlessly', () => {
    const source = [
      '# Calculator',
      '',
      'Static intro paragraph with **emphasis**.',
      '',
      '<slider bind="count" label="Count" initial="2" min="1" max="10" step="1">',
      '',
      'Current value: {{ count * 10 }}',
      '',
      '## Summary',
      '',
      'Static outro paragraph.',
    ].join('\n');

    const rendered = renderToStaticMarkup(createElement(LocalReactiveDocument, { source }));
    expect(rendered).toContain('data-rhm-html-island=""');
    expect(rendered).toContain('>Calculator</h1>');
    expect(rendered).toContain('>Summary</h2>');
    expect(rendered).toContain('Current value:');
    expect(rendered).toContain('>20<');
    expect(rendered).not.toContain('__RHM_NS__');
  });

  it('keeps explicit compilerBackend="v2" on pure React node rendering without htmlIsland', () => {
    const source = '# Plain\n\nParagraph text.';
    const rendered = renderToStaticMarkup(createElement(LocalReactiveDocument, { source, compilerBackend: 'v2' }));
    expect(rendered).not.toContain('data-rhm-html-island');
    expect(rendered).toContain('<span>Plain</span></h1>');
  });

  it('supports markdownBreaks: true inside HTML islands and preserves htmlIslands across worker snapshots', () => {
    const source = '# Breaks\n\nLine one\nLine two\n\n> Quote one\n> Quote two';
    const res = compileLocal(source, { markdownBreaks: true, htmlIslands: true });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.document.nodes.every((n) => n.type === 'htmlIsland')).toBe(true);
    const htmlStr = res.document.nodes.map((n) => n.value ?? '').join('');
    expect(htmlStr).toContain('Line one<br>Line two');
    expect(htmlStr).toContain('Quote one<br>Quote two');

    const snapped = snapshotCompileOptions({ markdownBreaks: true, htmlIslands: { includeCodeBlocks: true, locale: 'zh' } });
    expect(snapped?.htmlIslands).toEqual({ includeCodeBlocks: true, locale: 'zh' });
    expect(localWorkerOptionsKey({ htmlIslands: true })).not.toBe(localWorkerOptionsKey({ htmlIslands: false }));
  });

  it('records heading metadata on htmlIsland nodes and attaches source markers only when navigation is enabled', () => {
    const source = '# Alpha\n\nIntro text.\n\n## **Beta**   Section\n\nBody.\n\n## Alpha';
    const res = compileLocal(source, { htmlIslands: true });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const headings = res.document.nodes.flatMap((n) => n.islandMeta?.headings ?? []);
    expect(headings.map((h) => ({ depth: h.depth, title: h.title, slug: h.slug, slice: source.slice(h.range.start, h.range.end) }))).toEqual([
      { depth: 1, title: 'Alpha', slug: 'alpha', slice: '# Alpha' },
      { depth: 2, title: 'Beta Section', slug: 'beta-section', slice: '## **Beta**   Section' },
      { depth: 2, title: 'Alpha', slug: 'alpha-1', slice: '## Alpha' },
    ]);

    const runtime = createLocalRuntime(res.document);
    try {
      const previewMarkup = renderToStaticMarkup(createElement(LocalDocumentView, { document: res.document, runtime }));
      expect(previewMarkup).not.toContain('data-rhm-source-start');

      const splitMarkup = renderToStaticMarkup(createElement(LocalDocumentView, {
        document: res.document,
        runtime,
        onSourceNavigate: () => {},
      }));
      expect(splitMarkup).toContain('data-rhm-source-type="heading"');
      expect(splitMarkup).toContain(`data-rhm-source-node="${headings[1].id}"`);
      expect(splitMarkup).toContain(`data-rhm-source-start="${headings[1].range.start}"`);
      expect(splitMarkup).toContain(`data-rhm-source-end="${headings[1].range.end}"`);
    } finally {
      runtime.dispose();
    }
  });
});

describe('independent document capability contract', () => {
  it('rejects an Extended HTML snapshot when exporting with the capability off', () => {
    const source = '<dl><dt>Term</dt><dd>Definition</dd></dl>';
    const result = compileLocal(source, { enableExtendedHtml: true });
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    const { document } = result;
    const runtime = createLocalRuntime(document);
    try {
      const staticMarkup = renderToStaticMarkup(
        <LocalDocumentView document={document} runtime={runtime} mode="static" capabilityGrants={{ enableExtendedHtml: true }} />,
      );
      expect(staticMarkup).toContain('<dl>');
      expect(() => createShareableHtml({
        title: 'HTML snapshot',
        source,
        staticMarkup,
        state: createLocalStateFile(document, runtime.snapshot().state),
        mode: 'static',
        css: 'article{}',
        compileOptions: { enableExtendedHtml: false },
      })).toThrow(/Extended HTML/i);
    } finally { runtime.dispose(); }
  });

  it.each([
    '<css>h2 { color: red; }</css>\n\n## People',
    '<slider bind="people" label="People" css="margin-left:3px">',
  ])('checks the static snapshot CSS grant before exporting %s', (source) => {
    const result = compileLocal(source);
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    const { document } = result;
    const runtime = createLocalRuntime(document);
    try {
      const markup = (enableCss: boolean) => renderToStaticMarkup(
        <LocalDocumentView document={document} runtime={runtime} mode="static" capabilityGrants={{ enableCss }} />,
      );
      const options = {
        title: 'CSS snapshot',
        source,
        state: createLocalStateFile(document, runtime.snapshot().state),
        css: 'article{}',
        mode: 'static' as const,
        compileOptions: { enableCss: false },
      };
      expect(() => createShareableHtml({ ...options, staticMarkup: markup(true) })).toThrow(/author CSS/i);
      expect(createShareableHtml({ ...options, staticMarkup: markup(false) })).not.toMatch(/@scope|margin-left:3px/);
    } finally { runtime.dispose(); }
  });

  it('renders P0 HTML with Markdown and live bindings in the default path', () => {
    const result = compileLocal(
      '<details open><summary>Read <strong>more</strong></summary>\n\n# Heading\n\n<sup>2</sup> <sub>n</sub>\n\n<counter bind="count" label="Count" initial="2">\n\nValue: {{ count }}\n</details>',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics).toEqual([]);
    const runtime = createLocalRuntime(result.document);
    try {
      const markup = renderToStaticMarkup(<LocalDocumentView document={result.document} runtime={runtime} />);
      expect(markup).toContain('<strong>');
      expect(markup).toContain('<sup>');
      expect(markup).toContain('<sub>');
      expect(markup).toContain('aria-expanded="true"');
      expect(markup).toContain('Heading');
      expect(runtime.getParameter('count')).toBe(2);
    } finally { runtime.dispose(); }
  });

  it.each(Array.from({ length: 8 }, (_, policyBits) => ({
    enableCss: Boolean(policyBits & 1),
    enableJavaScript: Boolean(policyBits & 2),
    enableExtendedHtml: Boolean(policyBits & 4),
  })))('keeps Rhemlet bindings and independently applies $enableCss/$enableJavaScript/$enableExtendedHtml', (options) => {
    const result = compileLocal(MIXED_CAPABILITIES, options);
    if (!result.ok) throw new Error(result.diagnostics.map((item) => item.message).join('\n'));
    expect(result.document.html).toBeUndefined();
    expect(result.document.bindings.people.initial).toBe(2);
    expect(Boolean(result.document.capabilities?.scripts.length)).toBe(options.enableJavaScript);
    const runtime = createLocalRuntime(result.document);
    try {
      expect(runtime.setParameter('people', 12)).toEqual([]);
      const markup = renderToStaticMarkup(
        <LocalDocumentView document={result.document} runtime={runtime} capabilityGrants={options} mode="static" />,
      );
      expect(markup).toMatch(/<h2[^>]*><span>People<\/span><\/h2>/);
      expect(markup).toContain('<p><span>People: </span><span class="local-interpolation">12</span></p>');
      expect(markup.includes('data-rhm-author-css')).toBe(options.enableCss);
      expect(markup.includes('max-width:24rem')).toBe(options.enableCss);
      expect(markup.includes('<iframe')).toBe(options.enableExtendedHtml);
      expect(markup).not.toContain('allow-scripts');
      expect(markup).not.toContain('await rmd.set');
    } finally { runtime.dispose(); }
  });

  it('keeps an extended HTML budget failure global', () => {
    const source = '<dl><dt>A</dt><dd>B</dd><dt>C</dt><dd>D</dd></dl>';
    const result = compileLocal(source, { enableExtendedHtml: true, limits: { maxSyntaxNodes: 4 } });
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'local.budget', severity: 'error', messageKey: 'local.budget.nodes',
    }));
  });

  it('rejects non-boolean capability flags', () => {
    const result = compileLocal('text', { enableCss: 'false' } as unknown as LocalCompileOptions);
    expect(result.ok).toBe(false);
  });

  it.each([true, false])('preserves extension-owned css properties with author CSS %s', (enableCss) => {
    const result = compileLocal('<widget css="custom-value">', {
      enableCss,
      hostComponents: [{ name: 'widget', form: 'leaf', props: { css: { kind: 'string' } } }],
    });
    if (!result.ok) throw new Error(result.diagnostics.map((item) => item.message).join('\n'));
    expect(result.document.nodes[0]).toMatchObject({ name: 'widget', attrs: { css: 'custom-value' } });
    expect(result.document.capabilities?.componentStyles).toBeUndefined();
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'local.author.css-owned', range: { start: 8, end: 26 },
    }));
  });

  it('uses the default CSS grant and requires separate opt-in for precompiled extended fragments', () => {
    const result = compileLocal(MIXED_CAPABILITIES, { enableExtendedHtml: true });
    if (!result.ok) throw new Error(result.diagnostics.map((item) => item.message).join('\n'));
    expect(result.document.capabilities?.policy).toEqual({
      enableCss: true, enableJavaScript: false, enableExtendedHtml: true,
    });
    const runtime = createLocalRuntime(result.document);
    try {
      const markup = renderToStaticMarkup(<LocalDocumentView document={result.document} runtime={runtime} />);
      expect(markup).toContain('data-rhm-author-css');
      expect(markup).not.toContain('<iframe');
      expect(markup).toContain('&lt;iframe');
    } finally { runtime.dispose(); }
  });
});

describe('P0 HTML renderer', () => {
  it.each([
    ['_self', 'nofollow', '_self', 'nofollow'],
    ['_blank', 'nofollow sponsored', '_blank', 'nofollow sponsored noopener noreferrer'],
    ['_BLANK', 'NOOPENER opener ugc', '_BLANK', 'NOOPENER ugc noreferrer'],
    ['reader', 'help', 'reader', 'help'],
    ['', '', '', ''],
  ])('preserves authored target=%s and rel=%s', (target, rel, expectedTarget, expectedRel) => {
    const source = `<a href="https://example.com" target="${target}" rel="${rel}">**Read**</a>`;
    const result = compileLocal(source);
    expect(result.diagnostics).toEqual([]);
    const { tree } = renderDocument(source);
    const link = elements(tree, 'a')[0];
    expect(attrs(link)).toMatchObject({ href: 'https://example.com', target: expectedTarget, rel: expectedRel });
    expect(elements(link, 'strong')).toHaveLength(1);
  });

  it('supports rel without target and preserves default external link behavior', () => {
    const { tree } = renderDocument('<a href="/docs" rel="help next">Docs</a> [External](https://example.com)');
    const [internal, external] = elements(tree, 'a');
    expect(attrs(internal)).toMatchObject({ href: '/docs', rel: 'help next' });
    expect(attrs(internal).target).toBeUndefined();
    expect(attrs(external)).toMatchObject({ target: '_blank', rel: 'noopener noreferrer' });
  });

  it('secures relative blank links too and keeps URL rejection in place', () => {
    const { tree } = renderDocument('<a href="/docs" target="_blank">Docs</a>');
    expect(attrs(elements(tree, 'a')[0])).toMatchObject({ target: '_blank', rel: 'noopener noreferrer' });
    const rejected = renderDocument('<a href="https://example.com" target="_self" rel="nofollow">Blocked</a>', { urlPolicy: () => false });
    expect(elements(rejected.tree, 'a')).toHaveLength(0);
    expect(attrs(elements(rejected.tree, 'span').find((n) => attrs(n).class === 'md-link-rejected')).target).toBeUndefined();
  });

  it.each(['div', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])('renders validated alignment on %s without switching the document route', (tag) => {
    for (const align of ['left', 'center', 'right', 'justify']) {
      const source = `<${tag} align=" ${align.toUpperCase()} ">你好 **Markdown**</${tag}>`;
      const { tree, document } = renderDocument(source);
      expect(document.html).toBeUndefined();
      const element = elements(tree, tag).find((node) => attrs(node).align === align);
      expect(element).toBeDefined();
      expect(elements(element, 'strong')).toHaveLength(1);
    }
  });

  it('keeps nested alignment and reactive content independent', () => {
    const source = '<counter bind="count" label="Count" initial="2">\n\n<div align=center>你好 {{ count }}\n\n<p align=right>Inner</p>\n</div>';
    const result = compileLocal(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics).toEqual([]);
    const runtime = createLocalRuntime(result.document);
    try {
      runtime.setParameter('count', 4);
      const tree = parseFragment(renderToStaticMarkup(<LocalDocumentView document={result.document} runtime={runtime} />));
      expect(elements(tree, 'div').filter((node) => attrs(node).align === 'center')).toHaveLength(1);
      expect(elements(tree, 'p').filter((node) => attrs(node).align === 'right')).toHaveLength(1);
      expect(runtime.text('你好 {{ count }}')).toBe('你好 4');
    } finally { runtime.dispose(); }
  });

  it.each(['center;color:red', '{{ alignment }}', '', 'middle', 'url(javascript:alert(1))'])('keeps invalid alignment inert: %s', (align) => {
    const source = `<div align="${align}">你好</div>`;
    const result = compileLocal(source);
    expect(result.ok).toBe(true);
    expect(result.diagnostics.some((d) => d.code === 'local.html.fallback')).toBe(true);
    const { tree } = renderDocument(source, { allowWarnings: true });
    expect(elements(tree, 'div').some((node) => attrs(node).align !== undefined)).toBe(false);
  });

  it('reuses headings, lists, quotes and safe scoped attributes', () => {
    const source = '<div id="section" lang="zh"><h1>Title</h1><h2>Subtitle</h2><p><strong title="&alpha; &amp;">Bold</strong> <em>Emphasis</em><del>Deleted</del><u>Underlined</u><mark>Marked</mark><br><sup>2</sup><sub>n</sub></p><hr><blockquote>Quote</blockquote><ol start="3"><li>First</li><li>Second</li></ol><ul><li>Item</li></ul></div>\n\n<a href="#section">Jump</a>';
    const { tree } = renderDocument(source);
    expect(elements(tree, 'h1')).toHaveLength(1);
    expect(elements(tree, 'h2')).toHaveLength(1);
    expect(elements(tree, 'li')).toHaveLength(3);
    expect(attrs(elements(tree, 'ol')[0]).start).toBe('3');
    expect(attrs(elements(tree, 'strong')[0]).title).toBe('α &');
    const section = elements(tree, 'div').find((node) => attrs(node).lang === 'zh');
    expect(attrs(section).id).not.toBe('section');
    expect(attrs(elements(tree, 'a')[0]).href).toBe(`#${attrs(section).id}`);
  });

  it('keeps code literal and preserves pre attributes', () => {
    const { markup, tree } = renderDocument('<pre id="code" title="Example"><code>&lt;script&gt;bad()&lt;/script&gt; {{ unknown }}</code></pre>\n\n<code>&alpha; &#xD800; &lt;b&gt;</code>');
    expect(elements(tree, 'script')).toHaveLength(0);
    expect(attrs(elements(tree, 'pre')[0]).title).toBe('Example');
    expect(attrs(elements(tree, 'pre')[0]).id).toContain('-code');
    expect(markup).toContain('{{ unknown }}');
    expect(markup).toContain('α \uFFFD &lt;b&gt;');
  });

  it('uses the existing image URL policy and retains allowed dimensions and attributes', () => {
    const source = '<img src="https://images.example.test/a.png" alt="Image" width="120" height="80" title="Caption" id="image">';
    expect(elements(renderDocument(source).tree, 'img')).toHaveLength(0);
    const { tree } = renderDocument(source, { urlPolicy: (_url, kind) => kind === 'image' });
    const image = attrs(elements(tree, 'img')[0]);
    expect(image).toMatchObject({ width: '120', height: '80', alt: 'Image', title: 'Caption' });
    expect(image.id).toContain('-image');
    expect(image.referrerpolicy).toBe('no-referrer');
  });
});

describe('P0 HTML attribute decoding and raw code NUL handling', () => {
  const compiledNodes = (source: string): LocalNode[] => {
    const result = compileLocal(source);
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    return flattenNodes(result.document.nodes);
  };
  const codeValues = (source: string): (string | undefined)[] =>
    compiledNodes(source).filter((node) => node.type === 'inlineCode' || node.type === 'code').map((node) => node.value);

  it('decodes attribute values with the attribute-value grammar', () => {
    const { tree } = renderDocument('<a href="https://e.example/?a=1&copy=2&not=3&lang=zh" title="&amp;&#x26;&copy;&copy &lt;&quot;">x</a> <a href=\'https://e.example/?q="&amp;x\'>y</a>');
    const [first, second] = elements(tree, 'a');
    expect(attrs(first).href).toBe('https://e.example/?a=1&copy=2&not=3&lang=zh');
    expect(attrs(first).title).toBe('&&©© <"');
    expect(attrs(second).href).toBe('https://e.example/?q="&x');
  });

  it.each(['jav&#x61;script:alert(1)', 'javascript&colon;alert(1)', '&#x6A;avascript:alert(1)', 'java&#x09;script:alert(1)'])(
    'still rejects an unsafe URL hidden behind character references: %s',
    (href) => {
      const source = `<a href="${href}">x</a>`;
      expect(compileLocal(source).diagnostics.map((d) => d.code)).toContain('local.html.fallback');
      expect(elements(renderDocument(source, { allowWarnings: true }).tree, 'a')).toHaveLength(0);
    },
  );

  it('keeps the first of duplicate attributes, as HTML does', () => {
    const { tree } = renderDocument('<a href="https://a.example/" href="https://b.example/" title="one" title="two">x</a>\n\n<p align="left" align="right">y</p>');
    expect(attrs(elements(tree, 'a')[0])).toMatchObject({ href: 'https://a.example/', title: 'one' });
    expect(elements(tree, 'p').map((node) => attrs(node).align).filter(Boolean)).toEqual(['left']);
  });

  it('still rejects an unsafe duplicate attribute value', () => {
    const source = '<a href="https://a.example/" href="javascript:alert(1)">x</a>';
    expect(compileLocal(source).diagnostics.map((d) => d.code)).toContain('local.html.fallback');
    expect(elements(renderDocument(source, { allowWarnings: true }).tree, 'a')).toHaveLength(0);
  });

  it.each([
    ['<code>a\0b</code>', 'a\uFFFDb'],
    ['<code>a\0b&amp;</code>', 'a\uFFFDb&'],
    ['<code>a&#0;b</code>', 'a\uFFFDb'],
    ['<pre>a\0b</pre>', 'a\uFFFDb'],
    ['<pre><code>a\0b&amp;</code></pre>', 'a\uFFFDb&'],
  ])('replaces NUL with U+FFFD in %j', (source, expected) => {
    expect(codeValues(source)).toEqual([expected]);
  });

  it.each(['<span title="a\0b">x</span>', '<span title="a\0b&amp;">x</span>'])('replaces NUL with U+FFFD in attribute %j', (source) => {
    const title = compiledNodes(source).find((node) => node.attrs?.title)?.attrs?.title;
    expect(title?.startsWith('a\uFFFDb')).toBe(true);
  });
});

describe('native HTML engine failure fallback', () => {
  it('isolates an engine failure in a native table from surrounding Markdown', () => {
    const fragment = '<table data-force-table-failure><tr><td>{{ missing }}</td></tr></table>';
    const result = compileLocal(`# Before\n\n${fragment}\n\n# After`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'local.html.fallback', severity: 'warning' }));
    const runtime = createLocalRuntime(result.document);
    try {
      const markup = renderToStaticMarkup(<LocalDocumentView document={result.document} runtime={runtime} />);
      const tree = parseFragment(markup);
      expect(elements(tree, 'h1').map(textOf)).toEqual(['Before', 'After']);
      expect(textOf(tree)).toContain(fragment);
      expect(elements(tree, 'table')).toHaveLength(0);
    } finally { runtime.dispose(); }
  });

  it.each([
    '<!-- force-parse-failure -->\n<script>window.bad = true</script>',
    '<p data-force-serialization-failure>Text &amp; source</p>',
  ])('returns inert full source after an engine failure: %s', (source) => {
    const htmlPolicy = { enableCss: true, enableJavaScript: true, enableExtendedHtml: false };
    const result = html.sanitizeLocalHtmlDocument(source, htmlPolicy, 100);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'local.parse', severity: 'error' }));
    expect(elements(parseFragment(result.markup), 'pre').map(textOf)).toEqual([source]);
    expect(elements(parseFragment(result.markup), 'script')).toHaveLength(0);
    const { document } = prepareStandaloneDocument(source, undefined, undefined, htmlPolicy, undefined, true);
    const runtime = createLocalRuntime(document);
    try {
      const markup = renderToStaticMarkup(<LocalDocumentView document={document} runtime={runtime} />);
      expect(elements(parseFragment(markup), 'pre').map(textOf)).toEqual([source]);
      expect(elements(parseFragment(markup), 'iframe')).toHaveLength(0);
    } finally { runtime.dispose(); }
  });

  it('also falls back when an already compiled document fails render-time sanitization', () => {
    const compiled = prepareStandaloneDocument('<p>Valid</p>', undefined, undefined, { enableCss: true }, undefined, true);
    const source = '<!-- force-parse-failure -->\n<p>Source</p>';
    const document = { ...compiled.document, source };
    const runtime = createLocalRuntime(document);
    try {
      const markup = renderToStaticMarkup(<LocalDocumentView document={document} runtime={runtime} />);
      expect(elements(parseFragment(markup), 'pre').map(textOf)).toEqual([source]);
    } finally { runtime.dispose(); }
  });

  it.each([
    '<!-- force-parse-failure --><p>Nested</p>',
    '<p data-force-serialization-failure>Nested</p>',
  ])('reports safe srcdoc engine fallback without failing its host: %s', (nested) => {
    const encoded = nested.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    const source = `<iframe srcdoc="${encoded}"></iframe>`;
    const result = prepareStandaloneDocument(source, undefined, undefined, { enableExtendedHtml: true }, undefined, true);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'local.html.fallback', severity: 'warning' }));
    const frame = elements(parseFragment(result.document.nodes[0].value!), 'iframe')[0];
    const srcdoc = frame.attrs.find((attr: any) => attr.name === 'srcdoc').value;
    expect(elements(parseFragment(srcdoc), 'pre').map(textOf)).toEqual([nested]);
  });
});

describe('native HTML source fallback', () => {
  it.each([
    '<table><tr><td colspan="bad">{{ missing }}</td></tr></table>',
    '<table><caption>A</caption><caption>B</caption><tr><td>A</td></tr></table>',
    '<div align="middle">**Uncompiled** {{ missing }}</div>',
    '<div style="color:red">原文 {{ missing }}',
    '<div unsupported="x">原文 {{ missing }}',
    '<meta name="description" content="{{ missing }}">',
    '<article>**Uncompiled** {{ missing }}',
    '<ARTICLE>**Uncompiled** {{ missing }}</article>',
    '<DIV title="unclosed',
  ])('keeps unsupported HTML inert without disabling nearby controls: %s', (fragment) => {
    const source = `Before\n\n${fragment}\n\n<counter bind="count" label="Count" initial="2">\n\nAfter {{ count }}`;
    const result = compileLocal(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.every((d) => d.severity === 'warning')).toBe(true);
    const literal = flattenNodes(result.document.nodes).find((n) => n.type === 'fallback');
    expect(literal?.value).toBe(fragment);
    expect(source.slice(literal!.range.start, literal!.range.end)).toBe(fragment);
    const runtime = createLocalRuntime(result.document);
    try {
      runtime.setParameter('count', 3);
      const markup = renderToStaticMarkup(<LocalDocumentView document={result.document} runtime={runtime} />);
      const tree = parseFragment(markup);
      expect(textOf(tree)).toContain(fragment);
      expect(elements(tree, 'table')).toHaveLength(0);
      expect(textOf(tree)).toContain('After 3');
    } finally { runtime.dispose(); }
  });

  it.each(['<article>', '<div style="color:red">', '<div unsupported="x">'])('keeps an unclosed native fragment inside its Rhemlet parent: %s', (opening) => {
    const fragment = `${opening}**Raw** {{ missing }}\n`;
    const source = `<card title="Host">\n${fragment}</card>\n\n<counter bind="n" label="Count" initial="2">`;
    const result = compileLocal(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(flattenNodes(result.document.nodes).find((n) => n.type === 'fallback')?.value).toBe(fragment);
    expect(result.document.bindings.n).toBeDefined();
  });

  it('falls back one invalid native element in the sandbox while retaining its siblings', () => {
    const fragment = '<div unsupported="value">  **Raw**\n{{ missing }} <script>window.bad = true</script></div>';
    const source = `<p>Before</p>${fragment}<p>After</p>`;
    const result = html.sanitizeLocalHtmlDocument(source, { enableCss: true, enableJavaScript: false, enableExtendedHtml: false }, 100);
    const tree = parseFragment(result.markup);
    expect(elements(tree, 'div')).toHaveLength(0);
    expect(elements(tree, 'script')).toHaveLength(0);
    expect(textOf(tree)).toContain(fragment);
    expect(elements(tree, 'p').map(textOf)).toEqual(['Before', 'After']);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'local.html.fallback', severity: 'warning' }));
  });

  it('reports an Rhemlet syntax budget failure with author capabilities enabled', () => {
    const source = '<p>Before</p>\n<script>window.bad = true</script>\n<p>{{ literal }}</p>';
    const options = { enableCss: true, enableJavaScript: true, limits: { maxSyntaxNodes: 1 } };
    expect(compileLocal(source, options).ok).toBe(false);
    const markup = renderToStaticMarkup(<LocalReactiveDocument source={source} compileOptions={options} />);
    const tree = parseFragment(markup);
    expect(elements(tree, 'iframe')).toHaveLength(0);
    expect(elements(tree, 'script')).toHaveLength(0);
    expect(markup).toContain('local-inactive');
  });

  it('returns literal markup as well as diagnostics from native sanitization failures', () => {
    const source = '\n<p>A</p>\n<p>B &amp; C</p>';
    const result = html.sanitizeLocalHtmlDocument(source, { enableCss: true, enableJavaScript: false, enableExtendedHtml: false }, 1);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ severity: 'error', code: 'local.budget' }));
    expect(elements(parseFragment(result.markup), 'pre').map(textOf)).toEqual([source]);
  });

  it('keeps standalone mounts literal after a native compilation failure', () => {
    const source = '<p>Source</p>\n<script>window.bad = true</script>';
    const prepared = prepareStandaloneDocument(
      source,
      undefined,
      undefined,
      { enableJavaScript: true, limits: { maxSyntaxNodes: 1 } },
      undefined,
      true,
    );
    expect(prepared.diagnostics).toContainEqual(expect.objectContaining({ code: 'local.budget', severity: 'error' }));
    const runtime = createLocalRuntime(prepared.document);
    try {
      const markup = renderToStaticMarkup(<LocalDocumentView document={prepared.document} runtime={runtime} />);
      const tree = parseFragment(markup);
      expect(elements(tree, 'iframe')).toHaveLength(0);
      expect(elements(tree, 'script')).toHaveLength(0);
      expect(elements(tree, 'pre').map(textOf)).toEqual([source]);
    } finally { runtime.dispose(); }
  });

  it('retains strict component and host-option errors', () => {
    expect(compileLocal('<slider bind="n" min="bad">').ok).toBe(false);
    expect(compileLocal('<mystery>').ok).toBe(false);
    const markup = renderToStaticMarkup(<LocalReactiveDocument source="<p>Text</p>" compileOptions={{ enableCss: 'bad' } as any} />);
    expect(markup).toContain('local-inactive');
    expect(elements(parseFragment(markup), 'pre')).toHaveLength(0);
  });
});

describe('HTML table compatibility', () => {
  it('keeps existing Markdown table components and detects native structure', () => {
    const source = '<table label="Legacy" page-size="2">\n| Name | Value |\n| --- | ---: |\n| A | 1 |\n</table>\n\n<table><tr><th>Name</th><th>Value</th></tr><tr><td>A</td><td>1</td></tr></table>';
    const { tree, document } = renderDocument(source);
    expect(document.html).toBeUndefined();
    const all = flattenNodes(document.nodes);
    expect(all.filter((n) => n.type === 'component' && n.name === 'table')).toHaveLength(1);
    expect(all.filter((n) => n.type === 'htmlTable')).toHaveLength(1);
    const tables = elements(tree, 'table');
    expect(tables).toHaveLength(2);
    expect(tables.every((t) => attrs(t).class.includes('local-visual-table'))).toBe(true);
    expect(elements(tables[1], 'tbody')).toHaveLength(1);
  });

  it('normalizes omitted cell/row/group ends, retains caption, spans and scoped headers', () => {
    const source = '<TABLE id="data"><CAPTION>Prices</CAPTION><colgroup><col span="2"></colgroup><thead><tr><th id="kind" rowspan="2" scope="col">Kind<th colspan="2">Price<tr><th>Low<th>High</thead><tbody><tr><td headers="kind">A<td>1<td>2</tbody><tfoot><tr><td colspan="3">End</tfoot></TABLE>';
    const { markup, tree } = renderDocument(source);
    expect(elements(tree, 'caption')).toHaveLength(1);
    expect(elements(tree, 'thead')).toHaveLength(1);
    expect(elements(tree, 'tfoot')).toHaveLength(1);
    expect(attrs(elements(tree, 'col')[0]).span).toBe('2');
    expect(attrs(elements(tree, 'th')[0])).toMatchObject({ rowspan: '2', scope: 'col' });
    expect(attrs(elements(tree, 'td')[0]).headers).toBe(attrs(elements(tree, 'th')[0]).id);
    expect(markup).not.toContain('local-visual-search');
    expect(markup).not.toContain('local-visual-sort-button');
  });

  it('parses Markdown, math, controls and nested tables inside cells with original ranges', () => {
    const source = '<table><tr><td>**Bold** \\(x^2\\)\n\n<counter bind="n" label="Count" initial="2">\n\nValue: {{ n }}\n\n<table><tr><td>Nested</td></tr></table></td></tr></table>';
    const result = compileLocal(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics).toEqual([]);
    expect(flattenNodes(result.document.nodes).filter((n) => n.type === 'htmlTable')).toHaveLength(2);
    const control = flattenNodes(result.document.nodes).find((n) => n.name === 'counter')!;
    expect(source.slice(control.range.start, control.range.end)).toContain('<counter');
    const runtime = createLocalRuntime(result.document);
    try {
      expect(runtime.setParameter('n', 4)).toEqual([]);
      const markup = renderToStaticMarkup(<LocalDocumentView document={result.document} runtime={runtime} />);
      const tree = parseFragment(markup);
      expect(elements(tree, 'strong')).toHaveLength(1);
      expect(markup).toContain('Value: ');
      expect(markup).toContain('>4</span>');
      expect(markup).toContain('<math');
    } finally { runtime.dispose(); }
  });

  it('does not detect HTML structures inside code examples in a Markdown table', () => {
    const result = compileLocal('<table>\n| Code | Meaning |\n| --- | --- |\n| `<tr><td>` | Example |\n</table>');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(flattenNodes(result.document.nodes).some((n) => n.type === 'htmlTable')).toBe(false);
  });

  it('keeps table-shaped strings and fallback regions opaque', () => {
    const legacy = compileLocal('<table>\n| Code |\n| --- |\n| {{ \'<tr><td>\' }} |\n</table>');
    expect(legacy.ok).toBe(true);
    if (legacy.ok) expect(flattenNodes(legacy.document.nodes).some((n) => n.type === 'htmlTable')).toBe(false);
    const native = compileLocal('<table><tr><td>{{ \'<tr><td>\' }}\n\n<unknown><tr><td>Literal</td></tr></unknown></td></tr></table>');
    expect(native.ok).toBe(true);
    if (native.ok) expect(flattenNodes(native.document.nodes).filter((n) => n.type === 'htmlTableElement' && n.name === 'tr')).toHaveLength(1);
  });

  it('keeps indented code fences inside cells literal', () => {
    const result = compileLocal('<table><tr><td>\n    ```html\n    </td><tr><td>Example\n    ```\n</td></tr></table>');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics).toEqual([]);
    expect(flattenNodes(result.document.nodes).filter((n) => n.type === 'htmlTableElement' && n.name === 'tr')).toHaveLength(1);
    expect(flattenNodes(result.document.nodes).find((n) => n.type === 'code')?.value).toContain('</td><tr><td>');
  });

  it.each([
    '<table>\n| A | B |\n| --- | --- |\n| 1 | 2 |\n<tr><td>Mixed</td></tr></table>',
    '<table bind="n"><tr><td>A</td></tr></table>',
    '<table page-size="2"><tr><td>A</td></tr></table>',
    '<table><div>Outside cell</div><tr><td>A</td></tr></table>',
    '<table><tr><td colspan="-1">A</td></tr></table>',
    '<table><tr><th scope="bad">A</th></tr></table>',
    '<table><tr><td onclick="bad()">A</td></tr></table>',
    '<table><caption>A</caption><caption>B</caption><tr><td>Text</td></tr></table>',
    '<table><colgroup span="2"><col></colgroup><tr><td>Text</td></tr></table>',
    '<table><tr><td>A</td></tr>',
  ])('shows mixed, invalid or unsupported native structure as source: %s', (source) => {
    const result = compileLocal(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.every((d) => d.severity === 'warning')).toBe(true);
    expect(flattenNodes(result.document.nodes).find((n) => n.type === 'fallback')?.value).toBe(source);
    expect(flattenNodes(result.document.nodes).some((n) => n.type === 'htmlTable')).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'local.html.fallback')).toBe(true);
    expect(formatLocalDiagnostic(result.diagnostics.find((d) => d.code === 'local.html.fallback')!, 'zh')).toMatch(/[\u4e00-\u9fff]/);
    expect(result.diagnostics.every((d) => d.range.start >= 0 && d.range.end <= source.length)).toBe(true);
  });

  it('leaves structural names available outside a native table context', () => {
    const result = compileLocal('<tr>Unrelated</tr>');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(flattenNodes(result.document.nodes).some((n) => n.type === 'htmlTableElement')).toBe(false);
  });

  it('keeps native tables in the Rhemlet tree when only CSS is enabled', () => {
    const result = compileLocal('<table><tr><th scope="col">Header</th></tr><tr><td rowspan="0">Cell</td></tr></table>', { enableCss: true });
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    if (!result.ok) return;
    expect(result.document.html).toBeUndefined();
    expect(flattenNodes(result.document.nodes).some((node) => node.type === 'htmlTable')).toBe(true);
  });

  it('enforces the existing syntax budget for native structures', () => {
    const result = compileLocal('<table>' + '<tr><td>x</td></tr>'.repeat(30) + '</table>', { limits: { maxSyntaxNodes: 20 } });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code.startsWith('local.budget'))).toBe(true);
  });
});

describe('extended HTML fragment sanitization and render adapter', () => {
  it('denies remote frame origins by default and keeps the diagnostic', () => {
    const result = sanitizeExtendedFragment('<iframe title="Embed" src="https://widgets.example.test/panel"></iframe>', extendedPolicy(), 1000);
    expect(result.markup).toBeDefined();
    const frame = elements(parseFragment(result.markup!), 'iframe')[0];
    expect(attrs(frame).src).toBeUndefined();
    expect(attrs(frame).sandbox).not.toContain('allow-same-origin');
    expect(attrs(frame).sandbox).not.toContain('allow-top-navigation');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'local.html.unsafe-url', severity: 'warning' }));
  });

  it('keeps an exact HTTPS origin only when the host grants it', () => {
    const source = '<iframe title="Embed" src="https://widgets.example.test/panel?x=1"></iframe>';
    const allowed = sanitizeExtendedFragment(source, extendedPolicy(), 1000, ['https://widgets.example.test']);
    const frame = elements(parseFragment(allowed.markup!), 'iframe')[0];
    expect(attrs(frame).src).toBe('https://widgets.example.test/panel?x=1');
    expect(allowed.diagnostics).toEqual([]);

    const crossOrigin = sanitizeExtendedFragment(source, extendedPolicy(), 1000, ['https://other.example.test']);
    expect(attrs(elements(parseFragment(crossOrigin.markup!), 'iframe')[0]).src).toBeUndefined();
    expect(crossOrigin.diagnostics.some((diagnostic) => diagnostic.code === 'local.html.unsafe-url')).toBe(true);

    const lookalike = sanitizeExtendedFragment(source, extendedPolicy(), 1000, ['https://example.test']);
    expect(attrs(elements(parseFragment(lookalike.markup!), 'iframe')[0]).src).toBeUndefined();
    const insecure = sanitizeExtendedFragment(source, extendedPolicy(), 1000, ['http://widgets.example.test']);
    expect(attrs(elements(parseFragment(insecure.markup!), 'iframe')[0]).src).toBeUndefined();
  });

  it('reflects only granted origins in the container CSP', () => {
    const denied = html.localHtmlContentSecurityPolicy(extendedPolicy(), [], true);
    expect(denied).toContain('frame-src about:');
    expect(denied).not.toContain('https://widgets.example.test');
    expect(denied).toContain("form-action 'none'");
    expect(denied).toContain("base-uri 'none'");

    const granted = html.localHtmlContentSecurityPolicy(extendedPolicy(), ['https://widgets.example.test:8443'], true);
    expect(granted).toContain('frame-src about: https://widgets.example.test:8443');
  });

  it('keeps legacy whole-document CSP and frame behavior when no origins are passed', () => {
    const legacy = html.localHtmlContentSecurityPolicy(extendedPolicy({ enableExtendedHtml: true }));
    expect(legacy).toContain('frame-src about: data: blob:');
    expect(legacy).toContain("base-uri 'self' http: https:");

    const doc = html.sanitizeLocalHtmlDocument('<iframe src="https://any.example.test"></iframe>', extendedPolicy({ enableExtendedHtml: true }), 1000);
    expect(attrs(elements(parseFragment(doc.markup), 'iframe')[0]).src).toBe('https://any.example.test');

    const scoped = html.sanitizeLocalHtmlDocument('<iframe src="https://any.example.test"></iframe>', extendedPolicy({ enableExtendedHtml: true }), 1000, []);
    expect(attrs(elements(parseFragment(scoped.markup), 'iframe')[0]).src).toBeUndefined();
  });

  it('runs srcdoc frames through the same sanitizer and filter', () => {
    const srcdoc = '<p onclick="window.ran = true">Child</p><script>window.ran = true</script><iframe src="https://widgets.example.test/x"></iframe>';
    const result = sanitizeExtendedFragment(
      `<iframe srcdoc="${srcdoc.replace(/"/g, '&quot;')}"></iframe>`,
      extendedPolicy({ enableJavaScript: false }),
      1000,
    );
    const frame = elements(parseFragment(result.markup!), 'iframe')[0];
    const child = parse(attrs(frame).srcdoc);
    expect(elements(child, 'script')).toHaveLength(0);
    expect(attrs(elements(child, 'p')[0]).onclick).toBeUndefined();
    expect(attrs(elements(child, 'iframe')[0]).src).toBeUndefined();
    expect(attrs(elements(child, 'iframe')[0]).sandbox).not.toContain('allow-same-origin');
  });

  it('re-parses data: HTML as an inline document instead of framing it raw', () => {
    const payload = encodeURIComponent('<p onclick="window.ran=true">Inline</p><script>window.ran=true</script>');
    const result = sanitizeExtendedFragment(`<iframe src="data:text/html,${payload}"></iframe>`, extendedPolicy(), 1000);
    const frame = elements(parseFragment(result.markup!), 'iframe')[0];
    expect(attrs(frame).src).toBeUndefined();
    const child = parse(attrs(frame).srcdoc);
    expect(textOf(elements(child, 'p')[0])).toBe('Inline');
    expect(attrs(elements(child, 'p')[0]).onclick).toBeUndefined();
    expect(elements(child, 'script')).toHaveLength(0);
  });

  it('never decodes blob: sources and rejects author frame permissions', () => {
    const result = sanitizeExtendedFragment(
      '<iframe src="blob:https://widgets.example.test/abc" allow="camera" allowfullscreen></iframe>',
      extendedPolicy(),
      1000,
      ['https://widgets.example.test'],
    );
    const frame = elements(parseFragment(result.markup!), 'iframe')[0];
    expect(attrs(frame).src).toBeUndefined();
    expect(attrs(frame).allow).toBeUndefined();
    expect(attrs(frame).allowfullscreen).toBeUndefined();
    expect(result.diagnostics.some((diagnostic) => diagnostic.code === 'local.html.capability')).toBe(true);
  });

  it('applies capability flags to fragment script, style and event handlers', () => {
    const source = '<style>p{color:red}</style><p style="color:red" onclick="alert(1)">Text</p><script>window.ran=true</script>';
    const denied = sanitizeExtendedFragment(source, extendedPolicy({ enableCss: false, enableJavaScript: false }), 1000);
    const deniedTree = parseFragment(denied.markup!);
    expect(elements(deniedTree, 'style')).toHaveLength(0);
    expect(elements(deniedTree, 'script')).toHaveLength(0);
    expect(attrs(elements(deniedTree, 'p')[0]).style).toBeUndefined();
    expect(attrs(elements(deniedTree, 'p')[0]).onclick).toBeUndefined();

    const granted = sanitizeExtendedFragment(source, extendedPolicy({ enableCss: true, enableJavaScript: true }), 1000);
    const grantedTree = parseFragment(granted.markup!);
    expect(elements(grantedTree, 'style')).toHaveLength(1);
    expect(elements(grantedTree, 'script')).toHaveLength(1);
    expect(attrs(elements(grantedTree, 'p')[0]).style).toBe('color:red');
  });

  it('keeps an unsupported element as inert source without dropping siblings', () => {
    const result = sanitizeExtendedFragment('<p>Before</p><p align="middle">Mid</p><p>After</p>', extendedPolicy(), 1000);
    const tree = parseFragment(result.markup!);
    expect(elements(tree, 'p').map(textOf)).toEqual(['Before', 'After']);
    expect(textOf(tree)).toContain('<p align="middle">Mid</p>');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'local.html.fallback', severity: 'warning' }));
  });

  it('drops a document base that reaches the fragment tree', () => {
    const result = sanitizeExtendedFragment('<base href="https://example.test/"><p>Text</p>', extendedPolicy(), 1000);
    expect(elements(parseFragment(result.markup!), 'base')).toHaveLength(0);
  });

  it('reports the node budget as an error and yields no markup', () => {
    const result = sanitizeExtendedFragment('<p>a</p><p>b</p>', extendedPolicy(), 1);
    expect(result.markup).toBeUndefined();
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'local.budget', severity: 'error' }));
  });

  it('builds the container document and sandbox from the policy', () => {
    expect(extendedFragmentSandbox(extendedPolicy())).toBe('allow-forms');
    expect(extendedFragmentSandbox(extendedPolicy())).not.toContain('allow-same-origin');
    expect(extendedFragmentSandbox(extendedPolicy())).not.toContain('allow-top-navigation');
    expect(extendedFragmentSandbox(extendedPolicy({ enableExtendedHtml: false }))).toBe('');
    expect(extendedFragmentSandbox(extendedPolicy({ enableJavaScript: true }))).toBe('allow-scripts allow-forms');

    const doc = extendedFragmentDocument('<p>Frag &amp; "quotes"</p>', extendedPolicy(), ['https://widgets.example.test']);
    expect(doc).toContain('<!doctype html>');
    expect(doc).toContain('frame-src about: https://widgets.example.test');
    expect(doc).toContain('<p>Frag &amp; "quotes"</p>');
    expect(doc).not.toContain('allow-same-origin');
  });

  it('renders a sandboxed srcdoc container without injecting author markup into the host', () => {
    const markup = renderToStaticMarkup(
      <ExtendedHtmlFragment
        source={'<p class="note">Fragment</p><iframe title="Embed" src="https://widgets.example.test/panel"></iframe>'}
        policy={extendedPolicy()}
      />,
    );
    const tree = parseFragment(markup);
    const frames = elements(tree, 'iframe');
    expect(frames).toHaveLength(1);
    const [frame] = frames;
    expect(attrs(frame).sandbox).toBe('allow-forms');
    expect(attrs(frame).referrerpolicy).toBe('no-referrer');
    expect(attrs(frame).src).toBeUndefined();
    const srcdoc = attrs(frame).srcdoc;
    expect(srcdoc).toContain('frame-src about:');
    expect(srcdoc).not.toContain('https://widgets.example.test');
    expect(elements(tree, 'p')).toHaveLength(0);
  });

  it('includes granted origin in both the frame attribute and the container CSP', () => {
    const markup = renderToStaticMarkup(
      <ExtendedHtmlFragment
        source={'<iframe title="Embed" src="https://widgets.example.test/panel"></iframe>'}
        policy={extendedPolicy()}
        allowedFrameOrigins={['https://widgets.example.test']}
      />,
    );
    const frame = elements(parseFragment(markup), 'iframe')[0];
    const srcdoc = attrs(frame).srcdoc;
    const inner = elements(parse(srcdoc), 'iframe')[0];
    expect(attrs(inner).src).toBe('https://widgets.example.test/panel');
    expect(srcdoc).toContain('frame-src about: https://widgets.example.test');
  });

  it('renders a definition list in the document DOM', () => {
    const markup = renderToStaticMarkup(
      <ExtendedHtmlFragment source={'<dl><!-- a note --><dt>Term</dt><dd>Definition</dd></dl>'} policy={extendedPolicy()} />,
    );
    const tree = parseFragment(markup);
    expect(elements(tree, 'iframe')).toHaveLength(0);
    expect(elements(tree, 'dl')).toHaveLength(1);
    expect(textOf(elements(tree, 'dt')[0])).toBe('Term');
    expect(textOf(elements(tree, 'dd')[0])).toBe('Definition');
  });

  it('keeps author styles and active descendants inside the sandbox', () => {
    const markup = renderToStaticMarkup(
      <ExtendedHtmlFragment source={'<dl><dt style="color:red">Term</dt><dd>Definition</dd></dl>'} policy={extendedPolicy()} />,
    );
    const tree = parseFragment(markup);
    expect(elements(tree, 'dl')).toHaveLength(0);
    expect(attrs(elements(tree, 'iframe')[0]).srcdoc).toContain('style="color:red"');
  });

  it('shows source text when the mount does not grant extended HTML', () => {
    const markup = renderToStaticMarkup(
      <ExtendedHtmlFragment source={'<p>Fragment</p>'} policy={extendedPolicy({ enableExtendedHtml: false })} />,
    );
    const tree = parseFragment(markup);
    expect(elements(tree, 'iframe')).toHaveLength(0);
    expect(textOf(tree)).toContain('<p>Fragment</p>');
  });
});
