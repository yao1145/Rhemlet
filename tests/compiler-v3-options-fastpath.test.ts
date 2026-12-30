import { describe, expect, it } from 'vitest';
import { plainCompiledData } from '../src/compiler/core/publication/compiled-data';
import { withFinalStatus } from '../src/compiler/core/session/source-phase';
import { compileLocalRecoveringTracked, compileLocalStreamingTracked } from '../src/compiler/core/session/streaming';
import { createCompilerV2CompileSession, createLocalCompileSession } from '../src/compiler/session';
import { compileLocal } from '../src/local/compilation/compiler';
import type { LocalCompileOptions, LocalHostComponentSchema } from '../src/local/types';
import { STREAMING_SOURCE_CASES } from './fixtures/streaming-source';

function v2Compile(source: string, options?: LocalCompileOptions) {
  const session = createCompilerV2CompileSession();
  try {
    return session.compile(source, options, 'final');
  } finally {
    session.dispose();
  }
}

function looseReference(source: string, options: LocalCompileOptions) {
  return plainCompiledData(withFinalStatus(compileLocalRecoveringTracked(source, options, undefined, false).result, 'final'));
}

function makeDoc(body: string, paragraphs = 20): string {
  const sections = Array.from({ length: paragraphs }, (_, i) => `## Section ${i + 1}\n\nParagraph number ${i + 1} with plain words.`);
  return `<theme name="default">\n\n${body}\n\n${sections.join('\n\n')}`;
}

