import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { compileLocal as compileLocalRaw, createLocalRuntime, formatLocalDiagnostic } from '../src/index';
import type { LocalCompileWorkerScope } from '../src/compiler/transport/worker-handler-core';
import { createDefaultReactPreset, DEFAULT_COMPONENT_VIEWS } from '../src/components/default-preset';
import { minimalReactPresetPackage } from '../src/components/minimal-preset';
import controls from '../src/components/packs/controls';
import data from '../src/components/packs/data';
import layout from '../src/components/packs/layout';
import visuals from '../src/components/packs/visuals';
import network from '../src/components/plugins/network';
import standard from '../src/components/plugins/standard';
import { createLocalExportPlan } from '../src/export';
import { createRhemlet, defineReactComponentPackage as defineLiteComponentPackage } from '../src/lite';
import { createRhemletCompiler } from '../src/lite-compiler';
import { renderLocalStaticDocument as renderLiteStaticDocument } from '../src/lite-server';
import { startRhemletWorker } from '../src/lite-worker';
import type {
  Diagnostic,
  LocalCompileResult,
  LocalDocument,
  LocalHostComponentSchema,
  LocalNode,
  LocalRuntime,
} from '../src/local/types';
import { compilerV3 } from '../src/plugins/compiler-v3';
import { compilerV3WithModule } from '../src/plugins/compiler-v3-external';
import { gfm } from '../src/plugins/gfm';
import { highlight } from '../src/plugins/highlight';
import { html as htmlPlugin } from '../src/plugins/html';
import { math } from '../src/plugins/math';
import { planner } from '../src/plugins/planner';
import defaultPreset from '../src/presets/default';
import { LocalReactiveDocument } from '../src/react/index';
import { createReactHost, defineReactComponentPackage } from '../src/react/package';
import { LocalDocumentView } from '../src/react/rendering/document/LocalDocumentView';
import type { LocalHostComponentContext, LocalSourceTarget } from '../src/react/rendering/render-types';
import {
  LocalReactExtensionMissingError,
  createReactConfig,
  defineReactComponent,
  type LocalComponentContext,
  type LocalReactConfig,
} from '../src/react/sdk';
import { renderLocalStaticDocument } from '../src/react/server';
import { createLocalConfig, defineLocalComponent } from '../src/sdk';
import { readLocalComponentManifest } from '../src/sdk/manifest';
import { getLocalComponentRegistry } from '../src/sdk/registry';
import { mountAll, type ConfiguredHost } from '../src/standalone/host';

const PROTOCOL = 'rhemlet-component/v1';
const ALL_CAPABILITIES = { interactive: true, static: true, ssr: true, offline: true } as const;

function compileOk(...args: Parameters<typeof compileLocalRaw>) {
  const result = compileLocalRaw(...args);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result;
}

function captureDiagnostics(): { diagnostics: Diagnostic[]; onDiagnostics: (items: Diagnostic[]) => void } {
  const diagnostics: Diagnostic[] = [];
  return { diagnostics, onDiagnostics: (items) => diagnostics.push(...items) };
}

function renderDocView(
  document: LocalDocument,
  runtime: LocalRuntime,
  options: {
    onDiagnostics?: (items: Diagnostic[]) => void;
    mode?: 'static' | 'interactive';
    reactConfig?: LocalReactConfig;
  } = {},
): string {
  return renderToStaticMarkup(createElement(LocalDocumentView, {
    document,
    runtime,
    mode: options.mode ?? 'static',
    reactConfig: options.reactConfig,
    onDiagnostics: options.onDiagnostics,
  }));
}

function findComponentNode(nodes: LocalDocument['nodes'], name: string): { range: { start: number; end: number } } | null {
  const stack = [...nodes];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.type === 'component' && node.name === name) return node;
    if (node.children) stack.push(...node.children);
  }
  return null;
}

