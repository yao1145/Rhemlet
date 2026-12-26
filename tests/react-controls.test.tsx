import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { compileExpression, compileLocal, createLocalRuntime } from '../src/local';
import { normalizeDynamicSelection } from '../src/local/evaluation/choice-values';
import type {
  Diagnostic,
  LocalDocument,
  LocalNode,
  LocalRuntime,
  LocalValidation,
  LocalValue,
} from '../src/local/types';
import { SelectView } from '../src/components/controls/controls';
import { DEFAULT_SEMANTIC_COMPONENTS } from '../src/presets/default-semantics';
import {
  createLocalComponentContext,
  type LocalComponentAdapterEnvironment,
  type LocalComponentContext,
} from '../src/react/component-api';
import { inlinePlainText } from '../src/react/component-utils';
import {
  LocalDocumentView,
  LocalReactiveDocument,
  type LocalImageResolver,
  type LocalUrlPolicy,
} from '../src/react/rendering/document/LocalDocumentView';
import { validationDiagnosticKey } from '../src/react/rendering/document/view-revision';
import type { LocalRenderMode } from '../src/react/rendering/render-types';
import { buildDataTableModel } from '../src/react/rendering/table/data-table';
import { renderLocalStaticDocument } from '../src/react/server';
import { createLocalConfig, defineLocalComponent } from '../src/sdk';
import { LOCAL_THEME_PROTOCOL, type LocalThemeDefinition } from '../src/themes/document-theme';

interface MountedDocument {
  document: LocalDocument;
  runtime: LocalRuntime;
}

function compileMounted(
  source: string,
  externalValues?: Record<string, LocalValue>,
): MountedDocument {
  const result = compileLocal(source);
  if (!result.ok) {
    throw new Error(result.diagnostics.map((item) => `${item.code}: ${item.message}`).join('\n'));
  }
  return {
    document: result.document,
    runtime: createLocalRuntime(
      result.document,
      externalValues ? { externalValues } : undefined,
    ),
  };
}

interface ViewRenderOptions {
  mode?: LocalRenderMode;
  locale?: 'en' | 'zh';
  staticFirst?: boolean;
  themes?: readonly LocalThemeDefinition[];
  imageResolver?: LocalImageResolver;
  urlPolicy?: LocalUrlPolicy;
  diagnostics?: Diagnostic[];
}

function renderDocument(
  document: LocalDocument,
  runtime: LocalRuntime,
  options: ViewRenderOptions = {},
): string {
  return renderToStaticMarkup(
    <LocalDocumentView
      document={document}
      runtime={runtime}
      mode={options.mode}
      locale={options.locale}
      staticFirst={options.staticFirst}
      themes={options.themes}
      imageResolver={options.imageResolver}
      urlPolicy={options.urlPolicy}
      onDiagnostics={options.diagnostics ? (items) => options.diagnostics!.push(...items) : undefined}
    />,
  );
}

function renderSource(
  source: string,
  options: ViewRenderOptions & { externalValues?: Record<string, LocalValue> } = {},
): string {
  const { document, runtime } = compileMounted(source, options.externalValues);
  try {
    return renderDocument(document, runtime, options);
  } finally {
    runtime.dispose();
  }
}

function nodesNamed(document: LocalDocument, name: string): LocalNode[] {
  const found: LocalNode[] = [];
  const visit = (nodes: LocalNode[] | undefined) => {
    for (const node of nodes ?? []) {
      if (node.type === 'component' && node.name === name) found.push(node);
      visit(node.children);
    }
  };
  visit(document.nodes);
  return found;
}

function findBound(document: LocalDocument, bind: string): LocalNode {
  const found: LocalNode[] = [];
  const visit = (nodes: LocalNode[]) => {
    for (const node of nodes) {
      const attrs = node.attrs ?? {};
      if (Object.entries(attrs).some(([key, value]) => key.startsWith('bind') && value === bind)) {
        found.push(node);
      }
      if (node.children) visit(node.children);
    }
  };
  visit(document.nodes);
  const node = found[0];
  if (!node) throw new Error(`Missing binding ${bind}`);
  return node;
}

function setBoundValue(
  mounted: MountedDocument,
  bind: string,
  value: string | number | boolean | string[],
  slot?: string,
): void {
  const diagnostics = mounted.runtime.set(findBound(mounted.document, bind), value, slot);
  if (diagnostics.length) {
    throw new Error(diagnostics.map((item) => item.message).join('; '));
  }
}

/* ----------------------------------------------------- validation & tone */

const CONTROL_ID = 'control-1';
const VALIDATION_ID = 'validation-1';

function numberControl(rangeStart = 0): LocalNode {
  return {
    type: 'component',
    id: CONTROL_ID,
    name: 'number',
    range: { start: rangeStart, end: rangeStart + 10 },
    attrs: { bind: 'a', label: 'Amount', initial: '0' },
  };
}

function ruleNode(rangeStart: number, fields: string, message: string): LocalNode {
  return {
    type: 'component',
    id: VALIDATION_ID,
    name: 'validation',
    range: { start: rangeStart, end: rangeStart + 20 },
    attrs: { when: '{{ a > 0 }}', message, fields },
  };
}

function validationDocument(
  options: {
    fields?: string[];
    message?: string;
    nodes?: LocalNode[];
    validations?: LocalValidation[];
  } = {},
): LocalDocument {
  const range = { start: 40, end: 60 };
  return {
    syntax: 'local',
    source: '',
    initialState: { a: 0 },
    bindings: {
      a: { name: 'a', nodeIds: [CONTROL_ID], type: 'number', initial: 0 },
    },
    nodes: options.nodes ?? [numberControl(), ruleNode(range.start, 'a', 'Amount must be positive')],
    validations: options.validations ?? [
      {
        nodeId: VALIDATION_ID,
        expression: 'a > 0',
        dependencies: ['a'],
        message: options.message ?? 'Amount must be positive',
        fields: options.fields ?? ['a'],
        range,
      },
    ],
  };
}

function makeDiagnostic(
  code: string,
  range: { start: number; end: number },
  message: string,
): Diagnostic {
  return { code, message, severity: 'error', range, line: 1, column: 1 };
}

function renderWithValidation(document: LocalDocument, validate: () => Diagnostic[]): string {
  const runtime = createLocalRuntime(document);
  runtime.validate = validate;
  try {
    return renderDocument(document, runtime);
  } finally {
    runtime.dispose();
  }
}

function hintTag(html: string): string {
  const match = /<span[^>]*class="local-validation-hint"[^>]*>/.exec(html);
  if (!match) throw new Error(`Missing validation hint tag in ${html}`);
  return match[0];
}

