import { readdirSync, readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localComponentConfigKey } from '../src/assemblies/default-config';
import { localCompileOptionsKey, readLocalCompileOptions } from '../src/assemblies/default-options';
import {
  LOCAL_COMPONENTS,
  LOCAL_COMPONENT_NAMES,
  LOCAL_KERNEL_DECLARATIONS,
  getLocalComponent,
  localComponentNames,
} from '../src/assemblies/default-schema';
import { createLocalComponentCatalog } from '../src/authoring/catalog';
import { createStandardCompiler } from '../src/compiler/standard';
import {
  LOCAL_COMPILE_DELAY_MS,
  LocalCompileScheduler,
  startLocalCompileWorker,
  type LocalCompileOutcome,
  type LocalCompileRequest,
  type LocalCompileResponse,
  type LocalCompileWorker,
  type LocalCompileWorkerScope,
} from '../src/compiler/transport/worker';
import { DEFAULT_COMPONENT_VIEWS } from '../src/components/default-preset';
import { minimalReactPresetPackage } from '../src/components/minimal-preset';
import { dataReactPack } from '../src/components/packs/data';
import { layoutReactPack } from '../src/components/packs/layout';
import chart from '../src/components/plugins/chart';
import data from '../src/components/plugins/data';
import diagram from '../src/components/plugins/diagram';
import forms from '../src/components/plugins/forms';
import gallery from '../src/components/plugins/gallery';
import navigation from '../src/components/plugins/navigation';
import plot from '../src/components/plugins/plot';
import {
  isKernelDate,
  kernelAttributeIssues,
  kernelDefaultInitial,
  kernelSchemaFor,
  type KernelComponentSchema,
  type KernelRule,
} from '../src/contracts/component-kernel';
import { MAX_LOCAL_HOST_COMPONENTS, MAX_LOCAL_STRING_LENGTH } from '../src/contracts/limits';
import {
  createLocalExportPlan,
  createLocalShareableHtml,
  defineLocalStandaloneBundle,
  validateLocalExtensionRequirements,
} from '../src/export';
import {
  createLocalBundleManifest,
  createLocalRestorationRequirements,
  validateLocalRestorationRequirements,
} from '../src/export/restoration';
import {
  LOCAL_SYNTAX_VERSION,
  applyLocalResultPatch,
  applyLocalState,
  compileLocal,
  createLocalCompileSession,
  createLocalRuntime,
  encodeLocalResultPatch,
  exportLocalState,
  formatLocalDiagnostic,
  parseLocalState,
  type Diagnostic,
  type LocalCompileOptions,
  type LocalCompileResult,
  type LocalDocument,
  type LocalHostComponentSchema,
  type LocalHostPropSchema,
  type LocalNode,
  type LocalValue,
} from '../src/local';
import { portableCompileOptions } from '../src/local/configuration/portable-options';
import { createHeadingAnchors } from '../src/local/parsing/heading-anchors';
import { parseLocal } from '../src/local/parsing/parser';
import { captureLocalMacroState } from '../src/local/runtime/state';
import { compilerV3 } from '../src/plugins/compiler-v3';
import { compilerV3WithModule } from '../src/plugins/compiler-v3-external';
import { gfm } from '../src/plugins/gfm';
import { html } from '../src/plugins/html';
import { planner } from '../src/plugins/planner';
import defaultPreset from '../src/presets/default';
import { DEFAULT_COMPONENT_DEFINITIONS, DEFAULT_COMPONENT_NAMES } from '../src/presets/default-components';
import { minimalPreset } from '../src/presets/minimal';
import { controlsPack, dataPack, layoutPack, visualsPack } from '../src/presets/packs';
import { defineReactComponent } from '../src/react/component-api';
import {
  LocalReactiveDocument as MinimalLocalReactiveDocument,
  createRhemlet as createMinimalRhemlet,
  createReactHost as createMinimalReactHost,
} from '../src/react/minimal';
import { createReactHost, defineReactComponentPackage } from '../src/react/package';
import { deriveLocalReactPreset } from '../src/react/packed';
import { LocalDocumentView } from '../src/react/rendering/document/LocalDocumentView';
import { createReactConfig } from '../src/react/sdk';
import { renderLocalStaticDocument } from '../src/react/server';
import type { LocalCompatProfile } from '../src/sdk/compat-profile';
import {
  DEFAULT_PRESET_ID,
  DEFAULT_PRESET_VERSION,
  createLocalConfig,
  localConfigKey,
  readLocalConfig,
  validateLocalDocumentConfig,
} from '../src/sdk/config';
import {
  defineLocalComponent,
  localComponentDigest,
  readLocalComponentManifest,
} from '../src/sdk/manifest';
import { defineLocalPreset, deriveLocalPreset, localPresetDigest } from '../src/sdk/preset';
import {
  localComponentHostBinding,
  resolveLocalComponentBindingConstraints,
  resolveLocalComponentProps,
} from '../src/sdk/props';
import {
  componentSchemaFromDefinition,
  getLocalComponentDefinition,
  getLocalComponentRegistry,
  localComponentSchemas,
} from '../src/sdk/registry';
import { normalizedComponentFromDefinition } from '../src/sdk/registry-core';
import { defineLocalTheme } from '../src/sdk/theme';
import type { LocalComponentDefinition, LocalConfig, LocalPresetPackage } from '../src/sdk/types';
import {
  LOCAL_COMPONENT_PROTOCOL,
  LOCAL_PRESET_PROTOCOL,
  LOCAL_SDK_VERSION,
  isLocalVersion,
  localVersionSatisfies,
  parseLocalVersionRange,
} from '../src/sdk/version';
import { parseMountPayload } from '../src/standalone/payload';
import {
  compareLocalComplianceParity,
  createLocalComplianceReport,
  readLocalBehaviorSpec,
  runLocalBehaviorCompliance,
  runLocalManifestCompliance,
  type LocalBehaviorSpec,
  type LocalComplianceCaseResult,
  type LocalComplianceSuiteResult,
} from '../src/testing';
import { LOCAL_STYLE_LAYER_ORDER } from '../src/themes/contract';

const PROTOCOL = LOCAL_COMPONENT_PROTOCOL;
const ALL_CAPABILITIES = { interactive: true, static: true, ssr: true, offline: true } as const;

function flattenNodes(nodes: LocalNode[]): LocalNode[] {
  return nodes.flatMap((node) => [node, ...flattenNodes(node.children ?? [])]);
}

function ratingDefinition(version = '1.0.0'): LocalComponentDefinition {
  return defineLocalComponent({
    id: 'example/rating',
    name: 'rating',
    version,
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
        constraints: {
          min: { literal: 0 },
          max: { prop: 'max' },
          step: { literal: 1 },
        },
      },
    },
    capabilities: { ...ALL_CAPABILITIES },
  });
}

interface FakeScope extends LocalCompileWorkerScope {
  messages: LocalCompileResponse[];
}

function createWorkerScope(): FakeScope {
  const scope: FakeScope = {
    onmessage: null,
    messages: [],
    postMessage(message: LocalCompileResponse): void {
      scope.messages.push(message);
    },
  };
  return scope;
}

function requestEvent(data: unknown): MessageEvent<LocalCompileRequest> {
  return { data } as unknown as MessageEvent<LocalCompileRequest>;
}

class FakeWorker implements LocalCompileWorker {
  onmessage: ((event: MessageEvent<LocalCompileResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: Event) => void) | null = null;
  readonly messages: LocalCompileRequest[] = [];
  terminated = false;

  postMessage(message: LocalCompileRequest): void {
    this.messages.push(message);
  }

  terminate(): void {
    this.terminated = true;
  }

  receive(response: LocalCompileResponse): void {
    this.onmessage?.({ data: response } as unknown as MessageEvent<LocalCompileResponse>);
  }
}

describe('SDK manifest, configuration, props, and contract edges', () => {
  function propsDefinition(): LocalComponentDefinition {
    return defineLocalComponent({
      id: 'example/probe',
      name: 'probe',
      version: '1.0.0',
      protocol: PROTOCOL,
      form: 'leaf',
      props: {
        label: { kind: 'string', required: true },
        max: { kind: 'number', dynamic: true, default: 5, min: 1, max: 10, integer: true },
        zero: { kind: 'number', default: 5 },
        empty: { kind: 'string', default: 'fallback' },
        flag: { kind: 'boolean', default: false },
        mode: { kind: 'enum', enum: ['a', 'b'], default: 'a' },
        note: { kind: 'string' },
        frozen: { kind: 'string', static: true },
      },
      capabilities: { interactive: true, static: true, ssr: true, offline: false },
    });
  }

  function evaluateExpression(expression: string): string | number | boolean {
    if (expression === '2 + 3') return 5;
    if (expression === '"hi"') return 'hi';
    if (expression === 'true') return true;
    if (expression === '11') return 11;
    throw new Error(`unknown expression ${expression}`);
  }

  const propRuntime = {
    evaluate: evaluateExpression,
    text(template: string): string {
      return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, expression: string) => String(evaluateExpression(expression)));
    },
  };

  describe('SDK manifest validation', () => {
    it('clones and deeply freezes a valid manifest', () => {
      const input = {
        id: 'example/rating',
        name: 'rating',
        version: '1.0.0',
        protocol: PROTOCOL,
        form: 'leaf' as const,
        props: {
          label: { kind: 'string' as const, required: true },
          max: { kind: 'number' as const, default: 5, min: 1, max: 10, integer: true },
        },
        bindings: {
          value: {
            kind: 'number' as const,
            family: 'number' as const,
            bind: 'bind' as const,
            initial: 'initial' as const,
            initialRule: 'nearest-zero' as const,
            constraints: { min: { literal: 0 }, max: { prop: 'max' } },
          },
        },
        capabilities: { ...ALL_CAPABILITIES },
      };
      const definition = defineLocalComponent(input);
      expect(Object.isFrozen(definition)).toBe(true);
      expect(Object.isFrozen(definition.props)).toBe(true);
      expect(Object.isFrozen(definition.props.max)).toBe(true);
      expect(Object.isFrozen(definition.bindings)).toBe(true);
      input.props.max.default = 7;
      expect(definition.props.max.default).toBe(5);
    });

    it('rejects an unsupported protocol or version', () => {
      const base = ratingDefinition();
      expect(() => readLocalComponentManifest({ ...base, protocol: 'v2' })).toThrow(/protocol/);
      expect(() => readLocalComponentManifest({ ...base, version: 'latest' })).toThrow(/version/);
    });

    it('rejects conflicting static/dynamic flags', () => {
      expect(() => defineLocalComponent({
        ...ratingDefinition(),
        props: { size: { kind: 'string', static: true, dynamic: true } },
      })).toThrow(/static and dynamic/);
    });

    it('rejects a default that violates its own declaration', () => {
      expect(() => defineLocalComponent({
        ...ratingDefinition(),
        props: { level: { kind: 'number', integer: true, min: 1, default: 2.5 } },
      })).toThrow(/integer/);
      expect(() => defineLocalComponent({
        ...ratingDefinition(),
        props: { tone: { kind: 'enum', enum: ['a', 'b'], default: 'c' } },
      })).toThrow(/enum value/);
    });

    it('rejects a backtracking-prone pattern', () => {
      expect(() => defineLocalComponent({
        ...ratingDefinition(),
        props: { code: { kind: 'string', pattern: '^(a+)+$' } },
      })).toThrow(/regex syntax/);
    });

    it('rejects unknown fields and unsafe keys', () => {
      expect(() => readLocalComponentManifest({ ...ratingDefinition(), extra: true })).toThrow(/unknown field/);
      const polluted = JSON.parse('{"id":"example/x","name":"x","version":"1.0.0","protocol":"rhemlet-component/v1","form":"leaf","props":{},"capabilities":{},"__proto__":{"polluted":true}}');
      expect(() => readLocalComponentManifest(polluted)).toThrow(/not allowed/);
    });

    it('rejects a binding constraint that references a missing or non-number prop', () => {
      const base = ratingDefinition();
      expect(() => readLocalComponentManifest({
        ...base,
        bindings: { value: { ...base.bindings!.value, constraints: { max: { prop: 'missing' } } } },
      })).toThrow(/undeclared prop/);
      expect(() => readLocalComponentManifest({
        ...base,
        bindings: { value: { ...base.bindings!.value, constraints: { max: { prop: 'label' } } } },
      })).toThrow(/not a number/);
    });

    it('rejects body rules incompatible with the tag form', () => {
      const base = ratingDefinition();
      expect(() => readLocalComponentManifest({ ...base, children: { kind: 'markdown' } })).toThrow(/leaf/);
      expect(() => readLocalComponentManifest({
        ...base,
        form: 'container',
        children: { kind: 'none', required: true },
      })).toThrow(/require/);
    });

    it('produces a stable digest independent of property order', () => {
      const first = ratingDefinition();
      const second = defineLocalComponent({
        version: '1.0.0',
        name: 'rating',
        id: 'example/rating',
        protocol: PROTOCOL,
        form: 'leaf',
        capabilities: { offline: true, ssr: true, static: true, interactive: true },
        props: {
          max: { integer: true, max: 10, min: 1, default: 5, dynamic: true, kind: 'number' },
          label: { required: true, kind: 'string' },
        },
        bindings: {
          value: {
            constraints: { step: { literal: 1 }, max: { prop: 'max' }, min: { literal: 0 } },
            initialRule: 'nearest-zero',
            initial: 'initial',
            bind: 'bind',
            family: 'number',
            kind: 'number',
          },
        },
      });
      expect(localComponentDigest(first)).toBe(localComponentDigest(second));
      const changed = defineLocalComponent({
        ...first,
        props: { ...first.props, max: { ...first.props.max, default: 4 } },
      });
      expect(localComponentDigest(changed)).not.toBe(localComponentDigest(first));
    });

    it('accepts bounded, deduplicated component style ids', () => {
      const definition = defineLocalComponent({
        ...ratingDefinition(),
        styles: ['example/rating.css', 'paper.css'],
      });
      expect(definition.styles).toEqual(['example/rating.css', 'paper.css']);
      expect(() => defineLocalComponent({
        ...ratingDefinition(),
        styles: ['duplicate.css', 'duplicate.css'],
      })).toThrow(/more than once/);
      expect(() => defineLocalComponent({
        ...ratingDefinition(),
        styles: Array.from({ length: 33 }, (_, index) => `style-${index}.css`),
      })).toThrow(/at most/);
    });

    it('excludes authoring metadata and prop descriptions from the semantic digest', () => {
      const base = ratingDefinition();
      const decorated = defineLocalComponent({
        ...base,
        authoring: {
          title: { en: 'Rating', zh: '评分' },
          description: { en: 'Pick a score.', zh: '选择一个评分。' },
          category: 'input',
          insertText: '<rating bind="score" label="Rating">',
        },
        props: {
          ...base.props,
          label: { ...base.props.label, description: { en: 'Visible label', zh: '可见标签' } },
        },
      });
      expect(decorated.props.label.description).toEqual({ en: 'Visible label', zh: '可见标签' });
      expect(decorated.authoring?.title).toEqual({ en: 'Rating', zh: '评分' });
      expect(localComponentDigest(decorated)).toBe(localComponentDigest(base));

      const variants = [
        defineLocalComponent({ ...base, props: { ...base.props, max: { ...base.props.max, default: 4 } } }),
        defineLocalComponent({ ...base, capabilities: { ...base.capabilities, offline: false } }),
        defineLocalComponent({ ...base, dependencies: [{ id: 'rhemlet/number', version: '>=0.6.0' }] }),
        defineLocalComponent({
          ...base,
          bindings: {
            value: {
              ...base.bindings!.value,
              constraints: { ...base.bindings!.value.constraints!, step: { literal: 2 } },
            },
          },
        }),
        defineLocalComponent({ ...base, styles: ['example/rating.css'] }),
      ];
      for (const changed of variants) {
        expect(localComponentDigest(changed)).not.toBe(localComponentDigest(base));
      }
    });

    it('supports declarative choice options and rejects unsupported families', () => {
      const choice = defineLocalComponent({
        id: 'example/choice',
        name: 'choice',
        version: '1.0.0',
        protocol: PROTOCOL,
        form: 'leaf',
        props: { label: { kind: 'string' } },
        bindings: {
          value: {
            kind: 'string',
            family: 'choice',
            bind: 'bind',
            initial: 'initial',
            initialRule: 'first-option',
            options: ['a', 'b'],
          },
        },
        capabilities: { interactive: true, static: true, ssr: true, offline: false },
      });
      expect(localComponentHostBinding(choice)).toMatchObject({
        kind: 'string',
        options: ['a', 'b'],
        initialRule: 'first-option',
      });
      expect(() => defineLocalComponent({
        ...choice,
        bindings: { value: { kind: 'string', family: 'choice', bind: 'bind', initial: 'initial', initialRule: 'first-option' } },
      })).toThrow(/required for a choice/);
      expect(() => defineLocalComponent({
        ...choice,
        bindings: { value: { kind: 'string', family: 'date', bind: 'bind', initial: 'initial', initialRule: 'empty' } },
      })).not.toThrow();
      expect(() => defineLocalComponent({
        ...choice,
        bindings: {
          value: { kind: 'number', family: 'number', bind: 'bind', initial: 'initial', initialRule: 'nearest-zero', options: ['a'] },
        },
      })).toThrow(/only valid for a string/);
    });

    it('parses bounded version ranges and rejects unsupported syntax', () => {
      expect(localVersionSatisfies(LOCAL_SDK_VERSION, '^0.7.0')).toBe(true);
      expect(localVersionSatisfies('1.0.0', '^0.7.0')).toBe(false);
      expect(localVersionSatisfies('0.6.5', '~0.6.1')).toBe(true);
      expect(localVersionSatisfies('0.7.0', '~0.6.1')).toBe(false);
      expect(localVersionSatisfies('0.9.9', '>=0.6.0 <1.0.0')).toBe(true);
      expect(localVersionSatisfies('1.0.0', '>=0.6.0 <1.0.0')).toBe(false);
      expect(localVersionSatisfies('1.2.3', '1.2.3')).toBe(true);
      expect(localVersionSatisfies('1.2.4', '1.2.3')).toBe(false);
      for (const unsupported of ['*', '>=1 || <2', 'latest', '^ 1.0.0', '1.2', 'x']) {
        expect(parseLocalVersionRange(unsupported)).toBeNull();
      }
    });

    it('rejects missing comparators and non-string operators in parsed ranges', () => {
      const range = parseLocalVersionRange('>=1.0.0')!;
      expect(localVersionSatisfies('2.0.0', range)).toBe(true);
      expect(localVersionSatisfies('2.0.0', { ...range, comparators: new Array(1) })).toBe(false);
      const malformed = { ...range.comparators[0], operator: ['>='] };
      expect(localVersionSatisfies('2.0.0', { ...range, comparators: [malformed] } as unknown as typeof range)).toBe(false);
    });

    it('checks dependency versions and kernel requirements', () => {
      const base = ratingDefinition();
      const dependent = defineLocalComponent({
        ...base,
        id: 'example/dependent',
        name: 'dependent',
        dependencies: [{ id: 'example/rating', version: '^1.0.0' }],
      });
      expect(createLocalConfig({ components: [base, dependent] }).components).toHaveLength(2);

      const wrongVersion = defineLocalComponent({
        ...base,
        id: 'example/wrong',
        name: 'wrong',
        dependencies: [{ id: 'example/rating', version: '^2.0.0' }],
      });
      expect(() => createLocalConfig({ components: [base, wrongVersion] })).toThrow(/requires "example\/rating"/);

      const builtinDependency = defineLocalComponent({
        ...base,
        id: 'example/builtin-dependency',
        name: 'builtin-dependency',
        dependencies: [{ id: 'rhemlet/number', version: '>=0.6.0' }],
      });
      expect(createLocalConfig({ components: [builtinDependency] })).toBeTruthy();

      const compatibleKernel = defineLocalComponent({
        ...base,
        id: 'example/kernel',
        name: 'kernel',
        requires: { kernel: '>=0.6.0 <1.0.0' },
      });
      expect(createLocalConfig({ components: [compatibleKernel] }).key).toMatch(/^rhm-/);

      const futureKernel = defineLocalComponent({
        ...base,
        id: 'example/future',
        name: 'future',
        requires: { kernel: '^1.0.0' },
      });
      expect(() => createLocalConfig({ components: [futureKernel] })).toThrow(/kernel/);
      expect(() => defineLocalComponent({ ...base, requires: { kernel: '*' } })).toThrow(/kernel version range/);
    });

    it('exposes the frozen default preset descriptor', () => {
      expect(defaultPreset).toMatchObject({ id: 'rhemlet/default', version: '0.7.0' });
      expect(defaultPreset.components).toHaveLength(49);
      expect(Object.isFrozen(defaultPreset.components)).toBe(true);
      expect(Object.isFrozen(defaultPreset)).toBe(true);
    });
  });

  describe('SDK configuration', () => {
    it('defaults to the default preset and freezes the snapshot', () => {
      const config = createLocalConfig({ components: [ratingDefinition()] });
      expect(config.protocol).toBe('rhemlet-config/v2');
      expect(config.presets).toMatchObject([{ id: 'rhemlet/default', version: '0.7.0' }]);
      expect(config.presets[0].digest).toMatch(/^rhm-/);
      expect(config.themes).toEqual([]);
      expect(config.key).toMatch(/^rhm-[0-9a-f]{16}$/);
      expect(Object.isFrozen(config)).toBe(true);
      expect(Object.isFrozen(config.components)).toBe(true);
      expect(Object.isFrozen(config.components[0])).toBe(true);
    });

    it('rejects duplicate and reserved component names', () => {
      const rating = ratingDefinition();
      expect(() => createLocalConfig({ components: [rating, rating] })).toThrow(/declared more than once/);
      const duplicateName = defineLocalComponent({ ...rating, id: 'example/other' });
      expect(() => createLocalConfig({ components: [rating, duplicateName] })).toThrow(/name/);
      const builtin = defineLocalComponent({ ...rating, id: 'example/number', name: 'number' });
      expect(() => createLocalConfig({ components: [builtin] })).toThrow(/conflicts with a built-in/);
    });

    it('rejects unsupported preset selections', () => {
      expect(() => createLocalConfig({ presets: ['example/custom'] })).toThrow(/unsupported preset/);
      expect(() => createLocalConfig({ presets: [{ id: 'rhemlet/default', version: '9.9.9' }] })).toThrow(/version/);
      expect(createLocalConfig({ presets: ['default'] }).presets[0].id).toBe('rhemlet/default');
    });

    it('rejects missing component dependencies and cycles', () => {
      const rating = ratingDefinition();
      const dependent = defineLocalComponent({
        ...rating,
        id: 'example/dependent',
        name: 'dependent',
        dependencies: [{ id: 'example/missing' }],
      });
      expect(() => createLocalConfig({ components: [dependent] })).toThrow(/missing component/);
      const first = defineLocalComponent({
        ...rating, id: 'example/first', name: 'first', dependencies: [{ id: 'example/second' }],
      });
      const second = defineLocalComponent({
        ...rating, id: 'example/second', name: 'second', dependencies: [{ id: 'example/first' }],
      });
      expect(() => createLocalConfig({ components: [first, second] })).toThrow(/cycle/);
    });

    it('recomputes the key on read and ignores a supplied stale key', () => {
      const config = createLocalConfig({ components: [ratingDefinition()] });
      const snapshot = structuredClone(config);
      expect(snapshot.key).toBe(config.key);
      const tampered = { ...snapshot, key: 'rmd-0000000000000000' };
      expect(readLocalConfig(tampered).key).toBe(config.key);
      const changed = createLocalConfig({
        components: [defineLocalComponent({ ...ratingDefinition(), version: '1.0.1' })],
      });
      expect(changed.key).not.toBe(config.key);
      expect(localConfigKey(tampered)).toBe(config.key);
    });

    it('rejects an invalid worker snapshot', () => {
      expect(() => readLocalConfig({ protocol: 'rhemlet-config/v1', presets: ['default'], components: 'nope', themes: [] }))
        .toThrow(/components/);
      expect(() => readLocalConfig({ protocol: 'nope', presets: ['default'], components: [], themes: [] }))
        .toThrow(/protocol/);
    });

    it('validates theme packages structurally', () => {
      const theme = {
        id: 'example/paper',
        name: 'paper',
        version: '1.0.0',
        protocol: 'rhemlet-theme-1',
        colorSchemes: ['light', 'dark'],
        css: [{ id: 'tokens', css: '[data-rhm-theme="paper"] { --accent: green; }' }],
      };
      const config = createLocalConfig({ themes: [theme as never] });
      expect(config.themes).toHaveLength(1);
      expect(Object.isFrozen(config.themes[0])).toBe(true);
      expect(() => createLocalConfig({ themes: [{ ...theme, name: 'default' } as never] })).toThrow(/reserved/);
      expect(() => createLocalConfig({ themes: [{ ...theme, colorSchemes: ['light'] } as never] })).toThrow(/light.*dark|both/);
    });

    it('revalidates themes through the theme scoper', () => {
      const raw = {
        id: 'example/paper',
        name: 'paper',
        version: '1.0.0',
        protocol: 'rhemlet-theme-1',
        colorSchemes: ['light', 'dark'],
        css: [{ id: 'paper.css', css: '.card { color: red; }' }],
      };
      const config = createLocalConfig({ themes: [raw as never] });
      expect(config.themes[0].css[0].css).toContain('[data-rhm-theme="paper"] .card');
      expect(() => createLocalConfig({
        themes: [{ ...raw, css: [{ id: 'paper.css', css: ':root { --ink: black; }' }] } as never],
      })).toThrow(/host document/);
      expect(() => createLocalConfig({
        themes: [{ ...raw, css: [{ id: 'paper.css', css: '.a { background: url(https://example.com/x) }' }] } as never],
      })).toThrow(/data:/);
    });

    it('keeps themes and editor copy out of the configuration key', () => {
      const rating = ratingDefinition();
      const first = defineLocalTheme({
        id: 'example/paper',
        name: 'paper',
        version: '1.0.0',
        css: [{ id: 'paper.css', css: '[data-rhm-theme="paper"] { --accent: green; }' }],
      });
      const second = defineLocalTheme({
        id: 'example/paper',
        name: 'paper',
        version: '1.0.0',
        css: [{ id: 'paper.css', css: '[data-rhm-theme="paper"] { --accent: blue; }' }],
      });
      const plain = createLocalConfig({ components: [rating] });
      const themed = createLocalConfig({ components: [rating], themes: [first] });
      const restyled = createLocalConfig({ components: [rating], themes: [second] });
      expect(themed.key).toBe(plain.key);
      expect(restyled.key).toBe(plain.key);

      const decorated = createLocalConfig({
        components: [defineLocalComponent({
          ...rating,
          authoring: { title: { en: 'Rating' }, insertText: '<rating bind="score" label="x">' },
        })],
      });
      expect(decorated.key).toBe(plain.key);

      const changed = createLocalConfig({
        components: [defineLocalComponent({
          ...rating,
          props: { ...rating.props, max: { ...rating.props.max, default: 4 } },
        })],
      });
      expect(changed.key).not.toBe(plain.key);

      const capabilityChanged = createLocalConfig({
        components: [defineLocalComponent({
          ...rating,
          capabilities: { ...rating.capabilities, offline: false },
        })],
      });
      expect(capabilityChanged.key).not.toBe(plain.key);

      const bindingChanged = createLocalConfig({
        components: [defineLocalComponent({
          ...rating,
          bindings: {
            value: {
              ...rating.bindings!.value,
              constraints: { ...rating.bindings!.value.constraints!, step: { literal: 2 } },
            },
          },
        })],
      });
      expect(bindingChanged.key).not.toBe(plain.key);
    });
  });

  describe('SDK prop normalization', () => {
    it('preserves positive numeric enum alternatives as strings', () => {
      const definition = defineLocalComponent({
        ...propsDefinition(),
        props: { size: { kind: 'enum', enum: ['lg'], allowPositiveNumber: true, default: '20' } },
      });
      expect(resolveLocalComponentProps(definition, {}, propRuntime).size).toBe('20');
      expect(resolveLocalComponentProps(definition, { size: 'lg' }, propRuntime).size).toBe('lg');
      expect(resolveLocalComponentProps(definition, { size: '20.5' }, propRuntime).size).toBe('20.5');
      expect(() => resolveLocalComponentProps(definition, { size: '20px' }, propRuntime)).toThrow(/positive number/);
    });

    it('fills defaults and reports missing optional props as null', () => {
      const definition = propsDefinition();
      const props = resolveLocalComponentProps(definition, { label: 'Rate' }, propRuntime);
      expect(props).toEqual({
        label: 'Rate',
        max: 5,
        zero: 5,
        empty: 'fallback',
        flag: false,
        mode: 'a',
        note: null,
        frozen: null,
      });
      expect(Object.isFrozen(props)).toBe(true);
    });

    it('keeps explicit 0, false and empty strings instead of defaults', () => {
      const definition = propsDefinition();
      const props = resolveLocalComponentProps(
        definition,
        { label: '', zero: '0', empty: '', flag: 'false', mode: 'b' },
        propRuntime,
      );
      expect(props.zero).toBe(0);
      expect(props.empty).toBe('');
      expect(props.flag).toBe(false);
      expect(props.mode).toBe('b');
    });

    it('accepts one full typed interpolation and mixed text for strings', () => {
      const definition = propsDefinition();
      expect(resolveLocalComponentProps(definition, { label: '{{ "hi" }}' }, propRuntime).label).toBe('hi');
      expect(resolveLocalComponentProps(definition, { label: 'pre {{ "hi" }} post' }, propRuntime).label).toBe('pre hi post');
      expect(resolveLocalComponentProps(definition, { label: 'x', max: '{{ 2 + 3 }}' }, propRuntime).max).toBe(5);
      expect(resolveLocalComponentProps(definition, { label: 'x', flag: '{{ true }}' }, propRuntime).flag).toBe(true);
    });

    it('throws descriptively for missing required, invalid and out-of-range values', () => {
      const definition = propsDefinition();
      expect(() => resolveLocalComponentProps(definition, {}, propRuntime)).toThrow(/required/);
      expect(() => resolveLocalComponentProps(definition, { label: 'x', max: 'abc' }, propRuntime)).toThrow(/number/);
      expect(() => resolveLocalComponentProps(definition, { label: 'x', max: '2.5' }, propRuntime)).toThrow(/integer/);
      expect(() => resolveLocalComponentProps(definition, { label: 'x', max: '11' }, propRuntime)).toThrow(/at most 10/);
      expect(() => resolveLocalComponentProps(definition, { label: 'x', mode: 'c' }, propRuntime)).toThrow(/one of/);
      expect(() => resolveLocalComponentProps(definition, { label: 'x', frozen: '{{ "y" }}' }, propRuntime)).toThrow(/static/);
      expect(() => resolveLocalComponentProps(definition, { label: 'x', max: '1 {{ 2 }}' }, propRuntime)).toThrow(/number literal/);
      expect(() => resolveLocalComponentProps(definition, { label: 'x', unknown: 'y' }, propRuntime)).toThrow(/does not declare/);
    });
  });

  describe('SDK binding constraints', () => {
    it('resolves literal bounds and prop references from attributes or defaults', () => {
      const definition = ratingDefinition();
      expect(resolveLocalComponentBindingConstraints(definition, {})).toEqual({ min: 0, max: 5, step: 1 });
      expect(resolveLocalComponentBindingConstraints(definition, { max: '8' })).toEqual({ min: 0, max: 8, step: 1 });
      expect(resolveLocalComponentBindingConstraints(definition, { max: '{{ 2 + 3 }}' })).toEqual({ min: 0, step: 1 });
    });

    it('lowers literal constraints to the host binding shape', () => {
      const definition = ratingDefinition();
      expect(localComponentHostBinding(definition)).toEqual({ kind: 'number', initialRule: 'nearest-zero', min: 0, step: 1 });
    });
  });

  describe('SDK contract edges across consumers', () => {
    const edgeManifest = {
      id: 'test/value',
      name: 'sdk-value',
      version: '1.0.0',
      protocol: PROTOCOL,
      form: 'leaf',
      props: { amount: { kind: 'number', default: 2 } },
      capabilities: { ...ALL_CAPABILITIES },
    } as const;

    it('applies a declared default before enforcing required props', () => {
      const definition = defineLocalComponent({ ...edgeManifest, props: { amount: { kind: 'number', required: true, default: 2 } } });
      const compiled = compileLocal('<sdk-value>', { config: createLocalConfig({ components: [definition] }) });
      expect(compiled.ok).toBe(true);
      if (!compiled.ok) return;
      const runtime = createLocalRuntime(compiled.document);
      try {
        expect(resolveLocalComponentProps(definition, {}, runtime).amount).toBe(2);
      } finally {
        runtime.dispose();
      }
    });

    it('invalidates compile semantics when dynamic expressions become forbidden', () => {
      const permissive = defineLocalComponent(edgeManifest);
      const restricted = defineLocalComponent({ ...edgeManifest, props: { amount: { ...edgeManifest.props.amount, dynamic: false } } });
      expect(localComponentDigest(restricted)).not.toBe(localComponentDigest(permissive));
      const source = '<sdk-value amount="{{ 2 }}">';
      expect(compileLocal(source, { config: createLocalConfig({ components: [permissive] }) }).ok).toBe(true);
      expect(compileLocal(source, { config: createLocalConfig({ components: [restricted] }) }).ok).toBe(false);
    });

    it('does not cache mutable caller manifests by object identity', () => {
      const raw = structuredClone(defineLocalComponent(edgeManifest));
      const before = localComponentDigest(raw);
      (raw.props.amount as { default: number }).default = 4;
      expect(localComponentDigest(raw)).not.toBe(before);
    });

    it('compares numeric prereleases and requires explicit prerelease compatibility', () => {
      expect(isLocalVersion('1.0.0-beta.1')).toBe(true);
      expect(isLocalVersion('1.0.0-beta.01')).toBe(false);
      expect(localVersionSatisfies('1.0.0-beta.2', '>=1.0.0-beta.1 <1.0.0')).toBe(true);
      expect(localVersionSatisfies('1.1.0-beta.1', '^1.0.0')).toBe(false);
      expect(localVersionSatisfies('0.6.2', '^0.6.1')).toBe(true);
      expect(localVersionSatisfies('0.7.0', '^0.6.1')).toBe(false);
    });

    it('rejects writes when a dynamic binding-bound prop violates its own schema', () => {
      const definition = defineLocalComponent({
        ...edgeManifest,
        props: { bound: { kind: 'number', dynamic: true, min: 0, max: 10, integer: true } },
        bindings: {
          value: {
            kind: 'number',
            family: 'number',
            bind: 'bind',
            initial: 'initial',
            initialRule: 'nearest-zero',
            constraints: { min: { literal: 0 }, max: { prop: 'bound' }, step: { literal: 1 } },
          },
        },
      });
      const result = compileLocal(
        '<number bind="limit" label="Limit" min="0" max="20" step="0.5" initial="5">\n<sdk-value bind="score" bound="{{ limit }}">',
        { config: createLocalConfig({ components: [definition] }) },
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const runtime = createLocalRuntime(result.document);
      try {
        expect(runtime.setParameter('score', 4)).toEqual([]);
        expect(runtime.setParameter('limit', 11)).toEqual([]);
        expect(runtime.setParameter('score', 8).length).toBeGreaterThan(0);
        expect(runtime.getParameter('score')).toBe(4);
        expect(runtime.setParameter('limit', 5.5)).toEqual([]);
        expect(runtime.setParameter('score', 5).length).toBeGreaterThan(0);
      } finally {
        runtime.dispose();
      }
    });
  });
});

