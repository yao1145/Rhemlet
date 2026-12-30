import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LocalReactiveDocument } from '../src/react/rendering/document/LocalDocumentView';
import { compileLocal } from '../src/local/compilation/compiler';

describe('LocalReactiveDocument auto htmlIslands with embedding options', () => {
  it('enables htmlIslands for prose when embedding only sets allowExternalSlots', () => {
    const source = [
      '# Overview',
      '',
      'Static intro paragraph with **bold** text.',
      '',
      '<external slot="hero" />',
      '',
      '## Details',
      '',
      'More static prose after the slot.',
    ].join('\n');

    const markup = renderToStaticMarkup(createElement(LocalReactiveDocument, {
      source,
      compileOptions: { embedding: { allowExternalSlots: true } },
    }));

    expect(markup).toContain('data-rhm-html-island=""');
    expect(markup).toContain('>Overview</h1>');
    expect(markup).toContain('>Details</h2>');
    expect(markup).toContain('data-rhm-external-slot="hero"');
  });

  it('disables htmlIslands when embedding sets allowImages: false and renders image fallbacks', () => {
    const source = '# Gallery\n\nIntro paragraph.\n\n![alt text](https://example.com/pic.png)\n\nOutro paragraph.';
    const markup = renderToStaticMarkup(createElement(LocalReactiveDocument, {
      source,
      compileOptions: { embedding: { allowImages: false, onUnsupported: 'fallback' } },
    }));

    expect(markup).not.toContain('data-rhm-html-island');
    expect(markup).not.toContain('<img');
    expect(markup).toContain('data-local-fallback=""');
    expect(markup).toContain('![alt text](https://example.com/pic.png)');
  });

  it('disables htmlIslands when embedding sets expressions: literal and keeps {{ x }} literal', () => {
    const source = '# Literal\n\nValue is {{ x }} here.\n\nTrailing paragraph.';
    const markup = renderToStaticMarkup(createElement(LocalReactiveDocument, {
      source,
      compileOptions: { embedding: { expressions: 'literal' } },
    }));

    expect(markup).not.toContain('data-rhm-html-island');
    expect(markup).toContain('{{ x }}');
  });

  it('respects explicit htmlIslands: false even when embedding allows islands', () => {
    const source = '# Plain\n\nParagraph text.';
    const markup = renderToStaticMarkup(createElement(LocalReactiveDocument, {
      source,
      compileOptions: { embedding: { allowExternalSlots: true }, htmlIslands: false },
    }));

    expect(markup).not.toContain('data-rhm-html-island');
    expect(markup).toContain('<span>Plain</span></h1>');
  });

  it('disables htmlIslands when embedding option is invalid', () => {
    const invalidEmbedding = { unknownOption: true } as never;
    const compiled = compileLocal('# Plain\n\nParagraph.', { embedding: invalidEmbedding });
    expect(compiled.ok).toBe(false);

    const markup = renderToStaticMarkup(createElement(LocalReactiveDocument, {
      source: '# Plain\n\nParagraph.',
      compileOptions: { embedding: invalidEmbedding },
    }));
    expect(markup).not.toContain('data-rhm-html-island');
  });
});