function validationHintId(html: string): string {
  const tag = hintTag(html);
  const id = /\bid="([^"]+)"/.exec(tag);
  if (!id) throw new Error(`Missing validation hint id in ${tag}`);
  return id[1];
}

describe('validation hints', () => {
  it('announces a failed rule and associates its fields with a unique id', () => {
    const document = validationDocument();
    const rule = document.validations![0];
    const html = renderWithValidation(document, () => [
      makeDiagnostic('local.validation.failed', rule.range, rule.message),
    ]);
    const id = validationHintId(html);

    expect(html).toContain('Amount must be positive');
    expect(hintTag(html)).toContain('role="status"');
    expect(hintTag(html)).toContain('aria-live="polite"');
    expect(html).toContain(`aria-describedby="${id}"`);
    expect(html).toContain('aria-invalid="true"');
  });

  it('keeps an empty hint span with its id when the rule passes', () => {
    const html = renderWithValidation(validationDocument(), () => []);
    const id = validationHintId(html);

    expect(hintTag(html)).not.toContain('role="status"');
    expect(hintTag(html)).not.toContain('aria-live');
    expect(html).not.toContain('Amount must be positive');
    expect(html).not.toContain(`aria-describedby="${id}"`);
    expect(html).not.toContain('aria-invalid="true"');
  });

  it('shows a visible error when the rule expression cannot be evaluated', () => {
    const document = validationDocument();
    const rule = document.validations![0];
    const html = renderWithValidation(document, () => [
      makeDiagnostic('local.validation.expression', rule.range, 'Division by zero.'),
    ]);

    expect(html).toContain('This rule cannot be evaluated');
    expect(html).toContain('Division by zero.');
    expect(html).toContain('aria-invalid="true"');
    expect(hintTag(html)).toContain('role="status"');
  });

  it('does not announce a hint inside hidden content but keeps the rule association', () => {
    const range = { start: 60, end: 80 };
    const ifNode: LocalNode = {
      type: 'component',
      id: 'if-1',
      name: 'if',
      range: { start: 0, end: 9 },
      attrs: { when: '{{ show }}' },
      children: [numberControl(10), ruleNode(range.start, 'a', 'Amount must be positive')],
    };
    const document: LocalDocument = {
      syntax: 'local',
      source: '',
      initialState: { show: false, a: 0 },
      bindings: {
        show: { name: 'show', nodeIds: [], type: 'boolean', initial: false },
        a: { name: 'a', nodeIds: [CONTROL_ID], type: 'number', initial: 0 },
      },
      nodes: [ifNode],
      validations: [
        {
          nodeId: VALIDATION_ID,
          expression: 'a > 0',
          dependencies: ['a'],
          message: 'Amount must be positive',
          fields: ['a'],
          range,
        },
      ],
    };
    const html = renderWithValidation(document, () => [
      makeDiagnostic('local.validation.failed', range, 'Amount must be positive'),
    ]);

    expect(html).toContain('aria-invalid="true"');
    expect(hintTag(html)).not.toContain('role="status"');
    expect(hintTag(html)).not.toContain('aria-live');
  });

  it('scopes hint ids to each document instance', () => {
    const document = validationDocument();
    const rule = document.validations![0];
    const runtime = createLocalRuntime(document);
    runtime.validate = () => [makeDiagnostic('local.validation.failed', rule.range, rule.message)];
    try {
      const html = renderToStaticMarkup(
        <>
          <LocalDocumentView document={document} runtime={runtime} />
          <LocalDocumentView document={document} runtime={runtime} />
        </>,
      );
      const tags = html.match(/<span[^>]*class="local-validation-hint"[^>]*>/g) ?? [];
      const ids = tags.map((tag) => /\bid="([^"]+)"/.exec(tag)?.[1] ?? '');
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
    } finally {
      runtime.dispose();
    }
  });

  it('keeps validation hints and fields separate for macro instances sharing a source range', () => {
    const { document, runtime } = compileMounted(
      [
        '<!-- reactive-md: local-draft-4 + macros -->',
        '<macro name="counter" params="start">',
        '<number bind="count" initial="{{ start }}" label="Count">',
        '<validation fields="count" when="{{ count > 3 }}" message="Count is too low">',
        '</macro>',
        '<use macro="counter" start="{{ 2 }}">',
        '<use macro="counter" start="{{ 6 }}">',
      ].join('\n'),
    );
    try {
      const output = renderLocalStaticDocument({ document, runtime });
      if (!output.ok) throw new Error(JSON.stringify(output.diagnostics));
      const hints = output.markup.match(/<span[^>]*class="local-validation-hint"[^>]*>/g) ?? [];
      const ids = hints.map((tag) => /\bid="([^"]+)"/.exec(tag)?.[1]);
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
      expect(hints[0]).toContain('role="status"');
      expect(hints[1]).not.toContain('role="status"');

      const interactive = renderDocument(document, runtime);
      const failingHintId = validationHintId(interactive);
      expect(interactive.match(/aria-describedby="[^"]*-validation-\d+"/g)).toEqual([
        `aria-describedby="${failingHintId}"`,
      ]);

      const firstFailure = validationDiagnosticKey(document, runtime.validate());
      const controls = document.nodes.filter((node) => node.name === 'number');
      expect(runtime.set(controls[0], 6)).toEqual([]);
      expect(runtime.set(controls[1], 2)).toEqual([]);
      const secondFailure = validationDiagnosticKey(document, runtime.validate());
      expect(secondFailure).not.toBe(firstFailure);
    } finally {
      runtime.dispose();
    }
  });
});

function toneDocument(
  name: 'badge' | 'alert',
  tone: string,
  bindings: LocalDocument['bindings'] = {},
): LocalDocument {
  return {
    syntax: 'local',
    source: '',
    initialState: {},
    bindings,
    nodes: [
      {
        type: 'component',
        id: `${name}-1`,
        name,
        range: { start: 0, end: 9 },
        attrs: { tone },
        children: [
          { type: 'text', id: `${name}-text`, range: { start: 10, end: 14 }, value: 'Status' },
        ],
      },
    ],
  };
}

function renderTone(document: LocalDocument): string {
  const runtime = createLocalRuntime(document);
  try {
    return renderDocument(document, runtime);
  } finally {
    runtime.dispose();
  }
}

const booleanBinding = (initial: boolean): LocalDocument['bindings'] => ({
  flag: { name: 'flag', nodeIds: [], type: 'boolean', initial },
});