describe('SDK compile integration, worker, and scheduler', () => {
  function hintDefinition() {
    return defineLocalComponent({
      id: 'example/hint',
      name: 'hint',
      version: '1.0.0',
      protocol: PROTOCOL,
      form: 'container',
      props: { title: { kind: 'string' } },
      children: { kind: 'markdown', required: true },
      capabilities: { ...ALL_CAPABILITIES },
    });
  }

  function stepperDefinition() {
    return defineLocalComponent({
      id: 'example/stepper',
      name: 'stepper',
      version: '1.0.0',
      protocol: PROTOCOL,
      form: 'leaf',
      props: {
        label: { kind: 'string', required: true },
        max: { kind: 'number', dynamic: true, default: 5, min: 1, max: 10, integer: true },
        step: { kind: 'number', dynamic: true, default: 1, min: 1, max: 10, integer: true },
      },
      bindings: {
        value: {
          kind: 'number',
          family: 'number',
          bind: 'bind',
          initial: 'initial',
          initialRule: 'nearest-zero',
          constraints: { min: { literal: 0 }, max: { prop: 'max' }, step: { prop: 'step' } },
        },
      },
      capabilities: { ...ALL_CAPABILITIES },
    });
  }

  const configFor = (...definitions: LocalComponentDefinition[]): LocalConfig =>
    createLocalConfig({ components: definitions });

  describe('SDK compile integration', () => {
    it('compiles a configured component and records the used requirement', () => {
      const definition = ratingDefinition();
      const config = configFor(definition);
      const result = compileLocal('<rating bind="score" label="Rate" initial="3">', { config });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const node = flattenNodes(result.document.nodes).find((item) => item.type === 'hostComponent');
      expect(node?.name).toBe('rating');
      expect(node?.hostForm).toBe('leaf');
      expect(result.document.bindings.score).toMatchObject({ type: 'number', initial: 3, min: 0, max: 5, step: 1 });
      expect(result.document.extensions).toEqual({
        protocol: 'rhemlet-extensions/v1',
        components: [{
          id: 'example/rating',
          name: 'rating',
          version: '1.0.0',
          digest: localComponentDigest(definition),
        }],
      });
    });

    it('does not list configured components the document never uses', () => {
      const result = compileLocal('plain text', { config: configFor(ratingDefinition()) });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.document.extensions).toBeUndefined();
    });

    it('never attaches requirements for legacy host components', () => {
      const result = compileLocal('<host-widget kind="a"/>', {
        hostComponents: [{ name: 'host-widget', form: 'leaf', props: { kind: { kind: 'string' } } }],
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.document.extensions).toBeUndefined();
    });

    it('rejects config combined with hostComponents', () => {
      const result = compileLocal('x', {
        config: configFor(ratingDefinition()),
        hostComponents: [{ name: 'host-widget', form: 'leaf', props: {} }],
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.diagnostics[0].code).toBe('local.options.invalid');
      expect(result.diagnostics[0].message).toMatch(/cannot be combined/);
    });

    it('rejects a tampered config with a descriptive option diagnostic', () => {
      const config = {
        ...configFor(ratingDefinition()),
        protocol: 'rhemlet-config/v2',
        assembly: undefined,
      } as unknown as LocalConfig;
      const result = compileLocal('x', { config });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.diagnostics[0].code).toBe('local.options.invalid');
      expect(result.diagnostics[0].message).toMatch(/config/);
    });

    it('enforces typed number widths for literal attributes', () => {
      const config = configFor(ratingDefinition());
      const tooLarge = compileLocal('<rating bind="score" label="Rate" max="11">', { config });
      expect(tooLarge.ok).toBe(false);
      if (!tooLarge.ok) expect(tooLarge.diagnostics.some((item) => item.code === 'local.host.attribute')).toBe(true);
      const fractional = compileLocal('<rating bind="score" label="Rate" max="2.5">', { config });
      expect(fractional.ok).toBe(false);
      if (!fractional.ok) expect(fractional.diagnostics.some((item) => item.code === 'local.host.attribute')).toBe(true);
    });

    it('enforces required body content for SDK containers', () => {
      const config = configFor(ratingDefinition(), hintDefinition());
      const empty = compileLocal('<hint title="Tips"></hint>', { config });
      expect(empty.ok).toBe(false);
      if (!empty.ok) expect(empty.diagnostics.some((item) => item.code === 'local.host.structure')).toBe(true);
      const filled = compileLocal('<hint title="Tips">**Body**</hint>', { config });
      expect(filled.ok).toBe(true);
      if (filled.ok) expect(filled.document.extensions?.components.map((item) => item.name)).toEqual(['hint']);
    });

    it('shares a scalar binding with a built-in control using prop-referenced bounds', () => {
      const config = configFor(ratingDefinition());
      const shared = compileLocal(
        '<number bind="score" label="Score" min="0" max="5" initial="3">\n\n<rating bind="score" label="Rate" max="5">',
        { config },
      );
      expect(shared.ok).toBe(true);
      if (shared.ok) expect(shared.document.bindings.score).toMatchObject({ min: 0, max: 5, step: 1, initial: 3 });
      const mismatch = compileLocal(
        '<number bind="score" label="Score" min="0" max="5" initial="3">\n\n<rating bind="score" label="Rate" max="4">',
        { config },
      );
      expect(mismatch.ok).toBe(false);
      if (!mismatch.ok) expect(mismatch.diagnostics.some((item) => item.code === 'local.binding.constraint')).toBe(true);
    });

    it('registers dynamic prop bounds so runtime writes follow the current expression', () => {
      const config = configFor(ratingDefinition());
      const result = compileLocal(
        '<number bind="limit" label="Limit" min="1" max="10" initial="5">\n\n<rating bind="score" label="Rate" max="{{ limit }}">',
        { config },
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const rating = flattenNodes(result.document.nodes).find((node) => node.name === 'rating');
      expect(rating).toBeDefined();
      expect(result.document.dynamicConstraints?.[rating!.id]?.max?.source).toBe('limit');

      const runtime = createLocalRuntime(result.document);
      try {
        expect(runtime.setParameter('score', 5)).toEqual([]);
        expect(runtime.setParameter('score', 6).length).toBeGreaterThan(0);
        expect(runtime.setParameter('score', 5)).toEqual([]);
        expect(runtime.setParameter('limit', 8)).toEqual([]);
        expect(runtime.setParameter('score', 8)).toEqual([]);
        expect(runtime.setParameter('score', 9).length).toBeGreaterThan(0);
        expect(runtime.getParameter('score')).toBe(8);
      } finally {
        runtime.dispose();
      }
    });

    it('shares identical dynamic bounds with a built-in and rejects divergent ones', () => {
      const config = configFor(ratingDefinition());
      const identical = compileLocal(
        '<number bind="limit" label="Limit" min="1" max="10" initial="5">\n\n<number bind="score" label="Score" min="0" max="{{ limit }}" initial="5">\n\n<rating bind="score" label="Rate" max="{{ limit }}">',
        { config },
      );
      expect(identical.ok).toBe(true);
      if (identical.ok) {
        const runtime = createLocalRuntime(identical.document);
        try {
          expect(runtime.setParameter('score', 5)).toEqual([]);
          expect(runtime.setParameter('score', 6).length).toBeGreaterThan(0);
        } finally {
          runtime.dispose();
        }
      }
      const divergent = compileLocal(
        '<number bind="limit" label="Limit" min="1" max="10" initial="5">\n\n<number bind="score" label="Score" min="0" max="{{ limit }}" initial="5">\n\n<rating bind="score" label="Rate" max="{{ limit + 1 }}">',
        { config },
      );
      expect(divergent.ok).toBe(false);
      if (!divergent.ok) expect(divergent.diagnostics.some((item) => item.code === 'local.binding.constraint')).toBe(true);
    });

    it('accepts a static step prop and rejects a dynamic one', () => {
      const config = createLocalConfig({ components: [stepperDefinition()] });
      const staticStep = compileLocal('<stepper bind="score" label="Step" step="2">', { config });
      expect(staticStep.ok).toBe(true);
      if (staticStep.ok) expect(staticStep.document.bindings.score.step).toBe(2);
      const dynamicStep = compileLocal('<stepper bind="score" label="Step" step="{{ 2 }}">', { config });
      expect(dynamicStep.ok).toBe(false);
      if (!dynamicStep.ok) expect(dynamicStep.diagnostics.some((item) => item.code === 'local.host.attribute')).toBe(true);
    });

    it('keys compile options by the semantic config digest', () => {
      const first: LocalCompileOptions = { config: configFor(ratingDefinition()) };
      const second: LocalCompileOptions = { config: configFor(ratingDefinition('1.0.1')) };
      expect(localCompileOptionsKey(first)).not.toBe(localCompileOptionsKey(second));
      expect(localCompileOptionsKey(first)).toContain((first.config as LocalConfig).key);
    });
  });

  describe('SDK compile worker', () => {
    it('compiles a config request and returns extension requirements', () => {
      const scope = createWorkerScope();
      startLocalCompileWorker(scope);
      const config = configFor(ratingDefinition());
      scope.onmessage!(requestEvent({
        id: 1,
        source: '<rating bind="score" label="Rate">',
        options: { config },
      }));
      expect(scope.messages).toHaveLength(1);
      const response = scope.messages[0];
      expect(response.ok).toBe(true);
      if (!response.ok || !response.result.ok) return;
      expect(response.result.document.extensions?.components[0].id).toBe('example/rating');
    });
  });

  describe('SDK compile scheduler', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('posts a structured-clone-safe config snapshot with the same key', () => {
      const worker = new FakeWorker();
      const scheduler = new LocalCompileScheduler({ createWorker: () => worker, onResult: () => {} });
      const config = configFor(ratingDefinition());
      try {
        scheduler.schedule('<rating bind="score" label="Rate">', { config });
        vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
        expect(worker.messages).toHaveLength(1);
        const sent = worker.messages[0].options?.config;
        expect(sent?.key).toBe(config.key);
        expect(structuredClone(sent)).toEqual(sent);
      } finally {
        scheduler.dispose();
      }
    });

    it('invalidates an in-flight result when only the config changes', () => {
      const worker = new FakeWorker();
      const first = configFor(ratingDefinition());
      const second = configFor(ratingDefinition('1.0.1'));
      const scheduler = new LocalCompileScheduler({ createWorker: () => worker, onResult: () => {} });
      try {
        scheduler.schedule('plain', { config: first });
        vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
        expect(worker.messages).toHaveLength(1);
        scheduler.schedule('plain', { config: second });
        vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
        expect(worker.messages).toHaveLength(1);
      } finally {
        scheduler.dispose();
      }
    });
  });
});

