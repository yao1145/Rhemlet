import { describe, expect, it } from 'vitest';
import { compileLocal, createLocalCompileSession } from '../src';
import type { LocalNode } from '../src/local/types';
import { createCompilerV2CompileSession } from '../src/compiler/v2';

const flatten = (nodes: LocalNode[]): LocalNode[] => nodes.flatMap(node => [node, ...flatten(node.children ?? [])]);

function compiled(source: string, backend?: 'v2') {
  const result = compileLocal(source, undefined, backend && { backend });
  if (!result.ok) throw new Error(result.diagnostics.map(item => item.message).join('\n'));
  return flatten(result.document.nodes);
}

describe('bare links after an unbalanced bracket', () => {
  it.each([
    ['note [me@x.com]', 'mailto:me@x.com', 'me@x.com'],
    ['[contact me@x.com', 'mailto:me@x.com', 'me@x.com'],
    ['(see [docs at https://a.b/c])', 'https://a.b/c', 'https://a.b/c'],
    ['![ www.a.co', 'http://www.a.co', 'www.a.co'],
    ['## Title [me@x.com]', 'mailto:me@x.com', 'me@x.com'],
    ['**bold [me@x.com]** tail', 'mailto:me@x.com', 'me@x.com'],
    ['> [first\n> then me@x.com]', 'mailto:me@x.com', 'me@x.com'],
    ['| a |\n| --- |\n| [x me@x.com] |', 'mailto:me@x.com', 'me@x.com'],
    ['/me@x.com [me@x.com', 'mailto:me@x.com', 'me@x.com'],
    ['[a\\_b me@x.com] **b**', 'mailto:me@x.com', 'me@x.com'],
  ])('compiles %j on both front ends with exact link ranges', (source, url, label) => {
    for (const backend of [undefined, 'v2'] as const) {
      const links = compiled(source, backend).filter(node => node.type === 'link');
      expect(links).toHaveLength(1);
      expect(links[0].url).toBe(url);
      const { start, end } = links[0].range;
      expect(source.slice(start, end)).toBe(label);
      expect(start).toBe(source.lastIndexOf(label));
      expect(links[0].children).toMatchObject([{ type: 'text', value: label, range: { start, end } }]);
    }
    expect(compileLocal(source)).toStrictEqual(compileLocal(source, undefined, { backend: 'v2' }));
  });

  it('covers the surrounding text without gaps or overlaps', () => {
    const source = 'see [a me@x.com, b@c.de] and **more**';
    const nodes = compiled(source).find(node => node.type === 'paragraph')!.children!;
    expect(nodes.map(node => source.slice(node.range.start, node.range.end))).toEqual([
      'see [a ', 'me@x.com', ', ', 'b@c.de', '] and ', '**more**',
    ]);
  });

  it('maps escaped addresses back to their authored spelling', () => {
    const source = 'x [mail a\\_b@x.com]';
    const link = compiled(source).find(node => node.type === 'link')!;
    expect(link.url).toBe('mailto:a_b@x.com');
    expect(source.slice(link.range.start, link.range.end)).toBe('a\\_b@x.com');
  });
});