const numberBinding = (initial: number): LocalDocument['bindings'] => ({
  n: { name: 'n', nodeIds: [], type: 'number', initial },
});

describe('controlled tone', () => {
  it('keeps the original static tones and their roles', () => {
    const badge = renderTone(toneDocument('badge', 'success'));
    expect(badge).toContain('md-badge-success');
    expect(badge).not.toContain('local-tone-error');

    const alert = renderTone(toneDocument('alert', 'warning'));
    expect(alert).toContain('local-alert-warning');
    expect(alert).toContain('role="alert"');

    const error = renderTone(toneDocument('alert', 'error'));
    expect(error).toContain('md-alert-error');
    expect(error).toContain('local-alert-error');
    expect(error).toContain('role="alert"');
  });

  it('follows a dynamic expression between allowed enum values', () => {
    const warning = renderTone(
      toneDocument('badge', "{{ flag ? 'success' : 'warning' }}", booleanBinding(false)),
    );
    expect(warning).toContain('md-badge-warning');
    expect(warning).not.toContain('local-tone-error');

    const success = renderTone(
      toneDocument('badge', "{{ flag ? 'success' : 'warning' }}", booleanBinding(true)),
    );
    expect(success).toContain('md-badge-success');
    expect(success).not.toContain('local-tone-error');

    const error = renderTone(
      toneDocument('alert', "{{ flag ? 'error' : 'info' }}", booleanBinding(true)),
    );
    expect(error).toContain('local-alert-error');
    expect(error).not.toContain('local-tone-error');
  });

  it('falls back visibly for an out-of-enum dynamic value without injecting classes', () => {
    const html = renderTone(
      toneDocument('badge', "{{ n > 0 ? 'success' : 'danger' }}", numberBinding(0)),
    );
    expect(html).toContain('md-badge-neutral');
    expect(html).toContain('local-tone-error');
    expect(html).toContain('Invalid tone; using the default style');
    expect(html).not.toContain('danger');
  });

  it('falls back visibly when the tone expression fails', () => {
    const html = renderTone(toneDocument('alert', '{{ 1 / n }}', numberBinding(0)));
    expect(html).toContain('local-alert-info');
    expect(html).toContain('local-tone-error');
    expect(html).not.toContain('local-alert-success');
  });

  it('leaves an invalid static tone on the original silent fallback', () => {
    const html = renderTone(toneDocument('badge', 'danger'));
    expect(html).toContain('md-badge-neutral');
    expect(html).not.toContain('local-tone-error');
    expect(html).not.toContain('danger');
  });
});

/* ------------------------------------------- constraints & boundaries */

describe('constraint and generated-content boundaries', () => {
  it('associates rules with writable visual selections as well as input controls', () => {
    const { document, runtime } = compileMounted(
      '<table bind="selected" key="ID">\n| ID | Item |\n| --- | --- |\n| a | Alpha |\n</table>\n<validation when="{{ selected != \'\' }}" message="Choose an item" fields="selected">',
    );
    try {
      expect(runtime.validate()).toHaveLength(1);
      const html = renderDocument(document, runtime);
      expect(html).toContain('aria-invalid="true"');
      expect(html).toMatch(/aria-describedby="[^"]*validation-0"/);
    } finally {
      runtime.dispose();
    }
  });

  it('allows empty literals in either branch of a conditional string collection', () => {
    for (const source of ["flag ? ['a'] : []", "flag ? [] : ['a']"]) {
      const expression = compileExpression(source);
      expect(expression.inferType({ flag: 'boolean' })).toBe('array');
      expect(Array.isArray(expression.evaluate({ flag: true }))).toBe(true);
      expect(Array.isArray(expression.evaluate({ flag: false }))).toBe(true);
    }
  });

  it('renders all valid static integer spellings for row limits', () => {
    for (const max of ['2.0', '2e0', '+2']) {
      const html = renderSource(
        `<data-table label="Integer spelling" rows="{{ ['a'] }}" key="{{ item }}" max-rows="${max}">\n<column label="Value" value="{{ item }}">\n</data-table>`,
      );
      expect(html).toContain('<table');
      expect(html).not.toContain('local-data-table-error');
    }
  });

  it('rejects internal anonymous binding keys as public validation fields', () => {
    const source = '<number label="Anonymous">';
    const initial = compileLocal(source);
    if (!initial.ok) throw new Error(JSON.stringify(initial.diagnostics));
    const internal = Object.keys(initial.document.bindings)[0];
    expect(internal.startsWith('@')).toBe(true);
    const result = compileLocal(
      `${source}\n<validation when="{{ false }}" fields="${internal}" message="Invalid">`,
    );
    expect(result.ok).toBe(false);
  });

  it('bounds generated row identities even when cells contain no output', () => {
    const result = buildDataTableModel({
      rows: Array.from({ length: 50 }, (_, index) => `a${index}`),
      columns: [{ label: 'Empty', value: "''" }],
      keyExpression: `replace(item, 'a', '${'x'.repeat(3000)}')`,
      runtime: { evaluate: () => null },
      maxRows: 50,
    });
    expect(result.ok).toBe(false);
  });

  it('counts cell error placeholders toward the generated-content budget', () => {
    expect(
      buildDataTableModel({
        rows: ['a'],
        columns: [{ label: 'Value', value: '1 / 0' }],
        keyExpression: 'item',
        runtime: { evaluate: () => null },
        budget: 10,
      }),
    ).toMatchObject({ ok: false, failure: 'text-budget' });
  });
});

/* ----------------------------------------------------- dynamic options */

function componentContext(
  runtime: LocalRuntime,
  node: LocalNode,
  renderInline: LocalComponentAdapterEnvironment['renderInline'] = () => null,
  definitions: readonly (typeof DEFAULT_SEMANTIC_COMPONENTS)[number][] = DEFAULT_SEMANTIC_COMPONENTS,
): LocalComponentContext {
  return createLocalComponentContext(node, {
    runtime,
    mode: 'interactive',
    locale: 'en',
    visible: true,
    disabled: false,
    disabledInvalid: false,
    resetToken: 0,
    definitionFor: (name) => definitions.find((item) => item.name === name),
    validationFieldFor: () => ({ invalid: false }),
    validationHintFor: () => null,
    sourceAttributes: () => ({}),
    renderChildren: () => null,
    renderInline,
    renderToText: () => '',
    report: () => {},
    targetId: () => undefined,
    anchorId: () => undefined,
    jumpAllowed: () => false,
    jumpTo: () => 'missing',
  });
}