describe('SDK contract errors and carried contract preflight', () => {
  function pingDefinition(version = '1.0.0') {
    return defineLocalComponent({
      id: 'example/ping',
      name: 'ping',
      version,
      protocol: PROTOCOL,
      form: 'leaf',
      props: {
        code: { kind: 'string', dynamic: true, pattern: '^[a-z]+$' },
        ratio: { kind: 'number', dynamic: true, positive: true },
      },
      capabilities: { ...ALL_CAPABILITIES },
    });
  }

  const PingView = (context: LocalComponentContext) => (
    <span className="ping-output">{`${String(context.props.code)}:${String(context.props.ratio)}`}</span>
  );

  function withPing(source: string) {
    const definition = pingDefinition();
    const config = createLocalConfig({ components: [definition] });
    const result = compileOk(source, { config });
    const reactConfig = createReactConfig(config, {
      components: [defineReactComponent(definition, { render: PingView })],
    });
    return { document: result.document, reactConfig, definition, config };
  }

  describe('render-time prop diagnostics', () => {
    it('reports a dynamic enum failure with component, attribute and range', () => {
      const result = compileOk(
        '<input bind="tone" label="Tone" initial="bogus">\n<alert tone="{{ tone }}">Body</alert>',
      );
      const runtime = createLocalRuntime(result.document);
      try {
        const captured = captureDiagnostics();
        renderDocView(result.document, runtime, { onDiagnostics: captured.onDiagnostics });
        const errors = captured.diagnostics.filter((item) => item.code === 'local.component.prop');
        expect(errors).toHaveLength(1);
        expect(errors[0].message).toContain('tone');
        expect(errors[0].message).toContain('must be one of');
        const alert = findComponentNode(result.document.nodes, 'alert');
        expect(errors[0].range).toEqual(alert!.range);
      } finally {
        runtime.dispose();
      }
    });

    it('reports dynamic pattern and positive-number failures on external components', () => {
      const { document, reactConfig } = withPing(
        '<input bind="c" label="Code" initial="BAD">\n<number bind="r" label="Ratio" initial="0">\n<ping code="{{ c }}" ratio="{{ r }}"/>',
      );
      const runtime = createLocalRuntime(document);
      try {
        const captured = captureDiagnostics();
        renderDocView(document, runtime, { onDiagnostics: captured.onDiagnostics, reactConfig });
        const messages = captured.diagnostics
          .filter((item) => item.code === 'local.component.prop')
          .map((item) => item.message);
        expect(messages.some((item) => item.includes('pattern'))).toBe(true);
        expect(messages.some((item) => item.includes('greater than zero'))).toBe(true);
      } finally {
        runtime.dispose();
      }
      expect(reactConfig.components).toHaveLength(1);
    });

    it('deduplicates repeated failures and reports again after recovery', () => {
      const result = compileOk(
        '<input bind="tone" label="Tone" initial="bogus">\n<alert tone="{{ tone }}">Body</alert>',
      );
      const runtime = createLocalRuntime(result.document);
      try {
        const captured = captureDiagnostics();
        const view = () => renderDocView(result.document, runtime, {
          mode: 'interactive',
          onDiagnostics: captured.onDiagnostics,
        });
        const propErrors = () => captured.diagnostics.filter((item) => item.code === 'local.component.prop').length;
        view();
        expect(propErrors()).toBe(1);
        view();
        expect(propErrors()).toBe(1);

        expect(runtime.setParameter('tone', 'info').map((item) => item.code)).toEqual([]);
        view();
        expect(propErrors()).toBe(1);

        expect(runtime.setParameter('tone', 'bogus').map((item) => item.code)).toEqual([]);
        view();
        expect(propErrors()).toBe(2);
      } finally {
        runtime.dispose();
      }
    });

    it('fails strict server rendering on a prop failure', () => {
      const result = compileOk(
        '<input bind="tone" label="Tone" initial="bogus">\n<alert tone="{{ tone }}">Body</alert>',
      );
      const runtime = createLocalRuntime(result.document);
      try {
        const server = renderLocalStaticDocument({ document: result.document, runtime });
        expect(server.ok).toBe(false);
        expect(server.diagnostics.some((item) => item.code === 'local.component.prop')).toBe(true);
      } finally {
        runtime.dispose();
      }
    });

    it('deduplicates browser static rerenders and reports again after recovery', async () => {
      const result = compileOk('<input bind="tone" label="Tone" initial="bogus">\n<alert tone="{{ tone }}">Body</alert>');
      const runtime = createLocalRuntime(result.document);
      const captured = captureDiagnostics();
      vi.stubGlobal('window', {});
      try {
        const view = () => renderDocView(result.document, runtime, { onDiagnostics: captured.onDiagnostics });
        const count = () => captured.diagnostics.filter((item) => item.code === 'local.component.prop').length;
        view(); await Promise.resolve();
        expect(count()).toBe(1);
        view(); await Promise.resolve();
        expect(count()).toBe(1);
        runtime.setParameter('tone', 'info');
        view(); await Promise.resolve();
        runtime.setParameter('tone', 'bogus');
        view(); await Promise.resolve();
        expect(count()).toBe(2);
      } finally {
        vi.unstubAllGlobals();
        runtime.dispose();
      }
    });
  });

  describe('carried contract preflight', () => {
    it('rejects a forged carried default definition and keeps installed semantics', () => {
      const result = compileOk('<number bind="n" label="N">');
      const installedNumber = getLocalComponentRegistry().find((item) => item.name === 'number');
      expect(installedNumber).toBeDefined();
      const forged = defineLocalComponent({
        ...installedNumber!,
        props: { ...installedNumber!.props, evil: { kind: 'string' } },
      });
      const tampered = { ...result.document, componentDefinitions: [forged] } as unknown as LocalDocument;
      const runtime = createLocalRuntime(result.document);
      try {
        const captured = captureDiagnostics();
        const markup = renderDocView(tampered, runtime, { onDiagnostics: captured.onDiagnostics });
        expect(markup).toContain('local-number');
        expect(markup).toContain('does not match the installed component contract');

        const server = renderLocalStaticDocument({ document: tampered, runtime });
        expect(server.ok).toBe(false);
        expect(server.diagnostics.some((item) => item.code === 'local.extension.contract')).toBe(true);
      } finally {
        runtime.dispose();
      }
    });

    it('diagnoses malformed carried metadata instead of throwing', () => {
      const result = compileOk('<number bind="n" label="N">');
      const tampered = { ...result.document, componentDefinitions: 'not-a-list' } as unknown as LocalDocument;
      const runtime = createLocalRuntime(result.document);
      try {
        const captured = captureDiagnostics();
        const markup = renderDocView(tampered, runtime, { onDiagnostics: captured.onDiagnostics });
        expect(markup).toContain('local-number');
        expect(markup).toContain('Carried component definitions must be an array');
      } finally {
        runtime.dispose();
      }
    });

    it('diagnoses a missing external requirement for a used external component', () => {
      const { document, reactConfig } = withPing('<ping code="abc" ratio="2"/>');
      const stripped = { ...document, extensions: undefined } as unknown as LocalDocument;
      const runtime = createLocalRuntime(document);
      try {
        const server = renderLocalStaticDocument({ document: stripped, runtime, reactConfig });
        expect(server.ok).toBe(false);
        expect(server.diagnostics.some((item) =>
          item.code === 'local.extension.contract' && item.message.includes('ping'),
        )).toBe(true);
      } finally {
        runtime.dispose();
      }
    });

    it('blocks an external implementation when its requirement is missing, including a forged node kind', () => {
      const { document, definition, config } = withPing('<ping code="abc" ratio="2"/>');
      let calls = 0;
      const reactConfig = createReactConfig(config, {
        components: [defineReactComponent(definition, {
          render: () => { calls += 1; return <span>executed-ping</span>; },
        })],
      });
      for (const type of ['hostComponent', 'component'] as const) {
        const tampered = {
          ...document,
          extensions: undefined,
          nodes: document.nodes.map((node) => (node.name === 'ping' ? { ...node, type } : node)),
        };
        const runtime = createLocalRuntime(document);
        try {
          const markup = renderDocView(tampered, runtime, { reactConfig });
          expect(markup).not.toContain('executed-ping');
          expect(calls).toBe(0);
          expect(createLocalExportPlan({ document: tampered, config, target: 'static' }).ok).toBe(false);
        } finally {
          runtime.dispose();
        }
      }
    });

    it('rejects an A-compiled external document under installed contract B', () => {
      const { document } = withPing('<ping code="abc" ratio="2"/>');
      const definitionB = pingDefinition('1.0.1');
      const configB = createLocalConfig({ components: [definitionB] });
      const reactConfigB = createReactConfig(configB, {
        components: [defineReactComponent(definitionB, { render: PingView })],
      });
      const runtime = createLocalRuntime(document);
      try {
        const server = renderLocalStaticDocument({ document, runtime, reactConfig: reactConfigB });
        expect(server.ok).toBe(false);
        expect(server.diagnostics.some((item) => item.code === 'local.extension.requirements')).toBe(true);
        expect(server.diagnostics.some((item) => item.code === 'local.extension.contract')).toBe(true);
      } finally {
        runtime.dispose();
      }
    });

    it('keeps normal default documents and componentDefinitions-less documents usable', () => {
      const result = compileOk('<number bind="n" label="N">');
      const runtime = createLocalRuntime(result.document);
      try {
        const captured = captureDiagnostics();
        const markup = renderDocView(result.document, runtime, { onDiagnostics: captured.onDiagnostics });
        expect(markup).toContain('local-number');
        expect(captured.diagnostics).toEqual([]);

        const stripped = { ...result.document } as LocalDocument;
        delete (stripped as { componentDefinitions?: unknown }).componentDefinitions;
        const capturedStripped = captureDiagnostics();
        expect(renderDocView(stripped, runtime, { onDiagnostics: capturedStripped.onDiagnostics }))
          .toContain('local-number');
        expect(capturedStripped.diagnostics).toEqual([]);
      } finally {
        runtime.dispose();
      }
    });

    it('keeps legacy hostRenderer-only fixtures working', () => {
      const schema: LocalHostComponentSchema = {
        name: 'host-widget',
        form: 'leaf',
        props: { kind: { kind: 'string' }, ref: { kind: 'string' } },
      };
      const result = compileOk('<host-widget kind="weather" ref="berlin"/>', { hostComponents: [schema] });
      const runtime = createLocalRuntime(result.document);
      try {
        const captured = captureDiagnostics();
        const markup = renderToStaticMarkup(createElement(LocalDocumentView, {
          document: result.document,
          runtime,
          hostData: { 'weather:berlin': { temperature: 21 } },
          hostRenderer: (_node, value) => createElement(
            'span',
            { className: 'legacy-host-output' },
            String((value as { temperature: number }).temperature),
          ),
          onDiagnostics: captured.onDiagnostics,
        }));
        expect(markup).toContain('legacy-host-output');
        expect(captured.diagnostics.filter((item) => item.severity === 'error')).toEqual([]);
      } finally {
        runtime.dispose();
      }
    });
  });
});

