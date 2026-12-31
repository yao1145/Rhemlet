import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as parser from '../src/local/parsing/parser';
import {
  LOCAL_CAPABILITY_MANIFEST_FORMAT,
  analyzeLocalSource,
  completeLocalSource,
  createLocalAuthoringLookup,
  createLocalCapabilityManifest,
  createLocalComponentCatalog,
  getNativeComponentCatalog,
  insertLocalComponent,
  insertTemplate,
  localCatalogAncestors,
  localDefinitionAt,
  localDocumentSymbols,
  localPrepareRenameAt,
  localReferencesAt,
  renderNativeSnippet,
  validateLocalComponentInsertTemplates,
} from '../src/authoring';
import { buildLocalProjectHost } from '../src/build';
import { BUILTIN_FUNCTIONS, RESERVED_NAMES, VARIABLE_FUNCTION_NAMES } from '../src/contracts/expression-vocabulary';
import {
  compileLocal,
  formatLocalSource,
  LOCAL_SYNTAX_VERSION,
  renameLocalBinding,
} from '../src/local';
import type {
  AuthorAnalysis,
  LocalCompileOptions,
  LocalHostComponentSchema,
  SourceRange,
} from '../src/local';
import { defaultPreset } from '../src/presets/default';
import { minimalPreset } from '../src/presets/minimal';
import {
  createLocalConfig,
  defineLocalComponent,
  negotiateLocalDocumentExpressions,
  type LocalComponentDefinition,
  type LocalConfig,
  type LocalDocumentExpressionOffer,
  type LocalDocumentExpressionOfferV2,
} from '../src/sdk';
import { LOCAL_ENGINE_VERSION, LOCAL_SDK_VERSION } from '../src/sdk/version';
import fixture from './fixtures/p4-document-expressions.json';

const BOOLEAN_CAPABILITIES = {
  interactive: true,
  static: true,
  ssr: true,
  offline: true,
} as const;

const rating: LocalComponentDefinition = defineLocalComponent({
  id: 'example/rating',
  name: 'rating',
  version: '1.0.0',
  protocol: 'rhemlet-component/v1',
  form: 'leaf',
  props: {
    label: {
      kind: 'string',
      required: true,
      description: { zh: '请评分', en: 'Rate this component' },
    },
    max: { kind: 'number', dynamic: true, default: 5, min: 1, max: 10, integer: true },
  },
  bindings: {
    value: {
      kind: 'number',
      family: 'number',
      bind: 'bind',
      initial: 'initial',
      initialRule: 'nearest-zero',
      constraints: { min: { literal: 0 }, max: { prop: 'max' } },
    },
  },
  capabilities: BOOLEAN_CAPABILITIES,
  styles: ['example/rating.css'],
  requires: { kernel: '>=0.6.0' },
  authoring: {
    title: { zh: '评分', en: 'Rating' },
    description: { zh: '与数字控件共享绑定的评分。', en: 'A rating sharing a numeric binding.' },
    category: 'input',
    insertText: '<rating bind="score" label="Rating" initial="3">',
  },
});

const hint: LocalComponentDefinition = defineLocalComponent({
  id: 'example/hint',
  name: 'hint',
  version: '1.0.0',
  protocol: 'rhemlet-component/v1',
  form: 'container',
  props: { title: { kind: 'string' } },
  capabilities: BOOLEAN_CAPABILITIES,
  authoring: { title: { zh: '提示', en: 'Hint' }, category: 'hint' },
});

const sdkConfig = createLocalConfig({ components: [rating, hint] });

function leafManifest(input: {
  id: string;
  name: string;
  props?: LocalComponentDefinition['props'];
  authoring?: LocalComponentDefinition['authoring'];
  bindings?: LocalComponentDefinition['bindings'];
  children?: LocalComponentDefinition['children'];
  form?: LocalComponentDefinition['form'];
}): LocalComponentDefinition {
  return defineLocalComponent({
    id: input.id,
    name: input.name,
    version: '1.0.0',
    protocol: 'rhemlet-component/v1',
    form: input.form ?? 'leaf',
    props: input.props ?? {},
    ...(input.bindings ? { bindings: input.bindings } : {}),
    ...(input.children ? { children: input.children } : {}),
    capabilities: BOOLEAN_CAPABILITIES,
    ...(input.authoring ? { authoring: input.authoring } : {}),
  });
}

function completeTags(source: string, offset: number, options: LocalCompileOptions) {
  return completeLocalSource(source, offset, options).map((completion) => completion.label);
}

function slices(source: string, ranges: SourceRange[]): string[] {
  return ranges.map((range) => source.slice(range.start, range.end));
}

function tokensOf(source: string, kind: string, options?: LocalCompileOptions): string[] {
  return analyzeLocalSource(source, options).tokens
    .filter((token) => token.kind === kind)
    .map((token) => source.slice(token.range.start, token.range.end));
}

function binding(analysis: AuthorAnalysis, name: string) {
  return analysis.bindings.find((item) => item.name === name);
}

function expectOrderedNonOverlapping(analysis: AuthorAnalysis): void {
  for (let index = 1; index < analysis.tokens.length; index += 1) {
    const previous = analysis.tokens[index - 1];
    const current = analysis.tokens[index];
    expect(previous.range.start).toBeLessThanOrEqual(current.range.start);
    expect(previous.range.end).toBeLessThanOrEqual(current.range.start);
    expect(previous.range.end).toBeGreaterThan(previous.range.start);
    expect(current.range.end).toBeGreaterThan(current.range.start);
  }
}

function offsetOf(source: string, needle: string, occurrence = 0): number {
  let from = 0;
  for (let i = 0; i <= occurrence; i += 1) {
    const index = source.indexOf(needle, from);
    if (index < 0) throw new Error(`Missing "${needle}" occurrence #${occurrence}`);
    if (i === occurrence) return index;
    from = index + needle.length;
  }
  throw new Error('Unreachable');
}

