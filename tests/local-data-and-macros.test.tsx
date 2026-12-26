import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  analyzeLocalSource,
  applyLocalState,
  captureLocalMacroState,
  checkLocalUpgrade,
  compileLocal,
  completeLocalSource,
  createLocalCompileSession,
  createLocalRuntime,
  createLocalStateFile,
  exportLocalState,
  inspectLocalSourceVersion,
  LocalExpressionError,
  migrateLocalSource,
  resolveLocalState,
} from '../src/local';
import { importLocalDataset } from '../src/authoring';
import {
  EMPTY_DEPENDENCY_INDEX,
  collectNodeDependencies,
  collectSubtreeResetTokens,
  type NodeDependencies,
} from '../src/local/compilation/dependencies';
import { compileLocalStreamingTracked } from '../src/compiler/core/session/streaming';
import { evaluateComputations } from '../src/local/evaluation/computations';
import {
  MAX_TRANSFORM_DEPTH,
  MAX_TRANSFORM_ITERATIONS,
  MAX_TRANSFORM_STAGE_WORK,
  MAX_TRANSFORM_WORK,
  RESERVED_NAMES,
  compileExpression,
  createTransformStage,
  expressionValue,
  interpolate,
  localValueBudgetError,
  templateDependencies,
} from '../src/local/evaluation/expression/compile';
import { currentTransformStage, withTransformStage } from '../src/local/evaluation/expression/transform-budget';
import {
  MAX_LOCAL_ARRAY_LENGTH,
  MAX_LOCAL_STRING_LENGTH,
  MAX_LOCAL_VALUE_CHARACTERS,
} from '../src/contracts/limits';
import { buildDataTableModel, evaluateDataTableRows } from '../src/react/rendering/table/data-table';
import { LocalDocumentView } from '../src/react/rendering/document/LocalDocumentView';
import { renderLocalStaticDocument } from '../src/react/server';
import { createLocalConfig, defineLocalComponent } from '../src/sdk';
import type { LocalDocument, LocalNode, LocalValue, LocalValueKind } from '../src/local/types';

function compile(source: string): LocalDocument {
  const result = compileLocal(source);
  if (!result.ok) {
    throw new Error(result.diagnostics.map((d) => `${d.code}: ${d.message}`).join('\n'));
  }
  return result.document;
}

function compileLines(...lines: string[]): LocalDocument {
  const result = compileLocal(lines.join('\n'));
  expect(result.diagnostics).toEqual([]);
  if (!result.ok) throw new Error('Expected a valid document');
  return result.document;
}

function codes(source: string): string[] {
  return compileLocal(source).diagnostics.map((d) => d.code);
}

function failure(run: () => unknown): LocalExpressionError {
  try {
    run();
  } catch (error) {
    if (error instanceof LocalExpressionError) return error;
    throw error;
  }
  throw new Error('Expected a LocalExpressionError.');
}

function evaluate(source: string, env: Record<string, LocalValue> = {}): LocalValue {
  return compileExpression(source).evaluate(env);
}

function infer(source: string, env: Record<string, LocalValueKind> = {}): LocalValueKind {
  return compileExpression(source).inferType(env);
}

function allNodes(nodes: LocalNode[]): LocalNode[] {
  return nodes.flatMap((node) => [node, ...allNodes(node.children ?? [])]);
}

function findNode(document: LocalDocument, type: string, index = 0): LocalNode {
  const matches = allNodes(document.nodes).filter((node) => node.type === type);
  if (!matches[index]) throw new Error(`Missing node #${index} of type ${type}`);
  return matches[index];
}

function findComponent(document: LocalDocument, name: string, index = 0): LocalNode {
  const matches = allNodes(document.nodes).filter((node) => node.type === 'component' && node.name === name);
  if (!matches[index]) throw new Error(`Missing component <${name}> #${index}`);
  return matches[index];
}

function renderInteractive(document: LocalDocument, runtime: ReturnType<typeof createLocalRuntime>): string {
  return renderToStaticMarkup(createElement(LocalDocumentView, { document, runtime, mode: 'interactive' }));
}

// ---------------------------------------------------------------------------
// Interaction macros
// ---------------------------------------------------------------------------

