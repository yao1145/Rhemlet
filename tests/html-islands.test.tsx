import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { compileLocal } from '../src/index';
import { LocalReactiveDocument } from '../src/react';

describe('V3 Rust HTML Islands', () => {
  it('compiles pure static Markdown into htmlIsland nodes when htmlIslands is enabled', () => {
    const source = [
      '# Title',
      '',
      'A paragraph with **bold**, *italic*, ~~strike~~, `inline()`, and [link](https://example.com).',
      '',
      '| Col A | Col B |',
      '| :--- | ---: |',
      '| `foo` | 42 |',
      '',
      '- item 1',
      '- item 2',
      '',
      '> quote text',
      '',
      '---',
      '',
      '```js',
      'const x = 1 < 2 && 3 > 0;',
      '```',
    ].join('\n');

    const standard = compileLocal(source);
    const islands = compileLocal(source, { htmlIslands: true });
    expect(standard.ok).toBe(true);
    expect(islands.ok).toBe(true);
    if (!islands.ok) return;

    expect(islands.document.requiresRuntime).toBe(false);
    expect(islands.document.nodes.length).toBeGreaterThan(0);
    expect(islands.document.nodes.every((n) => n.type === 'htmlIsland')).toBe(true);
    const html = islands.document.nodes.map((n) => n.value ?? '').join('');
    expect(html).toContain('<h1 id="__RMD_NS__title">Title</h1>');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<em>italic</em>');
    expect(html).toContain('<del>strike</del>');
    expect(html).toContain('<code class="md-inline-code">inline()</code>');
    expect(html).toContain('target="_blank" rel="noopener noreferrer"');
    expect(html).toContain('<table class="md-table">');
    expect(html).toContain('data-rmd-island-code="1"');
    expect(html).toContain('const x = 1 &lt; 2 &amp;&amp; 3 &gt; 0;');
  });

  it('bails out unsafe URLs to React so link rejection remains enforced', () => {
    const source = '# Safe\n\n[bad](javascript:alert(1))\n\nSafe paragraph after.';
    const res = compileLocal(source, { htmlIslands: true });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const html = res.document.nodes.filter((n) => n.type === 'htmlIsland').map((n) => n.value ?? '').join('');
    expect(html).not.toContain('javascript:');
    expect(res.document.nodes.some((n) => n.type === 'paragraph')).toBe(true);

    const rendered = renderToStaticMarkup(createElement(LocalReactiveDocument, { source }));
    expect(rendered).toContain('md-link-rejected');
    expect(rendered).not.toContain('href="javascript:');
  });

  it('renders mixed static HTML islands alongside interactive React controls seamlessly', () => {
    const source = [
      '# Calculator',
      '',
      'Static intro paragraph with **emphasis**.',
      '',
      '<slider bind="count" label="Count" initial="2" min="1" max="10" step="1">',
      '',
      'Current value: {{ count * 10 }}',
      '',
      '## Summary',
      '',
      'Static outro paragraph.',
    ].join('\n');

    const rendered = renderToStaticMarkup(createElement(LocalReactiveDocument, { source }));
    expect(rendered).toContain('data-rmd-html-island=""');
    expect(rendered).toContain('>Calculator</h1>');
    expect(rendered).toContain('>Summary</h2>');
    expect(rendered).toContain('Current value:');
    expect(rendered).toContain('>20<');
    expect(rendered).not.toContain('__RMD_NS__');
  });

  it('keeps explicit compilerBackend="v2" on pure React node rendering without htmlIsland', () => {
    const source = '# Plain\n\nParagraph text.';
    const rendered = renderToStaticMarkup(createElement(LocalReactiveDocument, { source, compilerBackend: 'v2' }));
    expect(rendered).not.toContain('data-rmd-html-island');
    expect(rendered).toContain('<span>Plain</span></h1>');
  });
});