describe('React preset composition and external alias primitives', () => {
  function sliderAlias() {
    return defineLocalComponent({
      id: 'example/slider-alias',
      name: 'slider-alias',
      version: '1.0.0',
      protocol: PROTOCOL,
      form: 'leaf',
      props: {
        label: { kind: 'string', coerce: 'text' },
        min: { kind: 'number', dynamic: true, default: 0 },
        max: { kind: 'number', dynamic: true, default: 100 },
        step: { kind: 'number', positive: true, default: 1 },
      },
      bindings: {
        value: {
          kind: 'number',
          family: 'number',
          bind: 'bind',
          initial: 'initial',
          initialRule: 'min',
          constraints: { min: { prop: 'min' }, max: { prop: 'max' }, step: { prop: 'step' } },
        },
      },
      structure: { rule: 'none', label: 'required' },
      capabilities: { ...ALL_CAPABILITIES },
    });
  }

  function coordinateAlias() {
    return defineLocalComponent({
      id: 'example/coordinate-alias',
      name: 'coordinate-alias',
      version: '1.0.0',
      protocol: PROTOCOL,
      form: 'leaf',
      props: {
        label: { kind: 'string', coerce: 'text' },
        'x-min': { kind: 'number', default: -5 },
        'x-max': { kind: 'number', default: 5 },
        'y-min': { kind: 'number', default: -5 },
        'y-max': { kind: 'number', default: 5 },
        step: { kind: 'number', positive: true, default: 1 },
      },
      bindings: {
        x: { kind: 'number', family: 'number', bind: 'bind-x', initial: 'initial-x', initialRule: 'nearest-zero', exclusive: true },
        y: { kind: 'number', family: 'number', bind: 'bind-y', initial: 'initial-y', initialRule: 'nearest-zero', exclusive: true },
      },
      structure: { rule: 'none', label: 'required' },
      capabilities: { ...ALL_CAPABILITIES },
    });
  }

  function collectionAlias() {
    return defineLocalComponent({
      id: 'example/tags-alias',
      name: 'tags-alias',
      version: '1.0.0',
      protocol: PROTOCOL,
      form: 'container',
      props: { label: { kind: 'string', coerce: 'text' } },
      bindings: {
        value: { kind: 'array', family: 'multi-select', bind: 'bind', initial: 'initial', initialRule: 'empty-array', exclusive: true },
      },
      structure: { rule: 'options', label: 'required', child: 'option', children: ['option'], min: 1 },
      capabilities: { ...ALL_CAPABILITIES },
    });
  }

  const SliderAliasView = (context: LocalComponentContext) => (
    <span className="alias-slider" data-value={String(context.bindings.get('value'))}>
      {String(context.props.label ?? '')}
    </span>
  );

  const CoordinateAliasView = (context: LocalComponentContext) => (
    <span
      className="alias-coordinate"
      data-x={String(context.bindings.get('x'))}
      data-y={String(context.bindings.get('y'))}
      data-frozen={String(Boolean(Object.isFrozen(context.bindings.get('x'))))}
    >
      {String(context.props.label ?? '')}
    </span>
  );

  const CollectionAliasView = (context: LocalComponentContext) => {
    const value = context.bindings.get('value');
    const options = context.children.options();
    return (
      <span
        className="alias-tags"
        data-count={String(value === null ? 0 : (value as readonly string[]).length)}
        data-frozen={String(Object.isFrozen(value))}
        data-options={options.map((option) => option.value).join(',')}
      >
        {String(context.props.label ?? '')}
      </span>
    );
  };

  describe('React preset composition', () => {
    it('keeps static context writes and resets read-only and freezes public values', () => {
      const definition = sliderAlias();
      const config = createLocalConfig({ components: [definition] });
      let captured: LocalComponentContext | undefined;
      const implementation = defineReactComponent(definition, { render: (context) => { captured = context; return null; } });
      const compiled = compileOk('<slider-alias bind="score" label="Score" initial="2">', { config });
      const runtime = createLocalRuntime(compiled.document);
      try {
        expect(runtime.setParameter('score', 7)).toEqual([]);
        renderDocView(compiled.document, runtime, {
          reactConfig: createReactConfig(config, { components: [implementation] }),
        });
        const context = captured!;
        expect(context).toBeDefined();
        const revision = runtime.snapshot().revision;
        expect(context.bindings.value.set(9).ok).toBe(false);
        expect(context.bindings.setMany({ value: 9 }).ok).toBe(false);
        expect(context.runtime.set(context.content, 9).length).toBeGreaterThan(0);
        expect(context.runtime.setMany(context.content, { value: 9 }).length).toBeGreaterThan(0);
        context.runtime.reset(context.content);
        expect(runtime.getParameter('score')).toBe(7);
        expect(runtime.snapshot().revision).toBe(revision);
        expect(Object.isFrozen(context.runtime.evaluate('[1, 2]'))).toBe(true);
        expect(Object.isFrozen(context.content.range)).toBe(true);
        expect(Object.isFrozen(context.instance.range)).toBe(true);
      } finally {
        runtime.dispose();
      }
    });

    it('registers declared external implementations from an additional preset', () => {
      const definition = sliderAlias();
      const config = createLocalConfig({ components: [definition] });
      const implementation = defineReactComponent(definition, { render: SliderAliasView });
      const combined = createReactConfig(config, {
        components: [],
        presets: [{ id: 'example/controls', version: '1.0.0', components: [implementation] }],
      });
      expect(combined.components).toEqual([implementation]);
    });

    it('rejects a preset that replaces a default component', () => {
      const slider = defaultPreset.components.find((item) => item.name === 'slider')!;
      const replacement = defineReactComponent(slider, { render: () => null });
      expect(() => createReactConfig(createLocalConfig(), {
        components: [],
        presets: [{ id: 'example/override', version: '1.0.0', components: [replacement] }],
      })).toThrow(/more than one/);
    });

    it('ignores preset implementations that are not active in the registry', () => {
      const implementation = defineReactComponent(sliderAlias(), { render: SliderAliasView });
      const reactConfig = createReactConfig(createLocalConfig(), {
        components: [],
        presets: [{ id: 'example/uninstalled', version: '1.0.0', components: [implementation] }],
      });
      expect(reactConfig.components).toEqual([]);
      expect(reactConfig.implementations.some((item) => item.definition.name === 'slider-alias')).toBe(false);
    });
  });

  describe('builtin React preset', () => {
    it('binds every default manifest through defineReactComponent', () => {
      const preset = createDefaultReactPreset();
      expect(preset.id).toBe(defaultPreset.id);
      expect(preset.components.length).toBe(defaultPreset.components.length);
      const names = new Set<string>();
      for (const component of preset.components) {
        expect(component.definition.id.startsWith('rhemlet/')).toBe(true);
        expect(component.digest.length).toBeGreaterThan(0);
        expect(DEFAULT_COMPONENT_VIEWS[component.definition.name]).toBeTypeOf('function');
        expect(names.has(component.definition.name)).toBe(false);
        names.add(component.definition.name);
      }
      expect([...names].sort()).toEqual(defaultPreset.components.map((item) => item.name).sort());
    });

    it('exposes the same manifests through the public registry helper', () => {
      const registry = getLocalComponentRegistry();
      expect(registry.map((item) => item.id).sort()).toEqual(
        defaultPreset.components.map((item) => item.id).sort(),
      );
    });
  });

  describe('external clones use the same public primitives', () => {
    it('shares a scalar binding between builtin and alias components', () => {
      const config = createLocalConfig({ components: [sliderAlias()] });
      const reactConfig = createReactConfig(config, {
        components: [defineReactComponent(sliderAlias(), { render: SliderAliasView })],
      });
      const compiled = compileOk(
        '<slider bind="score" label="Builtin" initial="2">\n<slider-alias bind="score" label="Alias">',
        { config },
      );
      const runtime = createLocalRuntime(compiled.document);
      try {
        expect(runtime.getParameters()).toEqual({ score: 2 });
        const markup = renderDocView(compiled.document, runtime, { reactConfig });
        expect(markup).toContain('alias-slider');
        expect(markup).toContain('data-value="2"');
      } finally {
        runtime.dispose();
      }
    });

    it('supports named slots and atomic setMany through the public context', () => {
      const definition = coordinateAlias();
      const config = createLocalConfig({ components: [definition] });
      const reactConfig = createReactConfig(config, {
        components: [defineReactComponent(definition, { render: CoordinateAliasView })],
      });
      const compiled = compileOk(
        '<coordinate-alias label="Position" bind-x="px" bind-y="py" initial-x="1" initial-y="-2">',
        { config },
      );
      const runtime = createLocalRuntime(compiled.document);
      try {
        expect(runtime.getParameters()).toEqual({ px: 1, py: -2 });
        const markup = renderDocView(compiled.document, runtime, { reactConfig });
        expect(markup).toContain('data-x="1"');
        expect(markup).toContain('data-y="-2"');
      } finally {
        runtime.dispose();
      }
    });

    it('projects option children and immutable arrays to external components', () => {
      const definition = collectionAlias();
      const config = createLocalConfig({ components: [definition] });
      const reactConfig = createReactConfig(config, {
        components: [defineReactComponent(definition, { render: CollectionAliasView })],
      });
      const compiled = compileOk(
        '<tags-alias bind="tags" label="Tags">\n<option value="a">Alpha</option>\n<option value="b">Beta</option>\n</tags-alias>',
        { config },
      );
      const runtime = createLocalRuntime(compiled.document);
      try {
        expect(runtime.getParameters()).toEqual({ tags: [] });
        const markup = renderDocView(compiled.document, runtime, { reactConfig });
        expect(markup).toContain('data-options="a,b"');
        expect(markup).toContain('data-frozen="true"');
      } finally {
        runtime.dispose();
      }
    });
  });

  describe('builtin renderer boundary', () => {
    it('renders default builtins without an explicit reactConfig', () => {
      const compiled = compileOk('<slider bind="n" label="Amount" initial="3">');
      const runtime = createLocalRuntime(compiled.document);
      try {
        const markup = renderDocView(compiled.document, runtime);
        expect(markup).toContain('local-slider');
        expect(markup).toContain('Amount');
      } finally {
        runtime.dispose();
      }
    });
  });
});

describe('strict SDK server adapter', () => {
  function serverFixture(ssr = true, broken = false) {
    const definition = defineLocalComponent({
      id: 'test/server-note',
      name: 'server-note',
      version: '1.0.0',
      protocol: PROTOCOL,
      form: 'leaf',
      props: { title: { kind: 'string', default: 'A static note' } },
      capabilities: { interactive: true, static: true, ssr, offline: false },
    });
    const config = createLocalConfig({ components: [definition] });
    const reactConfig = createReactConfig(config, {
      components: [defineReactComponent(definition, {
        render: (ctx) => <span>{String(ctx.props.title)}</span>,
        renderStatic: (ctx) => {
          if (broken) throw new Error('broken server component');
          return <span>{String(ctx.props.title)}</span>;
        },
      })],
    });
    const compiled = compileOk('<server-note>', { config });
    return { document: compiled.document, runtime: createLocalRuntime(compiled.document), reactConfig };
  }

  it('renders registered stateless leaves with typed default props', () => {
    const input = serverFixture();
    try {
      const rendered = renderLocalStaticDocument(input);
      expect(rendered.ok).toBe(true);
      if (rendered.ok) expect(rendered.markup).toContain('A static note');
    } finally {
      input.runtime.dispose();
    }
  });

  it('rejects an unsupported server capability before component execution', () => {
    const input = serverFixture(false);
    try {
      const rendered = renderLocalStaticDocument(input);
      expect(rendered.ok).toBe(false);
      expect(rendered.diagnostics.map((item) => item.code)).toContain('local.extension.export-capability');
    } finally {
      input.runtime.dispose();
    }
  });

  it('returns diagnostics when a nested React server render throws', () => {
    const input = serverFixture(true, true);
    try {
      const rendered = renderLocalStaticDocument(input);
      expect(rendered.ok).toBe(false);
      expect(rendered.diagnostics.some(
        (item) => item.code === 'local.extension.ssr-render' && item.message.includes('broken server component'),
      )).toBe(true);
    } finally {
      input.runtime.dispose();
    }
  });
});