describe('interaction macros', () => {
  const header = '<!-- reactive-md: local-draft-4 + macros -->';

  it('reads and preserves the optional declaration', () => {
    const source = `\uFEFF<!-- note -->\r\n${header}\r\n\r\nBody`;
    expect(inspectLocalSourceVersion(source)).toMatchObject({
      supported: true, declaredVersion: 'local-draft-4', features: ['macros'],
    });
    expect(migrateLocalSource(source)).toMatchObject({ ok: true, changed: false, source });
  });

  it('preserves registered tag names and reports an explicit macro conflict', () => {
    const options = { hostComponents: [{ name: 'use', form: 'leaf' as const, props: {} }] };
    expect(compileLocal('<use>', options)).toMatchObject({
      ok: true, document: { nodes: [expect.objectContaining({ type: 'hostComponent', name: 'use' })] },
    });
    expect(compileLocal(`${header}\n<use macro="card">`, options)).toMatchObject({
      ok: false, diagnostics: [expect.objectContaining({ code: 'local.macro.conflict', range: { start: 0, end: header.length } })],
    });
  });

  it.each(['', '<!-- reactive-md: local-draft-4 -->', header])('expands forward references with prologue %j', (prologue) => {
    const document = compileLines(...(prologue ? [prologue] : []), '<use macro="greeting">', '<macro name="greeting">', '**Hi**', '</macro>');
    expect(document.macroConfigKey).toBeTruthy();
    if (!prologue) expect(document.versionDeclaration).toBeUndefined();
    expect(document.nodes).toEqual([
      expect.objectContaining({ type: 'paragraph', children: [expect.objectContaining({ type: 'strong' })] }),
    ]);
  });

  it('keeps macro examples in code and comments inert', () => {
    const document = compileLines('`<use macro="unknown">`', '', '~~~', '<macro name="sample">', '</macro>', '~~~', '', '<!-- <use macro="unknown"> -->');
    expect(document.macroConfigKey).toBeUndefined();
  });

  it('isolates private state and connects an explicitly exposed output', () => {
    const document = compileLines(
      '<number bind="capacity" initial="8" min="1" label="Capacity">',
      '<macro name="seat-card" params="limit" outputs="seats">',
      '<computed name="left" value="{{ limit - seats }}">',
      '<panel>',
      '<slider bind="seats" label="Seats" min="1" max="{{ limit }}" initial="1">',
      '{{ left }}',
      '</panel>',
      '</macro>',
      '<use macro="seat-card" limit="{{ capacity }}" bind-seats="roomA">',
      '<use macro="seat-card" limit="{{ capacity }}">',
      '{{ roomA }}',
    );
    const runtime = createLocalRuntime(document);
    try {
      const panels = document.nodes.filter((node) => node.name === 'panel');
      const [first, second] = panels.map((panel) => panel.children!.find((node) => node.name === 'slider')!);
      expect(runtime.parameterNames()).toEqual(['capacity', 'roomA']);
      expect(runtime.set(second, 4)).toEqual([]);
      expect(runtime.setParameter('roomA', 3)).toEqual([]);
      expect(runtime.get(first)).toBe(3);
      expect(runtime.get(second)).toBe(4);
      expect(Object.values(runtime.snapshot().state)).toContain(4);
      runtime.reset(panels[1]);
      expect(runtime.get(second)).toBe(1);
      expect(runtime.get(first)).toBe(3);
    } finally { runtime.dispose(); }
  });

  it('rejects recursion instead of partially expanding', () => {
    const result = compileLocal([header, '<macro name="loop">', '<use macro="loop">', '</macro>', '<use macro="loop">'].join('\n'));
    expect(result).toMatchObject({ ok: false, diagnostics: [expect.objectContaining({ code: 'local.macro.recursion' })] });
  });

  it.each([true, false])('reports authored macro ranges with strict=%s', (strict) => {
    const definition = '<macro name="counter" params="start">\n<number bind="n" initial="{{ start }}" label="N">\n</macro>';
    const call = '<use macro="counter" start="{{ initial }}">';
    const source = ['<number bind="initial" label="Initial">', definition, call].join('\n');
    const result = compileLocal(source, { strict });
    expect(result.ok).toBe(false);
    const diagnostic = result.diagnostics.find((item) => item.code === 'local.macro.static')!;
    expect(source.slice(diagnostic.range.start, diagnostic.range.end)).toBe('start="{{ initial }}"');
    expect(diagnostic.relatedRanges?.map((item) => [item.role, source.slice(item.range.start, item.range.end)])).toEqual([
      ['definition', definition], ['use', call],
    ]);
  });

  it('passes parent arguments and maps a nested output through the parent', () => {
    const document = compileLines(
      '<use macro="group" start="{{ 2 }}" bind-outer="total">',
      '<macro name="group" params="start" outputs="outer">',
      '<panel>',
      '<use macro="count" seed="{{ start }}" bind-value="outer">',
      '{{ outer }}',
      '</panel>',
      '</macro>',
      '<macro name="count" params="seed" outputs="value">',
      '<number bind="value" label="Value" initial="{{ seed }}">',
      '</macro>',
    );
    const runtime = createLocalRuntime(document);
    try {
      const control = document.nodes[0].children![0];
      expect(runtime.get(control)).toBe(2);
      expect(runtime.set(control, 7)).toEqual([]);
      expect(runtime.getParameter('total')).toBe(7);
      runtime.reset(document.nodes[0]);
      expect(runtime.getParameter('total')).toBe(2);
    } finally { runtime.dispose(); }
  });

  it('locates an incompatible shared binding at the authored output mapping', () => {
    const source = [
      header, '<number bind="shared" label="Shared value">',
      '<macro name="switch" outputs="value">', '<toggle bind="value" label="Switch">', '</macro>',
      '<use macro="switch" bind-value="shared">',
    ].join('\n');
    const result = compileLocal(source);
    expect(result.ok).toBe(false);
    const diagnostic = result.diagnostics.find((item) => item.code === 'local.macro.output')!;
    expect(source.slice(diagnostic.range.start, diagnostic.range.end)).toBe('bind-value="shared"');
    expect(diagnostic.relatedRanges?.map((item) => item.role)).toEqual(['definition', 'use']);
  });

  it('locates an incompatible output at its own call when a later macro also maps the binding', () => {
    const source = [
      header,
      '<number bind="shared" label="Shared value">',
      '<macro name="switch" outputs="value">', '<toggle bind="value" label="Switch">', '</macro>',
      '<macro name="counter" outputs="value">', '<number bind="value" label="Count">', '</macro>',
      '<use macro="switch" bind-value="shared">',
      '<use macro="counter" bind-value="shared">',
    ].join('\n');
    const result = compileLocal(source);
    expect(result.ok).toBe(false);
    const diagnostic = result.diagnostics.find((item) => item.code === 'local.macro.output')!;
    expect(diagnostic.range.start).toBe(source.indexOf('bind-value="shared"'));
    expect(diagnostic.relatedRanges?.some((item) => item.role === 'use'
      && source.slice(item.range.start, item.range.end).startsWith('<use macro="switch"'))).toBe(true);
  });

  it('evaluates arguments on demand and memoizes values and errors within an environment', () => {
    const document = compileLines(
      '<number bind="amount" label="Amount" initial="2">',
      '<use macro="readout" wanted="{{ 10 / amount }}">',
      '<macro name="readout" params="wanted">',
      '{{ wanted + wanted }}',
      '</macro>',
    );
    const computations = document.computations!;
    const [name] = Object.keys(computations);
    const expression = compileExpression(computations[name].source);
    const evalSpy = vi.fn(expression.evaluate);
    const expressions = new Map([[name, { ...expression, evaluate: evalSpy }]]);
    const snapshot = (amount: number) => evaluateComputations(computations, [name], expressions, { amount }, {}).environment;
    const success = snapshot(2);
    expect(evalSpy).not.toHaveBeenCalled();
    expect(compileExpression(name + ' + ' + name).evaluate(success)).toBe(10);
    expect(evalSpy).toHaveBeenCalledTimes(1);
    const failEnv = snapshot(0);
    expect(evalSpy).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 2; i += 1) expect(() => failEnv[name]).toThrow(/zero/i);
    expect(evalSpy).toHaveBeenCalledTimes(2);
  });

  it('keeps plotting references inside each macro instance', () => {
    const document = compileLines(
      '<number bind="factor" label="Factor" initial="2">',
      '<use macro="curve" scale="{{ factor }}">',
      '<macro name="curve" params="scale">',
      '<plot label="Scaled line">',
      '$$y = \\mathrm{scale} x$$',
      '</plot>',
      '</macro>',
    );
    const plot = document.nodes.find((node) => node.name === 'plot')!;
    const formula = plot.children!.find((node) => node.type === 'math')!;
    expect(formula.value).toContain('\\mathrm{scale}');
    expect(formula.macroMathScope?.scale).toBe('@macro:m1:arg:scale');
    expect(document.dependencies?.[plot.id]).toContain('factor');
  });

  it('keeps callback locals separate from macro parameters and passes transformed rows', () => {
    const document = compileLines(
      '<number bind="amount" label="Amount" initial="4">',
      '<use macro="grid" rows="{{ filter([amount, 2, 4], item > 2) }}" item="{{ amount }}">',
      '<macro name="grid" params="rows, item">',
      '<computed name="score" value="{{ sum(map(rows, item + index)) + item }}">',
      '<data-table label="Grid" rows="{{ map(rows, item + index) }}" key="{{ item }}">',
      '<column label="Result" value="{{ score + item }}">',
      '</data-table>',
      '</macro>',
    );
    const runtime = createLocalRuntime(document);
    try {
      const table = document.nodes.find((node) => node.name === 'data-table')!;
      const column = table.children![0];
      const columns = [{ label: 'Result', value: column.attrs!.value.slice(2, -2).trim() }];
      const rowsExpression = table.attrs!.rows.slice(2, -2).trim();
      const readRows = () => {
        const rows = evaluateDataTableRows(runtime, rowsExpression);
        const result = buildDataTableModel({ rows, columns, maxRows: 2, runtime });
        return result.ok && result.model.rows.map((row) => row.cells[0].value);
      };
      expect(readRows()).toEqual([17, 18]);
      expect(runtime.setParameter('amount', 6)).toEqual([]);
      expect(readRows()).toEqual([23, 22]);
    } finally { runtime.dispose(); }
  });

  it('charges a lazy transform argument to the stage that first reads it', () => {
    const document = compileLines(
      '<use macro="readout" wanted="{{ map([1, 2, 3], item + index) }}">',
      '<macro name="readout" params="wanted">',
      '{{ sum(wanted) }}',
      '</macro>',
    );
    const computations = document.computations!;
    const [name] = Object.keys(computations);
    const expressions = new Map([[name, compileExpression(computations[name].source)]]);
    const transaction = createTransformStage();
    const render = createTransformStage();
    const { environment } = evaluateComputations(computations, [name], expressions, {}, {}, new Map(), transaction);
    const read = compileExpression('sum(' + name + ')');
    expect(read.evaluate(environment, render)).toBe(9);
    expect(transaction.work).toBe(0);
    expect(render.work).toBeGreaterThan(0);
    const chargedWork = render.work;
    expect(read.evaluate(environment, render)).toBe(9);
    expect(render.work).toBe(chargedWork);
  });

  it('keeps document item/index and generated row locals in their original scopes', () => {
    const document = compileLines(
      '<number bind="item" label="Item" initial="4">',
      '<number bind="index" label="Index" initial="8">',
      '<use macro="grid" wanted="{{ item + index }}">',
      '<macro name="grid" params="wanted">',
      '<data-table label="Grid" rows="{{ [1, 2] }}" key="{{ item }}">',
      '<column label="From the caller" value="{{ wanted }}">',
      '<column label="From the row" value="{{ item + index }}">',
      '</data-table>',
      '</macro>',
    );
    const runtime = createLocalRuntime(document);
    try {
      const table = document.nodes.find((node) => node.name === 'data-table')!;
      const rows = evaluateDataTableRows(runtime, table.attrs!.rows.slice(2, -2).trim());
      const columns = table.children!.map((node) => ({ label: node.attrs!.label, value: node.attrs!.value.slice(2, -2).trim() }));
      for (const [value, expected] of [[4, 12], [9, 17]]) {
        expect(runtime.setParameter('item', value)).toEqual([]);
        const result = buildDataTableModel({ rows, columns, maxRows: 2, runtime });
        expect(result.ok && result.model.rows.map((row) => row.cells.map((cell) => cell.value))).toEqual([[expected, 1], [expected, 3]]);
      }
    } finally { runtime.dispose(); }
  });

  it('allows a forward definition to arrive while streaming and stops at an expansion budget', () => {
    const call = '<use macro="greeting">';
    expect(compileLocalStreamingTracked(call)).toMatchObject({
      result: { ok: true, status: 'partial', diagnostics: [] },
      transientDiagnostics: [expect.objectContaining({ code: 'local.macro.use' })],
    });
    const definition = '<macro name="greeting">\nHello\n</macro>';
    expect(compileLocalStreamingTracked(call + '\n' + definition)).toMatchObject({ result: { ok: true } });
    const overflow = [header, definition, ...Array<string>(201).fill(call)].join('\n');
    expect(compileLocalStreamingTracked(overflow)).toMatchObject({
      result: { ok: false, diagnostics: [expect.objectContaining({ code: 'local.budget.macro' })] },
    });
  });

  it('keeps local names out of document renames and completes macro calls', () => {
    const definition = '<macro name="seat-card" params="title, capacity" outputs="seats">\n<number bind="seats" label="{{ title }}" max="{{ capacity }}">\n</macro>';
    const source = ['<number bind="seats" label="Document seats">', definition, '<use macro="seat-card" title="Room" capacity="{{ seats }}" bind-seats="reserved">'].join('\n');
    const document = compileLines(source);
    const analysis = analyzeLocalSource(source, undefined, { document });
    expect(analysis.macros).toEqual([expect.objectContaining({ name: 'seat-card', params: ['title', 'capacity'], outputs: ['seats'] })]);
    expect(analysis.bindings).toEqual([
      expect.objectContaining({ name: 'seats', declarations: [expect.any(Object)], references: [expect.any(Object)] }),
      expect.objectContaining({ name: 'reserved' }),
    ]);
    const body = [definition, ''].join('\n');
    const completions = (suffix: string) => completeLocalSource(body + suffix, body.length + suffix.length);
    expect(completions('<use macro="se')).toContainEqual(expect.objectContaining({ label: 'seat-card', kind: 'value' }));
    expect(completions('<use macro="seat-card" title="Room" ')).toEqual([
      expect.objectContaining({ label: 'capacity', kind: 'attribute' }),
      expect.objectContaining({ label: 'bind-seats', kind: 'attribute' }),
    ]);
    expect(completions('<use')).toContainEqual(expect.objectContaining({ insertText: 'use macro="seat-card" title="" capacity="">' }));
  });

  it('recomputes macro scopes after inserting a call in a compile session', () => {
    const create = '<use macro="seat">';
    const first = ['<macro name="seat">', '<number bind="n" label="N">', '</macro>', create].join('\n');
    const second = create + '\n' + first;
    const session = createLocalCompileSession();
    try {
      expect(session.compile(first)).toEqual(compileLocal(first));
      expect(session.compile(second)).toEqual(compileLocal(second));
    } finally { session.dispose(); }
  });

  it('restores public and private values as one transaction against the exact source and configuration', () => {
    const document = compileLines(
      '<macro name="estimate" outputs="value">',
      '<number bind="limit" initial="2" label="Limit">',
      '<number bind="value" initial="1" max="{{ limit }}" label="Value">',
      '</macro>',
      '<use macro="estimate" bind-value="total">',
    );
    const original = createLocalRuntime(document);
    const restored = createLocalRuntime(document);
    try {
      expect(original.set(document.nodes[0], 10)).toEqual([]);
      expect(original.setParameter('total', 8)).toEqual([]);
      const state = exportLocalState(original);
      const macroState = captureLocalMacroState(original);
      expect(macroState.sourceDigest).toBe('sha256:' + createHash('sha256').update(document.source, 'utf16le').digest('hex'));
      expect(applyLocalState(restored, state, { macroState })).toEqual([]);
      expect(restored.getParameter('total')).toBe(8);
      expect(restored.get(document.nodes[0])).toBe(10);
      expect(restored.snapshot().revision).toBe(1);

      const before = restored.snapshot();
      const [key] = Object.keys(macroState.state);
      expect(applyLocalState(restored, state, { macroState: { ...macroState, state: { [key]: 3 } } })).not.toEqual([]);
      expect(restored.snapshot()).toBe(before);

      const edit = '<use macro="estimate">\n' + document.source;
      for (const result of [compileLocal(edit), compileLocal(document.source, { markdownBreaks: true })]) {
        if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
        const changed = createLocalRuntime(result.document);
        try {
          expect(applyLocalState(changed, exportLocalState(changed), { macroState })).toEqual([
            expect.objectContaining({ code: expect.stringMatching(/^local\.state\.macro\.(source|config)$/) }),
          ]);
        } finally { changed.dispose(); }
      }
    } finally {
      original.dispose();
      restored.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// Collections: array literals, indexing, aggregates & budgets
// ---------------------------------------------------------------------------

describe('collections, literals and indexing', () => {
  it('evaluates homogeneous string and numeric literals', () => {
    expect(evaluate('[1, 2, 3]')).toEqual([1, 2, 3]);
    expect(evaluate("['a', 'b']")).toEqual(['a', 'b']);
    expect(evaluate('[]')).toEqual([]);
    expect(evaluate('[1 + 1, 2 * 3]')).toEqual([2, 6]);
    expect(evaluate('[n, n + 1]', { n: 4 })).toEqual([4, 5]);
  });

  it('infers array and number-array statically', () => {
    expect(infer('[1, 2]')).toBe('number-array');
    expect(infer('[]')).toBe('number-array');
    expect(infer("['a', 'b']")).toBe('array');
    expect(infer('[n, m]', { n: 'number', m: 'number' })).toBe('number-array');
    expect(infer('[n, m]', { n: 'string', m: 'string' })).toBe('array');
    expect(infer('false ? 1 : 2')).toBe('number');
  });

  it('rejects mixed, nested, boolean and null literals', () => {
    expect(failure(() => infer("[1, 'a']")).code).toBe('expression-type');
    expect(failure(() => infer('[true]')).code).toBe('expression-type');
    expect(failure(() => infer('[null]')).code).toBe('expression-type');
    expect(failure(() => infer('[[1]]')).code).toBe('expression-type');
    expect(failure(() => infer('[1, [2]]')).code).toBe('expression-type');
    expect(failure(() => infer('[1,]')).code).toBe('expression-syntax');
  });

  it('collects element dependencies in source order', () => {
    expect(compileExpression('[a, b, a]').dependencies).toEqual(['a', 'b']);
    expect(compileExpression("[n, 'x']").dependencies).toEqual(['n']);
  });

  it('rejects values outside the shared array shape at runtime', () => {
    const expression = compileExpression('[false ? 1 : null, 2]');
    expect(expression.inferType({})).toBe('number-array');
    expect(failure(() => expression.evaluate({})).code).toBe('expression-value');
  });

  it('returns fresh arrays so callers cannot mutate shared results', () => {
    const expression = compileExpression('[1, 2]');
    const first = expression.evaluate({});
    (first as number[]).push(3);
    expect(expression.evaluate({})).toEqual([1, 2]);
    expect(evaluate('[1, 2] == [1, 2]')).toBe(true);
    expect(evaluate('[1, 2] != [1, 3]')).toBe(true);
  });

  it('reads zero-based members and returns null out of range', () => {
    expect(evaluate('[10, 20, 30][1]')).toBe(20);
    expect(evaluate("['a', 'b'][0]")).toBe('a');
    expect(evaluate('[10][5]')).toBeNull();
    expect(evaluate('[10][-1]')).toBeNull();
    expect(evaluate('[10][-0]')).toBe(10);
    expect(evaluate('[10][0] == null')).toBe(false);
    expect(evaluate('[10][1] == null')).toBe(true);
  });

  it('supports environment arrays and numeric index expressions', () => {
    expect(evaluate('values[1]', { values: [10, 20, 30] })).toBe(20);
    expect(evaluate('names[i]', { names: ['a', 'b'], i: 1 })).toBe('b');
    const expression = compileExpression('values[i]');
    expect(expression.dependencies).toEqual(['values', 'i']);
    expect(expression.inferType({ values: 'number-array', i: 'number' })).toBe('number');
    expect(expression.inferType({ values: 'array', i: 'number' })).toBe('string');
    expect(evaluate('names[i] == null', { names: ['a'], i: 3 })).toBe(true);
  });

  it('follows the existing nullable convention for conditionals', () => {
    expect(infer('true ? values[0] : null', { values: 'number-array' })).toBe('number');
    expect(infer('true ? values[0] : null', { values: 'array' })).toBe('string');
  });

  it('requires a numeric, finite, safe-integer index', () => {
    expect(failure(() => evaluate('[1, 2][0.5]')).code).toBe('expression-index');
    expect(failure(() => evaluate('[1, 2][1e30]')).code).toBe('expression-index');
    expect(failure(() => evaluate('[1, 2][true]')).code).toBe('expression-type');
    expect(failure(() => evaluate("[1, 2]['0']")).code).toBe('expression-type');
    expect(failure(() => evaluate('1[0]')).code).toBe('expression-type');
    expect(failure(() => infer("[1, 2]['0']")).code).toBe('expression-type');
    expect(failure(() => infer('1[0]')).code).toBe('expression-type');
  });

  it('short-circuits skipped index reads', () => {
    expect(evaluate('false && n[0] > 0', { n: 1 })).toBe(false);
    expect(evaluate('true || n[0] == 1', { n: 1 })).toBe(true);
    expect(evaluate('true ? 1 : n[0]', { n: 1 })).toBe(1);
  });

  it('rejects property access syntax', () => {
    expect(failure(() => compileExpression('a.b')).code).toBe('expression-property');
    expect(failure(() => infer("a['b']", { a: 'array' })).code).toBe('expression-type');
  });

  it('enforces the shared depth budget for nested literals', () => {
    expect(failure(() => compileExpression(`${'['.repeat(120)}1${']'.repeat(120)}`)).code).toBe('expression-budget');
  });

  it('extends len and contains while keeping string arrays compatible', () => {
    expect(evaluate('len([1, 2, 3])')).toBe(3);
    expect(evaluate('len([])')).toBe(0);
    expect(evaluate('len(names)', { names: ['a', 'b'] })).toBe(2);
    expect(infer('len(values)', { values: 'number-array' })).toBe('number');
    expect(infer("contains(names, 'b')", { names: 'array' })).toBe('boolean');
    expect(infer('contains(values, 2)', { values: 'number-array' })).toBe('boolean');

    expect(evaluate('contains([1, 2, 3], 2)')).toBe(true);
    expect(evaluate('contains([1, 2, 3], 4)')).toBe(false);
    expect(evaluate("contains(['a', 'b'], 'b')")).toBe(true);
    expect(evaluate("contains(names, 'b')", { names: ['a', 'b'] })).toBe(true);

    expect(failure(() => infer("contains([1, 2], '2')")).code).toBe('expression-type');
    expect(failure(() => infer("contains(['a'], 1)")).code).toBe('expression-type');
    expect(failure(() => infer("contains(1, 'a')")).code).toBe('expression-type');
    expect(failure(() => infer('len(1)')).code).toBe('expression-type');
  });

  it('validates members against actual runtime contents', () => {
    expect(evaluate("contains(empty, 'x')", { empty: [] })).toBe(false);
    expect(evaluate('contains(empty, 1)', { empty: [] })).toBe(false);
    expect(failure(() => evaluate("contains(values, 'a')", { values: [1, 2] })).code).toBe('expression-type');
    expect(failure(() => evaluate('contains(values, 1)', { values: ['a'] })).code).toBe('expression-type');
  });

  it('computes numeric aggregates with explicit empty semantics', () => {
    expect(evaluate('sum([1, 2, 3])')).toBe(6);
    expect(evaluate('sum([])')).toBe(0);
    expect(evaluate('average([10, 20, 30])')).toBe(20);
    expect(evaluate('average([])')).toBeNull();
    expect(evaluate('minOf([3, 1, 2])')).toBe(1);
    expect(evaluate('minOf([])')).toBeNull();
    expect(evaluate('maxOf([3, 1, 2])')).toBe(3);
    expect(evaluate('maxOf([])')).toBeNull();
    expect(evaluate('sum(values)', { values: [1.5, 2.5] })).toBe(4);
    expect(evaluate('average(values)', { values: [1.5, 2.5] })).toBe(2);
  });

  it('infers number for aggregates, including empty arguments', () => {
    expect(infer('sum([1])')).toBe('number');
    expect(infer('average([])')).toBe('number');
    expect(infer('minOf([])')).toBe('number');
    expect(infer('maxOf([])')).toBe('number');
    expect(infer('true ? average([]) : null')).toBe('number');
    expect(compileExpression('sum(values)').dependencies).toEqual(['values']);
  });

  it('rejects non-numeric arrays and non-finite results', () => {
    expect(failure(() => infer("sum(['a'])")).code).toBe('expression-type');
    expect(failure(() => infer('average(names)', { names: 'array' })).code).toBe('expression-type');
    expect(failure(() => evaluate("sum(['a'])")).code).toBe('expression-type');
    expect(failure(() => evaluate("maxOf('x')")).code).toBe('expression-type');
    expect(failure(() => evaluate('sum([1e308, 1e308])')).code).toBe('expression-number');
    expect(failure(() => evaluate('average([1e308, 1e308])')).code).toBe('expression-number');
    expect(failure(() => evaluate('sum(values)', { values: [1, Number.NaN] })).code).toBe('expression-value');
    expect(failure(() => evaluate('sum(values)', { values: [1, Infinity] })).code).toBe('expression-value');
  });

  it('keeps string-array budgets and accepts finite numeric arrays', () => {
    expect(localValueBudgetError(['a', 'b'])).toBeNull();
    expect(localValueBudgetError([1, 2, 3])).toBeNull();
    expect(localValueBudgetError([])).toBeNull();

    expect(localValueBudgetError([1, 'a'] as unknown as LocalValue)).toContain('all be strings');
    expect(localValueBudgetError([Number.NaN] as unknown as LocalValue)).toContain('finite numbers');
    expect(localValueBudgetError([true] as unknown as LocalValue)).toContain('strings or finite numbers');
    expect(localValueBudgetError([['a']] as unknown as LocalValue)).toContain('strings or finite numbers');

    const tooMany = Array.from({ length: MAX_LOCAL_ARRAY_LENGTH + 1 }, () => 1);
    expect(localValueBudgetError(tooMany)).toContain(`${MAX_LOCAL_ARRAY_LENGTH}-item`);
    const tooLong = 'x'.repeat(MAX_LOCAL_STRING_LENGTH + 1);
    expect(localValueBudgetError([tooLong])).toContain(`${MAX_LOCAL_STRING_LENGTH}-character`);
    const tooMuch = ['x'.repeat(60_000), 'x'.repeat(60_000)];
    expect(tooMuch.join('').length).toBeGreaterThan(MAX_LOCAL_VALUE_CHARACTERS);
    expect(localValueBudgetError(tooMuch)).toContain(`${MAX_LOCAL_VALUE_CHARACTERS}-character`);
  });

  it('enforces budgets when reading environment arrays', () => {
    const tooMany = Array.from({ length: MAX_LOCAL_ARRAY_LENGTH + 1 }, () => 1);
    expect(failure(() => evaluate('len(values)', { values: tooMany })).code).toBe('expression-budget');
    const tooLong = 'x'.repeat(MAX_LOCAL_STRING_LENGTH + 1);
    expect(failure(() => evaluate('len(values)', { values: [tooLong] })).code).toBe('expression-budget');
    expect(failure(() => evaluate('len(values)', { values: ['a', 1] as unknown as LocalValue })).code).toBe('expression-value');
  });

  it('allows empty external arrays under either array kind', () => {
    expect(infer('len(empty)', { empty: 'array' })).toBe('number');
    expect(infer('len(empty)', { empty: 'number-array' })).toBe('number');
    expect(infer("contains(empty, 'x')", { empty: 'array' })).toBe('boolean');
    expect(infer('contains(empty, 1)', { empty: 'number-array' })).toBe('boolean');
  });

  it('keeps type-preserving interpolation for number arrays but rejects direct text output', () => {
    expect(expressionValue('{{ [1, 2] }}', {})).toEqual([1, 2]);
    expect(expressionValue('{{ values }}', { values: [3, 4] })).toEqual([3, 4]);
    expect(failure(() => interpolate('{{ values }}', { values: [1, 2] })).code).toBe('expression-type');
    expect(failure(() => interpolate('count {{ values }}', { values: [1, 2] })).code).toBe('expression-type');
    expect(interpolate('count {{ len(values) }}', { values: [1, 2] })).toBe('count 2');
  });
});

// ---------------------------------------------------------------------------
// Array transforms (unit + document pipelines + budgets)
// ---------------------------------------------------------------------------

describe('array transforms', () => {
  it('registers filter, map and sortBy as callable, non-reserved names and enforces arities', () => {
    for (const name of ['filter', 'map', 'sortBy']) expect(RESERVED_NAMES.has(name)).toBe(false);
    for (const source of ['filter(values)', 'filter(values, item, 1)', 'map(values)', 'sortBy(values)', "sortBy(values, item, 'asc', 'x')"]) {
      expect(failure(() => compileExpression(source)).code).toBe('expression-arity');
    }
    expect(evaluate("filter + '!'", { filter: 'x' })).toBe('x!');
    expect(evaluate('sortBy', { sortBy: 7 })).toBe(7);
    expect(evaluate('map(values, upper(item))', { map: 'shadow', values: ['a'] })).toEqual(['A']);
    expect(compileExpression("filter(values, item == 'a')").dependencies).toEqual(['values']);
  });

  it('filters and maps in source order with item, index and outer names', () => {
    expect(evaluate("filter(values, item != 'b')", { values: ['a', 'b', 'c'] })).toEqual(['a', 'c']);
    expect(evaluate('filter(values, index % 2 == 0)', { values: [1, 2, 3, 4] })).toEqual([1, 3]);
    expect(evaluate('filter(values, item > limit)', { values: [1, 5, 9], limit: 4 })).toEqual([5, 9]);
    expect(evaluate('map(values, upper(item))', { values: ['a', 'b'] })).toEqual(['A', 'B']);
    expect(evaluate('map(values, item * 2 + index)', { values: [10, 20] })).toEqual([20, 41]);
    expect(evaluate('map(values, offset + index)', { values: [4, 5], offset: 100 })).toEqual([100, 101]);
  });

  it('sorts ascending, descending, stably and by Unicode code point', () => {
    expect(evaluate('sortBy(values, item)', { values: ['b', 'c', 'a'] })).toEqual(['a', 'b', 'c']);
    expect(evaluate("sortBy(values, item, 'desc')", { values: ['b', 'c', 'a'] })).toEqual(['c', 'b', 'a']);
    expect(evaluate("sortBy(['b', 'A', 'a', 'B'], item)")).toEqual(['A', 'B', 'a', 'b']);
    expect(evaluate('sortBy([10, 2, 1], item)')).toEqual([1, 2, 10]);
    expect(evaluate("sortBy(values, item, 'desc')", { values: [3, 1, 2] })).toEqual([3, 2, 1]);
    expect(evaluate('sortBy(values, slice(item, 1))', { values: ['x1', 'y2', 'z1'] })).toEqual(['x1', 'z1', 'y2']);
    expect(evaluate("sortBy(values, slice(item, 1), 'desc')", { values: ['x1', 'y2', 'z1'] })).toEqual(['y2', 'x1', 'z1']);
    expect(evaluate('sortBy(values, index % 2)', { values: ['a', 'b', 'c', 'd'] })).toEqual(['a', 'c', 'b', 'd']);
    expect(evaluate("sortBy(values, index % 2, 'desc')", { values: ['a', 'b', 'c', 'd'] })).toEqual(['b', 'd', 'a', 'c']);
    expect(evaluate("sortBy(['bb', 'a', 'cc', 'd'], len(item), 'desc')")).toEqual(['bb', 'cc', 'a', 'd']);

    const bmp = '\uE000';
    const astral = '\u{1F600}';
    expect(evaluate('sortBy(values, item)', { values: [astral, bmp] })).toEqual([bmp, astral]);
    expect(evaluate("sortBy(values, item, 'desc')", { values: [bmp, astral] })).toEqual([astral, bmp]);
  });

  it('returns fresh frozen arrays and skips callbacks for empty sources', () => {
    for (const source of ["filter(values, item == 'a')", 'map(values, item)', 'sortBy(values, item)']) {
      const result = evaluate(source, { values: ['a', 'b'] }) as string[];
      expect(Object.isFrozen(result)).toBe(true);
      expect(() => result.push('c')).toThrow(TypeError);
      expect(result).not.toBe(evaluate(source, { values: ['a', 'b'] }));
    }
    for (const source of ['filter(empty, 1 / zero > 1)', 'map(empty, item + null)', 'sortBy(empty, 1 / zero)']) {
      const result = evaluate(source, { empty: [], zero: 0 }) as number[];
      expect(result).toEqual([]);
      expect(Object.isFrozen(result)).toBe(true);
    }
  });

  it('feeds existing array consumers and other transforms', () => {
    expect(evaluate("join(filter(values, item != 'b'), '-')", { values: ['a', 'b', 'c'] })).toBe('a-c');
    expect(evaluate('sortBy(values, item)[0]', { values: ['b', 'a'] })).toBe('a');
    expect(evaluate('len(map(values, item * 2))', { values: [1, 2] })).toBe(2);
    expect(evaluate('sum(map(values, item * 2))', { values: [1, 2] })).toBe(6);
    expect(evaluate('filter(map(values, item * 2), item > 2)', { values: [1, 2, 3] })).toEqual([4, 6]);
    expect(expressionValue('{{ filter(values, item > 1) }}', { values: [1, 2, 3] })).toEqual([2, 3]);
    expect(failure(() => interpolate('Rows: {{ map(values, item) }}', { values: [1, 2] })).code).toBe('expression-type');
  });

  it('evaluates the source once and keeps enclosing getters lazy', () => {
    let sourceReads = 0;
    let offsetReads = 0;
    const env: Record<string, LocalValue> = {};
    Object.defineProperty(env, 'values', { enumerable: true, get() { sourceReads += 1; return [1, 2, 3]; } });
    Object.defineProperty(env, 'offset', { enumerable: true, get() { offsetReads += 1; return 10; } });
    expect(compileExpression('map(values, offset + item)').evaluate(env)).toEqual([11, 12, 13]);
    expect(sourceReads).toBe(1);
    expect(offsetReads).toBe(3);
  });

  it('rejects the entire map when a later callback fails after a successful projection', () => {
    const source = 'map(values, item == 2 ? 1 / 0 : item)';
    const error = failure(() => evaluate(source, { values: [1, 2] }));
    expect(error.code).toBe('expression-divide-by-zero');
  });

  it('reports source, predicate, projection, key, order and callback errors at exact offsets', () => {
    const cases = [
      { source: "filter('abc', item == 'a')", code: 'local.transform.source', argument: "'abc'" },
      { source: 'filter(1, item == 1)', code: 'local.transform.source', argument: '1' },
      { source: 'filter(values, index)', code: 'local.transform.predicate', argument: 'index' },
      { source: "map(values, index == 0 ? 1 : 'a')", code: 'local.transform.projection', argument: 'index' },
      { source: 'sortBy(values, len(item) > 0)', code: 'local.transform.key', argument: 'len' },
    ];
    for (const { source, code, argument } of cases) {
      const error = failure(() => evaluate(source, { values: ['a', 'b'] }));
      expect(error.code).toBe(code);
      expect(error.offset).toBe(source.indexOf(argument));
      expect(error.offset).not.toBe(0);
    }

    const divZero = 'map(values, 1 / (item - item))';
    const cbError = failure(() => evaluate(divZero, { values: [1] }));
    expect(cbError.code).toBe('expression-divide-by-zero');
    expect(cbError.offset).toBe(divZero.indexOf('1 /'));
    expect(failure(() => evaluate('filter(values, item > wanted)', { values: [1], wanted: 'x' })).code).toBe('expression-type');

    const invalid = "sortBy(values, item, 'up')";
    const first = failure(() => compileExpression(invalid));
    expect(first.code).toBe('local.transform.order');
    expect(first.offset).toBe(invalid.indexOf("'up'"));

    const nonLiteral = 'sortBy(values, item, order)';
    const second = failure(() => compileExpression(nonLiteral));
    expect(second.code).toBe('local.transform.order');
    expect(second.offset).toBe(nonLiteral.indexOf('order'));
  });

  it('shadows outer item/index inside callbacks and computes accurate dependencies', () => {
    expect(evaluate('map(values, item)', { item: 'outer', index: 9, values: ['a'] })).toEqual(['a']);
    expect(evaluate('map(values, index)', { index: 9, values: ['a', 'b'] })).toEqual([0, 1]);
    expect(evaluate('map([1, 2], filter([-1, 1], item > 0)[0] + item)')).toEqual([2, 3]);
    expect(evaluate("map(values, len(filter(split(item, ''), item == 'x')))", { values: ['ax', 'bx'] })).toEqual([1, 1]);
    expect(evaluate("map(values, len(filter(split(word, ''), index == 0)))", { values: ['a'], word: 'xyz' })).toEqual([1]);

    expect(compileExpression("filter(values, item != 'x' && index >= 0)").dependencies).toEqual(['values']);
    expect(compileExpression('item + filter(values, item == item)').dependencies).toEqual(['item', 'values']);
    expect(compileExpression('index').dependencies).toEqual(['index']);
    expect(compileExpression('filter(values, contains(map(other, item), item))').dependencies).toEqual(['values', 'other']);
    expect(compileExpression('filter(values, contains(item, prefix))').dependencies).toEqual(['values', 'prefix']);
  });

  it('infers source/projection kinds and checks empty/invalid sources', () => {
    expect(infer("filter(values, item != 'x')", { values: 'array' })).toBe('array');
    expect(infer('filter(values, item > 0)', { values: 'number-array' })).toBe('number-array');
    expect(infer('sortBy(values, item)', { values: 'array' })).toBe('array');
    expect(infer('sortBy(values, item)', { values: 'number-array' })).toBe('number-array');
    expect(infer('sortBy(values, index)', { values: 'array' })).toBe('array');
    expect(infer('map(values, upper(item))', { values: 'array' })).toBe('array');
    expect(infer('map(values, string(item))', { values: 'array' })).toBe('array');
    expect(infer('map(values, len(item))', { values: 'array' })).toBe('number-array');
    expect(infer('map(values, item)', { values: 'number-array' })).toBe('number-array');
    expect(failure(() => infer('map(values, item * 2)', { values: 'array' })).code).toBe('expression-type');

    expect(infer('filter([], item > 0)')).toBe('number-array');
    expect(infer('sortBy([], item)')).toBe('number-array');
    expect(infer('map([], item)')).toBe('number-array');

    expect(failure(() => infer('filter([], item)')).code).toBe('local.transform.predicate');
    expect(failure(() => infer('map([], item > 0)')).code).toBe('local.transform.projection');
    expect(failure(() => infer('sortBy([], item > 0)')).code).toBe('local.transform.key');
    expect(failure(() => infer('filter(name, item)', { name: 'string' })).code).toBe('local.transform.source');
    expect(failure(() => infer('sortBy(1, item)')).code).toBe('local.transform.source');
  });

  it('enforces nesting depth 3 in expressions and compiled documents', () => {
    expect(MAX_TRANSFORM_DEPTH).toBe(3);
    expect(evaluate('map(map(map(values, item), item), item)', { values: [1] })).toEqual([1]);
    expect(compileExpression('map(filter(values, item), item)').dependencies).toEqual(['values']);

    const deep = 'map(map(map(map(values, item), item), item), item)';
    const error = failure(() => compileExpression(deep));
    expect(error.code).toBe('local.transform.depth');
    expect(error.offset).toBe(deep.lastIndexOf('map('));

    const throughSource = 'map(filter(map(filter(values, item), item), item), item)';
    expect(failure(() => compileExpression(throughSource)).code).toBe('local.transform.depth');

    const acceptedDoc = [
      '<const name="values" value="{{ [1, 2, 3] }}">',
      '<computed name="deep" value="{{ len(filter(values, contains(filter(values, contains(filter(values, item > 0), item)), item))) }}">',
    ].join('\n');
    expect(compileLocal(acceptedDoc).ok).toBe(true);

    const nestedDoc = [
      '<const name="values" value="{{ [1, 2, 3] }}">',
      '<computed name="tooDeep" value="{{ filter(values, filter(values, filter(values, filter(values, true)[0] > 0)[0] > 0)[0] > 0) }}">',
    ].join('\n');
    const result = compileLocal(nestedDoc);
    expect(result.ok).toBe(false);
    const diagnostic = result.diagnostics.find((item) => item.code === 'local.transform.depth');
    const starts = [...nestedDoc.matchAll(/filter\(/g)].map((match) => match.index as number);
    expect(starts).toHaveLength(4);
    expect(diagnostic?.range.start).toBe(starts[3]);
  });

  it('reports compile-time transform diagnostics with authored ranges in documents', () => {
    const source = [
      "<const name=\"names\" value=\"{{ ['b', 'a'] }}\">",
      "<computed name=\"sorted\" value=\"{{ sortBy(names, item, 'sideways') }}\">",
    ].join('\n');
    const result = compileLocal(source);
    expect(result.ok).toBe(false);
    const diagnostic = result.diagnostics.find((item) => item.code === 'local.transform.order');
    expect(diagnostic?.range.start).toBe(source.indexOf("'sideways'"));
    expect(diagnostic?.messageKey).toBe('local.expression.error');
    expect(diagnostic?.params).toMatchObject({ code: 'local.transform.order' });

    const doc = (expr: string) => `<const name="names" value="{{ ['b', 'a'] }}">\n<computed name="out" value="{{ ${expr} }}">`;
    expect(codes(doc('filter(5, item > 0)'))).toContain('local.transform.source');
    expect(codes(doc('filter(names, 1)'))).toContain('local.transform.predicate');
    expect(codes(doc('map(names, null)'))).toContain('local.transform.projection');
    expect(codes(doc('sortBy(names, true)'))).toContain('local.transform.key');
  });

  it('feeds filtered options and a sorted table from declarations and handles empty options', () => {
    const pipeline = [
      "<const name=\"routes\" value=\"{{ ['ridge', 'town', 'forest'] }}\">",
      '<const name="distances" value="{{ [35.5, 48, 26] }}">',
      "<computed name=\"open\" value=\"{{ filter(routes, item != 'forest') }}\">",
      "<computed name=\"ranked\" value=\"{{ sortBy(map(distances, round(item * 1.2, 1)), item, 'desc') }}\">",
      '<select bind="route" label="Route" options="{{ open }}"></select>',
      '<data-table label="Ranked distances" rows="{{ ranked }}" key="{{ item }}">',
      '<column label="Distance" value="{{ item }}">',
      '<column label="Position" value="{{ index + 1 }}">',
      '<column label="Count" value="{{ len(ranked) }}">',
      '</data-table>',
    ].join('\n');
    const document = compile(pipeline);
    expect(document.computations?.open.type).toBe('array');
    expect(document.computations?.ranked.type).toBe('number-array');

    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.evaluate('open')).toEqual(['ridge', 'town']);
      expect(runtime.evaluate('ranked')).toEqual([57.6, 42.6, 31.2]);
      const html = renderInteractive(document, runtime);
      expect(html).toContain('Route');
      expect(html).toContain('ridge');
      expect(html).not.toContain('forest');
      expect(html).toContain('<td data-align="center" class="is-numeric">57.6</td>');
      expect(html).toContain('<td data-align="center" class="is-numeric">42.6</td>');
      expect(html).toContain('<td data-align="center" class="is-numeric">31.2</td>');
      expect(html).not.toContain('local-data-table-error');
      expect(html).not.toContain('No options');
    } finally { runtime.dispose(); }

    const emptyDoc = compile([
      "<const name=\"names\" value=\"{{ ['a', 'b'] }}\">",
      "<const name=\"none\" value=\"{{ filter(names, item == 'zzz') }}\">",
      '<select bind="pick" label="Empty" options="{{ none }}"></select>',
    ].join('\n'));
    const emptyRuntime = createLocalRuntime(emptyDoc);
    try {
      expect(emptyRuntime.evaluate('none')).toEqual([]);
      const html = renderInteractive(emptyDoc, emptyRuntime);
      expect(html).toContain('No options');
      expect(html).toContain('data-rmd-empty-options=""');
    } finally { emptyRuntime.dispose(); }
  });

  it('handles failing row sources and failing cells in tables', () => {
    const brokenRow = compile([
      '<const name="zeros" value="{{ [0, 1] }}">',
      '<data-table label="Broken" rows="{{ filter(zeros, 10 / item > 0) }}" key="{{ item }}">',
      '<column label="Value" value="{{ item }}">',
      '</data-table>',
    ].join('\n'));
    const rt1 = createLocalRuntime(brokenRow);
    try {
      const html = renderInteractive(brokenRow, rt1);
      expect(html).toContain('local-data-table-error');
      expect(html).toContain('Rows must evaluate to a list.');
      expect(html).not.toContain('<table');
    } finally { rt1.dispose(); }

    const brokenCell = compile([
      '<const name="zeros" value="{{ [0, 1] }}">',
      '<data-table label="Cells" rows="{{ zeros }}" key="{{ item }}">',
      '<column label="Value" value="{{ item }}">',
      '<column label="Guard" value="{{ len(filter(zeros, 10 / item > 0)) }}">',
      '</data-table>',
    ].join('\n'));
    const rt2 = createLocalRuntime(brokenCell);
    try {
      const html = renderInteractive(brokenCell, rt2);
      expect(html.match(/local-data-table-cell-error/g)).toHaveLength(2);
      expect(html).toContain('Cannot compute');
      expect(html).toContain('<td data-align="center" class="is-numeric">0</td>');
      expect(html).toContain('<td data-align="center" class="is-numeric">1</td>');
    } finally { rt2.dispose(); }
  });

  it('enforces iteration, work, temp-key and stage budgets and restores nested stages', () => {
    expect(MAX_TRANSFORM_ITERATIONS).toBe(50_000);
    expect(failure(() => evaluate('map(range(0, 300), sum(map(range(0, 300), item)))')).code).toBe('local.budget.transform');

    expect(MAX_TRANSFORM_WORK).toBe(1_000_000);
    const large = Array.from({ length: 10_000 }, (_, index) => index);
    expect(failure(() => evaluate('filter(values, len(values) > 0)', { values: large })).code).toBe('local.budget.transform');

    const keys = Array.from({ length: 1_000 }, (_, index) => `${String(index).padStart(40, '0')}${'x'.repeat(20)}`);
    expect(failure(() => evaluate('sortBy(values, item + item)', { values: keys })).code).toBe('local.budget.transform');

    const mapped = evaluate('map(range(0, 10000), item * 2)') as number[];
    expect(mapped.length).toBe(10_000);
    expect(mapped[9_999]).toBe(19_998);

    expect(MAX_TRANSFORM_STAGE_WORK).toBe(5_000_000);
    const exhausted = createTransformStage();
    exhausted.work = MAX_TRANSFORM_STAGE_WORK;
    expect(failure(() => compileExpression('map(values, item)').evaluate({ values: [1] }, exhausted)).code).toBe('local.budget.transform');

    const stage = createTransformStage();
    const expr = compileExpression('map(values, item * 2)');
    expect(expr.evaluate({ values: [1, 2, 3] }, stage)).toEqual([2, 4, 6]);
    const first = stage.work;
    expect(first).toBeGreaterThan(0);
    expect(expr.evaluate({ values: [1, 2, 3] }, stage)).toEqual([2, 4, 6]);
    expect(stage.work).toBe(first * 2);

    const untouched = createTransformStage();
    expect(compileExpression('sum(values)').evaluate({ values: [1, 2, 3] }, untouched)).toBe(6);
    expect(untouched.work).toBe(0);

    const outer = createTransformStage();
    const inner = createTransformStage();
    expect(currentTransformStage()).toBeUndefined();
    withTransformStage(outer, () => {
      expect(currentTransformStage()).toBe(outer);
      expect(() => withTransformStage(inner, () => {
        expect(currentTransformStage()).toBe(inner);
        throw new Error('Render failed');
      })).toThrow('Render failed');
      expect(currentTransformStage()).toBe(outer);
    });
    expect(currentTransformStage()).toBeUndefined();
  });

  it('gives independent evaluations and server renders their own budget', () => {
    const expression = 'len(map(range(0, 10000), item + 1))';
    const source = Array.from({ length: 45 }, (_, index) => `Block ${index}: {{ ${expression} }}`).join('\n\n');
    const document = compile(source);
    const runtime = createLocalRuntime(document);
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = renderLocalStaticDocument({ document, runtime });
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error('Expected a static document');
        expect(result.markup.match(/>10000<\/span>/g)).toHaveLength(45);
        expect(result.markup).not.toContain('local-error');
      }
      for (let attempt = 0; attempt < 85; attempt += 1) {
        expect(runtime.evaluate(expression)).toBe(10000);
      }
      expect(runtime.snapshot().revision).toBe(0);
    } finally { runtime.dispose(); }
  });

  it('bounds the total work within each server render', () => {
    const source = Array.from({ length: 85 }, (_, index) => `Block ${index}: {{ len(map(range(0, 10000), item + 1)) }}`).join('\n\n');
    const document = compile(source);
    const runtime = createLocalRuntime(document);
    try {
      const result = renderLocalStaticDocument({ document, runtime });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('Expected a static document');
      expect(result.markup).toContain('local-error');
      expect(result.markup).toContain('>10000</span>');
      expect(runtime.evaluate('len(map(range(0, 10000), item + 1))')).toBe(10000);
    } finally { runtime.dispose(); }
  });

  it('fails one expression when shared iterations overflow', () => {
    const parts = Array.from({ length: 6 }, () => 'len(filter(range(0, 10000), item >= 0))').join(' + ');
    const document = compile(`<computed name="blocked" value="{{ ${parts} }}">`);
    const runtime = createLocalRuntime(document);
    try {
      expect(failure(() => runtime.evaluate('blocked')).code).toBe('local.budget.transform');
      expect(Object.hasOwn(runtime.snapshot().state, 'blocked')).toBe(false);
      expect(runtime.text('Independent: {{ len(range(0, 3)) }}')).toBe('Independent: 3');
    } finally { runtime.dispose(); }
  });

  it('shares one transform stage across table builds and cells', () => {
    const guard = Array.from({ length: 16 }, () => 'item >= 0').join(' && ');
    const cell = `len(filter(range(0, 9000), ${guard}))`;
    const columns = Array.from({ length: 9 }, (_, index) => ({ label: `C${index}`, value: cell }));
    const runtime = { evaluate(): LocalValue { throw new Error('No document values are required.'); } };

    const stage = createTransformStage();
    const crowded = buildDataTableModel({ rows: [1], columns, keyExpression: 'item', runtime, stage });
    expect(crowded.ok).toBe(true);
    if (!crowded.ok) return;
    const cells = crowded.model.rows[0].cells;
    expect(cells).toHaveLength(9);
    expect(cells[0]).toMatchObject({ ok: true, text: '9000' });
    expect(cells[cells.length - 1].ok).toBe(false);

    const fresh = buildDataTableModel({ rows: [1], columns: [columns[0]], keyExpression: 'item', runtime, stage: createTransformStage() });
    expect(fresh.ok && fresh.model.rows[0].cells[0]).toMatchObject({ ok: true, text: '9000' });

    const exhausted = buildDataTableModel({ rows: [1], columns: [columns[0]], keyExpression: 'item', runtime, stage });
    expect(exhausted.ok).toBe(true);
    if (!exhausted.ok) return;
    expect(exhausted.model.rows[0].cells[0].ok).toBe(false);
  });

  it('flags transform calls in draft-1 upgrade checks without reserving the names', () => {
    const upgradeCodes = (source: string) =>
      checkLocalUpgrade(source, { fromVersion: 'local-draft-1' }).diagnostics.map((d) => d.code);
    expect(upgradeCodes('{{ sortBy(values, item) }}')).toContain('local.upgrade.expression');
    expect(upgradeCodes('{{ filter(values, item > 0) }}')).toContain('local.upgrade.expression');
    expect(upgradeCodes("{{ join(map(values, item), '-') }}")).toContain('local.upgrade.expression');
    for (const name of ['filter', 'map', 'sortBy']) {
      expect(upgradeCodes(`<number bind="${name}" label="Bound" initial="1">`)).not.toContain('local.upgrade.reserved-binding');
    }
  });
});

// ---------------------------------------------------------------------------
// Dependency analysis, reset tokens & table shapes
// ---------------------------------------------------------------------------

describe('dependencies, subtree resets and persisted table shapes', () => {
  function depsOf(document: LocalDocument, node: LocalNode): NodeDependencies {
    const index = collectNodeDependencies(document);
    if (!index.has(node.id)) throw new Error(`Missing dependency entry for node ${node.id}`);
    return index.get(node.id) ?? null;
  }

  function makeNode(id: string, type: string, extra: Partial<LocalNode> = {}): LocalNode {
    return { id, type, range: { start: 0, end: 0 }, ...extra };
  }

  it('invalidates memo ancestors without resetting their own UI or siblings', () => {
    const document = compile([
      '<card>',
      '<panel title="Inner" reset="true">',
      '<accordion><disclosure label="Details" open="true">Hello</disclosure></accordion>',
      '</panel>',
      '</card>',
      '<counter bind="other" label="Other">',
    ].join('\n'));
    const runtime = createLocalRuntime(document);
    try {
      const card = findComponent(document, 'card');
      const panel = findComponent(document, 'panel');
      const disclosure = findComponent(document, 'disclosure');
      const other = findComponent(document, 'counter');
      const before = collectSubtreeResetTokens(runtime);
      expect(collectSubtreeResetTokens(runtime)).toBe(before);
      runtime.reset(panel);
      const after = collectSubtreeResetTokens(runtime);
      expect(after.get(card.id)).toBeGreaterThan(before.get(card.id)!);
      expect(after.get(disclosure.id)).toBeGreaterThan(before.get(disclosure.id)!);
      expect(after.get(other.id)).toBe(before.get(other.id));
      expect(runtime.resetToken(card)).toBe(0);
      expect(runtime.resetToken(disclosure)).toBe(1);
      expect(runtime.set(other, 1)).toEqual([]);
      expect(collectSubtreeResetTokens(runtime)).toEqual(after);
    } finally { runtime.dispose(); }
  });

  it('reports an empty set for static text and unions interpolation children', () => {
    const staticDoc = compile('普通文本，没有任何绑定。');
    expect(depsOf(staticDoc, findNode(staticDoc, 'paragraph'))).toEqual([]);
    for (const entry of collectNodeDependencies(staticDoc).values()) expect(entry).toEqual([]);

    const dynDoc = compile('<slider bind="people" label="人数" initial="2" min="1" max="20">\n\n当前共 {{ people }} 人。');
    expect(depsOf(dynDoc, findNode(dynDoc, 'paragraph'))).toEqual(['people']);
    expect(depsOf(dynDoc, findNode(dynDoc, 'interpolation'))).toEqual(['people']);
  });

  it('includes attribute template variables, named/anonymous control keys and multi-slot bindings', () => {
    const templated = compile('<input bind="query" label="搜索">\n<slider bind="n" label="{{ query }}" min="0" max="10">');
    const deps = depsOf(templated, findComponent(templated, 'slider'));
    expect(deps).toContain('query');
    expect(deps).toContain('n');

    const named = compile('<slider bind="n" label="数值" initial="2" min="0" max="10">');
    expect(depsOf(named, findComponent(named, 'slider'))).toEqual(['n']);

    const anonymous = compile('<counter label="计数" initial="3">');
    const counter = findComponent(anonymous, 'counter');
    expect(depsOf(anonymous, counter)).toEqual([`@${counter.id}`]);

    const rangeDoc = compile('<range-slider label="区间" bind-start="lo" bind-end="hi" min="0" max="10">');
    const range = findComponent(rangeDoc, 'range-slider');
    expect(rangeDoc.bindingSlots?.[range.id]).toEqual({ start: 'lo', end: 'hi' });
    expect(depsOf(rangeDoc, range)).toEqual([`@${range.id}`, 'lo', 'hi']);
  });

  it('tracks math, plot, table, chart, diagram and timeline dependencies', () => {
    const mathDoc = compile('<slider bind="a" label="振幅" initial="1" min="0" max="5">\n\n$$ y = a \\sin x $$');
    expect(depsOf(mathDoc, findNode(mathDoc, 'math'))).toEqual(['a']);

    const plotDoc = compile(
      '<slider bind="a" label="振幅" initial="1" min="0" max="5">\n\n<slider bind="unused" label="未用" initial="1" min="0" max="5">\n\n<plot min="-10" max="10">\n$$ y = a \\sin x $$\n</plot>',
    );
    expect(depsOf(plotDoc, findComponent(plotDoc, 'plot'))).toEqual(['a']);
    expect(depsOf(plotDoc, findNode(plotDoc, 'math'))).toEqual(['a']);

    const tableDoc = compile('<slider bind="n" label="数量" initial="2" min="0" max="10">\n\n<table label="数据">\n| 名称 | 数值 |\n| --- | --- |\n| A | {{ n * 2 }} |\n</table>');
    expect(depsOf(tableDoc, findComponent(tableDoc, 'table'))).toEqual(['n']);

    const selDoc = compile([
      '<table label="T" key="id" bind="sel">', '| id | name |', '| --- | --- |', '| a | Alpha |', '</table>', '',
      '<chart key="id" bind="sel">', '| id | value |', '| --- | --- |', '| a | 1 |', '</chart>',
    ].join('\n'));
    expect(depsOf(selDoc, findComponent(selDoc, 'table'))).toEqual(['sel']);
    expect(depsOf(selDoc, findComponent(selDoc, 'chart'))).toEqual(['sel']);

    const keyOnly = compile('<table label="T" key="id">\n| id | name |\n| --- | --- |\n| a | Alpha |\n</table>');
    const keyTable = findComponent(keyOnly, 'table');
    expect(keyOnly.bindings[`@${keyTable.id}`]).toBeDefined();
    expect(depsOf(keyOnly, keyTable)).toEqual([`@${keyTable.id}`]);

    const diagramDoc = compile([
      '<input bind="tone" label="语气">', '', '<input bind="note" label="说明">', '',
      '<diagram label="流程" bind="choice">',
      '<node id="a" label="{{ note }}" tone="{{ tone }}">描述 {{ note }}</node>',
      '<node id="b" label="B" tone="{{ tone }}"></node>',
      '<edge from="a" to="b" label="{{ note }}">',
      '</diagram>',
    ].join('\n'));
    expect(depsOf(diagramDoc, findComponent(diagramDoc, 'diagram'))?.filter((key) => !key.startsWith('@'))).toEqual(['choice', 'note', 'tone']);

    const timelineDoc = compile('<timeline title="计划">\n| Task | Start | Duration |\n| --- | --- | --- |\n| 设计 | 1 | 2 |\n</timeline>');
    expect(depsOf(timelineDoc, findComponent(timelineDoc, 'timeline'))).toEqual([]);
  });

  it('unions nested subtrees and propagates undecidable null to ancestors', () => {
    const nested = compile([
      '<panel title="面板">',
      '<slider bind="a" label="A" initial="1" min="0" max="10">',
      '正文 {{ b }}。',
      '</panel>',
      '<slider bind="b" label="B" initial="2" min="0" max="10">',
    ].join('\n'));
    const panel = findComponent(nested, 'panel');
    expect(depsOf(nested, panel)).toEqual([`@${panel.id}`, 'a', 'b']);

    const undecidableTable: LocalDocument = {
      syntax: 'local', source: '', initialState: {}, bindings: {},
      nodes: [makeNode('table-1', 'component', {
        name: 'table', attrs: { key: 'id', bind: 'sel' },
        children: [makeNode('table-2', 'table', {
          children: [makeNode('row-1', 'tableRow', {
            children: [makeNode('cell-1', 'tableCell', {
              children: [makeNode('interp-1', 'interpolation', { value: '1 +' })],
            })],
          })],
        })],
      })],
    };
    expect(collectNodeDependencies(undecidableTable).get('table-1')).toBeNull();

    const undecidablePanel: LocalDocument = {
      syntax: 'local', source: '', initialState: {}, bindings: {},
      nodes: [
        makeNode('panel-1', 'component', {
          name: 'panel', attrs: {},
          children: [makeNode('para-1', 'paragraph', {
            children: [makeNode('text-1', 'text', { value: '深层文本 ' }), makeNode('interp-1', 'interpolation', { value: '1 + ' })],
          })],
        }),
        makeNode('para-2', 'paragraph', { children: [makeNode('interp-2', 'interpolation', { value: 'total' })] }),
      ],
    };
    const idx = collectNodeDependencies(undecidablePanel);
    expect(idx.get('interp-1')).toBeNull();
    expect(idx.get('para-1')).toBeNull();
    expect(idx.get('panel-1')).toBeNull();
    expect(idx.get('interp-2')).toEqual(['total']);
    expect(idx.get('para-2')).toEqual(['total']);

    const malformedAttr: LocalDocument = {
      syntax: 'local', source: '', initialState: {}, bindings: {},
      nodes: [makeNode('slider-1', 'component', { name: 'slider', attrs: { bind: 'n', label: '{{ a' } })],
    };
    expect(collectNodeDependencies(malformedAttr).get('slider-1')).toBeNull();
  });

  it('memoizes, persists frozen dependency indices, and falls back when omitted', () => {
    const first = compile('文本。');
    const second = compile('文本。');
    expect(collectNodeDependencies(first)).toBe(collectNodeDependencies(first));
    expect(collectNodeDependencies(second)).not.toBe(collectNodeDependencies(first));
    expect(EMPTY_DEPENDENCY_INDEX.size).toBe(0);

    const doc = compile('<slider bind="n" label="数值" initial="1" min="0" max="5">\n\n值 {{ n * 2 }}');
    expect(Object.isFrozen(doc.dependencies)).toBe(true);
    const slider = findComponent(doc, 'slider');
    const interp = findNode(doc, 'interpolation');
    expect(doc.dependencies?.[slider.id]).toEqual(['n']);
    expect(doc.dependencies?.[interp.id]).toEqual(['n']);
    expect(Object.isFrozen(doc.dependencies?.[slider.id])).toBe(true);

    const custom: LocalDocument = {
      syntax: 'local', source: '', initialState: {}, bindings: {},
      nodes: [makeNode('para-1', 'paragraph', { children: [makeNode('interp-1', 'interpolation', { value: 'missing +' })] })],
      dependencies: { 'para-1': ['kept'], 'interp-1': ['kept'] },
    };
    expect(collectNodeDependencies(custom).get('para-1')).toEqual(['kept']);

    const fresh: LocalDocument = { ...first };
    delete (fresh as { dependencies?: unknown }).dependencies;
    expect(collectNodeDependencies(fresh).size).toBe(allNodes(fresh.nodes).length);
  });

  it('persists frozen tableShapes for table, chart and timeline and omits when absent', () => {
    const source = [
      '<table label="Prices">', '| Name | Price |', '| --- | --- |', '| Alpha | 1 |', '| Beta | 2 |', '</table>', '',
      '<chart title="Sales">', '| Name | Value |', '| --- | --- |', '| Gamma | 3 |', '</chart>', '',
      '<timeline title="Plan">', '| Task | Start | Duration |', '| --- | --- | --- |', '| Design | 0 | 2 |', '</timeline>',
    ].join('\n');
    const document = compile(source);
    const shapes = document.tableShapes!;
    expect(Object.isFrozen(shapes)).toBe(true);

    const table = findComponent(document, 'table');
    const chart = findComponent(document, 'chart');
    const timeline = findComponent(document, 'timeline');
    expect(Object.keys(shapes)).toEqual([table.id, chart.id, timeline.id]);

    for (const [visual, firstHeader, rowCount] of [[table, 'Name', 2], [chart, 'Name', 1], [timeline, 'Task', 1]] as const) {
      const shape = shapes[visual.id];
      expect(Object.isFrozen(shape)).toBe(true);
      expect(Object.isFrozen(shape.header)).toBe(true);
      expect(Object.isFrozen(shape.rowIds)).toBe(true);
      expect(shape.header[0]).toBe(firstHeader);
      expect(shape.rowIds).toHaveLength(rowCount);
      const body = (visual.children ?? []).find((c) => c.type === 'table')!;
      const rows = (body.children ?? []).filter((r) => r.type === 'tableRow');
      expect(shape.header).toEqual((rows[0].children ?? []).map((c) => (c.children ?? []).map((p) => p.value ?? '').join('')));
      expect(shape.rowIds).toEqual(rows.slice(1).map((r) => (r.children ?? []).map((c) => c.id)));
      for (const row of shape.rowIds) expect(Object.isFrozen(row)).toBe(true);
    }

    const cellIds = new Set(allNodes(document.nodes).filter((n) => n.type === 'tableCell').map((n) => n.id));
    for (const shape of Object.values(shapes)) {
      for (const row of shape.rowIds) for (const id of row) expect(cellIds.has(id)).toBe(true);
    }
    expect(() => JSON.stringify(shapes)).not.toThrow();
    expect(compile('文本。').tableShapes).toBeUndefined();

    const handBuilt: LocalDocument = {
      syntax: 'local', source: '', initialState: { total: 1 }, bindings: {},
      nodes: [makeNode('para-1', 'paragraph', { children: [makeNode('interp-1', 'interpolation', { value: 'total' })] })],
    };
    expect(collectNodeDependencies(handBuilt).get('para-1')).toEqual(['total']);
  });

  it('unions templateDependencies and throws on malformed templates', () => {
    expect(templateDependencies('{{ a }} 与 {{ b + a }}，共 {{ len(rows) }} 行')).toEqual(['a', 'b', 'rows']);
    expect(templateDependencies('没有插值的文本')).toEqual([]);
    expect(() => templateDependencies('{{ a ')).toThrow(LocalExpressionError);
    expect(() => templateDependencies('{{  }}')).toThrow(LocalExpressionError);
    expect(() => templateDependencies('{{ 1 + }}')).toThrow(LocalExpressionError);
    expect(failure(() => templateDependencies('x {{ a ')).code).toBe('expression-interpolation');
  });
});

// ---------------------------------------------------------------------------
// Markdown datasets, structured data & generated data / dynamic option schemas
// ---------------------------------------------------------------------------

describe('Markdown datasets', () => {
  const dataset = [
    '<dataset name="stations" key="id">',
    '| id | 工位 | 负责人 |',
    '| --- | --- | --- |',
    '| electronics | 小家电 | Iris |',
    '| bikes | **自行车** | Sam |',
    '</dataset>',
  ].join('\n');

  it('resolves forward references from constants, generated columns and rendered prose', () => {
    const source = [
      "<const name=\"lead\" value=\"{{ lookup(stations, 'bikes', '负责人') }}\">",
      '<input bind="stations" label="Station" initial="bikes">',
      '',
      '工位：{{ row(stations, stations)[1] }}。负责人：{{ lead }}。',
      '',
      '<data-table label="负责人" rows="{{ [stations] }}" key="{{ item }}">',
      '<column label="姓名" value="{{ row(stations, item)[2] }}">',
      '</data-table>',
      '',
      dataset,
    ].join('\n');
    const result = compileLocal(source);
    expect(result.diagnostics).toEqual([]);
    if (!result.ok) throw new Error('Failed to compile dataset');
    const document = structuredClone(result.document);
    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.snapshot().state.lead).toBe('Sam');
      expect(runtime.snapshot().state).not.toHaveProperty('@dataset:stations');
      expect(runtime.evaluate('row(stations, stations)[1]')).toBe('自行车');
      runtime.setParameter('stations', 'electronics');
      expect(runtime.evaluate('row(stations, stations)[2]')).toBe('Iris');
      expect(runtime.evaluate("lookup(stations, 'unknown', '工位')")).toBeNull();
      expect(runtime.evaluate("lookup(stations, 'bikes', 'unknown')")).toBeNull();
      runtime.setParameter('stations', 'bikes');
      const rendered = renderLocalStaticDocument({ document, runtime });
      expect(rendered.ok).toBe(true);
      if (!rendered.ok) throw new Error(JSON.stringify(rendered.diagnostics));
      expect(rendered.markup).toContain('自行车');
      expect(rendered.markup).toContain('Sam');
      expect(rendered.markup).toContain('<td data-align="center">Sam</td>');
      expect(rendered.markup).not.toContain('Iris');
    } finally { runtime.dispose(); }
  });

  it('selects ordered rows, columns and cells by position or name', () => {
    const result = compileLocal([
      "<const name=\"leads\" value=\"{{ column(stations, '负责人') }}\">",
      dataset.replace('key="id"', 'key="工位"').replace('Sam', ''),
    ].join('\n'));
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    const runtime = createLocalRuntime(structuredClone(result.document));
    try {
      const first = ['electronics', '小家电', 'Iris'];
      expect(runtime.snapshot().state.leads).toEqual(['Iris', '']);
      expect(runtime.evaluate('row(stations, 0)')).toEqual(first);
      expect(runtime.evaluate("row(stations, '小家电')")).toEqual(first);
      expect(runtime.evaluate('column(stations, 0)')).toEqual(['electronics', 'bikes']);
      expect(runtime.evaluate("column(stations, 'id')")).toEqual(['electronics', 'bikes']);
      expect(runtime.evaluate('lookup(stations, 0)')).toEqual(first);
      expect(runtime.evaluate("lookup(stations, '负责人')")).toEqual(['Iris', '']);
      expect(runtime.evaluate("lookup(stations, '小家电')")).toEqual([]);
      expect(runtime.evaluate('lookup(stations, 0, 1)')).toBe('小家电');
      expect(runtime.evaluate("lookup(stations, '自行车', 2)")).toBe('');
      expect(runtime.evaluate("lookup(stations, 0, 'id')")).toBe('electronics');
      expect(runtime.evaluate('lookup(stations, -1, 1)')).toBeNull();
      expect(runtime.evaluate('lookup(stations, 0, 1.5)')).toBeNull();
      expect(runtime.evaluate('row(stations, 2)')).toEqual([]);
      expect(runtime.evaluate("column(stations, '0')")).toEqual([]);
      expect(runtime.evaluate("join(map(column(stations, 0), upper(item)), ', ')")).toBe('ELECTRONICS, BIKES');
    } finally { runtime.dispose(); }
  });

  it('reads an existing compiled cell index for a literal lookup', () => {
    const result = compileLocal(dataset);
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    const document = structuredClone(result.document);
    document.computations!['@dataset:stations'].value = ['["bikes","负责人"]', 'Sam'];
    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.evaluate("lookup(stations, 'bikes', '负责人')")).toBe('Sam');
    } finally { runtime.dispose(); }
  });

  it.each([
    'lookup(stations, selected)',
    "lookup(stations, selected, '负责人')",
    'lookup(stations, 0, selected)',
    'lookup(stations, 0, 1 + 1)',
    'lookup(stations, true)',
  ])('rejects nonliteral selectors in %s', (expression) => {
    const source = `${dataset}\n\n<input bind="selected" label="Station" initial="bikes">\n\n{{ ${expression} }}`;
    const result = compileLocal(source);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'local.expression.expression-syntax',
      message: expect.stringContaining('literal'),
    }));
  });

  it.each([
    [dataset.replace('key="id"', 'key="missing"'), 'local.dataset.key'],
    [dataset.replace('| bikes |', '| electronics |'), 'local.dataset.row-key'],
    [dataset.replace('Sam', '{{ 5 }}'), 'local.dataset.cell'],
    [dataset + '\n\n' + dataset, 'local.dataset.duplicate'],
    ['<panel>\n' + dataset + '\n</panel>', 'local.dataset.placement'],
    ["{{ lookup(missing, 'bikes', '工位') }}", 'local.dataset.unknown'],
    ['{{ row(missing, 0) }}', 'local.dataset.unknown'],
    ['{{ column(missing, 0) }}', 'local.dataset.unknown'],
  ])('reports invalid dataset syntax with %s', (source, code) => {
    const result = compileLocal(source);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code }));
  });

  it('locates an unknown dataset reference in the authored generated column', () => {
    const source = [
      "<data-table label=\"Stations\" rows=\"{{ ['bikes'] }}\" key=\"{{ item }}\">",
      '<column label="Lead" value = "{{ &quot;missing&quot; + row(missing, item)[2] }}">',
      '</data-table>',
    ].join('\n');
    const start = source.indexOf('row(missing') + 'row('.length;
    const result = compileLocal(source);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual([expect.objectContaining({
      code: 'local.dataset.unknown',
      range: { start, end: start + 'missing'.length },
    })]);
  });

  it.each(['const', 'computed'])('locates a dataset dependency inside the authored <%s> value', (tag) => {
    const source = `<${tag} name="lead" value="{{ &quot;other&quot; + lookup(missing, 'bikes', 'Lead') }}">`;
    const start = source.indexOf('lookup(missing') + 'lookup('.length;
    const result = compileLocal(source);
    expect(result.diagnostics).toEqual([expect.objectContaining({
      code: 'local.dataset.unknown',
      range: { start, end: start + 'missing'.length },
    })]);
  });

  it('locates each unknown dataset reference in a template attribute with multiple interpolations', () => {
    const source = '<number label="&quot; {{ 1 }} {{ &quot;other&quot; + lookup(missing, \'bikes\', \'Lead\') }} '
      + '{{ &quot;other&quot; + lookup(missing, \'bikes\', \'Lead\') }}">';
    const starts = [...source.matchAll(/lookup\(missing/g)].map((match) => match.index + 'lookup('.length);
    const result = compileLocal(source);
    expect(result.diagnostics).toEqual(starts.map((start) => expect.objectContaining({
      code: 'local.dataset.unknown',
      range: { start, end: start + 'missing'.length },
    })));
  });
});