describe('SDK authoring catalog, lookup, and insertion', () => {
  it('skips parsing only when the insertion point cannot be inside a component', () => {
    const source = [
      '<!-- rhemlet: local-draft-4 + macros -->',
      '# Introduction 🚀',
      '<hint>',
      '<number bind="count" label="Test">',
      '</hint>',
    ].join('\r\n\r\n');
    const options = { config: sdkConfig };
    const parse = vi.spyOn(parser, 'parseLocal');
    try {
      const open = source.indexOf('<hint>');
      for (const position of [0, open - 1, source.length, source.length + 1]) {
        expect(localCatalogAncestors(source, position, options)).toEqual([]);
      }
      expect(localCatalogAncestors('only prose and 1 < 2', 10)).toEqual([]);
      expect(parse).not.toHaveBeenCalled();
      expect(localCatalogAncestors(source, open, options)).toEqual(['hint']);
      expect(localCatalogAncestors(source, source.indexOf('label='), options)).toEqual(['hint', 'number']);
      expect(localCatalogAncestors('<panel>\n\nX\n\n</panel>', 0)).toEqual(['panel']);
      expect(localCatalogAncestors('`<panel>`', 3)).toEqual([]);
      expect(parse).toHaveBeenCalledTimes(4);
    } finally { parse.mockRestore(); }
  });

  it('offers each text style and its allowed values in source assistance', () => {
    const tag = createLocalAuthoringLookup().tag('text')!;
    expect(tag.description).toContain('at least one');
    expect(Object.values(tag.props).filter((prop) => prop.required)).toEqual([]);
    const source = '<text ';
    const attributes = completeLocalSource(source, source.length).filter((item) => item.kind === 'attribute');
    expect(attributes.map((item) => item.label)).toEqual(expect.arrayContaining(['color', 'font', 'size']));
    expect(tag.props.size.description).toContain('pixels');
    for (const [name, values] of [['size', ['sm', 'md', 'lg', 'xl']], ['font', ['sans', 'serif', 'mono']]] as const) {
      expect(tag.props[name].values).toEqual(values);
      const value = `<text ${name}="`;
      const suggestions = completeLocalSource(value, value.length).filter((item) => item.kind === 'value');
      expect(suggestions.map((item) => item.label).sort()).toEqual([...values].sort());
    }
  });

  it('reports structural labels as required and attributes with defaults as optional', () => {
    const definition = defineLocalComponent({
      id: 'example/meter',
      name: 'meter',
      version: '1.0.0',
      protocol: 'rhemlet-component/v1',
      form: 'leaf',
      props: { label: { kind: 'string' }, max: { kind: 'number', required: true, default: 100 } },
      bindings: { value: { kind: 'number', family: 'number', bind: 'bind', initial: 'initial', initialRule: 'nearest-zero', required: true } },
      structure: { rule: 'none', label: 'required' },
      capabilities: BOOLEAN_CAPABILITIES,
    });
    const cases = [
      { tag: 'progress', options: undefined },
      { tag: 'meter', options: { config: createLocalConfig({ components: [definition] }) } },
    ];
    for (const { tag, options } of cases) {
      const lookup = createLocalAuthoringLookup(options);
      expect(lookup.attribute(tag, 'label')?.required).toBe(true);
      expect(lookup.attribute(tag, 'max')?.required).toBe(false);
      const source = `<${tag} `;
      const suggestions = completeLocalSource(source, source.length, options);
      expect(suggestions.find((item) => item.label === 'label')?.detail).toBe('string, required');
      expect(suggestions.find((item) => item.label === 'max')?.detail).toBe('number');
    }
    expect(createLocalAuthoringLookup(cases[1].options).attribute('meter', 'bind')?.required).toBe(true);
    expect(compileLocal('<progress value="50" />').diagnostics.some((item) => item.code === 'local.label.required')).toBe(true);
    expect(compileLocal('<progress label="Progress" value="50" />').ok).toBe(true);
  });

  describe('createLocalComponentCatalog', () => {
    const catalog = createLocalComponentCatalog(sdkConfig, 'en');

    it('includes native catalog entries and freezes every entry', () => {
      const number = catalog.find((entry) => entry.name === 'number');
      expect(number).toBeDefined();
      expect(number!.id).toBe('number');
      expect(number!.title).toBe('Number input');
      expect(number!.category).toBe('input');
      expect(number!.insertText).toContain('<number bind="{{bind:quantity}}"');
      expect(number!.props.bind?.kind).toBe('string');

      expect(Object.isFrozen(catalog)).toBe(true);
      for (const entry of catalog) {
        expect(Object.isFrozen(entry)).toBe(true);
        expect(Object.isFrozen(entry.props)).toBe(true);
      }
    });

    it('derives external entries from validated manifests with localized authoring metadata', () => {
      const entry = catalog.find((item) => item.name === 'rating');
      expect(entry).toMatchObject({
        id: 'example/rating',
        name: 'rating',
        title: 'Rating',
        description: 'A rating sharing a numeric binding.',
        category: 'input',
        insertText: '<rating bind="score" label="Rating" initial="3">',
      });
      expect(entry!.props.label).toMatchObject({
        kind: 'string',
        required: true,
        description: 'Rate this component',
      });
      expect(entry!.props.max).toMatchObject({ kind: 'number', dynamic: true, defaultValue: 5 });
      expect(entry!.styles).toEqual(['example/rating.css']);
      expect(entry!.requires).toEqual({ kernel: '>=0.6.0' });
      expect(Object.isFrozen(entry!.styles)).toBe(true);

      const zh = createLocalComponentCatalog(sdkConfig, 'zh').find((item) => item.name === 'rating');
      expect(zh?.title).toBe('评分');
      expect(zh?.description).toBe('与数字控件共享绑定的评分。');
      expect(zh?.props.label.description).toBe('请评分');
    });

    it('synthesizes a minimal legal template when a manifest has no insertText', () => {
      const synthesized = createLocalComponentCatalog(
        createLocalConfig({ components: [hint] }),
        'en',
      ).find((item) => item.name === 'hint');
      expect(synthesized?.insertText).toBe('<hint>\n\n</hint>');

      const marker = leafManifest({
        id: 'example/marker',
        name: 'marker',
        props: { tone: { kind: 'enum', required: true, enum: ['info', 'success'] } },
      });
      const leaf = createLocalComponentCatalog(createLocalConfig({ components: [marker] }), 'en')
        .find((item) => item.name === 'marker');
      expect(leaf?.insertText).toBe('<marker tone="info">');
    });

    it('synthesizes a literal binding that compiles with the same config', () => {
      const gauge = leafManifest({
        id: 'example/gauge',
        name: 'gauge',
        props: rating.props,
        bindings: rating.bindings,
      });
      const gaugeConfig = createLocalConfig({ components: [gauge] });
      const entry = createLocalComponentCatalog(gaugeConfig, 'en')
        .find((item) => item.name === 'gauge');
      expect(entry?.insertText).toBe('<gauge bind="gauge" label="">');
      const compiled = compileLocal(entry!.insertText, { config: gaugeConfig });
      expect(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics)).toBe(true);
    });

    it('uses core config validation instead of a parallel weak reader', () => {
      const tampered = {
        ...sdkConfig,
        components: [{ ...rating, extra: 'not-allowed' }],
      } as unknown as LocalConfig;
      // Derived fields are ignored; the validated assembly remains authoritative.
      expect(createLocalComponentCatalog(tampered, 'en')).toEqual(createLocalComponentCatalog(sdkConfig, 'en'));
      expect(() => createLocalComponentCatalog({
        protocol: 'rhemlet-config/v1',
        components: 'nope',
      } as unknown as LocalConfig, 'en')).toThrow(/components/);
    });

    it('rejects conflicts and templates that cannot be synthesized legally', () => {
      expect(() => createLocalConfig({
        components: [leafManifest({ id: 'example/number', name: 'number' })],
      })).toThrow(/conflicts with a built-in component/);

      const duplicate = leafManifest({ id: 'example/other', name: 'rating' });
      expect(() => createLocalConfig({ components: [rating, duplicate] }))
        .toThrow(/declared more than once/);

      const patterned = leafManifest({
        id: 'example/slug',
        name: 'slug',
        props: { slug: { kind: 'string', required: true, pattern: '^[a-z]+$' } },
      });
      expect(() => createLocalComponentCatalog(createLocalConfig({ components: [patterned] }), 'en'))
        .toThrow(/authoring\.insertText/);

      const withChildren = leafManifest({
        id: 'example/group',
        name: 'group',
        form: 'container',
        children: { kind: 'markdown', required: true },
      });
      expect(() => createLocalComponentCatalog(createLocalConfig({ components: [withChildren] }), 'en'))
        .toThrow(/requires children/);
    });
  });

  describe('insertLocalComponent', () => {
    it('renames a fresh binding and its active references together', () => {
      const referenced = defineLocalComponent({
        ...rating,
        authoring: { insertText: '<rating bind="score" label="Rate" initial="3">\n\nValue: {{ score }}. Code: `{{ score }}`.' },
      });
      const currentConfig = createLocalConfig({ components: [referenced] });
      const previous = '<number bind="score" label="Existing" min="0" max="5" initial="1">';
      const edit = insertLocalComponent(currentConfig, referenced.id, previous, { start: previous.length, end: previous.length });
      expect(edit.value).toContain('bind="score2"');
      expect(edit.value).toContain('Value: {{ score2 }}');
      expect(edit.value).toContain('Code: `{{ score }}`');
      expect(compileLocal(edit.value, { config: currentConfig }).ok).toBe(true);
    });

    it('inserts a supplied template and allocates fresh bindings on repeat', () => {
      const first = insertLocalComponent(sdkConfig, 'example/rating', '', { start: 0, end: 0 });
      expect(first.value).toContain('<rating bind="score"');
      const compiledFirst = compileLocal(first.value, { config: sdkConfig });
      expect(compiledFirst.ok, compiledFirst.ok ? '' : JSON.stringify(compiledFirst.diagnostics)).toBe(true);

      const second = insertLocalComponent(sdkConfig, 'example/rating', first.value, {
        start: first.value.length,
        end: first.value.length,
      });
      expect(second.value).toContain('bind="score2"');
      const compiledSecond = compileLocal(second.value, { config: sdkConfig });
      expect(compiledSecond.ok, compiledSecond.ok ? '' : JSON.stringify(compiledSecond.diagnostics)).toBe(true);
    });

    it('resolves native binding tokens and keeps shared tokens shared', () => {
      const edit = insertLocalComponent(sdkConfig, 'number', '', { start: 0, end: 0 });
      expect(edit.value).toContain('bind="quantity"');
      expect(compileLocal(edit.value, { config: sdkConfig }).ok).toBe(true);

      const shared = defineLocalComponent({
        id: 'example/link-pair',
        name: 'link-pair',
        version: '1.0.0',
        protocol: 'rhemlet-component/v1',
        form: 'container',
        props: { target: { kind: 'string', required: true } },
        capabilities: BOOLEAN_CAPABILITIES,
        authoring: {
          insertText: '<link-pair target="{{bind:target}}">\n<number bind="{{bind:target}}" label="Target">\n</link-pair>',
        },
      });
      const sharedConfig = createLocalConfig({ components: [shared] });
      const sharedEdit = insertLocalComponent(sharedConfig, 'example/link-pair', '', { start: 0, end: 0 });
      expect(sharedEdit.value).toContain('target="target"');
      expect(sharedEdit.value).toContain('bind="target"');
      expect(compileLocal(sharedEdit.value, { config: sharedConfig }).ok).toBe(true);
    });

    it('inserts synthesized templates and resolves selection/caret tokens', () => {
      const gauge = leafManifest({
        id: 'example/gauge',
        name: 'gauge',
        props: rating.props,
        bindings: rating.bindings,
      });
      const gaugeConfig = createLocalConfig({ components: [gauge] });
      const inserted = insertLocalComponent(gaugeConfig, 'example/gauge', '', { start: 0, end: 0 });
      expect(inserted.value).toBe('<gauge bind="gauge" label="">');
      expect(compileLocal(inserted.value, { config: gaugeConfig }).ok).toBe(true);

      const tip = leafManifest({
        id: 'example/tip',
        name: 'tip',
        form: 'inline',
        authoring: { insertText: '<tip>{{selection:Default text}}{{caret}}</tip>' },
      });
      const tipConfig = createLocalConfig({ components: [tip] });
      const fallback = insertLocalComponent(tipConfig, 'example/tip', '', { start: 0, end: 0 });
      const fallbackStart = fallback.value.indexOf('Default text');
      expect(fallback.selection).toEqual({
        start: fallbackStart,
        end: fallbackStart + 'Default text'.length,
      });
      const replaced = insertLocalComponent(tipConfig, 'example/tip', 'Old words', { start: 0, end: 9 });
      expect(replaced.value).toBe('<tip>Old words</tip>');
    });

    it('rejects unknown ids and invalid configs', () => {
      expect(() => insertLocalComponent(sdkConfig, 'missing', '', { start: 0, end: 0 }))
        .toThrow(/Unknown local component/);
      expect(() => insertLocalComponent({
        protocol: 'rhemlet-config/v1',
        components: 'nope',
      } as unknown as LocalConfig, 'rating', '', { start: 0, end: 0 }))
        .toThrow(/components/);
    });
  });

  describe('validateLocalComponentInsertTemplates', () => {
    it('accepts templates that compile under the same config', () => {
      expect(validateLocalComponentInsertTemplates(sdkConfig, 'en')).toEqual([]);
    });

    it('reports external templates that do not compile and skips native entries', () => {
      const broken = defineLocalComponent({
        ...rating,
        id: 'example/broken',
        name: 'broken',
        authoring: { insertText: '<broken bind="score">' },
      });
      const brokenConfig = createLocalConfig({ components: [broken] });
      const issues = validateLocalComponentInsertTemplates(brokenConfig, 'en');
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ id: 'example/broken', name: 'broken' });
      expect(issues[0].diagnostics.length).toBeGreaterThan(0);
    });
  });

  describe('config-derived completion', () => {
    const options = { config: sdkConfig } as unknown as LocalCompileOptions;

    it('completes external tags and paired closing tags, excluding leaves', () => {
      const opening = completeTags('<rat', 4, options);
      expect(opening).toContain('rating');

      const pairedClosing = completeTags('</hi', 4, options);
      expect(pairedClosing).toContain('hint');

      const leafClosing = completeTags('</rat', 5, options);
      expect(leafClosing).not.toContain('rating');
    });

    it('completes attributes lowered from manifests', () => {
      const source = '<hint ti';
      const completions = completeTags(source, source.length, options);
      expect(completions).toContain('title');
    });

    it('reports tag and attribute descriptions from the same config', () => {
      const lookup = createLocalAuthoringLookup(options);
      const ratingInfo = lookup.tag('rating');
      expect(ratingInfo).toMatchObject({
        name: 'rating',
        form: 'leaf',
        paired: false,
        title: 'Rating',
        description: 'A rating sharing a numeric binding.',
        category: 'input',
      });
      expect(ratingInfo?.insertText).toContain('<rating');
      expect(lookup.attribute('rating', 'label')).toMatchObject({
        name: 'label',
        kind: 'string',
        required: true,
        description: 'Rate this component',
      });
      expect(lookup.attribute('rating', 'max')?.defaultValue).toBe(5);
      expect(ratingInfo?.styles).toEqual(['example/rating.css']);
      expect(ratingInfo?.requires).toEqual({ kernel: '>=0.6.0' });

      const hintInfo = lookup.tag('hint');
      expect(hintInfo?.paired).toBe(true);
      expect(hintInfo?.form).toBe('container');
    });
  });
});

