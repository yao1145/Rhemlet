import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { compileLocal } from '../src/local/compilation/compiler';
import { parseLocal } from '../src/local/parsing/parser';
import { compileExpression, expressionValue, interpolate } from '../src/local/evaluation/expression/compile';
import { createLocalRuntime } from '../src/local/runtime/runtime';
import { compileLatex, LatexError } from '../src/local/evaluation/math/latex';
import { samplePlot } from '../src/local/evaluation/math/sample';
import {
  LocalDocumentView,
  LocalReactiveDocument,
  type LocalUrlPolicy,
} from '../src/react/rendering/document/LocalDocumentView';
import { LatexView } from '../src/react/rendering/math-view';
import { LocalVisual } from '../src/react/rendering/visuals';
import {
  isLocalEmail,
  MAX_LOCAL_ARRAY_LENGTH,
  MAX_LOCAL_DIAGNOSTICS,
  MAX_LOCAL_DIAGNOSTIC_LENGTH,
  MAX_LOCAL_PLOT_CURVES,
  MAX_LOCAL_PLOT_POINTS,
  MAX_LOCAL_STRING_LENGTH,
  MAX_LOCAL_VALUE_CHARACTERS,
} from '../src/contracts/limits';
import type { LocalDocument, LocalNode, LocalRuntime, LocalValue } from '../src/local/types';

const flatten = (nodes: LocalNode[]): LocalNode[] =>
  nodes.flatMap((node) => [node, ...flatten(node.children ?? [])]);

const codes = (source: string): string[] =>
  compileLocal(source).diagnostics.map((diagnostic) => diagnostic.code);

function compile(source: string): LocalDocument {
  const result = compileLocal(source);
  if (!result.ok) {
    throw new Error(result.diagnostics.map((item) => `${item.code}: ${item.message}`).join('\n'));
  }
  return result.document;
}

function findComponent(document: LocalDocument, name: string, index = 0): LocalNode {
  const matches = flatten(document.nodes).filter(
    (node) => node.type === 'component' && node.name === name,
  );
  if (!matches[index]) throw new Error(`Missing <${name}> #${index}`);
  return matches[index];
}

function plotSource(curves: number, samples?: number): string {
  const attr = samples === undefined ? '' : ` samples="${samples}"`;
  return `<plot${attr}>\n${'$$ y = x $$\n\n'.repeat(curves)}</plot>`;
}

function renderReactive(source: string, urlPolicy?: LocalUrlPolicy): string {
  return renderToStaticMarkup(
    urlPolicy
      ? createElement(LocalReactiveDocument, { source, urlPolicy })
      : createElement(LocalReactiveDocument, { source }),
  );
}

let serial = 0;
const zeroRange = { start: 0, end: 0 };

function makeNode(type: string, extra: Partial<LocalNode> = {}): LocalNode {
  return { type, id: `security-${serial++}`, range: zeroRange, ...extra };
}

function stubRuntime(initial: Record<string, LocalValue> = {}): LocalRuntime {
  return {
    document: { syntax: 'local', source: '', nodes: [], initialState: { ...initial }, bindings: {} } as LocalDocument,
    snapshot: () => ({ revision: 0, state: initial }),
    get: () => null,
    set: () => [],
    setMany: () => [],
    parameterNames: () => [],
    getParameter: () => undefined,
    getParameters: () => Object.freeze({}),
    setParameter: () => [],
    setParameters: () => [],
    getExternal: () => undefined,
    getExternalValues: () => Object.freeze({}),
    setExternalValues: () => [],
    evaluate: () => null,
    validate: () => [],
    text: (template) => template,
    reset: () => {},
    resetToken: () => 0,
    subscribe: () => () => {},
    dispose: () => {},
  };
}

function plotNode(id: string, curves: number, samples: number): LocalNode {
  return makeNode('component', {
    id,
    name: 'plot',
    attrs: { min: '0', max: '2', samples: String(samples) },
    children: Array.from({ length: curves }, (_value, index) =>
      makeNode('math', { id: `${id}-math-${index}`, value: `y = x + ${index}` }),
    ),
  });
}