describe('structured data import, typing and rendering', () => {
  const sampleSource = readFileSync('examples/local/structured-samples.reactive.md', 'utf8');

  it('imports literal CSV and JSON snapshots and completes row fields', () => {
    const imported = importLocalDataset('id,value\r\n"A,1",10\r\n"{{bad}}",20', { format: 'csv' });
    const result = compileLocal(imported);
    expect(result.diagnostics).toEqual([]);
    if (!result.ok) throw new Error('Expected valid import');
    expect(result.document.computations?.samples.value).toMatchObject({ rows: [['A,1', 10], ['{{bad}}', 20]] });
    const json = importLocalDataset('[{"id":"A","数值":null},{"数值":2,"id":"B"}]', { format: 'json' });
    expect(compileLocal(json).diagnostics).toEqual([]);
    expect(() => importLocalDataset('id,id\nA,B', { format: 'csv' })).toThrow();
    const cursor = sampleSource.indexOf("item['数值']") + "item['".length;
    expect(completeLocalSource(sampleSource, cursor)).toContainEqual(expect.objectContaining({ label: '数值', detail: 'number' }));
  });

  it('shares typed data across generated views, computations and a JSON round trip', () => {
    const result = compileLocal(sampleSource);
    expect(result.diagnostics).toEqual([]);
    if (!result.ok) throw new Error('Expected valid sample');
    const document = JSON.parse(JSON.stringify(result.document));
    const runtime = createLocalRuntime(document);
    try {
      const render = () => renderToStaticMarkup(<LocalDocumentView document={document} runtime={runtime} />);
      expect(runtime.evaluate("lookup(samples, 'A', '数值')")).toBe('10');
      expect(runtime.evaluate("map(sortBy(kept, item['数值'], 'desc'), item['id'])")).toEqual(['C', 'B']);
      expect(runtime.evaluate('average(values)')).toBe(25);
      expect(runtime.evaluate("summarize(kept, 'id', '数值')")).toMatchObject({ rows: [['B', 1, 20, 20], ['C', 1, 30, 30]] });
      expect(runtime.evaluate("kept[0]['id']")).toBe('B');
      expect(render()).toContain('Mean: 25');
      expect(render()).toContain('>B<');
      expect(runtime.setParameter('threshold', 30)).toEqual([]);
      expect(runtime.evaluate('values')).toEqual([30]);
      expect(render()).toContain('Mean: 30');
      expect(runtime.setParameter('threshold', 31)).toEqual([]);
      expect(runtime.evaluate('kept')).toMatchObject({ fields: [{ name: 'id' }, { name: '数值' }], rows: [] });
      expect(render()).toContain('No valid samples');
    } finally { runtime.dispose(); }
  });

  it('invalidates the schema and locates bad cells', () => {
    const session = createLocalCompileSession();
    try {
      for (const text of [sampleSource, sampleSource.replace('20 |', '22 |'), sampleSource.replace('string,number', 'string,string')]) {
        expect(session.compile(text)).toEqual(compileLocal(text));
      }
      const bad = sampleSource.replace('20 |', 'xx |');
      const issue = compileLocal(bad).diagnostics.find((d) => d.code === 'local.dataset.type')!;
      expect(bad.slice(issue.range.start, issue.range.end)).toContain('xx');
    } finally { session.dispose(); }
  });
});

