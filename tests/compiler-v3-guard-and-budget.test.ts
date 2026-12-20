import { describe, expect, it } from 'vitest';
import { createRMD, defineReactComponentPackage } from '../src/lite';
import { compileLocal } from '../src/local/compilation/compiler';
import { compilerV3 } from '../src/plugins/compiler-v3';
import { gfm } from '../src/plugins/gfm';
import { math } from '../src/plugins/math';
import controls from '../src/components/packs/controls';
import layout from '../src/components/packs/layout';
import data from '../src/components/packs/data';

const chip = defineReactComponentPackage({
  id: 'test/chip',
  name: 'chip',
  version: '1.0.0',
  capabilities: { interactive: false, static: true, ssr: true, offline: true },
  form: 'inline',
  render: ({ children }) => children.render(),
});

const slider = '<slider bind="n" label="Parameter" initial="2" min="0" max="100">';
const raised = { limits: { maxSyntaxNodes: 250_000 } } as const;

describe('compiler V3 nativeHtml guard narrowing', () => {
  const v3 = createRMD({ plugins: [controls, layout, data, chip, gfm, math, compilerV3] });
  const v2 = createRMD({ plugins: [controls, layout, data, chip, gfm, math] });

  it.each([
    ['slider with interpolation', '<slider label="Count" bind="n" initial="2">\n\nValue: {{ n + 1 }}'],
    ['panel container with slider', '<panel title="Box">\n\n<slider label="Count" bind="n" initial="2">\n\n</panel>'],
    ['const and computed declarations', '<const name="a" value="{{ 2 }}">\n\n<computed name="b" value="{{ a * 3 }}">\n\nResult: {{ b }}'],
    ['external declaration', '<external name="x" type="number" initial="5">\n\nValue: {{ x }}'],
    ['dataset declaration', '<dataset name="rows" key="id">\n\n| id | value |\n| --- | --- |\n| 1 | a |\n\n</dataset>\n\nReady'],
    ['validation declaration', '<slider label="N" bind="n" initial="5">\n\n<validation when="{{ n > 0 }}" message="positive">'],
    ['theme declaration', '<theme name="default">\n\n<slider label="N" bind="n" initial="1">'],
    ['inline built-in badge', 'Hello <badge>new</badge> world'],
    ['inline custom chip', 'Hello <chip>new</chip> world'],
    ['ordinary less-than text', 'Check a < b and x < 10'],
    ['fenced code containing html', '```html\n<div>hi</div>\n```'],
    ['mixed gfm, math, list and slider', '# Heading\n\n~~gone~~ $x^2$\n\n<slider label="N" bind="n" initial="2">\n\n- one\n- two\n\nValue {{ n }}'],
    ['mixed table and slider', '| A | B |\n| - | - |\n| 1 | 2 |\n\n<slider label="N" bind="n" initial="2">\n\nValue {{ n }}'],
    ['entity with slider', 'Tom &amp; Jerry\n\n<slider label="N" bind="n" initial="1">'],
    ['interactive table component', '<table label="Costs">\n\n| Item | Cost |\n| --- | --- |\n| A | 1 |\n\n</table>'],
  ])('uses Rust/Wasm block projection without html plugin for %s', (_label, source) => {
    const sv3 = v3.createSession();
    const sv2 = v2.createSession();
    try {
      const actual = sv3.compile(source);
      const expected = sv2.compile(source);
      expect(actual).toStrictEqual(expected);
      expect(sv3.stats.backend).toBe('v3');
      expect(['rust-blocks', 'rust-hybrid']).toContain(sv3.stats.route);
    } finally {
      sv3.dispose();
      sv2.dispose();
    }
  });

  it.each([
    ['generic type prose', 'Use Array<T> here'],
    ['div tag', '<div>raw</div>'],
    ['span tag', 'A <span>span</span> here'],
    ['br tag', 'Line one<br>Line two'],
    ['hr tag', '<hr>'],
    ['mark tag', 'A <mark>mark</mark> here'],
    ['sub tag', 'H<sub>2</sub>O'],
    ['sup tag', 'x<sup>2</sup>'],
    ['u tag', '<u>under</u>'],
    ['comment in header', '<!-- hello -->\n\n# Title'],
    ['comment in body', '# Title\n\n<!-- middle -->\n\nEnd'],
    ['autolink', 'Visit <https://example.com> today'],
    ['unknown tag', '<unknown-tag>hi</unknown-tag>'],
    ['native table markup inside registered table', '<table><tr><td>1</td></tr></table>'],
  ])('preserves exact JS parity without html plugin for %s', (_label, source) => {
    const sv3 = v3.createSession();
    const sv2 = v2.createSession();
    try {
      const actual = sv3.compile(source);
      const expected = sv2.compile(source);
      expect(actual).toStrictEqual(expected);
      expect(sv3.stats.backend).toBe('v3');
    } finally {
      sv3.dispose();
      sv2.dispose();
    }
  });

  it('falls back to local.html.fallback for unregistered <table> without html plugin', () => {
    const bareV3 = createRMD({ plugins: [controls, compilerV3] });
    const bareV2 = createRMD({ plugins: [controls] });
    const source = '<table><tr><td>1</td></tr></table>';
    const sv3 = bareV3.createSession();
    const sv2 = bareV2.createSession();
    try {
      const actual = sv3.compile(source);
      const expected = sv2.compile(source);
      expect(actual).toStrictEqual(expected);
      expect(actual.diagnostics.map(d => d.code)).toContain('local.component.unknown');
      expect(sv3.stats.backend).toBe('v3');
      expect(['js', 'rust-index']).toContain(sv3.stats.route);
    } finally {
      sv3.dispose();
      sv2.dispose();
    }
  });

  it('keeps native html tags falling back even when mixed with RMD components', () => {
    const source = '<slider label="N" bind="n" initial="2">\n\n<div>raw</div>\n\nValue: {{ n }}';
    const sv3 = v3.createSession();
    const sv2 = v2.createSession();
    try {
      const actual = sv3.compile(source);
      const expected = sv2.compile(source);
      expect(actual).toStrictEqual(expected);
      expect(actual.diagnostics.map(d => d.code)).toContain('local.html.fallback');
    } finally {
      sv3.dispose();
      sv2.dispose();
    }
  });
});