function mountVisual(visual: LocalNode, runtime: LocalRuntime): string {
  return renderToStaticMarkup(
    createElement(LocalVisual, { node: visual, runtime, render: () => null, visible: true }),
  );
}

const HALF_VALUE_BUDGET = MAX_LOCAL_VALUE_CHARACTERS / 2;

// ---------------------------------------------------------------------------
// Language, parser & compiler security boundaries
// ---------------------------------------------------------------------------

describe('language and parser security boundaries', () => {
  it.each([
    '{{ constructor.constructor("return globalThis")() }}',
    '{{ process }}',
    '{{ globalThis }}',
    '{{ eval("1") }}',
    '<input label="x" onclick="alert(1)">',
    '<input bind="__proto__" label="x">',
  ])('keeps executable input outside the language: %s', (source) => {
    expect(compileLocal(source).ok).toBe(false);
  });

  it('preserves script tags as escaped source without executing them', () => {
    const source = '<script>alert(1)</script>';
    const result = compileLocal(source);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([expect.objectContaining({ code: 'local.html.fallback', severity: 'warning' })]);
    const html = renderReactive(source);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script');
  });

  it('validates email with bounded work and preserves common valid addresses', () => {
    expect(isLocalEmail('user+tag@example.com')).toBe(true);
    for (const value of ['', 'a@b', '@example.com', 'a@.com', 'a@example.', 'a@@example.com', 'a @example.com', 'a@' + '.'.repeat(32000) + '@']) {
      expect(isLocalEmail(value)).toBe(false);
    }
  });

  it('rejects oversized documents before preprocessing or indexing them', () => {
    const source = 'x\n'.repeat(500_001);
    expect(parseLocal(source).diagnostics[0]?.code).toBe('local.budget');
    expect(compileLocal(source).diagnostics[0]?.code).toBe('local.budget');
    expect(compileLocal(null as unknown as string).ok).toBe(false);
  });

  it.each(['&#x1F600;', '&NotEqualTilde;', '&amp;', '&unknown;', '\\*literal\\*'])('restores real interpolation after Markdown text %s', (prefix) => {
    const parsed = parseLocal(prefix + ' {{ 1 + 2 }}');
    expect(flatten(parsed.nodes).filter((node) => node.type === 'interpolation')).toHaveLength(1);
    expect(parsed.diagnostics).toEqual([]);
  });

  it.each(['{{ 1 }}`code`', '`code`{{ 1 }}', '**{{ 1 }}**', '[{{ 1 }}](/safe)', '&NotEqualTilde;'.repeat(2000) + '{{ 1 }}'])('preserves interpolation next to Markdown constructs: %s', (source) => {
    const parsed = parseLocal(source);
    expect(flatten(parsed.nodes).filter((node) => node.type === 'interpolation')).toHaveLength(1);
    expect(parsed.diagnostics).toEqual([]);
  });

  it('bounds duplicate-initial diagnostics without quadratic expansion', () => {
    const source = '<input bind="a" label="x" initial="v">\n'.repeat(800);
    const result = compileLocal(source);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'local.initial.duplicate')).toBe(true);
    expect(result.diagnostics.length).toBeLessThanOrEqual(MAX_LOCAL_DIAGNOSTICS);
    expect(result.diagnostics.reduce((sum, d) => sum + d.message.length, 0)).toBeLessThan(20_000);
    expect(result.diagnostics.every((d) => d.line > 0 && d.column > 0)).toBe(true);
  });

  it('caps parser diagnostics and diagnostic message length', () => {
    const parsed = parseLocal('<Card/>\n'.repeat(300));
    expect(parsed.diagnostics.length).toBeLessThanOrEqual(MAX_LOCAL_DIAGNOSTICS);
    expect(parsed.diagnostics.every((d) => d.message.length <= MAX_LOCAL_DIAGNOSTIC_LENGTH)).toBe(true);
    expect(parsed.diagnostics.some((d) => d.code === 'local.tag.name')).toBe(true);
  });

  it('rejects a document that exceeds the syntax-node budget instead of crashing', { timeout: 15_000 }, () => {
    const parsed = parseLocal('<badge>x</badge>\n\n'.repeat(10_001));
    expect(parsed.nodes).toEqual([]);
    expect(parsed.diagnostics.some((d) => d.code === 'local.budget')).toBe(true);
  });

  it('rejects overlarge displayed math without throwing', () => {
    const parsed = parseLocal(`$${'x'.repeat(50_001)}$`);
    expect(parsed.diagnostics.some((d) => d.code === 'local.budget.math')).toBe(true);
    const math = flatten(parsed.nodes).find((node) => node.type === 'inlineMath');
    expect(math?.value?.length).toBe(50_000);
  });

  it('does not let entity-decoded markers duplicate a component', () => {
    const parsed = parseLocal('&#57344;0&#57345;\n\n<counter label="x">');
    expect(parsed.diagnostics).toEqual([]);
    const nodes = flatten(parsed.nodes);
    expect(nodes.filter((node) => node.type === 'component')).toHaveLength(1);
    expect(nodes.filter((node) => node.type === 'text').map((node) => node.value ?? '').join('')).toContain('\uE0000\uE001');
  });

  it('keeps escaped markers literal and only restores real markers once', () => {
    const escaped = parseLocal('\\&#57344;0&#57345;\n\n<counter label="x">');
    expect(escaped.diagnostics).toEqual([]);
    const escapedNodes = flatten(escaped.nodes);
    expect(escapedNodes.filter((node) => node.type === 'component')).toHaveLength(1);
    expect(escapedNodes.filter((node) => node.type === 'text').map((node) => node.value ?? '').join('')).toContain('&#57344;');

    const mixed = parseLocal('&#57344;0&#57345;<badge>ok</badge>\n\n<counter label="x">');
    const mixedNodes = flatten(mixed.nodes);
    expect(mixedNodes.filter((node) => node.type === 'component' && node.name === 'badge')).toHaveLength(1);
    expect(mixedNodes.filter((node) => node.type === 'component' && node.name === 'counter')).toHaveLength(1);
  });

  it('enforces decoded string, identifier and tag name limits', () => {
    const over = compileLocal(`<input label="x" initial="${'a'.repeat(MAX_LOCAL_STRING_LENGTH + 1)}">`);
    expect(over.ok).toBe(false);
    expect(over.diagnostics.some((d) => d.code === 'local.budget.attribute')).toBe(true);
    expect(compileLocal(`<input label="x" initial="${'a'.repeat(MAX_LOCAL_STRING_LENGTH)}">`).ok).toBe(true);

    expect(codes(`<input bind="${'a'.repeat(129)}" label="x">`)).toContain('local.budget.identifier');
    expect(parseLocal(`<${'a'.repeat(129)}>`).diagnostics.some((d) => d.code === 'local.budget.name')).toBe(true);
    expect(compileLocal(`<input bind="${'a'.repeat(128)}" label="x">`).ok).toBe(true);
  });

  it('enforces compiler plot budgets across curves, implicit grids and hidden branches', () => {
    expect(compileLocal(plotSource(1)).ok).toBe(true);
    expect(compileLocal(String.raw`<plot min="0" max="6">$$\begin{cases} x = t - \sin t \\ y = 1 - \cos t \end{cases}$$</plot>`).ok).toBe(true);
    expect(compileLocal('<plot min="-2" max="2">$$ x^2 + y^2 = 1 $$</plot>').ok).toBe(true);

    const nonEquation = compileLocal('<plot>$$ \\sin x $$</plot>');
    expect(nonEquation.ok).toBe(false);
    expect(nonEquation.diagnostics.some((d) => d.code === 'local.math.formula')).toBe(true);

    expect(compileLocal('<plot samples="200">\n$$ x^2 + y^2 = 1 $$\n$$ x^2 - y^2 = 1 $$\n</plot>').ok).toBe(true);
    const threeImplicit = compileLocal('<plot samples="200">\n$$ x^2 + y^2 = 1 $$\n$$ x^2 - y^2 = 1 $$\n$$ x y = 1 $$\n</plot>');
    expect(threeImplicit.ok).toBe(false);
    expect(threeImplicit.diagnostics.some((d) => d.code === 'local.budget.plot.points')).toBe(true);

    expect(compileLocal(plotSource(MAX_LOCAL_PLOT_CURVES)).ok).toBe(true);
    expect(compileLocal(plotSource(10, 2_000)).ok).toBe(true);

    const tooManyCurves = compileLocal(plotSource(MAX_LOCAL_PLOT_CURVES + 1, 2_000));
    expect(tooManyCurves.ok).toBe(false);
    expect(tooManyCurves.diagnostics.some((d) => d.code === 'local.budget.plot.curves')).toBe(true);

    const total = compileLocal(`${plotSource(6, 2_000)}\n\n${plotSource(6, 2_000)}`);
    expect(total.ok).toBe(false);
    expect(total.diagnostics.some((d) => d.code === 'local.budget.plot.points')).toBe(true);
    expect(MAX_LOCAL_PLOT_POINTS).toBe(20_000);

    const hidden = compileLocal(`<if when="{{ flag }}">\n${plotSource(11, 2_000)}\n</if>\n<toggle bind="flag" label="开关">`);
    expect(hidden.ok).toBe(false);
    expect(hidden.diagnostics.some((d) => d.code === 'local.budget.plot.points')).toBe(true);
  });

  it('enforces static length, email and date constraints on shared string initials', () => {
    const shared = compileLocal('<input bind="s" label="strict" max-length="3">\n<input bind="s" label="relaxed" initial="abcd">');
    expect(shared.ok).toBe(false);
    expect(shared.diagnostics.some((d) => d.code === 'local.initial.length')).toBe(true);

    expect(codes('<input bind="s" label="s" min-length="3" initial="ab">')).toContain('local.initial.length');
    expect(compileLocal('<input bind="s" label="s" max-length="3" initial="abc">').ok).toBe(true);
    expect(codes('<input bind="s" label="s" type="email" initial="not-an-email">')).toContain('local.initial.email');
    expect(compileLocal('<input bind="s" label="s" type="email" initial="a@b.co">').ok).toBe(true);
    expect(codes('<date bind="d" label="d" min="2026-01-01" max="2026-12-31" initial="2025-12-31">')).toContain('local.initial.range');
    expect(compileLocal('<date bind="d" label="d" min="2026-01-01" max="2026-12-31" initial="2026-12-31">').ok).toBe(true);
    expect(compileLocal('<input bind="s" label="s" required="true" min-length="3" initial="">').ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Renderer security boundaries: URL policy, math & plot display budgets
// ---------------------------------------------------------------------------

describe('renderer security boundaries', () => {
  it('blocks relative and remote images by default but keeps safe links', () => {
    for (const url of ['/local.png', '/api/audit-probe', 'https://images.example.com/a.png', '//cdn.example.com/a.png']) {
      expect(renderReactive(`![x](${url})`)).not.toContain('<img');
    }
    expect(renderReactive('[docs](/docs)')).toContain('href="/docs"');
  });

  it('allows an image only when the host policy opts in', () => {
    const html = renderReactive(
      '![x](https://images.example.com/a.png)',
      (url, kind) => kind === 'image' && url.includes('images.example.com'),
    );
    expect(html).toContain('<img');
    expect(html.toLowerCase()).toContain('referrerpolicy="no-referrer"');
  });

  it('applies the URL policy through LocalDocumentView as well', () => {
    const result = compileLocal('![x](/local.png)');
    if (!result.ok) throw new Error('fixture did not compile');
    const runtime = createLocalRuntime(result.document);
    try {
      expect(renderToStaticMarkup(createElement(LocalDocumentView, { document: result.document, runtime }))).not.toContain('<img');
      expect(renderToStaticMarkup(createElement(LocalDocumentView, { document: result.document, runtime, urlPolicy: () => true }))).toContain('<img');
    } finally { runtime.dispose(); }
  });

  it('still rejects javascript and data URLs when the policy allows everything', () => {
    const allowAll: LocalUrlPolicy = () => true;
    for (const url of ['javascript:alert(1)', 'data:image/png;base64,AAAA']) {
      expect(renderReactive(`![x](${url})`, allowAll)).not.toContain('<img');
    }
    expect(renderReactive('[x](javascript:alert(1))', allowAll)).not.toContain('href="javascript');
    expect(renderReactive('[x](data:text/html;base64,AAAA)', allowAll)).not.toContain('href="data');
  });

  it('fails closed when the URL policy throws or denies a link', () => {
    const throwing: LocalUrlPolicy = () => { throw new Error('policy unavailable'); };
    expect(renderReactive('![x](/a.png)', throwing)).not.toContain('<img');
    expect(renderReactive('[x](https://example.com/a)', throwing)).not.toContain('href="https://example.com/a"');
    expect(renderReactive('[x](https://example.com/a)', () => false)).not.toContain('href="https://example.com/a"');
  });

  it('enforces formula display source, token, depth and prototype-key safety in LatexView', () => {
    expect(renderToStaticMarkup(createElement(LatexView, { source: 'x'.repeat(50_001) })).length).toBeLessThan(50_000);

    const manyTokens = Array.from({ length: 20_001 }, () => 'x').join(' ');
    expect(renderToStaticMarkup(createElement(LatexView, { source: manyTokens })).length).toBeLessThan(20_000);

    const deep = `${'\\sqrt{'.repeat(200)}x${'}'.repeat(200)}`;
    expect(() => renderToStaticMarkup(createElement(LatexView, { source: deep }))).not.toThrow();
    expect(renderToStaticMarkup(createElement(LatexView, { source: deep })).length).toBeLessThan(20_000);

    const inherited = renderToStaticMarkup(createElement(LatexView, { source: '\\constructor + \\toString' }));
    expect(inherited).toContain('constructor');
    expect(inherited).toContain('toString');
    expect(inherited).not.toContain('[object');
  });

  it('enforces renderer plot curve limits, cross-plot sample budgets and shared samplePlot budgets', () => {
    const runtime = stubRuntime();
    const tooMany = mountVisual(plotNode('too-many-curves', 17, 10), runtime);
    expect(tooMany).toContain('plot supports at most 16 curves');
    expect(tooMany).not.toContain('<svg');

    const sharedRuntime = stubRuntime();
    expect(mountVisual(plotNode('first-plot', 11, 1000), sharedRuntime)).toContain('<svg');
    const second = mountVisual(plotNode('second-plot', 11, 1000), sharedRuntime);
    expect(second).toContain(String(MAX_LOCAL_PLOT_POINTS));
    expect(second).not.toContain('<svg');

    const shared = { steps: 0, limit: 2_000_000 };
    const sample = samplePlot(compileLatex('y = x'), {}, 0, 2, 20, shared);
    expect(sample.points).toHaveLength(20);
    expect(shared.steps).toBeGreaterThan(0);

    const heavy = compileLatex(`y = ${Array.from({ length: 600 }, () => 'x').join(' + ')}`);
    let error: unknown = null;
    try {
      samplePlot(heavy, {}, 0, 1, 100, { steps: 0, limit: 500 });
    } catch (cause) {
      error = cause;
    }
    expect(error).toBeInstanceOf(LatexError);
    expect((error as LatexError).code).toBe('latex-budget');
  });
});

// ---------------------------------------------------------------------------
// Runtime security boundaries: value budgets, control constraints & ownership
// ---------------------------------------------------------------------------

describe('runtime security boundaries', () => {
  it('accepts expression values at exact limits and rejects over-budget inputs and templates', () => {
    expect(compileExpression('len(s)').evaluate({ s: 'a'.repeat(MAX_LOCAL_STRING_LENGTH) })).toBe(MAX_LOCAL_STRING_LENGTH);
    expect(compileExpression('len(items)').evaluate({ items: Array.from({ length: MAX_LOCAL_ARRAY_LENGTH }, () => '') })).toBe(MAX_LOCAL_ARRAY_LENGTH);
    const half = 'a'.repeat(HALF_VALUE_BUDGET);
    expect(compileExpression('len(items)').evaluate({ items: [half, half] })).toBe(2);
    expect(compileExpression('len(s)').evaluate({ s: '😀' })).toBe(1);

    expect(() => compileExpression('len(s)').evaluate({ s: 'a'.repeat(MAX_LOCAL_STRING_LENGTH + 1) })).toThrow();
    expect(() => compileExpression('len(items)').evaluate({ items: Array.from({ length: MAX_LOCAL_ARRAY_LENGTH + 1 }, () => '') })).toThrow();
    expect(() => compileExpression('len(items)').evaluate({ items: ['a'.repeat(MAX_LOCAL_STRING_LENGTH + 1)] })).toThrow();
    const over = 'a'.repeat(HALF_VALUE_BUDGET + 1);
    expect(() => compileExpression('len(items)').evaluate({ items: [over, over] })).toThrow();

    const huge = 'a'.repeat(MAX_LOCAL_STRING_LENGTH + 1);
    expect(() => interpolate(huge, {})).toThrow();
    expect(() => expressionValue(huge, {})).toThrow();
    expect(interpolate('plain', {})).toBe('plain');
  });

  it('rejects over-budget initial state, writes and reset values atomically', () => {
    const text = compile('<input bind="s" label="x">');
    text.bindings.s.initial = 'a'.repeat(MAX_LOCAL_STRING_LENGTH + 1);
    expect(() => createLocalRuntime(text)).toThrow();

    const list = compile('<checklist bind="items" label="list">\n- [ ] one\n</checklist>');
    list.bindings.items.initial = Array.from({ length: MAX_LOCAL_ARRAY_LENGTH + 1 }, () => '');
    expect(() => createLocalRuntime(list)).toThrow();

    const document = compile('<input bind="s" label="x">\n<checklist bind="items" label="list">\n- [ ] one\n</checklist>');
    const runtime = createLocalRuntime(document);
    try {
      const input = findComponent(document, 'input');
      const checklist = findComponent(document, 'checklist');
      const before = runtime.snapshot();

      expect(runtime.set(input, 'a'.repeat(MAX_LOCAL_STRING_LENGTH + 1))[0]?.code).toBe('local.runtime.value');
      expect(runtime.snapshot()).toBe(before);
      expect(runtime.get(input)).toBe('');

      expect(runtime.set(checklist, Array.from({ length: MAX_LOCAL_ARRAY_LENGTH + 1 }, (_, i) => `item-${i}`))[0]?.code).toBe('local.runtime.value');
      expect(runtime.snapshot()).toBe(before);
      expect(runtime.get(checklist)).toEqual([]);

      expect(runtime.set(input, 'ok')).toEqual([]);
      const afterWrite = runtime.snapshot();
      document.bindings.s.initial = 'a'.repeat(MAX_LOCAL_STRING_LENGTH + 1);
      expect(() => runtime.reset(input)).toThrow();
      expect(runtime.get(input)).toBe('ok');
      expect(runtime.snapshot()).toBe(afterWrite);
    } finally { runtime.dispose(); }
  });

  it('rejects pathological email candidates and enforces shared control constraints', () => {
    const mailDoc = compile('<input bind="mail" label="邮箱" type="email">');
    const mailRuntime = createLocalRuntime(mailDoc);
    try {
      const input = findComponent(mailDoc, 'input');
      expect(mailRuntime.set(input, 'a@' + '.'.repeat(32000) + '@')[0]?.code).toBe('local.runtime.value');
      expect(mailRuntime.get(input)).toBe('');
      expect(mailRuntime.set(input, 'a@b.co')).toEqual([]);
    } finally { mailRuntime.dispose(); }

    const lenDoc = compile('<input bind="s" label="strict" max-length="3">\n<input bind="s" label="relaxed">');
    const lenRuntime = createLocalRuntime(lenDoc);
    try {
      const strict = findComponent(lenDoc, 'input', 0);
      const relaxed = findComponent(lenDoc, 'input', 1);
      const before = lenRuntime.snapshot();
      expect(lenRuntime.set(relaxed, 'longvalue')[0]?.code).toBe('local.runtime.value');
      expect(lenRuntime.snapshot()).toBe(before);
      expect(lenRuntime.get(strict)).toBe('');
      expect(lenRuntime.set(strict, 'abc')).toEqual([]);
      expect(lenRuntime.get(relaxed)).toBe('abc');

      const forgedRelaxed: LocalNode = { ...relaxed, attrs: { ...(relaxed.attrs ?? {}), 'max-length': '100' } };
      expect(lenRuntime.set(forgedRelaxed, 'longvalue')[0]?.code).toBe('local.runtime.value');
      expect(lenRuntime.get(strict)).toBe('abc');
    } finally { lenRuntime.dispose(); }

    const reqDoc = compile('<input bind="s" label="strict" required="true">\n<input bind="s" label="relaxed" type="email">');
    const reqRuntime = createLocalRuntime(reqDoc);
    try {
      const relaxed = findComponent(reqDoc, 'input', 1);
      expect(reqRuntime.set(relaxed, '')[0]?.code).toBe('local.runtime.value');
      expect(reqRuntime.set(relaxed, 'not-an-email')[0]?.code).toBe('local.runtime.value');
      expect(reqRuntime.set(relaxed, 'a@b.co')).toEqual([]);
    } finally { reqRuntime.dispose(); }
  });

  it('ignores forged binding metadata and unregistered reset nodes', () => {
    const document = compile('<input bind="secret" label="secret">\n<input bind="other" label="other">');
    const runtime = createLocalRuntime(document);
    try {
      const secret = findComponent(document, 'input', 0);
      const other = findComponent(document, 'input', 1);
      expect(runtime.set(secret, 'value')).toEqual([]);

      const forged: LocalNode = { ...other, attrs: { ...(other.attrs ?? {}), bind: 'secret' } };
      expect(runtime.get(forged)).toBe('');
      expect(runtime.set(forged, 'x')).toEqual([]);
      expect(runtime.get(secret)).toBe('value');
      expect(runtime.get(other)).toBe('x');

      const unregistered: LocalNode = { ...secret, id: 'not-registered', children: [secret] };
      runtime.reset(unregistered);
      expect(runtime.get(secret)).toBe('value');
    } finally { runtime.dispose(); }
  });

  it('isolates checklist arrays from evaluate, get, snapshots and initial state mutation', () => {
    const document = compile('<checklist bind="items" label="list">\n- [x] one\n- [ ] two\n</checklist>');
    const runtime = createLocalRuntime(document);
    try {
      const checklist = findComponent(document, 'checklist');
      expect(runtime.get(checklist)).toEqual(['item-1']);

      (document.bindings.items.initial as string[]).push('forged');
      expect(runtime.get(checklist)).toEqual(['item-1']);
      expect(runtime.snapshot().state.items).toEqual(['item-1']);

      const evaluated = runtime.evaluate('items') as string[];
      evaluated.push('forged');
      expect(runtime.evaluate('items')).toEqual(['item-1']);

      const fetched = runtime.get(checklist) as string[];
      fetched.splice(0, fetched.length, 'forged');
      expect(runtime.get(checklist)).toEqual(['item-1']);

      const snapshot = runtime.snapshot();
      try { (snapshot.state.items as string[]).push('forged'); } catch { /* frozen is safe */ }
      expect(snapshot.state.items).toEqual(['item-1']);
      expect(runtime.snapshot().state.items).toEqual(['item-1']);
      expect(runtime.set(checklist, ['forged'])[0]?.code).toBe('local.runtime.value');
    } finally { runtime.dispose(); }
  });

  it('keeps evaluating after the runtime expression cache evicts old entries', () => {
    const document = compile('<slider bind="n" label="n" initial="1" min="0" max="1000">');
    const runtime = createLocalRuntime(document);
    try {
      for (let index = 0; index < 300; index += 1) {
        expect(runtime.evaluate(`n + ${index}`)).toBe(1 + index);
      }
      expect(runtime.evaluate('n + 299')).toBe(300);
    } finally { runtime.dispose(); }
  });
});
