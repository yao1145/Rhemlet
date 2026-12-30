import { describe, expect, it } from 'vitest';
import { createRhemlet } from '../src/lite';
import { compilerV3 } from '../src/plugins/compiler-v3';
import { gfm } from '../src/plugins/gfm';
import { math } from '../src/plugins/math';
import controls from '../src/components/packs/controls';
import layout from '../src/components/packs/layout';
import data from '../src/components/packs/data';
import { createHeadingAnchors } from '../src/local/parsing/heading-anchors';
import type { LocalCompileOptions } from '../src/local/types';

const v3 = createRhemlet({ plugins: [controls, layout, data, gfm, math, compilerV3] });
const islandOptions: LocalCompileOptions = { htmlIslands: true };

function freshCompile(source: string, options: LocalCompileOptions = islandOptions) {
  const session = v3.createSession();
  try {
    return session.compile(source, options);
  } finally {
    session.dispose();
  }
}

function buildMultiIslandDocument(): string {
  const sections = Array.from({ length: 8 }, (_, i) => [
    `## Section ${i + 1}`,
    '',
    `Alpha paragraph ${i + 1} with steady prose marker${i + 1} for editing.`,
    '',
    `Beta paragraph ${i + 1} keeps context around the interactive control.`,
    '',
    `<slider bind="n${i + 1}" label="Param ${i + 1}" initial="${i + 1}" min="0" max="100">`,
    '',
    `Computed readout: {{ n${i + 1} * 2 }}`,
  ].join('\n'));
  return ['<theme name="default">', '', ...sections].join('\n\n');
}