describe('SDK portable exports', () => {
  const component = defineLocalComponent({
    id: 'test/note',
    name: 'sdk-note',
    version: '1.0.0',
    protocol: PROTOCOL,
    form: 'container',
    props: { title: { kind: 'string', default: 'Note' } },
    children: { kind: 'markdown' },
    capabilities: { ...ALL_CAPABILITIES },
  });
  const theme = defineLocalTheme({
    id: 'test/paper',
    name: 'paper',
    version: '1.0.0',
    protocol: 'rhemlet-theme-1',
    colorSchemes: ['light', 'dark'],
    css: [{ id: 'paper.css', css: '[data-rhm-theme="paper"] { --accent: green; }' }],
  });
  const config = createLocalConfig({ components: [component], themes: [theme] });
  const source = '<theme name="paper">\n\n<sdk-note>**Hello**</sdk-note>';

  function exportDoc(): LocalDocument {
    const result = compileLocal(source, { config });
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    return result.document;
  }

  it('preserves both legacy schemas and the new frozen configuration across payload normalization', () => {
    const legacy = [{ name: 'legacy-note', form: 'leaf' as const, props: {} }];
    expect(portableCompileOptions({ hostComponents: legacy })?.hostComponents).toEqual(legacy);
    const doc = exportDoc();
    const runtime = createLocalRuntime(doc);
    try {
      const parsed = parseMountPayload({
        version: 1,
        target: 'doc',
        source,
        state: exportLocalState(runtime),
        compileOptions: { config },
        extensions: doc.extensions,
      });
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.payload.compileOptions?.config?.key).toBe(config.key);
        expect(parsed.payload.extensions).toEqual(doc.extensions);
      }
    } finally {
      runtime.dispose();
    }
  });

  it('checks required component identity, version, digest and duplicate entries', () => {
    const requirements = exportDoc().extensions!;
    expect(validateLocalExtensionRequirements(requirements, config)).toEqual([]);
    expect(validateLocalExtensionRequirements(requirements, createLocalConfig())).not.toEqual([]);
    const altered = createLocalConfig({ components: [{ ...component, version: '2.0.0' }] });
    expect(validateLocalExtensionRequirements(requirements, altered)).not.toEqual([]);
    expect(validateLocalExtensionRequirements({ ...requirements, components: [...requirements.components, ...requirements.components] }, config)).not.toEqual([]);
    expect(validateLocalExtensionRequirements({ ...requirements, components: [{ ...requirements.components[0], digest: 'forged' }] }, config)).not.toEqual([]);
  });

  it('requires capabilities, the matching standalone bundle and all declared resources', () => {
    const doc = exportDoc();
    expect(createLocalExportPlan({ document: doc, config, target: 'offline' }).ok).toBe(false);
    const bundle = defineLocalStandaloneBundle('window.sdkReady = true;', config);
    expect(createLocalExportPlan({ document: doc, config, target: 'offline', bundle }).ok).toBe(true);
    const emptyBundle = defineLocalStandaloneBundle('window.sdkReady = true;', createLocalConfig());
    expect(createLocalExportPlan({ document: doc, config, target: 'offline', bundle: emptyBundle }).ok).toBe(false);
    expect(createLocalExportPlan({ document: doc, config, target: 'static', requiredResources: ['missing.css'] }).diagnostics.map((item) => item.code)).toContain('local.extension.resource-missing');
    const noStatic = defineLocalComponent({ ...component, capabilities: { interactive: true, static: false, ssr: false, offline: false } });
    const restrictedConfig = createLocalConfig({ components: [noStatic], themes: [theme] });
    const result = compileLocal(source, { config: restrictedConfig });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(createLocalExportPlan({ document: result.document, config: restrictedConfig, target: 'static' }).diagnostics.map((item) => item.code))
        .toContain('local.extension.export-capability');
    }
  });

  it('collects theme CSS once, preserves order and rejects network or conflicting resources', () => {
    const doc = exportDoc();
    const plan = createLocalExportPlan({
      document: doc,
      config,
      target: 'static',
      resources: [{ id: 'first.css', css: '.first { color: red; }' }, ...theme.css],
    });
    expect(plan.ok).toBe(true);
    expect(plan.resources.map((item) => item.id)).toEqual(['first.css', 'paper.css']);
    expect(plan.css.startsWith(`${LOCAL_STYLE_LAYER_ORDER}\n`)).toBe(true);
    expect(createLocalExportPlan({ document: doc, config, target: 'static', resources: [{ id: 'remote', css: '.a{background:url(https://example.com/x)}' }] }).ok).toBe(false);
    expect(createLocalExportPlan({ document: doc, config, target: 'static', resources: [{ id: 'paper.css', css: '.different{}' }] }).ok).toBe(false);
  });

  it('exports matching requirements and CSS in both interactive and static output', () => {
    const doc = exportDoc();
    const runtime = createLocalRuntime(doc);
    try {
      const options = {
        document: doc,
        config,
        source,
        state: exportLocalState(runtime),
        staticMarkup: '<article>Hello</article>',
        css: 'article{display:block}',
        title: 'SDK',
      };
      const htmlOut = createLocalShareableHtml({ ...options, mode: 'interactive', bundle: defineLocalStandaloneBundle('window.sdkReady=true;', config) });
      expect(htmlOut).toContain(localComponentDigest(component));
      expect(htmlOut).toContain('test/note');
      expect(htmlOut).toContain('--accent: green');
      const staticHtml = createLocalShareableHtml({ ...options, mode: 'static' });
      expect(staticHtml).toContain('rhemlet-extensions');
      expect(staticHtml).not.toContain('window.sdkReady');
      expect(() => createLocalShareableHtml({ ...options, mode: 'static', staticMarkup: '<span data-rhm-extension-error="true">broken</span>' })).toThrow();
    } finally {
      runtime.dispose();
    }
  });

  it('validates public and private values together in the default interactive mode', () => {
    const macroSource = [
      '<!-- rhemlet: local-draft-4 + macros -->',
      '<use macro="entry" bind-value="amount">',
      '<macro name="entry" outputs="value">',
      '<number label="Limit" bind="cap" initial="4">',
      '<number label="Amount" bind="value" initial="2" max="{{ cap }}">',
      '</macro>',
    ].join('\n');
    const compiled = compileLocal(macroSource, { config });
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
    const runtime = createLocalRuntime(compiled.document);
    try {
      const limit = compiled.document.nodes.find((node) => node.attrs?.label === 'Limit')!;
      expect(runtime.set(limit, 10)).toEqual([]);
      expect(runtime.setParameter('amount', 8)).toEqual([]);
      const macroState = captureLocalMacroState(runtime);
      const options = {
        document: compiled.document,
        config,
        source: macroSource,
        state: exportLocalState(runtime),
        macroState,
        staticMarkup: '<article>Amount 8</article>',
        title: 'Entry',
        css: '',
        bundle: defineLocalStandaloneBundle('void 0;', config),
      };
      expect(createLocalShareableHtml(options)).toContain(macroState.sourceDigest);
    } finally {
      runtime.dispose();
    }
  });

  it('uses host values to validate a rendered static export without embedding the external domain', () => {
    const externalSource = [
      '<external name="subjects" type="string-array">',
      '<select bind="subject" label="Subject" options="{{ subjects }}"></select>',
    ].join('\n');
    const exportConfig = createLocalConfig();
    const compiled = compileLocal(externalSource, { config: exportConfig });
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
    const externalValues = { subjects: ['UnselectedDomainMember', 'Physics'] };
    const runtime = createLocalRuntime(compiled.document, { externalValues });
    try {
      expect(runtime.setParameter('subject', 'Physics')).toEqual([]);
      const rendered = renderLocalStaticDocument({ document: compiled.document, runtime });
      if (!rendered.ok) throw new Error(JSON.stringify(rendered.diagnostics));
      const options = {
        document: compiled.document,
        config: exportConfig,
        source: externalSource,
        state: exportLocalState(runtime),
        externalValues,
        staticMarkup: rendered.markup,
        title: 'Subjects',
        css: '',
      };
      const htmlOut = createLocalShareableHtml({ ...options, mode: 'static' });
      expect(htmlOut).toContain('Physics');
      expect(htmlOut).not.toContain('UnselectedDomainMember');
      expect(() => createLocalShareableHtml({ ...options, mode: 'static', externalValues: { subjects: ['Chemistry'] } }))
        .toThrow(/local.runtime.value/);
      expect(() => createLocalShareableHtml({ ...options, bundle: defineLocalStandaloneBundle('void 0;', exportConfig) }))
        .toThrow(/local.runtime.value/);
    } finally {
      runtime.dispose();
    }
  });
});