describe('compiler V3 early-exit budget rejection and raised budgets', () => {
  const overBudgetCases: readonly [string, string][] = [
    ['paragraphs-10000', 'word\n\n'.repeat(10_000)],
    ['paragraphs-20000', 'word\n\n'.repeat(20_000)],
    ['paragraphs-100000', 'word\n\n'.repeat(100_000)],
    ['formatted-paragraphs-5000', 'A **bold** paragraph with _emphasis_ and ordinary text.\n\n'.repeat(5_000)],
    ['article-2000', slider + '\n\n' + Array.from({ length: 2_000 }, (_, i) =>
      `## Section ${i + 1}\n\nA local document with **Markdown**, a computed value {{ n * ${i + 1} }}, and ordinary explanatory text.\n\n- Read the value\n- Adjust the parameter\n`).join('\n')],
    ['controls-10001', Array.from({ length: 10_001 }, (_, i) => `<slider bind="v${i}" label="Value ${i}" initial="2" min="0" max="100">`).join('\n')],
    ['controls-12000', Array.from({ length: 12_000 }, (_, i) => `<slider bind="v${i}" label="Value ${i}" initial="2" min="0" max="100">`).join('\n')],
    ['over-budget-list-50000', Array.from({ length: 50_000 }, (_, i) => `- Item ${i}`).join('\n')],
  ];

  it.each(overBudgetCases)('matches v2 diagnostic exactly when rejecting %s', (_id, source) => {
    const actual = compileLocal(source);
    const expected = compileLocal(source, undefined, { backend: 'v2' });
    expect(actual.ok).toBe(false);
    expect(actual.diagnostics[0]).toMatchObject({
      code: 'local.budget',
      messageKey: 'local.budget.nodes',
      phase: 'resource',
      recoverable: false,
      details: { budget: 'maxSyntaxNodes', limit: 10_000, actual: 10_001, unit: 'nodes' },
    });
    expect(actual).toStrictEqual(expected);
  });

  it('preserves precedence for trailing version directive, depth overflow, references, and lexical nodes', () => {
    const cases = [
      'word\n\n'.repeat(5_100) + '<!-- reactive-md: local-draft-1 -->',
      'word\n\n'.repeat(5_100) + '> '.repeat(1_001) + 'deep',
      'word\n\n'.repeat(5_100) + '- '.repeat(1_001) + 'deep',
      'word\n\n'.repeat(5_100) + '[link][target]\n\n[target]: /destination',
      'word\n\n'.repeat(5_100) + '<slider bind="n" initial="1">',
    ];
    for (const source of cases) {
      expect(compileLocal(source)).toStrictEqual(compileLocal(source, undefined, { backend: 'v2' }));
    }
    expect(compileLocal(cases[0]).diagnostics.some(d => d.code.startsWith('local.version.'))).toBe(true);
    expect(compileLocal(cases[1]).diagnostics[0]?.messageKey).toBe('local.budget.markdown-depth');
    expect(compileLocal(cases[2]).diagnostics[0]?.messageKey).toBe('local.budget.markdown-depth');

    const tabNested = 'word\n\n'.repeat(5_100) + '- a\n\t- b';
    expect(compileLocal(tabNested, { limits: { maxMarkdownDepth: 1 } }))
      .toStrictEqual(compileLocal(tabNested, { limits: { maxMarkdownDepth: 1 } }, { backend: 'v2' }));
    expect(compileLocal(tabNested, { limits: { maxMarkdownDepth: 1 } }).diagnostics[0]?.messageKey)
      .toBe('local.budget.markdown-depth');
  });

  it('preserves full list range when the parent list node itself is the (maxSyntaxNodes + 1)-th node', () => {
    const exactDefault = 'a\n\nb\n\n' + Array.from({ length: 4_000 }, () => '- x').join('\n');
    expect(compileLocal(exactDefault)).toStrictEqual(compileLocal(exactDefault, undefined, { backend: 'v2' }));

    const exactSmall = '- a\n- b\n- c';
    expect(compileLocal(exactSmall, { limits: { maxSyntaxNodes: 6 } }))
      .toStrictEqual(compileLocal(exactSmall, { limits: { maxSyntaxNodes: 6 } }, { backend: 'v2' }));
  });

  it('preserves strict: false recovery parity and maxParseWork precedence', () => {
    const over = 'word\n\n'.repeat(5_100);
    expect(compileLocal(over, { strict: false }))
      .toStrictEqual(compileLocal(over, { strict: false }, { backend: 'v2' }));
    expect(compileLocal(over, { limits: { maxParseWork: 100 } }))
      .toStrictEqual(compileLocal(over, { limits: { maxParseWork: 100 } }, { backend: 'v2' }));
    expect(compileLocal(over, { limits: { maxParseWork: 100 } }).diagnostics[0]?.messageKey)
      .toBe('local.budget.parse-work');
  });

  it('respects raised maxSyntaxNodes on the Rust/Wasm fast path', () => {
    const cases: readonly [string, string, boolean][] = [
      ['formatted-paragraphs-5000-raised', 'A **bold** paragraph with _emphasis_ and ordinary text.\n\n'.repeat(5_000), true],
      ['article-2000-raised', slider + '\n\n' + Array.from({ length: 2_000 }, (_, i) =>
        `## Section ${i + 1}\n\nA local document with **Markdown**, a computed value {{ n * ${i + 1} }}, and ordinary explanatory text.\n\n- Read the value\n- Adjust the parameter\n`).join('\n'), true],
      ['controls-12000-raised', Array.from({ length: 12_000 }, (_, i) => `<slider bind="v${i}" label="Value ${i}" initial="2" min="0" max="100">`).join('\n'), false],
      ['paragraphs-100000-raised', 'word\n\n'.repeat(100_000), false],
    ];
    for (const [id, source, expectWasmRoute] of cases) {
      const reports: { backend: string; route: string }[] = [];
      const actual = compileLocal(source, raised, { onBackend: r => reports.push(r) });
      const expected = compileLocal(source, raised, { backend: 'v2' });
      expect(actual.ok, id).toBe(true);
      expect(actual, id).toStrictEqual(expected);
      expect(reports[0]?.backend, id).toBe('v3');
      if (expectWasmRoute) {
        expect(['rust-blocks', 'rust-hybrid'], id).toContain(reports[0]?.route);
      }
    }
  });
});