const DYNAMIC_OPTIONS_SOURCE = [
  '<external name="subjects" type="string-array">',
  '<select bind="subject" label="Subject" options="{{ subjects }}"></select>',
  '<multi-select bind="picked" label="Picked" options="{{ subjects }}" max-selected="2"></multi-select>',
].join('\n');

describe('dynamic option rendering', () => {
  it('renders select and multi-select labels from an external string array', () => {
    const diagnostics: Diagnostic[] = [];
    const html = renderSource(DYNAMIC_OPTIONS_SOURCE, {
      externalValues: { subjects: ['Math', 'Physics', 'Chemistry'] },
      diagnostics,
    });
    expect(html).toContain('Subject');
    expect(html).toContain('Picked');
    expect(html).toContain('Math');
    expect(html).toContain('Physics');
    expect(html).toContain('Chemistry');
    expect(html).not.toContain('local-empty-options');
    expect(html).not.toContain('Missing options');
    expect(diagnostics.filter((item) => item.code === 'local.component.prop')).toEqual([]);
  });

  it('maps stored values to labels in static rendering', () => {
    const mounted = compileMounted(DYNAMIC_OPTIONS_SOURCE, {
      subjects: ['Math', 'Physics', 'Chemistry'],
    });
    try {
      const select = nodesNamed(mounted.document, 'select')[0]!;
      const multi = nodesNamed(mounted.document, 'multi-select')[0]!;
      expect(mounted.runtime.set(select, 'Physics')).toEqual([]);
      expect(mounted.runtime.set(multi, ['Chemistry', 'Math'])).toEqual([]);

      const html = renderDocument(mounted.document, mounted.runtime, { mode: 'static' });
      expect(html).toContain('Physics');
      expect(html).toContain('Math, Chemistry');
      expect(html).not.toContain('Missing options');
    } finally {
      mounted.runtime.dispose();
    }
  });

  it('renders static snapshots from the stored value without writing state', () => {
    const mounted = compileMounted(DYNAMIC_OPTIONS_SOURCE, { subjects: ['Math', 'Physics'] });
    try {
      const select = nodesNamed(mounted.document, 'select')[0]!;
      const before = mounted.runtime.snapshot();
      const html = renderDocument(mounted.document, mounted.runtime, { mode: 'static' });
      expect(html).toContain('Math');
      expect(html).toContain('—');
      expect(html).toContain('Subject');
      expect(mounted.runtime.get(select)).toBe('Math');
      expect(mounted.runtime.snapshot()).toBe(before);
    } finally {
      mounted.runtime.dispose();
    }
  });

  it('projects dynamic options as stable option content', () => {
    const mounted = compileMounted(DYNAMIC_OPTIONS_SOURCE, {
      subjects: ['Math', 'Physics', 'Math', '', 'Chemistry'],
    });
    try {
      const node = nodesNamed(mounted.document, 'select')[0]!;
      const context = componentContext(
        mounted.runtime,
        node,
        (nodes) => (nodes ?? []).map((child) => child.value ?? ''),
      );

      expect(context.props.options).toEqual(['Math', 'Physics', 'Chemistry']);
      const options = context.children.options();
      expect(options.map((option) => option.value)).toEqual(['Math', 'Physics', 'Chemistry']);
      expect(options.map((option) => option.label)).toEqual(['Math', 'Physics', 'Chemistry']);
      expect(options.map((option) => option.content.id)).toEqual([
        `${node.id}:option:0`,
        `${node.id}:option:1`,
        `${node.id}:option:2`,
      ]);
      for (const option of options) {
        expect(inlinePlainText(context, option.content.children)).toBe(option.value);
      }
      expect(renderToStaticMarkup(<>{options.map((option) => option.render())}</>)).toBe(
        'MathPhysicsChemistry',
      );
    } finally {
      mounted.runtime.dispose();
    }
  });

  it('renders computed string arrays and deduplicates repeated values', () => {
    const html = renderSource(
      [
        '<computed name="doubled" value="{{ [\'A\', \'B\', \'A\'] }}">',
        '<const name="sized" value="{{ [\'C\', \'D\'] }}">',
        '<choices bind="letter" label="Letter" options="{{ doubled }}"></choices>',
        '<radio-group bind="rank" label="Rank" options="{{ sized }}"></radio-group>',
      ].join('\n'),
    );
    expect(html).toContain('Letter');
    expect(html).toContain('Rank');
    expect(html).toMatch(/<span>A<\/span>/);
    expect(html.match(/<span>A<\/span>/g)).toHaveLength(1);
    expect(html).toContain('<span>B</span>');
    expect(html).toContain('<span>C</span>');
    expect(html).toContain('<span>D</span>');
  });
});

describe('dynamic option empty state', () => {
  it('shows a disabled empty state instead of the missing-options error', () => {
    const mounted = compileMounted(DYNAMIC_OPTIONS_SOURCE, { subjects: [] });
    try {
      const interactive = renderDocument(mounted.document, mounted.runtime);
      expect(interactive).toContain('No options');
      expect(interactive).not.toContain('Missing options');
      expect(interactive).not.toContain('local-error');
      expect(interactive.match(/aria-disabled="true"/g)).toHaveLength(2);
      expect(interactive.match(/data-rmd-empty-options=""/g)).toHaveLength(2);

      const staticHtml = renderDocument(mounted.document, mounted.runtime, { mode: 'static' });
      expect(staticHtml).toContain('No options');
      expect(staticHtml).not.toContain('Missing options');
    } finally {
      mounted.runtime.dispose();
    }
  });

  it('shows the empty state for choices and radio groups', () => {
    const html = renderSource(
      [
        '<external name="subjects" type="string-array">',
        '<choices bind="letter" label="Letter" options="{{ subjects }}"></choices>',
        '<radio-group bind="rank" label="Rank" options="{{ subjects }}"></radio-group>',
      ].join('\n'),
      { externalValues: { subjects: [] } },
    );
    expect(html.match(/data-rmd-empty-options=""/g)).toHaveLength(2);
    expect(html).toContain('No options');
    expect(html).not.toContain('Missing options');
  });

  it('localizes the empty state', () => {
    const html = renderSource(DYNAMIC_OPTIONS_SOURCE, {
      externalValues: { subjects: [] },
      locale: 'zh',
    });
    expect(html).toContain('没有选项');
    expect(html).not.toContain('缺少选项');
  });

  it('normalizes single and multi selections for empty option sources', () => {
    expect(normalizeDynamicSelection([], 'stale', false)).toBe('');
    expect(normalizeDynamicSelection([], '', false)).toBeNull();
    expect(normalizeDynamicSelection([], null, false)).toBeNull();
    expect(normalizeDynamicSelection([], ['a'], true)).toEqual([]);
    expect(normalizeDynamicSelection([], [], true)).toBeNull();
  });
});