describe('public component boundary', () => {
  const baseline = JSON.parse(readFileSync(new URL('./fixtures/sdk-phase2-baseline.json', import.meta.url), 'utf8'));
  const alias = (name: string) => `custom-${name}`;

  function externalCopy(definition: LocalComponentDefinition): LocalComponentDefinition {
    const structure = definition.structure;
    return defineLocalComponent({
      ...definition,
      name: alias(definition.name),
      id: `consumer/${definition.name}`,
      ...(structure ? {
        structure: {
          ...structure,
          ...(structure.parents ? { parents: structure.parents.map(alias) } : {}),
          ...(structure.child ? { child: alias(structure.child) } : {}),
          ...(structure.children ? { children: structure.children.map(alias) } : {}),
        },
      } : {}),
      ...(definition.rules ? {
        rules: definition.rules.map((rule) => {
          const copy = { ...rule } as Record<string, unknown>;
          for (const key of ['child', 'node', 'edge']) {
            if (typeof copy[key] === 'string') copy[key] = alias(copy[key] as string);
          }
          if (Array.isArray(copy.children)) copy.children = copy.children.map(alias);
          return copy as unknown as NonNullable<LocalComponentDefinition['rules']>[number];
        }),
      } : {}),
    });
  }

  it('keeps null binding values consistent with their declared type', () => {
    const definition = defineLocalComponent({
      id: 'consumer/null',
      name: 'null-value',
      version: '1.0.0',
      protocol: PROTOCOL,
      form: 'leaf',
      props: {},
      bindings: { value: { kind: 'null', family: 'text', bind: 'bind', initial: 'initial', initialRule: 'empty' } },
      capabilities: { ...ALL_CAPABILITIES },
    });
    const config = createLocalConfig({ components: [definition] });
    for (const initial of ['', ' initial="null"']) {
      const compiled = compileLocal(`<null-value bind="nothing"${initial}>`, { config });
      if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
      const runtime = createLocalRuntime(compiled.document);
      try {
        expect(runtime.getParameter('nothing')).toBeNull();
        expect(runtime.setParameter('nothing', 'wrong')).not.toEqual([]);
        expect(runtime.getParameter('nothing')).toBeNull();
        expect(runtime.setParameter('nothing', null)).toEqual([]);
      } finally {
        runtime.dispose();
      }
    }
    expect(compileLocal('<null-value initial="wrong">', { config }).ok).toBe(false);
  });

  it('round-trips numeric collections through the portable state format', () => {
    const definition = defineLocalComponent({
      id: 'consumer/series',
      name: 'numeric-series',
      version: '1.0.0',
      protocol: PROTOCOL,
      form: 'leaf',
      props: {},
      bindings: { value: { kind: 'number-array', family: 'collection', bind: 'bind', initial: 'initial', initialRule: 'empty-array', maxItems: { literal: 3 } } },
      capabilities: { ...ALL_CAPABILITIES },
    });
    const compiled = compileLocal('<numeric-series bind="samples" initial="[1,1]">', {
      config: createLocalConfig({ components: [definition] }),
    });
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
    const runtime = createLocalRuntime(compiled.document);
    try {
      expect(runtime.setParameter('samples', [3, 3])).toEqual([]);
      const file = exportLocalState(runtime);
      const parsed = parseLocalState(JSON.stringify(file));
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) throw new Error('Expected a portable numeric collection');
      runtime.setParameter('samples', [2]);
      expect(applyLocalState(runtime, parsed.file)).toEqual([]);
      expect(runtime.getParameter('samples')).toEqual([3, 3]);
      expect(parseLocalState({ ...file, parameters: { samples: [1, 'mixed'] } }).ok).toBe(false);
    } finally {
      runtime.dispose();
    }
  });

  it('constructs every default manifest with the public validator', () => {
    expect(defaultPreset.components).toHaveLength(49);
    for (const component of defaultPreset.components) {
      expect(defineLocalComponent(JSON.parse(JSON.stringify(component)))).toEqual(component);
    }
  });

  it('keeps builtin component modules on the public extension contract', () => {
    const directory = new URL('../src/components/', import.meta.url);
    for (const file of readdirSync(directory).filter((entry) => /\.[cm]?tsx?$/.test(entry))) {
      const source = readFileSync(new URL(file, directory), 'utf8');
      expect(source, `${file} imports a private local module`).not.toMatch(/from\s+['"]\.\.\/local\//);
      expect(source, `${file} reads the internal AST type`).not.toMatch(/\bLocalNode\b/);
      expect(source, `${file} accesses an internal runtime object`).not.toMatch(/\bruntime\.document\b/);
      expect(source, `${file} accesses an internal content helper`).not.toMatch(/\breadContentNode\b/);
    }
  });

  it('applies the same contracts to all external aliases across the compatibility corpus', () => {
    const definitions = defaultPreset.components.map(externalCopy);
    const config = createLocalConfig({ components: definitions });
    const names = new Set(defaultPreset.components.map((item) => item.name));
    for (const fixture of baseline.cases) {
      const edits: { start: number; end: number; text: string }[] = [];
      const visit = (nodes: ReturnType<typeof parseLocal>['nodes']) => {
        for (const node of nodes) {
          if (node.type === 'component' && node.name && names.has(node.name)) {
            edits.push({ start: node.range.start + 1, end: node.range.start + 1 + node.name.length, text: alias(node.name) });
            const closing = fixture.source.lastIndexOf(`</${node.name}`, node.range.end);
            if (closing > node.range.start && closing < node.range.end) {
              edits.push({ start: closing + 2, end: closing + 2 + node.name.length, text: alias(node.name) });
            }
          }
          if (node.children) visit(node.children);
        }
      };
      visit(parseLocal(fixture.source).nodes);
      let source = fixture.source;
      for (const edit of edits.sort((a, b) => b.start - a.start)) {
        source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
      }
      const compiled = compileLocal(source, { config });
      expect(compiled.ok, `${fixture.id}: ${JSON.stringify(compiled.diagnostics)}`).toBe(fixture.ok);
      expect(compiled.diagnostics.map((item) => item.code), fixture.id)
        .toEqual(fixture.diagnostics.map((item: { code: string }) => item.code));
      if (!compiled.ok) continue;
      const runtime = createLocalRuntime(compiled.document);
      try {
        expect(runtime.getParameters(), fixture.id).toEqual(fixture.initial);
        for (const action of fixture.actions ?? []) {
          expect(runtime.setParameter(action.bind, action.value).map((item) => item.code), fixture.id).toEqual(action.codes);
          expect(runtime.getParameters(), fixture.id).toEqual(action.state);
        }
      } finally {
        runtime.dispose();
      }
    }
  });

  it('preserves public rules through structured clone, result patches and incremental edits', () => {
    const config = createLocalConfig({ components: defaultPreset.components.map(externalCopy) });
    const source = '<custom-range-slider label="Range" bind-start="low" bind-end="high" min="0" max="10">\n\n'
      + '<custom-input label="Email" bind="mail" type="email">\n\nInitial paragraph';
    const original = compileLocal(source, { config: structuredClone(config) });
    const changed = compileLocal(source.replace('max="10"', 'max="12"'), { config });
    expect(original.ok).toBe(true);
    expect(changed.ok).toBe(true);
    const encoded = encodeLocalResultPatch(original, changed);
    expect(encoded).not.toBeNull();
    const patched = applyLocalResultPatch(structuredClone(original), structuredClone(encoded!));
    expect(patched).toEqual(changed);
    if (!patched?.ok) throw new Error('Expected successful patched compile result');
    const runtime = createLocalRuntime(patched.document);
    try {
      expect(runtime.setParameter('mail', 'invalid')).not.toEqual([]);
      const range = patched.document.nodes.find((node) => node.name === 'custom-range-slider')!;
      expect(runtime.setMany(range, { start: 9, end: 2 })).not.toEqual([]);
      expect(runtime.getParameter('low')).toBe(0);
      expect(runtime.getParameter('high')).toBe(12);
    } finally {
      runtime.dispose();
    }
    const session = createLocalCompileSession();
    session.compile(source, { config });
    session.prepare();
    const incremental = session.compile(source.replace('Initial paragraph', 'Edited paragraph'), { config });
    expect(incremental).toEqual(compileLocal(source.replace('Initial paragraph', 'Edited paragraph'), { config }));
  });

  it('resolves navigation for external anchor and jump contracts', () => {
    const config = createLocalConfig({ components: defaultPreset.components.map(externalCopy) });
    const compiled = compileLocal('<custom-anchor id="target">\n\n<custom-jump to="target">Go</custom-jump>', { config });
    expect(compiled.ok, JSON.stringify(compiled.diagnostics)).toBe(true);
    if (!compiled.ok) throw new Error('Expected a compiled navigation document');
    const anchors = createHeadingAnchors(compiled.document, 'consumer');
    expect(anchors.targetId('target')).toBe('consumer-target');
    expect(anchors.anchorIds.size).toBe(1);
    expect(anchors.htmlIds.size).toBe(0);
  });
});

describe('kernel attribute rules and compiler primitives', () => {
  function kernelManifest(input: Record<string, unknown>): LocalComponentDefinition {
    return defineLocalComponent({
      id: `example/${String(input.name)}`,
      version: '1.0.0',
      protocol: PROTOCOL,
      capabilities: { ...ALL_CAPABILITIES },
      ...input,
    } as unknown as LocalComponentDefinition);
  }

  const configWith = (...components: LocalComponentDefinition[]) => createLocalConfig({ components });

  function findByName(document: { nodes: LocalNode[] }, name: string): LocalNode[] {
    return flattenNodes(document.nodes).filter((node) => node.type !== 'text' && node.name === name);
  }

  describe('kernel attribute rule primitives', () => {
    it('applies numeric-range to any manifest, not just built-in tags', () => {
      const schema: KernelComponentSchema = {
        name: 'gauge',
        form: 'leaf',
        props: { min: { kind: 'number' }, max: { kind: 'number' }, step: { kind: 'number', default: 1 } },
        rules: [{ kind: 'numeric-range', min: 'min', max: 'max', step: 'step' }],
      };
      const issues = kernelAttributeIssues(
        schema,
        {
          min: { raw: '5', value: 5, dynamic: false, offset: 10 },
          max: { raw: '1', value: 1, dynamic: false, offset: 20 },
        },
        { start: 0, end: 30 },
      );
      expect(issues.map((issue) => issue.code)).toContain('local.constraint');
      expect(issues[0].key).toBe('local.constraint.number-min-max');
    });

    it('applies text-length and date-bounds ordering without tag names', () => {
      const text: KernelComponentSchema = {
        name: 'field',
        form: 'leaf',
        props: { 'min-length': { kind: 'number', default: 3 }, 'max-length': { kind: 'number' } },
        rules: [{ kind: 'text-length', min: 'min-length', max: 'max-length' }],
      };
      expect(kernelAttributeIssues(text, {
        'max-length': { raw: '2', value: 2, dynamic: false, offset: 4 },
      }, { start: 0, end: 9 })[0]?.key).toBe('local.constraint.length-order');

      const date: KernelComponentSchema = {
        name: 'day',
        form: 'leaf',
        props: { min: { kind: 'string', dynamic: true }, max: { kind: 'string', dynamic: true } },
        rules: [{ kind: 'date-bounds', min: 'min', max: 'max' }],
      };
      expect(kernelAttributeIssues(date, {
        min: { raw: '2024-05-02', value: '2024-05-02', dynamic: false, offset: 1 },
        max: { raw: '2024-05-01', value: '2024-05-01', dynamic: false, offset: 2 },
      }, { start: 0, end: 9 })[0]?.key).toBe('local.constraint.date-order');
    });

    it('derives defaults from initial rules and constraints', () => {
      expect(kernelDefaultInitial('min', { min: 4, max: 9, step: 1 }, [])).toEqual({ value: 4 });
      expect(kernelDefaultInitial('nearest-zero', { min: -3, max: 3, step: 1 }, [])).toEqual({ value: 0 });
      expect(kernelDefaultInitial('max-step', { min: 0, max: 10, step: 2 }, [])).toEqual({ value: 10 });
      expect(kernelDefaultInitial('duration', { min: 0, max: 45, step: 1 }, [])).toEqual({ value: 45 });
      expect(kernelDefaultInitial('first-option', undefined, ['a', 'b'])).toEqual({ value: 'a' });
    });

    it('treats only real calendar dates as valid', () => {
      expect(isKernelDate('')).toBe(true);
      expect(isKernelDate('2024-02-29')).toBe(true);
      expect(isKernelDate('2023-02-29')).toBe(false);
      expect(isKernelDate('2024-13-01')).toBe(false);
    });
  });

  describe('external components use the same compiler primitives', () => {
    it('rejects a numeric range through the public numeric-range rule', () => {
      const gauge = kernelManifest({
        name: 'gauge',
        form: 'leaf',
        props: { label: { kind: 'string' }, min: { kind: 'number' }, max: { kind: 'number' } },
        bindings: {
          value: {
            kind: 'number', family: 'number', bind: 'bind', initial: 'initial', initialRule: 'min',
            constraints: { min: { prop: 'min' }, max: { prop: 'max' }, step: { literal: 1 } },
          },
        },
        structure: { rule: 'none' },
        rules: [{ kind: 'numeric-range', min: 'min', max: 'max', step: 'step' }],
      });
      const result = compileLocal('<gauge bind="g" label="G" min="5" max="1">', { config: configWith(gauge) });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.diagnostics.some((item) => item.code === 'local.constraint')).toBe(true);
    });

    it('projects options and default initials through structure and options-body', () => {
      const picker = kernelManifest({
        name: 'picker',
        form: 'container',
        props: { label: { kind: 'string' } },
        bindings: { value: { kind: 'string', family: 'choice', bind: 'bind', initial: 'initial', initialRule: 'first-option' } },
        structure: { rule: 'options', child: 'option', valueAttribute: 'value' },
        rules: [{ kind: 'options-body', child: 'option', valueAttribute: 'value', unique: true, max: 8 }],
      });
      expect(compileLocal('<picker bind="p" label="P"></picker>', { config: configWith(picker) }).ok).toBe(false);

      const valid = compileLocal('<picker bind="p" label="P"><option value="a">A</option><option value="b">B</option></picker>', {
        config: configWith(picker),
      });
      expect(valid.ok).toBe(true);
      if (!valid.ok) return;
      const runtime = createLocalRuntime(valid.document);
      try {
        expect(runtime.getParameter('p')).toBe('a');
        expect(runtime.setParameter('p', 'b')).toEqual([]);
        expect(runtime.setParameter('p', 'missing').length).toBeGreaterThan(0);
      } finally {
        runtime.dispose();
      }
    });

    it('supports atomic multi-slot writes and ordered slot relations', () => {
      const range = kernelManifest({
        name: 'range',
        form: 'leaf',
        props: {
          label: { kind: 'string' },
          min: { kind: 'number', default: 0 },
          max: { kind: 'number', default: 100 },
          step: { kind: 'number', default: 1 },
        },
        bindings: {
          start: {
            kind: 'number', family: 'number', bind: 'bind-start', initial: 'initial-start',
            initialRule: 'min', exclusive: true,
            constraints: { min: { prop: 'min' }, max: { prop: 'max' }, step: { prop: 'step' } },
          },
          end: {
            kind: 'number', family: 'number', bind: 'bind-end', initial: 'initial-end',
            initialRule: 'max-step', exclusive: true,
            constraints: { min: { prop: 'min' }, max: { prop: 'max' }, step: { prop: 'step' } },
          },
        },
        slotRelations: [{ lower: 'start', upper: 'end' }],
        structure: { rule: 'none' },
        rules: [{ kind: 'numeric-range', min: 'min', max: 'max', step: 'step' }],
      });
      expect(compileLocal('<range label="R" initial-start="80" initial-end="20">', { config: configWith(range) }).ok).toBe(false);

      const valid = compileLocal('<range label="R">', { config: configWith(range) });
      expect(valid.ok).toBe(true);
      if (!valid.ok) return;
      const node = findByName(valid.document, 'range')[0];
      const runtime = createLocalRuntime(valid.document);
      try {
        expect(runtime.get(node, 'start')).toBe(0);
        expect(runtime.get(node, 'end')).toBe(100);
        expect(runtime.setMany(node, { start: 90, end: 10 }).length).toBeGreaterThan(0);
        expect(runtime.get(node, 'start')).toBe(0);
        expect(runtime.setMany(node, { start: 10, end: 90 })).toEqual([]);
        expect(runtime.get(node, 'start')).toBe(10);
        expect(runtime.get(node, 'end')).toBe(90);
      } finally {
        runtime.dispose();
      }
    });

    it('keeps custom bind attribute names working across runtime and retention', () => {
      const reading = kernelManifest({
        name: 'reading',
        form: 'leaf',
        props: { label: { kind: 'string' } },
        bindings: {
          value: {
            kind: 'number', family: 'number', bind: 'bind-value', initial: 'initial-value',
            initialRule: 'nearest-zero',
            constraints: { min: { literal: 0 }, max: { literal: 10 }, step: { literal: 1 } },
          },
        },
        structure: { rule: 'none' },
        rules: [{ kind: 'numeric-range', min: 'min', max: 'max' }],
      });
      const result = compileLocal('<reading label="Read" bind-value="score" initial-value="3">', { config: configWith(reading) });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const node = findByName(result.document, 'reading')[0];
      const runtime = createLocalRuntime(result.document);
      try {
        expect(runtime.get(node)).toBe(3);
        expect(runtime.setParameter('score', 7)).toEqual([]);
        expect(runtime.get(node)).toBe(7);
      } finally {
        runtime.dispose();
      }
      const kernel = (result.document as unknown as {
        kernel?: { bindingAttributes?: Record<string, { bind: string; initial: string }> };
      }).kernel;
      expect(kernel?.bindingAttributes?.score).toEqual({ bind: 'bind-value', initial: 'initial-value' });
    });

    it('validates date-like values from compiled runtime rules', () => {
      const day = kernelManifest({
        name: 'day',
        form: 'leaf',
        props: { label: { kind: 'string' }, min: { kind: 'string' }, max: { kind: 'string' }, required: { kind: 'boolean', default: false } },
        bindings: { value: { kind: 'string', family: 'date', bind: 'bind', initial: 'initial', initialRule: 'empty' } },
        structure: { rule: 'none' },
        rules: [{ kind: 'value-date', min: 'min', max: 'max', required: 'required' }],
      });
      const result = compileLocal('<day bind="d" label="D" min="2024-01-01" max="2024-12-31">', { config: configWith(day) });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const runtime = createLocalRuntime(result.document);
      try {
        expect(runtime.setParameter('d', '2024-02-30').length).toBeGreaterThan(0);
        expect(runtime.setParameter('d', '2024-02-29')).toEqual([]);
        expect(runtime.setParameter('d', '2023-12-31').length).toBeGreaterThan(0);
      } finally {
        runtime.dispose();
      }
    });

    it('applies data-table and action-free structural primitives to clones', () => {
      const grid = kernelManifest({
        name: 'tile-grid',
        form: 'container',
        props: { label: { kind: 'string' } },
        structure: { rule: 'components', children: ['tile'], min: 1 },
        rules: [{ kind: 'only-children', children: ['tile'], min: 1 }],
      });
      const tile = kernelManifest({
        name: 'tile',
        form: 'container',
        props: { label: { kind: 'string' } },
        structure: { rule: 'any', parents: ['tile-grid'] },
      });
      expect(compileLocal('<tile-grid label="G"></tile-grid>', { config: configWith(grid, tile) }).ok).toBe(false);
      expect(compileLocal('<tile-grid label="G"><card title="C">x</card></tile-grid>', { config: configWith(grid, tile) }).ok).toBe(false);
      expect(compileLocal('<tile-grid label="G"><tile label="T">x</tile></tile-grid>', { config: configWith(grid, tile) }).ok).toBe(true);
    });
  });

  describe('collection family', () => {
    function collectionComponent(kind: 'array' | 'number-array', name: string) {
      return kernelManifest({
        name,
        form: 'leaf',
        props: { label: { kind: 'string' }, 'max-items': { kind: 'number', integer: true, min: 0 } },
        bindings: {
          value: {
            kind, family: 'collection', bind: 'bind', initial: 'initial',
            initialRule: 'empty-array', exclusive: true, maxItems: { prop: 'max-items' },
          },
        },
        structure: { rule: 'none' },
      });
    }

    it('round-trips a string collection with JSON initial and defensive copies', () => {
      const basket = collectionComponent('array', 'basket');
      const result = compileLocal('<basket label="B" bind="items" initial=\'["a","b"]\'>', { config: configWith(basket) });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const node = findByName(result.document, 'basket')[0];
      const runtime = createLocalRuntime(result.document);
      try {
        expect(runtime.getParameter('items')).toEqual(['a', 'b']);
        const input = ['b', 'a'];
        expect(runtime.setParameter('items', input)).toEqual([]);
        input.push('c');
        expect(runtime.getParameter('items')).toEqual(['b', 'a']);
        const read = runtime.getParameter('items') as string[];
        read.push('d');
        expect(runtime.getParameter('items')).toEqual(['b', 'a']);
        const previous = runtime.snapshot();
        const replacement = ['e'];
        expect(runtime.set(node, replacement)).toEqual([]);
        replacement.push('f');
        const current = runtime.snapshot();
        expect(current.state.items).toEqual(['e']);
        expect(Object.isFrozen(current.state.items)).toBe(true);
        expect(previous.state.items).toEqual(['b', 'a']);
        expect(runtime.setParameter('items', ['a', 1] as never).length).toBeGreaterThan(0);
        runtime.reset(node);
        expect(runtime.getParameter('items')).toEqual(['a', 'b']);
      } finally {
        runtime.dispose();
      }
    });

    it('accepts finite number[] and rejects invalid members and budgets', () => {
      const points = collectionComponent('number-array', 'points');
      const result = compileLocal('<points label="P" bind="p" initial="[1,2.5]">', { config: configWith(points) });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const runtime = createLocalRuntime(result.document);
      try {
        expect(runtime.getParameter('p')).toEqual([1, 2.5]);
        expect(runtime.setParameter('p', [3, 4.5])).toEqual([]);
        expect(runtime.setParameter('p', [1, Number.NaN] as never).length).toBeGreaterThan(0);
        expect(runtime.setParameter('p', [1, Number.POSITIVE_INFINITY] as never).length).toBeGreaterThan(0);
        const oversized = Array.from({ length: 10_001 }, (_, index) => index);
        expect(runtime.setParameter('p', oversized).length).toBeGreaterThan(0);
      } finally {
        runtime.dispose();
      }
    });

    it('enforces maxItems for collections', () => {
      const basket = collectionComponent('array', 'basket');
      const result = compileLocal('<basket label="B" bind="items" max-items="1">', { config: configWith(basket) });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const runtime = createLocalRuntime(result.document);
      try {
        expect(runtime.setParameter('items', ['a', 'b']).length).toBeGreaterThan(0);
        expect(runtime.setParameter('items', ['a'])).toEqual([]);
      } finally {
        runtime.dispose();
      }
    });

    it('accepts a JSON initial literal and rejects a malformed one', () => {
      const points = collectionComponent('number-array', 'points');
      expect(compileLocal('<points label="P" bind="p" initial="[1,2]">', { config: configWith(points) }).ok).toBe(true);
      expect(compileLocal('<points label="P" bind="p" initial="1,2">', { config: configWith(points) }).ok).toBe(false);
    });
  });

  describe('external structural aliases', () => {
    it('lets an external multi-select alias accept standard option children', () => {
      const picker = kernelManifest({
        name: 'basket-picker',
        form: 'container',
        props: { label: { kind: 'string' } },
        bindings: {
          value: { kind: 'array', family: 'multi-select', bind: 'bind', initial: 'initial', initialRule: 'empty-array', exclusive: true },
        },
        structure: { rule: 'options', child: 'option', children: ['option'], min: 1, valueAttribute: 'value', forbidSeparator: ',' },
        rules: [{ kind: 'options-body', child: 'option', valueAttribute: 'value', unique: true, forbidSeparator: ',' }],
      });
      const valid = compileLocal(
        '<basket-picker label="B" bind="b"><option value="a">A</option><option value="b">B</option></basket-picker>',
        { config: configWith(picker) },
      );
      expect(valid.ok).toBe(true);
      if (!valid.ok) return;
      const runtime = createLocalRuntime(valid.document);
      try {
        expect(runtime.setParameter('b', ['b'])).toEqual([]);
        expect(runtime.setParameter('b', ['a', 'b'])).toEqual([]);
      } finally {
        runtime.dispose();
      }
    });
  });

  describe('kernel schema conversion', () => {
    it('normalizes a manifest once into the single internal model', () => {
      const definition = kernelManifest({
        name: 'probe-model',
        form: 'leaf',
        props: { type: { kind: 'enum', enum: ['a', 'b'], static: true } },
        bindings: {
          value: { kind: 'number', family: 'number', bind: 'bind-x', initial: 'initial-x', initialRule: 'min', constraints: { min: { literal: 0 } } },
        },
        rules: [{ kind: 'value-required', required: 'required' } satisfies KernelRule],
      });
      const model = normalizedComponentFromDefinition(definition);
      expect(model.props['bind-x']).toEqual({ kind: 'string', static: true });
      expect(model.props['initial-x']).toEqual({ kind: 'number', static: true });
      expect(model.props.disabled).toEqual({ kind: 'boolean', dynamic: true, default: false });
      expect(model.props.type.values).toEqual(['a', 'b']);
      expect(model.props.type.enum).toBeUndefined();
      expect(model.bindings.value.initialRule).toBe('min');
      expect(model.structure).toEqual({ rule: 'none', label: 'none' });
      expect(model.rules[0]?.kind).toBe('value-required');
      expect(normalizedComponentFromDefinition(definition)).toBe(model);
    });

    it('synthesizes implicit binding attributes for the compiler', () => {
      const schema = kernelSchemaFor(
        {
          name: 'probe',
          form: 'leaf',
          props: { label: { kind: 'string' } },
          bindings: {
            value: { kind: 'number', family: 'number', bind: 'bind-x', initial: 'initial-x', initialRule: 'min', constraints: { min: { literal: 0 } } },
          },
        },
        { rules: [{ kind: 'value-required', required: 'required' } satisfies KernelRule], structure: { rule: 'none' } },
      );
      expect(schema.props['bind-x']?.kind).toBe('string');
      expect(schema.props['initial-x']?.kind).toBe('number');
      expect(schema.props.disabled?.kind).toBe('boolean');
      expect(schema.rules?.[0]?.kind).toBe('value-required');
    });
  });
});

