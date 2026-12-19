import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createRMD, defineReactComponentPackage } from '../src/lite';
import { compileLocal } from '../src/local/compilation/compiler';
import { createReactHost } from '../src/react/package';
import controls from '../src/components/packs/controls';
import layout from '../src/components/packs/layout';
import data from '../src/components/packs/data';
import visuals from '../src/components/packs/visuals';
import standard from '../src/components/plugins/standard';
import network from '../src/components/plugins/network';
import { minimalReactPresetPackage } from '../src/components/minimal-preset';

const slider = '<slider label="Count" bind="n" initial="2">';
const note = defineReactComponentPackage({
  id: 'demo/note', name: 'note', version: '1.0.0',
  capabilities: { interactive: true, static: true, ssr: true, offline: true },
  css: '.note { color: teal }',
  render: () => <strong className="note">From plugin</strong>,
});

describe('RMD Lite', () => {
  it('starts empty alongside Standard and preserves the kernel language', () => {
    const lite = createRMD();
    expect(lite.config.registry).toEqual([]);
    expect(lite.config.presets).toEqual([]);
    expect(lite.reactConfig.implementations).toEqual([]);
    expect(lite.resources).toEqual([]);
    const source = '<const name="base" value="{{ 2 }}">\n\n# Result {{ base + 3 }}';
    const html = renderToStaticMarkup(<lite.Document source={source} />);
    expect(html).toContain('<h1');
    expect(html).toContain('5');
    expect(lite.compile(slider).ok).toBe(false);
    expect(compileLocal(slider).ok).toBe(true);
    expect(lite.compile(slider).ok).toBe(false);
  });

  it('binds packages and individual implementations to the same registry as the renderer', () => {
    const plugins = [note];
    const lite = createRMD({ plugins });
    plugins.length = 0;
    expect(lite.config.registry.map(def => def.name)).toEqual(['note']);
    expect(lite.css).toContain('color: teal');
    expect(lite.compile('<note>').ok).toBe(true);
    expect(renderToStaticMarkup(<lite.Document source="<note>" mode="static" />)).toContain('From plugin');
    const raw = createRMD({ plugins: note.components, resources: note.resources });
    expect(raw.config.key).toBe(lite.config.key);
    expect(() => createRMD({ plugins: [note, note] })).toThrow();
    expect(() => lite.compile(slider, { ...createReactHost().compileOptions, strict: true })).toThrow(/plugins/);
  });

  it('assembles the complete Standard registry from the four public groups', () => {
    const baseline = createReactHost();
    const all = createRMD({ plugins: [standard] });
    const grouped = createRMD({ plugins: [controls, layout, data, visuals] });
    expect(all.config.key).toBe(baseline.config.key);
    expect(all.config.registry).toEqual(baseline.config.registry);
    expect(grouped.config.registry).toHaveLength(baseline.config.registry.length);
    for (const view of baseline.reactConfig.implementations) {
      const selected = grouped.reactConfig.implementations.find(item => item.definition.id === view.definition.id);
      expect(selected?.render).toBe(view.render);
      expect({ ...selected?.definition, styles: undefined }).toEqual({ ...view.definition, styles: undefined });
    }
    expect(all.compile(slider)).toMatchObject({ ok: true, document: { componentConfigKey: baseline.config.key } });
    expect(() => createRMD({ plugins: [visuals] })).toThrow(/default-data/);
    expect(createRMD({ plugins: [network] }).config.registry.map(def => def.name)).toEqual(['submit-button']);
    expect(createRMD({ plugins: [minimalReactPresetPackage] }).config.registry).toHaveLength(19);
  });

  it.each(['v2', 'auto'] as const)('isolates sessions and snapshots on %s', backend => {
    const app = createRMD({ plugins: [controls, note] });
    const session = app.createSession({ backend });
    try {
      const result = session.compile(slider);
      expect(result.ok).toBe(true);
      expect(session.compile(slider)).toEqual(result);
      expect(session.stats.mode).toBe('cached');
      const next = slider + '\n\n<note>\n\nValue {{ n + 1 }}';
      expect(session.compile(next)).toEqual(app.compile(next, {}, { backend }));
      const html = renderToStaticMarkup(<app.Document source={next} compilerBackend={backend} />);
      expect(html).toContain('From plugin');
      expect(html).toContain('3');
      expect(session.compile('<card>Missing</card>')).toMatchObject({
        diagnostics: [{ code: 'local.component.unknown' }],
        document: { usedComponents: [], nodes: [{ type: 'fallback' }] },
      });
      expect(session.compile('<note', undefined, 'streaming').ok).toBe(true);
      expect(session.compile(slider, undefined, 'final').ok).toBe(true);
    } finally {
      session.dispose();
    }
    expect(() => session.compile(slider)).toThrow(/disposed/);
  });
});