describe('dynamic option selection normalization', () => {
  it('keeps a valid single selection and falls back to the first option', () => {
    expect(normalizeDynamicSelection(['a', 'b'], 'b', false)).toBeNull();
    expect(normalizeDynamicSelection(['a', 'b'], 'stale', false)).toBe('a');
    expect(normalizeDynamicSelection(['a', 'b'], '', false)).toBe('a');
    expect(normalizeDynamicSelection(['', 'a'], 'a', false)).toBeNull();
  });

  it('filters, deduplicates and orders multi selections by option source', () => {
    expect(normalizeDynamicSelection(['a', 'b', 'c'], ['c', 'z', 'a', 'c'], true)).toEqual([
      'a',
      'c',
    ]);
    expect(normalizeDynamicSelection(['a', 'b', 'c'], ['a', 'c'], true)).toBeNull();
    expect(normalizeDynamicSelection(['a', 'b', 'c'], ['a', 'b', 'c'], true, 2)).toEqual([
      'a',
      'b',
    ]);
    expect(normalizeDynamicSelection(['a', 'b'], ['b'], true, 0)).toEqual([]);
    expect(normalizeDynamicSelection(['a', 'b'], ['b'], true)).toBeNull();
  });

  it('accepts normalized values through the runtime binding', () => {
    const mounted = compileMounted(DYNAMIC_OPTIONS_SOURCE, {
      subjects: ['Math', 'Physics', 'Chemistry'],
    });
    try {
      const select = nodesNamed(mounted.document, 'select')[0]!;
      const multi = nodesNamed(mounted.document, 'multi-select')[0]!;
      const options = ['Math', 'Physics', 'Chemistry'];

      const selectNext = normalizeDynamicSelection(options, mounted.runtime.get(select), false);
      expect(selectNext).toBeNull();
      expect(mounted.runtime.set(select, 'Math')).toEqual([]);
      expect(mounted.runtime.get(select)).toBe('Math');

      const multiNext = normalizeDynamicSelection(options, ['Chemistry', 'missing'], true, 2);
      expect(multiNext).toEqual(['Chemistry']);
      expect(mounted.runtime.set(multi, multiNext as string[])).toEqual([]);
      expect(mounted.runtime.get(multi)).toEqual(['Chemistry']);
    } finally {
      mounted.runtime.dispose();
    }
  });

  it('deduplicates option sources while preserving the first occurrence', () => {
    expect(normalizeDynamicSelection(['a', 'a', 'b'], ['b', 'a'], true)).toEqual(['a', 'b']);
    expect(normalizeDynamicSelection(['a', 'a', 'b'], ['a', 'b'], true)).toBeNull();
    expect(normalizeDynamicSelection(['a', 'a'], 'a', false)).toBeNull();
  });
});

describe('dynamic option compile contract', () => {
  it('preserves a host options prop and its authored option children', () => {
    const base = DEFAULT_SEMANTIC_COMPONENTS.find((item) => item.name === 'select')!;
    const option = DEFAULT_SEMANTIC_COMPONENTS.find((item) => item.name === 'option')!;
    const definition = defineLocalComponent({
      ...base,
      id: 'example/host-select',
      name: 'host-select',
      props: { ...base.props, options: { kind: 'string', dynamic: true } },
      rules: base.rules?.filter((rule) => rule.kind === 'options-body'),
    });
    const definitions = [definition, option];
    const config = createLocalConfig({ presets: [], components: definitions });
    const source =
      '<host-select label="Host" options="{{ \'Compact\' }}">\n<option value="a">A</option>\n</host-select>';
    const compiled = compileLocal(source, { config });
    expect(compiled.ok, JSON.stringify(compiled.diagnostics)).toBe(true);
    if (!compiled.ok) return;
    const runtime = createLocalRuntime(compiled.document);
    try {
      const context = componentContext(runtime, compiled.document.nodes[0], undefined, definitions);
      expect(context.props.options).toBe('Compact');
      expect(context.children.options().map((item) => item.value)).toEqual(['a']);
    } finally {
      runtime.dispose();
    }
  });

  it('accepts identical dynamic expressions on a shared binding', () => {
    const result = compileLocal(
      [
        '<const name="plans" value="{{ [\'basic\', \'pro\'] }}">',
        '<select bind="plan" label="One" options="{{ plans }}"></select>',
        '<choices bind="plan" label="Two" options="{{ plans }}"></choices>',
      ].join('\n'),
    );
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  });

  it('reports a binding option diagnostic for mixed sources', () => {
    const different = compileLocal(
      [
        '<const name="a" value="{{ [\'x\'] }}">',
        '<const name="b" value="{{ [\'x\'] }}">',
        '<select bind="choice" label="One" options="{{ a }}"></select>',
        '<choices bind="choice" label="Two" options="{{ b }}"></choices>',
      ].join('\n'),
    );
    expect(different.diagnostics.map((item) => item.code)).toContain('local.binding.option');

    const mixed = compileLocal(
      [
        '<const name="a" value="{{ [\'x\'] }}">',
        '<select bind="choice" label="One" options="{{ a }}"></select>',
        '<choices bind="choice" label="Two"><option value="x">X</option></choices>',
      ].join('\n'),
    );
    expect(mixed.diagnostics.map((item) => item.code)).toContain('local.binding.option');
  });

  it('rejects option children combined with an options expression', () => {
    const result = compileLocal(
      [
        '<select bind="plan" label="Plan" options="{{ [\'a\'] }}">',
        '<option value="a">A</option>',
        '</select>',
      ].join('\n'),
    );
    expect(result.diagnostics.map((item) => item.code)).toContain('local.dynamic-options');
  });
});

describe('static option children', () => {
  it('keeps the authored option path unchanged', () => {
    const mounted = compileMounted(
      [
        '<select bind="color" label="Color">',
        '<option value="red">Red</option>',
        '<option value="blue">Blue</option>',
        '</select>',
        '<multi-select bind="picked" label="Picked">',
        '<option value="a">Alpha</option>',
        '<option value="b">Beta</option>',
        '</multi-select>',
      ].join('\n'),
    );
    try {
      const html = renderDocument(mounted.document, mounted.runtime);
      expect(html).toContain('Red');
      expect(html).toContain('Alpha');
      expect(html).toContain('Beta');
      expect(html).not.toContain('data-rmd-empty-options');
      expect(html).not.toContain('No options');

      const staticHtml = renderDocument(mounted.document, mounted.runtime, { mode: 'static' });
      expect(staticHtml).toContain('Red');
      expect(staticHtml).not.toContain('No options');
    } finally {
      mounted.runtime.dispose();
    }
  });

  it('keeps the missing-options error for static option children', () => {
    const mounted = compileMounted('<select label="Base"><option value="a">A</option></select>');
    try {
      const node: LocalNode = {
        id: 'empty-static-select',
        type: 'component',
        name: 'select',
        attrs: { label: 'Empty' },
        children: [],
        range: { start: 0, end: 0 },
      };
      const html = renderToStaticMarkup(
        createElement(SelectView, componentContext(mounted.runtime, node)),
      );
      expect(html).toContain('Missing options');
      expect(html).not.toContain('No options');
    } finally {
      mounted.runtime.dispose();
    }
  });
});