describe('default preset registry, schema projection, and forms', () => {
  function registryRating(): LocalComponentDefinition {
    return defineLocalComponent({
      ...ratingDefinition(),
      props: {
        label: { kind: 'string', required: true, coerce: 'text' },
        max: { kind: 'number', dynamic: true, default: 5, min: 1, max: 10, integer: true },
      },
      structure: { rule: 'none', label: 'required' },
      rules: [
        { kind: 'numeric-range', min: 'min', max: 'max', step: 'step' },
        { kind: 'value-length', min: 'min-length', max: 'max-length' },
      ],
    });
  }

  function namedSlot(): LocalComponentDefinition {
    return defineLocalComponent({
      id: 'example/track',
      name: 'track',
      version: '1.0.0',
      protocol: PROTOCOL,
      form: 'leaf',
      props: { 'from-min': { kind: 'number', default: 0 }, 'from-max': { kind: 'number', default: 10 } },
      bindings: {
        from: {
          kind: 'number', family: 'number', bind: 'bind-from', initial: 'initial-from',
          initialRule: 'nearest-zero', exclusive: true,
          constraints: { min: { prop: 'from-min' }, max: { prop: 'from-max' }, step: { literal: 1 } },
        },
      },
      structure: { rule: 'none', label: 'required' },
      capabilities: { ...ALL_CAPABILITIES },
    });
  }

  function registryContainer(): LocalComponentDefinition {
    return defineLocalComponent({
      id: 'example/hint',
      name: 'hint',
      version: '1.0.0',
      protocol: PROTOCOL,
      form: 'container',
      props: { title: { kind: 'string', coerce: 'text' } },
      structure: { rule: 'components', label: 'none', child: 'tag', children: ['tag'], min: 1 },
      rules: [{ kind: 'only-children', children: ['tag'], min: 1 }],
      capabilities: { interactive: false, static: true, ssr: true, offline: true },
    });
  }

  describe('default preset manifests', () => {
    it('exposes 49 rendered/structural manifests and 4 kernel declarations', () => {
      expect(DEFAULT_COMPONENT_DEFINITIONS).toHaveLength(49);
      expect(DEFAULT_COMPONENT_NAMES).toHaveLength(49);
      expect(LOCAL_KERNEL_DECLARATIONS.map((schema) => schema.name)).toEqual(['computed', 'const', 'external', 'dataset']);
      expect(LOCAL_COMPONENT_NAMES).toHaveLength(53);
    });

    it('builds every default manifest through defineLocalComponent with shared ids', () => {
      expect(defaultPreset.id).toBe('rhemlet/default');
      expect(defaultPreset.components).toBe(DEFAULT_COMPONENT_DEFINITIONS);
      for (const definition of DEFAULT_COMPONENT_DEFINITIONS) {
        expect(definition.id).toBe(`rhemlet/${definition.name}`);
        expect(definition.protocol).toBe(PROTOCOL);
        expect(Object.isFrozen(definition)).toBe(true);
        expect(definition.capabilities.static).toBe(true);
        expect(readLocalComponentManifest(definition).name).toBe(definition.name);
      }
    });
  });

  describe('schema projection', () => {
    it('projects props, implicit binding attributes and named slots', () => {
      const input = componentSchemaFromDefinition(getLocalComponentDefinition('input')!);
      expect(input.binding?.kind).toBe('string');
      expect(input.props.bind).toEqual({ kind: 'string', static: true });
      expect(input.props.initial).toEqual({ kind: 'string', static: true });
      expect(input.props.label.coerce).toBe('text');
      expect(input.structure?.rule).toBe('none');
      expect(input.rules?.some((rule) => rule.kind === 'value-length')).toBe(true);

      const range = componentSchemaFromDefinition(getLocalComponentDefinition('range-slider')!);
      expect(range.binding).toBeUndefined();
      expect(range.slots?.map((slot) => slot.name)).toEqual(['start', 'end']);
      expect(range.slotRelations).toEqual([{ lower: 'start', upper: 'end' }]);
      expect(range.props['bind-start']).toEqual({ kind: 'string', static: true });
      expect(range.props['initial-start']).toEqual({ kind: 'number', static: true });

      const coordinate = componentSchemaFromDefinition(getLocalComponentDefinition('coordinate')!);
      expect(coordinate.slots?.map((slot) => slot.name)).toEqual(['x', 'y']);
      expect(coordinate.slots?.[0].bind).toBe('bind-x');
    });

    it('preserves legacy child-rule names for structural components', () => {
      expect(componentSchemaFromDefinition(getLocalComponentDefinition('grid')!).childRule).toBe('cards');
      expect(componentSchemaFromDefinition(getLocalComponentDefinition('accordion')!).childRule).toBe('disclosures');
      expect(componentSchemaFromDefinition(getLocalComponentDefinition('data-table')!).childRule).toBe('columns');
      expect(componentSchemaFromDefinition(getLocalComponentDefinition('tabs')!).childRule).toBe('tabs');
      expect(componentSchemaFromDefinition(getLocalComponentDefinition('checklist')!).childRule).toBe('content');
    });

    it('uses one public rule vocabulary across builtins', () => {
      const kinds = new Set<string>();
      for (const definition of DEFAULT_COMPONENT_DEFINITIONS) {
        for (const rule of definition.rules ?? []) kinds.add(rule.kind);
        for (const rule of componentSchemaFromDefinition(definition).rules ?? []) kinds.add(rule.kind);
      }
      for (const kind of [
        'numeric-range', 'text-length', 'date-bounds', 'progress-bounds',
        'timer-duration', 'selection-requires', 'options-body', 'value-sequence',
        'only-children', 'diagram-body', 'quiz-body', 'checklist-body', 'anchor',
        'navigation', 'data-table', 'plot-math', 'timeline-table', 'retain',
        'self-binding-read', 'value-date', 'value-length', 'value-required',
      ]) {
        expect(kinds.has(kind), kind).toBe(true);
      }
    });

    it('keeps content-derived defaults out of the legacy initial prop', () => {
      const timer = componentSchemaFromDefinition(getLocalComponentDefinition('timer')!);
      expect(timer.props.initial).toBeUndefined();
      expect(timer.binding?.initialRule).toBe('duration');
      const checklist = componentSchemaFromDefinition(getLocalComponentDefinition('checklist')!);
      expect(checklist.props.initial).toBeUndefined();
      expect(checklist.binding?.kind).toBe('array');
    });
  });

  describe('manifest validation for phase-two capabilities', () => {
    it('accepts named slots, structure, rules and slot relations', () => {
      expect(namedSlot().bindings?.from?.bind).toBe('bind-from');
      const config = createLocalConfig({ components: [namedSlot()] });
      expect(getLocalComponentDefinition('track', config)).toBeDefined();
      expect(localComponentSchemas(config).get('track')?.slots?.[0].name).toBe('from');
    });

    it('rejects reserved slot names and duplicate binding attributes', () => {
      expect(() => defineLocalComponent({
        ...registryRating(),
        bindings: {
          ...registryRating().bindings,
          setMany: { ...registryRating().bindings!.value, bind: 'bind-other', initial: 'initial-other' },
        },
      })).toThrow(/reserved/);

      expect(() => defineLocalComponent({
        ...registryRating(),
        bindings: {
          one: { ...registryRating().bindings!.value, bind: 'bind-x', initial: 'initial-x' },
          two: { ...registryRating().bindings!.value, bind: 'bind-x', initial: 'initial-y' },
        },
      })).toThrow(/more than one binding/);
    });

    it('lowers legacy children to an equivalent structure', () => {
      const { structure: _structure, ...base } = registryRating();
      const inline = defineLocalComponent({ ...base, form: 'container', children: { kind: 'inline', required: true } });
      expect(inline.structure).toBeUndefined();
      expect(componentSchemaFromDefinition(inline).structure)
        .toEqual({ rule: 'inline', label: 'none', inlineOnly: true, noComponents: true, min: 1 });
      expect(readLocalComponentManifest(inline)).toEqual(inline);
      expect(inline.children).toEqual({ kind: 'inline', required: true });
      expect(() => defineLocalComponent({ ...inline, children: { kind: 'inline' }, structure: { rule: 'inline' } })).toThrow(/both/);
    });

    it('validates rule parameters and structure bounds', () => {
      expect(() => readLocalComponentManifest({
        ...registryRating(),
        rules: [{ kind: 'numeric-range', min: 'min', max: 'max', order: 'sideways' }],
      })).toThrow(/order/);
      expect(() => readLocalComponentManifest({
        ...registryContainer(),
        structure: { rule: 'components', min: 3, max: 1 },
      })).toThrow(/min/);
    });

    it('rejects a prop default that violates positive/color/coerce declarations', () => {
      expect(() => readLocalComponentManifest({
        ...registryRating(),
        props: { step: { kind: 'number', positive: true, default: 0 } },
      })).toThrow(/greater than zero/);
      expect(() => readLocalComponentManifest({
        ...registryRating(),
        props: { label: { kind: 'number', coerce: 'text' } },
      })).toThrow(/coerce/);
    });
  });

  describe('collection bindings', () => {
    function collectionDef(kind: 'array' | 'number-array', family: 'collection' | 'multi-select' = 'collection'): LocalComponentDefinition {
      return defineLocalComponent({
        id: `example/${kind}`,
        name: kind === 'array' ? 'tags' : 'scores',
        version: '1.0.0',
        protocol: PROTOCOL,
        form: 'leaf',
        props: { label: { kind: 'string' }, limit: { kind: 'number', integer: true, min: 0 } },
        bindings: { value: { kind, family, bind: 'bind', initial: 'initial', initialRule: 'empty-array', maxItems: { prop: 'limit' } } },
        structure: { rule: 'none', label: 'optional' },
        capabilities: { ...ALL_CAPABILITIES },
      });
    }

    it('accepts string[] and number[] collections with maxItems', () => {
      expect(collectionDef('array').bindings?.value.kind).toBe('array');
      expect(collectionDef('array').bindings?.value.family).toBe('collection');
      expect(collectionDef('number-array').bindings?.value.kind).toBe('number-array');
      expect(collectionDef('number-array').bindings?.value.maxItems).toEqual({ prop: 'limit' });
    });

    it('rejects unsupported collection combinations and non-numeric named slots', () => {
      expect(() => collectionDef('number-array', 'multi-select')).toThrow(/not supported/);
      expect(() => defineLocalComponent({
        ...registryRating(),
        bindings: {
          value: registryRating().bindings!.value,
          extra: { kind: 'string', family: 'text', bind: 'bind-extra', initial: 'initial-extra', initialRule: 'empty' },
        },
      })).toThrow(/numeric/);
    });
  });

  describe('resolved prop rules', () => {
    const probeDef = () => defineLocalComponent({
      id: 'example/probe',
      name: 'probe',
      version: '1.0.0',
      protocol: PROTOCOL,
      form: 'leaf',
      props: {
        score: { kind: 'number', dynamic: true, positive: true },
        tint: { kind: 'string', dynamic: true, color: true },
        code: { kind: 'string', pattern: '^[a-z]+$' },
      },
      capabilities: { ...ALL_CAPABILITIES },
    });
    const probeRuntime = {
      evaluate(expression: string): string | number {
        if (expression === '0') return 0;
        if (expression === 'nope') return 'not-a-color';
        throw new Error(`unexpected expression ${expression}`);
      },
      text(): string { return 'ABC'; },
    };

    it('rejects positive violations after dynamic evaluation', () => {
      expect(() => resolveLocalComponentProps(probeDef(), { score: '{{ 0 }}' }, probeRuntime)).toThrow(/greater than zero/);
    });

    it('rejects invalid dynamic colors', () => {
      expect(() => resolveLocalComponentProps(probeDef(), { tint: '{{ nope }}' }, probeRuntime)).toThrow(/named color/);
    });

    it('applies declared patterns to resolved mixed templates', () => {
      expect(() => resolveLocalComponentProps(probeDef(), { code: 'x{{ 1 }}' }, probeRuntime)).toThrow(/pattern/);
    });
  });

  describe('registry validation and rule budgets', () => {
    it('rejects invalid, duplicate and reserved raw registry inputs', () => {
      const config = createLocalConfig();
      const forged = { ...config, components: [{ ...registryRating(), form: 'nope' }] } as unknown as LocalConfig;
      expect(getLocalComponentRegistry(forged)).toEqual(config.registry);

      const invalid = { ...config, assembly: { ...config.assembly, components: [{ ...registryRating(), form: 'nope' }] } } as unknown as LocalConfig;
      expect(() => getLocalComponentRegistry(invalid)).toThrow(/form/);

      const duplicate = { ...config, assembly: { ...config.assembly, components: [registryRating(), registryRating()] } } as unknown as LocalConfig;
      expect(() => getLocalComponentRegistry(duplicate)).toThrow(/declared more than once/);

      const reserved = {
        ...config,
        assembly: { ...config.assembly, components: [{ ...registryRating(), id: 'example/number', name: 'number' }] },
      } as unknown as LocalConfig;
      expect(() => getLocalComponentRegistry(reserved)).toThrow(/conflicts with a built-in/);
    });

    it('never lets manifest rule budgets exceed kernel hard limits', () => {
      expect(() => readLocalComponentManifest({
        ...registryRating(),
        rules: [{ kind: 'plot-math', min: 'min', max: 'max', samples: 'samples', curves: 9999, points: 10 }],
      })).toThrow(/kernel limit/);
      expect(() => readLocalComponentManifest({
        ...registryRating(),
        rules: [{
          kind: 'data-table', rows: 'rows', key: 'key', child: 'column', childValue: 'value',
          label: 'label', maxRows: 'max-rows', defaultMaxRows: 10,
          documentRows: 10, documentCells: 10, maxColumns: 9999,
        }],
      })).toThrow(/kernel limit/);
    });
  });

  describe('unified registry and compile options', () => {
    it('merges default preset with external manifests', () => {
      const config = createLocalConfig({ components: [registryRating()] });
      const registry = getLocalComponentRegistry(config);
      expect(registry).toHaveLength(DEFAULT_COMPONENT_DEFINITIONS.length + 1);
      expect(getLocalComponentRegistry()).toBe(DEFAULT_COMPONENT_DEFINITIONS);
      expect(getLocalComponentDefinition('rating', config)?.id).toBe('example/rating');
      expect(getLocalComponentDefinition('input', config)?.name).toBe('input');
    });

    it('exposes one definition/schema map including kernel declarations', () => {
      const options = readLocalCompileOptions(undefined);
      expect(options.ok).toBe(true);
      if (!options.ok) return;
      expect(options.registry).toHaveLength(49);
      expect(options.componentByName.get('number')?.name).toBe('number');
      expect(options.schemaByName.get('computed')?.form).toBe('leaf');
      expect(options.defaultComponentNames.has('slider')).toBe(true);
      expect(options.externalComponentNames.size).toBe(0);
      expect(options.preset).toEqual({ id: 'rhemlet/default', version: '0.7.0' });
    });

    it('adapts legacy host input into the same schema map', () => {
      const options = readLocalCompileOptions({
        hostComponents: [{
          name: 'gauge',
          form: 'leaf',
          props: { label: { kind: 'string', required: true } },
          binding: { kind: 'number', min: 0, max: 10 },
        }],
      });
      expect(options.ok).toBe(true);
      if (!options.ok) return;
      expect(options.schemaByName.get('gauge')?.legacyHost).toBe(true);
      expect(options.legacyHostNames.has('gauge')).toBe(true);
      expect(options.hostByName.has('gauge')).toBe(true);
      expect(parseLocal('<gauge label="x" bind="g" />', {
        hostComponents: [{ name: 'gauge', form: 'leaf', props: { label: { kind: 'string', required: true } }, binding: { kind: 'number' } }],
      }).nodes[0]?.type).toBe('hostComponent');
    });
  });

  describe('parser unified forms', () => {
    it('parses default preset tags from registry forms', () => {
      expect(parseLocal('<slider bind="x" />').nodes[0]?.type).toBe('component');
      expect(parseLocal('<card>body</card>').nodes[0]?.type).toBe('component');
      expect(parseLocal('<badge>x</badge>').nodes[0]?.children?.[0]).toMatchObject({
        type: 'component', name: 'badge', children: [{ type: 'text', value: 'x' }],
      });
      expect(parseLocal('<computed name="n" value="{{ 1 + 1 }}" />').diagnostics).toEqual([]);
    });

    it('parses external leaf/container forms from config', () => {
      const config = createLocalConfig({ components: [registryContainer()] });
      const parsed = parseLocal('<hint title="hi"><tag /></hint>', { config });
      expect(parsed.nodes[0]?.type).toBe('hostComponent');
      expect(parsed.nodes[0]?.hostForm).toBe('container');
      expect(parsed.diagnostics.filter((entry) => entry.code === 'local.tag.shape')).toEqual([]);
    });

    it('suggests external names alongside builtins', () => {
      const config = createLocalConfig({ components: [registryRating()] });
      const parsed = parseLocal('<ratingg />', { config });
      const unknown = parsed.diagnostics.find((entry) => entry.code === 'local.component.unknown');
      expect(unknown?.message).toContain('rating');
    });
  });

  describe('schema component forms and renderer registry coverage', () => {
    const LEGACY_VOID = 'input textarea number slider range-slider coordinate toggle checkbox date counter timer progress edge anchor computed const external validation column'.split(' ');
    const LEGACY_PAIRED = 'panel card grid tabs tab steps step accordion disclosure if else alert badge tooltip select choices radio-group multi-select quiz checklist table chart plot timeline diagram node option jump text section data-table gallery gallery-item dataset'.split(' ');
    const LEGACY_INLINE = ['badge', 'tooltip', 'jump', 'text'];
    const sorted = (values: readonly string[]): string[] => [...values].sort();
    const findComponent = (nodes: LocalNode[], name: string): LocalNode | undefined =>
      nodes.flatMap((node) => [node, ...(node.children ?? [])]).find((node) => node.type === 'component' && node.name === name);

    it('matches the complete schema projection of the authored preset', () => {
      for (const definition of DEFAULT_COMPONENT_DEFINITIONS) {
        expect(LOCAL_COMPONENTS[definition.name], definition.name).toEqual(componentSchemaFromDefinition(definition));
      }
    });

    it('derive tag sets that match the previously hardcoded parser lists', () => {
      expect(sorted(localComponentNames('leaf'))).toEqual(sorted(LEGACY_VOID));
      expect(sorted([...localComponentNames('container'), ...localComponentNames('inline')])).toEqual(sorted(LEGACY_PAIRED));
      expect(sorted(localComponentNames('inline'))).toEqual(sorted(LEGACY_INLINE));
    });

    it('group every schema component under exactly one known form', () => {
      const grouped = [
        ...localComponentNames('leaf'),
        ...localComponentNames('container'),
        ...localComponentNames('inline'),
      ];
      expect(grouped).toHaveLength(LOCAL_COMPONENT_NAMES.length);
      expect(sorted(grouped)).toEqual(sorted(LOCAL_COMPONENT_NAMES));
      for (const name of LOCAL_COMPONENT_NAMES) {
        expect(LOCAL_COMPONENTS[name]).toBeDefined();
        expect(localComponentNames(LOCAL_COMPONENTS[name].form)).toContain(name);
        expect(getLocalComponent(name)?.form).toBe(LOCAL_COMPONENTS[name].form);
      }
    });

    it('keeps parser tag acceptance in step with schema forms', () => {
      for (const name of localComponentNames('leaf')) {
        const selfClosed = parseLocal(`<${name} />`);
        expect(selfClosed.diagnostics.filter((entry) => entry.code.startsWith('local.tag')), name).toEqual([]);
        expect(selfClosed.nodes[0]?.name, name).toBe(name);

        const explicitlyClosed = parseLocal(`<${name}></${name}>`);
        expect(explicitlyClosed.diagnostics.map((entry) => entry.code), name).toContain('local.tag.mismatch');
      }
      for (const name of [...localComponentNames('container'), ...localComponentNames('inline')]) {
        const selfClosed = parseLocal(`<${name} />`);
        expect(selfClosed.diagnostics.map((entry) => entry.code), name).toContain('local.tag.shape');
      }
    });

    it('keeps inline content unwrapping limited to inline forms', () => {
      for (const name of localComponentNames('inline')) {
        const parsed = parseLocal(`<${name}>hello</${name}>`);
        expect(parsed.diagnostics, name).toEqual([]);
        expect(findComponent(parsed.nodes, name)?.children?.[0]?.type, name).toBe('text');
      }
      for (const name of localComponentNames('container')) {
        const parsed = parseLocal(`<${name}>hello</${name}>`);
        expect(parsed.diagnostics, name).toEqual([]);
        expect(findComponent(parsed.nodes, name)?.children?.[0]?.type, name).toBe('paragraph');
      }
    });

    it('registers every schema component in exactly one view registry', () => {
      expect(Object.keys(DEFAULT_COMPONENT_VIEWS).sort()).toEqual([...LOCAL_COMPONENT_NAMES].sort());
      for (const name of LOCAL_COMPONENT_NAMES) {
        expect(typeof DEFAULT_COMPONENT_VIEWS[name], `<${name}> has no view implementation`).toBe('function');
      }
    });

    it('shares the null placeholder only among kernel declarations', () => {
      const kernelDeclarations = ['computed', 'const', 'external', 'dataset'] as const;
      for (const name of kernelDeclarations) {
        expect(DEFAULT_COMPONENT_VIEWS[name], `<${name}> must use the shared null placeholder`)
          .toBe(DEFAULT_COMPONENT_VIEWS.computed);
      }
      const declarations = new Set<string>(kernelDeclarations);
      for (const name of LOCAL_COMPONENT_NAMES) {
        if (declarations.has(name)) continue;
        expect(DEFAULT_COMPONENT_VIEWS[name], `<${name}> must have a real implementation`)
          .not.toBe(DEFAULT_COMPONENT_VIEWS.computed);
      }
    });
  });
});

describe('SDK testing compliance suite', () => {
  const INTERACTIVE_ONLY = { interactive: true, static: false, ssr: false, offline: false };

  function testManifest(name: string, input: Record<string, unknown>): LocalComponentDefinition {
    return defineLocalComponent({
      id: `example/${name}`,
      name,
      version: '1.0.0',
      protocol: PROTOCOL,
      capabilities: INTERACTIVE_ONLY,
      ...input,
    } as unknown as LocalComponentDefinition);
  }

  function caseOf(result: LocalComplianceSuiteResult, id: string): LocalComplianceCaseResult {
    const found = result.cases.find((item) => item.id === id);
    if (!found) throw new Error(`Missing case ${id}: ${result.cases.map((item) => item.id).join(', ')}`);
    return found;
  }

  function expectAllPassed(result: LocalComplianceSuiteResult): void {
    const failures = result.cases.filter((item) => item.status === 'failed');
    expect(failures, JSON.stringify(failures, null, 2)).toEqual([]);
  }

  const rating = testManifest('rating', {
    form: 'leaf',
    props: {
      label: { kind: 'string', required: true },
      max: { kind: 'number', integer: true, min: 1, max: 10, default: 5 },
      locked: { kind: 'boolean', dynamic: true, default: false },
    },
    bindings: {
      value: {
        kind: 'number', family: 'number', bind: 'bind', initial: 'initial', initialRule: 'nearest-zero',
        constraints: { min: { literal: 0 }, max: { prop: 'max' }, step: { literal: 1 } },
      },
    },
    structure: { rule: 'none' },
  });

  const ratingSpec: LocalBehaviorSpec = {
    protocol: 'rhemlet-behavior-spec/v1',
    component: 'rating',
    source: '<rating label="Rating" bind="score" max="5">',
    writes: [
      { id: 'accept-three', value: 3, accepted: true, expect: { score: 3 } },
      { id: 'accept-max', value: 5, accepted: true, expect: { score: 5 } },
      { id: 'reject-over-max', value: 6, accepted: false },
      { id: 'reject-type', value: 'not-a-number', accepted: false },
    ],
  };

  describe('behavior compliance executes real runtime writes', () => {
    const config = createLocalConfig({ components: [rating] });
    const result = runLocalBehaviorCompliance(ratingSpec, config);

    it('reports accepted, rejected, rollback, reset and interactive evidence', () => {
      expectAllPassed(result);
      expect(caseOf(result, 'behavior.compile').status).toBe('passed');
      expect(caseOf(result, 'behavior.write.accept-three').status).toBe('passed');
      expect(caseOf(result, 'behavior.write.reject-over-max').status).toBe('passed');
      expect(caseOf(result, 'behavior.rollback.reject-over-max').status).toBe('passed');
      expect(caseOf(result, 'behavior.reset').status).toBe('passed');
      expect(caseOf(result, 'behavior.interactive').status).toBe('passed');
      expect(caseOf(result, 'behavior.interactive').capabilities).toEqual(['interactive']);
    });

    it('reports the actual parameter values in observed evidence', () => {
      expect(caseOf(result, 'behavior.write.accept-three').observed).toMatchObject({ accepted: true, changed: true, 'value.score': 3 });
      expect(caseOf(result, 'behavior.write.reject-over-max').observed).toMatchObject({ accepted: false, changed: false, 'value.score': 5 });
    });

    it('does not let a reduced capability set hide a declared capability', () => {
      const report = createLocalComplianceReport({
        config,
        component: 'rating',
        suites: [runLocalManifestCompliance(rating), result],
      });
      expect(report.ok).toBe(true);
      expect(report.capabilities.map((item) => item.capability)).toEqual(['interactive']);

      const partial = createLocalComplianceReport({
        config,
        component: 'rating',
        suites: [result],
        capabilities: ['interactive', 'ssr'],
      });
      expect(partial.ok).toBe(false);
      expect(partial.capabilities.find((item) => item.capability === 'ssr')?.status).toBe('unsupported');
      expect(partial.diagnostics.some((item) => item.code === 'testing.capability-evidence')).toBe(true);
    });
  });

  describe('manifest compliance normalizes and rejects illegal input', () => {
    it('round-trips a validated manifest and applies declared defaults', () => {
      const result = runLocalManifestCompliance(rating);
      expectAllPassed(result);
      for (const id of [
        'manifest.normalize', 'manifest.default.max', 'manifest.default.locked',
        'manifest.invalid-value.max', 'manifest.required.label', 'manifest.unknown-field',
        'manifest.dangerous-key', 'manifest.invalid-default.max',
      ]) {
        expect(caseOf(result, id).status).toBe('passed');
      }
    });

    it('turns an invalid manifest into a failed case instead of throwing', () => {
      const result = runLocalManifestCompliance({ id: 'Bad/Id', name: 'Bad Name' });
      expect(result.cases).toHaveLength(1);
      expect(result.cases[0].id).toBe('manifest.normalize');
      expect(result.cases[0].status).toBe('failed');
      expect(result.cases[0].diagnostics[0].code).toBe('testing.manifest');
    });

    it('rejects malformed specs with bounded validation errors', () => {
      expect(() => readLocalBehaviorSpec({ ...ratingSpec, protocol: 'wrong' })).toThrow(/protocol/);
      expect(() => readLocalBehaviorSpec({ ...ratingSpec, writes: [{ value: 1, accepted: 'yes' }] })).toThrow(/accepted/);
      expect(() => readLocalBehaviorSpec({ ...ratingSpec, writes: [{ value: 1, values: { value: 1 }, accepted: true }] })).toThrow(/exactly one/);
      expect(() => readLocalBehaviorSpec({
        ...ratingSpec,
        writes: [{ id: 'same', value: 1, accepted: true }, { id: 'same', value: 2, accepted: true }],
      })).toThrow(/duplicates/);
      expect(() => readLocalBehaviorSpec({ ...ratingSpec, source: 'x'.repeat(300_000) })).toThrow(/exceeds/);
      expect(() => readLocalBehaviorSpec({ ...ratingSpec, unexpected: true })).toThrow(/unknown field/);
    });
  });

  describe('named slots and atomic rollback', () => {
    const range = testManifest('range', {
      form: 'leaf',
      props: { label: { kind: 'string' }, min: { kind: 'number', default: 0 }, max: { kind: 'number', default: 100 }, step: { kind: 'number', default: 1 } },
      bindings: {
        start: {
          kind: 'number', family: 'number', bind: 'bind-start', initial: 'initial-start', initialRule: 'min', exclusive: true,
          constraints: { min: { prop: 'min' }, max: { prop: 'max' }, step: { prop: 'step' } },
        },
        end: {
          kind: 'number', family: 'number', bind: 'bind-end', initial: 'initial-end', initialRule: 'max-step', exclusive: true,
          constraints: { min: { prop: 'min' }, max: { prop: 'max' }, step: { prop: 'step' } },
        },
      },
      slotRelations: [{ lower: 'start', upper: 'end' }],
      structure: { rule: 'none' },
    });
    const config = createLocalConfig({ components: [range] });
    const spec: LocalBehaviorSpec = {
      protocol: 'rhemlet-behavior-spec/v1',
      component: 'range',
      source: '<range label="Range">',
      writes: [
        { id: 'move', values: { start: 10, end: 90 }, accepted: true, expect: { start: 10, end: 90 } },
        { id: 'cross', values: { start: 90, end: 10 }, accepted: false },
        { id: 'single', slot: 'start', value: 20, accepted: true, expect: { start: 20, end: 90 } },
      ],
    };
    const result = runLocalBehaviorCompliance(spec, config);

    it('accepts atomic setMany and rolls back crossing writes', () => {
      expectAllPassed(result);
      expect(caseOf(result, 'behavior.write.move').observed).toMatchObject({ 'value.start': 10, 'value.end': 90 });
      expect(caseOf(result, 'behavior.write.cross').status).toBe('passed');
      expect(caseOf(result, 'behavior.rollback.cross').status).toBe('passed');
      expect(caseOf(result, 'behavior.write.single').status).toBe('passed');
    });

    it('restores both slots and advances the reset token', () => {
      const reset = caseOf(result, 'behavior.reset');
      expect(reset.status).toBe('passed');
      expect(reset.observed).toMatchObject({ 'value.start': 0, 'value.end': 100 });
    });
  });

  describe('collection writes prove budgets and defensive copies', () => {
    const basket = testManifest('basket', {
      form: 'leaf',
      props: { label: { kind: 'string' }, 'max-items': { kind: 'number', integer: true, min: 0, default: 2 } },
      bindings: {
        value: { kind: 'array', family: 'collection', bind: 'bind', initial: 'initial', initialRule: 'empty-array', exclusive: true, maxItems: { prop: 'max-items' } },
      },
      structure: { rule: 'none' },
    });
    const config = createLocalConfig({ components: [basket] });
    const spec: LocalBehaviorSpec = {
      protocol: 'rhemlet-behavior-spec/v1',
      component: 'basket',
      source: `<basket label="Basket" bind="items" initial='["a","b"]'>`,
      writes: [
        { id: 'reorder', value: ['b', 'a'], accepted: true, expect: { items: ['b', 'a'] } },
        { id: 'over-budget', value: ['a', 'b', 'c'], accepted: false },
      ],
    };
    const result = runLocalBehaviorCompliance(spec, config);

    it('accepts valid collections and rejects over-budget or malformed writes', () => {
      expectAllPassed(result);
      expect(caseOf(result, 'behavior.write.reorder').status).toBe('passed');
      expect(caseOf(result, 'behavior.write.over-budget').status).toBe('passed');
      expect(caseOf(result, 'behavior.rollback.over-budget').status).toBe('passed');
      expect(caseOf(result, 'behavior.copy.reorder').status).toBe('passed');
    });

    it('resets to the authored collection', () => {
      expect(caseOf(result, 'behavior.reset').observed).toMatchObject({ 'value.items': ['a', 'b'] });
    });
  });

  describe('default and external component parity', () => {
    const builtin = defaultPreset.components.find((item) => item.name === 'number');
    if (!builtin) throw new Error('default number component missing');
    const aliasInput = JSON.parse(JSON.stringify(builtin)) as Record<string, unknown>;
    aliasInput.id = 'example/number-alias';
    aliasInput.name = 'number-alias';
    const alias = defineLocalComponent(aliasInput as unknown as LocalComponentDefinition);
    const builtinConfig = createLocalConfig();
    const aliasConfig = createLocalConfig({ components: [alias] });

    const baseSpec: LocalBehaviorSpec = {
      protocol: 'rhemlet-behavior-spec/v1',
      component: 'number',
      source: '<number label="Count" bind="count" min="0" max="5">',
      writes: [
        { id: 'three', value: 3, accepted: true, expect: { count: 3 } },
        { id: 'nine', value: 9, accepted: false },
        { id: 'negative', value: -1, accepted: false },
      ],
    };

    it('produces the same observations through the public tooling', () => {
      const builtinResult = runLocalBehaviorCompliance(baseSpec, builtinConfig);
      const aliasResult = runLocalBehaviorCompliance(
        { ...baseSpec, component: 'number-alias', source: baseSpec.source.replaceAll('number', 'number-alias') },
        aliasConfig,
      );
      expectAllPassed(builtinResult);
      expectAllPassed(aliasResult);
      expect(compareLocalComplianceParity(builtinResult, aliasResult)).toEqual({ ok: true, mismatches: [] });
      expect(compareLocalComplianceParity(runLocalManifestCompliance(builtin), runLocalManifestCompliance(alias)))
        .toEqual({ ok: true, mismatches: [] });
    });

    it('detects a deliberately divergent spec through parity', () => {
      const builtinResult = runLocalBehaviorCompliance(baseSpec, builtinConfig);
      const divergent = runLocalBehaviorCompliance(
        {
          ...baseSpec,
          component: 'number-alias',
          source: baseSpec.source.replaceAll('number', 'number-alias'),
          writes: baseSpec.writes?.map((write) => (write.id === 'three' ? { ...write, value: 4 } : write)),
        },
        aliasConfig,
      );
      const parity = compareLocalComplianceParity(builtinResult, divergent);
      expect(parity.ok).toBe(false);
      expect(parity.mismatches.some((item) => item.case === 'behavior.write.three')).toBe(true);
    });

    it('keeps the compiled runtime aligned with the tool observations', () => {
      const compiled = compileLocal('<number label="Count" bind="count" min="0" max="5">');
      expect(compiled.ok).toBe(true);
      if (!compiled.ok) return;
      const runtime = createLocalRuntime(compiled.document);
      try {
        expect(runtime.setParameter('count', 3)).toEqual([]);
        expect(runtime.setParameter('count', 9).length).toBeGreaterThan(0);
        expect(runtime.getParameter('count')).toBe(3);
      } finally {
        runtime.dispose();
      }
    });
  });
});

