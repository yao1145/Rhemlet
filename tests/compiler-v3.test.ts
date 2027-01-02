import { describe, expect, it } from 'vitest';
import { createRhemlet, defineReactComponentPackage } from '../src/lite';
import { compileLocal } from '../src/local/compilation/compiler';
import { createCompilerV2CompileSession, createLocalCompileSession } from '../src/compiler/session';
import { compilerV3 } from '../src/plugins/compiler-v3';
import { gfm } from '../src/plugins/gfm';
import { math } from '../src/plugins/math';
import controls from '../src/components/packs/controls';
import layout from '../src/components/packs/layout';
import data from '../src/components/packs/data';
import { createLocalConfig } from '../src/sdk/config';
import { defineLocalTheme } from '../src/sdk/theme';
import { MAX_INLINE_IMAGE_BYTES } from '../src/contracts/limits';
import { standardAssembly } from '../src/assemblies/default-options';
import { LocalParseCache } from '../src/local/parsing/parse-cache';
import { hasInlineImageCache } from '../src/compiler/core/syntax/inline-images';
import { walkLocalNodes } from '../src/local/source/source-context';
import type { LocalCompileOptions } from '../src/local/types';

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

function compileV2Reference(source: string, options: LocalCompileOptions) {
  const js = createCompilerV2CompileSession();
  try {
    return js.compile(source, options, 'final');
  } finally {
    js.dispose();
  }
}