describe('host compatibility (math display fallbacks and soft breaks)', () => {
  it('reports display fallback at its original formula range', () => {
    const source = '# 😀 Heading\n\nFormula $x + \\unknown{x}$.';
    const result = compileLocalRaw(source);
    expect(result.ok).toBe(true);
    const warning = result.diagnostics.find((item) => item.code === 'local.math.display');
    expect(warning?.severity).toBe('warning');
    expect(source.slice(warning!.range.start, warning!.range.end)).toBe('\\unknown');
    expect(warning?.line).toBe(3);
    expect(formatLocalDiagnostic(warning!, 'zh')).toMatch(/不受支持/);
    expect(compileLocalRaw('$\\int_0^x t^2 dt$').diagnostics).toEqual([]);
  });

  it('diagnoses unsupported environments and rendering depth fallbacks', () => {
    for (const formula of ['\\begin{unsupportedEnvironment}x\\end{unsupportedEnvironment}', '{'.repeat(125) + 'x' + '}'.repeat(125)]) {
      const source = `$$${formula}$$`;
      const result = compileLocalRaw(source);
      expect(result.ok).toBe(true);
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'local.math.display', severity: 'warning' }));
      for (const diagnostic of result.diagnostics) {
        expect(diagnostic.range.start).toBeGreaterThanOrEqual(2);
        expect(diagnostic.range.end).toBeLessThanOrEqual(source.length - 2);
      }
    }
  });

  it('renders source soft breaks without confusing decoded entity newlines', () => {
    const source = 'a&#10;b\nc';
    const result = compileOk(source, { markdownBreaks: true });
    const children = result.document.nodes[0].children!;
    expect(children.map((node) => [node.type, node.value, node.range])).toEqual([
      ['text', 'a\nb', { start: 0, end: 7 }],
      ['break', undefined, { start: 7, end: 8 }],
      ['text', 'c', { start: 8, end: 9 }],
    ]);
    const html = renderToStaticMarkup(createElement(LocalReactiveDocument, { source, compileOptions: { markdownBreaks: true } }));
    expect(html).toContain('<span>a\nb</span><br/><span>c</span>');
  });
});

describe('component packages and host composition', () => {
  const makePackage = () => defineReactComponentPackage({
    id: 'test/easy-rating',
    name: 'easy-rating',
    version: '1.0.0',
    capabilities: { ...ALL_CAPABILITIES },
    props: { count: { kind: 'number', default: 2 } },
    css: '.local-document .easy-rating { color: var(--ink); }',
    render: (ctx) => (
      <span className="easy-rating">
        {ctx.mode}:{typeof ctx.props.count}:{String(ctx.props.count)}:{String(ctx.bindings.isReadOnly)}
      </span>
    ),
  });

  it('normalizes defaults to a serializable strict manifest', () => {
    const pkg = makePackage();
    expect(pkg.definition.protocol).toBe(PROTOCOL);
    expect(pkg.definition.form).toBe('leaf');
    expect(pkg.definition.styles).toEqual(['test/easy-rating.css']);
    expect(readLocalComponentManifest(JSON.parse(JSON.stringify(pkg.definition)))).toEqual(pkg.definition);
    expect(() => readLocalComponentManifest({ ...pkg.definition, protocol: undefined })).toThrow();
  });

  it('shares one host config and reuses render for read-only SSR', () => {
    const host = createReactHost({ packages: [makePackage()] });
    expect(host.compileOptions.config).toBe(host.reactConfig.config);
    expect(host.config).toBe(host.reactConfig.config);
    const compiled = compileOk('<easy-rating count="3">', host.compileOptions);
    expect(structuredClone(compiled.document).componentConfigKey).toBe(host.config.key);
    const runtime = createLocalRuntime(compiled.document);
    try {
      const rendered = renderLocalStaticDocument({
        document: compiled.document,
        runtime,
        reactConfig: host.reactConfig,
        resources: host.resources,
      });
      if (!rendered.ok) throw new Error(JSON.stringify(rendered.diagnostics));
      expect(rendered.markup.replace(/<!--.*?-->/g, '')).toContain('static:number:3:true');
    } finally {
      runtime.dispose();
    }
  });

  it('does not invent a stylesheet for a component without CSS', () => {
    const pkg = defineReactComponentPackage({
      id: 'test/plain-view',
      name: 'plain-view',
      version: '1.0.0',
      capabilities: { ...ALL_CAPABILITIES },
      render: () => null,
    });
    expect(pkg.resources).toEqual([]);
    expect(pkg.definition.styles).toBeUndefined();
  });

  it('keeps collision and resource validation on the common composition path', () => {
    const pkg = makePackage();
    expect(() => createReactHost({ packages: [pkg, pkg] })).toThrow();
    expect(() => defineReactComponentPackage({
      ...pkg.definition,
      css: 'a{}',
      resources: [{ id: pkg.definition.styles![0], css: 'b{}' }],
      render: () => null,
    })).toThrow();
    expect(() => defineReactComponentPackage({ ...pkg.definition, render: () => null })).toThrow('missing style');
  });
});

describe('host component rendering', () => {
  const HOST_SOURCE = '<host-widget kind="weather" ref="berlin"/>';
  const DATA_KEY = 'weather:berlin';
  const SCHEMA: LocalHostComponentSchema = {
    name: 'host-widget',
    form: 'leaf',
    props: { kind: { kind: 'string' }, ref: { kind: 'string' } },
  };

  function compileHost(source = HOST_SOURCE): { document: LocalDocument; host: LocalNode } {
    const result = compileOk(source, { hostComponents: [SCHEMA] });
    const visit = (nodes: LocalNode[]): LocalNode | undefined => {
      for (const node of nodes) {
        if (node.type === 'hostComponent') return node;
        const child = visit(node.children ?? []);
        if (child) return child;
      }
      return undefined;
    };
    const host = visit(result.document.nodes);
    if (!host) throw new Error('Missing hostComponent node');
    return { document: result.document, host };
  }

  function plain(html: string): string {
    return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function expectPlaceholder(html: string): void {
    expect(html).toContain('local-host-component');
    expect(html).toContain('local-host-unavailable');
    expect(plain(html)).toContain('host-widget');
  }

  it('passes the node, its host data and an interactive context to the renderer', () => {
    const { document, host } = compileHost();
    const runtime = createLocalRuntime(document);
    const payload = { temperature: 21 };
    const calls: Array<{ node: LocalNode; data: unknown; mode: string }> = [];
    const hostRenderer = vi.fn((node: LocalNode, value: unknown, ctx: { mode: string }) => {
      calls.push({ node, data: value, mode: ctx.mode });
      return <span className="host-output">{(value as { temperature: number }).temperature}</span>;
    });

    try {
      const html = renderToStaticMarkup(
        <LocalDocumentView document={document} runtime={runtime} hostData={{ [DATA_KEY]: payload }} hostRenderer={hostRenderer} />,
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].node).toBe(host);
      expect(calls[0].data).toBe(payload);
      expect(calls[0].mode).toBe('interactive');
      expect(hostRenderer).toHaveBeenCalledTimes(1);
      expect(html).toContain('host-output');
      expect(html).toContain('21');
    } finally {
      runtime.dispose();
    }
  });

  it('passes static mode to the renderer while still calling it', () => {
    const { document } = compileHost();
    const runtime = createLocalRuntime(document);
    const modes: string[] = [];
    const hostRenderer = (_node: LocalNode, value: unknown, ctx: { mode: string }) => {
      modes.push(ctx.mode);
      return <span className="host-static">{(value as { label: string }).label}</span>;
    };

    try {
      const html = renderToStaticMarkup(
        <LocalDocumentView
          document={document}
          runtime={runtime}
          mode="static"
          hostData={{ [DATA_KEY]: { label: 'Berlin' } }}
          hostRenderer={hostRenderer}
        />,
      );
      expect(modes).toEqual(['static']);
      expect(html).toContain('host-static');
      expect(html).toContain('Berlin');
    } finally {
      runtime.dispose();
    }
  });

  it('renders the unavailable placeholder when no renderer is supplied', () => {
    const { document } = compileHost();
    const runtime = createLocalRuntime(document);
    try {
      const html = renderToStaticMarkup(
        <LocalDocumentView document={document} runtime={runtime} hostData={{ [DATA_KEY]: { temperature: 21 } }} />,
      );
      expectPlaceholder(html);
    } finally {
      runtime.dispose();
    }
  });

  it('renders the unavailable placeholder when hostData has no entry', () => {
    const { document } = compileHost();
    const runtime = createLocalRuntime(document);
    const hostRenderer = vi.fn(() => <span className="host-output">unexpected</span>);
    try {
      const html = renderToStaticMarkup(
        <LocalDocumentView document={document} runtime={runtime} hostRenderer={hostRenderer} />,
      );
      expectPlaceholder(html);
      expect(hostRenderer).not.toHaveBeenCalled();
    } finally {
      runtime.dispose();
    }
  });

  it('renders the unavailable placeholder when hostData uses a different key', () => {
    const { document } = compileHost();
    const runtime = createLocalRuntime(document);
    const hostRenderer = vi.fn(() => <span className="host-output">unexpected</span>);
    try {
      const html = renderToStaticMarkup(
        <LocalDocumentView
          document={document}
          runtime={runtime}
          hostData={{ 'weather:paris': { temperature: 21 } }}
          hostRenderer={hostRenderer}
        />,
      );
      expectPlaceholder(html);
      expect(hostRenderer).not.toHaveBeenCalled();
    } finally {
      runtime.dispose();
    }
  });

  it('renders the unavailable placeholder when kind or ref is missing', () => {
    const { document } = compileHost('<host-widget ref="berlin"/>');
    const runtime = createLocalRuntime(document);
    const hostRenderer = vi.fn(() => <span className="host-output">unexpected</span>);
    try {
      const html = renderToStaticMarkup(
        <LocalDocumentView
          document={document}
          runtime={runtime}
          hostData={{ [DATA_KEY]: { temperature: 21 } }}
          hostRenderer={hostRenderer}
        />,
      );
      expectPlaceholder(html);
      expect(hostRenderer).not.toHaveBeenCalled();
    } finally {
      runtime.dispose();
    }
  });

  it('degrades a throwing renderer to the unavailable placeholder', () => {
    const { document } = compileHost();
    const runtime = createLocalRuntime(document);
    const hostRenderer = (): never => { throw new Error('renderer boom'); };
    try {
      let html = '';
      expect(() => {
        html = renderToStaticMarkup(
          <LocalDocumentView
            document={document}
            runtime={runtime}
            hostData={{ [DATA_KEY]: { temperature: 21 } }}
            hostRenderer={hostRenderer}
          />,
        );
      }).not.toThrow();
      expectPlaceholder(html);
    } finally {
      runtime.dispose();
    }
  });
});

