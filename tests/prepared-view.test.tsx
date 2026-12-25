import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { compileLocal, createLocalRuntime } from '../src/local';
import type { LocalDocument, LocalNode } from '../src/local/types';
import { createReactHost } from '../src/react/package';
import { LocalDocumentView } from '../src/react/rendering/document/LocalDocumentView';
import { createPreparedWorkerHost, prepareWorkerDocument, PreparedDocumentView } from '../src/react/prepared';
import { ALL, HIGHLIGHT, HTML, MATH, standardViewDemand } from '../src/standard-view-demand';

const node = (type: string, more: Partial<LocalNode> = {}): LocalNode => ({ type, id: type, range: { start: 0, end: 1 }, ...more });
const stub = (...nodes: LocalNode[]): LocalDocument => ({ source: '', syntax: 'local', nodes, initialState: {}, bindings: {} });
const get = (source: string) => {
  const result = compileLocal(source);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return structuredClone(result.document);
};
describe('IR-prepared Standard presentation', () => {
  it('does not treat literal source spellings as instructions to load features', () => {
    const doc = stub(node('paragraph', { children: [node('text', { value: '$42 and <script> and ```' }), node('inlineCode')] }));
    expect(standardViewDemand(doc, () => ALL)).toMatchObject({ services: 0, allStock: false });
    const host = createPreparedWorkerHost();
    expect(host.config.key).toBe(createReactHost().config.key);
    expect(host.css).toBe(createReactHost().css);
    const plain = prepareWorkerDocument(doc, host);
    expect(plain).not.toBeInstanceOf(Promise);
    if (plain instanceof Promise) throw new Error('synchronous prose required');
    expect(plain.views).toEqual({});
  });
  it('sees required services in inactive branches before their first interaction and bails safe on unknown IR', () => {
    const doc = stub(node('component', { name: 'if', children: [
      node('inlineMath'), node('extendedHtml'), node('htmlIsland', { islandMeta: { blockCount: 1, estimatedHeight: 24, hasCodeBlocks: true } }),
    ] }));
    expect(standardViewDemand(doc, () => 0).services).toBe(MATH | HTML | HIGHLIGHT);
    expect(standardViewDemand(stub(node('hostComponent', { name: 'acme', hostForm: 'leaf' })), name => name === 'acme' ? ALL : 0)).toMatchObject({ services: ALL, allStock: true });
    expect(standardViewDemand(stub(node('future-extension')), () => 0)).toMatchObject({ services: ALL, allStock: true });
    // Legacy islands with no hasCodeBlocks flag never run HtmlIslandView's highlighter;
    // raw-markdown HTML nodes are displayed as escaped text, not authorized HTML.
    expect(standardViewDemand(stub(node('htmlIsland'), node('html', { value: '<b>raw text</b>' })), () => ALL).services).toBe(0);
    expect(standardViewDemand(stub(node('htmlIsland', { islandMeta: { blockCount: 1, estimatedHeight: 16, hasCodeBlocks: false } })), () => ALL).services).toBe(0);
  });
  it.each([
    ['prose', '# Meaningful heading\n\nA **strong** paragraph, [a link](https://example.com) and inline `code`.'],
    ['math & fences', '# Chemistry\n\n$\\ce{H2O}$\n\n```js\nconst q = 2;\n```'],
    ['heterogeneous controls', '<slider bind="n" label="Speed" min="0" max="8" initial="2" />\n\n<date bind="day" label="Day" />\n\nValue: {{ n }}'],
  ])('renders the same complete first markup as eager Standard for %s, and is synchronous on repeat', async (_label, source) => {
    const doc = get(source), host = createPreparedWorkerHost();
    const completed = await prepareWorkerDocument(doc, host);
    const expected = renderToStaticMarkup(<LocalDocumentView document={doc} runtime={createLocalRuntime(doc)} />);
    const actual = renderToStaticMarkup(<PreparedDocumentView prepared={completed} runtime={createLocalRuntime(doc)} />);
    expect(actual).toBe(expected);
    expect(actual).not.toMatch(/rmd-deferred-(?:pending|loading)/);
    const again = prepareWorkerDocument(structuredClone(doc), host);
    expect(again).not.toBeInstanceOf(Promise);
  });
  it('retains the Standard compatibility path for old IR without per-component definitions', async () => {
    const doc = get('<slider bind="minutes" label="Minutes" min="0" max="60" initial="30">');
    delete doc.componentDefinitions;
    const completed = await prepareWorkerDocument(doc);
    expect(renderToStaticMarkup(<PreparedDocumentView prepared={completed} runtime={createLocalRuntime(doc)} />))
      .toBe(renderToStaticMarkup(<LocalDocumentView document={doc} runtime={createLocalRuntime(doc)} />));
  });
  it('preserves the eager diagnostic path even with an incompatible transported config', async () => {
    const doc = get('# Valid prose');
    doc.componentConfigKey = 'unmatched-published-host';
    const host = createPreparedWorkerHost(), eager = createReactHost();
    const prepared = await prepareWorkerDocument(doc, host);
    expect(renderToStaticMarkup(<PreparedDocumentView prepared={prepared} runtime={createLocalRuntime(doc)} />))
      .toBe(renderToStaticMarkup(<LocalDocumentView document={doc} reactConfig={eager.reactConfig} runtime={createLocalRuntime(doc)} />));
  });
  it('conservatively installs all services for opaque externally assembled hosts', async () => {
    const doc = get('<slider bind="n" label="n" min="0" max="2" />');
    const prepared = await prepareWorkerDocument(doc, createReactHost());
    expect(Object.keys(prepared.views).sort()).toEqual(['highlight', 'html', 'math']);
  });
});