describe('minimal and optional official presets', () => {
  it.each([
    [], [html], [planner], [html, planner],
    [compilerV3], [html, compilerV3], [planner, compilerV3], [html, planner, compilerV3],
  ].map((plugins) => ({ plugins, names: plugins.map((plugin) => plugin.engine).join('+') || 'defaults' })))(
    'extends Minimal with $names',
    ({ plugins }) => {
      const app = createMinimalRhemlet({ plugins });
      expect(app.config.key).toBe(createMinimalReactHost().config.key);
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
    const extended = createMinimalRhemlet({ plugins: [navigation, compilerV3WithModule(null)] });
    expect(extended.config.registry.some((item) => item.name === 'tabs')).toBe(true);
    expect(createMinimalRhemlet().config.registry).toHaveLength(19);
    expect(() => createMinimalRhemlet({ plugins: [gfm] })).toThrow(/Duplicate/);
    const session = extended.createSession();
    try {
      expect(session.compile('Hello').ok).toBe(true);
      expect(session.stats).toMatchObject({ backend: 'v2', fallbackReason: 'wasm-load' });
    } finally {
      session.dispose();
    }
  });

  it('registers exactly the agreed core tags and preserves source for an unmounted tag', () => {
    const host = createMinimalReactHost();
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
    const result = compileLocal(source, createMinimalReactHost().compileOptions);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });

  it('composes the complete official set without duplicate manifests or views', () => {
    const host = createMinimalReactHost({
      presets: [minimalReactPresetPackage, forms, navigation, data, chart, plot, diagram, gallery],
    });
    const names = defaultPreset.components.map((component) => component.name).sort();
    expect(host.config.registry.map((component) => component.name).sort()).toEqual(names);
    expect(host.reactConfig.implementations.map((implementation) => implementation.definition.name).sort()).toEqual(names);
  });

  it('compiles generated charts with only the chart plugin', () => {
    const host = createMinimalReactHost({ presets: [chart] });
    const result = compileLocal([
      '<chart rows="{{ [1, 2] }}">',
      '<column label="X" value="{{ item }}">',
      '<column label="Y" value="{{ item * 2 }}">',
      '</chart>',
    ].join('\n'), host.compileOptions);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  });

  it('renders without an explicit reactConfig and keeps a legal themes={[]}', () => {
    const htmlOut = renderToStaticMarkup(createElement(MinimalLocalReactiveDocument, {
      source: '<number bind="count" label="Count" initial="2">\n\nValue: {{ count }}',
      themes: [],
    }));
    expect(htmlOut).toContain('data-rhm-theme="default"');
    expect(htmlOut).toContain('Value:');
    expect(htmlOut).not.toContain('local-extension-error');
  });

  it('keeps the minimal preset’s unknown-tag behavior without a reactConfig', () => {
    const htmlOut = renderToStaticMarkup(createElement(MinimalLocalReactiveDocument, {
      source: '<counter label="Extra">\n\nAfter',
    }));
    expect(htmlOut).toContain('counter');
    expect(htmlOut).not.toContain('local-inactive');
  });

  it('still honors an explicit host config instead of forcing the entry preset', () => {
    const config = createLocalConfig({ components: [] });
    const htmlOut = renderToStaticMarkup(createElement(MinimalLocalReactiveDocument, {
      source: '# Title',
      compileOptions: { config },
    }));
    expect(htmlOut).toContain('<h1');
    expect(htmlOut).toContain('data-local-extension-error');
  });

  it('preserves the default preset manifests, order and config key', () => {
    expect(localComponentConfigKey()).toBe('rhm-bfadf2e38a965daf');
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
    const htmlOut = renderToStaticMarkup(createElement(MinimalLocalReactiveDocument, { source }));
    expect(htmlOut).toContain('<del><span>old</span></del>');
    expect(htmlOut).toContain('<table');
    expect(htmlOut).toContain('<td><span>1</span></td>');
    expect(htmlOut).toContain('data-local-math="katex"');
    expect(htmlOut).toContain('hljs language-ts');
    expect(htmlOut).toContain('hljs-keyword');
    expect(htmlOut).toContain('data-local-fallback=""');
    expect(htmlOut).toContain('&lt;div&gt;plain html&lt;/div&gt;');
    expect(htmlOut).not.toContain('<div>plain html</div>');
    expect(htmlOut).not.toContain('local-inactive');
  });

  it('supports streaming phase, tolerant strict:false mode, and explicit reactConfig on minimal', () => {
    const streamingHtml = renderToStaticMarkup(createElement(MinimalLocalReactiveDocument, {
      source: '<number bind="count" label="Count" initial="2">\n\nValue: {{ count }}',
      sourcePhase: 'streaming',
    }));
    expect(streamingHtml).toContain('data-render-mode="static"');
    expect(streamingHtml).toContain('Value:');

    const tolerantHtml = renderToStaticMarkup(createElement(MinimalLocalReactiveDocument, {
      source: '<panel title="Unclosed">\n\nBody text',
      compileOptions: { strict: false },
    }));
    expect(tolerantHtml).toContain('data-local-fallback=""');
    expect(tolerantHtml).not.toContain('local-inactive');

    const host = createMinimalReactHost();
    const configuredHtml = renderToStaticMarkup(createElement(MinimalLocalReactiveDocument, {
      source: '<slider bind="scale" label="Scale" initial="4" min="0" max="10">\n\nResult: {{ scale * 2 }}',
      reactConfig: host.reactConfig,
    }));
    expect(configuredHtml).toContain('Result:');
    expect(configuredHtml).toContain('8');
    expect(configuredHtml).not.toContain('local-extension-error');
  });
});

describe('preset assembly and pack ownership', () => {
  function probeComponent(overrides: Partial<LocalComponentDefinition> = {}): LocalComponentDefinition {
    return defineLocalComponent({
      id: 'example/probe',
      name: 'probe',
      version: '1.0.0',
      protocol: PROTOCOL,
      form: 'leaf',
      props: {},
      capabilities: { ...ALL_CAPABILITIES },
      ...overrides,
    });
  }

  function makePreset(id: string, components: readonly LocalComponentDefinition[], dependencies: readonly { id: string; version: string }[] = []) {
    return defineLocalPreset({
      protocol: LOCAL_PRESET_PROTOCOL,
      id,
      version: '1.0.0',
      components,
      ...(dependencies.length === 0 ? {} : { dependencies }),
    });
  }

  const baseSlider = defaultPreset.components.find((item) => item.name === 'slider') as LocalComponentDefinition;

  function sliderReplacement(overrides: Partial<LocalComponentDefinition> = {}): LocalComponentDefinition {
    return defineLocalComponent({
      ...baseSlider,
      version: '1.1.0',
      replaces: { id: baseSlider.id, version: baseSlider.version },
      ...overrides,
    } as LocalComponentDefinition);
  }

  describe('preset assembly', () => {
    it('round-trips a v2 configuration and rebuilds derived fields', () => {
      const config = createLocalConfig({ components: [probeComponent()] });
      const clone = readLocalConfig(JSON.parse(JSON.stringify(config)));
      expect(clone.key).toBe(config.key);
      expect(clone.registry.map((item) => item.id)).toEqual(config.registry.map((item) => item.id));
      expect(clone.replacements).toEqual(config.replacements);
      const tampered = {
        ...JSON.parse(JSON.stringify(config)),
        key: 'rmd-0000000000000000',
        registry: [],
        components: [],
        legacyKeys: [],
      };
      const rebuilt = readLocalConfig(tampered);
      expect(rebuilt.key).toBe(config.key);
      expect(rebuilt.registry.map((item) => item.id)).toEqual(config.registry.map((item) => item.id));
    });

    it('supports an empty preset set', () => {
      const config = createLocalConfig({ presets: [] });
      expect(config.registry).toEqual([]);
      expect(config.presets).toEqual([]);
      expect(createLocalComponentCatalog(config, 'en')).toEqual([]);
      expect(createReactConfig(config, { components: [] }).implementations).toEqual([]);
      const compiled = createStandardCompiler({ config }).compile('<slider bind="value">');
      expect(compiled.ok).toBe(false);
      if (!compiled.ok) {
        expect(compiled.diagnostics.some((item) => item.code === 'local.component.unknown' || item.code === 'local.html')).toBe(true);
      }
    });

    it('composes presets with stable dependency order', () => {
      const alpha = probeComponent({ id: 'example/alpha', name: 'alpha' });
      const beta = probeComponent({ id: 'example/beta', name: 'beta' });
      const first = makePreset('example/first', [alpha]);
      const second = makePreset('example/second', [beta], [{ id: first.id, version: first.version }]);
      const forward = createLocalConfig({ presets: [first, second] });
      const reverse = createLocalConfig({ presets: [second, first] });
      expect(forward.key).toBe(reverse.key);
      expect(forward.registry.map((item) => item.name)).toEqual(['alpha', 'beta']);
      expect(() => createLocalConfig({ presets: [second] })).toThrow(/requires missing preset/);
      const cyclic = makePreset('example/cyclic', [probeComponent({ id: 'example/cyclic-a', name: 'cyclic-a' })], [{ id: 'example/cyclic', version: '1.0.0' }]);
      expect(() => createLocalConfig({ presets: [cyclic] })).toThrow(/cycle/);
    });

    it('projects preset authoring overrides without changing semantic identity', () => {
      const palette = probeComponent({
        id: 'example/palette',
        name: 'palette',
        props: { tone: { kind: 'string' } },
        authoring: {
          title: { en: 'Palette', zh: '调色板' },
          description: { en: 'Manifest description', zh: '清单描述' },
          category: 'data',
          insertText: '<palette tone="warm">',
        },
      });
      const overridden = defineLocalPreset({
        protocol: LOCAL_PRESET_PROTOCOL,
        id: 'example/authoring',
        version: '1.0.0',
        components: [palette],
        authoring: [{ componentId: 'example/palette', authoring: { title: { en: 'Palette Pro' }, category: 'visuals' } }],
      });
      const plain = makePreset('example/authoring', [palette]);
      const config = createLocalConfig({ presets: [overridden] });

      expect(config.registry.find((item) => item.name === 'palette')?.authoring).toEqual({
        title: { en: 'Palette Pro' },
        description: { en: 'Manifest description', zh: '清单描述' },
        category: 'visuals',
        insertText: '<palette tone="warm">',
      });
      expect(createLocalComponentCatalog(config, 'en').find((item) => item.name === 'palette')).toMatchObject({
        title: 'Palette Pro',
        description: 'Manifest description',
        category: 'visuals',
        insertText: '<palette tone="warm">',
      });
      expect(config.key).toBe(createLocalConfig({ presets: [plain] }).key);
      expect(localPresetDigest(overridden)).toBe(localPresetDigest(plain));

      const sliderPreset = (authoring?: LocalPresetPackage['authoring']) => defineLocalPreset({
        protocol: LOCAL_PRESET_PROTOCOL,
        id: 'example/slider-authoring',
        version: '1.0.0',
        components: [baseSlider],
        ...(authoring ? { authoring } : {}),
      });
      const plainSlider = createLocalConfig({ presets: [sliderPreset()] });
      const overrideSlider = createLocalConfig({
        presets: [sliderPreset([{ componentId: baseSlider.id, authoring: { title: { en: 'Slider Plus' } } }])],
      });
      const plainSliderEntry = createLocalComponentCatalog(plainSlider, 'zh').find((item) => item.name === 'slider');
      const sliderEntry = createLocalComponentCatalog(overrideSlider, 'zh').find((item) => item.name === 'slider');
      expect(sliderEntry?.title).toBe('Slider Plus');
      expect(sliderEntry?.description).toBe(plainSliderEntry?.description);
      expect(sliderEntry?.insertText).toBe(plainSliderEntry?.insertText);
      expect(overrideSlider.key).toBe(plainSlider.key);
    });

    it('falls back from replacement authoring to the base component fields', () => {
      const base = probeComponent({
        id: 'example/widget',
        name: 'widget',
        props: { label: { kind: 'string' } },
        authoring: { title: { en: 'Widget' }, description: { en: 'Base widget' }, category: 'data', insertText: '<widget label="Sample">' },
      });
      const replacer = probeComponent({
        ...base,
        version: '1.1.0',
        replaces: { id: base.id, version: base.version },
        authoring: { title: { en: 'Widget Pro' } },
      });
      const config = createLocalConfig({ presets: [], components: [base, replacer] });
      const definition = config.registry.find((item) => item.name === 'widget');
      expect(definition?.version).toBe('1.1.0');
      expect(definition?.authoring).toEqual({
        title: { en: 'Widget Pro' },
        description: { en: 'Base widget' },
        category: 'data',
        insertText: '<widget label="Sample">',
      });
      expect(createLocalComponentCatalog(config, 'en').find((item) => item.name === 'widget')).toMatchObject({
        title: 'Widget Pro',
        description: 'Base widget',
        category: 'data',
        insertText: '<widget label="Sample">',
      });

      const variant = createLocalConfig({
        presets: [],
        components: [
          probeComponent({ ...base, authoring: { title: { en: 'Other' } } }),
          probeComponent({ ...replacer, authoring: { description: { en: 'Other' } } }),
        ],
      });
      expect(variant.key).toBe(config.key);
      expect(variant.replacements).toEqual(config.replacements);
    });

    it('ships disjoint named packs and resolves pack dependencies', () => {
      const controls = createLocalConfig({ presets: [controlsPack] });
      expect(controls.registry.some((item) => item.name === 'slider')).toBe(true);
      expect(controls.registry.some((item) => item.name === 'chart')).toBe(false);
      const visuals = createLocalConfig({ presets: [visualsPack, dataPack] });
      expect(visuals.registry.some((item) => item.name === 'chart')).toBe(true);
      expect(visuals.registry.some((item) => item.name === 'table')).toBe(true);
      expect(() => createLocalConfig({ presets: [defaultPreset, controlsPack] })).toThrow(/declared more than once/);
    });

    it('compiles components supplied only by a custom preset', () => {
      const only = makePreset('example/only', [probeComponent({ id: 'example/probe', name: 'probe' })]);
      const config = createLocalConfig({ presets: [only] });
      const compiled = createStandardCompiler({ config }).compile('<probe>');
      expect(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics)).toBe(true);
      expect(createStandardCompiler({ config: createLocalConfig({ presets: [] }) }).compile('<probe>').ok).toBe(false);
    });

    it('applies an explicit slider replacement and selects its React implementation', () => {
      const sliderPro = sliderReplacement();
      const config = createLocalConfig({ components: [sliderPro] });
      expect(config.registry.find((item) => item.name === 'slider')?.version).toBe('1.1.0');
      expect(config.replacements).toHaveLength(1);
      expect(config.replacements[0]).toMatchObject({
        id: baseSlider.id,
        name: 'slider',
        fromVersion: baseSlider.version,
        toVersion: '1.1.0',
      });
      expect(config.key).not.toBe(createLocalConfig().key);

      const implementation = defineReactComponent(sliderPro, { render: () => null });
      const reactConfig = createReactConfig(config, { components: [implementation] });
      expect(reactConfig.components).toHaveLength(1);
      const selected = reactConfig.implementations.find((item) => item.definition.name === 'slider');
      expect(selected?.definition.version).toBe('1.1.0');
      expect(selected?.digest).toBe(localComponentDigest(sliderPro));
    });

    it('rejects incompatible replacements', () => {
      const changedProp = sliderReplacement({ props: { ...baseSlider.props, min: { ...baseSlider.props.min, default: 1 } } });
      expect(() => createLocalConfig({ components: [changedProp] })).toThrow(/changed the semantics of prop "min"/);
      const downgraded = sliderReplacement({ capabilities: { ...baseSlider.capabilities, offline: false } });
      expect(() => createLocalConfig({ components: [downgraded] })).toThrow(/downgraded a declared capability/);
      expect(() => createLocalConfig({ components: [sliderReplacement(), sliderReplacement({ version: '1.2.0' })] })).toThrow(/more than one replacement/);
      expect(() => createLocalConfig({ components: [sliderReplacement()], presets: [] })).toThrow(/no base contribution/);
      expect(() => createLocalConfig({ components: [sliderReplacement()], replacements: 'forbid' })).toThrow(/forbidden/);
    });

    it('selects resources by active registry and replacement ownership', () => {
      const sliderPro = sliderReplacement({ styles: ['example/slider-pro.css'] });
      const implementation = defineReactComponent(sliderPro, { render: () => null });
      const host = createReactHost({
        components: [implementation],
        resources: [{ id: 'example/slider-pro.css', css: '.local-document .slider-pro { color: red; }' }],
      });
      expect(host.resources.map((item) => item.id)).toEqual(['example/slider-pro.css']);
      expect(() => createReactHost({ components: [implementation] })).toThrow(/missing style resource example\/slider-pro.css/);
    });

    it('reads a v1 configuration through the compatibility profile', () => {
      const probe = probeComponent();
      const legacy = {
        protocol: 'rhemlet-config/v1',
        presets: [{ id: DEFAULT_PRESET_ID, version: DEFAULT_PRESET_VERSION }],
        components: [probe],
        themes: [],
      };
      const config = readLocalConfig(legacy);
      expect(config.protocol).toBe('rhemlet-config/v2');
      expect(config.legacyKeys.length).toBeGreaterThan(0);
      expect(config.legacyKeys[0].profile).toBe('rhemlet-config/v1');
      const document = { componentConfigKey: config.legacyKeys[0].key } as LocalDocument;
      expect(validateLocalDocumentConfig(document, config)).toEqual([]);
      expect(() => readLocalConfig({
        ...legacy,
        components: [probeComponent({ id: 'example/v1-replacer', name: 'v1-replacer', replaces: { id: 'example/v1-replacer' } })],
      })).toThrow(/replaces is not supported/);
    });

    it('reads an authentic pre-rename reactive-md-config/v1 configuration and validates its rmd- key', () => {
      const probe = { ...probeComponent(), protocol: 'reactive-md-component/v1' };
      const legacy = {
        protocol: 'reactive-md-config/v1',
        presets: [{ id: 'reactive-md/default', version: '0.7.0' }],
        components: [probe],
        themes: [],
      };
      const config = readLocalConfig(legacy);
      expect(config.protocol).toBe('rhemlet-config/v2');
      const alias = config.legacyKeys.find((entry) => entry.profile === 'reactive-md-config/v1');
      expect(alias).toBeDefined();
      expect(alias?.key).toBe('rmd-b7f5b3254baf7f92');
      expect(createStandardCompiler({ config: legacy as unknown as LocalConfig }).compile('<probe>').ok).toBe(true);
      const document = { componentConfigKey: alias?.key } as LocalDocument;
      expect(validateLocalDocumentConfig(document, config)).toEqual([]);
      expect(() => readLocalConfig({
        ...legacy,
        components: [probeComponent({ id: 'example/v1-replacer', name: 'v1-replacer', replaces: { id: 'example/v1-replacer' } })],
      })).toThrow(/replaces is not supported/);
    });

    it('rebuilds pre-rename v2 assemblies without trusting supplied aliases or changing authored strings', () => {
      const probe = probeComponent({ props: { label: { kind: 'string', default: 'reactive-md/example' } } });
      const config = createLocalConfig({ presets: [], components: [probe] });
      const historical = {
        protocol: 'reactive-md-config/v2',
        key: 'forged',
        legacyKeys: [{ profile: 'reactive-md-config/v2', key: 'forged' }],
        assembly: {
          ...config.assembly, protocol: 'reactive-md-assembly/v1',
          components: [{ ...probe, protocol: 'reactive-md-component/v1' }],
        },
      };
      const converted = readLocalConfig(historical);
      expect(converted).toEqual(config);
      expect(createStandardCompiler({ config: historical as unknown as LocalConfig }).compile('<probe>').ok).toBe(true);
    });

    it('reads a non-default legacy identity only through an exact profile hit', () => {
      const profile: LocalCompatProfile = {
        name: 'test/legacy-default@0.6.9',
        protocol: 'rhemlet-config/v1',
        sdkRange: '0.6.9',
        targetProtocol: 'rhemlet-config/v2',
        targetSdkRange: '0.7.0',
        preset: { id: 'rhemlet/legacy-default', version: '0.6.9' },
        legacyKeys: [{ profile: 'rhemlet-config/v1', algorithm: 'external-components/v1' }],
        source: 'test-only profile; no released SDK is claimed',
      };
      const legacy = {
        protocol: 'rhemlet-config/v1',
        presets: [{ id: 'rhemlet/legacy-default', version: '0.6.9' }],
        components: [],
        themes: [],
      };
      expect(() => readLocalConfig(legacy)).toThrow(/local\.config\.migration-unsupported/);
      const config = readLocalConfig(legacy, [profile]);
      expect(config.protocol).toBe('rhemlet-config/v2');
      expect(config.presets).toMatchObject([{ id: 'rhemlet/legacy-default', version: '0.6.9' }]);
      const alias = config.legacyKeys.find((entry) => entry.profile === 'rhemlet-config/v1');
      expect(alias).toBeDefined();
      expect(alias?.key).not.toBe(config.key);
    });

    it('reports an unsupported legacy identity as a migration diagnostic', () => {
      expect(() => readLocalConfig({
        protocol: 'rhemlet-config/v1',
        presets: [{ id: 'rhemlet/unknown-default', version: '1.0.0' }],
        components: [],
        themes: [],
      })).toThrow(/local\.config\.migration-unsupported/);
    });

    it('seals bundles and restoration requirements with the assembly identity', () => {
      const config = createLocalConfig();
      const compiled = createStandardCompiler({ config }).compile('# Title');
      expect(compiled.ok).toBe(true);
      if (!compiled.ok) return;
      const manifest = createLocalBundleManifest('window.ready = true;', config);
      expect(manifest.assembly?.configKey).toBe(config.key);
      expect(manifest.assembly?.components.length).toBe(config.registry.length);
      expect(manifest.seal).toMatch(/^rhm-/);

      const requirements = createLocalRestorationRequirements(compiled.document, config, 'offline');
      expect(requirements.assembly?.configKey).toBe(config.key);
      expect(validateLocalRestorationRequirements(requirements, { config, source: compiled.document.source })).toEqual([]);
      expect(validateLocalRestorationRequirements({ ...requirements, assembly: undefined }, { config, source: compiled.document.source })).toEqual([]);
      expect(validateLocalRestorationRequirements({ ...requirements, configKey: 'rmd-0000000000000000' }, { config, source: compiled.document.source })
        .some((item) => item.code === 'local.extension.restore-config')).toBe(true);
    });

    it('keeps resource conflicts and component CSS validation explicit', () => {
      const pkg = defineReactComponentPackage({
        id: 'example/rating',
        name: 'rating',
        version: '1.0.0',
        capabilities: { ...ALL_CAPABILITIES },
        css: '.local-document .rating { color: var(--ink); }',
        render: () => null,
      });
      const host = createReactHost({ packages: [pkg] });
      expect(host.resources.map((item) => item.id)).toEqual(['example/rating.css']);
      expect(() => createReactHost({
        packages: [pkg],
        resources: [{ id: 'example/rating.css', css: '.different {}' }],
      })).toThrow(/conflicting contents/);
    });
  });

  describe('layout and data pack ownership', () => {
    it('declares the column component only in the data pack', () => {
      expect(layoutPack.components.some((item) => item.name === 'column')).toBe(false);
      expect(dataPack.components.some((item) => item.name === 'column')).toBe(true);
      expect(() => createLocalConfig({ presets: [layoutPack, dataPack] })).not.toThrow();
      const host = createReactHost({ presets: [layoutReactPack, dataReactPack] });
      expect(host.config.registry.filter((item) => item.name === 'column')).toHaveLength(1);
    });

    it('keeps column and table styles in a derived data preset', () => {
      const derived = deriveLocalPreset(dataPack, { include: ['data-table', 'column'] });
      expect(derived.components.map((item) => item.name)).toEqual(['data-table', 'column']);
      const derivedReact = deriveLocalReactPreset(dataReactPack, { include: ['data-table', 'column'] });
      const host = createReactHost({ presets: [derivedReact] });
      expect(host.config.registry.map((item) => item.name)).toEqual(['data-table', 'column']);
      expect(host.config.registry.filter((item) => item.name === 'column')).toHaveLength(1);
      expect(host.css).toContain('.local-visual-table');
    });
  });
});

