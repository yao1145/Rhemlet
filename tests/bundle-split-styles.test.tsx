import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LocalReactiveDocumentV2Lazy } from '../src/react';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function importsOf(relativePath: string): Array<{ specifier: string; layer?: string }> {
  const text = readFileSync(path.join(root, relativePath), 'utf8');
  return [...text.matchAll(/@import\s+['"]([^'"]+)['"](?:\s+layer\(([^)]+)\))?;/g)].map(match => ({
    specifier: match[1],
    layer: match[2],
  }));
}

describe('split stylesheet entries', () => {
  it('partitions src/styles/index.css cleanly into core, math, and visuals without omissions', () => {
    const full = importsOf('src/styles/index.css');
    const core = importsOf('src/styles/core.css');
    const math = importsOf('src/styles/math.css');
    const visuals = importsOf('src/styles/visuals.css');

    for (const [name, list] of [['core', core], ['math', math], ['visuals', visuals]] as const) {
      expect(list[0]?.specifier, `${name}.css must bootstrap cascade layers first`).toBe('../themes/layers.css');
    }

    const coreSpecs = new Set(core.map(entry => entry.specifier));
    expect(coreSpecs.has('katex/dist/katex.min.css')).toBe(false);
    expect(coreSpecs.has('mafs/core.css')).toBe(false);
    expect(coreSpecs.has('../components/gallery/gallery.css')).toBe(false);
    expect(coreSpecs.has('../components/shared/visuals.css')).toBe(false);
    expect(coreSpecs.has('../components/chart/chart.css')).toBe(false);
    expect(coreSpecs.has('../components/plot/mafs.css')).toBe(false);
    expect(coreSpecs.has('../components/diagram/diagram.css')).toBe(false);

    expect(math).toEqual([
      { specifier: '../themes/layers.css', layer: undefined },
      { specifier: 'katex/dist/katex.min.css', layer: 'rmd.reset' },
    ]);
    expect(visuals.some(entry => entry.specifier === 'mafs/core.css' && entry.layer === 'rmd.reset')).toBe(true);

    const combined = new Set([...core, ...math, ...visuals].map(entry => `${entry.specifier}|${entry.layer ?? ''}`));
    for (const entry of full) {
      expect(combined.has(`${entry.specifier}|${entry.layer ?? ''}`), `Missing ${entry.specifier} in split CSS`).toBe(true);
    }
  });

  it('keeps LocalReactiveDocumentV2Lazy SSR-safe with deferred syntax highlighting', () => {
    const source = [
      '# Deferred highlight',
      '',
      '```ts',
      'const total = 42;',
      '```',
      '',
      '<badge tone="success">Lazy</badge>',
    ].join('\n');
    const markup = renderToStaticMarkup(<LocalReactiveDocumentV2Lazy source={source} />);
    expect(markup).toContain('Deferred highlight');
    expect(markup).toContain('const total = 42;');
    expect(markup).toContain('data-rmd-component-load="loading"');
  });
});