describe('Local source analysis, completion, rename, formatting, and highlighting', () => {
  it('can reuse an exact compiled document and omit unused authoring diagnostics', () => {
    const source = '<number bind="n" label="N" initial="2">\n\nValue {{ n * 2 }}.\n\n```\n{{ literal }}\n```';
    const compiled = compileLocal(source);
    if (!compiled.ok) throw new Error('Expected valid authoring fixture');
    const full = analyzeLocalSource(source);
    expect(analyzeLocalSource(source, undefined, { document: compiled.document, diagnostics: false }))
      .toEqual({ ...full, diagnostics: [] });
    const edited = source.replace('n * 2', 'n * 3');
    expect(analyzeLocalSource(edited, undefined, { document: compiled.document, diagnostics: false }))
      .toEqual({ ...analyzeLocalSource(edited), diagnostics: [] });
    const invalid = '<number bind="n" label="N" initial="invalid">';
    expect(analyzeLocalSource(invalid).diagnostics.length).toBeGreaterThan(0);
    expect(analyzeLocalSource(invalid, undefined, { diagnostics: false }).diagnostics).toEqual([]);
  });

  describe('analyzeLocalSource', () => {
    it('reports UTF-16 tag, attribute, string, expression and binding ranges', () => {
      const source = [
        '<number bind="seats" label="座位😀" initial="2" min="0" max="10">',
        '',
        '已有 {{ seats + 1 }} 个座位。',
        '',
        '<if when="{{ seats >= 5 }}">',
        '<alert tone="success" title="满座">',
        'Full',
        '</alert>',
        '</if>',
      ].join('\n');
      expect(compileLocal(source).diagnostics).toEqual([]);
      const analysis = analyzeLocalSource(source);
      expect(analysis.diagnostics).toEqual(compileLocal(source).diagnostics);
      expectOrderedNonOverlapping(analysis);

      const tags = tokensOf(source, 'tag');
      expect(tags).toContain('number');
      expect(tags.filter((tag) => tag === 'alert')).toHaveLength(2);
      expect(tags.filter((tag) => tag === 'if')).toHaveLength(2);
      expect(tokensOf(source, 'attribute')).toEqual(
        expect.arrayContaining(['bind', 'label', 'initial', 'min', 'max', 'when', 'tone', 'title']),
      );
      const strings = tokensOf(source, 'string');
      expect(strings).toContain('座位😀');
      expect(strings).toContain('success');
      expect(tokensOf(source, 'binding')).toEqual(['seats']);
      const expressions = tokensOf(source, 'expression');
      expect(expressions).toContain('{{ seats + 1 }}');
      expect(expressions).toContain('{{ seats >= 5 }}');

      const seats = binding(analysis, 'seats');
      expect(seats).toBeDefined();
      expect(slices(source, seats!.declarations)).toEqual(['seats']);
      expect(slices(source, seats!.references)).toEqual(['seats', 'seats']);
      for (const reference of seats!.references) {
        expect(source[reference.start - 1]).toBe(' ');
        expect(source[reference.end]).toBe(' ');
      }
    });

    it('ignores literals, code, math, comments, footnotes and escaped syntax', () => {
      const source = [
        '<input bind="name" label="{{ name }} name" placeholder="name">',
        '',
        'Plain name text.',
        '',
        '`{{ name }}`',
        '',
        '```md',
        '{{ name }}',
        '<input bind="name" label="code">',
        '```',
        '',
        '\\{{ name }} and \\<input bind="name" label="escaped">',
        '',
        '<!-- <input bind="name" label="comment"> {{ name }} -->',
        '',
        '{{ "name" + name }}',
        '',
        '$name$',
        '',
        '[^1]',
        '',
        '[^1]: <input bind="ghost" label="footnote"> {{ ghost }}',
      ].join('\n');
      expect(compileLocal(source).diagnostics.some((diagnostic) => diagnostic.severity === 'error')).toBe(false);
      const analysis = analyzeLocalSource(source);
      expectOrderedNonOverlapping(analysis);
      expect(analysis.bindings.map((item) => item.name)).toEqual(['name']);
      const name = binding(analysis, 'name')!;
      expect(name.declarations).toHaveLength(1);
      expect(name.references).toHaveLength(2);
      expect(slices(source, name.references)).toEqual(['name', 'name']);
      expect(tokensOf(source, 'binding')).toEqual(['name']);
      expect(tokensOf(source, 'tag')).toEqual(['input']);
      expect(tokensOf(source, 'comment').length).toBeGreaterThan(0);
      expect(tokensOf(source, 'code').length).toBeGreaterThan(0);
      expect(tokensOf(source, 'math').length).toBeGreaterThan(0);
    });

    it('handles every multi-slot bind attribute as a declaration and reference source', () => {
      const source = [
        '<range-slider label="区间" bind-start="lo" bind-end="hi">',
        '',
        '<coordinate label="坐标" bind-x="px" bind-y="py">',
        '',
        '{{ lo }} {{ hi }} {{ px }} {{ py }}',
      ].join('\n');
      expect(compileLocal(source).diagnostics).toEqual([]);
      const analysis = analyzeLocalSource(source);
      expect(analysis.bindings.map((item) => item.name)).toEqual(['lo', 'hi', 'px', 'py']);
      for (const item of analysis.bindings) {
        expect(slices(source, item.declarations)).toEqual([item.name]);
        expect(slices(source, item.references)).toEqual([item.name]);
      }
      expect(tokensOf(source, 'binding')).toEqual(['lo', 'hi', 'px', 'py']);
    });

    it('tracks plot parameters while keeping the independent variable x local', () => {
      const source = [
        '<slider bind="t" label="t" initial="1" min="0" max="5">',
        '<plot label="f" min="-10" max="{{ t }}">',
        '$$ y = x + t $$',
        '</plot>',
      ].join('\n');
      expect(compileLocal(source).diagnostics).toEqual([]);
      const analysis = analyzeLocalSource(source);
      expect(analysis.bindings.map((item) => item.name)).toEqual(['t']);
      const t = binding(analysis, 't')!;
      expect(t.references).toHaveLength(2);
      expect(slices(source, t.references)).toEqual(['t', 't']);
      expect(tokensOf(source, 'math')).toHaveLength(1);
    });

    it('tracks parameters in parametric and implicit plot formulas', () => {
      const source = [
        '<slider bind="a" label="a" initial="1" min="0" max="5">',
        '<slider bind="b" label="b" initial="1" min="0" max="5">',
        '<plot min="0" max="6">',
        '$$ \\begin{cases} x = a t \\\\ y = t \\end{cases} $$',
        '$$ x^2 + b y^2 = 1 $$',
        '</plot>',
      ].join('\n');
      expect(compileLocal(source).diagnostics).toEqual([]);
      const analysis = analyzeLocalSource(source);
      const a = binding(analysis, 'a')!;
      const b = binding(analysis, 'b')!;
      expect(slices(source, a.references)).toEqual(['a']);
      expect(slices(source, b.references)).toEqual(['b']);
    });

    it('returns compiler diagnostics and never declares invalid names', () => {
      const invalid = '<input bind="9bad" label="A">';
      const analysis = analyzeLocalSource(invalid);
      expect(analysis.diagnostics).toEqual(compileLocal(invalid).diagnostics);
      expect(analysis.diagnostics.some((diagnostic) => diagnostic.code === 'local.binding.name')).toBe(true);
      expect(analysis.bindings).toEqual([]);
      expect(tokensOf(invalid, 'binding')).toEqual([]);

      const broken = '<input bind="a" label="A">\n\n{{ a +';
      const brokenAnalysis = analyzeLocalSource(broken);
      expect(brokenAnalysis.diagnostics).toEqual(compileLocal(broken).diagnostics);
      const interpolation = brokenAnalysis.diagnostics.find((diagnostic) => diagnostic.code === 'local.interpolation');
      expect(interpolation).toBeDefined();
      expect(interpolation!.range.start).toBe(broken.indexOf('{{'));
    });
  });

  describe('completeLocalSource', () => {
    it('completes component names, including a typed suffix', () => {
      const source = '<num';
      const completions = completeLocalSource(source, source.length);
      expect(completions).toHaveLength(1);
      expect(completions[0]).toMatchObject({
        label: 'number',
        insertText: 'number',
        kind: 'tag',
        range: { start: 1, end: 4 },
      });

      const withSuffix = '<number';
      const cursor = withSuffix.indexOf('num') + 3;
      const suffixCompletions = completeLocalSource(withSuffix, cursor);
      expect(suffixCompletions[0].range).toEqual({ start: 1, end: withSuffix.length });
      expect(withSuffix.slice(suffixCompletions[0].range.start, suffixCompletions[0].range.end)).toBe('number');
    });

    it('completes schema attributes without repeating typed suffixes', () => {
      const source = '<number label="A" ';
      const completions = completeLocalSource(source, source.length);
      const labels = completions.map((completion) => completion.label).filter((label) => label !== undefined);
      expect(labels).toEqual(expect.arrayContaining(['bind', 'min', 'max', 'step', 'disabled', 'initial']));
      expect(labels).not.toContain('label');
      expect(completions.every((completion) => completion.kind === 'attribute')).toBe(true);
      expect(completions.every((completion) => completion.range.start === source.length)).toBe(true);

      const partial = '<number bind="n"';
      const cursor = partial.indexOf('bi') + 2;
      const bind = completeLocalSource(partial, cursor).find((completion) => completion.label === 'bind');
      expect(bind).toBeDefined();
      expect(bind!.range).toEqual({ start: partial.indexOf('bi'), end: partial.indexOf('nd') + 2 });
      expect(partial.slice(bind!.range.start, bind!.range.end)).toBe('bind');
    });

    it('completes enum values and respects the existing suffix', () => {
      const source = '<input label="A" type="em';
      const completions = completeLocalSource(source, source.length);
      expect(completions).toHaveLength(1);
      expect(completions[0]).toMatchObject({ label: 'email', insertText: 'email', kind: 'value' });
      expect(completions[0].range.start).toBe(source.indexOf('em'));

      const withSuffix = '<input label="A" type="email">';
      const cursor = withSuffix.indexOf('em') + 2;
      const suffixed = completeLocalSource(withSuffix, cursor);
      expect(suffixed[0].range).toEqual({ start: withSuffix.indexOf('"email"') + 1, end: withSuffix.indexOf('"email"') + 6 });
      expect(withSuffix.slice(suffixed[0].range.start, suffixed[0].range.end)).toBe('email');
    });

    it('completes declared binding names inside interpolations', () => {
      const source = '<input bind="seats" label="A">\n\n{{ se';
      const completions = completeLocalSource(source, source.length);
      expect(completions).toHaveLength(1);
      expect(completions[0]).toMatchObject({ label: 'seats', insertText: 'seats', kind: 'binding' });
      expect(completions[0].range).toEqual({ start: source.indexOf('{{ se') + 3, end: source.length });

      const suffix = '<input bind="seats" label="A">\n\n{{ seats }}';
      const cursor = suffix.indexOf('{{ se') + 5;
      const suffixed = completeLocalSource(suffix, cursor);
      expect(suffixed[0].range).toEqual({ start: suffix.indexOf('{{ se') + 3, end: suffix.indexOf('{{ seats') + 8 });
      expect(suffix.slice(suffixed[0].range.start, suffixed[0].range.end)).toBe('seats');
    });

    it('does not complete inside strings, static attributes, code or fallback regions', () => {
      const expressionString = '<input bind="seats" label="A">\n\n{{ "se';
      expect(completeLocalSource(expressionString, expressionString.length)).toEqual([]);

      const staticAttribute = '<input bind="{{ se';
      expect(completeLocalSource(staticAttribute, staticAttribute.length)).toEqual([]);

      const quotedStaticAttribute = '<input bind="seats" label="{{ "x" + ';
      expect(completeLocalSource(quotedStaticAttribute, quotedStaticAttribute.length)).toEqual([]);

      const code = '```\n<input la\n```';
      expect(completeLocalSource(code, code.indexOf('<input la') + '<input la'.length)).toEqual([]);

      const fallback = '<widget>x</widget>';
      expect(completeLocalSource(fallback, fallback.indexOf('x'))).toEqual([]);
    });
  });

  describe('renameLocalBinding', () => {
    const source = [
      '<input bind="seats" label="Seats for seats">',
      '',
      'Plain seats text.',
      '',
      '`{{ seats + 1 }}`',
      '',
      '{{ "seats" + seats }}',
      '',
      '<input bind="seats" label="Also seats">',
      '',
      '<widget bind="seats">seats</widget>',
      '',
      '\\{{ seats }}',
    ].join('\n');

    it('renames declarations and real references only', () => {
      const result = renameLocalBinding(source, 'seats', 'count');
      expect(result.edits.map((edit) => source.slice(edit.range.start, edit.range.end))).toEqual(['seats', 'seats', 'seats']);
      expect(result.source).toContain('<input bind="count" label="Seats for seats">');
      expect(result.source).toContain('<input bind="count" label="Also seats">');
      expect(result.source).toContain('{{ "seats" + count }}');
      expect(result.source).toContain('Plain seats text.');
      expect(result.source).toContain('`{{ seats + 1 }}`');
      expect(result.source).toContain('<widget bind="seats">seats</widget>');
      expect(result.source).toContain('\\{{ seats }}');
      expect(result.source).not.toContain('<input bind="seats"');
    });

    it('leaves indented code inside a container untouched', () => {
      const nested = [
        '<input bind="seats" label="Seats">',
        '',
        '<card title="t">',
        'text',
        '',
        '    {{ seats }}',
        '    <input bind="seats" label="Code">',
        '',
        '</card>',
      ].join('\n');
      const result = renameLocalBinding(nested, 'seats', 'count');
      expect(result.edits.map((edit) => edit.range.start)).toEqual([nested.indexOf('seats')]);
      expect(result.source).toContain('    {{ seats }}\n    <input bind="seats" label="Code">');
    });

    it('renames outer bindings without changing transform-local references', () => {
      const transformed = [
        '<number bind="item" label="Item" initial="2">',
        '',
        '{{ join(map([item, 9], item)) }}',
        '<card title="{{ join(map([item, 8], item)) }}">Card</card>',
        '<select label="Pick" options="{{ map([item], string(item)) }}"></select>',
        '',
        '| Value |',
        '| --- |',
        String.raw`| {{ join(map([item, 7], item > 0 \|\| index == 0 ? item : 0)) }} |`,
      ].join('\n');
      expect(compileLocal(transformed).ok).toBe(true);
      const references = binding(analyzeLocalSource(transformed), 'item')!.references;
      expect(references.map((reference) => transformed.slice(reference.start - 1, reference.end)))
        .toEqual(['[item', '[item', '[item', '[item']);
      const result = renameLocalBinding(transformed, 'item', 'total');
      expect(result.source).toContain('map([total, 9], item)');
      expect(result.source).toContain('map([total, 8], item)');
      expect(result.source).toContain('map([total], string(item))');
      expect(result.source).toContain('map([total, 7], item > 0');
      expect(compileLocal(result.source).ok).toBe(true);
    });

    it('rejects new names that would capture a binding reference in a transform callback', () => {
      const transformed = '<number bind="total" label="Total">\n\n{{ join(map([8, 9], total)) }}';
      expect(() => renameLocalBinding(transformed, 'total', 'item')).toThrow(/iteration scope/i);
      expect(() => renameLocalBinding(transformed, 'total', 'index')).toThrow(/iteration scope/i);

      const sourceOnly = '<number bind="total" label="Total">\n\n{{ join(map([total, 9], item)) }}';
      expect(renameLocalBinding(sourceOnly, 'total', 'item').source).toContain('map([item, 9], item)');
    });

    it('keeps dataset names separate from same-named bindings', () => {
      const datasetSource = [
        '<input bind="stations" label="Station" initial="one">',
        '',
        '<dataset name="stations" key="ID">',
        '',
        '| ID | Label |',
        '| --- | --- |',
        '| one | A |',
        '',
        '</dataset>',
        '',
        '{{ row(stations, stations)[1] }}',
      ].join('\n');
      expect(compileLocal(datasetSource).ok).toBe(true);
      const result = renameLocalBinding(datasetSource, 'stations', 'stationKey');
      expect(result.edits).toHaveLength(2);
      expect(result.source).toContain('<dataset name="stations"');
      expect(result.source).toContain('row(stations, stationKey)[1]');
      expect(compileLocal(result.source).ok).toBe(true);
    });

    it('rejects invalid names, reserved names, collisions and unknown bindings', () => {
      expect(() => renameLocalBinding(source, 'seats', '9bad')).toThrow();
      expect(() => renameLocalBinding(source, 'seats', 'min')).toThrow();
      expect(() => renameLocalBinding(source, 'seats', 'x')).toThrow();
      expect(() => renameLocalBinding(source, 'missing', 'count')).toThrow();
      const collision = '<input bind="seats" label="A">\n\n<input bind="count" label="B">';
      expect(() => renameLocalBinding(collision, 'seats', 'count')).toThrow();
    });

    it('refuses to rename when parse errors could hide references', () => {
      const broken = '<input bind="seats" label="A">\n\n{{ seats';
      expect(() => renameLocalBinding(broken, 'seats', 'count')).toThrow();
    });

    it('keeps incomplete scoped expressions available for analysis while refusing ambiguous edits', () => {
      const unfinished = '<number bind="item" label="Item">\n\n{{ map([item], item + ) }}';
      expect(binding(analyzeLocalSource(unfinished), 'item')?.references).toHaveLength(2);
      expect(() => renameLocalBinding(unfinished, 'item', 'total')).toThrow(/unresolved references/);
    });
  });

  describe('formatLocalSource', () => {
    it('normalizes whitespace inside active tags without touching literals', () => {
      const source = [
        '## Title',
        '',
        '<input   label = "Seats"   bind = \'seats\'  >',
        '',
        '{{ seats }}',
        '',
        '<panel   title = "Card" >',
        'Text',
        '</panel   >',
        '',
        '```',
        '<input label = "code">',
        '```',
      ].join('\n');
      expect(compileLocal(source).diagnostics).toEqual([]);
      const formatted = formatLocalSource(source);
      expect(formatted).toContain('<input label="Seats" bind=\'seats\'>');
      expect(formatted).toContain('<panel title="Card">');
      expect(formatted).toContain('</panel>');
      expect(formatted).toContain('```\n<input label = "code">\n```');
      expect(formatted).toContain('## Title');
      expect(formatted.split('\n')).toHaveLength(source.split('\n').length);
      expect(compileLocal(formatted).diagnostics).toEqual([]);
      expect(formatLocalSource(formatted)).toBe(formatted);
    });

    it('leaves documents with compile errors unchanged', () => {
      const broken = '<input label="A" bind="a"';
      expect(formatLocalSource(broken)).toBe(broken);
    });
  });

  describe('compile options', () => {
    const hostComponents: LocalHostComponentSchema[] = [
      { name: 'widget', form: 'leaf', props: { title: { kind: 'string', required: true } } },
    ];
    const hostOptions: LocalCompileOptions = { hostComponents };

    it('recognises host components in analysis and formatting', () => {
      const source = '<widget   title = "A" >';
      // Without the schema the line-leading tag is an incomplete unknown tag.
      expect(compileLocal(source).diagnostics.some((diagnostic) => diagnostic.severity === 'error')).toBe(true);
      expect(compileLocal(source, hostOptions).diagnostics).toEqual([]);

      const analysis = analyzeLocalSource(source, hostOptions);
      expect(analysis.diagnostics).toEqual([]);
      expect(analysis.bindings).toEqual([]);
      expect(tokensOf(source, 'tag', hostOptions)).toEqual(['widget']);
      expect(tokensOf(source, 'attribute', hostOptions)).toEqual(['title']);
      expect(tokensOf(source, 'string', hostOptions)).toEqual(['A']);

      expect(formatLocalSource(source)).toBe(source);
      expect(formatLocalSource(source, hostOptions)).toBe('<widget title="A">');
    });

    it('reports syntax limits through the same diagnostics as compilation', () => {
      const source = '<input bind="a" label="A">\n\n<input bind="b" label="B">';
      const limits: LocalCompileOptions = { limits: { maxSyntaxNodes: 1 } };
      const analysis = analyzeLocalSource(source, limits);
      expect(analysis.diagnostics).toEqual(compileLocal(source, limits).diagnostics);
      expect(analysis.diagnostics.some((diagnostic) => diagnostic.code === 'local.budget')).toBe(true);
    });

    it('keeps Rhemlet authoring active around an opaque extended HTML fragment', () => {
      const options: LocalCompileOptions = { enableExtendedHtml: true };
      const fragment = '<iframe srcdoc="<p>{{ people }}</p>"></iframe>';
      const source = `<slider bind="people" label="People">\n\n${fragment}\n\n{{ people }}`;
      const analysis = analyzeLocalSource(source, options);
      expect(analysis.bindings.map((item) => item.name)).toEqual(['people']);
      expect(completeLocalSource(source, source.indexOf('people', source.indexOf('<iframe')) + 2, options)).toEqual([]);
      expect(completeLocalSource(source, source.lastIndexOf('people') + 2, options).map((item) => item.label)).toContain('people');
      const renamed = renameLocalBinding(source, 'people', 'count', options);
      expect(renamed.source).toContain(fragment);
      expect(renamed.source).toContain('bind="count"');
      expect(renamed.source).toContain('{{ count }}');
      expect(formatLocalSource(source, options)).toContain(fragment);
    });
  });

  describe('authoring entry', () => {
    it('renders a catalog template and inserts it without React UI', () => {
      const catalog = getNativeComponentCatalog('en');
      const definition = catalog.components.find((component) => component.id === 'number');
      expect(definition).toBeDefined();
      const snippet = renderNativeSnippet(definition!, '');
      expect(snippet).toContain('bind="quantity"');

      const edit = insertTemplate('', { start: 0, end: 0 }, snippet, { block: true });
      expect(edit.value).toContain('<number bind="quantity"');
      expect(edit.selection.start).toBeGreaterThan(0);
    });

    it('inserts the else entry as a complete if/else pair that compiles', () => {
      const catalog = getNativeComponentCatalog('en');
      const pair = catalog.components.find((component) => component.id === 'else');
      expect(pair).toBeDefined();
      const snippet = renderNativeSnippet(pair!, '');
      // The catalog cannot see the caret, so a lone <else> would be an orphan
      // branch; the entry must carry its own <if>.
      expect(snippet).toContain('<if');
      expect(snippet).toContain('<else>');

      const source = '# Example\n\n';
      const edit = insertTemplate(source, { start: source.length, end: source.length }, snippet, { block: true });
      expect(edit.value).toContain('<if');
      expect(edit.value).toContain('<else>');
      const compiled = compileLocal(edit.value);
      expect(compiled.ok).toBe(true);
      expect(compiled.diagnostics.filter((diagnostic) => diagnostic.code === 'local.else')).toEqual([]);

      const zhPair = getNativeComponentCatalog('zh').components.find((component) => component.id === 'else');
      const zhSource = '# 示例\n\n';
      const zhEdit = insertTemplate(zhSource, { start: zhSource.length, end: zhSource.length }, renderNativeSnippet(zhPair!, ''), { block: true });
      expect(zhEdit.value).toContain('<if');
      expect(zhEdit.value).toContain('<else>');
      expect(compileLocal(zhEdit.value).diagnostics).toEqual([]);
    });
  });

  describe('syntax highlighting tokens', () => {
    const highlightSource = [
      '<theme name="default">',
      '<const name="budgets" value="{{ [150, 200, 220, 120] }}">',
      '<computed name="budget" value="{{ sum(budgets) }}">',
      '',
      '<div align="center"># 一份预算，多种观察方式</div>',
      '',
      '<details open><summary>Read <strong>more</strong></summary>\n\n{{ budget }}\n\n</details>',
    ].join('\r\n');

    function highlightTexts(kind: string, cached = false) {
      const compiled = compileLocal(highlightSource);
      expect(compiled.ok).toBe(true);
      if (!compiled.ok) throw Error('Invalid fixture');
      const analysis = analyzeLocalSource(
        highlightSource,
        undefined,
        cached ? { document: compiled.document, diagnostics: false } : { diagnostics: false },
      );
      return analysis.tokens
        .filter((token) => token.kind === kind)
        .map((token) => highlightSource.slice(token.range.start, token.range.end));
    }

    it('highlights metadata declarations and their references when reusing a compiled document', () => {
      expect(highlightTexts('tag', true)).toEqual(expect.arrayContaining(['theme', 'const', 'computed']));
      expect(highlightTexts('binding', true)).toEqual(expect.arrayContaining(['budgets', 'budget']));
      expect(highlightTexts('expression', true)).toEqual(expect.arrayContaining(['{{ [150, 200, 220, 120] }}', '{{ sum(budgets) }}', '{{ budget }}']));
      const result = compileLocal(highlightSource);
      if (!result.ok) throw Error('Invalid fixture');
      expect(analyzeLocalSource(highlightSource, undefined, { document: result.document, diagnostics: false }))
        .toEqual(analyzeLocalSource(highlightSource, undefined, { diagnostics: false }));
    });

    it('highlights supported HTML tags and attributes without treating them as local bindings', () => {
      for (const cached of [false, true]) {
        expect(highlightTexts('tag', cached)).toEqual(expect.arrayContaining(['div', 'details', 'summary', 'strong']));
        expect(highlightTexts('attribute', cached)).toEqual(expect.arrayContaining(['align', 'open']));
        expect(highlightTexts('string', cached)).toContain('center');
      }
    });

    it('preserves literal shields and ordered token ranges around HTML and metadata', () => {
      const literal = '`<div align="left">`\n\n```\n<const name="ghost" value="{{ 1 }}">\n```\n\n<!-- <div>ignored</div> -->\n\n<widget><const name="hidden" value="{{ 1 }}"></widget>';
      const data = analyzeLocalSource(literal, undefined, { diagnostics: false });
      expect(data.tokens.filter((token) => token.kind === 'tag')).toEqual([]);
      expect(data.bindings).toEqual([]);
      const result = compileLocal(highlightSource);
      if (!result.ok) throw Error('Invalid fixture');
      expectOrderedNonOverlapping(analyzeLocalSource(highlightSource, undefined, { document: result.document, diagnostics: false }));
    });

    it('keeps expression quotes inside attribute values', () => {
      const src = '<const name="yaozi" value="{{["yaozi"]}}">';
      const compiled = compileLocal(src);
      expect(compiled.ok).toBe(true);
      const analysis = analyzeLocalSource(src, undefined, { diagnostics: false });
      const tokens = analysis.tokens.map((token) => ({ kind: token.kind, text: src.slice(token.range.start, token.range.end) }));
      expect(tokens).toEqual([
        { kind: 'tag', text: 'const' },
        { kind: 'attribute', text: 'name' },
        { kind: 'binding', text: 'yaozi' },
        { kind: 'attribute', text: 'value' },
        { kind: 'expression', text: '{{["yaozi"]}}' },
      ]);
    });

    it('ignores tag-like characters inside attribute interpolations', () => {
      const src = '<const name="label" value="{{ "a>b" }}">';
      const compiled = compileLocal(src);
      expect(compiled.ok).toBe(true);
      const analysis = analyzeLocalSource(src, undefined, { diagnostics: false });
      const tokens = analysis.tokens.map((token) => ({ kind: token.kind, text: src.slice(token.range.start, token.range.end) }));
      expect(tokens).toEqual([
        { kind: 'tag', text: 'const' },
        { kind: 'attribute', text: 'name' },
        { kind: 'binding', text: 'label' },
        { kind: 'attribute', text: 'value' },
        { kind: 'expression', text: '{{ "a>b" }}' },
      ]);
    });
  });
});

