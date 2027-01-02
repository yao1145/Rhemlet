import { describe, expect, it } from 'vitest';
import { parse } from 'parse5';
import { compileLocal, formatLocalDiagnostic, isLocalDiagnosticCode } from '../src/local';
import { parseLocal } from '../src/local/parsing/parser';
import { createLocalCompileSession } from '../src/compiler/frontends/javascript/compile-session';
import * as html from '../src/local/html/html';
import { recoverLocalHtml } from '../src/local/html/html-recovery';
import {
  parseAuthorDeclarations,
  parseAuthorPriority,
  scopeAuthorStyles,
} from '../src/local/css/author-css';
import { createLocalRuntime } from '../src/local/runtime/runtime';
import { createAuthorScriptVm } from '../src/local/runtime/author-script-vm';
import type { AuthorActionRegistration } from '../src/local/runtime/author-script-protocol';
import type { LocalCompileOptions, LocalHtmlPolicy, LocalNode, SourceRange } from '../src/local/types';

const policy = (overrides: Partial<LocalHtmlPolicy> = {}): LocalHtmlPolicy => ({
  enableCss: false, enableJavaScript: false, enableExtendedHtml: false, ...overrides,
});
const elements = (node: any, tag: string): any[] => [
  ...(node.tagName === tag ? [node] : []),
  ...(node.childNodes ?? []).flatMap((child: any) => elements(child, tag)),
];
const attrs = (node: any): Record<string, string> =>
  Object.fromEntries((node?.attrs ?? []).map((attr: any) => [attr.name, attr.value]));
const flatten = (nodes: LocalNode[]): LocalNode[] => nodes.flatMap((n) => [n, ...flatten(n.children ?? [])]);
const ofType = (nodes: LocalNode[], type: string): LocalNode[] => flatten(nodes).filter((n) => n.type === type);
const parseCodes = (source: string, options?: LocalCompileOptions): string[] =>
  parseLocal(source, options).diagnostics.map((d) => d.code);

function sanitizeOutput(source: string, flags: Partial<LocalHtmlPolicy>, limit = 10000) {
  const result = html.sanitizeLocalHtmlDocument(source, policy(flags), limit);
  return { ...result, tree: parse(result.markup) };
}

type RecoveryNode = LocalNode & { synthetic?: boolean; syntheticBoundary?: SourceRange };
type Recovery = {
  code: string;
  causeRange: SourceRange;
  affectedRange: SourceRange;
  action: 'html-repair' | 'literal-fallback';
  boundary: 'token' | 'fragment' | 'container-end' | 'heading' | 'eof';
};
type RecoveryResult = { nodes: RecoveryNode[]; recovery: Recovery; end: number };

function recoveryFactory(): (type: string, start: number, end: number, extra?: Partial<LocalNode>) => LocalNode {
  let serial = 0;
  return (type, start, end, extra = {}) => ({
    type,
    id: `recovery-${serial++}`,
    range: { start, end },
    ...extra,
  });
}

function recover(
  source: string,
  start: number,
  end: number,
  options: { names?: ReadonlySet<string>; contextTag?: string } = {},
): RecoveryResult | null {
  return recoverLocalHtml(
    source,
    start,
    end,
    recoveryFactory(),
    options.names ?? new Set<string>(),
    options.contextTag,
  ) as RecoveryResult | null;
}

function within(range: SourceRange, start: number, end: number): boolean {
  return range.start >= start && range.end <= end && range.start <= range.end;
}

function walkRecovery(nodes: readonly RecoveryNode[]): RecoveryNode[] {
  const out: RecoveryNode[] = [];
  for (const node of nodes) {
    out.push(node);
    if (node.children) out.push(...walkRecovery(node.children));
  }
  return out;
}

describe('native HTML fallback diagnostic contract', () => {
  it.each([
    '<article>**literal** {{ missing }}</article>',
    '<meta name="description" content="{{ missing }}">',
    '<div unsupported="value">{{ missing }}</div>',
    '<div>Unclosed {{ missing }}',
    '<div title="unclosed',
    '<table><tr><td colspan="bad">{{ missing }}</td></tr></table>',
    '<script>window.bad = true</script>',
    '</div>',
  ])('identifies safely inert HTML without reporting an unknown component: %s', (source) => {
    const result = compileLocal(source);
    expect(result.ok).toBe(true);
    expect(result.diagnostics.length).toBeGreaterThan(0);
    expect(result.diagnostics.every((d) => d.code === 'local.html.fallback' && d.severity === 'warning')).toBe(true);
    expect(isLocalDiagnosticCode('local.html.fallback')).toBe(true);
    for (const diagnostic of result.diagnostics) {
      expect(formatLocalDiagnostic(diagnostic, 'en')).toBeTruthy();
      expect(formatLocalDiagnostic(diagnostic, 'zh')).toMatch(/[㐀-鿿]/);
      expect(diagnostic.range.start).toBeGreaterThanOrEqual(0);
      expect(diagnostic.range.end).toBeLessThanOrEqual(source.length);
    }
  });

  it('distinguishes component typos and fatal failures in the same document', () => {
    const mixed = compileLocal('<article>Raw</article>\n\n<slidr />');
    expect(mixed.ok).toBe(true);
    expect(mixed.diagnostics.map((d) => d.code)).toEqual(['local.html.fallback', 'local.component.unknown']);
    expect(formatLocalDiagnostic(mixed.diagnostics[1], 'en')).toContain('slider');
    const fatal = compileLocal('<article>Raw</article>\n\n{{ missing }}');
    expect(fatal.ok).toBe(false);
    expect(fatal.diagnostics).toContainEqual(expect.objectContaining({ severity: 'error' }));
  });

  it('marks native sanitizer fallbacks but keeps fatal errors and removals distinct', () => {
    const htmlPolicy = policy({ enableCss: true });
    for (const source of [
      '<article>Raw</article>',
      '<p unsupported="x">Raw</p>',
      '<p align="bad">Raw</p>',
      '<html unsupported="x"><body>Raw</body></html>',
    ]) {
      const result = html.sanitizeLocalHtmlDocument(source, htmlPolicy, 100);
      expect(result.diagnostics.every((d) => d.code === 'local.html.fallback' && d.severity === 'warning')).toBe(true);
      expect(result.diagnostics.length).toBeGreaterThan(0);
    }
    expect(html.sanitizeLocalHtmlDocument('<script>removed()</script>', htmlPolicy, 100).diagnostics[0].code).toBe(
      'local.html.capability',
    );
    const failed = compileLocal('<p>Over budget</p>', { ...htmlPolicy, limits: { maxSyntaxNodes: 1 } });
    expect(failed.ok).toBe(false);
    expect(failed.diagnostics).toContainEqual(expect.objectContaining({ code: 'local.budget', severity: 'error' }));
  });

  it('does not relabel an outer capability diagnostic when nested srcdoc falls back', () => {
    const source = '<p onclick="bad()">Active text</p><iframe srcdoc="&lt;p align=&quot;bad&quot;&gt;Literal&lt;/p&gt;"></iframe>';
    const result = html.sanitizeLocalHtmlDocument(source, policy({ enableExtendedHtml: true }), 100);
    expect(result.diagnostics[0].code).toBe('local.html.capability');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'local.html.fallback', severity: 'warning' }));
  });
});