describe('authored spelling and ranges', () => {
  it.each([
    ['[me&#64;x.com]', 'mailto:me@x.com', 'me&#64;x.com', 'me@x.com'],
    ['[me&#x40;x.com]', 'mailto:me@x.com', 'me&#x40;x.com', 'me@x.com'],
    ['[me&commat;x.com]', 'mailto:me@x.com', 'me&commat;x.com', 'me@x.com'],
    ['[中文&#x1f600; me&#64;x.com]', 'mailto:me@x.com', 'me&#64;x.com', 'me@x.com'],
    ['[x https&colon;&sol;&sol;a.b/c]', 'https://a.b/c', 'https&colon;&sol;&sol;a.b/c', 'https://a.b/c'],
    ['[x https\\:\\/\\/a.b/c]', 'https://a.b/c', 'https\\:\\/\\/a.b/c', 'https://a.b/c'],
    ['## [x https://a.b/a&amp;b] ###', 'https://a.b/a&b', 'https://a.b/a&amp;b', 'https://a.b/a&b'],
    ['> [first\r\n> then me&#64;x.com]', 'mailto:me@x.com', 'me&#64;x.com', 'me@x.com'],
    ['| a |\n| --- |\n| [x me&#64;x.com] |', 'mailto:me@x.com', 'me&#64;x.com', 'me@x.com'],
  ])('maps %j to its authored range', (source, url, literal, value) => {
    for (const backend of [undefined, 'v2'] as const) {
      const links = compiled(source, backend).filter(node => node.type === 'link');
      expect(links).toHaveLength(1);
      const { range } = links[0];
      expect(links[0].url).toBe(url);
      expect(source.slice(range.start, range.end)).toBe(literal);
      expect(links[0].children).toMatchObject([{ type: 'text', value, range }]);
    }
  });

  it.each([
    ['[a\\_b@x.com a_b@x.com]', ['[', 'a\\_b@x.com', ' ', 'a_b@x.com', ']']],
    ['[a_b&#64;x.com a_b@x.com]', ['[', 'a_b&#64;x.com', ' ', 'a_b@x.com', ']']],
    ['[a\\_b@x.com a&#95;b&#64;x.com a_b@x.com]', ['[', 'a\\_b@x.com', ' ', 'a&#95;b&#64;x.com', ' ', 'a_b@x.com', ']']],
  ])('keeps consecutive decoded duplicates in source order: %j', (source, parts) => {
    for (const backend of [undefined, 'v2'] as const) {
      const children = compiled(source, backend).find(node => node.type === 'paragraph')!.children!;
      expect(children.map(node => source.slice(node.range.start, node.range.end))).toEqual(parts);
      expect(children.filter(node => node.type === 'link').map(node => node.url)).toEqual(parts.filter(part => part.includes('x.com')).map(() => 'mailto:a_b@x.com'));
      expect(children.every((node, i) => i === 0 || node.range.start === children[i - 1].range.end)).toBe(true);
    }
  });
});

describe('large runs and incremental coordinates', () => {
  it('maps hundreds of repeated, variably spelled addresses without drift', () => {
    const words = Array.from({ length: 384 }, (_, i) => ['a_b@x.com', 'a\\_b@x.com', 'a_b&#64;x.com'][i % 3]);
    const source = '[' + words.join(' ') + ']';
    for (const backend of [undefined, 'v2'] as const) {
      const links = compiled(source, backend).filter(node => node.type === 'link');
      expect(links).toHaveLength(words.length);
      let offset = 1;
      for (let i = 0; i < words.length; i++) {
        const range = { start: offset, end: offset + words[i].length };
        expect(links[i]).toMatchObject({ url: 'mailto:a_b@x.com', range, children: [{ type: 'text', value: 'a_b@x.com', range }] });
        offset += words[i].length + 1;
      }
    }
  });

  it('keeps tolerant and session ranges identical to a fresh compile after edits', () => {
    const sources = [
      'Title\n\n[x me&#64;x.com]\n\nAnother paragraph',
      'Title revised\n\n[x a\\_b@x.com a_b@x.com]\n\nAnother paragraph',
      'Title\n\n[中文😀 me&commat;x.com]\n\nAnother paragraph',
    ];
    for (const backend of [undefined, 'v2'] as const) {
      const options = { strict: false, ...(backend && { backend }) };
      const session = backend === 'v2' ? createCompilerV2CompileSession() : createLocalCompileSession();
      try {
        for (const source of sources) {
          const fresh = compileLocal(source, undefined, options);
          expect(fresh.ok).toBe(true);
          expect(session.compile(source, options)).toStrictEqual(fresh);
          expect(session.compile(source, options)).toStrictEqual(fresh);
        }
      } finally { session.dispose(); }
    }
  });
});
