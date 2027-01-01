import { describe, expect, it } from 'vitest';
import { compileLocal } from '../src';
import type { LocalNode } from '../src/local/types';

const PRELUDE = '<slider label="Count" bind="n" initial="2">\n\n';
const flatten = (nodes: LocalNode[]): LocalNode[] => nodes.flatMap(node => [node, ...flatten(node.children ?? [])]);

function compiled(body: string, backend?: 'v2') {
  const result = compileLocal(PRELUDE + body, undefined, backend && { backend });
  if (!result.ok) throw new Error(result.diagnostics.map(item => item.message).join('\n'));
  expect(JSON.stringify(result.document.nodes)).not.toMatch(/rhm-internal|[\ue000-\ue002]/);
  return flatten(result.document.nodes.slice(1));
}

describe('interpolations and math inside Markdown destinations', () => {
  it.each([
    ['[go](http://a.b/{{ n }})', 'link', { url: 'http://a.b/{{ n }}', title: null }],
    ['[go]({{ n }})', 'link', { url: '{{ n }}', title: null }],
    ['[go](<{{ n }}>)', 'link', { url: '{{ n }}', title: null }],
    ['[go](a_{{ n }}_b)', 'link', { url: 'a_{{ n }}_b', title: null }],
    ['[go](a "t {{ n }}")', 'link', { url: 'a', title: 't {{ n }}' }],
    ['[go](http://a.b/$x$/c)', 'link', { url: 'http://a.b/$x$/c', title: null }],
    ['![alt {{ n }}](d{{ n }}.png)', 'image', { url: 'd{{ n }}.png', title: null, alt: 'alt {{ n }}' }],
    ['[r]: http://a.b/{{ n }}', 'definition', { url: 'http://a.b/{{ n }}', title: null }],
  ])('keeps the authored text in %j', (body, type, fields) => {
    for (const backend of [undefined, 'v2'] as const) {
      expect(compiled(body, backend).find(node => node.type === type)).toMatchObject(fields);
    }
  });

  it('keeps the authored text in an angle autolink', () => {
    const link = compiled('<http://a.b/{{ n }}>').find(node => node.type === 'link')!;
    expect(link).toMatchObject({ url: 'http://a.b/{{ n }}', children: [{ type: 'text', value: 'http://a.b/{{ n }}' }] });
  });

  it.each([
    ['See http://a.b/{{ n }}', ['See ', 'http://a.b/', '{{ n }}']],
    ['http://a.b/{{ n }}/c **x**', ['http://a.b/', '{{ n }}', '/c ', '**x**']],
    ['www.a.co/{{ n }}{{ n }}.', ['www.a.co/', '{{ n }}', '{{ n }}', '.']],
  ])('ends a bare URL at the interpolation in %j', (body, parts) => {
    for (const backend of [undefined, 'v2'] as const) {
      const children = compiled(body, backend).find(node => node.type === 'paragraph')!.children!;
      expect(children.map(node => (PRELUDE + body).slice(node.range.start, node.range.end))).toEqual(parts);
      expect(children.filter(node => node.type === 'interpolation').map(node => node.value?.trim())).toEqual(parts.filter(part => part === '{{ n }}').map(() => 'n'));
      const link = children.find(node => node.type === 'link')!;
      expect(link.url).toMatch(/^http:\/\/(?:a\.b|www\.a\.co)\/$/);
      expect(link.children).toMatchObject([{ type: 'text', range: link.range }]);
    }
  });
});

describe('authored autolink source coordinates with placeholders', () => {
  it.each([
    ['[x http://a.b/a&amp;b/{{ n }}]', ['[x ', 'http://a.b/a&amp;b/', '{{ n }}', ']'], 'http://a.b/a&b/'],
    ['[x http://a.b/a\\_b/{{ n }}]', ['[x ', 'http://a.b/a\\_b/', '{{ n }}', ']'], 'http://a.b/a_b/'],
  ] as const)('preserves decoded bare links and exact source ranges in %j', (body, parts, url) => {
    for (const backend of [undefined, 'v2'] as const) {
      const children = compiled(body, backend).find(node => node.type === 'paragraph')!.children!;
      expect(children.map(node => (PRELUDE + body).slice(node.range.start, node.range.end))).toEqual(parts);
      const link = children.find(node => node.type === 'link')!;
      expect(link.url).toBe(url);
      expect(link.children).toMatchObject([{ type: 'text', range: link.range }]);
      expect(children.filter(node => node.type === 'interpolation').map(node => node.value?.trim())).toEqual(['n']);
    }
  });
});