describe('recoverLocalHtml', () => {
  it('repairs an implied paragraph close at the next paragraph', () => {
    const source = '<p>one<p>two';
    const result = recover(source, 0, source.length);

    expect(result).not.toBeNull();
    expect(result!.end).toBe(source.length);
    expect(result!.nodes.map((node) => node.type)).toEqual(['paragraph', 'paragraph']);
    expect(result!.nodes[0].range).toEqual({ start: 0, end: 6 });
    expect(result!.nodes[1].range).toEqual({ start: 6, end: 12 });
    expect(result!.nodes[0].children?.[0]).toMatchObject({ type: 'text', value: 'one' });
    expect(result!.nodes[1].children?.[0]).toMatchObject({ type: 'text', value: 'two' });
    expect(result!.recovery).toMatchObject({
      code: 'local.html.repair',
      action: 'html-repair',
      boundary: 'fragment',
    });
    expect(within(result!.recovery.causeRange, 0, source.length)).toBe(true);
    expect(result!.recovery.affectedRange).toEqual({ start: 0, end: source.length });
  });

  it('repairs list items without explicit closes and keeps source ranges', () => {
    const source = '<ul><li>one<li>two</ul>';
    const result = recover(source, 0, source.length);

    expect(result).not.toBeNull();
    const list = result!.nodes[0];
    expect(list.type).toBe('list');
    expect(list.ordered).toBe(false);
    expect(list.range).toEqual({ start: 0, end: source.length });
    expect(list.children?.map((node) => [node.type, node.range.start, node.range.end])).toEqual([
      ['listItem', 4, 11],
      ['listItem', 11, 18],
    ]);
  });

  it('repairs a mismatched close by implying the inner close', () => {
    const source = '<div><b>text</div>';
    const result = recover(source, 0, source.length);

    expect(result).not.toBeNull();
    const div = result!.nodes[0];
    expect(div.type).toBe('div');
    expect(div.range).toEqual({ start: 0, end: 18 });
    const strong = div.children?.[0];
    expect(strong?.type).toBe('strong');
    expect(strong?.range).toEqual({ start: 5, end: 12 });
    expect(strong?.children?.[0]).toMatchObject({ type: 'text', value: 'text' });
    expect(result!.recovery.causeRange).toEqual({ start: 5, end: 8 });
  });

  it('never consumes source outside the requested range', () => {
    const source = 'before <p>one<p>two after';
    const start = source.indexOf('<p>');
    const end = source.indexOf(' after');
    const untouched = source;
    const result = recover(source, start, end);

    expect(result).not.toBeNull();
    expect(result!.end).toBe(end);
    expect(source).toBe(untouched);
    expect(result!.recovery.affectedRange).toEqual({ start, end });
    expect(within(result!.recovery.causeRange, start, end)).toBe(true);
    for (const node of walkRecovery(result!.nodes)) {
      expect(within(node.range, start, end)).toBe(true);
      expect(source.slice(node.range.start, node.range.end)).not.toContain('before');
      expect(source.slice(node.range.start, node.range.end)).not.toContain('after');
    }
  });

  it('recovers a table row in table context with a synthetic tbody', () => {
    const source = '<tr><td>a<td>b</tr>';
    const result = recover(source, 0, source.length, { contextTag: 'table' });

    expect(result).not.toBeNull();
    const body = result!.nodes[0];
    expect(body).toMatchObject({ type: 'htmlTableElement', name: 'tbody', synthetic: true });
    expect(body.range).toEqual({ start: 0, end: source.length });
    expect(body.syntheticBoundary).toEqual(body.range);
    const row = body.children?.[0];
    expect(row).toMatchObject({ type: 'htmlTableElement', name: 'tr' });
    expect(row?.children?.map((cell) => [cell.type, cell.name, cell.range.start, cell.range.end])).toEqual([
      ['htmlTableElement', 'td', 4, 9],
      ['htmlTableElement', 'td', 9, 14],
    ]);
    expect(body.children?.some((node) => node.synthetic)).toBeFalsy();
  });

  it('synthesizes implicit table nodes without inventing tag offsets', () => {
    const source = '<table><tr><td>x</td></tr></table>';
    const result = recover(source, 0, source.length);

    expect(result).not.toBeNull();
    const table = result!.nodes[0];
    expect(table).toMatchObject({ type: 'htmlTable' });
    expect(table.range).toEqual({ start: 0, end: source.length });
    const body = table.children?.[0];
    expect(body).toMatchObject({ type: 'htmlTableElement', name: 'tbody', synthetic: true });
    const row = body?.children?.[0];
    expect(row).toMatchObject({ type: 'htmlTableElement', name: 'tr' });
    expect(body?.range).toEqual(row?.range);
    expect(body?.range.start).toBe(source.indexOf('<tr>'));
    expect(body?.syntheticBoundary).toEqual(body?.range);
    expect(source.slice(body!.range.start, body!.range.start + 6)).not.toBe('<tbody');
  });

  it('maps headings, blockquotes, inline emphasis, links and details', () => {
    const source = '<h2>Title</h2><blockquote><em>x</em></blockquote>'
      + '<a href="https://example.com">Link</a>'
      + '<details><summary>More</summary><p>Body</p></details>';
    const result = recover(source, 0, source.length);

    expect(result).not.toBeNull();
    const [heading, quote, link, details] = result!.nodes;
    expect(heading).toMatchObject({ type: 'heading', depth: 2 });
    expect(quote.type).toBe('blockquote');
    expect(quote.children?.[0]).toMatchObject({ type: 'emphasis' });
    expect(link).toMatchObject({ type: 'link', url: 'https://example.com' });
    expect(details.type).toBe('details');
    expect(details.children?.[0]).toMatchObject({ type: 'summary' });
    expect(details.children?.[1]).toMatchObject({ type: 'paragraph' });
  });

  it('decodes entities while keeping original UTF-16 ranges', () => {
    const source = '<p>a &amp; b</p>';
    const result = recover(source, 0, source.length);

    expect(result).not.toBeNull();
    const text = result!.nodes[0].children?.[0];
    expect(text).toMatchObject({ type: 'text', value: 'a & b' });
    expect(text?.range).toEqual({ start: 3, end: 12 });
    expect(source.slice(text!.range.start, text!.range.end)).toBe('a &amp; b');
  });

  it.each([
    ['script', '<script>alert(1)</script>'],
    ['style', '<style>p{color:red}</style>'],
    ['event handler', '<div onclick="alert(1)">x</div>'],
    ['javascript url', '<a href="javascript:alert(1)">x</a>'],
    ['unsafe image url', '<img src="javascript:alert(1)">'],
    ['unknown element', '<article>x</article>'],
    ['class attribute', '<div class="note">x</div>'],
    ['style attribute', '<div style="color:red">x</div>'],
    ['unknown attribute', '<div data-ok="1" unknown="x">y</div>'],
    ['unterminated tag', '<div title="unclosed'],
    ['table child without context', '<tr><td>x</td></tr>'],
  ])('returns null for unsupported %s', (_label, source) => {
    expect(recover(source, 0, source.length)).toBeNull();
  });

  it('returns null instead of activating a registered component tag', () => {
    const source = '<div><alert>x</alert></div>';
    expect(recover(source, 0, source.length, { names: new Set(['alert']) })).toBeNull();
  });

  it('returns null for interpolation in recovered text or decoded entities', () => {
    for (const source of [
      '<div>{{ value }}</div>',
      '<div>&#123;&#123; value &#125;&#125;</div>',
      '<p>{{value}}<p>next',
    ]) {
      expect(recover(source, 0, source.length)).toBeNull();
    }
  });

  it('keeps interpolation inert inside code and pre raw text', () => {
    const inline = '<code>{{ value }}</code>';
    const inlineResult = recover(inline, 0, inline.length);
    expect(inlineResult).not.toBeNull();
    expect(inlineResult!.nodes[0]).toMatchObject({ type: 'inlineCode', value: '{{ value }}' });

    const block = '<pre>{{ value }}</pre>';
    const blockResult = recover(block, 0, block.length);
    expect(blockResult).not.toBeNull();
    expect(blockResult!.nodes[0]).toMatchObject({ type: 'code', value: '{{ value }}' });
  });

  it('rejects a range that is empty, out of bounds or inverted', () => {
    expect(recover('<p>x</p>', 0, 0)).toBeNull();
    expect(recover('<p>x</p>', 3, 2)).toBeNull();
    expect(recover('<p>x</p>', 0, 99)).toBeNull();
  });
});