describe('LocalReactiveDocument bridge, navigation, and host renderer binding context', () => {
  describe('LocalReactiveDocument state bridge', () => {
    it.each(['interactive', 'static'] as const)('keeps the stored slider value in %s output after a bound narrows', (mode) => {
      const source = '<external name="cap" type="number">\n<slider bind="n" label="N" initial="8" min="0" max="{{ cap }}">\n\n{{ n }}';
      const html = renderToStaticMarkup(<LocalReactiveDocument source={source} externalValues={{ cap: 4 }} mode={mode} />);
      expect(html).toContain('local-interpolation">8');
      if (mode === 'static') {
        expect(html).toContain('data-local-static-value="">8');
      } else {
        expect(html).toContain('class="md-slider-value" aria-hidden="true">8');
        expect(html).toContain('data-local-print-value="">8');
        expect(html).toContain('Must be at most 4');
      }
    });

    it('applies initialParameters before server rendering', () => {
      const source = '<number bind="pages" label="Pages" initial="4" min="1" max="20">\n\nPages: {{ pages }}';
      const html = renderToStaticMarkup(
        <LocalReactiveDocument source={source} initialParameters={{ pages: 12 }} mode="static" />,
      );
      expect(html).toContain('local-interpolation">12');
    });

    it('leaves author defaults when initial parameters are rejected atomically', () => {
      const source = '<number bind="pages" label="Pages" initial="4" min="1" max="20">\n\nPages: {{ pages }}';
      const html = renderToStaticMarkup(
        <LocalReactiveDocument source={source} initialParameters={{ pages: 99 }} mode="static" />,
      );
      expect(html).toContain('local-interpolation">4');
    });

    it('seeds external values without a separate runtime pass', () => {
      const source = [
        '<external name="rate" type="number">',
        '<computed name="price" value="{{ usd * rate }}">',
        '<number bind="usd" label="USD" initial="10">',
        'Price: {{ price }}',
      ].join('\n');
      const html = renderToStaticMarkup(
        <LocalReactiveDocument source={source} externalValues={{ rate: 7.2 }} mode="static" />,
      );
      expect(html).toContain('local-interpolation">72');
    });

    it('isolates a missing external to the expressions that read it', () => {
      const source = [
        '<external name="rate" type="number">',
        '<computed name="price" value="{{ usd * rate }}">',
        '<number bind="usd" label="USD" initial="10">',
        'USD: {{ usd }}; price: {{ price }}',
      ].join('\n');
      const html = renderToStaticMarkup(<LocalReactiveDocument source={source} mode="static" />);
      expect(html).toContain('USD: ');
      expect(html).toContain('local-error');
      expect(html).not.toContain('price: 0');
    });
  });

  describe('preview to source navigation', () => {
    const source = [
      '<panel title="Plan">',
      '<slider bind="people" label="People" initial="2" min="1" max="10">',
      '</panel>',
      '',
      'Monthly cost: {{ people * 100 }}',
    ].join('\n');

    it('omits source metadata when navigation is disabled', () => {
      const html = renderToStaticMarkup(<LocalReactiveDocument source={source} mode="static" />);
      expect(html).not.toContain('data-rhm-source-start');
    });

    it('emits source metadata for text and control labels when enabled', () => {
      const targets: LocalSourceTarget[] = [];
      const html = renderToStaticMarkup(
        <LocalReactiveDocument source={source} onSourceNavigate={(target) => targets.push(target)} />,
      );
      expect(html).toContain('data-rhm-source-start');
      expect(html).toContain('data-rhm-source-type="interpolation"');
      expect(html).toContain('data-rhm-source-component="slider"');
      expect(targets).toEqual([]);
    });

    it('emits source metadata on a host-managed view without changing controls', () => {
      const compiled = compileOk(source);
      const runtime = createLocalRuntime(compiled.document);
      try {
        const html = renderToStaticMarkup(
          <LocalDocumentView document={compiled.document} runtime={runtime} onSourceNavigate={() => {}} />,
        );
        expect(html).toContain('data-rhm-source-node');
        expect(html).toContain('type="range"');
      } finally {
        runtime.dispose();
      }
    });
  });

  describe('host renderer binding context', () => {
    const schema: LocalHostComponentSchema = {
      name: 'host-rating',
      form: 'leaf',
      props: { label: { kind: 'string' } },
      binding: { kind: 'number', min: 0, max: 5, step: 1 },
    };

    it('passes value, setValue, disabled, reset token and resolved props', () => {
      const result = compileOk(
        '<host-rating bind="rating" label="Course rating" initial="3" disabled="{{ locked }}">\n<toggle bind="locked" label="Locked">',
        { hostComponents: [schema] },
      );
      const runtime = createLocalRuntime(result.document);
      const calls: Array<{ value: unknown; disabled: boolean; label: unknown; mode: string; token: number }> = [];
      try {
        const html = renderToStaticMarkup(
          <LocalDocumentView
            document={result.document}
            runtime={runtime}
            mode="static"
            hostRenderer={(_node, _data, ctx) => {
              calls.push({ value: ctx.value, disabled: ctx.disabled, label: ctx.props.label, mode: ctx.mode, token: ctx.resetToken });
              return <span className="host-rating">rating {String(ctx.value)} {String(ctx.props.label)}</span>;
            }}
          />,
        );
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({ value: 3, disabled: false, label: 'Course rating', mode: 'static', token: 0 });
        expect(html).toContain('rating 3 Course rating');
      } finally {
        runtime.dispose();
      }
    });

    it('renders host container children with ctx.render', () => {
      const boxSchema: LocalHostComponentSchema = { name: 'host-box', form: 'container', props: {} };
      const result = compileOk('<host-box>\n\nNested **text**\n\n</host-box>', { hostComponents: [boxSchema] });
      const runtime = createLocalRuntime(result.document);
      try {
        const html = renderToStaticMarkup(
          <LocalDocumentView
            document={result.document}
            runtime={runtime}
            hostRenderer={(_node, _data, ctx) => <section className="host-box">{ctx.render()}</section>}
          />,
        );
        expect(html).toContain('host-box');
        expect(html).toContain('<strong><span>text</span></strong>');
      } finally {
        runtime.dispose();
      }
    });

    it('does not require host data for a binding-only host component', () => {
      const result = compileOk('<host-rating bind="rating" initial="2">', { hostComponents: [schema] });
      const runtime = createLocalRuntime(result.document);
      const renderer = vi.fn(() => <span className="host-bound">bound</span>);
      try {
        const html = renderToStaticMarkup(
          <LocalDocumentView document={result.document} runtime={runtime} hostRenderer={renderer} />,
        );
        expect(renderer).toHaveBeenCalledTimes(1);
        expect(html).toContain('host-bound');
        expect(html).not.toContain('local-host-unavailable');
      } finally {
        runtime.dispose();
      }
    });
  });
});

