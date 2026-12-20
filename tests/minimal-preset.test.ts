import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { compileLocal } from '../src/local/compilation/compiler';
import { localComponentConfigKey } from '../src/assemblies/default-config';
import { DEFAULT_COMPONENT_DEFINITIONS, DEFAULT_COMPONENT_NAMES } from '../src/presets/default-components';
import { defaultPreset } from '../src/presets/default';
import { minimalPreset } from '../src/presets/minimal';
import { minimalReactPresetPackage } from '../src/components/minimal-preset';
import forms from '../src/components/plugins/forms';
import navigation from '../src/components/plugins/navigation';
import data from '../src/components/plugins/data';
import chart from '../src/components/plugins/chart';
import plot from '../src/components/plugins/plot';
import diagram from '../src/components/plugins/diagram';
import gallery from '../src/components/plugins/gallery';
import { createReactHost, createRMD, LocalReactiveDocument } from '../src/react/minimal';
import { compilerV3 } from '../src/plugins/compiler-v3';
import { compilerV3WithModule } from '../src/plugins/compiler-v3-external';
import { gfm } from '../src/plugins/gfm';
import { html } from '../src/plugins/html';
import { planner } from '../src/plugins/planner';
import { createLocalConfig } from '../src/sdk/config';

describe('minimal and optional official presets', () => {
  it.each([
    [], [html], [planner], [html, planner],
    [compilerV3], [html, compilerV3], [planner, compilerV3], [html, planner, compilerV3],
  ].map(plugins => ({ plugins, names: plugins.map(plugin => plugin.engine).join('+') || 'defaults' })))(
    'extends Minimal with $names', ({ plugins }) => {
      const app = createRMD({ plugins });
      expect(app.config.key).toBe(createReactHost().config.key);
      expect(app.views).toMatchObject({ gfm: { engine: 'gfm' }, math: { engine: 'math' }, highlight: { engine: 'highlight' } });
      expect(app.views.planner?.scan).toBe(plugins.includes(planner) ? planner.scan : undefined);
      const session = app.createSession();
      try {
        const result = session.compile('<slider bind="n" label="Count" initial="2">\n\n~~Old~~ {{ n * 3 }}');
        expect(result.ok).toBe(true);
        expect(result.diagnostics).toEqual([]);
        expect(session.stats.backend).toBe(plugins.includes(compilerV3) ? 'v3' : 'v2');
      } finally {
        session.dispose();
      }
      const markup = renderToStaticMarkup(createElement(app.Document, {
        source: '<dl><dt>Term</dt><dd>Definition</dd></dl>',
        compileOptions: { enableExtendedHtml: true },
      }));
      expect(markup).toContain(plugins.includes(html) ? 'data-extended-html="direct"' : '&lt;dl&gt;');
    },
  );

  it('isolates extensions and applies Lite plugin validation and Wasm fallback', () => {
    const extended = createRMD({ plugins: [navigation, compilerV3WithModule(null)] });
    expect(extended.config.registry.some(item => item.name === 'tabs')).toBe(true);
    expect(createRMD().config.registry).toHaveLength(19);
    expect(() => createRMD({ plugins: [gfm] })).toThrow(/Duplicate/);
    const session = extended.createSession();
    try {
      expect(session.compile('Hello').ok).toBe(true);
      expect(session.stats).toMatchObject({ backend: 'v2', fallbackReason: 'wasm-load' });
    } finally {
      session.dispose();
    }
  });

  it('registers exactly the agreed core tags and preserves source for an unmounted tag', () => {
    const host = createReactHost();
    const expected = ['input', 'textarea', 'number', 'slider', 'toggle', 'date', 'select', 'option',
      'text', 'if', 'else', 'alert', 'badge', 'panel', 'card', 'grid', 'section', 'jump', 'anchor'].sort();
    expect(host.config.registry.map((component) => component.name).sort()).toEqual(expected);
    expect(host.reactConfig.implementations.map((implementation) => implementation.definition.name).sort()).toEqual(expected);
    expect(minimalPreset.components.map((component) => component.name).sort()).toEqual(expected);

    const result = compileLocal('<counter label="Extra">', host.compileOptions);
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    expect(result.diagnostics.map(({ code }) => code)).toContain('local.component.unknown');
    expect(JSON.stringify(result.document.nodes)).toContain('counter');
  });

  it('resolves inline jumps to explicit anchors in the minimal preset', () => {
    const source = 'Go to <jump to="budget">the budget</jump>.\n\n<anchor id="budget">\n\n## Budget details';
    const result = compileLocal(source, createReactHost().compileOptions);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });

  it('composes the complete official set without duplicate manifests or views', () => {
    const host = createReactHost({
      presets: [minimalReactPresetPackage, forms, navigation, data, chart, plot, diagram, gallery],
    });
    const names = defaultPreset.components.map((component) => component.name).sort();
    expect(host.config.registry.map((component) => component.name).sort()).toEqual(names);
    expect(host.reactConfig.implementations.map((implementation) => implementation.definition.name).sort()).toEqual(names);
  });

  it('compiles generated charts with only the chart plugin', () => {
    const host = createReactHost({ presets: [chart] });
    const result = compileLocal([
      '<chart rows="{{ [1, 2] }}">',
      '<column label="X" value="{{ item }}">',
      '<column label="Y" value="{{ item * 2 }}">',
      '</chart>',
    ].join('\n'), host.compileOptions);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  });

  it('renders without an explicit reactConfig and keeps a legal themes={[]}', () => {
    // The minimal entry owns its own default assembly. It must not require the
    // host to build a reactConfig, and the legacy theme prop stays legal.
    const html = renderToStaticMarkup(createElement(LocalReactiveDocument, {
      source: '<number bind="count" label="Count" initial="2">\n\nValue: {{ count }}',
      themes: [],
    }));
    expect(html).toContain('data-rmd-theme="default"');
    expect(html).toContain('Value:');
    expect(html).not.toContain('local-extension-error');
  });

  it('keeps the minimal preset’s unknown-tag behavior without a reactConfig', () => {
    // The entry compiles against the minimal preset by default, so `<counter>`
    // is literal source plus one unknown-component diagnostic rather than a
    // document-wide failure.
    const html = renderToStaticMarkup(createElement(LocalReactiveDocument, {
      source: '<counter label="Extra">\n\nAfter',
    }));
    expect(html).toContain('counter');
    expect(html).not.toContain('local-inactive');
  });

  it('still honors an explicit host config instead of forcing the entry preset', () => {
    // A host that passes its own config keeps it. The entry default only fills
    // an omitted config, and the mismatch against the installed renderer stays
    // the existing config diagnostic rather than a new throw.
    const config = createLocalConfig({ components: [] });
    const html = renderToStaticMarkup(createElement(LocalReactiveDocument, {
      source: '# Title',
      compileOptions: { config },
    }));
    expect(html).toContain('<h1');
    expect(html).toContain('data-local-extension-error');
  });

  it('preserves the default preset manifests, order and config key', () => {
    expect(localComponentConfigKey()).toBe('rmd-f3aa0bd287bdbdfe');
    expect(DEFAULT_COMPONENT_DEFINITIONS).toHaveLength(49);
    expect(DEFAULT_COMPONENT_NAMES).toHaveLength(49);
    const minimalNames = new Set(minimalPreset.components.map((component) => component.name));
    expect(minimalPreset.components).toEqual(
      defaultPreset.components.filter((component) => minimalNames.has(component.name)),
    );
  });

  it('renders GFM, KaTeX math, synchronous code highlighting, and falls back for native HTML', () => {
    const source = [
      '~~old~~ text',
      '',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      'Inline math: $x^2$.',
      '',
      '```ts',
      'const value: number = 42;',
      '```',
      '',
      '<div>plain html</div>',
    ].join('\n');
    const html = renderToStaticMarkup(createElement(LocalReactiveDocument, { source }));
    expect(html).toContain('<del><span>old</span></del>');
    expect(html).toContain('<table');
    expect(html).toContain('<td><span>1</span></td>');
    expect(html).toContain('data-local-math="katex"');
    expect(html).toContain('hljs language-ts');
    expect(html).toContain('hljs-keyword');
    expect(html).toContain('data-local-fallback=""');
    expect(html).toContain('&lt;div&gt;plain html&lt;/div&gt;');
    expect(html).not.toContain('<div>plain html</div>');
    expect(html).not.toContain('local-inactive');
  });

  it('supports streaming phase, tolerant strict:false mode, and explicit reactConfig on minimal', () => {
    const streamingHtml = renderToStaticMarkup(createElement(LocalReactiveDocument, {
      source: '<number bind="count" label="Count" initial="2">\n\nValue: {{ count }}',
      sourcePhase: 'streaming',
    }));
    expect(streamingHtml).toContain('data-render-mode="static"');
    expect(streamingHtml).toContain('Value:');

    const tolerantHtml = renderToStaticMarkup(createElement(LocalReactiveDocument, {
      source: '<panel title="Unclosed">\n\nBody text',
      compileOptions: { strict: false },
    }));
    expect(tolerantHtml).toContain('data-local-fallback=""');
    expect(tolerantHtml).not.toContain('local-inactive');

    const host = createReactHost();
    const configuredHtml = renderToStaticMarkup(createElement(LocalReactiveDocument, {
      source: '<slider bind="scale" label="Scale" initial="4" min="0" max="10">\n\nResult: {{ scale * 2 }}',
      reactConfig: host.reactConfig,
    }));
    expect(configuredHtml).toContain('Result:');
    expect(configuredHtml).toContain('8');
    expect(configuredHtml).not.toContain('local-extension-error');
  });
});