describe('compiler V3 incremental editing inside htmlIsland nodes', () => {
  it('incrementally edits prose inside an htmlIsland and hits presentation route on the next keystroke', () => {
    const initial = buildMultiIslandDocument();
    const edit1 = initial.replace('marker3 for editing.', 'marker3 updated once.');
    const edit2 = edit1.replace('marker3 updated once.', 'marker3 updated twice.');

    const session = v3.createSession();
    try {
      const first = session.compile(initial, islandOptions);
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      const initialIslands = first.document.nodes.filter(n => n.type === 'htmlIsland');
      expect(initialIslands.length).toBeGreaterThanOrEqual(4);

      const second = session.compile(edit1, islandOptions);
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(session.stats.backend).toBe('v3');
      expect(session.stats.mode).toBe('incremental');
      expect(session.stats.reusedBlocks).toBeGreaterThan(0);

      const survivingIslands = second.document.nodes.filter(n => n.type === 'htmlIsland');
      expect(survivingIslands.length).toBe(initialIslands.length - 1);
      expect(second.document.nodes.some(n => n.type === 'paragraph' && n.children?.some(c => c.value?.includes('marker3 updated once.')))).toBe(true);

      const third = session.compile(edit2, islandOptions);
      expect(third.ok).toBe(true);
      if (!third.ok) return;
      expect(session.stats.backend).toBe('v3');
      expect(session.stats.route).toBe('presentation');
      expect(session.stats.compiledBlocks).toBe(1);
      expect(third.document.nodes.some(n => n.type === 'paragraph' && n.children?.some(c => c.value?.includes('marker3 updated twice.')))).toBe(true);
    } finally {
      session.dispose();
    }
  });

  it('preserves headingSlugs for surviving islands and newly parsed headings when editing the first htmlIsland', () => {
    const initial = [
      '<theme name="default">',
      '',
      '## Overview',
      '',
      'First island intro prose.',
      '',
      '## Repeated',
      '',
      'First repeated section.',
      '',
      '<slider bind="a" label="A" initial="1" min="0" max="10">',
      '',
      'Value: {{ a }}',
      '',
      '## Details',
      '',
      'Second island details prose.',
      '',
      '## Repeated',
      '',
      'Second repeated section.',
      '',
      '<slider bind="b" label="B" initial="2" min="0" max="10">',
      '',
      'Value: {{ b }}',
      '',
      '## Appendix',
      '',
      'Third island appendix prose.',
    ].join('\n');
    const updated = initial.replace('First island intro prose.', 'First island intro edited.');

    const session = v3.createSession();
    try {
      const first = session.compile(initial, islandOptions);
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      const firstIslandIndex = first.document.nodes.findIndex(n => n.type === 'htmlIsland');
      expect(firstIslandIndex).toBeGreaterThanOrEqual(0);
      expect(first.document.nodes[firstIslandIndex].islandMeta?.headingSlugs).toEqual([
        'overview', 'repeated', 'details', 'repeated-1', 'appendix',
      ]);

      const second = session.compile(updated, islandOptions);
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(session.stats.backend).toBe('v3');
      expect(session.stats.mode).toBe('incremental');
      expect(session.stats.reusedBlocks).toBeGreaterThan(0);

      const nextSurvivingIsland = second.document.nodes.find(n => n.type === 'htmlIsland');
      expect(nextSurvivingIsland?.islandMeta?.headingSlugs).toEqual(['details', 'repeated-1', 'appendix']);

      const anchors = createHeadingAnchors(second.document, 'ns');
      expect(anchors.targetId('overview')).toBe('ns-overview');
      expect(anchors.targetId('repeated')).toBe('ns-repeated');
      expect(anchors.targetId('details')).toBe('ns-details');
      expect(anchors.targetId('repeated-1')).toBe('ns-repeated-1');
      expect(anchors.targetId('appendix')).toBe('ns-appendix');
      expect(anchors.ids.size).toBe(2);
    } finally {
      session.dispose();
    }
  });

  it('incrementally edits prose inside an htmlIsland that contains a fenced code block', () => {
    const initial = [
      '<theme name="default">',
      '',
      '## Code Section',
      '',
      'Intro before code block.',
      '',
      '```js',
      'const map = { key: arr[0] }; // arr[i]: not a markdown definition',
      'const value = 42;',
      'console.log(value);',
      '```',
      '',
      'Outro after code block.',
      '',
      '<slider bind="k" label="K" initial="1" min="0" max="10">',
      '',
      'Readout: {{ k }}',
      '',
      '## Next Section',
      '',
      'Tail paragraph stays in an island.',
    ].join('\n');
    const updated = initial.replace('Outro after code block.', 'Outro after code block edited.');

    const session = v3.createSession();
    try {
      const first = session.compile(initial, islandOptions);
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      const codeIsland = first.document.nodes.find(n => n.type === 'htmlIsland' && n.islandMeta?.hasCodeBlocks);
      expect(codeIsland).toBeDefined();

      const second = session.compile(updated, islandOptions);
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(session.stats.backend).toBe('v3');
      expect(session.stats.mode).toBe('incremental');
      expect(session.stats.reusedBlocks).toBeGreaterThan(0);
      expect(second.document.nodes.some(n => n.type === 'code' && n.lang === 'js' && n.value?.includes('const value = 42;'))).toBe(true);
      expect(second.document.nodes.some(n => n.type === 'paragraph' && n.children?.some(c => c.value?.includes('Outro after code block edited.')))).toBe(true);
    } finally {
      session.dispose();
    }
  });

  it.each([
    ['component tag', 'marker2', '<slider bind="extra" label="Extra" initial="3" min="0" max="10">'],
    ['interpolation', 'marker2', '{{ n2 + 5 }}'],
    ['HTML comment', 'marker2', '<!-- note -->'],
  ])('safely falls back with exact parity when inserting %s inside an htmlIsland', (_label, needle, replacement) => {
    const initial = buildMultiIslandDocument();
    const updated = initial.replace(needle, replacement);

    const session = v3.createSession();
    try {
      const first = session.compile(initial, islandOptions);
      expect(first.ok).toBe(true);
      const actual = session.compile(updated, islandOptions);
      const expected = freshCompile(updated, islandOptions);
      expect(actual).toStrictEqual(expected);
    } finally {
      session.dispose();
    }
  });

  it('matches fresh compilation when editing an island that contains a reference link in a document with definitions', () => {
    const initial = [
      '<theme name="default">',
      '',
      'Read the [docs] carefully before editing.',
      '',
      '<slider bind="r" label="R" initial="1" min="0" max="10">',
      '',
      'Value: {{ r }}',
      '',
      '[docs]: https://example.com/docs',
    ].join('\n');
    const updated = initial.replace('carefully before', 'thoroughly before');

    const session = v3.createSession();
    try {
      const first = session.compile(initial, islandOptions);
      expect(first.ok).toBe(true);
      const actual = session.compile(updated, islandOptions);
      const expected = freshCompile(updated, islandOptions);
      expect(actual).toStrictEqual(expected);
    } finally {
      session.dispose();
    }
  });
});