describe('native HTML capability boundaries', () => {
  it('supports anchor target and rel with CSS-only native routing', () => {
    const result = sanitizeOutput(
      '<a href="/docs" target="_self" rel="help next">Docs</a><a href="https://example.com" target="_blank" rel="nofollow opener">External</a>',
      { enableCss: true },
    );
    expect(result.diagnostics).toEqual([]);
    const [internal, external] = elements(result.tree, 'a');
    expect(attrs(internal)).toMatchObject({ target: '_self', rel: 'help next' });
    expect(attrs(external)).toMatchObject({ target: '_blank', rel: 'nofollow noopener noreferrer' });
  });

  it('retains native sandbox restrictions on parent navigation', () => {
    const result = sanitizeOutput('<a href="/docs" target="_parent" rel="help">Docs</a>', { enableCss: true });
    expect(attrs(elements(result.tree, 'a')[0]).target).toBeUndefined();
    expect(attrs(elements(result.tree, 'a')[0]).rel).toBe('help');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'local.html.capability' }));
  });

  it('keeps validated block alignment without granting author CSS', () => {
    const result = sanitizeOutput(
      '<div align=" CENTER ">你好</div><p align="right">Right</p><h2 align="justify">Title</h2>',
      { enableJavaScript: true },
    );
    expect(result.diagnostics).toEqual([]);
    expect(attrs(elements(result.tree, 'div')[0]).align).toBe('center');
    expect(attrs(elements(result.tree, 'p')[0]).align).toBe('right');
    expect(attrs(elements(result.tree, 'h2')[0]).align).toBe('justify');
  });

  it('rejects invalid alignment values even when author CSS is allowed', () => {
    const result = sanitizeOutput('<div align="center;color:red">Text</div>', { enableCss: true });
    expect(attrs(elements(result.tree, 'div')[0]).align).toBeUndefined();
    expect(result.diagnostics.some((d) => d.code === 'local.html.fallback')).toBe(true);
  });

  it('preserves allowed whole-document attributes within the isolated document', () => {
    const result = sanitizeOutput(
      '<html lang="zh" dir="rtl"><head data-note="head"></head><body id="content" style="color:red" onload="window.ran=true"><p>Body</p></body></html>',
      { enableCss: true, enableJavaScript: true, enableExtendedHtml: true },
    );
    expect(attrs(elements(result.tree, 'html')[0])).toMatchObject({ lang: 'zh', dir: 'rtl' });
    expect(attrs(elements(result.tree, 'head')[0])).toMatchObject({ 'data-note': 'head' });
    expect(attrs(elements(result.tree, 'body')[0])).toMatchObject({ id: 'content', style: 'color:red', onload: 'window.ran=true' });
  });

  it('allows class selectors with CSS alone', () => {
    const result = sanitizeOutput('<style>.red{color:red}</style><p class="red">Styled</p>', { enableCss: true });
    expect(attrs(elements(result.tree, 'p')[0]).class).toBe('red');
  });

  it('removes disabled script attributes from style elements too', () => {
    const result = sanitizeOutput('<style onload="window.ran=true">p{color:red}</style><p>Text</p>', { enableCss: true });
    expect(attrs(elements(result.tree, 'style')[0]).onload).toBeUndefined();
  });

  it('shares the node budget across sibling srcdoc documents', () => {
    const nested = '<p>x</p>'.repeat(15).replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const result = sanitizeOutput(`<iframe srcdoc="${nested}"></iframe><iframe srcdoc="${nested}"></iframe>`, { enableExtendedHtml: true }, 45);
    expect(result.diagnostics.some((item) => item.severity === 'error' && item.code === 'local.budget')).toBe(true);
  });

  it('permits base only behind the extended gate inside the native document', () => {
    const denied = sanitizeOutput('<base href="https://example.test/path/"><p>Text</p>', { enableCss: true });
    expect(elements(denied.tree, 'base')).toHaveLength(0);
    const allowed = sanitizeOutput('<base href="https://example.test/path/"><p>Text</p>', { enableExtendedHtml: true });
    expect(attrs(elements(allowed.tree, 'base')[0]).href).toBe('https://example.test/path/');
    expect(html.localHtmlContentSecurityPolicy(policy({ enableExtendedHtml: true }))).toContain('base-uri');
    expect(html.localHtmlContentSecurityPolicy(policy({ enableExtendedHtml: true }))).not.toContain("base-uri 'none'");
  });

  it('permits sandboxed form submission only behind the extended gate', () => {
    const sandbox = (html as any).localHtmlSandbox;
    expect(typeof sandbox).toBe('function');
    expect(sandbox(policy({ enableExtendedHtml: true }))).toContain('allow-forms');
    expect(sandbox(policy({ enableCss: true }))).not.toContain('allow-forms');
    expect(sandbox(policy({ enableExtendedHtml: true, enableJavaScript: true }))).not.toContain('allow-same-origin');
    expect(html.localHtmlContentSecurityPolicy(policy({ enableExtendedHtml: true }))).toContain('form-action http: https:');
  });

  it('keeps disabled body elements at their source position', () => {
    const result = sanitizeOutput('<p>Before</p><dl><dt>Term</dt></dl><p>After</p>', { enableCss: true });
    expect(result.markup.indexOf('Before')).toBeLessThan(result.markup.indexOf('&lt;dl&gt;'));
    expect(result.markup.indexOf('&lt;dl&gt;')).toBeLessThan(result.markup.indexOf('After'));
  });

  it('removes legacy CSS presentation attributes when CSS is disabled', () => {
    const result = sanitizeOutput('<body bgcolor="red"><table bgcolor="blue"><tr><td>Text</td></tr></table></body>', { enableExtendedHtml: true });
    expect(attrs(elements(result.tree, 'body')[0]).bgcolor).toBeUndefined();
    expect(attrs(elements(result.tree, 'table')[0]).bgcolor).toBeUndefined();
  });

  it('rejects obfuscated script URLs and namespace handlers with scripts disabled', () => {
    const result = sanitizeOutput(
      '<a href="java&#x09;script&colon;alert(1)">Link</a><svg onload="alert(1)"><a xlink:href="javascript:alert(2)"><text>SVG link</text></a><script>alert(3)</script></svg>',
      { enableExtendedHtml: true },
    );
    expect(elements(result.tree, 'script')).toHaveLength(0);
    expect(attrs(elements(result.tree, 'svg')[0]).onload).toBeUndefined();
    for (const link of elements(result.tree, 'a')) expect(attrs(link).href).toBeUndefined();
  });

  it('re-applies script restrictions inside authored srcdoc and sandbox attributes', () => {
    const result = sanitizeOutput(
      '<iframe sandbox="allow-scripts allow-same-origin allow-top-navigation" srcdoc="&lt;p onclick=&quot;alert(1)&quot;&gt;Child&lt;/p&gt;&lt;script&gt;alert(2)&lt;/script&gt;"></iframe>',
      { enableExtendedHtml: true },
    );
    const frame = attrs(elements(result.tree, 'iframe')[0]);
    expect(frame.sandbox).not.toContain('allow-scripts');
    expect(frame.sandbox).not.toContain('allow-same-origin');
    expect(frame.sandbox).not.toContain('allow-top-navigation');
    const child = parse(frame.srcdoc);
    expect(elements(child, 'script')).toHaveLength(0);
    expect(attrs(elements(child, 'p')[0]).onclick).toBeUndefined();
  });

  it('preserves script execution types without requiring extended HTML', () => {
    const result = sanitizeOutput(
      '<script type="module">await Promise.resolve()</script><script type="application/json">{"key":"value"}</script><script src="external.js">ignoredFallback()</script>',
      { enableJavaScript: true },
    );
    const scripts = elements(result.tree, 'script');
    expect(attrs(scripts[0]).type).toBe('module');
    expect(attrs(scripts[1]).type).toBe('application/json');
    expect(attrs(scripts[2]).src).toBe('external.js');
  });

  it('preserves CSS media semantics without requiring extended HTML', () => {
    const result = sanitizeOutput(
      '<style media="print">p{color:red}</style><link rel="stylesheet" href="print.css" media="print">',
      { enableCss: true },
    );
    expect(attrs(elements(result.tree, 'style')[0]).media).toBe('print');
    expect(attrs(elements(result.tree, 'link')[0])).toMatchObject({ rel: 'stylesheet', href: 'print.css', media: 'print' });
  });
});