/* ------------------------------------------- static rendering & controls */

const STATIC_DOCUMENT_SOURCE = `# Static document

<toggle bind="show" label="Show details" initial="true">

<panel title="Settings" reset="true">

<input bind="name" label="Name" initial="Ada">

<textarea bind="notes" label="Notes" initial="Initial notes">

<number bind="count" label="Count" initial="2" min="0" max="100" step="1">

<slider bind="level" label="Level" initial="10" min="0" max="100">

<toggle bind="enabled" label="Enabled" initial="false">

<checkbox bind="agree" label="Agree" initial="false">

<date bind="day" label="Day" initial="2026-01-01">

<select bind="color" label="Color">
<option value="red">Red</option>
<option value="blue">Blue</option>
</select>

<choices bind="size" label="Size">
<option value="s">Small</option>
<option value="m">Medium</option>
</choices>

<radio-group bind="plan" label="Plan">
<option value="free">Free</option>
<option value="pro">Pro</option>
</radio-group>

</panel>

<grid columns="2">
<card title="Layout">

<accordion label="More">
<disclosure label="Details" open="true">
Disclosure body.
</disclosure>
</accordion>

<if when="{{ show }}">
Conditional body.
</if>

</card>
</grid>

<tabs label="Sections">
<tab label="Tab One" value="one">Tab one body.</tab>
<tab label="Tab Two" value="two">Tab two body.</tab>
</tabs>

<multi-select bind="picked" label="Picked" max-selected="3">
<option value="a">Alpha</option>
<option value="b">Beta</option>
<option value="c">Gamma</option>
</multi-select>

<checklist bind="done" label="Done">
- [x] First task
- [ ] Second task
</checklist>

<counter bind="rounds" label="Rounds" initial="0" min="0" max="10">

<timer bind="seconds" label="Timer" duration="60">

<progress label="Progress" value="{{ rounds / 10 * 100 }}">

<range-slider bind-start="lo" bind-end="hi" label="Band" min="0" max="10" step="1" initial-start="2" initial-end="8">

<coordinate bind-x="px" bind-y="py" label="Point" initial-x="1" initial-y="-1" x-min="-5" x-max="5" y-min="-5" y-max="5">

<quiz label="Capital" answer="b">
<option value="a">Paris</option>
<option value="b">Berlin</option>
</quiz>

<steps label="Flow" bind="lesson" initial="one">
<step label="One" value="one">Step one body.</step>
<step label="Two" value="two">Step two body.</step>
</steps>

<anchor id="target">

<jump to="target" appearance="button">Jump text</jump>

A <tooltip text="Tooltip text">tooltip trigger</tooltip> in prose.
`;

function mutateStaticDocument(mounted: MountedDocument): void {
  setBoundValue(mounted, 'name', 'Grace Hopper');
  setBoundValue(mounted, 'notes', 'Revised notes');
  setBoundValue(mounted, 'count', 7);
  setBoundValue(mounted, 'level', 60);
  setBoundValue(mounted, 'enabled', true);
  setBoundValue(mounted, 'agree', true);
  setBoundValue(mounted, 'day', '2026-05-06');
  setBoundValue(mounted, 'color', 'blue');
  setBoundValue(mounted, 'size', 'm');
  setBoundValue(mounted, 'plan', 'pro');
  setBoundValue(mounted, 'picked', ['a', 'c']);
  setBoundValue(mounted, 'done', ['item-2']);
  setBoundValue(mounted, 'rounds', 4);
  setBoundValue(mounted, 'seconds', 30);
  setBoundValue(mounted, 'lo', 3, 'start');
  setBoundValue(mounted, 'hi', 7, 'end');
  setBoundValue(mounted, 'px', 2, 'x');
  setBoundValue(mounted, 'py', -1, 'y');
  setBoundValue(mounted, 'lesson', 'two');
}