describe('compiler V3 option fast paths', () => {
  describe('limits (raised and lowered)', () => {
    const strictDoc = makeDoc('<slider label="Count" bind="n" initial="2">\n\nCurrent value {{ n }}.');

    it.each([
      ['raised maxSyntaxNodes', { limits: { maxSyntaxNodes: 250_000 } }],
      ['raised maxParseWork', { limits: { maxParseWork: 50_000_000 } }],
      ['raised both', { limits: { maxSyntaxNodes: 250_000, maxParseWork: 50_000_000 } }],
      ['loose + raised maxSyntaxNodes', { strict: false, limits: { maxSyntaxNodes: 250_000 } }],
      ['loose + raised maxParseWork', { strict: false, limits: { maxParseWork: 50_000_000 } }],
      ['loose + raised both', { strict: false, limits: { maxSyntaxNodes: 250_000, maxParseWork: 50_000_000 } }],
    ])('keeps V3 fast routes for %s on initial compile and warm edits', (_label, options: LocalCompileOptions) => {
      const ref = (text: string) => options.strict === false ? looseReference(text, options) : v2Compile(text, options);
      const session = createLocalCompileSession();
      try {
        let text = strictDoc;
        const first = session.compile(text, options, 'final');
        expect(first).toStrictEqual(ref(text));
        expect(session.stats.backend).toBe('v3');
        expect(['rust-blocks', 'rust-hybrid']).toContain(session.stats.route);

        for (const replacement of ['updated words', 'longer revised words']) {
          text = strictDoc.replace('Paragraph number 3 with plain words.', `Paragraph number 3 with ${replacement}.`);
          const next = session.compile(text, options, 'final');
          expect(next).toStrictEqual(ref(text));
          expect(['presentation', 'shared-edit', 'incremental']).toContain(session.stats.route);
          expect(session.stats.reusedBlocks).toBeGreaterThan(0);
        }

        // Also check one-shot compileLocal parity.
        expect(compileLocal(strictDoc, options)).toStrictEqual(compileLocal(strictDoc, options, { backend: 'v2' }));
      } finally {
        session.dispose();
      }
    });

    it('keeps lowered limits strictly conservative with exact budget diagnostics', () => {
      const cases: readonly [string, LocalCompileOptions][] = [
        ['maxSyntaxNodes: 4', { limits: { maxSyntaxNodes: 4 } }],
        ['maxParseWork: 90', { limits: { maxParseWork: 90 } }],
        ['loose maxSyntaxNodes: 4', { strict: false, limits: { maxSyntaxNodes: 4 } }],
        ['loose maxParseWork: 90', { strict: false, limits: { maxParseWork: 90 } }],
      ];
      const source = makeDoc('<slider label="Count" bind="n" initial="2">\n\nValue {{ n }}.', 5);
      for (const [label, options] of cases) {
        const session = createLocalCompileSession();
        try {
          const actual = session.compile(source, options, 'final');
          const expected = options.strict === false ? looseReference(source, options) : v2Compile(source, options);
          expect(actual, label).toStrictEqual(expected);
          expect(actual.ok, label).toBe(false);
          expect(actual.diagnostics[0]?.code, label).toBe('local.budget');
          expect(compileLocal(source, options), label).toStrictEqual(compileLocal(source, options, { backend: 'v2' }));
        } finally {
          session.dispose();
        }
      }
    });
  });

  describe('embedding profiles', () => {
    const richDoc = makeDoc([
      '<external slot="hero">',
      '<slider label="Count" bind="n" initial="2">',
      'Value is {{ n }}.',
      '![Diagram](diagram.png)',
    ].join('\n\n'));

    const proseDoc = makeDoc('<slider label="Count" bind="n" initial="2">\n\nValue is {{ n }}.');

    it.each([
      ['default empty object', {}, proseDoc, true],
      ['allowExternalSlots', { allowExternalSlots: true }, richDoc, true],
      ['allowInteractive: false', { allowInteractive: false }, richDoc, true],
      ['allowImages: false', { allowImages: false }, richDoc, false],
      ['expressions: literal', { expressions: 'literal' as const }, richDoc, false],
      ['onUnsupported: fallback', { onUnsupported: 'fallback' as const }, richDoc, true],
      ['allowInteractive: false + fallback', { allowInteractive: false, onUnsupported: 'fallback' as const }, richDoc, true],
    ])('matches V2 exactly for embedding %s on initial compile and warm edits', (_label, embedding: NonNullable<LocalCompileOptions['embedding']>, source, expectsFastInitial) => {
      const options: LocalCompileOptions = { embedding };
      const session = createLocalCompileSession();
      try {
        const first = session.compile(source, options, 'final');
        expect(first).toStrictEqual(v2Compile(source, options));
        expect(session.stats.backend).toBe('v3');
        if (expectsFastInitial) {
          expect(['rust-blocks', 'rust-hybrid']).toContain(session.stats.route);
        }

        const edited = source.replace('Paragraph number 5 with plain words.', 'Paragraph number 5 with revised words.');
        const second = session.compile(edited, options, 'final');
        expect(second).toStrictEqual(v2Compile(edited, options));
        if (embedding.expressions !== 'literal') {
          expect(['presentation', 'shared-edit']).toContain(session.stats.route);
          expect(session.stats.reusedBlocks).toBeGreaterThan(0);
        }

        expect(compileLocal(source, options)).toStrictEqual(compileLocal(source, options, { backend: 'v2' }));
      } finally {
        session.dispose();
      }
    });

    it('uses static markdown fast path for embedding profiles that allow images', () => {
      const plain = Array.from({ length: 15 }, (_, i) => `Paragraph ${i + 1} with plain prose.`).join('\n\n');
      for (const embedding of [
        { allowExternalSlots: true },
        { allowInteractive: false },
        { expressions: 'literal' as const },
        { onUnsupported: 'fallback' as const },
      ]) {
        const options: LocalCompileOptions = { embedding };
        const session = createLocalCompileSession();
        try {
          expect(session.compile(plain, options, 'final')).toStrictEqual(v2Compile(plain, options));
          expect(['rust-blocks', 'rust-hybrid']).toContain(session.stats.route);
        } finally {
          session.dispose();
        }
      }
    });
  });

  describe('hostComponents', () => {
    const hostComponents: readonly LocalHostComponentSchema[] = [
      { name: 'host-badge', form: 'leaf', props: { label: { kind: 'string' } } },
      { name: 'host-box', form: 'container', props: { title: { kind: 'string' } } },
      { name: 'host-chip', form: 'inline', props: {} },
    ];
    const options: LocalCompileOptions = { hostComponents };

    it('uses V3 fast routes for leaf and container host components with exact V2 parity', () => {
      const source = makeDoc([
        '<host-badge label="Beta"/>',
        '<host-box title="Info">\n\nInside the box.\n\n</host-box>',
      ].join('\n\n'));

      const session = createLocalCompileSession();
      try {
        expect(session.compile(source, options, 'final')).toStrictEqual(v2Compile(source, options));
        expect(session.stats.backend).toBe('v3');
        expect(['rust-blocks', 'rust-hybrid']).toContain(session.stats.route);

        const edited = source.replace('Paragraph number 4 with plain words.', 'Paragraph number 4 with edited words.');
        expect(session.compile(edited, options, 'final')).toStrictEqual(v2Compile(edited, options));
        expect(['presentation', 'shared-edit']).toContain(session.stats.route);
        expect(session.stats.reusedBlocks).toBeGreaterThan(0);
      } finally {
        session.dispose();
      }
    });

    it('matches V2 for leaf, container, and inline host components on initial compile and warm edits', () => {
      const source = makeDoc([
        '<host-badge label="Beta"/>',
        '<host-box title="Info">\n\nInside the box.\n\n</host-box>',
        'Inline <host-chip>tag</host-chip> here.',
        '<host-chip>Single line</host-chip>',
      ].join('\n\n'));

      const session = createLocalCompileSession();
      try {
        expect(session.compile(source, options, 'final')).toStrictEqual(v2Compile(source, options));
        expect(session.stats.backend).toBe('v3');

        const edited = source.replace('Paragraph number 4 with plain words.', 'Paragraph number 4 with edited words.');
        expect(session.compile(edited, options, 'final')).toStrictEqual(v2Compile(edited, options));
        expect(['presentation', 'shared-edit']).toContain(session.stats.route);
        expect(session.stats.reusedBlocks).toBeGreaterThan(0);

        const editedSingleLine = source.replace('<host-chip>Single line</host-chip>', '<host-chip>Updated line</host-chip>');
        expect(session.compile(editedSingleLine, options, 'final')).toStrictEqual(v2Compile(editedSingleLine, options));
      } finally {
        session.dispose();
      }
    });

    it('matches V2 for single-line paired inline host component at block boundary', () => {
      const cases = [
        '<host-chip>hello</host-chip>',
        '<host-chip>hello {{ n }}</host-chip>\n\n<slider bind="n" initial="1">',
        'Intro\n\n<host-chip>hello</host-chip>\n\nOutro',
      ];
      for (const source of cases) {
        const session = createLocalCompileSession();
        try {
          expect(session.compile(source, options, 'final')).toStrictEqual(v2Compile(source, options));
          expect(compileLocal(source, options)).toStrictEqual(compileLocal(source, options, { backend: 'v2' }));
        } finally {
          session.dispose();
        }
      }
    });
  });

  describe('observer', () => {
    it('keeps presentation route and populates sharedNodes and stages.totalMs when observer.onTrace is set', () => {
      const observer = { onTrace: () => {} };
      const options: LocalCompileOptions = { observer };
      const source = makeDoc('<slider label="Count" bind="n" initial="2">\n\nValue {{ n }}.');
      const session = createLocalCompileSession();
      try {
        expect(session.compile(source, options, 'final')).toStrictEqual(v2Compile(source));
        const edited = source.replace('Paragraph number 3 with plain words.', 'Paragraph number 3 with observed words.');
        expect(session.compile(edited, options, 'final')).toStrictEqual(v2Compile(edited));
        expect(session.stats.route).toBe('presentation');
        expect(session.stats.reusedBlocks).toBeGreaterThan(0);
        expect(typeof session.stats.sharedNodes).toBe('number');
        expect(session.stats.sharedNodes).toBeGreaterThan(0);
        expect(typeof session.stats.stages?.totalMs).toBe('number');
      } finally {
        session.dispose();
      }
    });
  });

  describe('sourcePhase: streaming', () => {
    it('uses V3 fast routes on clean streaming documents with exact parity to compileLocalStreamingTracked', () => {
      const cleanDocs = [
        Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1} with clean streaming text.`).join('\n\n'),
        makeDoc('<slider label="Count" bind="n" initial="2">\n\nValue {{ n }}.', 30),
      ];
      for (const source of cleanDocs) {
        const session = createLocalCompileSession();
        try {
          const actual = session.compileShared(source, { sourcePhase: 'streaming' }, 'streaming');
          const expected = plainCompiledData(compileLocalStreamingTracked(source, { sourcePhase: 'streaming' }).result);
          expect(actual).toStrictEqual(expected);
          expect(actual.status).toBe('partial');
          expect(actual.transientDiagnostics).toStrictEqual([]);
          expect(session.stats.backend).toBe('v3');
          expect(['rust-blocks', 'rust-hybrid']).toContain(session.stats.route);

          // One-shot compileLocal with options.sourcePhase: 'streaming' matches V2.
          expect(compileLocal(source, { sourcePhase: 'streaming' }))
            .toStrictEqual(compileLocal(source, { sourcePhase: 'streaming' }, { backend: 'v2' }));
        } finally {
          session.dispose();
        }
      }
    });

    it('preserves streaming parity on clean streaming edits and keeps htmlIslands authored IR', () => {
      const source = makeDoc('<slider label="Count" bind="n" initial="2">\n\nValue {{ n }}.', 15);
      const session = createLocalCompileSession();
      try {
        const first = session.compileShared(source, { htmlIslands: true }, 'streaming');
        expect(first).toStrictEqual(plainCompiledData(compileLocalStreamingTracked(source, { htmlIslands: true }).result));
        expect(['rust-blocks', 'rust-hybrid']).toContain(session.stats.route);

        const edited = source.replace('Paragraph number 2 with plain words.', 'Paragraph number 2 with streamed words.');
        const second = session.compileShared(edited, { htmlIslands: true }, 'streaming');
        expect(second).toStrictEqual(plainCompiledData(compileLocalStreamingTracked(edited, { htmlIslands: true }).result));
        expect(second.status).toBe('partial');
        expect(second.transientDiagnostics).toStrictEqual([]);
      } finally {
        session.dispose();
      }
    });

    it.each(STREAMING_SOURCE_CASES)('matches compileLocalStreamingTracked for $name', (sourceCase) => {
      const session = createLocalCompileSession();
      try {
        for (const snapshot of sourceCase.snapshots) {
          const actual = session.compileShared(snapshot, sourceCase.options, 'streaming');
          const expected = plainCompiledData(compileLocalStreamingTracked(snapshot, sourceCase.options).result);
          expect(actual).toStrictEqual(expected);
        }
      } finally {
        session.dispose();
      }
    });
  });
});