describe('host component bindings', () => {
  const RATING: LocalHostComponentSchema = {
    name: 'host-rating',
    form: 'leaf',
    props: { label: { kind: 'string' } },
    binding: { kind: 'number', min: 0, max: 5, step: 1 },
  };

  function compileHostDoc(source: string, hostComponents: readonly LocalHostComponentSchema[] = [RATING]): LocalDocument {
    const result = compileLocal(source, { hostComponents });
    if (!result.ok) throw new Error(result.diagnostics.map((item) => `${item.code}: ${item.message}`).join('\n'));
    return result.document;
  }

  function hostNode(document: LocalDocument, index = 0): LocalNode {
    const found = flattenNodes(document.nodes).filter((node) => node.type === 'hostComponent')[index];
    if (!found) throw new Error('Missing host component');
    return found;
  }

  const SHARED = [
    '<host-rating bind="rating" label="Course rating" initial="4">',
    '<number bind="rating" label="Numeric rating" min="0" max="5" step="1">',
    '',
    'Rating: {{ rating }}',
  ].join('\n');

  it.each([
    ['min-length="3"', 'a', 'local.initial.length'],
    ['max-length="2"', 'abc', 'local.initial.length'],
    ['type="email"', 'invalid', 'local.initial.email'],
  ])('validates a host initial against shared input %s', (constraint, initial, code) => {
    const result = compileLocal([
      `<input bind="value" label="Value" ${constraint}>`,
      `<host-text bind="value" initial="${initial}">`,
    ].join('\n'), { hostComponents: [{ name: 'host-text', form: 'leaf', props: {}, binding: { kind: 'string' } }] });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((item) => item.code)).toContain(code);
  });

  it('accepts a host initial satisfying every shared text control', () => {
    const document = compileHostDoc([
      '<input bind="value" label="Value" min-length="3">',
      '<textarea bind="value" label="Text" max-length="5">',
      '<host-text bind="value" initial="abcd">',
    ].join('\n'), [{ name: 'host-text', form: 'leaf', props: {}, binding: { kind: 'string' } }]);
    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.getParameter('value')).toBe('abcd');
      expect(runtime.setParameters(runtime.getParameters())).toEqual([]);
    } finally {
      runtime.dispose();
    }
  });

  it('keeps matching choice bindings and defaults valid', () => {
    const document = compileHostDoc('<select bind="value" label="Choice"><option value="a">A</option><option value="b">B</option></select>\n<host-choice bind="value">', [
      { name: 'host-choice', form: 'leaf', props: {}, binding: { kind: 'string', options: ['a', 'b'], initialRule: 'first-option' } },
    ]);
    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.getParameter('value')).toBe('a');
      expect(runtime.setParameters(runtime.getParameters())).toEqual([]);
    } finally {
      runtime.dispose();
    }
  });

  it('requires host and built-in numeric owners to agree on dynamic bounds', () => {
    const result = compileLocal('<number bind="limit" label="Limit" initial="5">\n<number bind="n" label="N" max="{{ limit }}">\n<host-number bind="n">', {
      hostComponents: [{ name: 'host-number', form: 'leaf', props: {}, binding: { kind: 'number' } }],
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((item) => item.code)).toContain('local.binding.constraint');
  });

  it.each([false, true])('rejects sharing an exclusive host in either order (reverse=%s)', (reverse) => {
    const tags = ['<host-one bind="n">', '<host-two bind="n">'];
    const result = compileLocal((reverse ? tags.reverse() : tags).join('\n'), {
      hostComponents: [
        { name: 'host-one', form: 'leaf', props: {}, binding: { kind: 'number', exclusive: true } },
        { name: 'host-two', form: 'leaf', props: {}, binding: { kind: 'number' } },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((item) => item.code)).toContain('local.binding.exclusive');
  });

  it('preserves built-in exclusive bindings when adding a host owner', () => {
    const result = compileLocal('<timer bind="n" label="Timer" duration="60">\n<host-number bind="n">', {
      hostComponents: [{ name: 'host-number', form: 'leaf', props: {}, binding: { kind: 'number', min: 0, max: 60 } }],
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((item) => item.code)).toContain('local.binding.exclusive');
  });

  it('preserves the exclusive ownership of built-in slots', () => {
    const result = compileLocal('<range-slider bind-start="n" label="Range">\n<host-number bind="n">', {
      hostComponents: [{ name: 'host-number', form: 'leaf', props: {}, binding: { kind: 'number', min: 0, max: 100 } }],
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((item) => item.code)).toContain('local.binding.exclusive');
  });

  it.each(['<date bind="value" label="Date">', '<select bind="value" label="Choice"><option value="a">A</option></select>'])(
    'rejects a host text binding sharing an incompatible family: %s',
    (builtin) => {
      const result = compileLocal(`${builtin}\n<host-text bind="value" initial="invalid">`, {
        hostComponents: [{ name: 'host-text', form: 'leaf', props: {}, binding: { kind: 'string' } }],
      });
      expect(result.ok).toBe(false);
      expect(result.diagnostics.map((item) => item.code)).toContain('local.binding.type');
    },
  );

  it.each([
    { kind: 'string', initialRule: 'false' },
    { kind: 'string', initialRule: 'min' },
    { kind: 'string', initialRule: 'nearest-zero' },
    { kind: 'string', initialRule: 'first-option' },
    { kind: 'string', options: ['a', 'b'], initialRule: 'empty' },
    { kind: 'string', options: ['a', 'b'], initialRule: 'false' },
  ])('rejects incompatible string initial rules: %j', (binding) => {
    const result = compileLocal('<host-text bind="value">', {
      hostComponents: [{ name: 'host-text', form: 'leaf', props: {}, binding } as LocalHostComponentSchema],
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((item) => item.code)).toContain('local.options.invalid');
  });

  it('shares a scalar binding with a built-in control', () => {
    const document = compileHostDoc(SHARED);
    const binding = document.bindings.rating;
    expect(binding).toMatchObject({ type: 'number', initial: 4, min: 0, max: 5, step: 1 });
    expect(binding.nodeIds).toHaveLength(2);
    const runtime = createLocalRuntime(document);
    try {
      const [rating, numeric] = [hostNode(document), flattenNodes(document.nodes).find((node) => node.name === 'number')!];
      expect(runtime.get(rating)).toBe(4);
      expect(runtime.set(rating, 5)).toEqual([]);
      expect(runtime.get(numeric)).toBe(5);
      expect(runtime.evaluate('rating * 2')).toBe(10);
      expect(runtime.getParameters()).toEqual({ rating: 5 });
      expect(runtime.set(numeric, 3)).toEqual([]);
      expect(runtime.get(rating)).toBe(3);
      expect(runtime.set(rating, 6).map((item) => item.code)).toEqual(['local.runtime.value']);
      expect(runtime.get(rating)).toBe(3);
      runtime.reset(rating);
      expect(runtime.get(rating)).toBe(4);
    } finally {
      runtime.dispose();
    }
  });

  it('rejects mismatched constraints and families', () => {
    const mismatch = compileLocal('<host-rating bind="rating">\n<number bind="rating" label="N" min="0" max="6">', {
      hostComponents: [RATING],
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.diagnostics.map((item) => item.code)).toContain('local.binding.constraint');

    const family = compileLocal('<host-rating bind="rating">\n<input bind="rating" label="I">', {
      hostComponents: [RATING],
    });
    expect(family.ok).toBe(false);
    expect(family.diagnostics.map((item) => item.code)).toContain('local.binding.type');
  });

  it('validates static initial values and duplicate initials', () => {
    const outOfRange = compileLocal('<host-rating bind="rating" initial="7">', { hostComponents: [RATING] });
    expect(outOfRange.ok).toBe(false);
    expect(outOfRange.diagnostics.map((item) => item.code)).toContain('local.initial.range');

    const duplicate = compileLocal('<host-rating bind="rating" initial="3">\n<number bind="rating" label="N" initial="2" min="0" max="5">', {
      hostComponents: [RATING],
    });
    expect(duplicate.ok).toBe(false);
    expect(duplicate.diagnostics.map((item) => item.code)).toContain('local.initial.duplicate');
  });

  it('keeps host state internal without a bind attribute', () => {
    const document = compileHostDoc('<host-rating label="Internal" initial="2">');
    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.parameterNames()).toEqual([]);
      const rating = hostNode(document);
      expect(runtime.set(rating, 3)).toEqual([]);
      expect(runtime.get(rating)).toBe(3);
      expect(runtime.getParameters()).toEqual({});
    } finally {
      runtime.dispose();
    }
  });

  it('supports inline and container forms with normal Markdown children', () => {
    const schema: LocalHostComponentSchema[] = [
      { name: 'host-mark', form: 'inline', props: {} },
      { name: 'host-box', form: 'container', props: {} },
    ];
    const document = compileHostDoc([
      'Text <host-mark>inside</host-mark> continues.',
      '',
      '<host-box>',
      '## Nested heading',
      '',
      '<number bind="n" label="N" initial="2">',
      '</host-box>',
      '',
      '{{ n }}',
    ].join('\n'), schema);
    const marks = flattenNodes(document.nodes).filter((node) => node.type === 'hostComponent');
    expect(marks.map((item) => item.name)).toEqual(['host-mark', 'host-box']);
    expect(marks[0].children?.[0]?.type).toBe('text');
    expect(marks[1].children?.some((child) => child.type === 'heading')).toBe(true);
    expect(document.bindings.n).toBeDefined();
  });

  it('reports leaf body content and keeps worker-safe plain data', () => {
    const bad = compileLocal('<host-rating>body</host-rating>', { hostComponents: [RATING] });
    expect(bad.ok).toBe(false);
    expect(bad.diagnostics.map((item) => item.code)).toContain('local.host.structure');
    expect(() => structuredClone(compileHostDoc(SHARED))).not.toThrow();
  });

  it('validates host schema forms and bindings', () => {
    const invalid = (schema: unknown): string[] =>
      compileLocal('x', { hostComponents: [schema as LocalHostComponentSchema] }).diagnostics.map((item) => item.code);
    expect(invalid({ name: 'host-x', form: 'block', props: {} })).toContain('local.options.invalid');
    expect(invalid({ name: 'host-x', form: 'leaf', props: {}, binding: { kind: 'object' } })).toContain('local.options.invalid');
    expect(invalid({ name: 'host-x', form: 'leaf', props: {}, binding: { kind: 'number', min: 5, max: 1 } })).toContain('local.options.invalid');
    expect(invalid({ name: 'host-x', form: 'leaf', props: { bind: { kind: 'string' } }, binding: { kind: 'number' } })).toContain('local.options.invalid');
  });
});

describe('host component compilation, worker, and scheduler', () => {
  type HostProps = LocalHostComponentSchema['props'];

  const hostSchema = (name: string, props: HostProps = {}): LocalHostComponentSchema => ({ name, form: 'leaf', props });

  const widgetSchema = (extra: Readonly<Record<string, LocalHostPropSchema>> = {}): LocalHostComponentSchema =>
    hostSchema('host-widget', { kind: { kind: 'string', required: true }, ref: { kind: 'string', required: true }, ...extra });

  function expectFailureCode(
    result: ReturnType<typeof compileLocal>,
    code: string,
  ): Extract<ReturnType<typeof compileLocal>, { ok: false }> {
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected compilation to fail');
    expect(result.diagnostics.some((item) => item.code === code)).toBe(true);
    return result;
  }

  const widgetCompile = (attrs: string, props: Readonly<Record<string, LocalHostPropSchema>> = {}) =>
    compileLocal(`<host-widget kind="a" ref="r" ${attrs}/>`, { hostComponents: [widgetSchema(props)] });

  function minimumBudget(source: string, hostComponents: readonly LocalHostComponentSchema[]): number {
    for (let budget = 1; budget <= 12; budget += 1) {
      if (compileLocal(source, { hostComponents, limits: { maxSyntaxNodes: budget } }).ok) return budget;
    }
    throw new Error('No syntax-node budget up to 12 compiled the source');
  }

  describe('host component compilation', () => {
    it('keeps unknown tags on the fallback path when no host schema is supplied', () => {
      const source = '<host-widget kind="a" ref="r"/>';
      const result = compileLocal(source);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const nodes = flattenNodes(result.document.nodes);
      expect(nodes.map((node) => node.type)).toEqual(['fallback']);
      expect(nodes[0].value).toBe(source);
      expect(nodes[0].attrs).toBeUndefined();
      expect(result.diagnostics).toEqual([expect.objectContaining({ code: 'local.component.unknown', severity: 'warning' })]);
      expect(result.document.bindings).toEqual({});
    });

    it('recognizes a declared host component as one node with raw attributes', () => {
      const source = '<host-widget kind="weather" ref="berlin" title="Now"/>';
      const result = compileLocal(source, { hostComponents: [widgetSchema({ title: { kind: 'string' } })] });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const nodes = flattenNodes(result.document.nodes);
      expect(nodes).toHaveLength(1);
      expect(nodes[0]).toMatchObject({ type: 'hostComponent', name: 'host-widget', attrs: { kind: 'weather', ref: 'berlin', title: 'Now' }, children: [] });
      expect(result.diagnostics.some((item) => item.code === 'local.component.unknown')).toBe(false);
    });

    it('rejects a property kind outside string/number/boolean/enum', () => {
      const failure = expectFailureCode(
        compileLocal('x', { hostComponents: [hostSchema('host-widget', { when: { kind: 'date' as never } })] }),
        'local.options.invalid',
      );
      expect(failure.diagnostics[0].message).toContain('date');
    });

    it('rejects a host name that collides with an author component', () => {
      expectFailureCode(compileLocal('x', { hostComponents: [hostSchema('slider')] }), 'local.options.invalid');
    });

    it.each(['div', 'span', 'a', 'img', 'h1'])('rejects a host name that collides with a P0 HTML tag: %s', (name) => {
      expectFailureCode(compileLocal('x', { hostComponents: [hostSchema(name)] }), 'local.options.invalid');
    });

    it('rejects duplicate host names', () => {
      expectFailureCode(compileLocal('x', { hostComponents: [hostSchema('host-widget'), hostSchema('host-widget')] }), 'local.options.invalid');
    });

    it('rejects more than the maximum number of host components', () => {
      const schemas = Array.from({ length: MAX_LOCAL_HOST_COMPONENTS + 1 }, (_, index) => hostSchema(`host-${index}`));
      expectFailureCode(compileLocal('x', { hostComponents: schemas }), 'local.options.invalid');
    });

    it.each(['Host_Widget', 'host_widget', 'Host', '-host', 'host-'])(
      'rejects a host name that is not lowercase kebab-case: %s',
      (name) => { expectFailureCode(compileLocal('x', { hostComponents: [hostSchema(name)] }), 'local.options.invalid'); },
    );

    it('rejects a document attribute outside a declared enum', () => {
      expectFailureCode(widgetCompile('mode="c"', { mode: { kind: 'enum', enum: ['a', 'b'] } }), 'local.host.attribute');
    });

    it('rejects a missing required attribute', () => {
      expectFailureCode(widgetCompile('', { label: { kind: 'string', required: true } }), 'local.host.attribute');
    });

    it('rejects an interpolation in a static string attribute', () => {
      expectFailureCode(widgetCompile('label="{{ 1 + 1 }}"', { label: { kind: 'string', static: true } }), 'local.host.attribute');
    });

    it.each([
      ['mixed literal text', 'label="pre {{ 1 + 1 }} post"'],
      ['an unterminated interpolation', 'label="{{ 1 + 1"'],
      ['multiple interpolations', 'label="{{ 1 + 1 }}{{ 2 }}"'],
    ])('rejects %s when a pattern is declared', (_name, attrs) => {
      const failure = expectFailureCode(widgetCompile(attrs, { label: { kind: 'string', pattern: '^[a-z]+$' } }), 'local.host.attribute');
      expect(failure.diagnostics.some((item) => item.messageKey === 'local.host.attribute.interpolation')).toBe(true);
    });

    it('accepts one full interpolation in place of a pattern literal', () => {
      expect(widgetCompile('label="{{ 1 + 1 }}"', { label: { kind: 'string', pattern: '^[a-z]+$' } }).ok).toBe(true);
    });

    it('rejects a string attribute that does not match its pattern', () => {
      expectFailureCode(widgetCompile('code="ABC"', { code: { kind: 'string', pattern: '^[a-z]+$' } }), 'local.host.attribute');
    });

    it.each(['^(a+)+$', '(a|aa)+$', '(a{1,1000}){1,1000}', '(?=a)b', '\\1'])(
      'rejects a backtracking-prone pattern: %s',
      (pattern) => {
        expectFailureCode(
          compileLocal('x', { hostComponents: [hostSchema('host-widget', { value: { kind: 'string', pattern } })] }),
          'local.options.invalid',
        );
      },
    );

    it('accepts a linear-time-safe pattern', () => {
      expect(widgetCompile('code="abc-123"', { code: { kind: 'string', pattern: '^[a-z]+-\\d{3}$' } }).ok).toBe(true);
      expect(widgetCompile('code="abab-123"', { code: { kind: 'string', pattern: '^(ab)+-\\d{3}$' } }).ok).toBe(true);
      expect(widgetCompile('code="abcabc-123"', { code: { kind: 'string', pattern: '^(?:abc)+-\\d{3}$' } }).ok).toBe(true);
    });

    it('applies the shared string budget to host attributes before pattern work', () => {
      const failure = expectFailureCode(
        widgetCompile(`label="${'x'.repeat(MAX_LOCAL_STRING_LENGTH + 1)}"`, { label: { kind: 'string' } }),
        'local.budget.attribute',
      );
      expect(failure.diagnostics[0].message).toContain(String(MAX_LOCAL_STRING_LENGTH));
    });

    it('carries the schema failure reason into formatted diagnostics', () => {
      const result = compileLocal('x', { hostComponents: [hostSchema('host-widget', { when: { kind: 'date' as never } })] });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      const diagnostic = result.diagnostics[0];
      expect(diagnostic.params?.detail).toContain('date');
      const text = formatLocalDiagnostic(diagnostic, 'en');
      expect(text).not.toContain('{detail}');
      expect(text).toContain('date');
    });

    it('rejects a non-numeric value for a number attribute', () => {
      expectFailureCode(widgetCompile('count="abc"', { count: { kind: 'number' } }), 'local.host.attribute');
    });

    it('rejects a non-boolean value for a boolean attribute', () => {
      expectFailureCode(widgetCompile('active="yes"', { active: { kind: 'boolean' } }), 'local.host.attribute');
    });

    it('accepts interpolation in an attribute without the static flag', () => {
      const result = widgetCompile('nodata="{{ 1 + 1 }}"', { nodata: { kind: 'string' } });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.diagnostics.some((item) => item.code === 'local.host.attribute')).toBe(false);
      expect(flattenNodes(result.document.nodes).find((item) => item.type === 'hostComponent')?.attrs?.nodata).toBe('{{ 1 + 1 }}');
    });

    it('charges exactly one syntax node for the host component', () => {
      const schemas = [widgetSchema()];
      const plainBudget = minimumBudget('text', schemas);
      const hostSource = 'text\n\n<host-widget kind="a" ref="r"/>';
      const hostBudget = minimumBudget(hostSource, schemas);
      expect(hostBudget).toBe(plainBudget + 1);

      const below = compileLocal(hostSource, { hostComponents: schemas, limits: { maxSyntaxNodes: hostBudget - 1 } });
      expect(below.ok).toBe(false);
      if (!below.ok) expect(below.diagnostics.some((item) => item.code === 'local.budget')).toBe(true);

      const result = compileLocal(hostSource, { hostComponents: schemas, limits: { maxSyntaxNodes: hostBudget } });
      expect(result.ok).toBe(true);
      if (result.ok) expect(flattenNodes(result.document.nodes).filter((node) => node.type === 'hostComponent')).toHaveLength(1);
    });
  });

  describe('host components in the compile worker', () => {
    it('carries a structured-clone-safe schema request', () => {
      const request: LocalCompileRequest = {
        id: 1,
        source: '<host-widget kind="a" ref="r"/>',
        options: { hostComponents: [widgetSchema()] },
      };
      expect(structuredClone(request).options?.hostComponents).toEqual(request.options?.hostComponents);
    });

    it('compiles a request carrying hostComponents and returns a hostComponent node', () => {
      const scope = createWorkerScope();
      startLocalCompileWorker(scope);
      scope.onmessage!(requestEvent({ id: 3, source: '<host-widget kind="a" ref="r"/>', options: { hostComponents: [widgetSchema()] } }));
      expect(scope.messages).toHaveLength(1);
      const response = scope.messages[0];
      expect(response.ok).toBe(true);
      if (!response.ok || !response.result.ok) return;
      expect(flattenNodes(response.result.document.nodes).map((node) => node.type)).toEqual(['hostComponent']);
    });
  });

  describe('host components in the compile scheduler', () => {
    const successResult = (source: string): LocalCompileResult => ({
      ok: true,
      document: { syntax: 'local', source, nodes: [], initialState: {}, bindings: {} },
      diagnostics: [],
    });

    const bigIntSchema = (required: boolean): LocalHostComponentSchema => ({
      name: 'host-widget',
      form: 'leaf',
      props: {
        value: { kind: 'boolean', required },
        extra: { kind: 'string', note: 1n } as unknown as LocalHostPropSchema,
      },
    });

    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('posts options.hostComponents in the compile request', () => {
      const worker = new FakeWorker();
      const scheduler = new LocalCompileScheduler({ createWorker: () => worker, onResult: () => {} });
      try {
        const hostComponents = [widgetSchema()];
        scheduler.schedule('<host-widget kind="a" ref="r"/>', { hostComponents });
        vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
        expect(worker.messages).toHaveLength(1);
        expect(worker.messages[0].options?.hostComponents).toEqual(hostComponents);
      } finally {
        scheduler.dispose();
      }
    });

    it('distinguishes schemas that carry BigInt metadata', () => {
      expect(localCompileOptionsKey({ hostComponents: [bigIntSchema(false)] }))
        .not.toBe(localCompileOptionsKey({ hostComponents: [bigIntSchema(true)] }));
    });

    it('drops a stale result when schemas differ only past JSON.stringify', () => {
      const worker = new FakeWorker();
      const results: LocalCompileOutcome[] = [];
      const scheduler = new LocalCompileScheduler({ createWorker: () => worker, onResult: (outcome) => results.push(outcome) });
      const first = { hostComponents: [bigIntSchema(false)] } as unknown as LocalCompileOptions;
      const second = { hostComponents: [bigIntSchema(true)] } as unknown as LocalCompileOptions;
      try {
        scheduler.schedule('same source', first);
        vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
        expect(worker.messages).toHaveLength(1);

        scheduler.schedule('same source', second);
        vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
        expect(worker.messages).toHaveLength(1);

        worker.receive({ id: worker.messages[0].id, ok: true, result: successResult('same source'), duration: 1 });
        expect(results).toHaveLength(0);
        expect(worker.messages).toHaveLength(2);

        worker.receive({ id: worker.messages[1].id, ok: true, result: successResult('same source'), duration: 1 });
        expect(results).toHaveLength(1);
        expect(results[0].options?.hostComponents).toEqual(second.hostComponents);
      } finally {
        scheduler.dispose();
      }
    });

    it('does not enumerate an oversized schema array while scheduling', () => {
      const worker = new FakeWorker();
      const scheduler = new LocalCompileScheduler({ createWorker: () => worker, onResult: () => {} });
      let indexReads = 0;
      const oversized = new Proxy(new Array<unknown>(MAX_LOCAL_HOST_COMPONENTS + 1), {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key)) indexReads += 1;
          return Reflect.get(target, key, receiver);
        },
      });
      try {
        scheduler.schedule('x', { hostComponents: oversized } as unknown as LocalCompileOptions);
        vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
        expect(indexReads).toBe(0);
        expect(worker.messages).toHaveLength(1);
      } finally {
        scheduler.dispose();
      }
    });
  });
});