describe('author CSS parsing and scoping', () => {
  it('orders the last winning longhand after the preceding shorthand', () => {
    expect(Object.entries(parseAuthorDeclarations('margin-left:1px; margin:2px; margin-left:3px')))
      .toEqual([['margin', '2px'], ['marginLeft', '3px']]);
  });

  it('preserves multiline selectors and points at filtered global rules', () => {
    expect(scopeAuthorStyles(':scope\n\t h2 { color: red; }')).toMatch(/:scope\s+h2/);
    const source = '<css>\r\n/* note */\r\n@media print {\r\n  @keyframes fade { to { opacity: 1 } }\r\n}\r\n</css>\r\n\r\n# Body';
    const result = compileLocal(source);
    expect(result.ok).toBe(true);
    const [issue] = result.diagnostics;
    expect(issue).toMatchObject({ code: 'local.author.css-global-rule', severity: 'warning', line: 4, column: 3 });
    expect(source.slice(issue.range.start, issue.range.end)).toBe('@keyframes');
  });

  describe('author declaration parsing', () => {
    it('converts CSS properties to React keys and keeps custom properties', () => {
      expect(parseAuthorDeclarations('max-width: 24rem; margin-block: 1rem; color: red')).toEqual({
        maxWidth: '24rem',
        marginBlock: '1rem',
        color: 'red',
      });
      expect(parseAuthorDeclarations('--rhm-accent: #24549a; -webkit-line-clamp: 2')).toEqual({
        '--rhm-accent': '#24549a',
        WebkitLineClamp: '2',
      });
    });

    it('is serializable and deterministic', () => {
      const source = 'z-index: 2; color: red; background-color: rgb(1 2 3)';
      const first = parseAuthorDeclarations(source);
      expect(JSON.parse(JSON.stringify(first))).toEqual(first);
      expect(parseAuthorDeclarations(source)).toEqual(first);
    });

    it('serializes priority in the value and exposes the CSSOM strategy', () => {
      const parsed = parseAuthorDeclarations('color: red !IMPORTANT; margin-top: 1px');
      expect(parsed).toEqual({ color: 'red !important', marginTop: '1px' });
      expect(parseAuthorPriority(parsed.color)).toEqual({ value: 'red', important: true });
      expect(parseAuthorPriority(parsed.marginTop)).toEqual({ value: '1px', important: false });
    });

    it('follows cascade order, including important precedence', () => {
      expect(parseAuthorDeclarations('color: red; color: blue')).toEqual({ color: 'blue' });
      expect(parseAuthorDeclarations('color: blue; color: red !important; color: green')).toEqual({ color: 'red !important' });
      expect(parseAuthorDeclarations('color: red !important; color: blue')).toEqual({ color: 'red !important' });
    });

    it('skips individual invalid or external declarations and keeps the rest', () => {
      const parsed = parseAuthorDeclarations([
        'color: red',
        'background-image: url(https://example.test/bg.png)',
        'margin: 0',
        'font-family: "a; color: red"',
        'padding: 4px',
        'width: 10px} body { display: none',
        'background: url("data:image/png;base64,iVBORw0KGgo=")',
      ].join('; '));
      expect(parsed).toEqual({
        color: 'red',
        margin: '0',
        fontFamily: '"a; color: red"',
        padding: '4px',
        background: 'url("data:image/png;base64,iVBORw0KGgo=")',
      });
    });

    it('decodes CSS escapes before rejecting resource loading', () => {
      expect(parseAuthorDeclarations('background-image: u\\72 l(https://example.test/x.png)')).toEqual({});
      expect(parseAuthorDeclarations('background: expression(alert(1))')).toEqual({});
      expect(parseAuthorDeclarations('background: url(javascript:alert(1))')).toEqual({});
    });

    it('rejects markup-shaped and control text that could escape serialization', () => {
      expect(parseAuthorDeclarations('<script>alert(1)</script>')).toEqual({});
      expect(parseAuthorDeclarations('color: red\u0000; width: 1px')).toEqual({ width: '1px' });
      expect(parseAuthorDeclarations('color: "red')).toEqual({});
      expect(parseAuthorDeclarations('width: calc(100% - 2px')).toEqual({});
      expect(parseAuthorDeclarations('')).toEqual({});
      expect(parseAuthorDeclarations('not a declaration')).toEqual({});
    });

    it('accepts functional values and strings with separators', () => {
      expect(parseAuthorDeclarations('color: rgb(1, 2, 3); font-family: "A, B", serif')).toEqual({
        color: 'rgb(1, 2, 3)',
        fontFamily: '"A, B", serif',
      });
      expect(parseAuthorDeclarations('color: red ! important')).toEqual({ color: 'red !important' });
    });
  });

  describe('author stylesheet scoping', () => {
    it('wraps the stylesheet in @scope with the document lower bound', () => {
      const scoped = scopeAuthorStyles('h2 { color: #24549a; }', '#root');
      expect(scoped).toMatch(/^@scope \(#root\) to \(#root \[data-rhm-document\]\) \{/);
      expect(scoped).toContain('h2 {');
      expect(scoped).toContain('color: #24549a;');
      expect(scoped.trimEnd().endsWith('}')).toBe(true);
      expect(scoped.match(/\{/g)).toHaveLength(scoped.match(/\}/g)!.length);
    });

    it('keeps source order, multiple selectors and nested queries inside the scope', () => {
      const source = `
        h2, .title { color: #24549a; }
        @media (prefers-color-scheme: dark) {
          h2 { color: #e8eefc; }
        }
        @supports (display: grid) {
          .grid { display: grid; }
        }
        .later { margin-block: 1rem; }
      `;
      const scoped = scopeAuthorStyles(source, '#root.local-document');
      expect(scoped).toMatch(/^@scope \(#root\.local-document\) to \(#root\.local-document \[data-rhm-document\]\)/);
      const order = ['h2, .title', '@media (prefers-color-scheme: dark)', '@supports (display: grid)', '.later'];
      const positions = order.map((token) => scoped.indexOf(token));
      expect(positions.every((position) => position > 0)).toBe(true);
      expect([...positions].sort((a, b) => a - b)).toEqual(positions);
      expect(scoped.indexOf('@media') < scoped.lastIndexOf('.later {')).toBe(true);
      expect(scoped.match(/\{/g)).toHaveLength(scoped.match(/\}/g)!.length);
    });

    it('preserves priority and duplicate declarations', () => {
      const scoped = scopeAuthorStyles('p { color: blue; color: red !important; margin: 0 !important; }', '#root');
      expect(scoped).toContain('color: red !important;');
      expect(scoped).toContain('margin: 0 !important;');
    });

    it('drops external resources and page-global rules', () => {
      const source = `
        @import url("https://example.test/x.css");
        @font-face { font-family: X; src: url("https://example.test/x.woff2"); }
        @layer base { h2 { color: red; } }
        @keyframes spin { from { rotate: 0deg; } to { rotate: 1turn; } }
        h2 { color: #24549a; }
        p { background: url(https://example.test/x.png); color: green; }
        a { background-image: u\\72 l(https://example.test/y.png); }
        html { margin: 0; }
        body { padding: 0; }
        :root { color: red; }
      `;
      const scoped = scopeAuthorStyles(source, '#root');
      expect(scoped).not.toMatch(/@import|@font-face|@layer|@keyframes/);
      expect(scoped).not.toContain('https://example.test');
      expect(scoped).not.toMatch(/(?:^|[\s>+~,])(?:html|body)(?:$|[\s.#:[>+~,])/m);
      expect(scoped).not.toContain(':root');
      expect(scoped).toContain('h2 {');
      expect(scoped).toContain('color: green;');
      expect(scoped).not.toContain('background');
    });

    it('escapes the style closing token and preserves range comparisons', () => {
      const scoped = scopeAuthorStyles('@media (width < 1200px) { h2::before { content: "</StYle><style>"; } }', '#root');
      expect(scoped).not.toMatch(/<\/style/i);
      expect(scoped).toContain('content: "\\3c /StYle><style>";');
      expect(scoped).toContain('@media (width < 1200px)');
    });

    it('recovers from an unterminated trailing block and skips invalid declarations', () => {
      const scoped = scopeAuthorStyles('h2 { color: red; } p { color: blue', '#root');
      expect(scoped).toContain('h2 {');
      expect(scoped).not.toContain('p {');
      const partial = scopeAuthorStyles('h2 { color: red; background: url(https://x.test/a); margin: 0; }', '#root');
      expect(partial).toContain('color: red;');
      expect(partial).toContain('margin: 0;');
      expect(partial).not.toContain('url(');
    });

    it('returns an empty string for unusable input or selectors', () => {
      expect(scopeAuthorStyles('', '#root')).toBe('');
      expect(scopeAuthorStyles('h2 { color: red; }', '')).toBe('');
      expect(scopeAuthorStyles('h2 { color: red; }', '#root {')).toBe('');
      expect(scopeAuthorStyles('h2 { color: red; }', '#root >')).toBe('');
      expect(scopeAuthorStyles('h2 { color: red; }', '#root [')).toBe('');
      expect(scopeAuthorStyles('h2 { color: red; }', '<style>')).toBe('');
      expect(scopeAuthorStyles('/* only a comment */', '#root')).toBe('');
    });

    it('is deterministic and runs without DOM globals', () => {
      const source = '@media (min-width: 600px) { .a { color: red; } }';
      expect(scopeAuthorStyles(source, '#root')).toBe(scopeAuthorStyles(source, '#root'));
      expect(typeof globalThis.document).toBe('undefined');
    });

    it('drops CSS-escaped root, html and body selectors', () => {
      const source = `
        \\68 tml { color: red; }
        \\68\\74\\6d\\6c { background: red; }
        :\\72 oot { color: red; }
        \\3a root { color: red; }
        b\\6f dy { padding: 0; }
        div > \\68 tml { margin: 0; }
        .card \\62 ody.foo { margin: 0; }
        h2 { color: navy; }
      `;
      const scoped = scopeAuthorStyles(source, '#root');
      expect(scoped).toContain('h2 {');
      expect(scoped).toContain('color: navy;');
      expect(scoped).not.toContain('red');
      expect(scoped).not.toContain('padding');
      expect(scoped).not.toContain('margin');
    });
  });
});

describe('document declaration blocks', () => {
  it.each([false, true])('keeps fence text in raw declarations opaque with author capabilities %s', (enabled) => {
    const css = '<css>\n/*\n\n~~~\n*/\n</css>';
    const script = '<javascript>\nconst example = `\n\n~~~\n`;\n</javascript>';
    const example = '````\n<css>\n\n~~~\n</css>\n````';
    const source = [css, example, script, '<slider bind="people" label="People" initial="2">', 'People: {{ people }}'].join('\n\n');
    const result = compileLocal(source, { enableCss: enabled, enableJavaScript: enabled });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    if (!result.ok) return;
    expect(result.document.bindings.people).toBeDefined();
    expect(ofType(result.document.nodes, 'code')[0].value).toContain('<css>');
    expect(ofType(result.document.nodes, 'interpolation')).toHaveLength(1);
  });

  it('keeps every leading CSS block as exact author source', () => {
    const source = '<css>\r\nh2 { color: #24549a; }\r\n</css>\n\n<css>p{ margin:0 }</css>\n\n## 人数\n\n<slider bind="people" label="人数" initial="2">';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const styles = ofType(parsed.nodes, 'authorCss');
    expect(styles).toHaveLength(2);
    expect(styles.map((n) => n.value)).toEqual(['\r\nh2 { color: #24549a; }\r\n', 'p{ margin:0 }']);
    for (const style of styles) {
      expect(source.slice(style.range.start, style.range.end)).toMatch(/^<css>[\s\S]*<\/css>$/);
      const open = source.indexOf('>', style.range.start) + 1;
      expect(style.value).toBe(source.slice(open, style.range.end - '</css>'.length));
    }
    expect(ofType(parsed.nodes, 'component').map((n) => n.name)).toEqual(['slider']);
  });

  it('shares the leading region with the theme and version declarations', () => {
    const source = '<!-- rhemlet: local-draft-4 -->\n<theme name="default">\n<css>a{color:red}</css>\n\n# Body';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.theme).toBe('default');
    expect(parsed.versionDeclaration?.version).toBe('local-draft-4');
    expect(ofType(parsed.nodes, 'authorCss')[0].value).toBe('a{color:red}');
  });

  it('reports CSS after body content and keeps it inert', () => {
    const source = '# Body\n\n<css>h1 { color: red }</css>\n\nAfter {{ amount }}';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toHaveLength(1);
    expect(parsed.diagnostics[0]).toMatchObject({ code: 'local.author.css-placement', severity: 'warning' });
    expect(parsed.diagnostics[0].range).toEqual({ start: source.indexOf('<css>'), end: source.indexOf('</css>') + 6 });
    expect(ofType(parsed.nodes, 'authorCss')).toEqual([]);
    expect(ofType(parsed.nodes, 'fallback')[0].value).toBe('<css>h1 { color: red }</css>');
    expect(ofType(parsed.nodes, 'interpolation')[0].value).toBe('amount');
  });

  it('treats CSS after a JavaScript declaration as late', () => {
    const source = '<javascript>void 0</javascript>\n\n<css>a{color:red}</css>\n\nBody';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics.map((d) => d.code)).toEqual(['local.author.css-placement']);
    expect(ofType(parsed.nodes, 'authorJavaScript')).toHaveLength(1);
  });

  it('keeps top-level JavaScript blocks in source order with exact bodies', () => {
    const source = '<javascript>\nconst people = 10\nawait rmd.set("people", people)\n</javascript>\n\n## 人数\n\n<javascript>await rmd.set("people", 12)</javascript>';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const scripts = ofType(parsed.nodes, 'authorJavaScript');
    expect(scripts.map((n) => n.value)).toEqual([
      '\nconst people = 10\nawait rmd.set("people", people)\n',
      'await rmd.set("people", 12)',
    ]);
    expect(source.indexOf(scripts[0].value!)).toBe(scripts[0].range.start + '<javascript>'.length);
  });

  it('reports nested declarations without disabling their surroundings', () => {
    const source = '<card>\n<css>a{color:red}</css>\n\n<javascript>void 0</javascript>\n</card>\n\n<counter bind="n" label="Count">';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics.map((d) => d.code)).toEqual(['local.author.css-placement', 'local.author.script-placement']);
    expect(ofType(parsed.nodes, 'authorCss')).toEqual([]);
    expect(ofType(parsed.nodes, 'authorJavaScript')).toEqual([]);
    expect(ofType(parsed.nodes, 'component').map((n) => n.name)).toEqual(['card', 'counter']);
  });

  it('lets a registered component named css win and points at the declaration', () => {
    const options: LocalCompileOptions = {
      hostComponents: [{ name: 'css', form: 'inline', props: {} }],
    };
    const source = '<css>Component text</css>';
    const parsed = parseLocal(source, options);
    expect(parsed.diagnostics).toHaveLength(1);
    expect(parsed.diagnostics[0]).toMatchObject({ code: 'local.author.component-conflict', severity: 'warning' });
    expect(ofType(parsed.nodes, 'authorCss')).toEqual([]);
    expect(ofType(parsed.nodes, 'hostComponent')[0]).toMatchObject({ name: 'css', range: { start: 0, end: source.length } });
  });

  it('keeps declaration syntax inside code fences and inline code inert', () => {
    const source = '<css>ok{color:green}</css>\n\n`<css>a{color:red}</css>`\n\n```html\n<css>p{color:blue}</css>\n<javascript>void 0</javascript>\n```';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const styles = ofType(parsed.nodes, 'authorCss');
    expect(styles).toHaveLength(1);
    expect(styles[0].value).toBe('ok{color:green}');
    expect(ofType(parsed.nodes, 'authorJavaScript')).toEqual([]);
    expect(ofType(parsed.nodes, 'inlineCode')[0].value).toBe('<css>a{color:red}</css>');
  });

  it('recovers an unclosed declaration at its own fragment', () => {
    const source = '<css>a{color:red}\n\n## 后续\n\n<javascript>await rmd.set("n", 1)</javascript>';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toHaveLength(1);
    expect(parsed.diagnostics[0]).toMatchObject({ code: 'local.author.unclosed', severity: 'warning' });
    expect(parsed.diagnostics[0].range.start).toBe(0);
    expect(ofType(parsed.nodes, 'authorCss')).toEqual([]);
    const literal = ofType(parsed.nodes, 'fallback')[0];
    expect(source.slice(literal.range.start, literal.range.end)).toBe('<css>a{color:red}');
    expect(ofType(parsed.nodes, 'heading')).toHaveLength(1);
    expect(ofType(parsed.nodes, 'authorJavaScript')).toHaveLength(1);
  });

  it('keeps a stray closing declaration local', () => {
    const source = 'Text\n</css>\n\n## 后续';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics.map((d) => d.code)).toEqual(['local.author.placement']);
    expect(ofType(parsed.nodes, 'fallback')[0].value).toBe('</css>');
    expect(ofType(parsed.nodes, 'heading')).toHaveLength(1);
  });
});

describe('extended HTML subtrees', () => {
  it.each(['dl', 'iframe'])('keeps Markdown fence text inside a closed %s in both source phases', (tag) => {
    const fragment = `<${tag}>\n\n~~~\n\n</${tag}>`;
    const source = `${fragment}\n\n## After the fragment\n\n<counter bind="after" label="After" initial="2">\n\n{{ after }}`;
    const session = createLocalCompileSession();
    try {
      for (const phase of ['streaming', 'final'] as const) {
        const result = session.compile(source, { enableExtendedHtml: true }, phase);
        if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
        expect(ofType(result.document.nodes, 'extendedHtml')[0].value).toBe(fragment);
        expect(ofType(result.document.nodes, 'heading')).toHaveLength(1);
        expect(result.document.bindings.after.initial).toBe(2);
      }
    } finally { session.dispose(); }
  });

  it.each([false, true])('keeps an inline iframe and surrounding Markdown with Extended HTML %s', (enabled) => {
    const source = '<slider bind="people" label="People" initial="2">\n\n**Before** <iframe title="Example" srcdoc="<p>Example</p>"></iframe> after {{ people }}.';
    const result = compileLocal(source, { enableExtendedHtml: enabled });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const nodes = result.document.nodes;
    expect(ofType(nodes, enabled ? 'extendedHtml' : 'fallback')[0]?.value).toMatch(/^<iframe/);
    expect(ofType(nodes, 'strong')).toHaveLength(1);
    expect(ofType(nodes, 'interpolation')).toHaveLength(1);
  });

  it('captures recognized extended subtrees with raw source ranges', () => {
    const source = '<dl>\n<dt>Term</dt><dd>Definition</dd>\n</dl>\n\nAfter {{ n }}';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const raw = ofType(parsed.nodes, 'extendedHtmlRaw');
    expect(raw).toHaveLength(1);
    expect(raw[0]).toMatchObject({ range: { start: 0, end: source.indexOf('</dl>') + 5 } });
    expect(raw[0].value).toBe(source.slice(0, raw[0].range.end));
    expect(ofType(parsed.nodes, 'interpolation')[0].value).toBe('n');
  });

  it('keeps iframe bodies as raw text until their real close tag', () => {
    const source = '<iframe title="嵌入样例" srcdoc="<p>嵌入样例</p>"></iframe>\n\nAfter';
    const parsed = parseLocal(source);
    const raw = ofType(parsed.nodes, 'extendedHtmlRaw')[0];
    expect(raw.value).toBe('<iframe title="嵌入样例" srcdoc="<p>嵌入样例</p>"></iframe>');
  });

  it('keeps basic HTML and registered Rhemlet components ahead of extended names', () => {
    const source = '<p>Basic</p>\n\n<section color="#123">Body</section>\n\n<input bind="n" label="N">';
    const parsed = parseLocal(source);
    expect(ofType(parsed.nodes, 'extendedHtmlRaw')).toEqual([]);
    const all = flatten(parsed.nodes);
    expect(all.some((n) => n.type === 'paragraph')).toBe(true);
    expect(all.filter((n) => n.type === 'component').map((n) => n.name)).toEqual(['section', 'input']);
  });

  it('keeps an unpaired extended opening from consuming later nodes', () => {
    const source = '<dl>\n<dt>Term</dt>\n\n<counter bind="n" label="Count">';
    const parsed = parseLocal(source);
    expect(ofType(parsed.nodes, 'extendedHtmlRaw')).toEqual([]);
    expect(ofType(parsed.nodes, 'fallback')[0].value).toBe('<dl>\n<dt>Term</dt>');
    expect(ofType(parsed.nodes, 'component').map((n) => n.name)).toEqual(['counter']);
  });

  it('keeps extended syntax inside code and ordinary prose literal', () => {
    const source = '`<iframe></iframe>`\n\n```html\n<dl><dt>Term</dt></dl>\n```\n\nUse <dl> as an example.';
    const parsed = parseLocal(source);
    expect(ofType(parsed.nodes, 'extendedHtmlRaw')).toEqual([]);
    expect(ofType(parsed.nodes, 'inlineCode')[0].value).toBe('<iframe></iframe>');
    expect(parsed.diagnostics.every((d) => d.severity === 'warning')).toBe(true);
  });

  it('does not preprocess text inside either kind of raw block', () => {
    const source = '<css>a::before { content: "\\201C <x>  "</css>\n\n<javascript>const s = "<div>"</javascript>';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    expect(ofType(parsed.nodes, 'authorCss')[0].value).toBe('a::before { content: "\\201C <x>  "');
    expect(ofType(parsed.nodes, 'authorJavaScript')[0].value).toBe('const s = "<div>"');
    expect(parseCodes(source)).toEqual([]);
  });
});

describe('isolated author JavaScript', () => {
  it('restores binding data, initializes in source order, and registers a specific action', async () => {
    const result = compileLocal('<slider bind="people" label="People" initial="2" min="1" max="20">');
    if (!result.ok) throw new Error('Expected compiled fixture.');
    const runtime = createLocalRuntime(result.document);
    const errors: string[] = [];
    const registrations: AuthorActionRegistration[] = [];
    const requests: string[] = [];
    expect(runtime.setParameter('people', 5)).toEqual([]);
    const vm = await createAuthorScriptVm(
      ['counter'],
      async (request) => {
        requests.push(request.operation);
        if (request.operation === 'get') return { ok: true, value: runtime.getParameter(request.name) };
        const diagnostics = request.operation === 'set'
          ? runtime.setParameter(request.name, request.value)
          : runtime.setParameters(request.values);
        return diagnostics.length ? { ok: false, message: diagnostics[0].message } : { ok: true };
      },
      (items) => registrations.push(...items),
      (_, error) => errors.push(error),
    );
    try {
      await vm.initialize([
        'const people = 100; if (typeof document !== "undefined" || typeof fetch !== "undefined") throw "host exposed";',
        'await rmd.set("people", await rmd.get("people") + 2);',
        'rmd.handleAction("counter", "increment", async () => { await rmd.setMany({ people: await rmd.get("people") + 3 }); });',
      ]);
      expect(errors).toEqual([]);
      expect(runtime.getParameter('people')).toBe(7);
      expect(registrations).toEqual([{ target: 'counter', action: 'increment', takeover: true }]);
      await vm.dispatch('counter', 'reset');
      expect(runtime.getParameter('people')).toBe(7);
      await vm.dispatch('counter', 'increment');
      expect(runtime.getParameter('people')).toBe(10);
      expect(requests).toEqual(['get', 'set', 'get', 'setMany']);
    } finally {
      vm.dispose();
      runtime.dispose();
    }
  });

  it('keeps later script blocks available after an ordinary exception', async () => {
    const reports: [number, string][] = [];
    const vm = await createAuthorScriptVm([], async () => ({ ok: true }), () => {}, (index, text) => reports.push([index, text]));
    try {
      await vm.initialize(['throw new Error("first");', 'await rmd.set("people", 10);']);
      expect(reports).toEqual([[0, 'first']]);
    } finally {
      vm.dispose();
    }
  });

  it('ignores late-settling host requests after dispose without touching freed VM handles', async () => {
    const reports: [number, string][] = [];
    const resolvers: Array<(reply: { ok: true; value: number }) => void> = [];
    const rejecters: Array<(reason: Error) => void> = [];
    const vm = await createAuthorScriptVm(
      [],
      () => new Promise((resolve, reject) => {
        resolvers.push(resolve);
        rejecters.push(reject);
      }),
      () => {},
      (index, text) => reports.push([index, text]),
    );
    const pendingInit = vm.initialize([
      'await rmd.get("a");',
    ]);
    await Promise.resolve();
    await Promise.resolve();
    vm.dispose();
    vm.dispose();
    resolvers.forEach((resolve) => resolve({ ok: true, value: 42 }));
    await pendingInit;
    expect(reports).toEqual([]);

    const vmReject = await createAuthorScriptVm(
      [],
      () => new Promise((_resolve, reject) => {
        rejecters.push(reject);
      }),
      () => {},
      (index, text) => reports.push([index, text]),
    );
    const pendingReject = vmReject.initialize(['await rmd.get("b");']);
    await Promise.resolve();
    await Promise.resolve();
    vmReject.dispose();
    rejecters.at(-1)?.(new Error('late host failure'));
    await pendingReject;
    expect(reports).toEqual([]);
  });
});