describe('static rendering mode', () => {
  it('preserves the serialized control attribute order across rendering modes', () => {
    const mounted = compileMounted(STATIC_DOCUMENT_SOURCE);
    try {
      for (const mode of ['static', 'interactive'] as const) {
        const html = renderDocument(mounted.document, mounted.runtime, { mode });
        for (const [name, label] of [['counter', 'Rounds'], ['timer', 'Timer'], ['quiz', 'Capital']]) {
          const suffix = mode === 'interactive' ? '' : name === 'quiz' ? ' local-static-quiz local-static-control' : ' local-static-control';
          expect(html).toContain(`class="local-${name}${suffix}" role="group" aria-label="${label}" data-rmd-component="${name}"`);
        }
        if (mode === 'static') {
          expect(html).toContain('class="local-multi-select local-static-control" role="group" aria-label="Picked" data-rmd-component="multi-select"');
        }
      }
    } finally {
      mounted.runtime.dispose();
    }
  });

  it('renders read-only values for every control and layout container', () => {
    const mounted = compileMounted(STATIC_DOCUMENT_SOURCE);
    try {
      mutateStaticDocument(mounted);
      const html = renderDocument(mounted.document, mounted.runtime, { mode: 'static' });

      expect(html).not.toMatch(/<input\b/);
      expect(html).not.toMatch(/<select\b/);
      expect(html).not.toMatch(/<textarea\b/);
      expect(html).not.toMatch(/<button\b/);
      expect(html).not.toContain('local-panel-reset');
      expect(html).toContain('class="md-document local-document local-static"');
      expect(html).toContain('data-render-mode="static"');

      expect(html).toContain('Grace Hopper');
      expect(html).toContain('Revised notes');
      expect(html).toContain('Min 0 · Max 100 · Step 1');
      expect(html).toContain('On');
      expect(html).toContain('Checked');
      expect(html).toContain('2026-05-06');
      expect(html).toContain('Blue');
      expect(html).toContain('Medium');
      expect(html).toContain('Pro');
      expect(html).toContain('Alpha, Gamma');
      expect(html).toContain('Second task');
      expect(html).toContain('Unchecked');
      expect(html).toContain('Start: 3 · End: 7');
      expect(html).toContain('X: 2 · Y: -1');
      expect(html).toContain('30 seconds');
      expect(html).toContain('40%');
      expect(html).toContain('Step 2 of 2');
      expect(html).toContain('Step two body.');

      expect(html).toContain('data-rmd-slider="arc"');
      expect(html).toContain('data-rmd-part="track"');
      expect(html).toContain('local-static-input');
      expect(html).toContain('local-static-textarea');
      expect(html).toContain('local-static-switch');
      expect(html).toContain('local-static-checkbox');
      expect(html).toContain('data-rmd-part="trigger"');
      expect(html).toContain('local-choice-list');
      expect(html).toMatch(
        /<span[^>]*class="local-choice"[^>]*><span class="local-choice-text">(?:<span>)*Small(?:<\/span>)*<\/span><\/span>/,
      );
      expect(html).toMatch(
        /<span[^>]*class="local-choice is-selected"[^>]*><span class="local-choice-text">(?:<span>)*Medium(?:<\/span>)*<\/span><\/span>/,
      );
      expect(html).toContain('is-selected');
      expect(html).toContain('local-static-radio');
      expect(html).toContain('local-counter-row');
      expect(html).toContain('local-counter-value');
      expect(html).toContain('local-coordinate-svg');
      expect(html).toContain('local-coordinate-dot');

      expect(html).toContain('Conditional body.');
      const conditionalTag = /<div class="local-if md-if"[^>]*>/.exec(html)?.[0] ?? '';
      expect(conditionalTag).not.toContain('hidden=""');
      expect(conditionalTag).not.toContain('aria-hidden="true"');

      expect(html).toContain('Tab One');
      expect(html).toContain('Tab one body.');
      expect(html).toContain('Tab Two');
      expect(html).toContain('Tab two body.');
      expect(html).toContain('Disclosure body.');
      expect(html).not.toContain('role="tablist"');
      expect(html).not.toContain('role="tab"');

      expect(html).toContain('local-jump-static');
      expect(html).toContain('href="#');
      expect(html).toContain('Jump text');
      expect(html).not.toContain('local-jump-button');

      expect(html).toContain('tooltip trigger');
      expect(html).toContain('Tooltip text');
      expect(html).not.toContain('role="tooltip"');
      expect(html).not.toContain('tabindex="0"');
    } finally {
      mounted.runtime.dispose();
    }
  });

  it('keeps interactive controls and reset actions by default', () => {
    const mounted = compileMounted(STATIC_DOCUMENT_SOURCE);
    try {
      mutateStaticDocument(mounted);
      const html = renderDocument(mounted.document, mounted.runtime);

      expect(html).toMatch(/<input\b/);
      expect(html).toContain('role="combobox"');
      expect(html).toMatch(/<textarea\b/);
      expect(html).toMatch(/<button\b/);
      expect(html).toContain('local-panel-reset');
      expect(html).toContain('>Reset<');
      expect(html).toContain('data-render-mode="interactive"');
      expect(html).toContain('<article class="md-document local-document" lang="en" data-rmd-theme');
      expect(html).not.toContain('class="md-document local-document local-static"');

      expect(html).toContain('local-print-value');
      expect(html).toContain('Grace Hopper');
      expect(html).toContain('Blue');
      expect(html).toContain('Alpha, Gamma');
      expect(html).toContain('Start: 3 · End: 7');
      expect(html).toContain('X: 2 · Y: -1');
      expect(html).toContain('30 seconds');
      expect(html).toContain('data-local-print-value');
    } finally {
      mounted.runtime.dispose();
    }
  });

  it('forwards static mode through LocalReactiveDocument', () => {
    const html = renderToStaticMarkup(
      <LocalReactiveDocument
        source={'<input bind="name" label="Name" initial="Ada">\n\n<toggle bind="on" label="On">'}
        mode="static"
      />,
    );
    expect(html).not.toMatch(/<input\b/);
    expect(html).not.toMatch(/<button\b/);
    expect(html).toContain('data-render-mode="static"');
    expect(html).toContain('local-static');
    expect(html).toContain('aria-label="Static document"');
    expect(html).toContain('Ada');
  });

  it('server-renders the static pass before interactive enhancement when staticFirst is set', () => {
    const html = renderSource('<input bind="name" label="Name" initial="Ada">\n\nHello {{ name }}.', {
      mode: 'interactive',
      staticFirst: true,
    });
    expect(html).toContain('data-render-mode="static"');
    expect(html).toContain('local-static');
    expect(html).toContain('Ada');
    expect(html).not.toContain('<input');
    expect(html).not.toContain('<button');
  });

  it('uses an em dash for empty input-like values in static mode', () => {
    const html = renderSource(
      '<input label="Empty" initial="">\n\n<date label="No date">\n\n<select label="Pick">\n<option value="a">A</option>\n</select>',
      { mode: 'static' },
    );
    expect(html).toContain('—');
    expect(html).not.toMatch(/<input\b/);
  });
});

describe('image resolver in static mode', () => {
  const source =
    '![Chart](https://example.com/chart.png)\n\n[Site](https://example.com/page)\n\n' +
    '![Relative](./local.png)';

  it('keeps default image rejection unchanged without a policy', () => {
    const resolver = vi.fn<LocalImageResolver>(() => 'data:image/png;base64,AAAA');
    const html = renderSource(source, { mode: 'static', imageResolver: resolver });
    expect(html).not.toContain('<img');
    expect(html).toContain('Unsafe image rejected');
    expect(html).toContain('href="https://example.com/page"');
    expect(resolver).not.toHaveBeenCalled();
  });

  it('maps only an image URL that passed the host policy', () => {
    const resolver = vi.fn<LocalImageResolver>((url) =>
      url === 'https://example.com/chart.png' ? 'data:image/png;base64,AAAA' : null,
    );
    const policy = vi.fn<LocalUrlPolicy>(() => true);
    const html = renderSource(source, {
      mode: 'static',
      imageResolver: resolver,
      urlPolicy: policy,
    });

    expect(html).toContain('<img class="md-image" src="data:image/png;base64,AAAA"');
    expect(html).toContain('alt="Chart"');
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(resolver).toHaveBeenCalledWith('https://example.com/chart.png');
    expect(resolver).toHaveBeenCalledWith('./local.png');
    expect(resolver).not.toHaveBeenCalledWith('https://example.com/page');
    expect(policy).toHaveBeenCalledWith('https://example.com/page', 'link');
  });

  it('falls back to a rejected image when the resolver throws or returns nothing', () => {
    const mounted = compileMounted(source);
    try {
      const throwing = vi.fn<LocalImageResolver>(() => {
        throw new Error('nope');
      });
      const thrownHtml = renderDocument(mounted.document, mounted.runtime, {
        mode: 'static',
        imageResolver: throwing,
        urlPolicy: () => true,
      });
      expect(thrownHtml).not.toContain('<img');
      expect(thrownHtml).toContain('Unsafe image rejected');

      const empty = vi.fn<LocalImageResolver>(() => '');
      const emptyHtml = renderDocument(mounted.document, mounted.runtime, {
        mode: 'static',
        imageResolver: empty,
        urlPolicy: () => true,
      });
      expect(emptyHtml).not.toContain('<img');
      expect(emptyHtml).toContain('Unsafe image rejected');
    } finally {
      mounted.runtime.dispose();
    }
  });
});