describe('component-protocol-1 conformance', () => {
  interface CaseAction {
    bind: string;
    value: LocalValue;
    codes: string[];
    expectedState?: Record<string, LocalValue>;
  }
  interface CaseReset {
    component: string;
    index?: number;
    expectedState: Record<string, LocalValue>;
  }
  interface ProtocolCase {
    id: string;
    component: string;
    source: string;
    ok: boolean;
    codes: string[];
    initial?: Record<string, LocalValue>;
    bindingNames?: string[];
    actions?: CaseAction[];
    reset?: CaseReset;
    text?: string;
    expectedText?: string;
    htmlIncludes?: string[];
    htmlExcludes?: string[];
  }
  interface ProtocolSuite {
    protocolVersion: string;
    syntaxVersion: string;
    cases: ProtocolCase[];
  }

  const protocolSuite = JSON.parse(
    readFileSync(new URL('../examples/conformance/component-protocol-1.json', import.meta.url), 'utf8'),
  ) as ProtocolSuite;

  const ROOT_KEYS = new Set(['protocolVersion', 'syntaxVersion', 'cases']);
  const CASE_KEYS = new Set([
    'id', 'component', 'source', 'ok', 'codes', 'initial', 'bindingNames',
    'actions', 'reset', 'text', 'expectedText', 'htmlIncludes', 'htmlExcludes',
  ]);
  const ACTION_KEYS = new Set(['bind', 'value', 'codes', 'expectedState']);
  const RESET_KEYS = new Set(['component', 'index', 'expectedState']);
  const SUCCESS_KEYS = ['initial', 'bindingNames', 'actions', 'reset', 'text', 'expectedText', 'htmlIncludes', 'htmlExcludes'];
  const COMPONENT_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
  const BIND_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  const isLocalValue = (value: unknown): value is LocalValue =>
    value === null || typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value))
    || (Array.isArray(value) && value.every((entry) => typeof entry === 'string'));
  const isState = (value: unknown): value is Record<string, LocalValue> =>
    isRecord(value) && Object.values(value).every(isLocalValue);
  const isStringArray = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((entry) => typeof entry === 'string' && entry.length > 0);
  const isCodes = (value: unknown): value is string[] =>
    isStringArray(value) && new Set(value).size === value.length;

  function checkKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, path: string, problems: string[]): void {
    for (const key of Object.keys(record)) {
      if (!allowed.has(key)) problems.push(`${path} 含未知字段 ${key}`);
    }
  }

  function validateAction(value: unknown, path: string, problems: string[]): void {
    if (!isRecord(value)) { problems.push(`${path} 必须是对象`); return; }
    checkKeys(value, ACTION_KEYS, path, problems);
    if (typeof value.bind !== 'string' || !BIND_NAME.test(value.bind)) problems.push(`${path}.bind 必须是合法参数名`);
    if (!('value' in value) || !isLocalValue(value.value)) problems.push(`${path}.value 必须是字符串、有限数字、布尔值、null 或字符串数组`);
    if (!isCodes(value.codes)) problems.push(`${path}.codes 必须是去重的非空字符串数组`);
    if ('expectedState' in value && !isState(value.expectedState)) problems.push(`${path}.expectedState 必须是参数状态对象`);
  }

  function validateReset(value: unknown, path: string, problems: string[]): void {
    if (!isRecord(value)) { problems.push(`${path} 必须是对象`); return; }
    checkKeys(value, RESET_KEYS, path, problems);
    if (typeof value.component !== 'string' || !COMPONENT_NAME.test(value.component)) problems.push(`${path}.component 必须是合法组件名`);
    if (!('expectedState' in value) || !isState(value.expectedState)) problems.push(`${path}.expectedState 是必填的状态对象`);
    if ('index' in value) {
      const index = value.index;
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) problems.push(`${path}.index 必须是从 0 开始的安全整数`);
    }
  }

  function validateCase(value: unknown, path: string, ids: Set<string>, problems: string[]): void {
    if (!isRecord(value)) { problems.push(`${path} 必须是对象`); return; }
    checkKeys(value, CASE_KEYS, path, problems);
    if (typeof value.id !== 'string' || value.id.length === 0) problems.push(`${path}.id 必须是非空字符串`);
    else if (ids.has(value.id)) problems.push(`${path}.id 重复：${value.id}`);
    else ids.add(value.id);
    if (typeof value.component !== 'string' || !COMPONENT_NAME.test(value.component)) problems.push(`${path}.component 必须是合法组件名`);
    if (typeof value.source !== 'string') problems.push(`${path}.source 必须是源码字符串`);
    if (typeof value.ok !== 'boolean') problems.push(`${path}.ok 必须是布尔值`);
    if (!isCodes(value.codes)) problems.push(`${path}.codes 必须是去重的非空字符串数组`);
    if ('initial' in value && !isState(value.initial)) problems.push(`${path}.initial 必须是参数状态对象`);
    if ('bindingNames' in value) {
      if (!Array.isArray(value.bindingNames)) problems.push(`${path}.bindingNames 必须是字符串数组`);
      else if (new Set(value.bindingNames).size !== value.bindingNames.length) problems.push(`${path}.bindingNames 不能重复`);
      else if (!value.bindingNames.every((name) => typeof name === 'string' && name.length > 0)) problems.push(`${path}.bindingNames 只能包含非空字符串`);
    }
    if ('actions' in value) {
      if (!Array.isArray(value.actions)) problems.push(`${path}.actions 必须是数组`);
      else value.actions.forEach((action, index) => validateAction(action, `${path}.actions[${index}]`, problems));
    }
    if ('reset' in value) validateReset(value.reset, `${path}.reset`, problems);
    if ('htmlIncludes' in value && !isStringArray(value.htmlIncludes)) problems.push(`${path}.htmlIncludes 只能包含非空字符串`);
    if ('htmlExcludes' in value && !isStringArray(value.htmlExcludes)) problems.push(`${path}.htmlExcludes 只能包含非空字符串`);
    const hasText = 'text' in value;
    const hasExpectedText = 'expectedText' in value;
    if (hasText !== hasExpectedText) problems.push(`${path}.text 与 expectedText 必须成对出现`);
    if (hasText && typeof value.text !== 'string') problems.push(`${path}.text 必须是字符串`);
    if (hasExpectedText && typeof value.expectedText !== 'string') problems.push(`${path}.expectedText 必须是字符串`);
    if (value.ok === false) {
      for (const key of SUCCESS_KEYS) {
        if (key in value) problems.push(`${path}.${key} 不得出现在编译失败的用例中`);
      }
    }
  }

  function formatProblems(input: unknown): string[] {
    const problems: string[] = [];
    if (!isRecord(input)) return ['根对象必须是 JSON 对象'];
    checkKeys(input, ROOT_KEYS, '根对象', problems);
    if (input.protocolVersion !== 'component-protocol-1') problems.push('protocolVersion 必须精确等于 component-protocol-1');
    if (input.syntaxVersion !== 'local-draft-2') problems.push('syntaxVersion 必须精确等于 local-draft-2');
    if (!Array.isArray(input.cases) || input.cases.length === 0) {
      problems.push('cases 必须是非空数组');
      return problems;
    }
    const ids = new Set<string>();
    input.cases.forEach((entry, index) => validateCase(entry, `cases[${index}]`, ids, problems));
    return problems;
  }

  const codesOf = (diagnostics: Diagnostic[]): string[] => [...new Set(diagnostics.map((d) => d.code))].sort();
  const publicBindingNames = (document: LocalDocument): string[] =>
    Object.keys(document.bindings).filter((name) => !name.startsWith('@')).sort();
  const sorted = (values: readonly string[]): string[] => [...values].sort();

  function ownerNode(document: LocalDocument, bind: string): LocalNode {
    const binding = document.bindings[bind];
    if (!binding) throw new Error(`用例引用了不存在的参数 ${bind}`);
    const node = flattenNodes(document.nodes).find((entry) => entry.id === binding.nodeIds[0]);
    if (!node) throw new Error(`参数 ${bind} 没有可写入的控件`);
    return node;
  }

  function findByComponent(document: LocalDocument, name: string, index = 0): LocalNode {
    const found = flattenNodes(document.nodes).filter((node) => node.type === 'component' && node.name === name)[index];
    if (!found) throw new Error(`找不到第 ${index} 个 <${name}>`);
    return found;
  }

  describe('component-protocol-1 fixture format', () => {
    it('declares the protocol and syntax revisions exactly', () => {
      expect(protocolSuite.protocolVersion).toBe('component-protocol-1');
      expect(protocolSuite.syntaxVersion).toBe('local-draft-2');
    });

    it('uses unique ids and only fields allowed by the machine format', () => {
      expect(formatProblems(protocolSuite)).toEqual([]);
    });

    it('covers slider, tabs and plot cases', () => {
      const components = new Set(protocolSuite.cases.map((fixture) => fixture.component));
      for (const component of ['slider', 'tabs', 'plot']) {
        expect(components.has(component), `缺少 ${component} 用例`).toBe(true);
      }
    });

    it('distinguishes successful compilation from rejected sources', () => {
      expect(protocolSuite.cases.some((fixture) => fixture.ok)).toBe(true);
      expect(protocolSuite.cases.some((fixture) => !fixture.ok)).toBe(true);
    });

    const minimalSuite = () => ({
      protocolVersion: 'component-protocol-1',
      syntaxVersion: 'local-draft-2',
      cases: [{ id: 'format-check', component: 'slider', source: '', ok: true, codes: [] } as Record<string, unknown>],
    });
    type FormatSample = ReturnType<typeof minimalSuite>;

    it.each<{ name: string; mutate: (input: FormatSample) => void }>([
      { name: 'unknown case fields', mutate: (input) => { input.cases[0].unexpected = true; } },
      { name: 'missing diagnostic expectations', mutate: (input) => { delete input.cases[0].codes; } },
      { name: 'duplicate ids', mutate: (input) => { input.cases.push({ ...input.cases[0] }); } },
      { name: 'duplicate diagnostic codes', mutate: (input) => { input.cases[0].codes = ['local.type', 'local.type']; } },
      { name: 'unpaired text expectations', mutate: (input) => { input.cases[0].text = '{{ n }}'; } },
      { name: 'actions on failed compilation', mutate: (input) => { input.cases[0].ok = false; input.cases[0].actions = []; } },
      { name: 'object state writes', mutate: (input) => { input.cases[0].actions = [{ bind: 'n', value: {}, codes: [] }]; } },
      { name: 'negative reset indices', mutate: (input) => { input.cases[0].reset = { component: 'slider', index: -1, expectedState: {} }; } },
      { name: 'unknown protocol revisions', mutate: (input) => { input.protocolVersion = 'component-protocol-999'; } },
    ])('rejects $name', ({ mutate }) => {
      const input = minimalSuite();
      expect(formatProblems(input)).toEqual([]);
      mutate(input);
      expect(formatProblems(input).length).toBeGreaterThan(0);
    });
  });

  describe('component-protocol-1 reference cases', () => {
    for (const fixture of protocolSuite.cases) {
      it(fixture.id, () => {
        const result = compileLocal(fixture.source);
        expect(result.ok, JSON.stringify(result.diagnostics)).toBe(fixture.ok);
        expect(codesOf(result.diagnostics)).toEqual(sorted(fixture.codes));

        if (!result.ok) {
          expect(result.diagnostics.some((diagnostic) => diagnostic.severity === 'error')).toBe(true);
          return;
        }
        expect(result.diagnostics.every((diagnostic) => diagnostic.severity === 'warning')).toBe(true);

        const document = result.document;
        const publicNames = publicBindingNames(document);
        if (fixture.bindingNames) expect(publicNames).toEqual(sorted(fixture.bindingNames));
        for (const name of Object.keys(fixture.initial ?? {})) {
          expect(publicNames, `initial 中的 ${name} 不是公开参数`).toContain(name);
        }
        for (const action of fixture.actions ?? []) {
          expect(publicNames, `action 中的 ${action.bind} 不是公开参数`).toContain(action.bind);
        }

        const runtime = createLocalRuntime(document);
        try {
          if (fixture.initial) expect(runtime.snapshot().state).toMatchObject(fixture.initial);
          for (const action of fixture.actions ?? []) {
            const node = ownerNode(document, action.bind);
            const previous = runtime.snapshot();
            const diagnostics = runtime.set(node, action.value);
            expect(codesOf(diagnostics), `写入 ${action.bind} = ${JSON.stringify(action.value)}`).toEqual(sorted(action.codes));
            if (action.codes.length > 0) expect(runtime.snapshot()).toBe(previous);
            for (const id of document.bindings[action.bind].nodeIds) {
              const shared = flattenNodes(document.nodes).find((entry) => entry.id === id)!;
              expect(runtime.get(shared)).toEqual(runtime.snapshot().state[action.bind]);
            }
            if (action.expectedState) expect(runtime.snapshot().state).toMatchObject(action.expectedState);
          }
          if (fixture.reset) {
            runtime.reset(findByComponent(document, fixture.reset.component, fixture.reset.index ?? 0));
            expect(runtime.snapshot().state).toMatchObject(fixture.reset.expectedState);
          }
          if (fixture.text !== undefined) expect(runtime.text(fixture.text)).toBe(fixture.expectedText);
          if (fixture.htmlIncludes?.length || fixture.htmlExcludes?.length) {
            const htmlOut = renderToStaticMarkup(createElement(LocalDocumentView, { document, runtime }));
            for (const needle of fixture.htmlIncludes ?? []) expect(htmlOut, `htmlIncludes 未出现：${needle}`).toContain(needle);
            for (const needle of fixture.htmlExcludes ?? []) expect(htmlOut, `htmlExcludes 不应出现：${needle}`).not.toContain(needle);
          }
        } finally {
          runtime.dispose();
        }
      });
    }
  });
});

describe('portable syntax conformance fixtures', () => {
  interface Fixture {
    name: string;
    source: string;
    ok: boolean;
    initial?: Record<string, LocalValue>;
    bindingNames?: string[];
    actions?: { bind: string; value: LocalValue; codes?: string[] }[];
    codes?: string[];
    text?: string;
    expectedText?: string;
  }

  const syntaxSuite = JSON.parse(
    readFileSync(new URL('../examples/conformance/local-draft-4.json', import.meta.url), 'utf8'),
  ) as { syntaxVersion: string; cases: Fixture[] };

  function findBinding(nodes: LocalNode[], name: string): LocalNode | undefined {
    for (const node of nodes) {
      if (node.attrs?.bind === name) return node;
      const nested = findBinding(node.children ?? [], name);
      if (nested) return nested;
    }
  }

  it.each(syntaxSuite.cases)('$name', (fixture) => {
    expect(LOCAL_SYNTAX_VERSION).toBe(syntaxSuite.syntaxVersion);
    const result = compileLocal(fixture.source);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(fixture.ok);
    expect([...new Set(result.diagnostics.map((diagnostic) => diagnostic.code))].sort())
      .toEqual([...(fixture.codes ?? [])].sort());
    if (!result.ok) return;
    expect(result.diagnostics.every((diagnostic) => diagnostic.severity === 'warning')).toBe(true);
    if (fixture.bindingNames) {
      expect(Object.keys(result.document.bindings).sort()).toEqual([...fixture.bindingNames].sort());
    }
    const runtime = createLocalRuntime(result.document);
    try {
      if (fixture.initial) expect(runtime.snapshot().state).toMatchObject(fixture.initial);
      for (const action of fixture.actions ?? []) {
        const input = findBinding(result.document.nodes, action.bind);
        expect(input, `Missing binding ${action.bind}`).toBeDefined();
        const diagnostics = runtime.set(input!, action.value);
        expect(diagnostics.map((diagnostic) => diagnostic.code).sort()).toEqual([...(action.codes ?? [])].sort());
      }
      if (fixture.text !== undefined) expect(runtime.text(fixture.text)).toBe(fixture.expectedText);
    } finally {
      runtime.dispose();
    }
  });
});

describe('public entry contract', () => {
  it('publishes the local-draft-4 syntax revision as a literal constant', () => {
    const revision: 'local-draft-4' = LOCAL_SYNTAX_VERSION;
    expect(revision).toBe('local-draft-4');
  });

  it('loads the core entry without touching React', async () => {
    vi.resetModules();
    vi.doMock('react', () => {
      throw new Error('the core entry must not load React');
    });
    try {
      const core = await import('../src/index');
      expect(core.LOCAL_SYNTAX_VERSION).toBe('local-draft-4');
      expect(core.LOCAL_STATE_FORMAT).toBe('rhemlet-state/v1');
      expect(core.SHAREABLE_HTML_FORMAT).toBe('rhemlet-html/v1');
      expect(typeof core.compileLocal).toBe('function');
      expect(typeof core.createLocalCompileSession).toBe('function');
      expect(typeof core.createLocalRuntime).toBe('function');
      expect(typeof core.createLocalStateFile).toBe('function');
      expect(typeof core.exportLocalState).toBe('function');
      expect(typeof core.importLocalState).toBe('function');
      expect(typeof core.planLocalStateRetention).toBe('function');
      expect(typeof core.applyLocalStateRetention).toBe('function');
      expect(typeof core.LocalCompileScheduler).toBe('function');
      expect(typeof core.startLocalCompileWorker).toBe('function');
      expect(typeof core.createShareableHtml).toBe('function');
    } finally {
      vi.doUnmock('react');
      vi.resetModules();
    }
  });
});