describe('React SDK components, bridge, and config integration', () => {
  function ratingDefinition() {
    return defineLocalComponent({
      id: 'example/rating',
      name: 'rating',
      version: '1.0.0',
      protocol: PROTOCOL,
      form: 'leaf',
      props: {
        label: { kind: 'string', required: true },
        max: { kind: 'number', dynamic: true, default: 5, min: 1, max: 10, integer: true },
      },
      bindings: {
        value: {
          kind: 'number',
          family: 'number',
          bind: 'bind',
          initial: 'initial',
          initialRule: 'nearest-zero',
          constraints: { min: { literal: 0 }, max: { prop: 'max' }, step: { literal: 1 } },
        },
      },
      capabilities: { ...ALL_CAPABILITIES },
    });
  }

  function stampDefinition() {
    return defineLocalComponent({
      id: 'example/stamp',
      name: 'stamp',
      version: '1.0.0',
      protocol: PROTOCOL,
      form: 'leaf',
      props: { text: { kind: 'string', required: true } },
      capabilities: { interactive: true, static: true, ssr: true, offline: false },
    });
  }

  const Rating = defineReactComponent(ratingDefinition(), {
    render: (context: LocalComponentContext) => (
      <span className="rating" data-max={String(context.props.max)}>
        {`${String(context.props.label)}:${String(context.bindings.value.get())}`}
      </span>
    ),
    renderStatic: (context: LocalComponentContext) => (
      <span className="rating-static">
        {`${String(context.props.label)}:${String(context.bindings.value.get())}`}
      </span>
    ),
  });

  function compileWith(
    source: string,
    definition = ratingDefinition(),
    implementation = Rating,
  ): { document: LocalDocument; reactConfig: LocalReactConfig } {
    const config = createLocalConfig({ components: [definition] });
    const reactConfig = createReactConfig(config, { components: [implementation] });
    const result = compileOk(source, { config });
    return { document: result.document, reactConfig };
  }

  function renderDocument(
    source: string,
    options: { mode?: 'interactive' | 'static'; definition?: ReturnType<typeof ratingDefinition>; implementation?: typeof Rating } = {},
  ): { html: string; document: LocalDocument; runtime: LocalRuntime; reactConfig: LocalReactConfig } {
    const { document, reactConfig } = compileWith(source, options.definition, options.implementation);
    const runtime = createLocalRuntime(document);
    try {
      const html = renderToStaticMarkup(
        <LocalDocumentView
          document={document}
          runtime={runtime}
          reactConfig={reactConfig}
          {...(options.mode ? { mode: options.mode } : {})}
        />,
      );
      return { html, document, runtime, reactConfig };
    } catch (error) {
      runtime.dispose();
      throw error;
    }
  }

  describe('defineReactComponent', () => {
    it('binds a manifest digest and freezes the implementation record', () => {
      const implementation = defineReactComponent(ratingDefinition(), { render: () => null });
      expect(Object.isFrozen(implementation)).toBe(true);
      expect(implementation.digest.length).toBeGreaterThan(0);
      expect(implementation.definition.id).toBe('example/rating');
    });

    it('rejects an implementation with no render function', () => {
      expect(() => defineReactComponent(ratingDefinition(), {} as never)).toThrow(/render/);
    });

    it('rejects capabilities that the React adapter cannot honour', () => {
      const definition = ratingDefinition();
      const inconsistent = {
        ...definition,
        capabilities: { interactive: false, static: false, ssr: true, offline: false },
      } as typeof definition;
      expect(() => defineReactComponent(inconsistent, { render: () => null })).toThrow(/SSR/);
    });
  });

  describe('createReactConfig', () => {
    it('exposes the config, derived themes and the legacy host renderer bridge', () => {
      const config = createLocalConfig({ components: [ratingDefinition()] });
      const reactConfig = createReactConfig(config, { components: [Rating] });
      expect(reactConfig.config.key).toBe(config.key);
      expect(reactConfig.components).toHaveLength(1);
      expect(reactConfig.themes).toEqual([]);
      expect(typeof reactConfig.hostRenderer).toBe('function');
    });

    it('rejects missing, duplicate and mismatched implementations', () => {
      const definition = ratingDefinition();
      const config = createLocalConfig({ components: [definition] });

      expect(() => createReactConfig(config, { components: [] })).toThrow(/missing implementations/);
      expect(() => createReactConfig(config, { components: [Rating, Rating] })).toThrow(/more than one/);

      const changed = defineLocalComponent({
        ...definition,
        props: { ...definition.props, max: { ...definition.props.max, default: 4 } },
      });
      const changedImplementation = defineReactComponent(changed, { render: () => null });
      expect(() => createReactConfig(config, { components: [changedImplementation] })).toThrow(/does not match/);
    });

    it('rejects an implementation that belongs to a different config', () => {
      const config = createLocalConfig({ components: [ratingDefinition()] });
      const stamp = defineReactComponent(stampDefinition(), { render: () => null });
      expect(() => createReactConfig(config, { components: [stamp] })).toThrow(/not declared/);
    });
  });

  describe('SDK component rendering', () => {
    it('normalizes literal and full-interpolation props and reads the shared binding', () => {
      const { html, runtime } = renderDocument('<rating bind="score" label="Rate" max="{{ 2 + 3 }}" initial="3">');
      try {
        expect(html).toContain('class="rating"');
        expect(html).toContain('data-max="5"');
        expect(html).toContain('Rate:3');
      } finally {
        runtime.dispose();
      }
    });

    it('renders a stateless leaf without host data', () => {
      const definition = stampDefinition();
      const Stamp = defineReactComponent(definition, {
        render: (context: LocalComponentContext) => <span className="stamp">{String(context.props.text)}</span>,
      });
      const config = createLocalConfig({ components: [definition] });
      const reactConfig = createReactConfig(config, { components: [Stamp] });
      const result = compileOk('<stamp text="Hi"/>', { config });
      const runtime = createLocalRuntime(result.document);
      try {
        const html = renderToStaticMarkup(
          <LocalDocumentView document={result.document} runtime={runtime} reactConfig={reactConfig} />,
        );
        expect(html).toContain('class="stamp"');
        expect(html).toContain('Hi');
        expect(html).not.toContain('local-host-unavailable');
      } finally {
        runtime.dispose();
      }
    });

    it('writes through the kernel and shares the binding with a built-in control', () => {
      const definition = ratingDefinition();
      const Setter = defineReactComponent(definition, {
        render: (context: LocalComponentContext) => {
          const result = context.bindings.value.set(4);
          return (
            <span className="rating-set" data-ok={String(result.ok)}>
              {String(context.bindings.value.get())}
            </span>
          );
        },
      });
      const config = createLocalConfig({ components: [definition] });
      const reactConfig = createReactConfig(config, { components: [Setter] });
      const result = compileOk(
        '<number bind="score" label="Score" min="0" max="5" initial="3">\n\n<rating bind="score" label="Rate" max="5">',
        { config },
      );
      const runtime = createLocalRuntime(result.document);
      try {
        const html = renderToStaticMarkup(
          <LocalDocumentView document={result.document} runtime={runtime} reactConfig={reactConfig} />,
        );
        expect(html).toContain('class="rating-set" data-ok="true"');
        expect(runtime.getParameter('score')).toBe(4);
      } finally {
        runtime.dispose();
      }
    });

    it('uses renderStatic with a read-only binding setter', () => {
      const definition = ratingDefinition();
      const ReadOnly = defineReactComponent(definition, {
        render: (context: LocalComponentContext) => <span className="rating">{String(context.bindings.value.get())}</span>,
        renderStatic: (context: LocalComponentContext) => {
          const result = context.bindings.value.set(9);
          return (
            <span className="rating-static" data-ok={String(result.ok)}>
              {String(context.bindings.value.get())}
            </span>
          );
        },
      });
      const { html, runtime } = renderDocument(
        '<rating bind="score" label="Rate" initial="3">',
        { mode: 'static', definition, implementation: ReadOnly },
      );
      try {
        expect(html).toContain('class="rating-static" data-ok="false"');
        expect(html).toContain('>3</span>');
        expect(runtime.getParameter('score')).toBe(3);
      } finally {
        runtime.dispose();
      }
    });
  });

  describe('legacy host renderer bridge', () => {
    function bridgeEnvironment() {
      let seen: { nodes: LocalNode[] | undefined; visible: boolean } | null = null;
      const runtime = {
        evaluate: (value: string) => value,
        text: (value: string) => value,
        document: { source: '<stamp text="Hi">' },
        snapshot: () => ({ revision: 0, state: {} }),
        get: () => null,
      } as unknown as LocalRuntime;
      const context = {
        runtime,
        mode: 'interactive',
        visible: false,
        value: null,
        setValue: () => true,
        disabled: false,
        resetToken: 7,
        props: {},
        report: () => {},
        render: (nodes: LocalNode[] | undefined, visible: boolean) => {
          seen = { nodes, visible };
          return <b>child</b>;
        },
      } as unknown as LocalHostComponentContext;
      return { context, seen: () => seen };
    }

    it('renders children at the inherited visibility', () => {
      const definition = stampDefinition();
      const Container = defineReactComponent(definition, {
        render: (context: LocalComponentContext) => <div>{context.children.render()}</div>,
      });
      const config = createLocalConfig({ components: [definition] });
      const reactConfig = createReactConfig(config, { components: [Container] });
      const children: LocalNode[] = [{ type: 'text', id: 'child', range: { start: 0, end: 3 }, value: 'Hi' }];
      const node: LocalNode = {
        type: 'hostComponent',
        id: 'stamp-1',
        range: { start: 0, end: 18 },
        name: 'stamp',
        hostForm: 'leaf',
        attrs: { text: 'Hi' },
        children,
      };
      const environment = bridgeEnvironment();
      const html = renderToStaticMarkup(<>{reactConfig.hostRenderer(node, undefined, environment.context)}</>);
      expect(html).toContain('<b>child</b>');
      expect(environment.seen()).toEqual({ nodes: children, visible: false });
    });

    it('throws a typed error for an unregistered component tag', () => {
      const definition = stampDefinition();
      const ReactStamp = defineReactComponent(definition, { render: () => null });
      const config = createLocalConfig({ components: [definition] });
      const reactConfig = createReactConfig(config, { components: [ReactStamp] });
      const node: LocalNode = {
        type: 'hostComponent',
        id: 'missing-1',
        range: { start: 0, end: 8 },
        name: 'missing',
        hostForm: 'leaf',
      };
      const environment = bridgeEnvironment();
      expect(() => reactConfig.hostRenderer(node, undefined, environment.context))
        .toThrow(LocalReactExtensionMissingError);
    });
  });

  describe('document view integration', () => {
    it('rejects legacy host props alongside reactConfig', () => {
      const { document, reactConfig } = compileWith('<rating bind="score" label="Rate" initial="3">');
      const runtime = createLocalRuntime(document);
      try {
        expect(() => renderToStaticMarkup(
          <LocalDocumentView document={document} runtime={runtime} reactConfig={reactConfig} hostRenderer={() => null} />,
        )).toThrow(/hostRenderer/);
        expect(() => renderToStaticMarkup(
          <LocalDocumentView document={document} runtime={runtime} reactConfig={reactConfig} themes={[]} />,
        )).toThrow(/themes/);
      } finally {
        runtime.dispose();
      }
    });

    it('validates document extensions against the installed config before rendering', () => {
      const original = ratingDefinition();
      const compiled = compileWith('<rating bind="score" label="Rate" initial="3">', original, Rating);
      const changed = defineLocalComponent({
        ...original,
        props: { ...original.props, max: { ...original.props.max, default: 4 } },
      });
      const changedConfig = createLocalConfig({ components: [changed] });
      const changedReact = createReactConfig(changedConfig, {
        components: [defineReactComponent(changed, { render: () => null })],
      });
      const runtime = createLocalRuntime(compiled.document);
      try {
        const html = renderToStaticMarkup(
          <LocalDocumentView document={compiled.document} runtime={runtime} reactConfig={changedReact} />,
        );
        expect(html).toContain('data-local-extension-error');
        expect(html).toContain('local-host-unavailable');
      } finally {
        runtime.dispose();
      }
    });
  });

  describe('LocalReactiveDocument config integration', () => {
    it('lowers the config into compile options and renders the component', () => {
      const config = createLocalConfig({ components: [ratingDefinition()] });
      const reactConfig = createReactConfig(config, { components: [Rating] });
      const html = renderToStaticMarkup(
        <LocalReactiveDocument source={'<rating bind="score" label="Rate" max="5" initial="3">'} reactConfig={reactConfig} />,
      );
      expect(html).toContain('class="rating"');
      expect(html).toContain('Rate:3');
    });

    it('rejects a different compileOptions config and hostComponents', () => {
      const config = createLocalConfig({ components: [ratingDefinition()] });
      const reactConfig = createReactConfig(config, { components: [Rating] });
      const other = createLocalConfig({ components: [] });
      expect(() => renderToStaticMarkup(
        <LocalReactiveDocument source="plain" reactConfig={reactConfig} compileOptions={{ config: other }} />,
      )).toThrow(/same local config/);
      expect(() => renderToStaticMarkup(
        <LocalReactiveDocument source="plain" reactConfig={reactConfig} compileOptions={{ hostComponents: [] }} />,
      )).toThrow(/hostComponents/);
    });
  });
});