/* ---------------------------------------------- UIArc numeric controls */

function themeManifest(name: string): LocalThemeDefinition {
  return { name, protocol: LOCAL_THEME_PROTOCOL, colorSchemes: ['light', 'dark'] };
}

describe('UIArc numeric controls and sliders', () => {
  it.each(['interactive', 'static'] as const)(
    'joins only present number constraints in %s mode',
    (mode) => {
      const html = renderSource('<number bind="threshold" initial="20" label="阈值">', { mode });
      expect(html).toContain('>Step 1<');
      expect(html).not.toContain('· Step 1');
    },
  );

  it('renders the adapted slider with its accessibility state and legacy readout', () => {
    const html = renderSource('<slider bind="n" label="Level" initial="8" min="0" max="10" step="2">');
    expect(html).toContain('data-rmd-slider="arc"');
    expect(html).toContain('role="slider"');
    expect(html).toContain('aria-valuenow="8"');
    expect(html).toContain('aria-valuemin="0"');
    expect(html).toContain('aria-valuemax="10"');
    expect(html).toContain('aria-valuetext="8"');
    expect(html).toContain('aria-labelledby=');
    expect(html).toContain('class="md-slider-value" aria-hidden="true">8');
    expect(html).toContain('data-local-print-value="">8');
    expect(html).toContain('data-rmd-native-proxy=""');
    expect(html).toContain('tabindex="-1"');
  });

  it('keeps the raw stored value visible while the thumb is clamped', () => {
    const html = renderSource(
      '<external name="cap" type="number">\n<slider bind="n" label="N" initial="8" min="0" max="{{ cap }}">',
      { externalValues: { cap: 4 } },
    );
    expect(html).toContain('class="md-slider-value" aria-hidden="true">8');
    expect(html).toContain('aria-valuenow="4"');
    expect(html).toContain('data-local-print-value="">8');
    expect(html).toContain('Must be at most 4');
  });

  it('marks the control invalid and disabled in both the wrapper and the thumbs', () => {
    const invalid = renderSource(
      '<external name="cap" type="number">\n<slider bind="n" label="N" initial="8" min="0" max="{{ cap }}">',
      { externalValues: { cap: 4 } },
    );
    expect(invalid).toContain('aria-invalid="true"');
    expect(invalid).toContain('data-invalid="true"');

    const disabled = renderSource('<slider bind="n" label="N" initial="2" disabled="true">');
    expect(disabled).toContain('data-disabled="true"');
    expect(disabled).toContain('aria-disabled="true"');
    expect(disabled).toContain('tabindex="-1"');
  });

  it('exposes localized range thumb names and the crossing bounds', () => {
    const html = renderSource(
      '<range-slider label="Span" bind-start="lo" bind-end="hi" initial-start="20" initial-end="60" min="0" max="100" step="5">',
    );
    expect(html.match(/role="slider"/g)).toHaveLength(2);
    expect(html).toContain('aria-label="Span Start"');
    expect(html).toContain('aria-label="Span End"');
    expect(html).toContain('aria-valuenow="20"');
    expect(html).toContain('aria-valuenow="60"');
    expect(html).toContain('aria-valuemin="0" aria-valuemax="60"');
    expect(html).toContain('aria-valuemin="20" aria-valuemax="100"');
    expect(html).toContain('class="md-slider-value" aria-hidden="true">20 – 60');
    expect(html).toContain('Start: 20 · End: 60');
  });

  it('renders non-interactive UIArc slider visuals in static mode', () => {
    const html = renderSource('<slider bind="n" label="Level" initial="3">', { mode: 'static' });
    expect(html).toContain('data-rmd-slider="arc"');
    expect(html).toContain('data-rmd-part="track"');
    expect(html).toContain('data-rmd-part="fill"');
    expect(html).toContain('data-rmd-part="thumb"');
    expect(html).toContain('data-local-static-value="">3');
    expect(html).not.toContain('role="slider"');
    expect(html).not.toMatch(/<input\b/);

    const range = renderSource(
      '<range-slider label="Span" bind-start="lo" bind-end="hi" initial-start="20" initial-end="60">',
      { mode: 'static' },
    );
    expect(range).toContain('data-rmd-slider="arc"');
    expect(range).toContain('data-local-static-value="">Start: 20 · End: 60');
    expect(range).toContain('20 – 60');
    expect(range.match(/data-rmd-part="thumb"/g)).toHaveLength(2);
    expect(range).not.toContain('role="slider"');
    expect(range).not.toMatch(/<input\b/);
  });

  it('renders the adapted single slider with the selected theme', () => {
    const html = renderSource('<theme name="paper" />\n\n<slider bind="n" label="Level" initial="4">', {
      themes: [themeManifest('paper')],
    });
    expect(html).toContain('data-rmd-theme="paper"');
    expect(html).toContain('data-rmd-slider="arc"');
    expect(html).toContain('data-rmd-native-proxy=""');
    expect(html).toContain('role="slider"');
    expect(html).toContain('class="md-control md-slider local-slider"');
    expect(html).toContain('type="range"');
  });

  it('renders both adapted range thumbs with the selected theme', () => {
    const html = renderSource(
      '<theme name="paper" />\n\n<range-slider label="Span" bind-start="lo" bind-end="hi" initial-start="20" initial-end="60">',
      { themes: [themeManifest('paper')] },
    );
    expect(html).toContain('data-rmd-theme="paper"');
    expect(html).toContain('data-rmd-slider="arc"');
    expect(html.match(/role="slider"/g)).toHaveLength(2);
    expect(html.match(/class="local-range-input /g)).toHaveLength(2);
  });
});