describe('generated data and dynamic option schemas', () => {
  it('leaves a host chart with a plain rows prop to its own manifest', () => {
    const chart = defineLocalComponent({
      id: 'example/chart', name: 'chart', version: '1.0.0', protocol: 'reactive-md-component/v1',
      form: 'leaf', props: { rows: { kind: 'number', required: true } },
      capabilities: { interactive: false, static: true, ssr: true, offline: true },
    });
    const config = createLocalConfig({ presets: [], components: [chart] });
    expect(compileLocal('<chart rows="3">', { config }).diagnostics).toEqual([]);
  });

  it('preserves shared row keys exactly and rejects or clears unavailable selections', () => {
    const compiled = compileLocal([
      '<external name="labels" type="string-array">',
      '<data-table label="Table" rows="{{ labels }}" key="{{ item }}" bind="picked" initial="ghost">',
      '<column label="Label" value="{{ item }}">',
      '</data-table>',
      '<chart rows="{{ labels }}" key="Label" bind="picked">',
      '<column label="Label" value="{{ item }}">',
      '<column label="Count" value="{{ index + 1 }}">',
      '</chart>',
    ].join('\n'));
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const runtime = createLocalRuntime(compiled.document, { externalValues: { labels: [' A ', 'B'] } });
    try {
      expect(runtime.getParameter('picked')).toBe('');
      expect(runtime.setParameter('picked', 'ghost')).not.toEqual([]);
      expect(runtime.setParameter('picked', ' A ')).toEqual([]);
      const rendered = renderLocalStaticDocument({ document: compiled.document, runtime });
      expect(rendered.ok).toBe(true);
      if (!rendered.ok) return;
      expect(rendered.markup).toContain('<tr class="is-selected"');
      expect(rendered.markup).toContain('class="local-visual-bar is-selected"');
      runtime.setExternalValues({ labels: ['B'] });
      expect(runtime.getParameter('picked')).toBe('');
    } finally { runtime.dispose(); }
  });

  it('accepts multiple bare boolean attributes and typed data-table/chart interactions', () => {
    expect(compileLocal('<input bind="name" label="Name" required disabled>').ok).toBe(true);

    const table = compileLocal([
      '<const name="months" value="{{ range(1, 4) }}">',
      '<data-table label="Months" rows="{{ months }}" key="{{ item }}" searchable sortable page-size="2" bind="picked" initial="2">',
      '<column label="Month" value="{{ item }}">',
      '<column label="Revenue" value="{{ item * 10 }}" format="currency" currency="USD" digits="0">',
      '<column label="Share" value="{{ item / 4 }}" format="percent" locale="de-DE">',
      '</data-table>',
    ].join('\n'));
    expect(table.ok, JSON.stringify(table.diagnostics)).toBe(true);
    if (!table.ok) return;
    expect(table.document.bindings.picked).toMatchObject({ type: 'string', family: 'selection' });
    expect(table.document.initialState.picked).toBe('2');
    const runtime = createLocalRuntime(table.document);
    try {
      const result = renderLocalStaticDocument({ document: table.document, runtime });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.markup).toContain('<span class="local-visual-select-button" aria-hidden="true">○</span>');
        expect(result.markup).toContain('<span class="local-visual-select-button is-selected" aria-hidden="true">●</span>');
      }
    } finally {
      runtime.dispose();
    }

    const chart = compileLocal([
      '<number bind="rate" label="Rate" initial="2">',
      '<chart kind="bar" title="Revenue" rows="{{ range(1, 4) }}" x="Month" y="Revenue">',
      '<column label="Month" value="{{ item }}">',
      '<column label="Revenue" value="{{ item * rate }}" format="currency" currency="EUR">',
      '</chart>',
    ].join('\n'));
    expect(chart.ok, JSON.stringify(chart.diagnostics)).toBe(true);
  });

  it('validates generated chart column references, formats, budgets and bodies', () => {
    expect(codes('<chart rows="{{ range(1, 3) }}" x="Missing" y="Revenue">\n<column label="Month" value="{{ item }}">\n<column label="Revenue" value="{{ item }}">\n</chart>')).toContain('local.chart.column');
    expect(codes('<chart rows="{{ range(1, 3) }}" key="Mont" bind="picked">\n<column label="Month" value="{{ item }}">\n<column label="Revenue" value="{{ item }}">\n</chart>')).toContain('local.selection.key');
    expect(codes('<chart rows="{{ range(1, 3) }}">\n<column label="Month" value="{{ item }}">\n<column label="Month" value="{{ item * 2 }}">\n</chart>')).toContain('local.table.header.duplicate');
    expect(codes('<chart rows="{{ range(1, 3) }}">\n<column label="Month, week" value="{{ item }}">\n<column label="Revenue" value="{{ item }}">\n</chart>')).toContain('local.chart.column');
    expect(codes('<chart rows="{{ range(1, 3) }}" max-rows="5000">\n<column label="Month" value="{{ item }}">\n<column label="Revenue" value="{{ item }}">\n</chart>')).not.toContain('local.budget.data-table.rows');

    expect(codes('<chart rows="{{ range(1, 3) }}">\n<column label="Month" value="{{ item }}">\n<column label="Revenue" value="{{ item }}" format="currency" currency="eur">\n</chart>')).toContain('local.attribute.type');
    expect(codes('<chart rows="{{ range(1, 3) }}">\n<column label="Month" value="{{ item }}">\n<column label="Revenue" value="{{ item }}" format="number" locale="xx-XX">\n</chart>')).toContain('local.attribute.type');
    expect(codes('<chart rows="{{ range(1, 3) }}">\n<column label="Month" value="{{ item }}">\n<column label="Revenue" value="{{ item }}" format="currency" currency="EUR" locale="de-DE">\n</chart>')).toEqual([]);

    const charts = Array.from({ length: 3 }, (_, index) => [
      `<chart rows="{{ range(1, 4) }}" max-rows="1000" title="Chart ${index}">`,
      '<column label="Month" value="{{ item }}">',
      '<column label="Revenue" value="{{ item * 2 }}">',
      '</chart>',
    ].join('\n')).join('\n\n');
    expect(codes(charts)).toContain('local.budget.data-table.rows');
    expect(codes('<chart rows="{{ range(1, 3) }}">\n| Month | Revenue |\n| --- | --- |\n| 1 | 2 |\n</chart>')).toContain('local.structure.children');
    expect(codes('<chart rows="{{ 3 }}">\n<column label="Month" value="{{ item }}">\n</chart>')).toContain('local.data-table.rows');
  });

  it.each([
    ['kind="bar" x="Category" y="Value"', 'Value', "'text'"],
    ['kind="bar" x="Value"', 'Category', 'index + 1'],
    ['kind="scatter" y="Value"', 'Category', 'index + 1'],
    ['kind="pie"', 'Value', "'text'"],
  ])('requires numbers in the numeric columns of a generated chart with %s', (attrs, label, value) => {
    const categoryColumn = '<column label="Category" value="{{ item }}">';
    const valueColumn = `<column label="Value" value="{{ ${value} }}">`;
    const source = [`<chart rows="{{ ['A', 'B'] }}" ${attrs}>`, categoryColumn, valueColumn, '</chart>'].join('\n');
    const result = compileLocal(source);
    expect(result.ok).toBe(false);
    const diagnostic = result.diagnostics.find((item) => item.code === 'local.chart.numeric');
    expect(diagnostic?.message).toContain(`"${label}"`);
    expect(diagnostic && source.slice(diagnostic.range.start, diagnostic.range.end))
      .toBe(label === 'Category' ? categoryColumn : valueColumn);
  });

  it('allows null gaps alongside numbers in generated chart series', () => {
    const result = compileLocal([
      '<external name="labels" type="string-array">',
      '<chart rows="{{ labels }}">',
      '<column label="Label" value="{{ item }}">',
      '<column label="Missing series" value="{{ null }}">',
      '<column label="Partial series" value="{{ index == 0 ? null : index }}">',
      '</chart>',
    ].join('\n'));
    expect(result.diagnostics).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('rejects dynamic option cycles and reconciles available options atomically', () => {
    expect(codes([
      "<computed name=\"available\" value=\"{{ second == 'a' ? ['b'] : ['a'] }}\">",
      '<select bind="first" label="First" options="{{ available }}"></select>',
      '<select bind="second" label="Second" options="{{ [first] }}"></select>',
    ].join('\n'))).toContain('local.dynamic-options');
    expect(codes('<select bind="cycle" label="Cycle" options="{{ [cycle] }}"></select>')).toContain('local.dynamic-options');

    const result = compileLocal([
      '<external name="subjects" type="string-array">',
      '<select bind="subject" label="Subject" initial="Physics" options="{{ subjects }}"></select>',
      '<select bind="nextSubject" label="Next" options="{{ [subject] }}"></select>',
    ].join('\n'));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const runtime = createLocalRuntime(result.document);
    try {
      expect(runtime.getParameter('subject')).toBe('Physics');
      expect(runtime.setExternalValues({ subjects: ['Math', 'Physics'] })).toEqual([]);
      expect(runtime.getParameters()).toEqual({ subject: 'Physics', nextSubject: 'Physics' });
      const states: unknown[] = [];
      runtime.subscribe(() => states.push(runtime.getParameters()));
      expect(runtime.setParameter('subject', 'Other')).not.toEqual([]);
      expect(runtime.setExternalValues({ subjects: ['Math'] })).toEqual([]);
      expect(states).toEqual([{ subject: 'Math', nextSubject: 'Math' }]);
    } finally { runtime.dispose(); }
  });

  it('validates saved dynamic choices, accepts external/computed/empty options and checks shared option bindings', () => {
    const compiled = compileLocal([
      '<external name="subjects" type="string-array">',
      '<select bind="subject" label="Subject" options="{{ subjects }}"></select>',
    ].join('\n'));
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const externalValues = { subjects: ['Math', 'Physics'] };
    const runtime = createLocalRuntime(compiled.document, { externalValues });
    try {
      const file = createLocalStateFile(compiled.document, { subject: 'Physics' });
      expect(resolveLocalState(compiled.document, file, { externalValues }).ok).toBe(true);
      expect(applyLocalState(runtime, file)).toEqual([]);
      expect(runtime.getParameter('subject')).toBe('Physics');
      const invalid = createLocalStateFile(compiled.document, { subject: 'Unavailable' });
      expect(applyLocalState(runtime, invalid)).not.toEqual([]);
      expect(runtime.getParameter('subject')).toBe('Physics');
    } finally { runtime.dispose(); }

    const multi = compileLocal([
      '<external name="subjects" type="string-array">',
      "<const name=\"plans\" value=\"{{ ['basic', 'pro'] }}\">",
      '<select bind="subject" label="Subject" options="{{ subjects }}"></select>',
      '<radio-group bind="plan" label="Plan" options="{{ plans }}"></radio-group>',
      '<multi-select bind="picked" label="Picked" options="{{ subjects }}" max-selected="2"></multi-select>',
    ].join('\n'));
    expect(multi.ok, JSON.stringify(multi.diagnostics)).toBe(true);
    if (!multi.ok) return;
    expect(multi.document.bindings.subject).toMatchObject({ type: 'string', family: 'choice' });
    expect(multi.document.initialState.subject).toBe('');
    expect(multi.document.bindings.picked).toMatchObject({ type: 'array', family: 'multi-select', maxItems: 2 });

    const initialList = compileLocal('<external name="subjects" type="string-array">\n<multi-select bind="picked" label="Picked" initial="math, physics" options="{{ subjects }}">\n</multi-select>');
    expect(initialList.ok).toBe(true);
    if (initialList.ok) {
      expect(initialList.document.initialState.picked).toEqual(['math', 'physics']);
      expect(initialList.document.bindings.picked.maxItems).toBeUndefined();
    }

    expect(codes("<select bind=\"plan\" label=\"Plan\" options=\"{{ ['a'] }}\">\n<option value=\"a\">A</option>\n</select>")).toContain('local.dynamic-options');
    expect(codes('<select bind="plan" label="Plan" options="{{ [1, 2] }}"></select>')).toContain('local.dynamic-options');
    expect(codes('<select bind="plan" label="Plan" options="a,b"></select>')).toContain('local.attribute.interpolation');
    expect(compileLocal('<select bind="plan" label="Plan" options="{{ [] }}"></select>').ok).toBe(true);
    expect(compileLocal('<const name="none" value="{{ [ ] }}">\n<const name="alias" value="{{ none }}">\n<select bind="plan" label="Plan" options="{{ alias }}"></select>').ok).toBe(true);
    expect(codes("<const name=\"a\" value=\"{{ ['x'] }}\">\n<const name=\"b\" value=\"{{ ['x'] }}\">\n<select bind=\"choice\" label=\"One\" options=\"{{ a }}\"></select>\n<choices bind=\"choice\" label=\"Two\" options=\"{{ b }}\"></choices>")).toContain('local.binding.option');
    expect(compileLocal("<const name=\"a\" value=\"{{ ['x'] }}\">\n<select bind=\"choice\" label=\"One\" options=\"{{ a }}\"></select>\n<choices bind=\"choice\" label=\"Two\" options=\"{{a}}\"></choices>").ok).toBe(true);
  });
});