describe('Rhemlet Lite and engine plugins', () => {
  const slider = '<slider label="Count" bind="n" initial="2">';
  const note = defineLiteComponentPackage({
    id: 'demo/note',
    name: 'note',
    version: '1.0.0',
    capabilities: { ...ALL_CAPABILITIES },
    css: '.note { color: teal }',
    render: () => <strong className="note">From plugin</strong>,
  });

  describe('Rhemlet Lite', () => {
    it('renders a Worker snapshot with the installed components and view services', async () => {
      const host = createRhemlet({ plugins: [note, gfm, math] });
      const replies: LocalCompileResult[] = [];
      const scope: LocalCompileWorkerScope = {
        onmessage: null,
        postMessage(frame) {
          if (frame.ok && 'result' in frame) replies.push(structuredClone(frame.result));
        },
      };
      const worker = startRhemletWorker(scope, { plugins: [gfm, math] });
      try {
        scope.onmessage!({
          data: {
            id: 1,
            source: '<note>\n\n~~old~~ $x$',
            options: structuredClone(host.compileOptions),
            includeAuthorAnalysis: true,
          },
        });
        const result = replies[0];
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const { document } = result;
        const runtime = host.createRuntime(document);
        try {
          const markup = renderToStaticMarkup(<host.DocumentView document={document} runtime={runtime} />);
          expect(markup).toContain('From plugin');
          expect(markup).toContain('<del>');
          expect(markup).toContain('data-local-math="katex"');
          const ssr = await renderLiteStaticDocument({
            document,
            runtime,
            reactConfig: host.reactConfig,
            resources: host.resources,
            views: {},
          });
          expect(ssr).toMatchObject({ ok: true, markup: expect.stringContaining('data-local-math="fallback"') });
        } finally {
          runtime.dispose();
        }
      } finally {
        worker.dispose();
      }
    });

    it('distinguishes a real SSR placeholder from text quoting its class', async () => {
      const marker = defineLiteComponentPackage({
        id: 'test/marker',
        name: 'marker',
        version: '1.0.0',
        capabilities: { ...ALL_CAPABILITIES },
        render: () => <span className="local-sdk-unavailable" data-local-host-component="marker" />,
      });
      const host = createRhemlet({ plugins: [marker] });
      for (const [source, valid] of [['The class is `local-sdk-unavailable`.', true], ['<marker>', false]] as const) {
        const compiled = host.compile(source);
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) continue;
        const runtime = host.createRuntime(compiled.document);
        try {
          const output = await renderLiteStaticDocument({
            document: compiled.document,
            runtime,
            reactConfig: host.reactConfig,
            views: host.views,
            resources: host.resources,
          });
          expect(output.ok).toBe(valid);
          if (!valid) expect(output.diagnostics).toContainEqual(expect.objectContaining({ code: 'local.extension.ssr-render' }));
        } finally {
          runtime.dispose();
        }
      }
    });

    it('keeps existing display-only math plugins valid without implicitly granting plot semantics', () => {
      const { plotMath: _plot, ...displayOnly } = math;
      const host = createRhemlet({ plugins: [displayOnly] });
      expect(host.views.math?.plotMath).toBeUndefined();
      expect(renderToStaticMarkup(<host.Document source="$x$" />)).toContain('data-local-math="katex"');
    });

    it('requires math for plot semantics in both normal and recovery compilation', () => {
      const source = '<plot min="-6" max="6" label="Curve">\n$$ y = x^2 $$\n</plot>';
      for (const strict of [true, false]) {
        const plain = createRhemlet({ plugins: [standard] }).compile(source, { strict });
        expect(plain.diagnostics.map((item) => item.code)).toContain('local.capability.plot');
        const enabled = createRhemlet({ plugins: [standard, math] }).compile(source, { strict });
        expect(enabled).toMatchObject({ ok: true, diagnostics: [] });
      }
    });

    it('starts empty alongside Standard and preserves the kernel language', () => {
      const lite = createRhemlet();
      expect(lite.config.registry).toEqual([]);
      expect(lite.config.presets).toEqual([]);
      expect(lite.reactConfig.implementations).toEqual([]);
      expect(lite.resources).toEqual([]);
      const source = '<const name="base" value="{{ 2 }}">\n\n# Result {{ base + 3 }}';
      const html = renderToStaticMarkup(<lite.Document source={source} />);
      expect(html).toContain('<h1');
      expect(html).toContain('5');
      expect(lite.compile(slider).ok).toBe(false);
      expect(compileLocalRaw(slider).ok).toBe(true);
      expect(lite.compile(slider).ok).toBe(false);
    });

    it('binds packages and individual implementations to the same registry as the renderer', () => {
      const plugins = [note];
      const lite = createRhemlet({ plugins });
      plugins.length = 0;
      expect(lite.config.registry.map((def) => def.name)).toEqual(['note']);
      expect(lite.css).toContain('color: teal');
      expect(lite.compile('<note>').ok).toBe(true);
      expect(renderToStaticMarkup(<lite.Document source="<note>" mode="static" />)).toContain('From plugin');
      const raw = createRhemlet({ plugins: note.components, resources: note.resources });
      expect(raw.config.key).toBe(lite.config.key);
      expect(() => createRhemlet({ plugins: [note, note] })).toThrow();
      expect(() => lite.compile(slider, { ...createReactHost().compileOptions, strict: true })).toThrow(/plugins/);
    });

    it('assembles the complete Standard registry from the four public groups', () => {
      const baseline = createReactHost();
      const all = createRhemlet({ plugins: [standard] });
      const grouped = createRhemlet({ plugins: [controls, layout, data, visuals] });
      expect(all.config.key).toBe(baseline.config.key);
      expect(all.config.registry).toEqual(baseline.config.registry);
      expect(grouped.config.registry).toHaveLength(baseline.config.registry.length);
      for (const view of baseline.reactConfig.implementations) {
        const selected = grouped.reactConfig.implementations.find((item) => item.definition.id === view.definition.id);
        expect(selected?.render).toBe(view.render);
        expect({ ...selected?.definition, styles: undefined }).toEqual({ ...view.definition, styles: undefined });
      }
      expect(all.compile(slider)).toMatchObject({ ok: true, document: { componentConfigKey: baseline.config.key } });
      expect(() => createRhemlet({ plugins: [visuals] })).toThrow(/default-data/);
      expect(createRhemlet({ plugins: [network] }).config.registry.map((def) => def.name)).toEqual(['submit-button']);
      expect(createRhemlet({ plugins: [minimalReactPresetPackage] }).config.registry).toHaveLength(19);
    });

    it.each(['v2', 'auto'] as const)('isolates sessions and snapshots on %s', (backend) => {
      const app = createRhemlet({ plugins: [controls, note] });
      const session = app.createSession({ backend });
      try {
        const result = session.compile(slider);
        expect(result.ok).toBe(true);
        expect(session.compile(slider)).toEqual(result);
        expect(session.stats.mode).toBe('cached');
        const next = `${slider}\n\n<note>\n\nValue {{ n + 1 }}`;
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

  describe('Lite engine plugins', () => {
    const table = '| A | B |\n| --- | --- |\n| x | y |';
    const rich = [math, htmlPlugin, highlight, planner, gfm, compilerV3] as const;
    const code = '```js\nconst answer = "<script>";\n```';

    it('snapshots capabilities per host and rejects ambiguous installations', () => {
      const plugins = [highlight];
      const app = createRhemlet({ plugins });
      plugins.length = 0;
      const bare = createRhemlet();
      const plain = renderToStaticMarkup(<bare.Document source={code} />);
      expect(plain).toContain('&lt;script&gt;');
      expect(plain).not.toContain('hljs-keyword');
      expect(renderToStaticMarkup(<app.Document source={code} />)).toContain('hljs-keyword');
      expect(() => createRhemlet({ plugins: [math, math] })).toThrow(/Duplicate.*math/);
      expect(() => createRhemlet({ plugins: [compilerV3, compilerV3WithModule(null)] })).toThrow(/Duplicate/);
      expect(() => createRhemlet({ plugins: [{ engine: 'math' } as typeof math] })).toThrow(/Invalid/);
    });

    it('couples math inspection to typesetting and keeps literal formulas readable', () => {
      const plain = createRhemlet();
      const typeset = createRhemlet({ plugins: [math] });
      const invalid = '$\\unknowncommand$';
      expect(plain.compile(invalid).diagnostics).toEqual([]);
      expect(typeset.compile(invalid).diagnostics).toContainEqual(expect.objectContaining({
        code: 'local.math.display',
        range: { start: 1, end: invalid.length - 1 },
      }));
      expect(renderToStaticMarkup(<plain.Document source="$x^2$" />)).toContain('data-local-math="fallback"');
      expect(renderToStaticMarkup(<typeset.Document source="$x^2$" />)).toContain('data-local-math="katex"');
      expect(renderToStaticMarkup(<plain.Document source="{{ 2 + 3 }}" />)).toContain('5');
    });

    it.each(['v2', 'v3'] as const)('keeps optional syntax isolated in edits and recovery on %s', (backend) => {
      const plugins = backend === 'v2' ? [] : [compilerV3];
      const bare = createRhemlet({ plugins });
      const enabled = createRhemlet({ plugins: [...plugins, gfm, htmlPlugin] });
      const session = bare.createSession();
      try {
        for (const [source, marker] of [
          [table, '<table'], [table + '\n\n~~gone~~', '<del>'], ['- [x] done', 'type="checkbox"'],
          ['<div>raw</div>', '<div><p>'], ['Text <mark>raw</mark>', '<mark>'],
        ]) {
          const edited = session.compile(source);
          expect(edited).toEqual(bare.compile(source));
          expect(session.stats.backend).toBe(backend);
          const literal = renderToStaticMarkup(<bare.Document source={source} />);
          expect(literal).not.toContain(marker);
          expect(renderToStaticMarkup(<enabled.Document source={source} />)).toContain(marker);
        }
        for (const strict of [true, false]) {
          expect(session.compile(table, { strict }, 'final')).toMatchObject({ document: { nodes: [{ type: 'paragraph' }] } });
          expect(enabled.compile(table, { strict })).toMatchObject({ document: { nodes: [{ type: 'table' }] } });
        }
        expect(session.compile('Text <mark>', undefined, 'streaming').ok).toBe(true);
        expect(session.compile('Text <mark>raw</mark>', undefined, 'final').diagnostics[0]?.code).toBe('local.html.fallback');
      } finally {
        session.dispose();
      }
    });

    it('enforces HTML grants independently of the installed parser', () => {
      const source = '<dl><dt>Term</dt><dd>Definition</dd></dl>';
      const app = createRhemlet({ plugins: [htmlPlugin] });
      const bare = createRhemlet();
      const allow = { enableExtendedHtml: true };
      expect(renderToStaticMarkup(<bare.Document source={source} compileOptions={allow} />)).toContain('&lt;dl&gt;');
      expect(renderToStaticMarkup(<app.Document source={source} compileOptions={allow} />)).toContain('data-extended-html="direct"');
      expect(renderToStaticMarkup(
        <app.Document source={source} compileOptions={allow} capabilityGrants={{ enableExtendedHtml: false }} />,
      )).toContain('&lt;dl&gt;');
    });

    it('uses the same compiler in the React-free entry and matches Standard with all plugins', () => {
      const app = createRhemlet({ plugins: [standard, ...rich] });
      const compiler = createRhemletCompiler({ config: app.config, plugins: [math, htmlPlugin, gfm, planner, compilerV3] });
      for (const source of [slider, table, 'Hello ~~world~~ $x^2$', 'A <mark>word</mark>']) {
        const result = app.compile(source);
        expect(compiler.compile(source)).toEqual(result);
        expect(result).toEqual(compileLocalRaw(source));
      }
      const fallback = createRhemletCompiler({ plugins: [compilerV3WithModule(null)] }).createSession();
      try {
        expect(fallback.compile('hello').ok).toBe(true);
        expect(fallback.stats).toMatchObject({ backend: 'v2', fallbackReason: 'wasm-load' });
      } finally {
        fallback.dispose();
      }
    });

    it('rejects view-only highlight plugins in compiler and worker entries at runtime', () => {
      const scope: LocalCompileWorkerScope = { onmessage: null, postMessage() {} };
      expect(() => createRhemletCompiler({ plugins: [highlight as any] })).toThrow(TypeError);
      expect(() => startRhemletWorker(scope, { plugins: [highlight as any] })).toThrow(TypeError);
    });

    it('rejects invalid host inputs in lite standalone mountAll', () => {
      const app = createRhemlet();
      expect(() => mountAll(undefined, undefined as unknown as ConfiguredHost)).toThrow(TypeError);
      expect(() => mountAll(undefined, null as unknown as ConfiguredHost)).toThrow(TypeError);
      expect(() => mountAll(undefined, {} as ConfiguredHost)).toThrow(TypeError);
      expect(() => mountAll(undefined, { reactConfig: app.reactConfig } as ConfiguredHost)).toThrow(TypeError);
      expect(() => mountAll(undefined, { reactConfig: app.reactConfig, views: null as unknown as ConfiguredHost['views'] })).toThrow(TypeError);
    });
  });
});
