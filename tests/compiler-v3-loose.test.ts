import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import { compileLocalTracked } from '../src/compiler/core/semantics/document-compile';
import { plainCompiledData } from '../src/compiler/core/publication/compiled-data';
import { withFinalStatus } from '../src/compiler/core/session/source-phase';
import { compileLocalRecoveringTracked, compileLocalStreamingTracked } from '../src/compiler/core/session/streaming';
import { createLocalCompileSession } from '../src/compiler/session';
import { compileLocal } from '../src/local/compilation/compiler';
import type { LocalCompileOptions } from '../src/local/types';
import corpus from './fixtures/compiler-v2-corpus.json';

const loose = { strict: false, markdownBreaks: true } as const;
// The oracle is the document-wide loose parser, not the strict backend and
// not another instance of the optimized session.
function reference(text: string, options: LocalCompileOptions = loose) {
  return plainCompiledData(withFinalStatus(compileLocalRecoveringTracked(text, options, undefined, false).result, 'final'));
}
const markup = '<slider label="Count" bind="n" initial="1">\n\nValue {{ n }}';
describe('checkpoint compilation for loose final documents', () => {
  it.each([
    ['Markdown', Array.from({ length: 110 }, (_, i) => 'Paragraph number ' + i + ' here.').join('\n\n')],
    ['components', '<theme name="default">\n\n' + markup + '\n\n' + Array.from({ length: 50 }, (_, i) => '# Section ' + i + '\n\nOrdinary text ' + i + '.').join('\n\n')],
  ])('reuses actual checkpoints for clean %s and does not change the published IR', (_, source) => {
    const session = createLocalCompileSession();
    try {
      let text = source;
      expect(session.compileShared(text, loose, 'final')).toStrictEqual(reference(text));
      expect(session.stats.route).toMatch(/^rust-(?:blocks|hybrid)$/);
      for (const insert of ['AAA', 'ABC', 'ABCDEF']) {
        text = source.replace(/(Paragraph number |Ordinary text )3/, '$1' + insert);
        expect(session.compileShared(text, loose, 'final')).toStrictEqual(reference(text));
        expect(session.stats.reusedBlocks).toBeGreaterThan(20);
        expect(session.stats.compiledCharacters).toBeLessThan(text.length);
      }
    } finally { session.dispose(); }
  });

  it('keeps the authored IR for a loose reader with an HTML-island hint', () => {
    const source = '# Document\n\nPlain text.\n\n' + markup;
    const options = { ...loose, htmlIslands: true } as const;
    const session = createLocalCompileSession();
    try {
      for (const text of [source, source.replace('Plain text', 'Updated text')]) {
        expect(session.compileShared(text, options, 'final')).toStrictEqual(reference(text, options));
      }
      expect(session.stats.reusedBlocks).toBeGreaterThan(0);
    } finally { session.dispose(); }
  });

  it('changes routes as tags break and heal, retaining ranges and text outside literal fallback', () => {
    const session = createLocalCompileSession();
    const before = '# Heading\n\n<card>\nBody\n', after = '\n\n## Following\n\nUnchanged words here.\n';
    try {
      for (const text of [before + '</card>' + after, before + after, before + after.replace('words', 'tokens'),
        before + '</card>' + after.replace('words', 'tokens'), before + '</card>' + after]) {
        const result = session.compileShared(text, loose, 'final');
        expect(result).toStrictEqual(reference(text));
        if (!text.includes('</card>')) {
          expect(result.status).toBe('recovered');
          expect(result.recoveries?.some(r => r.code === 'local.recovery.unclosed')).toBe(true);
          if (text.includes('tokens')) expect(session.stats.route).toBe('presentation');
        }
      }
    } finally { session.dispose(); }
  });

  it('keeps streaming, reduced budgets and one-shot semantic errors on their own contracts', () => {
    const session = createLocalCompileSession();
    try {
      for (const text of [markup, '<card>\n\n{{ missing }}', '{{ missing }}', '<div><b>Hello', '</card>\n\nSafe']) {
        expect(session.compileShared(text, loose, 'streaming')).toStrictEqual(plainCompiledData(compileLocalStreamingTracked(text, loose).result));
        const limited = { ...loose, limits: { maxSyntaxNodes: 4, maxParseWork: 90 } };
        expect(session.compileShared(text, limited, 'final')).toStrictEqual(reference(text, limited));
        expect(compileLocal(text, loose)).toStrictEqual(plainCompiledData(compileLocalTracked(text, loose).result));
        expect(session.compileShared(text, loose, 'final')).toStrictEqual(reference(text));
      }
    } finally { session.dispose(); }
  });

  it('matches the independent recovery parser on the existing grammar corpus and ambiguous mixed markup', () => {
    const session = createLocalCompileSession();
    try {
      const cases = [
        ...corpus.cases.map(item => item.source),
        // Protected openers, opaque raw HTML and broken nesting must not be
        // silently accepted as ordinary checkpoint prose.
        ...['`<card>`', '\\<card>', '$<card>$', '{{ "<card>" }}', '<!-- <card> -->', '    <card>',
          '\u0060\u0060\u0060rmd\n<card>\n\u0060\u0060\u0060', '<pre><code>text', '<not-installed>', '<panel>', '<br>',
          '<span>word', '<textarea>word', '<!-- rhemlet: local-draft-99 -->'].flatMap(head =>
          ['</card>', '</panel>', '<strong>text', '{{ missing }}', '# Following\n\nEnd'].map(tail => head + '\n\n' + tail)),
      ];
      for (const text of cases) expect(session.compileShared(text, loose, 'final'), text).toStrictEqual(reference(text));
    } finally { session.dispose(); }
  });

  it('preserves diagnostics, ranges, and IR across deterministic damage/repair sequences', () => {
    const session = createLocalCompileSession();
    const prefixes = ['', '\n', '\\', '`', '[', '    ', '> ', '<card>\n', '<div>', '```\n', '<!--', '<pre>', '<open-unknown>', '<details>\n<summary>'];
    const middles = ['<panel>', '</panel>', '<card>', '</card>', '<span>', '</div>', '<br>', '<summary>', '{{ missing }}',
      '<number initial="1">', '<theme name="default">', '<script>', '<plaintext>', '<!-- rhemlet: local-draft-47 -->',
      '<xyz>', '</xyz>', '<not-matched', '<raw-box>', '<badge>'];
    const tails = ['', '</card>', '</div>', '</panel>', '</span>', '</details>', '</pre>', '\n\n# Later\n\nText', '`', '\n```',
      '-->', '\n\nGood\n\n---', '</badge>'];
    let seed = 9087, text = '';
    const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    const pick = (values: readonly string[]) => values[next() % values.length];
    // Run the same 1,800-case local acceptance corpus without adding long
    // documents or machine-specific timing thresholds to the unit tests.
    const rounds = process.env.RHEMLET_EXTENDED_RECOVERY_TESTS === '1' ? 1800 : 120;
    try {
      for (let i = 0; i < rounds; i++) {
        if (i % 3 === 0) text = pick(prefixes) + pick(middles) + pick(['', ' ', '\n', '\r\n\r\n', '\n\n', '\n    ', '\n\n> ']) + pick(tails);
        else {
          const at = next() % (text.length + 1);
          text = text.slice(0, at) + pick(['x', '<', ' ', '\n', '</panel>', '`', '', '#', '\\']) + text.slice(at + next() % 3);
        }
        const actual = session.compileShared(text, loose, 'final'), expected = reference(text);
        if (!isDeepStrictEqual(actual, expected)) expect(actual, 'case ' + i + ': ' + JSON.stringify(text)).toStrictEqual(expected);
      }
    } finally { session.dispose(); }
  });
});