describe('authoring macro ranges and symbol navigation', () => {
  it('populates macro nameRange and uses for active <use> calls only', () => {
    const source = [
      '<macro name="seat-card" params="title,capacity" outputs="seats">',
      '<number bind="seats" initial="{{ capacity }}" label="{{ title }}">',
      '</macro>',
      '',
      '```markdown',
      '<use macro="seat-card" title="Ignored" capacity="1">',
      '```',
      '',
      '<use macro="seat-card" title="A" capacity="10">',
      '<use macro="seat-card" title="B" capacity="20">',
      '',
      '<!-- <use macro="seat-card" title="Comment" capacity="0"> -->',
    ].join('\n');

    const analysis = analyzeLocalSource(source);
    expect(analysis.macros).toHaveLength(1);
    const macro = analysis.macros![0];
    expect(macro.name).toBe('seat-card');
    expect(macro.nameRange).toBeDefined();
    expect(source.slice(macro.nameRange!.start, macro.nameRange!.end)).toBe('seat-card');
    expect(macro.uses).toHaveLength(2);
    for (const useRange of macro.uses!) {
      expect(source.slice(useRange.start, useRange.end)).toBe('seat-card');
    }

    const firstUseOffset = offsetOf(source, 'macro="seat-card"', 1) + 'macro="'.length + 2;
    const def = localDefinitionAt(analysis, firstUseOffset);
    expect(def).toEqual({
      kind: 'macro',
      name: 'seat-card',
      range: macro.nameRange,
      selectionRange: macro.nameRange,
    });

    const allRefs = localReferencesAt(analysis, firstUseOffset);
    expect(allRefs).toHaveLength(3);
    expect(allRefs[0]).toEqual({ kind: 'macro', name: 'seat-card', range: macro.nameRange, isDeclaration: true });
    expect(allRefs[1].isDeclaration).toBe(false);
    expect(allRefs[2].isDeclaration).toBe(false);

    const refsOnly = localReferencesAt(analysis, firstUseOffset, { includeDeclaration: false });
    expect(refsOnly).toHaveLength(2);
    expect(refsOnly.every((item) => !item.isDeclaration)).toBe(true);

    // Macros are not renamed through binding rename.
    expect(localPrepareRenameAt(analysis, firstUseOffset)).toBeUndefined();
  });

  it('resolves unique bindings and blocks ambiguous declarations', () => {
    const source = [
      '<number bind="rate" initial="10" label="Rate">',
      '<computed name="doubleRate" value="{{ rate * 2 }}">',
      'Value: {{ rate }} and {{ doubleRate }}.',
    ].join('\n');

    const analysis = analyzeLocalSource(source);
    const declOffset = offsetOf(source, 'bind="rate"') + 'bind="'.length;
    const refOffset = offsetOf(source, '{{ rate * 2 }}') + 3;

    const fromDecl = localDefinitionAt(analysis, declOffset);
    const fromRef = localDefinitionAt(analysis, refOffset);
    expect(fromDecl).toEqual(fromRef);
    expect(fromDecl?.kind).toBe('binding');
    expect(fromDecl?.name).toBe('rate');
    expect(source.slice(fromDecl!.range.start, fromDecl!.range.end)).toBe('rate');

    const refs = localReferencesAt(analysis, refOffset);
    expect(refs.map((item) => item.isDeclaration)).toEqual([true, false, false]);

    const refsWithoutDecl = localReferencesAt(analysis, refOffset, { includeDeclaration: false });
    expect(refsWithoutDecl).toHaveLength(2);
    expect(refsWithoutDecl.every((item) => !item.isDeclaration)).toBe(true);

    const rename = localPrepareRenameAt(analysis, refOffset);
    expect(rename).toBeDefined();
    expect(rename!.name).toBe('rate');
    expect(source.slice(rename!.range.start, rename!.range.end)).toBe('rate');

    // Ambiguous binding with two declarations returns undefined for definition and prepareRename.
    const ambiguous = [
      '<number bind="dup" initial="1" label="One">',
      '<number bind="dup" initial="2" label="Two">',
      '{{ dup }}',
    ].join('\n');
    const ambiguousAnalysis = analyzeLocalSource(ambiguous);
    const dupRef = offsetOf(ambiguous, '{{ dup }}') + 3;
    expect(localDefinitionAt(ambiguousAnalysis, dupRef)).toBeUndefined();
    expect(localPrepareRenameAt(ambiguousAnalysis, dupRef)).toBeUndefined();
    expect(localReferencesAt(ambiguousAnalysis, dupRef).filter((item) => item.isDeclaration)).toHaveLength(2);
  });

  it('lists headings, macros, bindings with declaredKind, and host functions sorted by range', () => {
    const documentExpressionsV2 = negotiateLocalDocumentExpressions({
      target: 'document',
      protocols: ['rhemlet-document-expressions/v2'],
      sdkRange: '0.7.0',
      functions: [{
        name: 'doubleIt',
        version: '1.0.0',
        parameters: [{ name: 'amount', kind: 'number' }],
        result: 'number',
        dependencies: [],
        body: 'amount * 2',
      }],
    });
    const source = [
      '# Overview',
      '',
      '<macro name="badge" params="label">',
      '**{{ label }}**',
      '</macro>',
      '',
      '<number bind="price" initial="10" label="Price">',
      '',
      '## Details',
      '',
      'Result: {{ doubleIt(price) }}',
      'Again: {{ doubleIt(2) }}',
    ].join('\n');

    const compiled = compileLocal(source, { documentExpressionsV2 });
    if (!compiled.ok) throw new Error(compiled.diagnostics.map((d) => d.message).join('; '));
    const analysis = analyzeLocalSource(source, { documentExpressionsV2 }, { document: compiled.document });
    const symbols = localDocumentSymbols(analysis, compiled.document);

    expect(symbols.map((item) => `${item.kind}:${item.name}`)).toEqual([
      'heading:Overview',
      'macro:badge',
      'binding:price',
      'heading:Details',
      'function:doubleIt',
    ]);
    expect(symbols[0].level).toBe(1);
    expect(symbols[3].level).toBe(2);
    expect(symbols[2].detail).toBe('number');
    expect(symbols[4].detail).toContain('doubleIt(amount: number): number');

    // Host function definition has no source declaration range, while references list all calls.
    const fnCallOffset = offsetOf(source, 'doubleIt(price)') + 2;
    expect(localDefinitionAt(analysis, fnCallOffset)).toBeUndefined();
    expect(localPrepareRenameAt(analysis, fnCallOffset)).toBeUndefined();
    const fnRefs = localReferencesAt(analysis, fnCallOffset);
    expect(fnRefs).toHaveLength(2);
    expect(fnRefs.every((item) => item.kind === 'function' && !item.isDeclaration)).toBe(true);

    // Out-of-bounds or invalid offsets safely return empty results.
    expect(localDefinitionAt(analysis, -1)).toBeUndefined();
    expect(localReferencesAt(analysis, -1)).toEqual([]);
    expect(localPrepareRenameAt(analysis, Number.NaN)).toBeUndefined();
  });
});

