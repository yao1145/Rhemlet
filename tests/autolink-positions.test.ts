import { describe, expect, it } from 'vitest';
import { compileLocal } from '../src';
import type { LocalNode } from '../src/local/types';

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