describe('compiler V3 nativeHtml guard narrowing', () => {
  const v3 = createRhemlet({ plugins: [controls, layout, data, chip, gfm, math, compilerV3] });
  const v2 = createRhemlet({ plugins: [controls, layout, data, chip, gfm, math] });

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
    const bareV3 = createRhemlet({ plugins: [controls, compilerV3] });
    const bareV2 = createRhemlet({ plugins: [controls] });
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

  it('keeps native html tags falling back even when mixed with Rhemlet components', () => {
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
      'word\n\n'.repeat(5_100) + '<!-- rhemlet: local-draft-1 -->',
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

describe('incremental document references', () => {
  const control = '<slider bind="n" label="Price" initial="2" min="0" max="5">';
  const use = 'Read [this][source] first.';
  const definition = '[source]: https://example.com "Source"';
  const changed = '[SOURCE]: https://other.org/path "A title"';
  const alternate = '[source]: /second "Fallback"';
  const options = { strict: true, markdownBreaks: true } as const;
  const reference = (source: string) => compileV2Reference(source, options);

  it.each(['\n', '\r\n', '\r'])('reindexes distant uses without mutating snapshots (%j)', eol => {
    const session = createLocalCompileSession();
    const format = (...parts: string[]) => parts.join(eol + eol) + eol;
    const source = (line: string, suffix = 'Last') => format(
      '## First', use, control, 'Result {{ n + 1 }}', use, line, '## Next', '![photo][source]', use, suffix,
    );
    try {
      const retained = [];
      const snapshots = [];
      for (const line of [definition, changed, changed + '-invalid', changed, '[other]: /short', definition]) {
        const text = source(line);
        const actual = session.compileShared!(text, options, 'final', true);
        const expected = reference(text);
        expect(actual).toStrictEqual(expected);
        retained.push(actual);
        snapshots.push(expected);
        expect(session.stats.backend).toBe('v3');
        if (retained.length === 2) {
          expect(session.stats.route).toBe('presentation');
          expect(session.stats.compiledBlocks).toBe(1);
        }
        if (retained.length > 2) {
          expect(session.stats.mode).toBe('incremental');
          expect(session.stats.reusedBlocks).toBeGreaterThan(0);
        }
      }
      for (const text of [source(definition, 'Last changed'), source(definition).replace('n + 1', 'missing + 2'),
        source(definition).replace('n + 1', 'n + 2')]) {
        expect(session.compile(text, options, 'final')).toStrictEqual(reference(text));
      }
      expect(retained).toStrictEqual(snapshots);
    } finally {
      session.dispose();
    }
  });

  it('retains only unchanged published subtrees across a checkpoint and reference recovery', () => {
    const session = createLocalCompileSession();
    const text = (line: string) => ['## First', use, control, 'Result {{ n + 1 }}', use, line].join('\n\n');
    try {
      const initial = session.compileShared!(text(definition), options, 'final');
      if (!initial.ok) throw Error('expected successful compilation');
      for (const line of [changed, changed + '-bad', changed]) {
        const current = session.compileShared!(text(line), options, 'final');
        expect(current).toStrictEqual(reference(text(line)));
        if (!current.ok) throw Error('expected successful compilation');
        expect(current.document.nodes[0]).toBe(initial.document.nodes[0]);
        expect(current.document.nodes[2]).toBe(initial.document.nodes[2]);
      }
      expect(initial).toStrictEqual(reference(text(definition)));
    } finally {
      session.dispose();
    }
  });

  it('keeps duplicate order and ID shifts across the edited definition', () => {
    const session = createLocalCompileSession();
    try {
      for (const [left, right] of [[definition, alternate], [definition + '-bad', alternate],
        [changed, alternate], [alternate, changed], [alternate, '[other]: /alt'], [alternate + '-bad', changed]]) {
        const text = ['[source]', left, control, use, '[source][]', right, 'End'].join('\n\n');
        expect(session.compile(text, options, 'final')).toStrictEqual(reference(text));
      }
    } finally {
      session.dispose();
    }
  });

  it.each(['- [text][source]', '> [source]', '~~~md\n[source]\n~~~', '| A |\n| - |\n| [source] |',
    '<panel>\n\n[text][source]\n\n</panel>', '[**bold**][source] 😀', '[source] {{ missing }}'])(
    'keeps the document grammar authoritative for %s', block => {
      const session = createLocalCompileSession();
      try {
        for (const line of [definition, definition + '-bad', changed, '[source]: /alternate\n"Title"', definition]) {
          const text = [block, control, use, line].join('\n\n');
          expect(session.compile(text, options, 'final')).toStrictEqual(reference(text));
        }
      } finally {
        session.dispose();
      }
    },
  );

  it('does not miss a multiline title exposed by deleting an inline title', () => {
    const session = createLocalCompileSession();
    try {
      for (const line of ['[source]: /a "First"', '[source]: /a', '[source]: /b "Restored"']) {
        const text = [use, control, line + '\n"Next"'].join('\n\n');
        expect(session.compile(text, options, 'final')).toStrictEqual(reference(text));
      }
    } finally {
      session.dispose();
    }
  });
});

describe('theme prologue and document reference edits', () => {
  const theme = defineLocalTheme({
    id: 'example/paper', name: 'paper', version: '1.0.0',
    css: [{ id: 'tokens', css: '[data-rhm-theme="paper"] { --ink: #111111; }' }],
  });
  const options = { config: createLocalConfig({ themes: [theme] }), strict: true, markdownBreaks: true };
  const header = '<theme name="paper">';
  const control = '<slider bind="n" label="N" initial="2" min="0" max="10">';
  const definition = '[id]: /first "Note"';
  const lines = ['## Title', '[read][id]', control, 'Value {{ n + 1 }}.', definition];
  const js = (source: string) => compileV2Reference(source, options);

  it.each(['\n', '\r\n'])('retains a validated prologue and its reserved IDs with %j', eol => {
    for (const eof of ['', eol, eol + eol]) {
      const session = createLocalCompileSession();
      const source = [header, ...lines].join(eol + eol) + eof;
      const invalid = source.replace(definition, definition + '-bad');
      const renamed = source.replace('[id]:', '[other]:');
      const expected = js(source);
      try {
        const initial = session.compileShared!(source, options, 'final');
        expect(initial).toStrictEqual(expected);
        for (const updated of [invalid, source, renamed, source]) {
          const result = session.compileShared!(updated, options, 'final');
          expect(result).toStrictEqual(js(updated));
          expect(session.stats.backend).toBe('v3');
          expect(session.stats.route).toBe('shared-edit');
          expect(session.stats.compiledBlocks).toBe(2);
          expect(session.stats.reusedBlocks).toBeGreaterThan(0);
          if (!result.ok) throw Error('Expected a valid document');
          expect(result.document.themeRange).toEqual({ start: 0, end: header.length });
        }
        expect(initial).toStrictEqual(expected);
      } finally { session.dispose(); }
    }
  });

  it('keeps distant duplicate definitions and suffix IDs aligned', () => {
    const session = createLocalCompileSession();
    const source = [header, definition, ...lines.slice(0, -1), '[id]: /other', '![image][id]', '## End'].join('\n\n');
    try {
      for (const text of [source, source.replace(definition, definition + '-bad'),
        source.replace('[id]: /first', '[moved]: /first'), source]) {
        expect(session.compileShared!(text, options, 'final')).toStrictEqual(js(text));
      }
    } finally { session.dispose(); }
  });

  it.each([
    '<theme name="unknown">\n\n',
    '<!-- rhemlet: v1 + macros -->\n\n' + header + '\n\n',
    header + '\n',
    header + '\r\n\n',
    header + '\n\n<panel>\n\n[read][id]\n\n</panel>\n\n',
    header + '\n\n{{ missing }}\n\n',
    header + '\n\n<div><em>HTML</em></div>\n\n',
    header + '\n\nA <span>span</span>.\n\n',
    header + '\n\n<iframe src="https://example.org"></iframe>\n\n',
    header + '\n\n<opaque-unknown>\n\n',
    header + '\n\n> [read][id]\n\n',
  ])('leaves uncertain or diagnostic contexts to the grammar: %s', prefix => {
    const session = createLocalCompileSession();
    const source = prefix + lines.join('\n\n');
    try {
      for (const text of [source, source + '-bad']) {
        expect(session.compileShared!(text, options, 'final')).toStrictEqual(js(text));
      }
      expect(session.stats.route).not.toBe('shared-edit');
    } finally { session.dispose(); }
  });

  it('does not reuse a moved, edited or reintroduced theme prologue', () => {
    const session = createLocalCompileSession();
    const source = [header, ...lines].join('\n\n');
    try {
      for (const text of [source, source.replace('paper', 'other') + '-bad',
        source.replace('\n\n', '\n') + '-bad', source.slice(header.length + 2), source]) {
        expect(session.compileShared!(text, options, 'final')).toStrictEqual(js(text));
      }
    } finally { session.dispose(); }
  });
});

describe('compiler V3 inline base64 image pre-substitution', () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const smallImg = `![Small](${png})`;
  const largeImg = smallImg.replace('CYII=', 'CYII' + 'A'.repeat(1_200_000) + '=');
  const prose = '# Intro\n\nSome prose.\n\n' + 'Paragraph text.\n\n'.repeat(20);

  it('compiles >1 MiB base64 image documents through Wasm V3 with exact V2 parity and fast warm edits', () => {
    const sourceA = largeImg + '\n\n' + prose + 'End A';
    const sourceB = largeImg + '\n\n' + prose + 'End B';
    const v3 = createLocalCompileSession();
    const v2 = createCompilerV2CompileSession();
    try {
      const aV3 = v3.compileShared!(sourceA);
      const aV2 = v2.compileShared!(sourceA);
      expect(aV3.ok).toBe(true);
      expect(aV3).toStrictEqual(aV2);
      expect(v3.stats.backend).toBe('v3');
      expect(['rust-blocks', 'rust-hybrid']).toContain(v3.stats.route);
      expect(v3.stats.wasm?.accepted).toBeGreaterThanOrEqual(1);
      expect(v3.stats.wasm?.transferredCodeUnits ?? Infinity).toBeLessThan(10_000);
      if (aV3.ok) {
        expect(aV3.document.source).toBe(sourceA);
        const imgA = [...walkLocalNodes(aV3.document.nodes)].find(n => n.type === 'image')!;
        expect(imgA.url).toBeUndefined();
        expect('url' in imgA).toBe(false);
        expect(imgA.inlineImageRange).toEqual({ start: sourceA.indexOf('data:'), end: sourceA.indexOf(')') });

        const bV3 = v3.compileShared!(sourceB);
        const bV2 = v2.compileShared!(sourceB);
        expect(bV3.ok).toBe(true);
        expect(bV3).toStrictEqual(bV2);
        expect(v3.stats.backend).toBe('v3');
        expect(['presentation', 'shared-edit', 'rust-blocks', 'rust-hybrid']).toContain(v3.stats.route);
        if (bV3.ok) {
          const imgB = [...walkLocalNodes(bV3.document.nodes)].find(n => n.type === 'image')!;
          expect(imgB.id).toBe(imgA.id);
          expect(imgB.inlineImageRange).toEqual(imgA.inlineImageRange);
          expect(bV3.document.source).toBe(sourceB);
        }
      }
    } finally {
      v3.dispose();
      v2.dispose();
    }
  });

  it('preserves diagnostics, confirmation fallback, and byte budget edges on V3', () => {
    const v3 = createLocalCompileSession();
    try {
      const warnDoc = largeImg + '\n\n<slidr />\n\n# After';
      const warnActual = v3.compile(warnDoc);
      const warnExpected = compileLocal(warnDoc, undefined, { backend: 'v2' });
      expect(warnActual).toStrictEqual(warnExpected);
      expect(v3.stats.backend).toBe('v3');
      expect(['rust-blocks', 'rust-hybrid', 'rust-index']).toContain(v3.stats.route);

      const errDoc = largeImg + ' {{missingValue}}';
      expect(v3.compile(errDoc)).toStrictEqual(compileLocal(errDoc, undefined, { backend: 'v2' }));

      const fenced = '~~~\n' + largeImg + '\n~~~';
      const fencedRes = v3.compile(fenced);
      expect(fencedRes.ok).toBe(false);
      expect(fencedRes.diagnostics[0]?.messageKey).toBe('local.budget.document');

      const validThenFenced = largeImg + '\n\nBody';
      expect(v3.compile(validThenFenced).ok).toBe(true);
      const nowFenced = '~~~\n' + validThenFenced + '\n~~~';
      const nowFencedRes = v3.compile(nowFenced);
      expect(nowFencedRes.ok).toBe(false);
      expect(nowFencedRes.diagnostics[0]?.messageKey).toBe('local.budget.document');

      const payload = 'A'.repeat(Math.ceil(MAX_INLINE_IMAGE_BYTES / 3) * 4 - 2);
      const exact = `![x](data:image/png;base64,${payload}==)`;
      const over = `![x](data:image/png;base64,${payload}Q=)`;
      expect(v3.compile(exact).ok).toBe(true);
      const overRes = v3.compile(over);
      expect(overRes.ok).toBe(false);
      expect(overRes.diagnostics[0]?.messageKey).toBe('local.budget.inlineImage');
    } finally {
      v3.dispose();
    }
  });

  it('evicts cached inline image spans when LocalParseCache is cleared or disposed', () => {
    const cache = new LocalParseCache(standardAssembly);
    const source = largeImg + '\n\n# Title';
    expect(cache.parse(source).diagnostics).toEqual([]);
    expect(hasInlineImageCache(cache)).toBe(true);
    cache.clear();
    expect(hasInlineImageCache(cache)).toBe(false);

    expect(cache.parse(source).diagnostics).toEqual([]);
    expect(hasInlineImageCache(cache)).toBe(true);
    cache.dispose();
    expect(hasInlineImageCache(cache)).toBe(false);
  });

  it('re-scans when edits complete or un-fence a second inline image >32 chars away', () => {
    const v3 = createLocalCompileSession();
    const v2 = createCompilerV2CompileSession();
    try {
      const padding = 'A'.repeat(120);
      const incomplete = largeImg + '\n\n![Second](' + png.replace('CYII=', 'CYII' + padding + '=');
      const completed = incomplete + ')';
      expect(v3.compileShared!(incomplete)).toStrictEqual(v2.compileShared!(incomplete));
      const completedV3 = v3.compileShared!(completed);
      const completedV2 = v2.compileShared!(completed);
      expect(completedV3).toStrictEqual(completedV2);
      if (completedV3.ok) {
        const imgs = [...walkLocalNodes(completedV3.document.nodes)].filter(n => n.type === 'image');
        expect(imgs).toHaveLength(2);
        expect(imgs[1].inlineImageRange).toEqual({
          start: completed.lastIndexOf('data:'),
          end: completed.lastIndexOf(')'),
        });
      }

      const fenced = largeImg + '\n\n~~~\n' + 'x'.repeat(60) + '\n' + smallImg + '\n~~~';
      const unfenced = fenced.replace('~~~\n', '');
      expect(v3.compileShared!(fenced)).toStrictEqual(v2.compileShared!(fenced));
      const unfencedV3 = v3.compileShared!(unfenced);
      const unfencedV2 = v2.compileShared!(unfenced);
      expect(unfencedV3).toStrictEqual(unfencedV2);
      if (unfencedV3.ok) {
        const imgs = [...walkLocalNodes(unfencedV3.document.nodes)].filter(n => n.type === 'image');
        expect(imgs).toHaveLength(2);
        expect(imgs[1].inlineImageRange).toEqual({
          start: unfenced.lastIndexOf('data:'),
          end: unfenced.lastIndexOf(')'),
        });
      }
    } finally {
      v3.dispose();
      v2.dispose();
    }
  });

  it('preserves status, transientDiagnostics, route reset, and guarded sourcePhase on inline image errors', () => {
    const v3 = createLocalCompileSession();
    const v2 = createCompilerV2CompileSession();
    try {
      const payload = 'A'.repeat(Math.ceil(MAX_INLINE_IMAGE_BYTES / 3) * 4 - 2);
      const over = `![x](data:image/png;base64,${payload}Q=)`;

      const finalRes = v3.compileShared!(over, undefined, 'final');
      expect(finalRes.ok).toBe(false);
      expect(finalRes.status).toBe('failed');
      expect(finalRes.diagnostics[0]?.messageKey).toBe('local.budget.inlineImage');

      const streamRes = v3.compileShared!(over, undefined, 'streaming');
      expect(streamRes.ok).toBe(false);
      expect(streamRes.status).toBe('failed');
      expect(streamRes.transientDiagnostics).toEqual([]);
      expect(streamRes.diagnostics[0]?.messageKey).toBe('local.budget.inlineImage');

      // Ensure fallback from Pass 1 does not retain stale Wasm route/regions
      const fenced = '~~~\n' + largeImg + '\n~~~';
      const fallbackRes = v3.compileShared!(fenced);
      expect(fallbackRes.ok).toBe(false);
      expect(fallbackRes.diagnostics[0]?.messageKey).toBe('local.budget.document');
      expect(v3.stats.route).toBe('js');
      expect(v3.stats.wasm?.fallbackRegions).toEqual([]);

      // Guard against throwing sourcePhase getter (matches SharedCompileSession / V2 via optionSourcePhase)
      let reads = 0;
      const throwingOnce = Object.defineProperty({}, 'sourcePhase', {
        enumerable: true,
        get() {
          if (++reads === 1) throw new Error('boom');
          return 'final';
        },
      }) as LocalCompileOptions;
      expect(() => v3.compileShared!(smallImg, throwingOnce)).not.toThrow();
      const v3Throw = v3.compileShared!(smallImg, throwingOnce);
      const v2Throw = v2.compileShared!(smallImg, throwingOnce);
      expect(v3Throw).toStrictEqual(v2Throw);
    } finally {
      v3.dispose();
      v2.dispose();
    }
  });
});