describe('capability manifest and CLI', () => {
  const REPO_ROOT = resolve(import.meta.dirname, '..');
  const CLI = fileURLToPath(new URL('../bin/rhemlet.mjs', import.meta.url));
  const DISCOUNT_EXAMPLE = join(REPO_ROOT, 'examples', 'p4-discount-selector');
  const SCI_FI_THEME = [
    resolve(REPO_ROOT, '..', 'Rhemlet-Market', 'theme', 'sci-fi'),
    resolve(REPO_ROOT, '..', 'RMD-Market', 'theme', 'sci-fi'),
  ].find((candidate) => existsSync(candidate)) ?? resolve(REPO_ROOT, '..', 'Rhemlet-Market', 'theme', 'sci-fi');

  const offer = fixture.offer as LocalDocumentExpressionOfferV2;
  const runCli = (args: string[], input?: string) => spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    input,
    windowsHide: true,
  });

  let tempRoot: string;
  let projectRoot: string;
  let hasSciFiTheme: boolean;

  beforeAll(async () => {
    tempRoot = await realpath(await mkdtemp(join(tmpdir(), 'rhm-capabilities-test-')));
    projectRoot = join(tempRoot, 'custom-project');
    await mkdir(join(projectRoot, 'plugin', 'discount-selector'), { recursive: true });
    await cp(join(DISCOUNT_EXAMPLE, 'src'), join(projectRoot, 'plugin', 'discount-selector', 'src'), { recursive: true });
    await writeFile(
      join(projectRoot, 'plugin', 'discount-selector', 'index.ts'),
      "export { reactPreset as default } from './src/react';\n",
      'utf8',
    );
    hasSciFiTheme = existsSync(SCI_FI_THEME);
    if (hasSciFiTheme) {
      await mkdir(join(projectRoot, 'theme', 'sci-fi'), { recursive: true });
      await cp(SCI_FI_THEME, join(projectRoot, 'theme', 'sci-fi'), { recursive: true });
    } else {
      await mkdir(join(projectRoot, 'theme', 'paper'), { recursive: true });
      await writeFile(
        join(projectRoot, 'theme', 'paper', 'theme.json'),
        JSON.stringify({ id: 'example/theme-paper', name: 'paper', version: '1.0.0', fonts: { display: 'Georgia' } }),
        'utf8',
      );
      await writeFile(join(projectRoot, 'theme', 'paper', 'theme.css'), '[data-rhm-theme="paper"]{--rhm-ink:#111}', 'utf8');
    }
  });

  afterAll(async () => {
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
  });

  function assertExamplesCompile(manifest: ReturnType<typeof createLocalCapabilityManifest>, compileOptions?: LocalCompileOptions) {
    expect(manifest.examples?.length ?? 0).toBeGreaterThan(0);
    for (const example of manifest.examples ?? []) {
      const result = compileLocal(example.source, { ...compileOptions, strict: true });
      expect(result.ok, `Example "${example.id}" failed: ${JSON.stringify(result.diagnostics)}`).toBe(true);
      expect(result.diagnostics.filter((item) => item.severity === 'error'), `Example "${example.id}" errors`).toEqual([]);
    }
  }

  function assertCompletionParity(manifest: ReturnType<typeof createLocalCapabilityManifest>, compileOptions?: LocalCompileOptions) {
    const tags = completeLocalSource('<', 1, compileOptions)
      .filter((item) => item.kind === 'tag')
      .map((item) => item.label);
    const manifestTags = new Set(manifest.components.map((item) => item.name));
    const macroTags = new Set<string>(manifest.syntax.macros.tags);
    // css and javascript are document-level raw declarations offered by completion.
    const authorDeclarations = new Set(['css', 'javascript']);
    for (const tag of tags) {
      expect(
        manifestTags.has(tag) || macroTags.has(tag) || authorDeclarations.has(tag),
        `Completion tag <${tag}> missing from manifest.components / syntax.macros.tags`,
      ).toBe(true);
    }
    const fnNames = completeLocalSource('{{ ', 3, compileOptions, { includeFunctions: true })
      .filter((item) => item.kind === 'function')
      .map((item) => item.label)
      .sort();
    const manifestHostFnNames = manifest.functions.host.map((item) => item.name).sort();
    expect(fnNames).toEqual(manifestHostFnNames);
  }

  describe('createLocalCapabilityManifest', () => {
    it('emits a deterministic, frozen, JSON-serializable manifest for the default preset', () => {
      const manifest = createLocalCapabilityManifest();
      const repeat = createLocalCapabilityManifest();

      expect(Object.isFrozen(manifest)).toBe(true);
      expect(Object.isFrozen(manifest.config)).toBe(true);
      expect(Object.isFrozen(manifest.syntax)).toBe(true);
      expect(Object.isFrozen(manifest.components)).toBe(true);
      expect(Object.isFrozen(manifest.functions)).toBe(true);
      expect(JSON.stringify(manifest)).toBe(JSON.stringify(repeat));

      expect(manifest.format).toBe(LOCAL_CAPABILITY_MANIFEST_FORMAT);
      expect(manifest.engineVersion).toBe(LOCAL_ENGINE_VERSION);
      expect(manifest.sdkVersion).toBe(LOCAL_SDK_VERSION);
      expect(manifest.syntaxVersion).toBe(LOCAL_SYNTAX_VERSION);
      expect(manifest.locale).toBe('en');
      expect(manifest.config.preset).toBe('default');
      expect(manifest.config.themes.some((theme) => theme.name === 'default')).toBe(true);
      expect(manifest.config.fonts).toEqual(['sans', 'serif', 'mono']);
      expect(manifest.syntax.macros.enabledByDefault).toBe(true);
      expect(manifest.syntax.macros.tags).toEqual(['macro', 'use']);
      expect(manifest.syntax.fieldScope.itemBinding).toBe('item');
      expect(manifest.syntax.fieldScope.indexBinding).toBe('index');
      expect(manifest.syntax.typedDatasets.tableTransforms.summarize.returnColumns.map((col) => col.name))
        .toEqual(['group', 'count', 'sum', 'average']);

      expect(manifest.functions.builtin).toHaveLength(BUILTIN_FUNCTIONS.length);
      const summarize = manifest.functions.builtin.find((fn) => fn.name === 'summarize');
      expect(summarize?.returnColumns).toEqual(['group', 'count', 'sum', 'average']);
      expect(manifest.functions.reservedNames).toEqual([...RESERVED_NAMES].sort());
      expect(manifest.functions.variableFunctionNames).toEqual([...VARIABLE_FUNCTION_NAMES].sort());

      for (const decl of ['const', 'computed', 'external', 'dataset']) {
        expect(manifest.components.find((entry) => entry.name === decl)?.kind).toBe('declaration');
      }
      expect(manifest.diagnostics?.length ?? 0).toBeGreaterThan(0);

      assertCompletionParity(manifest);
      assertExamplesCompile(manifest);
    });

    it('supports minimal preset and excludes diagnostics/examples when requested', () => {
      const compileOptions: LocalCompileOptions = {
        config: createLocalConfig({ presets: [minimalPreset] }),
      };
      const manifest = createLocalCapabilityManifest({
        compileOptions,
        includeDiagnostics: false,
        includeExamples: false,
      });

      expect(manifest.config.preset).toBe('minimal');
      expect(manifest.diagnostics).toBeUndefined();
      expect(manifest.examples).toBeUndefined();
      expect(manifest.components.some((entry) => entry.name === 'dataset')).toBe(true);
      expect(manifest.components.some((entry) => entry.name === 'chart')).toBe(false);
      assertCompletionParity(manifest, compileOptions);

      const withExamples = createLocalCapabilityManifest({ compileOptions });
      assertExamplesCompile(withExamples, compileOptions);
    });

    it('includes negotiated host documentExpressionsV2 functions and matches completion', () => {
      const compileOptions: LocalCompileOptions = {
        documentExpressionsV2: negotiateLocalDocumentExpressions(offer),
      };
      const manifest = createLocalCapabilityManifest({ compileOptions });
      expect(manifest.functions.host.length).toBe(offer.functions.length);
      expect(manifest.functions.host[0]).toMatchObject({
        name: 'discount',
        protocol: 'rhemlet-document-expressions/v2',
        result: 'number',
      });
      expect(manifest.examples?.some((example) => example.id === 'host-function')).toBe(true);
      assertCompletionParity(manifest, compileOptions);
      assertExamplesCompile(manifest, compileOptions);
    });

    it('includes custom project plugin components and theme font aliases without polluting projectRoot', async () => {
      const before = (await readdir(projectRoot)).sort();
      const project = await buildLocalProjectHost({
        projectRoot,
        defaultPreset: true,
        includeWebviewBundle: false,
        includeStandaloneBundle: false,
      });
      const after = (await readdir(projectRoot)).sort();
      expect(after).toEqual(before);

      const activeTheme = hasSciFiTheme ? 'sci-fi' : 'paper';
      const manifest = createLocalCapabilityManifest({
        compileOptions: project.host.compileOptions,
        theme: activeTheme,
        locale: 'zh',
      });
      expect(manifest.locale).toBe('zh');
      expect(manifest.config.themes.some((theme) => theme.name === activeTheme)).toBe(true);
      const custom = manifest.components.find((entry) => entry.name === 'discount-selector');
      expect(custom).toMatchObject({
        id: 'example/discount-selector',
        kind: 'component',
        form: 'leaf',
      });
      const text = manifest.components.find((entry) => entry.name === 'text');
      expect(text?.props.font?.values).toContain('display');
      expect(manifest.examples?.some((example) => example.id === 'custom-component')).toBe(true);
      assertCompletionParity(manifest, project.host.compileOptions);
      assertExamplesCompile(manifest, project.host.compileOptions);
    });

    it('rejects invalid compile options loudly', () => {
      expect(() => createLocalCapabilityManifest({
        compileOptions: { strict: 'yes' as unknown as boolean },
      })).toThrow(/Invalid compile options/);
    });

    it('resolves preset config when compileOptions.config is omitted and rejects contradictions or unknown themes', () => {
      const noneManifest = createLocalCapabilityManifest({ preset: 'none' });
      expect(noneManifest.config.preset).toBe('none');
      expect(noneManifest.components).toHaveLength(4);
      expect(noneManifest.components.map((entry) => entry.name).sort())
        .toEqual(['computed', 'const', 'dataset', 'external']);
      assertExamplesCompile(noneManifest, { config: createLocalConfig({ presets: [] }) });

      const minimalManifest = createLocalCapabilityManifest({ preset: 'minimal' });
      expect(minimalManifest.config.preset).toBe('minimal');
      expect(minimalManifest.components).toHaveLength(23);
      assertExamplesCompile(minimalManifest, { config: createLocalConfig({ presets: [minimalPreset] }) });

      const defaultConfig = createLocalConfig({ presets: [defaultPreset] });
      expect(() => createLocalCapabilityManifest({ preset: 'custom' })).toThrow(TypeError);
      expect(() => createLocalCapabilityManifest({
        preset: 'none',
        compileOptions: { config: defaultConfig },
      })).toThrow(TypeError);
      expect(() => createLocalCapabilityManifest({
        preset: 'minimal',
        compileOptions: { config: defaultConfig },
      })).toThrow(TypeError);
      expect(() => createLocalCapabilityManifest({
        preset: 'default',
        compileOptions: { config: createLocalConfig({ presets: [] }) },
      })).toThrow(TypeError);
      expect(() => createLocalCapabilityManifest({ theme: 'nonexistent' })).toThrow(TypeError);
      expect(() => createLocalCapabilityManifest({ theme: '' })).toThrow(TypeError);

      const hostOnlyOptions: LocalCompileOptions = {
        hostComponents: [{ name: 'callout-box', form: 'leaf', props: { title: { kind: 'string' } } }],
      };
      const hostManifest = createLocalCapabilityManifest({ preset: 'custom', compileOptions: hostOnlyOptions });
      expect(hostManifest.config.preset).toBe('custom');
    });

    it('handles V1 inline-only and V2 captured-dependency host functions while preserving version and typed dependencies', () => {
      const v1Offer: LocalDocumentExpressionOffer = {
        target: 'document',
        protocols: ['rhemlet-document-expressions/v1'],
        sdkRange: '^0.7.0',
        functions: [
          {
            name: 'withTax',
            version: '1.2.3',
            parameter: { name: 'amount', kind: 'number' },
            dependencies: [{ name: 'taxRate', kind: 'number' }],
            result: 'number',
            body: 'amount * (1 + taxRate / 100)',
          },
        ],
      };
      const v1Options: LocalCompileOptions = {
        documentExpressions: negotiateLocalDocumentExpressions(v1Offer),
      };
      const v1Manifest = createLocalCapabilityManifest({ compileOptions: v1Options });
      expect(v1Manifest.functions.host).toHaveLength(1);
      expect(v1Manifest.functions.host[0]).toMatchObject({
        name: 'withTax',
        version: '1.2.3',
        protocol: 'rhemlet-document-expressions/v1',
        parameters: [{ name: 'amount', kind: 'number' }],
        dependencies: [{ name: 'taxRate', kind: 'number' }],
        result: 'number',
      });
      const v1Example = v1Manifest.examples?.find((ex) => ex.id === 'host-function');
      expect(v1Example?.source).toContain('{{ withTax(1) }}');
      expect(v1Example?.source).toContain('<number bind="taxRate"');
      expect(v1Example?.source).not.toContain('<computed');
      assertExamplesCompile(v1Manifest, v1Options);

      // V1 under preset: 'none' declares dependencies with <const> instead of <number>.
      const v1NoneManifest = createLocalCapabilityManifest({ preset: 'none', compileOptions: v1Options });
      const v1NoneExample = v1NoneManifest.examples?.find((ex) => ex.id === 'host-function');
      expect(v1NoneExample?.source).toContain('<const name="taxRate" value="{{ 10 }}">');
      expect(v1NoneExample?.source).not.toContain('<computed');
      assertExamplesCompile(v1NoneManifest, { ...v1Options, config: createLocalConfig({ presets: [] }) });

      const v2DepOffer: LocalDocumentExpressionOfferV2 = {
        target: 'document',
        protocols: ['rhemlet-document-expressions/v2'],
        sdkRange: '^0.7.0',
        functions: [
          {
            name: 'applyMargin',
            version: '2.0.1',
            parameters: [
              { name: 'cost', kind: 'number' },
              { name: 'units', kind: 'number' },
            ],
            dependencies: [{ name: 'result', kind: 'number' }],
            result: 'number',
            body: 'cost * units + result',
          },
        ],
      };
      const v2DepOptions: LocalCompileOptions = {
        documentExpressionsV2: negotiateLocalDocumentExpressions(v2DepOffer),
      };
      const v2Manifest = createLocalCapabilityManifest({ compileOptions: v2DepOptions });
      expect(v2Manifest.functions.host[0]).toMatchObject({
        name: 'applyMargin',
        version: '2.0.1',
        protocol: 'rhemlet-document-expressions/v2',
        parameters: [
          { name: 'cost', kind: 'number' },
          { name: 'units', kind: 'number' },
        ],
        dependencies: [{ name: 'result', kind: 'number' }],
        result: 'number',
      });
      const v2Example = v2Manifest.examples?.find((ex) => ex.id === 'host-function');
      expect(v2Example?.source).toContain('<computed name="output" value="{{ applyMargin(1, 2) }}">');
      assertExamplesCompile(v2Manifest, v2DepOptions);
    });

    it('exposes accurate signatures, structured parameters and returns for all built-in functions', () => {
      const manifest = createLocalCapabilityManifest();
      expect(manifest.functions.builtin).toHaveLength(57);
      for (const fn of manifest.functions.builtin) {
        expect(fn.parameters.length, fn.name).toBeGreaterThanOrEqual(fn.minArity);
        expect(typeof fn.returns, fn.name).toBe('string');
        expect(fn.returns.length, fn.name).toBeGreaterThan(0);
      }

      const byName = new Map(manifest.functions.builtin.map((fn) => [fn.name, fn] as const));
      expect(byName.get('formatNumber')?.signature).toBe('formatNumber(value, digits?, locale?, grouping?)');
      expect(byName.get('formatNumber')?.parameters).toEqual([
        { name: 'value', type: 'number | null' },
        { name: 'digits', type: 'number', optional: true, defaultValue: 2 },
        { name: 'locale', type: 'string', optional: true, defaultValue: 'en-US' },
        { name: 'grouping', type: 'boolean', optional: true, defaultValue: true },
      ]);
      expect(byName.get('formatDate')?.signature).toBe('formatDate(date, locale?)');
      expect(byName.get('formatDate')?.parameters).toEqual([
        { name: 'date', type: 'string' },
        { name: 'locale', type: 'string', optional: true, defaultValue: 'en-US' },
      ]);
      expect(byName.get('dateDiff')?.signature).toBe('dateDiff(left, right, unit?)');
      expect(byName.get('dateDiff')?.parameters).toEqual([
        { name: 'left', type: 'string' },
        { name: 'right', type: 'string' },
        { name: 'unit', type: 'string', optional: true, defaultValue: 'days' },
      ]);
      expect(byName.get('average')?.returns).toBe('number | null');
      expect(byName.get('minOf')?.returns).toBe('number | null');
      expect(byName.get('maxOf')?.returns).toBe('number | null');
      expect(byName.get('ifBlank')?.parameters[0]).toEqual({ name: 'text', type: 'string' });
      expect(byName.get('lookup')?.returns).toBe('string | string[] | null');

      const compileCheck = compileLocal("Formatted: {{ formatNumber(42, 2, 'en-US', false) }}", { strict: true });
      expect(compileCheck.ok).toBe(true);
      expect(compileCheck.diagnostics).toEqual([]);
    });
  });

  describe('rhemlet capabilities and lint --project-root / --preset CLI', () => {
    it('outputs capability manifests for default, minimal, zh, -o file, and --project-root', async () => {
      const defaultRun = runCli(['capabilities']);
      expect(defaultRun.status, defaultRun.stderr).toBe(0);
      const defaultManifest = JSON.parse(defaultRun.stdout);
      expect(defaultManifest.format).toBe(LOCAL_CAPABILITY_MANIFEST_FORMAT);
      expect(defaultManifest.config.preset).toBe('default');

      const minimalRun = runCli(['capabilities', '--preset', 'minimal', '--no-diagnostics', '--no-examples']);
      expect(minimalRun.status, minimalRun.stderr).toBe(0);
      const minimalManifest = JSON.parse(minimalRun.stdout);
      expect(minimalManifest.config.preset).toBe('minimal');
      expect(minimalManifest.diagnostics).toBeUndefined();
      expect(minimalManifest.examples).toBeUndefined();

      const zhOut = join(tempRoot, 'caps-zh.json');
      const zhRun = runCli(['capabilities', '--locale', 'zh', '-o', zhOut]);
      expect(zhRun.status, zhRun.stderr).toBe(0);
      const zhManifest = JSON.parse(await readFile(zhOut, 'utf8'));
      expect(zhManifest.locale).toBe('zh');

      const projectRun = runCli(['capabilities', '--project-root', projectRoot]);
      expect(projectRun.status, projectRun.stderr).toBe(0);
      const projectManifest = JSON.parse(projectRun.stdout);
      expect(projectManifest.components.some((entry: { name: string }) => entry.name === 'discount-selector')).toBe(true);
      expect(projectManifest.config.themes.some((theme: { name: string }) => theme.name === (hasSciFiTheme ? 'sci-fi' : 'paper'))).toBe(true);

      expect(runCli(['capabilities', '--bogus']).status).toBe(2);
      expect(runCli(['capabilities', '--preset', 'unknown']).status).toBe(2);
      expect(runCli(['capabilities', '--theme-dir', 'theme']).status).toBe(2);
      expect(runCli(['capabilities', '--project-root', join(tempRoot, 'missing-dir')]).status).toBe(3);

      // Reject empty option values and unknown --theme with exit code 2.
      for (const badArgs of [
        ['capabilities', '--project-root='],
        ['capabilities', '--project-root', ''],
        ['capabilities', '--document-expressions='],
        ['capabilities', '--theme-dir='],
        ['capabilities', '--plugin-dir='],
        ['capabilities', '--extensions='],
        ['capabilities', '--preset='],
        ['capabilities', '--locale='],
        ['capabilities', '--theme='],
        ['capabilities', '--theme=nonexistent'],
        ['capabilities', '--theme', 'nonexistent'],
        ['capabilities', '-o='],
        ['capabilities', '--output='],
        ['capabilities', '--output', ''],
        ['lint', '--project-root=', '-'],
        ['lint', '--document-expressions=', '-'],
        ['lint', '--preset=', '-'],
        ['lint', '--theme-dir=', '-'],
        ['lint', '--plugin-dir=', '-'],
        ['lint', '--extensions=', '-'],
      ]) {
        const result = runCli(badArgs, badArgs[0] === 'lint' ? 'Hello' : undefined);
        expect(result.status, `Expected exit 2 for ${badArgs.join(' ')} (stderr: ${result.stderr})`).toBe(2);
        expect(result.stderr.length, `Expected stderr message for ${badArgs.join(' ')}`).toBeGreaterThan(0);
      }

      const noneRun = runCli(['capabilities', '--preset', 'none']);
      expect(noneRun.status, noneRun.stderr).toBe(0);
      const noneManifest = JSON.parse(noneRun.stdout);
      expect(noneManifest.config.preset).toBe('none');
      expect(noneManifest.components).toHaveLength(4);
    });

    it('reports missing contract files as I/O errors with and without project discovery', () => {
      const missing = join(tempRoot, 'missing.json');
      for (const flags of [[], ['--project-root', projectRoot]]) {
        const result = runCli(['capabilities', ...flags, '--document-expressions', missing]);
        expect(result.status, result.stderr).toBe(4);
        expect(result.stderr).toContain('missing.json');
        expect(result.stdout).toBe('');
      }
    });

    it('keeps JSON valid for synchronous and late project logs', async () => {
      const noisyProject = join(tempRoot, 'noisy-project');
      await mkdir(join(noisyProject, 'plugin', 'noisy'), { recursive: true });
      await writeFile(
        join(noisyProject, 'plugin', 'noisy', 'index.ts'),
        [
          "import { defineReactComponentPackage } from '@rhemlet/engine/react';",
          "console.log('Project ready');",
          "console.info('Project info');",
          "process.once('beforeExit', () => {",
          "  console.log('Late console');",
          "  process.stdout.write('Late raw\\n');",
          "});",
          "process.stdout.write('Raw noise\\n');",
          "export default defineReactComponentPackage({",
          "  id: 'example/noisy-box',",
          "  name: 'noisy-box',",
          "  version: '1.0.0',",
          "  capabilities: { interactive: false, static: true, ssr: true, offline: true },",
          "  render: () => 'ok',",
          "});",
          '',
        ].join('\n'),
        'utf8',
      );

      const capsRun = runCli(['capabilities', '--project-root', noisyProject]);
      expect(capsRun.status, capsRun.stderr).toBe(0);
      expect(capsRun.stdout).not.toContain('Project ready');
      expect(capsRun.stdout).not.toContain('Raw noise');
      const capsJson = JSON.parse(capsRun.stdout);
      expect(capsJson.components.some((entry: { name: string }) => entry.name === 'noisy-box')).toBe(true);
      expect(capsRun.stderr).toContain('Project ready');
      expect(capsRun.stderr).toContain('Raw noise');
      expect(capsRun.stderr).toContain('Late console');
      expect(capsRun.stderr).toContain('Late raw');

      const lintRun = runCli(['lint', '--json', '--strict', '--project-root', noisyProject, '-'], '<noisy-box>');
      expect(lintRun.status, lintRun.stderr).toBe(0);
      expect(lintRun.stdout).not.toContain('Project ready');
      expect(lintRun.stdout).not.toContain('Raw noise');
      const lintJson = JSON.parse(lintRun.stdout);
      expect(lintJson[0].ok).toBe(true);
      expect(lintRun.stderr).toContain('Project ready');
      expect(lintRun.stderr).toContain('Raw noise');
      expect(lintRun.stderr).toContain('Late console');
      expect(lintRun.stderr).toContain('Late raw');
    });

    it('lints custom components with --project-root and enforces --preset minimal', () => {
      const customDoc = '<discount-selector bind="rate" label="Rate" state-key="quote" initial="15">\n\nRate: {{ rate }}%';
      const defaultLint = runCli(['lint', '--json', '--strict', '-'], customDoc);
      expect(defaultLint.status).toBe(1);
      const defaultReport = JSON.parse(defaultLint.stdout)[0];
      expect(defaultReport.ok).toBe(false);
      expect(defaultReport.diagnostics.some((d: { code: string }) => d.code === 'local.html' || d.code === 'local.tag.unclosed' || d.code === 'local.component.unknown')).toBe(true);

      const projectLint = runCli(['lint', '--json', '--strict', '--project-root', projectRoot, '-'], customDoc);
      expect(projectLint.status, projectLint.stderr).toBe(0);
      const projectReport = JSON.parse(projectLint.stdout)[0];
      expect(projectReport.ok).toBe(true);
      expect(projectReport.diagnostics).toEqual([]);

      const minimalOnlyDoc = '<chart kind="bar" title="Sales" rows="{{ [] }}"></chart>';
      const minimalLint = runCli(['lint', '--json', '--preset', 'minimal', '--strict', '-'], minimalOnlyDoc);
      expect(minimalLint.status).toBe(1);
      expect(JSON.parse(minimalLint.stdout)[0].ok).toBe(false);
    });
  });
});
