import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  analyzeLocalSource,
  compileExpression,
  compileLocal,
  createLocalCompileSession,
  createLocalExpressionHost,
  createLocalRuntime,
  createLocalStateFile,
  createShareableHtml,
  localCompileCacheKey,
  localCompileOptionsKey,
  LocalCompileScheduler,
  localWorkerOptionsKey,
  readLocalPrecompiled,
  serializeLocalPrecompiled,
  startLocalCompileWorker,
  type LocalCompileOptions,
  type LocalCompileResponse,
  type LocalCompileResult,
  type LocalCompileWorkerScope,
  type LocalDocument,
  type LocalNode,
  type LocalValue,
  type LocalValueKind,
  type SourceRange,
} from '../src';
import {
  completeLocalSource as completeRaw,
  localQuickFixForDiagnostic,
  localSignatureAt,
  renameLocalBinding,
} from '../src/authoring';
import { createLocalExportPlan } from '../src/export';
import { OFFLINE_IR_PIN } from '../src/precompiled';
import {
  getDefaultLocalConfig,
  LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL,
  LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL_V2,
  LOCAL_EXPRESSION_EXTENSIONS_PROTOCOL,
  LOCAL_SDK_VERSION,
  negotiateLocalDocumentExpressions,
  negotiateLocalExpressionExtensions,
  type LocalDocumentExpressionOffer,
  type LocalDocumentExpressionOfferV2,
  type LocalExpressionExtensionOffer,
  type LocalExpressionFunction,
} from '../src/sdk';
import {
  LocalExpressionError,
  RESERVED_NAMES,
  expressionValue,
  interpolate,
} from '../src/local/evaluation/expression/compile';
import {
  formatCurrency,
  formatNumber,
  formatPercent,
  formatScientific,
} from '../src/local/evaluation/expression/formatting';
import { scanDocumentCall } from '../src/local/evaluation/expression/document-call';
import { portableCompileOptions } from '../src/local/configuration/portable-options';
import { validAuthorFunctions } from '../src/local/source/author-functions';
import { analyzeResult, snapshotCompileOptions } from '../src/compiler/transport/worker-job';
import type { LocalCompileWorkerResponse } from '../src/compiler/transport/worker';
import { FakeWorker, negotiatedResponse, okResult } from './fixtures/compile-worker';
import p4Fixture from './fixtures/p4-document-expressions.json';
import legacyFn from './fixtures/pre-rename-expression-v1.json';
import legacyFnV2 from './fixtures/pre-rename-expression-v2.json';

function evaluate(source: string, env: Record<string, LocalValue> = {}): LocalValue {
  return compileExpression(source).evaluate(env);
}

function infer(source: string, env: Record<string, LocalValueKind> = {}): LocalValueKind {
  return compileExpression(source).inferType(env);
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

function compile(source: string): LocalDocument {
  const result = compileLocal(source);
  if (!result.ok) {
    throw new Error(result.diagnostics.map((d) => `${d.code}: ${d.message}`).join('\n'));
  }
  return result.document;
}

function compileClean(source: string): LocalDocument {
  const result = compileLocal(source);
  expect(result.diagnostics).toEqual([]);
  if (!result.ok) throw new Error('Document did not compile.');
  return result.document;
}

function diagnosticsOf(source: string) {
  return compileLocal(source).diagnostics;
}

function codesOf(source: string): string[] {
  return diagnosticsOf(source).map((d) => d.code);
}

function allNodes(nodes: LocalNode[]): LocalNode[] {
  return nodes.flatMap((node) => [node, ...allNodes(node.children ?? [])]);
}

function findComponent(document: LocalDocument, name: string, index = 0): LocalNode {
  const match = allNodes(document.nodes).filter((node) => node.type === 'component' && node.name === name)[index];
  if (!match) throw new Error(`Missing <${name}> #${index}`);
  return match;
}

function findByName(document: LocalDocument, name: string, index = 0): LocalNode {
  const matches = allNodes(document.nodes).filter((node) => node.name === name);
  if (!matches[index]) throw new Error(`Missing <${name}> at index ${index}`);
  return matches[index];
}

// ---------------------------------------------------------------------------
// Core expression parser, evaluator & interpolation
// ---------------------------------------------------------------------------

describe('expression parser and evaluator', () => {
  it('follows precedence and associativity', () => {
    expect(evaluate('1 + 2 * 3 - 4 / 2 + -3 + +4')).toBe(6);
    expect(evaluate('2 * 3 % 4')).toBe(2);
    expect(evaluate('false ? 1 : true ? 2 : 3')).toBe(2);
    expect(evaluate('!(1 < 2) || 2 == 2 && true')).toBe(true);
    expect(evaluate('pow(2, 3) + pi')).toBeCloseTo(8 + Math.PI);
    expect(evaluate('e')).toBeCloseTo(Math.E);
  });

  it('requires compatible static types', () => {
    expect(infer("'a' + 'b'")).toBe('string');
    expect(infer('1 + 2')).toBe('number');
    expect(infer('1 < 2')).toBe('boolean');
    expect(infer("true ? 'x' : null")).toBe('string');
    expect(infer('null')).toBe('null');

    expect(failure(() => infer("'1' + 2")).code).toBe('expression-type');
    expect(failure(() => infer("'2' < 2")).code).toBe('expression-type');
    expect(failure(() => infer('1 && true')).code).toBe('expression-type');
    expect(failure(() => infer('!1')).code).toBe('expression-type');
    expect(failure(() => infer("true ? 1 : 'x'")).code).toBe('expression-type');
    expect(failure(() => infer("1 == '1'")).code).toBe('expression-type');
  });

  it('collects dependencies in source order and checks them at inference time', () => {
    const expression = compileExpression('a + b * 2 + a');
    expect(expression.dependencies).toEqual(['a', 'b']);
    expect(expression.inferType({ a: 'number', b: 'number' })).toBe('number');
    expect(failure(() => expression.inferType({ a: 'number' })).code).toBe('expression-unknown-name');
    expect(failure(() => expression.evaluate({ a: 1 })).code).toBe('expression-unknown-name');
    expect(compileExpression('true ? a : b').dependencies).toEqual(['a', 'b']);
  });

  it('short-circuits logical and conditional branches', () => {
    expect(evaluate('false && (1 / 0 > 0)')).toBe(false);
    expect(evaluate('true || (1 / 0 > 0)')).toBe(true);
    expect(evaluate('true ? 1 : 1 / 0')).toBe(1);
    expect(evaluate('false ? 1 / 0 : 2')).toBe(2);
  });

  it('coalesces null while passing falsy values through', () => {
    expect(evaluate('0 ?? 5')).toBe(0);
    expect(evaluate('false ?? true')).toBe(false);
    expect(evaluate("'' ?? 'x'")).toBe('');
    expect(evaluate("null ?? 'x'")).toBe('x');
    expect(evaluate('null ?? 0')).toBe(0);
    expect(evaluate('null ?? false')).toBe(false);
  });

  it('orders nullish coalescing between logical OR and the conditional', () => {
    expect(evaluate('null ?? null ?? 3')).toBe(3);
    expect(evaluate("true ?? false ? 'a' : 'b'")).toBe('a');
    expect(evaluate('true || false ?? false')).toBe(true);
  });

  it('skips the nullish right operand and collects both dependencies', () => {
    expect(evaluate("'x' ?? 1 / 0")).toBe('x');
    expect(evaluate("'x' ?? n / 0", { n: 1 })).toBe('x');
    expect(failure(() => evaluate('null ?? 1 / 0')).code).toBe('expression-divide-by-zero');
    expect(failure(() => evaluate('(1 / 0) ?? 2')).code).toBe('expression-divide-by-zero');
    expect(compileExpression('a ?? b').dependencies).toEqual(['a', 'b']);
    expect(interpolate("{{ maybe ?? 'none' }}", { maybe: null })).toBe('none');
    expect(interpolate("{{ maybe ?? 'none' }}", { maybe: 'picked' })).toBe('picked');
  });

  it('infers nullish operand types', () => {
    expect(infer("null ?? 'x'")).toBe('string');
    expect(infer('1 ?? 2')).toBe('number');
    expect(infer('null ?? null')).toBe('null');
    expect(infer('null ?? [1,2]')).toBe('number-array');
    expect(infer('subjects ?? []', { subjects: 'array' })).toBe('array');
    expect(failure(() => infer("'a' ?? 1")).code).toBe('expression-type');
  });

  it('reports runtime type, domain and numeric errors', () => {
    expect(failure(() => evaluate('n / 0', { n: 1 })).code).toBe('expression-divide-by-zero');
    expect(failure(() => evaluate('n % 0', { n: 1 })).code).toBe('expression-divide-by-zero');
    expect(failure(() => evaluate('sqrt(-1)')).code).toBe('expression-domain');
    expect(failure(() => evaluate('log(0)')).code).toBe('expression-domain');
    expect(failure(() => evaluate('asin(2)')).code).toBe('expression-domain');
    expect(failure(() => evaluate('exp(1000)')).code).toBe('expression-number');
    expect(failure(() => evaluate('clamp(1, 5, 2)')).code).toBe('expression-domain');
    expect(failure(() => evaluate('a + 1', { a: '1' })).code).toBe('expression-type');
    expect(failure(() => evaluate('a', { a: Number.NaN })).code).toBe('expression-value');
    expect(infer('1 / 0')).toBe('number');
    expect(infer('sqrt(-1)')).toBe('number');
  });

  it('implements the built-in functions', () => {
    expect(evaluate('min(3, 1, 2)')).toBe(1);
    expect(evaluate('max(3, 1, 2)')).toBe(3);
    expect(evaluate('round(2.5)')).toBe(3);
    expect(evaluate('round(-2.5)')).toBe(-2);
    expect(evaluate('floor(-1.2)')).toBe(-2);
    expect(evaluate('ceil(-1.2)')).toBe(-1);
    expect(evaluate('clamp(5, 0, 3)')).toBe(3);
    expect(evaluate("contains('abcd', 'bc')")).toBe(true);
    expect(evaluate("contains(done, 'item-2')", { done: ['item-1', 'item-2'] })).toBe(true);
    expect(evaluate("contains(done, 'item-3')", { done: ['item-1'] })).toBe(false);
    expect(evaluate("len('😀a')")).toBe(2);
    expect(evaluate('len(done)', { done: ['a', 'b'] })).toBe(2);
    expect(evaluate('log(e)')).toBeCloseTo(1);

    expect(infer('len(done)', { done: 'array' })).toBe('number');
    expect(infer("contains(done, 'x')", { done: 'array' })).toBe('boolean');
    expect(failure(() => infer('len(1)')).code).toBe('expression-type');
    expect(failure(() => infer('contains(done, 1)', { done: 'array' })).code).toBe('expression-type');
    expect(failure(() => infer('pow(1)')).code).toBe('expression-arity');
    expect(failure(() => infer('missing(1)')).code).toBe('expression-unknown-function');
  });

  it('implements ifBlank', () => {
    expect(evaluate("ifBlank('  River  ', 'unknown')")).toBe('River');
    expect(evaluate("ifBlank('   ', 'unknown')")).toBe('unknown');
    expect(evaluate("ifBlank('', 'unknown')")).toBe('unknown');
    expect(evaluate("ifBlank('\u3000\t', 'unknown')")).toBe('unknown');
    expect(evaluate("ifBlank('', '  fallback  ')")).toBe('  fallback  ');
    expect(evaluate("ifBlank('x', 'fallback')")).toBe('x');
    expect(evaluate("ifBlank(name, 'anonymous')", { name: '  Ada ' })).toBe('Ada');
    expect(infer("ifBlank(name, 'anonymous')", { name: 'string' })).toBe('string');

    expect(failure(() => compileExpression("ifBlank('a')")).code).toBe('expression-arity');
    expect(failure(() => compileExpression("ifBlank('a', 'b', 'c')")).code).toBe('expression-arity');
    expect(failure(() => infer("ifBlank(null, 'x')")).code).toBe('expression-type');
    expect(failure(() => infer("ifBlank('a', 1)")).code).toBe('expression-type');
    expect(failure(() => evaluate("ifBlank(null, 'x')")).code).toBe('expression-type');
    expect(failure(() => evaluate("ifBlank('a', 1)")).code).toBe('expression-type');

    expect(RESERVED_NAMES.has('ifBlank')).toBe(false);
    expect(evaluate('ifBlank + 1', { ifBlank: 1 })).toBe(2);
    expect(infer('ifBlank + 1', { ifBlank: 'number' })).toBe('number');
  });

  it('handles string escapes and code-point comparison', () => {
    expect(evaluate('"line\\n\\t\\"quoted\\" \\\\"')).toBe('line\n\t"quoted" \\');
    expect(evaluate("'a\\'b'")).toBe("a'b");
    expect(evaluate("'A' < 'a'")).toBe(true);
    expect(evaluate("'10' < '9'")).toBe(true);
    expect(failure(() => compileExpression("'a\\qb'")).code).toBe('expression-string');
    expect(failure(() => compileExpression("'a")).code).toBe('expression-string');
  });

  it('compares arrays structurally and allows null equality', () => {
    const env = { a: ['x', 'y'], b: ['x', 'y'], c: ['x'] };
    expect(evaluate('a == b', env)).toBe(true);
    expect(evaluate('a != c', env)).toBe(true);
    expect(evaluate('null == null')).toBe(true);
    expect(infer('null == null')).toBe('boolean');
  });

  it('rejects forbidden names and enforces budgets', () => {
    expect(failure(() => compileExpression('__proto__')).code).toBe('expression-forbidden-name');
    expect(failure(() => compileExpression('constructor')).code).toBe('expression-forbidden-name');
    expect(failure(() => compileExpression('len')).code).toBe('expression-syntax');
    expect(failure(() => compileExpression('1 = 2')).code).toBe('expression-assignment');
    expect(failure(() => compileExpression('a.b')).code).toBe('expression-property');
    expect(failure(() => compileExpression('1 & 2')).code).toBe('expression-syntax');
    expect(failure(() => compileExpression('')).code).toBe('expression-empty');
    expect(failure(() => compileExpression('1'.repeat(4001))).code).toBe('expression-budget');
    expect(failure(() => compileExpression(`${'('.repeat(120)}1${')'.repeat(120)}`)).code).toBe('expression-budget');
    expect(failure(() => compileExpression(Array.from({ length: 250 }, () => '1').join('+'))).code).toBe('expression-budget');
    const syntax = failure(() => compileExpression('1 + @'));
    expect(syntax.code).toBe('expression-syntax');
    expect(syntax.offset).toBe(4);
  });

  it('reserves binding and built-in names', () => {
    for (const name of ['x', 'y', 'pi', 'e', 'true', 'false', 'null', 'len', 'contains', 'clamp']) {
      expect(RESERVED_NAMES.has(name)).toBe(true);
    }
    expect(RESERVED_NAMES.has('people')).toBe(false);
  });

  it('freezes cached expression dependencies and evicts least-recently-used entries', () => {
    const expr = compileExpression('lru_a + lru_b');
    expect(Object.isFrozen(expr)).toBe(true);
    expect(Object.isFrozen(expr.dependencies)).toBe(true);
    expect(() => { expr.dependencies.push('injected'); }).toThrow(TypeError);

    const first = compileExpression('lru_0 + 1');
    const second = compileExpression('lru_1 + 1');
    for (let i = 2; i < 500; i += 1) {
      compileExpression(`lru_${i} + 1`);
    }
    // Touch lru_0 so lru_1 becomes least-recently-used.
    expect(compileExpression('lru_0 + 1')).toBe(first);
    compileExpression('lru_new + 1');
    expect(compileExpression('lru_0 + 1')).toBe(first);
    expect(compileExpression('lru_1 + 1')).not.toBe(second);
  });
});

describe('interpolation', () => {
  const env = { people: 3, annual: true, done: ['item-1'], empty: null, name: 'Ada' };

  it('renders scalars in mixed text', () => {
    expect(interpolate('人数：{{ people }}，年度：{{ annual }}。', env)).toBe('人数：3，年度：true。');
    expect(interpolate('{{ people * 2 }} 元', env)).toBe('6 元');
    expect(interpolate('{{ empty }}', env)).toBe('');
    expect(interpolate('{{ name }} / {{ len(done) }} 项', env)).toBe('Ada / 1 项');
    expect(interpolate('普通文本', env)).toBe('普通文本');
    expect(interpolate('{{ "a}}b" }}', env)).toBe('a}}b');
  });

  it('rejects arrays in text output', () => {
    expect(failure(() => interpolate('{{ done }}', env)).code).toBe('expression-type');
  });

  it('preserves the type of a whole interpolation', () => {
    expect(expressionValue('{{ people * 2 }}', env)).toBe(6);
    expect(expressionValue(' {{ people * 2 }} ', env)).toBe(6);
    expect(expressionValue('{{ annual }}', env)).toBe(true);
    expect(expressionValue('{{ empty }}', env)).toBe(null);
    expect(expressionValue('{{ done }}', env)).toEqual(['item-1']);
    expect(expressionValue('{{ name }} 先生', env)).toBe('Ada 先生');
    expect(expressionValue('no interpolation', env)).toBe('no interpolation');
  });

  it('reports template and expression offsets', () => {
    const missing = failure(() => interpolate('x {{ missing }}', {}));
    expect(missing.code).toBe('expression-unknown-name');
    expect(missing.offset).toBe(5);
    expect(failure(() => interpolate('x {{ 1 +', {})).code).toBe('expression-interpolation');
    expect(failure(() => interpolate('{{  }}', {})).code).toBe('expression-empty');
    expect(failure(() => interpolate('{{ {{ people }} }}', env)).code).toBe('expression-interpolation');
  });
});

// ---------------------------------------------------------------------------
// Variable/function name coexistence & P0 built-in functions
// ---------------------------------------------------------------------------

describe('expression names shared by variables and functions', () => {
  const NEW_FUNCTION_NAMES = [
    'number', 'string', 'range', 'join', 'split', 'dateAdd', 'formatDate', 'filter', 'map', 'sortBy',
  ] as const;

  const COEXISTENCE: Array<{
    name: (typeof NEW_FUNCTION_NAMES)[number];
    source: string;
    values: Record<string, LocalValue>;
    kinds: Record<string, LocalValueKind>;
    result: LocalValue;
    resultKind: LocalValueKind;
  }> = [
    { name: 'number', source: "number + number('2')", values: { number: 1 }, kinds: { number: 'number' }, result: 3, resultKind: 'number' },
    { name: 'string', source: 'string + string(3)', values: { string: 'a' }, kinds: { string: 'string' }, result: 'a3', resultKind: 'string' },
    { name: 'range', source: 'range[0] + range(1, 3)[0]', values: { range: [4, 5] }, kinds: { range: 'number-array' }, result: 5, resultKind: 'number' },
    { name: 'join', source: "join + join(a, '-')", values: { join: 'p', a: ['q', 'r'] }, kinds: { join: 'string', a: 'array' }, result: 'pq-r', resultKind: 'string' },
    { name: 'split', source: "split + split('a,b', ',')[0]", values: { split: 'p' }, kinds: { split: 'string' }, result: 'pa', resultKind: 'string' },
    { name: 'dateAdd', source: "dateAdd + dateAdd('2026-01-01', 1)", values: { dateAdd: 'due:' }, kinds: { dateAdd: 'string' }, result: 'due:2026-01-02', resultKind: 'string' },
    { name: 'formatDate', source: "formatDate + formatDate('2026-02-02')", values: { formatDate: 'on ' }, kinds: { formatDate: 'string' }, result: 'on Feb 2, 2026', resultKind: 'string' },
    { name: 'filter', source: 'filter + filter(values, item == 2)[0]', values: { filter: 10, values: [1, 2, 3] }, kinds: { filter: 'number', values: 'number-array' }, result: 12, resultKind: 'number' },
    { name: 'map', source: 'map + map(values, item * 2)[0]', values: { map: 1, values: [1, 2] }, kinds: { map: 'number', values: 'number-array' }, result: 3, resultKind: 'number' },
    { name: 'sortBy', source: "sortBy + sortBy(values, item, 'desc')[1]", values: { sortBy: 5, values: [1, 3, 2] }, kinds: { sortBy: 'number', values: 'number-array' }, result: 7, resultKind: 'number' },
  ];

  it('reads a bare new function name as a variable beside a call', () => {
    for (const name of NEW_FUNCTION_NAMES) expect(RESERVED_NAMES.has(name)).toBe(false);
    for (const sample of COEXISTENCE) {
      const compiled = compileExpression(sample.source);
      expect(compiled.dependencies).toContain(sample.name);
      expect(compiled.evaluate(sample.values)).toEqual(sample.result);
      expect(compiled.inferType(sample.kinds)).toBe(sample.resultKind);
    }
  });

  it('does not record the function name as a dependency of a call', () => {
    expect(compileExpression("number('2')").dependencies).toEqual([]);
    expect(compileExpression("len(split('a,b', ','))").dependencies).toEqual([]);
    expect(evaluate("len(split('a,b', ','))")).toBe(2);
    expect(compileExpression('filter(values, item > 0)').dependencies).toEqual(['values']);
    expect(compileExpression('map(values, item + offset)').dependencies).toEqual(['values', 'offset']);
    expect(compileExpression("sortBy(values, len(item), 'desc')").dependencies).toEqual(['values']);
  });

  it('reports a missing variable rather than a syntax error for a bare new name', () => {
    expect(failure(() => evaluate('number')).code).toBe('expression-unknown-name');
    expect(failure(() => evaluate('range[0]')).code).toBe('expression-unknown-name');
  });

  it('compiles controls bound to new function names and renders both uses', () => {
    const document = compileClean([
      '<number bind="number" label="N" initial="2">',
      '<number bind="dateAdd" label="D" initial="3">',
      '',
      'Sum: {{ number + dateAdd }}',
      "Parsed: {{ number + number('2') }}",
      'Bare: {{ dateAdd }}',
      "Shifted: {{ dateAdd('2026-01-01', 1) }}",
    ].join('\n'));
    expect(Object.keys(document.bindings).sort()).toEqual(['dateAdd', 'number']);
    expect(document.initialState).toEqual({ dateAdd: 3, number: 2 });

    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.text('Sum: {{ number + dateAdd }}')).toBe('Sum: 5');
      expect(runtime.text("Parsed: {{ number + number('2') }}")).toBe('Parsed: 4');
      expect(runtime.text('Bare: {{ dateAdd }}')).toBe('Bare: 3');
      expect(runtime.text("Shifted: {{ dateAdd('2026-01-01', 1) }}")).toBe('Shifted: 2026-01-02');
    } finally { runtime.dispose(); }
  });

  it('compiles a declaration named range beside bare and called uses', () => {
    const document = compileClean([
      '<const name="range" value="{{ 2 }}">',
      '<computed name="values" value="{{ range(1, 3) }}">',
      '',
      'Base: {{ range }}',
      'Count: {{ len(range(1, 3)) }}',
      'Sum: {{ sum(values) }}',
    ].join('\n'));

    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.text('Base: {{ range }}')).toBe('Base: 2');
      expect(runtime.text('Count: {{ len(range(1, 3)) }}')).toBe('Count: 2');
      expect(runtime.evaluate('values')).toEqual([1, 2]);
      expect(runtime.text('Sum: {{ sum(values) }}')).toBe('Sum: 3');
    } finally { runtime.dispose(); }
  });

  it('keeps a bound number named number usable in arithmetic and calls', () => {
    const document = compileClean([
      '<number bind="number" label="Number" initial="2">',
      '',
      'Triple: {{ number * 3 }}',
      "Mixed: {{ number + number('2') }}",
    ].join('\n'));

    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.text('Triple: {{ number * 3 }}')).toBe('Triple: 6');
      expect(runtime.text("Mixed: {{ number + number('2') }}")).toBe('Mixed: 4');
      expect(runtime.set(findComponent(document, 'number'), 5)).toEqual([]);
      expect(runtime.text('Triple: {{ number * 3 }}')).toBe('Triple: 15');
      expect(runtime.text("Mixed: {{ number + number('2') }}")).toBe('Mixed: 7');
    } finally { runtime.dispose(); }
  });

  it('keeps the older function names reserved and call-only', () => {
    expect(codesOf('<number bind="sum" label="S" initial="1">')).toContain('local.binding.reserved');
    expect(codesOf('<const name="sum" value="{{ 1 }}">')).toContain('local.computation.reserved');

    const bare = compileLocal('{{ sum }}');
    expect(bare.diagnostics.map((d) => d.code)).toContain('local.expression.expression-syntax');
    expect(bare.diagnostics.some((d) => d.message.includes('must be called with parentheses'))).toBe(true);

    const document = compile('{{ sum([1, 2]) }}');
    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.text('{{ sum([1, 2]) }}')).toBe('3');
    } finally { runtime.dispose(); }
  });
});

describe('P0 conversion and collection functions', () => {
  it('keeps the new function names callable without reserving them', () => {
    for (const name of ['number', 'string', 'join', 'split', 'range', 'dateAdd', 'formatDate']) {
      expect(RESERVED_NAMES.has(name)).toBe(false);
    }
    for (const name of ['sum', 'formatNumber', 'dateDiff', 'trim']) {
      expect(RESERVED_NAMES.has(name)).toBe(true);
    }
    for (const source of [
      'number()', 'string()', 'join()', "split('a')", 'range(1)',
      "dateAdd('2026-01-01')", 'formatDate()', "split('a', ',', ',')",
    ]) {
      expect(failure(() => compileExpression(source)).code).toBe('expression-arity');
    }
  });

  it('parses numbers strictly from decimal text', () => {
    expect(evaluate("number('12.5')")).toBe(12.5);
    expect(evaluate("number(' -1e3 ')")).toBe(-1000);
    expect(evaluate("number('+2')")).toBe(2);
    expect(evaluate("number('.5')")).toBe(0.5);
    expect(evaluate("number('1.')")).toBe(1);
    expect(infer("number('1')")).toBe('number');
    expect(infer('number(n)', { n: 'string' })).toBe('number');
    expect(failure(() => infer('number(n)', { n: 'number' })).code).toBe('expression-type');

    for (const text of ['', '   ', '1,000', '0x10', 'Infinity', 'NaN', '1e999']) {
      expect(failure(() => evaluate(`number('${text}')`)).code).toBe('expression-domain');
    }
    expect(failure(() => evaluate('number(1)')).code).toBe('expression-type');
    expect(failure(() => evaluate('number(null)')).code).toBe('expression-type');
  });

  it('converts scalars to text', () => {
    expect(evaluate("string('x')")).toBe('x');
    expect(evaluate('string(12.5)')).toBe('12.5');
    expect(evaluate('string(true)')).toBe('true');
    expect(evaluate('string(null)')).toBe('');
    expect(infer('string(1)')).toBe('string');
    expect(infer('string(true)')).toBe('string');
    expect(infer('string(null)')).toBe('string');
    expect(failure(() => infer('string(a)', { a: 'array' })).code).toBe('expression-type');
    expect(failure(() => evaluate('string(a)', { a: ['x'] })).code).toBe('expression-type');
  });

  it('joins string and numeric arrays', () => {
    expect(evaluate("join(['a', 'b'], '-')")).toBe('a-b');
    expect(evaluate("join(['a', 'b'])")).toBe('a,b');
    expect(evaluate("join([1, 2, 3], ' / ')")).toBe('1 / 2 / 3');
    expect(evaluate("join([], '-')")).toBe('');
    expect(evaluate("join([1, -0], ',')")).toBe('1,0');
    expect(infer("join(a, '-')", { a: 'array' })).toBe('string');
    expect(infer("join(a, '-')", { a: 'number-array' })).toBe('string');
    expect(failure(() => infer("join(a, '-')", { a: 'string' })).code).toBe('expression-type');
    expect(failure(() => evaluate("join(1, '-')")).code).toBe('expression-type');
    expect(failure(() => evaluate("join(['a'], 1)")).code).toBe('expression-type');

    const values = Array.from({ length: 9999 }, () => '0123456789');
    expect(failure(() => evaluate("join(a, 'x')", { a: values })).code).toBe('expression-budget');
  });

  it('splits by literal separators or code points', () => {
    expect(evaluate("split('a,b,c', ',')")).toEqual(['a', 'b', 'c']);
    expect(evaluate("split('a,', ',')")).toEqual(['a', '']);
    expect(evaluate("split('', ',')")).toEqual(['']);
    expect(evaluate("split('abc', 'x')")).toEqual(['abc']);
    expect(evaluate("split('ab', '')")).toEqual(['a', 'b']);
    expect(evaluate("split('😀a', '')")).toEqual(['😀', 'a']);
    expect(infer("split('a', ',')")).toBe('array');
    expect(infer("split('a', ',')[0]")).toBe('string');
    expect(infer("len(split('a', ','))")).toBe('number');
    expect(failure(() => evaluate("split(1, ',')")).code).toBe('expression-type');
    expect(failure(() => evaluate("split('a', 1)")).code).toBe('expression-type');
    expect(failure(() => evaluate('split(a, ",")', { a: ','.repeat(10_000) })).code).toBe('expression-budget');
  });

  it('generates bounded numeric ranges', () => {
    expect(evaluate('range(1, 4)')).toEqual([1, 2, 3]);
    expect(evaluate('range(0, 1, 0.25)')).toEqual([0, 0.25, 0.5, 0.75]);
    expect(evaluate('range(3, 0, -1)')).toEqual([3, 2, 1]);
    expect(evaluate('range(0, 0)')).toEqual([]);
    expect(evaluate('range(0, 5, -1)')).toEqual([]);
    expect(evaluate('range(-1, 1, 2)')).toEqual([-1]);
    expect(evaluate('range(0, 0.3, 0.1)')).toHaveLength(3);
    const tenths = evaluate('range(0, 1, 0.1)') as number[];
    expect(tenths).toHaveLength(10);
    expect(tenths[0]).toBe(0);
    expect(tenths[9] < 1).toBe(true);
    expect(infer('range(1, 4)')).toBe('number-array');
    expect(evaluate('sum(range(1, 4))')).toBe(6);
    expect(evaluate('len(range(1, 4))')).toBe(3);
    expect(infer('range(1, 4)[0]')).toBe('number');
    expect(failure(() => evaluate("range(0, '1')")).code).toBe('expression-type');
    expect(failure(() => evaluate("range(0, 1, '1')")).code).toBe('expression-type');
    expect(failure(() => evaluate('range(0, 5, 0)')).code).toBe('expression-domain');
    expect(failure(() => evaluate('range(0, 10001)')).code).toBe('expression-budget');
  });

  it('rounds to a requested number of decimals', () => {
    expect(evaluate('round(2.5)')).toBe(3);
    expect(evaluate('round(-2.5)')).toBe(-2);
    expect(evaluate('round(2.5, 0)')).toBe(3);
    expect(evaluate('round(-2.5, 0)')).toBe(-2);
    expect(evaluate('round(1.2345, 2)')).toBe(1.23);
    expect(evaluate('round(-1.2345, 2)')).toBe(-1.23);
    expect(evaluate('round(1234.567, 1)')).toBe(1234.6);
    expect(evaluate('round(1e21, 2)')).toBe(1e21);
    expect(evaluate('round(1e308, 2)')).toBe(1e308);
    expect(infer('round(1.2, 2)')).toBe('number');
    expect(failure(() => evaluate('round(1.2, -1)')).code).toBe('expression-domain');
    expect(failure(() => evaluate('round(1.2, 1.5)')).code).toBe('expression-domain');
    expect(failure(() => evaluate('round(1.2, 21)')).code).toBe('expression-domain');
    expect(failure(() => evaluate("round(1.2, '2')")).code).toBe('expression-type');
    expect(failure(() => compileExpression('round(1, 2, 3)')).code).toBe('expression-arity');
  });

  it('adds calendar days and units', () => {
    expect(evaluate("dateAdd('2026-01-30', 3)")).toBe('2026-02-02');
    expect(evaluate("dateAdd('2026-01-01', -1)")).toBe('2025-12-31');
    expect(evaluate("dateAdd('2024-02-28', 1)")).toBe('2024-02-29');
    expect(evaluate("dateAdd('2026-01-01', 36, 'hours')")).toBe('2026-01-02');
    expect(evaluate("dateAdd('2026-01-01', 12, 'hours')")).toBe('2026-01-01');
    expect(evaluate("dateAdd('2026-01-01', 1.5, 'days')")).toBe('2026-01-02');
    expect(infer("dateAdd('2026-01-01', 1)")).toBe('string');
    expect(failure(() => evaluate("dateAdd('2026-02-30', 1)")).code).toBe('expression-domain');
    expect(failure(() => evaluate("dateAdd('', 1)")).code).toBe('expression-domain');
    expect(failure(() => evaluate("dateAdd('2026-01-01', 1, 'weeks')")).code).toBe('expression-domain');
    expect(failure(() => evaluate("dateAdd('9999-12-31', 1)")).code).toBe('expression-domain');
    expect(failure(() => evaluate("dateAdd('0001-01-01', -1)")).code).toBe('expression-domain');
    expect(failure(() => evaluate("dateAdd('2026-01-01', '1')")).code).toBe('expression-type');
  });

  it('formats calendar dates with explicit locales', () => {
    expect(evaluate("formatDate('2026-02-02')")).toBe('Feb 2, 2026');
    expect(evaluate("formatDate('2026-02-02', 'en-US')")).toBe('Feb 2, 2026');
    expect(evaluate("formatDate('2026-02-02', 'zh-CN')")).toBe('2026年2月2日');
    expect(infer("formatDate('2026-02-02')")).toBe('string');
    expect(failure(() => evaluate("formatDate('2026-02-30')")).code).toBe('expression-domain');
    expect(failure(() => evaluate("formatDate('2026-02-02', 'xx-XX')")).code).toBe('expression-domain');
    expect(failure(() => evaluate('formatDate(2026)')).code).toBe('expression-type');
  });

  it('feeds ranges, joins and converted values into documents', () => {
    const source = [
      '<const name="months" value="{{ range(1, 4) }}">',
      '<computed name="labels" value="{{ join(months, \' / \') }}">',
      '<data-table label="Months" rows="{{ months }}" key="{{ item }}">',
      '<column label="Month" value="{{ item }}">',
      '</data-table>',
      '',
      'Labels: {{ labels }}',
      "Next: {{ dateAdd('2026-01-30', 3) }}",
      "Parsed: {{ number('12.5') * 2 }}",
      "Parts: {{ len(split('a,b,c', ',')) }}",
      "Rounded: {{ round(number('12.346'), 2) }}",
    ].join('\n');
    const result = compileLocal(source);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    if (!result.ok) return;
    const runtime = createLocalRuntime(result.document);
    try {
      expect(runtime.text('{{ labels }}')).toBe('1 / 2 / 3');
      expect(runtime.text("{{ dateAdd('2026-01-30', 3) }}")).toBe('2026-02-02');
      expect(runtime.text("{{ number('12.5') * 2 }}")).toBe('25');
      expect(runtime.text("{{ len(split('a,b,c', ',')) }}")).toBe('3');
      expect(runtime.text("{{ round(number('12.346'), 2) }}")).toBe('12.35');
      expect(runtime.text('{{ sum(months) }}')).toBe('6');
    } finally { runtime.dispose(); }
  });
});

// ---------------------------------------------------------------------------
// Formatting, string & date built-ins
// ---------------------------------------------------------------------------

describe('formatting, string and date built-ins', () => {
  it('reserves the formatting, string and date function names', () => {
    for (const name of [
      'formatNumber', 'formatPercent', 'formatScientific', 'formatCurrency',
      'trim', 'lower', 'upper', 'startsWith', 'endsWith', 'replace', 'slice',
      'dateCompare', 'dateDiff',
    ]) {
      expect(RESERVED_NAMES.has(name)).toBe(true);
    }
  });

  it('formats fixed decimals with grouping, digits and explicit locales', () => {
    expect(evaluate('formatNumber(1234.567)')).toBe('1,234.57');
    expect(evaluate('formatNumber(1234.567, 0)')).toBe('1,235');
    expect(evaluate('formatNumber(-1234.567, 2)')).toBe('-1,234.57');
    expect(evaluate("formatNumber(1234.567, 2, 'en-US', false)")).toBe('1234.57');
    expect(evaluate("formatNumber(1234.5, 1, 'de-DE')")).toBe('1.234,5');
    expect(evaluate("formatNumber(1234.5, 1, 'ja-JP')")).toBe('1,234.5');
    expect(evaluate("formatNumber(1234.5, 1, 'zh-CN')")).toBe('1,234.5');
    expect(evaluate("formatNumber(0.5, 1, 'fr-FR')")).toBe('0,5');
    expect(infer('formatNumber(n)', { n: 'number' })).toBe('string');
    expect(infer('formatNumber(n)', { n: 'null' })).toBe('string');
  });

  it('rounds half away from zero like the explicit halfExpand option', () => {
    expect(evaluate('formatNumber(2.5, 0)')).toBe('3');
    expect(evaluate('formatNumber(-2.5, 0)')).toBe('-3');
    expect(evaluate('formatNumber(1.25, 1)')).toBe('1.3');
    expect(evaluate('formatNumber(-1.25, 1)')).toBe('-1.3');
    expect(evaluate('formatNumber(1.005, 2)')).toBe('1.01');
    expect(evaluate('formatNumber(-1.005, 2)')).toBe('-1.01');
  });

  it('renders positive zero for both signed zeros and rounded-to-zero values', () => {
    expect(evaluate('formatNumber(0)')).toBe('0.00');
    expect(evaluate('formatNumber(-0)')).toBe('0.00');
    expect(evaluate('formatNumber(-0.001, 2)')).toBe('0.00');
    expect(evaluate('formatPercent(-0)')).toBe('0%');
    expect(evaluate('formatPercent(-0.00001)')).toBe('0%');
    expect(evaluate('formatScientific(-0)')).toBe('0.00E0');
    expect(evaluate('formatCurrency(-0)')).toBe('$0.00');
    expect(evaluate('formatCurrency(-0.001)')).toBe('$0.00');
  });

  it('decides the zero sign from the decimal rounding result near the midpoint', () => {
    expect(formatNumber(-0.4 * 10 ** -4, 4)).toBe('0.0000');
    expect(formatCurrency(-0.4 * 10 ** -4, 'USD', 4)).toBe('$0.0000');
    expect(formatPercent(-0.4 * 10 ** -4, 2)).toBe('0.00%');
    expect(formatNumber(-0.4 * 10 ** -4, 4, 'de-DE')).toBe('0,0000');

    expect(formatNumber(-5e-21, 20)).toBe('-0.00000000000000000001');
    expect(formatPercent(-5e-21, 18)).toBe('-0.000000000000000001%');
    expect(formatCurrency(-0.00005, 'USD', 4)).toBe('-$0.0001');
    expect(formatScientific(-5e-21, 2)).toBe('-5.00E-21');
  });

  it('formats percentages from ratios', () => {
    expect(evaluate('formatPercent(0.125)')).toBe('13%');
    expect(evaluate('formatPercent(0.125, 2)')).toBe('12.50%');
    expect(evaluate('formatPercent(0.1234, 2)')).toBe('12.34%');
    expect(evaluate('formatPercent(-0.125)')).toBe('-13%');
    expect(evaluate('formatPercent(1)')).toBe('100%');
    expect(infer('formatPercent(n)', { n: 'number' })).toBe('string');
  });

  it('formats scientific notation with fixed fraction digits', () => {
    expect(evaluate('formatScientific(1234.5)')).toBe('1.23E3');
    expect(evaluate('formatScientific(1234.5, 4)')).toBe('1.2345E3');
    expect(evaluate('formatScientific(0.001234)')).toBe('1.23E-3');
    expect(evaluate('formatScientific(-1234.5)')).toBe('-1.23E3');
    expect(infer('formatScientific(n)', { n: 'number' })).toBe('string');
  });

  it('formats currency with an explicit code, digit count and locale', () => {
    expect(evaluate('formatCurrency(1234.5)')).toBe('$1,234.50');
    expect(evaluate("formatCurrency(1234.5, 'JPY')")).toBe('¥1,234.50');
    expect(evaluate("formatCurrency(1234.5, 'JPY', 0)")).toBe('¥1,235');

    const euros = evaluate("formatCurrency(1234.5, 'EUR', 2, 'de-DE')");
    expect(euros).toContain('1.234,50');
    expect(euros).toContain('€');

    const unknown = evaluate("formatCurrency(1, 'XYZ')");
    expect(unknown).toContain('1.00');
    expect(infer('formatCurrency(n)', { n: 'number' })).toBe('string');
  });

  it('renders null formatting input as empty text after validating options', () => {
    expect(evaluate('formatNumber(null)')).toBe('');
    expect(evaluate('formatPercent(null)')).toBe('');
    expect(evaluate('formatScientific(null)')).toBe('');
    expect(evaluate('formatCurrency(null)')).toBe('');
    expect(evaluate("formatNumber(null, 2, 'de-DE', false)")).toBe('');
    expect(evaluate('formatCurrency(n)', { n: null })).toBe('');
    expect(failure(() => evaluate('formatNumber(null, 21)')).code).toBe('expression-domain');
  });

  it('rejects wrong static and runtime formatting argument types', () => {
    expect(failure(() => evaluate("formatNumber('1')")).code).toBe('expression-type');
    expect(failure(() => evaluate("formatNumber(1, '2')")).code).toBe('expression-type');
    expect(failure(() => evaluate('formatNumber(1, 2, 3)')).code).toBe('expression-type');
    expect(failure(() => evaluate("formatNumber(1, 2, 'en-US', 1)")).code).toBe('expression-type');
    expect(failure(() => evaluate("formatCurrency(1, 'USD', '2')")).code).toBe('expression-type');
    expect(failure(() => evaluate('formatCurrency(1, 2)')).code).toBe('expression-type');

    expect(failure(() => infer("formatNumber('1')")).code).toBe('expression-type');
    expect(failure(() => infer("formatNumber(1, '2')")).code).toBe('expression-type');
    expect(failure(() => infer('formatNumber(1, 2, 3)')).code).toBe('expression-type');
    expect(failure(() => infer('formatNumber(1, 2, "en-US", 1)')).code).toBe('expression-type');
    expect(failure(() => infer('formatCurrency(1, 2)')).code).toBe('expression-type');

    expect(failure(() => compileExpression('formatNumber()')).code).toBe('expression-arity');
    expect(failure(() => compileExpression("formatCurrency(1, 'USD', 2, 'en-US', 3)")).code).toBe('expression-arity');
  });

  it('rejects unsupported locales, currencies and digit ranges', () => {
    expect(failure(() => evaluate("formatNumber(1, 2, 'en-GB')")).code).toBe('expression-domain');
    expect(failure(() => evaluate("formatNumber(1, 2, 'en-us')")).code).toBe('expression-domain');
    expect(failure(() => evaluate("formatPercent(1, 2, '')")).code).toBe('expression-domain');
    expect(failure(() => evaluate('formatNumber(1, -1)')).code).toBe('expression-domain');
    expect(failure(() => evaluate('formatNumber(1, 21)')).code).toBe('expression-domain');
    expect(failure(() => evaluate('formatNumber(1, 1.5)')).code).toBe('expression-domain');
    expect(failure(() => evaluate("formatCurrency(1, 'usd')")).code).toBe('expression-domain');
    expect(failure(() => evaluate("formatCurrency(1, 'US')")).code).toBe('expression-domain');
    expect(failure(() => evaluate("formatCurrency(1, 'USDX')")).code).toBe('expression-domain');
    expect(failure(() => evaluate('formatScientific(1, 21)')).code).toBe('expression-domain');
  });

  it('trims and applies locale-independent Unicode case mapping', () => {
    expect(evaluate("trim('  \\t hello \\n')")).toBe('hello');
    expect(evaluate("trim('')")).toBe('');
    expect(evaluate("lower('ÄÖÜ')")).toBe('äöü');
    expect(evaluate("upper('straße')")).toBe('STRASSE');
    expect(evaluate("upper('ß')")).toBe('SS');
    expect(evaluate("lower('İ')")).toBe(`i${String.fromCharCode(0x307)}`);
    expect(infer("trim(' x ')")).toBe('string');
    expect(failure(() => evaluate('trim(null)')).code).toBe('expression-type');
    expect(failure(() => evaluate('lower(null)')).code).toBe('expression-type');
    expect(failure(() => evaluate('upper(null)')).code).toBe('expression-type');
  });

  it('tests literal prefixes and suffixes', () => {
    expect(evaluate("startsWith('hello', 'he')")).toBe(true);
    expect(evaluate("startsWith('hello', '')")).toBe(true);
    expect(evaluate("startsWith('hello', 'lo')")).toBe(false);
    expect(evaluate("startsWith('😀abc', '😀')")).toBe(true);
    expect(evaluate("endsWith('hello', 'lo')")).toBe(true);
    expect(evaluate("endsWith('hello', '')")).toBe(true);
    expect(evaluate("endsWith('hello', 'he')")).toBe(false);
    expect(infer("startsWith('a', 'b')")).toBe('boolean');
    expect(failure(() => evaluate("startsWith(null, 'a')")).code).toBe('expression-type');
    expect(failure(() => evaluate("endsWith('a', null)")).code).toBe('expression-type');
  });

  it('replaces literal matches without regular expressions or templates', () => {
    expect(evaluate("replace('banana', 'na', 'NA')")).toBe('baNANA');
    expect(evaluate("replace('aaaa', 'aa', 'b')")).toBe('bb');
    expect(evaluate("replace('abc', 'b', '$&')")).toBe('a$&c');
    expect(evaluate("replace('abc', 'b', '')")).toBe('ac');
    expect(failure(() => evaluate("replace('abc', '', 'x')")).code).toBe('expression-domain');
    expect(failure(() => evaluate("replace(null, 'a', 'b')")).code).toBe('expression-type');
    expect(failure(() => evaluate("replace('a', null, 'b')")).code).toBe('expression-type');
    expect(failure(() => evaluate("replace('a', 'b', null)")).code).toBe('expression-type');
    expect(infer("replace('a', 'b', 'c')")).toBe('string');
  });

  it('rejects replace expansion before allocating beyond the string budget', () => {
    const sixtyThousand = 'x'.repeat(60_000);
    expect(failure(() => evaluate('replace(text, "x", "yy")', { text: sixtyThousand })).code).toBe('expression-budget');
    expect(evaluate('replace(text, "x", "y")', { text: sixtyThousand })).toHaveLength(60_000);
  });

  it('slices by Unicode code point with clamped and negative indexes', () => {
    expect(evaluate("slice('abcdef', 1)")).toBe('bcdef');
    expect(evaluate("slice('abcdef', 1, 3)")).toBe('bc');
    expect(evaluate("slice('abcdef', -2)")).toBe('ef');
    expect(evaluate("slice('abcdef', 1, -1)")).toBe('bcde');
    expect(evaluate("slice('abcdef', -100, 100)")).toBe('abcdef');
    expect(evaluate("slice('abcdef', 3, 1)")).toBe('');
    expect(evaluate("slice('abcdef', 100)")).toBe('');
    expect(evaluate("slice('😀a😀b', 1, 3)")).toBe('a😀');
    expect(evaluate("slice('😀a😀b', -2)")).toBe('😀b');
    expect(infer("slice('abc', 0)")).toBe('string');
    expect(failure(() => evaluate("slice('abc', 1.5)")).code).toBe('expression-domain');
    expect(failure(() => evaluate("slice('abc', 0, 1.5)")).code).toBe('expression-domain');
    expect(failure(() => evaluate('slice(null, 0)')).code).toBe('expression-type');
    expect(failure(() => evaluate("slice('abc', '1')")).code).toBe('expression-type');
  });

  it('compares strict calendar dates', () => {
    expect(evaluate("dateCompare('2024-02-29', '2024-02-28')")).toBe(1);
    expect(evaluate("dateCompare('2024-02-28', '2024-02-29')")).toBe(-1);
    expect(evaluate("dateCompare('2024-02-29', '2024-02-29')")).toBe(0);
    expect(evaluate("dateCompare('0001-01-01', '0002-01-01')")).toBe(-1);
    expect(infer("dateCompare('2024-01-01', '2024-01-02')")).toBe('number');
  });

  it('computes signed differences in UTC units', () => {
    expect(evaluate("dateDiff('2024-03-01', '2024-02-28')")).toBe(2);
    expect(evaluate("dateDiff('2024-03-01', '2024-02-28', 'days')")).toBe(2);
    expect(evaluate("dateDiff('2024-02-28', '2024-03-01')")).toBe(-2);
    expect(evaluate("dateDiff('2024-03-01', '2024-02-28', 'hours')")).toBe(48);
    expect(evaluate("dateDiff('2024-03-01', '2024-02-28', 'minutes')")).toBe(2880);
    expect(evaluate("dateDiff('2024-03-01', '2024-02-28', 'seconds')")).toBe(172800);
    expect(evaluate("dateDiff('2024-03-01', '2024-02-28', 'milliseconds')")).toBe(172800000);
    expect(evaluate("dateDiff('2025-01-01', '2024-01-01')")).toBe(366);
  });

  it('handles leap years and years below 100 without the Date.UTC offset', () => {
    expect(evaluate("dateDiff('0001-01-02', '0001-01-01')")).toBe(1);
    expect(evaluate("dateDiff('0100-01-01', '0099-12-31')")).toBe(1);
    expect(evaluate("dateCompare('2024-02-29', '2023-02-28')")).toBe(1);
  });

  it('is independent of local daylight-saving transitions', () => {
    expect(evaluate("dateDiff('2024-03-11', '2024-03-10', 'hours')")).toBe(24);
    expect(evaluate("dateDiff('2024-03-10', '2024-03-11', 'hours')")).toBe(-24);
    expect(evaluate("dateDiff('2024-11-04', '2024-11-03', 'hours')")).toBe(24);
    expect(evaluate("dateDiff('2024-03-11', '2024-03-10', 'minutes')")).toBe(1440);
  });

  it('rejects empty, malformed, overflowing and non-string dates', () => {
    for (const source of [
      "dateCompare('', '2024-01-01')",
      "dateCompare('0000-01-01', '0001-01-01')",
      "dateCompare('2023-02-29', '2024-01-01')",
      "dateCompare('2024-02-30', '2024-01-01')",
      "dateCompare('2024-04-31', '2024-01-01')",
      "dateCompare('2024-13-01', '2024-01-01')",
      "dateCompare('2024-00-10', '2024-01-01')",
      "dateCompare('2024-01-00', '2024-01-01')",
      "dateCompare('2024-1-01', '2024-01-01')",
      "dateCompare('2024-01-01T00:00:00Z', '2024-01-01')",
      "dateCompare(' 2024-01-01', '2024-01-01')",
      "dateCompare('2024/01/01', '2024-01-01')",
      "dateCompare('20240101', '2024-01-01')",
    ]) {
      expect(failure(() => evaluate(source)).code).toBe('expression-domain');
    }

    expect(failure(() => evaluate("dateDiff('2024-01-01', '2024-01-01', 'weeks')")).code).toBe('expression-domain');
    expect(failure(() => evaluate("dateDiff('2024-01-01', '2024-01-01', 'Days')")).code).toBe('expression-domain');
    expect(failure(() => evaluate('dateCompare(1, 2)')).code).toBe('expression-type');
    expect(failure(() => evaluate('dateCompare(null, null)')).code).toBe('expression-type');
    expect(failure(() => evaluate('dateDiff(null, "2024-01-01")')).code).toBe('expression-type');
    expect(failure(() => evaluate("dateDiff('2024-01-01', '2024-01-01', 1)")).code).toBe('expression-type');
    expect(failure(() => infer('dateDiff(a, b)', { a: 'number', b: 'string' })).code).toBe('expression-type');
    expect(failure(() => infer('dateDiff(a, b, u)', { a: 'string', b: 'string', u: 'boolean' })).code).toBe('expression-type');
  });

  it('keeps null invalid for the existing string and date parameters', () => {
    expect(failure(() => infer('trim(n)', { n: 'null' })).code).toBe('expression-type');
    expect(failure(() => infer('dateCompare(a, b)', { a: 'null', b: 'string' })).code).toBe('expression-type');
  });
});

// ---------------------------------------------------------------------------
// Computed / const declarations & runtime parameters
// ---------------------------------------------------------------------------

describe('computed and const declarations', () => {
  it('resolves forward references across controls, constants and computed values', () => {
    const document = compile([
      '<computed name="total" value="{{ quantity * rate }}">',
      '<computed name="double" value="{{ total * 2 }}">',
      '<const name="rate" value="{{ 12.5 }}">',
      '<number bind="quantity" label="Quantity" initial="2" min="0" max="10">',
    ].join('\n'));
    expect(document.initialState).toEqual({ quantity: 2 });
    expect(document.bindings.quantity).toBeDefined();
    expect(document.bindings.rate).toBeUndefined();
    expect(Object.keys(document.computations ?? {}).sort()).toEqual(['double', 'rate', 'total']);
    expect(document.computations?.rate).toMatchObject({ kind: 'const', type: 'number', value: 12.5 });
    expect(document.computations?.total).toMatchObject({ kind: 'computed', type: 'number' });
    expect(document.computations?.total.dependencies).toEqual(['quantity', 'rate']);
    expect(document.computations?.double.dependencies).toEqual(['total']);
    expect(allNodes(document.nodes).some((node) => node.name === 'computed' || node.name === 'const')).toBe(false);
    expect(() => structuredClone(document)).not.toThrow();

    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.evaluate('total')).toBe(25);
      expect(runtime.evaluate('double')).toBe(50);
      expect(runtime.snapshot().state).toMatchObject({ quantity: 2, rate: 12.5, total: 25, double: 50 });
      const quantity = findComponent(document, 'number');
      expect(runtime.set(quantity, 5)).toEqual([]);
      expect(runtime.evaluate('total')).toBe(62.5);
      expect(runtime.evaluate('double')).toBe(125);
      runtime.reset(quantity);
      expect(runtime.evaluate('total')).toBe(25);
    } finally { runtime.dispose(); }
  });

  it('supports forward constant chains without controls', () => {
    const document = compile([
      '<computed name="later" value="{{ earlier + 1 }}">',
      '<const name="twice" value="{{ five * 2 }}">',
      '<computed name="earlier" value="{{ 4 }}">',
      '<const name="five" value="{{ 5 }}">',
    ].join('\n'));
    expect(document.computations?.five.value).toBe(5);
    expect(document.computations?.twice.value).toBe(10);
    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.evaluate('twice')).toBe(10);
      expect(runtime.evaluate('later')).toBe(5);
      expect(runtime.snapshot().state).toMatchObject({ five: 5, twice: 10, earlier: 4, later: 5 });
    } finally { runtime.dispose(); }
  });

  it('records null, boolean and string values and types', () => {
    const document = compile([
      '<computed name="nothing" value="{{ null }}">',
      '<computed name="flag" value="{{ 1 < 2 }}">',
      "<computed name=\"label\" value=\"{{ 'a' + 'b' }}\">",
    ].join('\n'));
    expect(document.computations?.nothing.type).toBe('null');
    expect(document.computations?.flag.type).toBe('boolean');
    expect(document.computations?.label.type).toBe('string');
    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.evaluate('nothing')).toBeNull();
      expect(runtime.evaluate('flag')).toBe(true);
      expect(runtime.evaluate('label')).toBe('ab');
      expect(runtime.snapshot().state.nothing).toBeNull();
    } finally { runtime.dispose(); }
  });

  it('reports cycles, unknown references, duplicates and reserved names with positions', () => {
    const cycle = diagnosticsOf(
      '<computed name="a" value="{{ b }}">\n<computed name="b" value="{{ c }}">\n<computed name="c" value="{{ a }}">',
    ).filter((d) => d.code === 'local.computation.cycle');
    expect(cycle.length).toBeGreaterThan(0);
    expect(cycle.every((d) => d.line > 0 && d.column > 0)).toBe(true);

    expect(codesOf('<computed name="a" value="{{ a }}">')).toContain('local.computation.cycle');
    expect(codesOf('<computed name="a" value="{{ missing }}">')).toContain('local.computation.unknown');
    expect(codesOf('<computed name="a" value="{{ 1 }}">\n<computed name="a" value="{{ 2 }}">')).toContain('local.computation.duplicate');
    expect(codesOf('<number bind="n" label="N">\n<computed name="n" value="{{ 1 }}">')).toContain('local.computation.duplicate');
    expect(codesOf('<range-slider label="R" bind-start="s" bind-end="e">\n<computed name="s" value="{{ 1 }}">')).toContain('local.computation.duplicate');
    expect(codesOf('<computed name="pi" value="{{ 1 }}">')).toContain('local.computation.reserved');
    expect(codesOf('<computed name="1bad" value="{{ 1 }}">')).toContain('local.computation.name');
    expect(codesOf('<computed value="{{ 1 }}">')).toContain('local.attribute.required');
    expect(codesOf('<computed name="a">')).toContain('local.attribute.required');
  });

  it('points reference diagnostics at the identifier token, not at string literal text', () => {
    const unknownSource = "<computed name=\"t\" value=\"{{ 'q: ' + q }}\">\n\n{{ t }}";
    expect(diagnosticsOf(unknownSource).find((d) => d.code === 'local.computation.unknown')?.range.start)
      .toBe(unknownSource.indexOf('q }}'));

    const controlSource = "<const name=\"c\" value=\"{{ 'n' + n }}\">\n<number bind=\"n\" label=\"N\">";
    expect(diagnosticsOf(controlSource).find((d) => d.code === 'local.computation.const')?.range.start)
      .toBe(controlSource.indexOf('n }}'));

    const computedSource = "<const name=\"c\" value=\"{{ 'r' + r }}\">\n<computed name=\"r\" value=\"{{ 1 }}\">";
    expect(diagnosticsOf(computedSource).find((d) => d.code === 'local.computation.const')?.range.start)
      .toBe(computedSource.indexOf('r }}'));
  });

  it('requires a standalone top-level line and one complete interpolation', () => {
    expect(codesOf('Text <computed name="result" value="{{ 1 }}">')).toContain('local.computation.placement');
    expect(codesOf('<panel>\n<computed name="result" value="{{ 1 }}">\n</panel>')).toContain('local.computation.placement');
    expect(codesOf('<computed name="result" value="1 + 1">')).toContain('local.computation.value');
    expect(codesOf('<computed name="result" value="{{ 1 }} extra">')).toContain('local.computation.value');
    expect(codesOf('<computed name="result" value="{{ }}">')).toContain('local.expression.empty');
    expect(codesOf('<computed name="result" value="{{ 1 + }}">').length).toBeGreaterThan(0);
  });

  it('rejects direct and indirect const dependencies on controls or computed values', () => {
    expect(codesOf('<const name="c" value="{{ n }}">\n<number bind="n" label="N">')).toContain('local.computation.const');
    expect(codesOf('<const name="c" value="{{ result }}">\n<computed name="result" value="{{ 1 }}">')).toContain('local.computation.const');
    const indirect = codesOf([
      '<const name="a" value="{{ b + 1 }}">',
      '<const name="b" value="{{ c + 1 }}">',
      '<computed name="c" value="{{ 1 }}">',
    ].join('\n'));
    expect(indirect.filter((code) => code === 'local.computation.const').length).toBeGreaterThanOrEqual(2);
  });

  it('turns constant domain errors into compile diagnostics but leaves computed errors to the runtime', () => {
    expect(codesOf('<const name="c" value="{{ 1 / 0 }}">')).toContain('local.computation.expression');
    expect(codesOf('<const name="c" value="{{ sqrt(-1) }}">')).toContain('local.computation.expression');
    expect(compileLocal('<computed name="r" value="{{ 1 / 0 }}">').ok).toBe(true);
  });

  it('reports a failed constant once and skips constants that read it', () => {
    const chain = diagnosticsOf([
      '<const name="a" value="{{ 1/0 }}">',
      '<const name="b" value="{{ a + 1 }}">',
      '<const name="c" value="{{ b * 2 }}">',
      '',
      'x',
    ].join('\n'));
    expect(chain.map((d) => d.message)).toEqual(['Constant "a" cannot be evaluated: Division by zero.']);

    const result = compileLocal(
      '<const name="a" value="{{ 1/0 }}">\n<const name="b" value="{{ false ? a : 1 }}">\n<const name="c" value="{{ b + 1 }}">',
    );
    expect(result.diagnostics.map((d) => d.message)).toEqual(['Constant "a" cannot be evaluated: Division by zero.']);
  });

  it('isolates failures, propagates the original error on read, and recovers after edits', () => {
    const document = compile([
      '<computed name="ratio" value="{{ 100 / count }}">',
      '<computed name="display" value="{{ ratio + 1 }}">',
      '<number bind="count" label="Count" initial="0">',
    ].join('\n'));
    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.snapshot().state.count).toBe(0);
      expect(Object.hasOwn(runtime.snapshot().state, 'ratio')).toBe(false);
      expect(Object.hasOwn(runtime.snapshot().state, 'display')).toBe(false);
      expect(runtime.evaluate('count + 1')).toBe(1);
      expect(runtime.evaluate('true ? 7 : ratio')).toBe(7);
      expect(runtime.text('Independent: {{ count + 1 }}')).toBe('Independent: 1');

      expect(failure(() => runtime.evaluate('display')).code).toBe('expression-divide-by-zero');

      const count = findComponent(document, 'number');
      expect(runtime.set(count, 4)).toEqual([]);
      expect(runtime.evaluate('ratio')).toBe(25);
      expect(runtime.evaluate('display')).toBe(26);
      expect(runtime.snapshot().state).toMatchObject({ count: 4, ratio: 25, display: 26 });

      runtime.reset(count);
      expect(() => runtime.text('{{ ratio }}')).toThrow(LocalExpressionError);
      expect(Object.hasOwn(runtime.snapshot().state, 'ratio')).toBe(false);
    } finally { runtime.dispose(); }
  });

  it('keeps declarations read-only and computes constants only once', () => {
    const document = compile(
      '<const name="rate" value="{{ 12.5 }}">\n<computed name="total" value="{{ quantity * rate }}">\n<number bind="quantity" label="Quantity" initial="2">',
    );
    const runtime = createLocalRuntime(document);
    try {
      const forged: LocalNode = {
        type: 'component',
        id: document.computations!.total.nodeId,
        name: 'computed',
        range: { start: 0, end: 1 },
        attrs: { name: 'total' },
        children: [],
      };
      expect(runtime.set(forged, 99)[0]?.code).toBe('local.runtime.binding');
      expect(runtime.get(forged)).toBeNull();
      expect(document.bindings.total).toBeUndefined();
      expect(Object.hasOwn(document.initialState, 'total')).toBe(false);

      (document.computations!.rate as { value?: unknown }).value = 999;
      const quantity = findComponent(document, 'number');
      expect(runtime.set(quantity, 4)).toEqual([]);
      expect(runtime.evaluate('rate')).toBe(12.5);
      expect(runtime.evaluate('total')).toBe(50);
      expect(runtime.snapshot().state.rate).toBe(12.5);
    } finally { runtime.dispose(); }
  });

  it('handles long forward chains without recursion or quadratic rescanning', () => {
    const length = 600;
    const declarations: string[] = [];
    for (let index = length - 1; index >= 0; index -= 1) {
      declarations.push(
        index === 0
          ? '<computed name="c0" value="{{ 1 }}">'
          : `<computed name="c${index}" value="{{ c${index - 1} + 1 }}">`,
      );
    }
    const document = compile(declarations.join('\n'));
    expect(Object.keys(document.computations ?? {})).toHaveLength(length);
    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.evaluate(`c${length - 1}`)).toBe(length);
      expect(runtime.snapshot().state[`c${length - 1}`]).toBe(length);
    } finally { runtime.dispose(); }
  });

  it('type-checks plot formulas and chart cells that read computed values', () => {
    const valid = compileLocal([
      '<computed name="total" value="{{ q * 2 }}">',
      '<number bind="q" label="Q" initial="1">',
      '<plot label="P" min="0" max="2" samples="3">',
      '$$',
      'y = \\mathrm{total} x',
      '$$',
      '</plot>',
      '<chart title="C" x="Name" y="Value">',
      '| Name | Value |',
      '| --- | --- |',
      '| A | {{ total }} |',
      '</chart>',
    ].join('\n'));
    expect(valid.diagnostics).toEqual([]);

    expect(codesOf([
      "<computed name=\"label\" value=\"{{ 'a' }}\">",
      '<plot label="P" min="0" max="2" samples="3">',
      '$$',
      'y = \\mathrm{label} x',
      '$$',
      '</plot>',
    ].join('\n'))).toContain('local.math.binding');

    expect(codesOf([
      "<computed name=\"label\" value=\"{{ 'a' }}\">",
      '<chart title="C" x="Name" y="Value">',
      '| Name | Value |',
      '| --- | --- |',
      '| A | {{ label }} |',
      '</chart>',
    ].join('\n'))).toContain('local.chart.numeric');
  });

  it('uses computed values when validating dynamic heading navigation', () => {
    const result = compileLocal([
      '<computed name="n" value="{{ 2 }}">',
      '## Result {{ n }}',
      '',
      '<jump to="result-2">Go</jump>',
    ].join('\n'));
    expect(result.diagnostics).toEqual([]);
  });
});

describe('local runtime parameters', () => {
  it('lists sorted public parameter names and excludes anonymous bindings', () => {
    const document = compile([
      '<number label="Zeta" bind="zeta" initial="4" min="0" max="10">',
      '<counter label="Anonymous" initial="3">',
      '<number label="Alpha" bind="alpha" initial="1" min="0" max="10">',
    ].join('\n'));
    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.parameterNames()).toEqual(['alpha', 'zeta']);
      expect(runtime.parameterNames().every((name) => !name.startsWith('@'))).toBe(true);
    } finally { runtime.dispose(); }
  });

  it('reads parameters by name and detaches arrays from runtime state', () => {
    const document = compile([
      '<checklist bind="done" label="Done">',
      '- [x] First',
      '- [ ] Second',
      '</checklist>',
      '<number label="Amount" bind="amount" initial="2" min="0" max="10">',
      '<counter label="Anonymous" initial="3">',
    ].join('\n'));
    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.getParameter('done')).toEqual(['item-1']);
      const detached = runtime.getParameter('done') as string[];
      detached.push('item-2');
      expect(runtime.getParameter('done')).toEqual(['item-1']);

      const internal = Object.keys(document.bindings).find((key) => key.startsWith('@'));
      expect(internal).toBeDefined();
      expect(runtime.getParameter(internal as string)).toBeUndefined();
      expect(runtime.getParameter('missing')).toBeUndefined();

      const parameters = runtime.getParameters();
      expect(Object.isFrozen(parameters)).toBe(true);
      expect(Object.keys(parameters)).toEqual(['amount', 'done']);
      expect(Object.keys(parameters).every((key) => !key.startsWith('@'))).toBe(true);
      expect(Object.isFrozen(parameters.done)).toBe(true);
      expect(parameters).toEqual({ amount: 2, done: ['item-1'] });
    } finally { runtime.dispose(); }
  });

  it('validates bounds and shared string controls without changing the snapshot', () => {
    const document = compile([
      '<number label="Amount" bind="amount" initial="2" min="0" max="20">',
      '<input label="Name" bind="name" initial="Ann">',
      '<textarea label="Name again" bind="name" max-length="4">',
    ].join('\n'));
    const runtime = createLocalRuntime(document);
    try {
      let calls = 0;
      runtime.subscribe(() => { calls += 1; });
      const before = runtime.snapshot();

      const bounds = runtime.setParameter('amount', 21);
      expect(bounds[0]?.code).toBe('local.runtime.value');
      expect(bounds[0]?.message).toContain('amount');

      const shared = runtime.setParameter('name', 'Long name');
      expect(shared[0]?.code).toBe('local.runtime.value');
      expect(shared[0]?.message).toBe('At most 4 characters.');

      expect(runtime.snapshot()).toBe(before);
      expect(runtime.getParameter('amount')).toBe(2);
      expect(runtime.getParameter('name')).toBe('Ann');
      expect(calls).toBe(0);
    } finally { runtime.dispose(); }
  });

  it('writes multiple bindings atomically and notifies once', () => {
    const document = compile([
      '<number label="Amount" bind="amount" initial="2" min="0" max="20">',
      '<toggle label="Enabled" bind="enabled">',
      '<input label="Name" bind="name" initial="Ann">',
      '<textarea label="Name again" bind="name" max-length="4">',
    ].join('\n'));
    const runtime = createLocalRuntime(document);
    try {
      let calls = 0;
      runtime.subscribe(() => { calls += 1; });
      const before = runtime.snapshot();

      const rejected = runtime.setParameters({ amount: 8, name: 'Too long', enabled: true });
      expect(rejected.map((entry) => entry.code)).toEqual(['local.runtime.value']);
      expect(runtime.snapshot()).toBe(before);
      expect(calls).toBe(0);
      expect(runtime.getParameter('amount')).toBe(2);
      expect(runtime.getParameter('enabled')).toBe(false);

      expect(runtime.setParameters({ amount: 8, enabled: true })).toEqual([]);
      expect(calls).toBe(1);
      expect(runtime.snapshot().revision).toBe(before.revision + 1);
      expect(runtime.getParameter('amount')).toBe(8);
      expect(runtime.getParameter('enabled')).toBe(true);
    } finally { runtime.dispose(); }
  });

  it('updates public range-slider slots together and rejects reversed pairs atomically', () => {
    const document = compile(
      '<range-slider label="Range" bind-start="lo" bind-end="hi" initial-start="20" initial-end="60" min="0" max="100" step="1">',
    );
    const node = findByName(document, 'range-slider');
    const runtime = createLocalRuntime(document);
    try {
      let calls = 0;
      runtime.subscribe(() => { calls += 1; });
      expect(runtime.setParameters({ lo: 30, hi: 70 })).toEqual([]);
      expect(calls).toBe(1);
      expect(runtime.get(node, 'start')).toBe(30);
      expect(runtime.get(node, 'end')).toBe(70);

      const revision = runtime.snapshot().revision;
      const rejected = runtime.setParameters({ lo: 80, hi: 40 });
      expect(rejected[0]?.code).toBe('local.runtime.value');
      expect(runtime.snapshot().revision).toBe(revision);
      expect(runtime.get(node, 'start')).toBe(30);
      expect(runtime.get(node, 'end')).toBe(70);
    } finally { runtime.dispose(); }
  });

  it('checks a public slot against an unchanged anonymous counterpart', () => {
    const document = compile(
      '<range-slider label="Range" bind-start="lo" initial-start="20" initial-end="60" min="0" max="100">',
    );
    const node = findByName(document, 'range-slider');
    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.setParameters({ lo: 40 })).toEqual([]);
      expect(runtime.get(node, 'start')).toBe(40);
      expect(runtime.get(node, 'end')).toBe(60);

      const revision = runtime.snapshot().revision;
      const rejected = runtime.setParameters({ lo: 70 });
      expect(rejected[0]?.code).toBe('local.runtime.value');
      expect(runtime.snapshot().revision).toBe(revision);
      expect(runtime.get(node, 'start')).toBe(40);
      expect(runtime.get(node, 'end')).toBe(60);
      expect(runtime.getParameters()).toEqual({ lo: 40 });
    } finally { runtime.dispose(); }
  });

  it('treats empty writes as a no-op and rejects invalid containers', () => {
    const document = compile('<number label="Amount" bind="amount" initial="2" min="0" max="10">');
    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.setParameters({})).toEqual([]);
      expect(runtime.snapshot().revision).toBe(0);

      expect(() => runtime.setParameters(null as unknown as Record<string, LocalValue>)).toThrow(TypeError);
      expect(() => runtime.setParameters([] as unknown as Record<string, LocalValue>)).toThrow(TypeError);
      expect(() => runtime.setParameters('amount' as unknown as Record<string, LocalValue>)).toThrow(TypeError);
      expect(runtime.setParameters(Object.create(null) as Record<string, LocalValue>)).toEqual([]);
    } finally { runtime.dispose(); }
  });

  it('reports internal, unknown and prototype names as parameter diagnostics', () => {
    const document = compile([
      '<number label="Amount" bind="amount" initial="2" min="0" max="10">',
      '<counter label="Anonymous" initial="3">',
    ].join('\n'));
    const runtime = createLocalRuntime(document);
    try {
      const internal = Object.keys(document.bindings).find((key) => key.startsWith('@')) as string;
      const internalDiagnostic = runtime.setParameters({ [internal]: 5 })[0];
      expect(internalDiagnostic?.code).toBe('local.runtime.parameter');
      expect(internalDiagnostic?.message).toContain(internal);
      expect(internalDiagnostic?.range).toEqual({ start: 0, end: 0 });
      expect(internalDiagnostic?.line).toBe(1);
      expect(internalDiagnostic?.column).toBe(1);

      const unknownDiagnostic = runtime.setParameter('missing', 1)[0];
      expect(unknownDiagnostic?.code).toBe('local.runtime.parameter');
      expect(unknownDiagnostic?.message).toContain('missing');

      const candidate = JSON.parse('{"amount": 4, "__proto__": {"polluted": true}}') as Record<string, LocalValue>;
      const prototypeDiagnostics = runtime.setParameters(candidate);
      expect(prototypeDiagnostics.some((entry) => (
        entry.code === 'local.runtime.parameter' && entry.message.includes('__proto__')
      ))).toBe(true);
      expect(runtime.getParameter('amount')).toBe(2);
      expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    } finally { runtime.dispose(); }
  });

  it('throws from every parameter method after disposal', () => {
    const document = compile('<number label="Amount" bind="amount" initial="2" min="0" max="10">');
    const runtime = createLocalRuntime(document);
    runtime.dispose();
    expect(() => runtime.parameterNames()).toThrow();
    expect(() => runtime.getParameter('amount')).toThrow();
    expect(() => runtime.getParameters()).toThrow();
    expect(() => runtime.setParameter('amount', 3)).toThrow();
    expect(() => runtime.setParameters({ amount: 3 })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Standalone expression extension protocol
// ---------------------------------------------------------------------------

describe('standalone expression extension protocol', () => {
  const subtotal: LocalExpressionFunction = {
    name: 'subtotal', version: '1.0.0', parameters: ['number'], result: 'number',
    dependencies: [{ name: 'rate', kind: 'number' }, { name: 'factor', kind: 'number' }],
  };
  const greet: LocalExpressionFunction = {
    name: 'greet', version: '2.1.0', parameters: ['string', 'number'], result: 'string', dependencies: [],
  };
  const offer: LocalExpressionExtensionOffer = {
    target: 'expression', protocols: ['future/v2', LOCAL_EXPRESSION_EXTENSIONS_PROTOCOL], sdkRange: '^0.7.0', functions: [subtotal, greet],
  };
  const contract = negotiateLocalExpressionExtensions(offer);
  const env = { price: 3, rate: 2, factor: 10, secret: 999 };
  const kinds = { price: 'number', rate: 'number', factor: 'number' } as const;
  const source = 'subtotal(price) + 1';

  it('normalizes sets and resolved SDK versions, retaining ordered parameter types', () => {
    const equivalent = negotiateLocalExpressionExtensions({
      ...offer, protocols: [LOCAL_EXPRESSION_EXTENSIONS_PROTOCOL], sdkRange: LOCAL_SDK_VERSION,
      functions: [greet, { ...subtotal, dependencies: [...subtotal.dependencies].reverse() }],
    });
    expect(equivalent).toEqual(contract);
    expect(contract.key).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(Object.isFrozen(contract.functions[1].dependencies[0])).toBe(true);
    expect(JSON.parse(JSON.stringify(contract))).toEqual(contract);
    const keys = new Set([contract.key]);
    for (const change of [
      { version: '2.1.1' }, { parameters: ['number', 'string'] }, { result: 'number' },
      { dependencies: [{ name: 'thing', kind: 'string' }] },
      { dependencies: [{ name: 'thing', kind: 'number' }] },
      { dependencies: [{ name: 'other', kind: 'string' }] },
    ] as const) keys.add(negotiateLocalExpressionExtensions({ ...offer, functions: [subtotal, { ...greet, ...change }] }).key);
    expect(keys.size).toBe(7);
  });

  it('fails closed for unsupported targets, unknown protocols and incompatible SDKs', () => {
    for (const target of ['worker', 'document', 'export', 'precompiled']) {
      expect(() => negotiateLocalExpressionExtensions({ ...offer, target } as LocalExpressionExtensionOffer)).toThrow(/standalone/);
    }
    for (const protocols of [[], ['future/v2']]) expect(() => negotiateLocalExpressionExtensions({ ...offer, protocols })).toThrow(/protocol/);
    for (const sdkRange of ['nonsense', '>=999.0.0', '']) expect(() => negotiateLocalExpressionExtensions({ ...offer, sdkRange })).toThrow(/SDK/);
    expect(() => createLocalExpressionHost({ ...contract, sdkVersion: '999.0.0' })).toThrow(/incompatible/);
    expect(() => createLocalExpressionHost({ ...contract, key: 'unchanged' })).toThrow(/key/);
    expect(() => createLocalExpressionHost({ ...contract, functions: [greet] })).toThrow(/key/);
  });

  it('rejects accessors, hidden executable fields, non-JSON prototypes and sparse arrays without invoking them', () => {
    const callback = vi.fn(() => 'number');
    const getter = Object.defineProperty({ ...subtotal }, 'result', { enumerable: true, get: callback });
    const hidden = Object.defineProperty({ ...subtotal }, 'toJSON', { value: callback });
    const symbol = { ...subtotal, [Symbol('code')]: callback };
    const inherited = Object.assign(Object.create({ injected: true }), subtotal);
    const arrayGetter = Object.defineProperty(['number'], '0', { enumerable: true, get: callback });
    for (const fn of [
      getter, hidden, symbol, inherited, { ...subtotal, handler: callback },
      { ...subtotal, result: callback }, { ...subtotal, parameters: arrayGetter },
      { ...subtotal, parameters: new Array(1) },
    ]) {
      expect(() => negotiateLocalExpressionExtensions({ ...offer, functions: [fn] })).toThrow();
      expect(() => createLocalExpressionHost({ ...contract, functions: [fn] })).toThrow();
    }
    expect(() => createLocalExpressionHost(contract, { undeclared: callback })).toThrow();
    expect(() => createLocalExpressionHost(contract, Object.create({ subtotal: callback }))).toThrow();
    expect(callback).not.toHaveBeenCalled();
  });

  it('bounds lists and identifiers; rejects reserved symbols, colliding signatures and duplicate dependencies', () => {
    for (const name of ['pow', 'map', 'item', 'index', 'pi', '__proto__', 'constructor', 'toString', 'bad-id', 'a'.repeat(65)]) {
      expect(() => negotiateLocalExpressionExtensions({ ...offer, functions: [{ ...subtotal, name }] })).toThrow(/name/);
    }
    expect(() => negotiateLocalExpressionExtensions({ ...offer, functions: [subtotal, subtotal] })).toThrow(/duplicate/);
    expect(() => negotiateLocalExpressionExtensions({ ...offer, functions: Array(65).fill(subtotal) })).toThrow(/budget/);
    expect(() => negotiateLocalExpressionExtensions({ ...offer, functions: [{ ...subtotal, parameters: Array(17).fill('number') }] })).toThrow(/budget/);
    expect(() => negotiateLocalExpressionExtensions({ ...offer, functions: [{ ...subtotal, dependencies: [...subtotal.dependencies, ...subtotal.dependencies] }] })).toThrow(/duplicate/);
    expect(() => negotiateLocalExpressionExtensions({
      ...offer,
      functions: Array.from({ length: 64 }, (_, i) => ({
        ...subtotal,
        name: 'f' + i,
        dependencies: Array.from({ length: 16 }, (_, j) => ({ name: 'd'.repeat(60) + j, kind: 'number' as const })),
      })),
    })).toThrow(/64 KiB/);
  });

  it('uses typed explicit dependencies and host-specific semantics without contaminating ordinary expressions', () => {
    const handler = vi.fn((args, deps) => {
      expect(Object.keys(deps)).toEqual(['factor', 'rate']);
      expect(Object.getPrototypeOf(deps)).toBeNull();
      expect(Object.isFrozen(deps) && Object.isFrozen(args)).toBe(true);
      return args[0] * deps.factor * deps.rate;
    });
    const local = createLocalExpressionHost(structuredClone(contract), { subtotal: handler });
    const other = createLocalExpressionHost(contract, { subtotal: () => 0 });
    const expression = local.compile(source);
    expect(expression.dependencies).toEqual(['price', 'factor', 'rate']);
    expect(expression.inferType(kinds)).toBe('number');
    expect(handler).not.toHaveBeenCalled();
    expect(expression.evaluate(env)).toBe(61);
    expect(other.compile(source).evaluate(env)).toBe(1);
    expect(local.compile('map([1, 2], subtotal(item))').evaluate(env)).toEqual([20, 40]);
    expect(local.compile('false ? subtotal(price) : 4').evaluate({})).toBe(4);
    expect(local.compile('subtotal(rate)').dependencies).toEqual(['rate', 'factor']);
    expect(local.compile('"subtotal(price)"').dependencies).toEqual([]);
    expect(() => compileExpression(source)).toThrow(/Unknown function/);
    expect(() => local.compile('subtotal()')).toThrow(/expects/);
    expect(() => local.compile('greet(2, 1)').inferType({})).toThrow(/requires string/);
    expect(() => expression.inferType({ ...kinds, factor: 'string' })).toThrow(/requires number/);
    expect(() => expression.evaluate({ ...env, price: '3' })).toThrow(/expected number/);
    expect(() => expression.evaluate({ ...env, rate: '2' })).toThrow(/expected number/);
    expect(() => expression.evaluate({ price: 1 })).toThrow(/not declared/);
    expect(() => local.compile('1'.repeat(4001))).toThrow(/limit/);
  });

  it('supports metadata-only analysis, never transferring a handler or falling back to an unrelated builtin', () => {
    const metadata = createLocalExpressionHost(structuredClone(contract));
    const analysis = metadata.compile(source);
    expect(analysis.inferType(kinds)).toBe('number');
    expect(() => analysis.evaluate(env)).toThrow(/no host implementation/);
    expect(() => structuredClone(metadata)).toThrow();
    const session = createLocalCompileSession();
    try {
      const doc = '{{ subtotal(1) }}';
      for (const result of [compileLocal(doc, { strict: true }), session.compile(doc, { strict: true })]) {
        expect(result.ok).toBe(false);
        expect(result.diagnostics.some((d) => d.code.endsWith('expression-unknown-function'))).toBe(true);
      }
    } finally { session.dispose(); }
  });

  it('bounds values and catches host errors without exposing them to document code', () => {
    const broken = createLocalExpressionHost(contract, { subtotal: () => { throw new Error('private detail'); } });
    expect(() => broken.compile(source).evaluate(env)).toThrow(/^Host function subtotal failed\.$/);
    for (const value of [Number.NaN, Infinity, 'wrong', 'a'.repeat(100001), Array(10001).fill(1)]) {
      expect(() => createLocalExpressionHost(contract, { subtotal: () => value }).compile(source).evaluate(env)).toThrow();
    }
    expect(evaluate('sqrt(9)')).toBe(3);
  });

  it('isolates array inputs and returned arrays and enforces element kind', () => {
    const arrays = negotiateLocalExpressionExtensions({
      ...offer,
      functions: [{ ...greet, parameters: ['number-array'], result: 'number-array' }],
    });
    const data = [1, 2];
    const result = [3, 4];
    const host = createLocalExpressionHost(arrays, {
      greet: ([values]) => {
        expect(values).not.toBe(data);
        expect(Object.isFrozen(values)).toBe(true);
        return result;
      },
    });
    const expression = host.compile('greet(values)');
    const copy = expression.evaluate({ values: data });
    result[0] = 99;
    expect(copy).toEqual([3, 4]);
    expect(Object.isFrozen(data)).toBe(false);
    expect(() => expression.evaluate({ values: ['a'] })).toThrow(/expected number-array/);
    expect(() => createLocalExpressionHost(arrays, { greet: () => ['a'] }).compile('greet([1])').evaluate({})).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Declarative document expression protocol (v1 & v2), authored calls, authoring & portability
// ---------------------------------------------------------------------------

describe('authored document call ranges', () => {
  it('keeps argument parentheses, nesting and original UTF-16 positions', () => {
    for (const { expression, args } of p4Fixture.calls) {
      if (!args) continue;
      const prefix = '报价 🧾 ';
      const call = scanDocumentCall(prefix + expression, prefix.length)!;
      expect(call.args.map(({ start, end }) => [start - prefix.length, end - prefix.length])).toEqual(args);
      expect(call.close).toBe(prefix.length + expression.length - 1);
    }
  });

  it('retains empty and unfinished slots but ignores commas in strings and nested calls', () => {
    const source = 'quote (1, , "a,b", [1,2], min(2, 3), ';
    const call = scanDocumentCall(source)!;
    expect(call.close).toBeUndefined();
    expect(call.args.map(({ start, end }) => source.slice(start, end))).toEqual(['1', '', '"a,b"', '[1,2]', 'min(2, 3)', '']);
    expect(call.commas).toHaveLength(5);
    expect(scanDocumentCall('quote()')?.args).toEqual([]);
    expect(scanDocumentCall('literal')).toBeUndefined();
  });
});

describe('declarative document expression protocol (v1)', () => {
  const signature = {
    name: 'subtotal', version: '1.0.0', parameter: { name: 'amount', kind: 'number' }, result: 'number',
    dependencies: [{ name: 'rate', kind: 'number' }], body: 'amount * rate',
  } as const;
  const offer: LocalDocumentExpressionOffer = {
    target: 'document', protocols: [LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL], sdkRange: '^0.7.0', functions: [signature],
  };
  const make = (body: string = signature.body) => ({
    documentExpressions: negotiateLocalDocumentExpressions({ ...offer, functions: [{ ...signature, body }] }),
  });
  const options = make();
  const source = '<number bind="price" label="Price" initial="4">\n<number bind="rate" label="Rate" initial="3">\n\nTotal: {{ subtotal(price + 1) }}';

  function evalLastInterpolation(result: LocalCompileResult) {
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    const node = result.document.nodes.at(-1)?.children?.at(-1) as LocalNode;
    expect(node.type).toBe('interpolation');
    const runtime = createLocalRuntime(result.document);
    try { return runtime.evaluate(node.value!); }
    finally { runtime.dispose(); }
  }

  it('reads pre-rename document function files, validates their original keys and publishes current identities', () => {
    for (const [contract, expression, expected] of [[legacyFn, 'subtotal(5)', 15], [legacyFnV2, 'subtotal(5, 2)', 21]] as const) {
      const v2 = contract === legacyFnV2, slot = v2 ? 'documentExpressionsV2' : 'documentExpressions';
      const source = `<number bind="rate" label="Rate" initial="3">\n\n{{ ${expression} }}`;
      const read = (value: unknown) => compileLocal(source, { [slot]: value } as never);
      const result = read(contract);
      expect(evalLastInterpolation(result)).toBe(expected);
      if (!result.ok) throw new Error('Expected successful compile');
      const identity = result.document[slot];
      expect(identity?.protocol).toBe(v2 ? 'rhemlet-document-expressions/v2' : 'rhemlet-document-expressions/v1');
      expect(identity?.key).not.toBe(contract.key);
      expect(read({ ...contract, key: identity?.key }).ok).toBe(false);
      expect(read({ ...contract, functions: [{ ...contract.functions[0], body: 'amount + rate' }] }).ok).toBe(false);
    }
  });

  it('keeps normalized contracts and verified options keys separate from standalone handlers', () => {
    const first = options.documentExpressions;
    expect(make('  amount * rate  ').documentExpressions).toStrictEqual(first);
    const other = make('amount + rate');
    for (const key of [localCompileOptionsKey, localWorkerOptionsKey, (value?: LocalCompileOptions) => localCompileCacheKey(source, value)]) {
      expect(key(options)).not.toEqual(key(other));
      expect(key(options)).toEqual(key(structuredClone(options)));
      expect(key()).toEqual(key({ documentExpressions: undefined }));
    }
    expect(() => negotiateLocalDocumentExpressions({ ...offer, protocols: ['unknown'] })).toThrow(/protocol/);
    expect(() => negotiateLocalDocumentExpressions({ ...offer, sdkRange: '>=999.0.0' })).toThrow(/SDK/);
    expect(() => negotiateLocalDocumentExpressions({ ...offer, functions: [signature, signature] })).toThrow(/duplicate/);
    const invalid = { documentExpressions: { ...first, functions: other.documentExpressions.functions } };
    expect(compileLocal(source, invalid).ok).toBe(false);
    expect(() => localCompileCacheKey(source, invalid)).toThrow(/key/);
    expect(() => localCompileCacheKey(source, options, { sourcePhase: 'streaming' })).toThrow(/final/);
    expect(localCompileOptionsKey(invalid)).not.toEqual(localCompileOptionsKey(options));
  });

  it('lowers only whole numeric calls and preserves source, dependencies and authored ranges', () => {
    const js = compileLocal(source, options, { backend: 'v2' });
    const onBackend = vi.fn();
    const wasm = compileLocal(source, options, { backend: 'v3', onBackend });
    expect(onBackend).toHaveBeenCalledWith({ backend: 'v3', route: 'rust-blocks' });
    expect(wasm).toStrictEqual(js);
    if (!wasm.ok) throw new Error(JSON.stringify(wasm.diagnostics));
    const doc = wasm.document;
    const node = doc.nodes.at(-1)!.children!.at(-1)!;
    expect(doc.source).toBe(source);
    expect(source.slice(node.range.start, node.range.end)).toBe('{{ subtotal(price + 1) }}');
    expect(doc.documentExpressions).toEqual({ protocol: LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL, key: options.documentExpressions.key });
    expect(doc.dependencies?.[node.id]).toEqual(['price', 'rate']);
    expect(node.value).toBe('(price + 1) * rate');
    const spaced = compileLocal(source.replace('subtotal(price + 1)', 'subtotal( price + 1 )'), options);
    expect(spaced.ok && spaced.document.nodes.at(-1)!.children!.at(-1)!.value).toBe('( price + 1 ) * rate');
    expect(JSON.stringify(doc)).not.toContain(signature.body);
    const runtime = createLocalRuntime(doc);
    expect(runtime.evaluate(node.value!)).toBe(15);
    expect(runtime.setParameter('price', 6)).toEqual([]);
    expect(runtime.evaluate(node.value!)).toBe(21);
    expect(runtime.setParameter('rate', 4)).toEqual([]);
    expect(runtime.evaluate(node.value!)).toBe(28);
    runtime.dispose();
    expect(analyzeLocalSource(source, options).diagnostics).toEqual([]);
    expect(compileLocal(source).ok).toBe(false);
    const plain = compileLocal('# Plain');
    expect(plain.ok && Object.hasOwn(plain.document, 'documentExpressions')).toBe(false);
    const literal = compileLocal('~~~\n{{ subtotal(rate) }}\n~~~', options);
    expect(literal.ok && literal.document.nodes[0].value).toContain('subtotal(rate)');
  });

  it.each(['v2', 'v3'] as const)('isolates exact hits, body changes, edits and unconfigured documents (%s)', (backend) => {
    const session = createLocalCompileSession({ backend });
    try {
      expect(evalLastInterpolation(session.compile(source, options))).toBe(15);
      expect(evalLastInterpolation(session.compile(source, options))).toBe(15);
      expect(session.stats.route).toBe('cached');
      const edited = source.replace('price + 1', 'price + 2');
      expect(evalLastInterpolation(session.compile(edited, options))).toBe(18);
      expect(evalLastInterpolation(session.compile(source, make('amount + rate')))).toBe(8);
      expect(session.compile(source).ok).toBe(false);
      expect(evalLastInterpolation(session.compile(source, options))).toBe(15);
      expect(session.compile('# Plain', options, 'streaming').ok).toBe(false);
    } finally { session.dispose(); }
  });

  it('checks even unused bodies; no recursion, repeated/fallible arguments, hidden names, lazy branches or arrays', () => {
    for (const body of [
      'amount * amount + rate', 'subtotal(amount) * rate', 'other(amount) * rate',
      'rate / amount', '1 / 0 + amount * rate', 'amount * rate * hidden', 'amount', 'amount * range(1, rate)',
    ]) {
      const result = compileLocal('# Plain', make(body));
      expect(result.ok, body).toBe(false);
      expect(result.diagnostics[0].code).toBe('local.options.invalid');
    }
    for (const bad of [
      'subtotal(1, 2)', 'subtotal(subtotal(1))', 'subtotal("x")', 'subtotal(false && 2)',
      'subtotal(1) + 1', 'true ? subtotal(1) : 0', 'subtotal(true ? 1 : 2)', 'subtotal([1, 2])',
    ]) {
      expect(compileLocal(source.replace('subtotal(price + 1)', bad), options).ok, bad).toBe(false);
    }
    expect(evalLastInterpolation(compileLocal(source, make('round(amount * rate, 1)')))).toBe(15);
    expect(compileLocal(source, { ...options, strict: false }).ok).toBe(false);
    expect(compileLocal(source, { ...options, sourcePhase: 'streaming' }).ok).toBe(false);
    const large = source + '\n\n' + '{{ subtotal(price) }} '.repeat(4096);
    const over = compileLocal(large, options);
    expect(over.ok).toBe(false);
    expect(over.diagnostics.some((d) => d.code.includes('budget'))).toBe(true);
  });

  it('locates compile-time and scoped errors at the authored invocation', () => {
    for (const name of ['const', 'computed']) {
      const text = '<' + name + ' name="total" value="{{ subtotal(2) }}">';
      const result = compileLocal(text, options);
      expect(result.ok).toBe(false);
      expect(result.diagnostics[0]).toMatchObject({
        code: 'local.expression.expression-unknown-function', range: { start: text.indexOf('subtotal') },
      });
    }
    const missing = 'Result {{ subtotal(missing) }}';
    expect(compileLocal(missing, options).diagnostics[0].range.start).toBe(missing.indexOf('missing'));
  });

  it('never posts executable configuration or invokes an accessor', () => {
    const fn = vi.fn();
    for (const value of [{ ...signature, fn }, Object.create(signature), Object.defineProperty({ ...signature }, 'body', { get: fn })]) {
      const malformed = { documentExpressions: { ...options.documentExpressions, functions: [value] } };
      expect(compileLocal(source, malformed).ok).toBe(false);
      const copy = structuredClone(snapshotCompileOptions(malformed));
      expect(copy).toMatchObject({ documentExpressions: null });
      expect(compileLocal(source, copy).ok).toBe(false);
    }
    expect(fn).not.toHaveBeenCalled();
  });

  it('rejects a legacy or stale worker even if the worker returns an apparently valid document', () => {
    const worker = new FakeWorker();
    const replies: LocalCompileResult[] = [];
    const scheduler = new LocalCompileScheduler({ createWorker: () => worker, onResult: (reply) => replies.push(reply.result) });
    try {
      scheduler.schedule('# Plain', options, undefined, undefined, { immediate: true });
      worker.receive(negotiatedResponse(worker.messages[0], okResult('# Plain')));
      scheduler.schedule(source, options, undefined, undefined, { immediate: true });
      worker.receive({
        id: worker.messages[1].id, ok: true, duration: 1, documentExpressionKey: options.documentExpressions.key,
        result: compileLocal(source, make('amount + rate')),
      });
      expect(replies).toHaveLength(2);
      for (const result of replies) {
        expect(result.ok).toBe(false);
        expect(result.diagnostics[0].message).toContain('document expression contract');
      }
    } finally { scheduler.dispose(); }
  });

  it('checks fallback scope even when a legacy host ignores the new option', () => {
    const replies: LocalCompileResult[] = [];
    for (const legacy of [true, false]) {
      const scheduler = new LocalCompileScheduler({
        createWorker() { throw new Error('Unavailable'); },
        ...(legacy ? { fallbackCompile: (text: string) => okResult(text) } : {}),
        onResult: (reply) => replies.push(reply.result),
      });
      try { scheduler.schedule(source, options, undefined, undefined, { immediate: true }); }
      finally { scheduler.dispose(); }
    }
    expect(replies[0].ok).toBe(false);
    expect(replies[0].diagnostics[0].message).toContain('document expression contract');
    expect(evalLastInterpolation(replies[1])).toBe(15);
  });

  it('requires matching declarations for legacy precompile and portable exports', async () => {
    const result = compileLocal(source, options);
    const plain = compileLocal('# Plain');
    if (!result.ok || !plain.ok) throw new Error('Expected valid fixture');
    await expect(serializeLocalPrecompiled(result)).rejects.toThrow(/Document expressions/);
    await expect(serializeLocalPrecompiled(plain, options)).rejects.toThrow(/Document expressions/);
    const file = await serializeLocalPrecompiled(plain);
    expect(await readLocalPrecompiled(file, '# Plain', options)).toEqual({ ok: false, reason: 'options' });
    expect(portableCompileOptions(options)).toMatchObject(options);
    const legacy = await serializeLocalPrecompiled(result, options);
    expect(await readLocalPrecompiled(legacy, source, options)).toStrictEqual({ ok: true, result });
    expect(() => createShareableHtml({ compiled: result } as Parameters<typeof createShareableHtml>[0])).toThrow(/Document expressions/);
  });
});

// ---------------------------------------------------------------------------
// Versioned document calls (v2), sessions, authoring & portable IR
// ---------------------------------------------------------------------------

const v2Offer = p4Fixture.offer as LocalDocumentExpressionOfferV2;
const v2Discount = v2Offer.functions[0];
const v2Options = { documentExpressionsV2: negotiateLocalDocumentExpressions(v2Offer) };
const v2Source = p4Fixture.source;
const v2Controls = v2Source.slice(0, v2Source.indexOf('<computed'));
const v2Changed = (body: string) => ({
  documentExpressionsV2: negotiateLocalDocumentExpressions({ ...v2Offer, functions: [{ ...v2Discount, body }] }),
});
const v2Computed = (expression: string, kind = 'computed') => `<${kind} name="total" value="{{ ${expression} }}">`;
const sliceRange = (src: string) => ({ start, end }: SourceRange) => src.slice(start, end);
const completeWithFunctions = (src: string, offset: number, opts?: LocalCompileOptions) =>
  completeRaw(src, offset, opts, { includeFunctions: true });

describe('versioned document calls (v2)', () => {
  it('keeps the v1 slot closed and rejects mixed or mislabelled declarations', () => {
    const result = compileLocal(v2Source, v2Options);
    if (!result.ok) throw new Error('fixture');
    expect(result.document.documentExpressions).toBeUndefined();
    expect(result.document.documentExpressionsV2).toEqual({
      key: v2Options.documentExpressionsV2.key, protocol: LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL_V2,
    });
    const v1 = negotiateLocalDocumentExpressions({
      ...v2Offer,
      protocols: [LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL],
      functions: [{
        name: 'double', version: '1.0.0', parameter: { name: 'amount', kind: 'number' },
        dependencies: [], result: 'number', body: 'amount * 2',
      }],
    });
    for (const value of [{ ...v2Options, documentExpressions: v1 }, { documentExpressionsV2: v1 }]) {
      const invalid = compileLocal('Plain', value as LocalCompileOptions);
      expect(invalid.ok).toBe(false);
      expect(invalid.diagnostics[0].code).toBe('local.options.invalid');
    }
    const early = Object.fromEntries([['documentExpressions', v2Options.documentExpressionsV2]]);
    expect(compileLocal(v2Source, early)).toStrictEqual(result);
  });

  it('never treats patch-v1 as v2 function support, or reuses an unconfirmed baseline', () => {
    const worker = new FakeWorker();
    const replies: LocalCompileResult[] = [];
    const scheduler = new LocalCompileScheduler({ createWorker: () => worker, onResult: (r) => replies.push(r.result) });
    try {
      scheduler.schedule(v2Source, v2Options, undefined, undefined, { immediate: true });
      worker.receive(negotiatedResponse(worker.messages[0], okResult(v2Source)));
      expect(replies[0]).toMatchObject({ ok: false, diagnostics: [{ code: 'local.worker.compile' }] });
      expect(replies[0].diagnostics[0].message).toContain('Refresh the page and Worker assets together');
      scheduler.schedule(v2Source + '!', v2Options, undefined, undefined, { immediate: true });
      expect(worker.messages).toHaveLength(2);
      const response = negotiatedResponse(worker.messages[1], compileLocal(v2Source + '!', v2Options));
      if (!response.ok) throw new Error('unexpected fixture error');
      worker.receive({ ...response, documentExpressionKey: v2Options.documentExpressionsV2.key });
      expect(replies[1]).toStrictEqual(compileLocal(v2Source + '!', v2Options));
    } finally { scheduler.dispose(); }
  });

  it('preserves the original wire contract and rejects ambiguous declarations', () => {
    expect(v2Options.documentExpressionsV2.protocol).toBe(LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL_V2);
    expect(v2Options.documentExpressionsV2.functions[0].parameters.map((p) => p.name)).toEqual(['price', 'rate']);
    expect(() => negotiateLocalDocumentExpressions({ ...v2Offer, protocols: [LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL] })).toThrow(/protocol/);
    for (const parameters of [[], [v2Discount.parameters[0], v2Discount.parameters[0]], Array(9).fill(v2Discount.parameters[0])]) {
      expect(() => negotiateLocalDocumentExpressions({ ...v2Offer, functions: [{ ...v2Discount, parameters }] })).toThrow();
    }
    expect(() => negotiateLocalDocumentExpressions({ ...v2Offer, functions: [{ ...v2Discount, dependencies: v2Discount.parameters }] })).toThrow(/shadows/);
    expect(() => negotiateLocalDocumentExpressions({ ...v2Offer, functions: [{ ...v2Discount, body: 'p'.repeat(257) }] })).toThrow(/body/);
    for (const body of [
      'price + price - rate', 'rate - price', 'price * unknown + rate',
      'discount(price, rate)', 'price - other(rate)', 'sqrt(price) + rate', 'price + 1',
    ]) {
      expect(compileLocal('Unused', v2Changed(body)).diagnostics[0].code, body).toBe('local.options.invalid');
    }
  });

  it('evaluates inline calls and derived totals against numeric oracles in both frontends', () => {
    const js = compileLocal(v2Source, v2Options, { backend: 'v2' });
    const wasm = compileLocal(v2Source, v2Options, { backend: 'v3' });
    expect(wasm).toStrictEqual(js);
    for (const result of [js, wasm]) {
      if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
      const doc = result.document;
      const node = doc.nodes.at(-1)!.children!.find((item) => item.type === 'interpolation')!;
      expect(doc.dependencies?.[node.id]).toEqual(['price', 'rate']);
      expect(doc.computations?.total.dependencies).toEqual(['price', 'rate']);
      expect(doc.computations?.total.source).toBe('(price) * (1 - (rate) / 100)');
      const runtime = createLocalRuntime(doc);
      try {
        for (const { rate, total } of p4Fixture.values) {
          expect(runtime.setParameter('rate', rate)).toEqual([]);
          expect(runtime.evaluate(node.value!)).toBe(total);
          expect(runtime.evaluate('total')).toBe(total);
        }
      } finally { runtime.dispose(); }
      expect(doc.source).toBe(v2Source);
    }
  });

  it('preserves grouping and reports exact authored slots after CRLF, CJK and astral characters', () => {
    for (const { expression, error, range } of p4Fixture.calls) {
      const text = v2Controls + '\r\n报价 🧾 {{ ' + expression + ' }}';
      const base = text.indexOf(expression);
      const result = compileLocal(text, v2Options);
      if (error) {
        expect(result.diagnostics[0], expression).toMatchObject({
          code: error, range: { start: base + range[0], end: base + range[1] },
        });
        expect(result.ok).toBe(false);
      } else expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
      expect(compileLocal(text, v2Options, { backend: 'v2' })).toStrictEqual(result);
    }
  });

  it('checks a derived signature before a binary operator can blame the wrong operand', () => {
    const text = '<number bind="price" label="Price" initial="200">\r\n'
      + '<input bind="rate" label="Rate" initial="15">\r\n'
      + v2Computed('discount(price, rate)');
    const start = text.lastIndexOf('rate');
    for (const backend of ['v2', 'v3'] as const) {
      const result = compileLocal(text, v2Changed('price - rate'), { backend });
      expect(result.diagnostics[0]).toMatchObject({
        code: 'local.expression.expression-type', range: { start, end: start + 4 },
      });
    }
  });

  it('resolves consts, rejects dynamic reads and cycles, and keeps body captures out of source ranges', () => {
    const good = compileLocal('<const name="cost" value="{{ 200 }}">\n' + v2Computed('discount(cost, 15)', 'const'), v2Options);
    expect(good.ok && good.document.computations?.total.value).toBe(170);
    const dynamic = v2Controls + v2Computed('discount(200, rate)', 'const');
    const start = dynamic.lastIndexOf('rate');
    expect(compileLocal(dynamic, v2Options).diagnostics[0]).toMatchObject({
      code: 'local.computation.const', range: { start, end: start + 4 },
    });
    const cycle = v2Computed('discount(price, 15)') + '\n<computed name="price" value="{{ total }}">';
    expect(compileLocal(cycle, v2Options).diagnostics[0].code).toBe('local.computation.cycle');
    const captures = {
      documentExpressionsV2: negotiateLocalDocumentExpressions({
        ...v2Offer,
        functions: [{ ...v2Discount, parameters: [v2Discount.parameters[0]], dependencies: [v2Discount.parameters[1]] }],
      }),
    };
    for (const text of ['{{ discount(200) }}', v2Computed('discount(200)')]) {
      const result = compileLocal(text, captures);
      expect(result.ok).toBe(false);
      const { start: s, end: e } = result.diagnostics[0].range;
      expect(text.slice(s, e)).toBe('discount');
    }
  });
});

const longV2Source = ['# Quote', 'Notes 🧾', v2Source, ...Array.from({ length: 24 }, (_, i) => 'Detail ' + i)].join('\r\n\r\n');

function v2SessionEdits() {
  const list: [string, LocalCompileOptions | undefined][] = [[longV2Source, v2Options]];
  const other = v2Changed('price * (100 - rate) / 100');
  let seed = 0x504401;
  for (let i = 0; i < 24; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    let text = longV2Source.replace('Notes', 'Notes ' + i).replace('initial="15"', 'initial="' + (seed % 50) + '"');
    if (i % 6 === 2) text = text.replace('price, rate', 'price');
    if (i % 6 === 3) text = text.replace('price, rate', 'price, missing');
    if (i % 6 === 4) text = text.replace('bind="rate"', 'bind="other"');
    if (i % 6 === 5) text = text.replace('price, rate', 'price, total');
    list.push([text, v2Options], [text, other], [text, undefined], [text, v2Options], [longV2Source, v2Options]);
  }
  return list;
}

describe.each(['v2', 'v3'] as const)('declaration-aware %s sessions', (backend) => {
  it('reuses unaffected syntax and semantics on source edits and declaration changes', () => {
    const session = createLocalCompileSession({ backend });
    try {
      const revised = longV2Source.replace('Notes', 'Terms');
      for (const [i, [text, config]] of ([
        [longV2Source, v2Options], [revised, v2Options], [revised, v2Changed('price * (100 - rate) / 100')],
        [revised, v2Options], [revised.replace('initial="15"', 'initial="20"'), v2Options],
      ] as const).entries()) {
        const result = session.compile(text, config);
        expect(result).toStrictEqual(compileLocal(text, config, { backend }));
        expect(result.ok).toBe(true);
        if (i > 0) {
          expect(session.stats.reusedBlocks, JSON.stringify(session.stats)).toBeGreaterThan(0);
          expect(session.stats.semanticTasks?.reused, JSON.stringify(session.stats)).toBeGreaterThan(0);
        }
        if (i === 2 || i === 3) {
          expect(session.stats).toMatchObject({ mode: 'incremental', compiledCharacters: 0, sessionReason: 'declarations' });
        }
      }
    } finally { session.dispose(); }
  });

  it('agrees with cold IR, diagnostics and author analysis after repair, removal and restoration', () => {
    const session = createLocalCompileSession({ backend });
    try {
      for (const [text, config] of v2SessionEdits()) {
        const result = session.compile(text, config);
        const cold = compileLocal(text, config, { backend });
        expect(result).toStrictEqual(cold);
        expect(analyzeResult(text, config, result)).toStrictEqual(analyzeResult(text, config, cold));
      }
    } finally { session.dispose(); }
  }, 30000);

  it('negotiates patches only under the exact declaration key and clears stale document baselines', () => {
    const worker = new FakeWorker();
    const replies: LocalCompileResult[] = [];
    const frames: LocalCompileWorkerResponse[] = [];
    const scope: LocalCompileWorkerScope = {
      onmessage: null, postMessage(message) { frames.push(structuredClone(message)); },
    };
    const control = startLocalCompileWorker(scope, { backend, maxDocuments: 1 });
    const scheduler = new LocalCompileScheduler({ createWorker: () => worker, onResult: (reply) => replies.push(reply.result) });
    try {
      const next = longV2Source.replace('Notes', 'Other notes');
      for (const [i, [documentId, text, config]] of ([
        ['a', longV2Source, v2Options], ['a', next, v2Options], ['a', next, v2Changed('price - rate')],
        ['a', next.replace('price, rate', 'price'), v2Options], ['b', '# Other', undefined], ['a', longV2Source, v2Options],
      ] as const).entries()) {
        scheduler.schedule(text, config, undefined, undefined, { immediate: true, documentId });
        const request = structuredClone(worker.requests.at(-1)!);
        expect('edit' in request).toBe(i === 1);
        if (i === 1) {
          scope.onmessage!({ data: { ...request, optionsKey: 'different' } });
          expect(frames.pop()).toMatchObject({ ok: false, retryFull: true });
        }
        request.includeAuthorAnalysis = true;
        scope.onmessage!({ data: request });
        const frame = frames.pop()!;
        expect(frame.ok).toBe(true);
        if (i === 1) expect(frame).toMatchObject({ patch: { kind: 'result-patch' }, documentExpressionKey: v2Options.documentExpressionsV2.key });
        if (i === 2) expect(frame).toMatchObject({ incremental: { sessionReason: 'declarations', compiledCharacters: 0 } });
        const cold = compileLocal(text, config, { backend });
        if (frame.ok) expect(frame.analysis).toStrictEqual(analyzeResult(text, config, cold));
        worker.receive(frame);
        expect(replies[i]).toStrictEqual(cold);
      }
    } finally { control.dispose(); scheduler.dispose(); }
  });
});

describe('public author signatures, references and exact edits', () => {
  const signature = 'discount(price: number, rate: number): number';

  function applyFix(source: string, opts: LocalCompileOptions = v2Options) {
    const analysis = analyzeLocalSource(source, opts);
    const fix = analysis.diagnostics.map((d) => localQuickFixForDiagnostic(source, analysis, d)).find((item) => !!item);
    if (!fix) throw new Error(JSON.stringify(analysis.diagnostics));
    const text = source.slice(0, fix.range.start) + fix.text + source.slice(fix.range.end);
    expect(compileLocal(text, opts).diagnostics).toEqual([]);
    return { fix, text };
  }

  it('retains the closed public completion set until function support is requested', () => {
    const text = v2Controls + '{{ dis';
    expect(completeRaw(text, text.length, v2Options)).not.toContainEqual(expect.objectContaining({ kind: 'function' }));
    expect(completeWithFunctions(text, text.length, v2Options)).toContainEqual(expect.objectContaining({ kind: 'function' }));
  });

  it('returns only host metadata and raw references, including declarations removed by semantic lowering', () => {
    const analysis = analyzeLocalSource(v2Source, v2Options);
    expect(analysis.diagnostics).toEqual([]);
    const fn = analysis.functions![0];
    expect(fn).toMatchObject({ signature, origin: 'host', version: '1.0.0', protocol: v2Offer.protocols[0] });
    expect(fn).not.toHaveProperty('body');
    expect(fn.calls.map((call) => sliceRange(v2Source)(call.nameRange))).toEqual(['discount', 'discount']);
    expect(fn.calls.map((call) => call.nameRange.start)).toEqual([v2Source.indexOf('discount'), v2Source.lastIndexOf('discount')]);
    for (const call of fn.calls) {
      expect(call.args.map(sliceRange(v2Source))).toEqual(['price', 'rate']);
      expect(localSignatureAt(analysis, call.nameRange.start)?.activeParameter).toBeNull();
      expect(localSignatureAt(analysis, call.open + 1)?.activeParameter).toBe(0);
      expect(localSignatureAt(analysis, call.commas[0] + 1)?.activeParameter).toBe(1);
      expect(localSignatureAt(analysis, call.close!)?.activeParameter).toBe(1);
      expect(localSignatureAt(analysis, call.range.end)).toBeUndefined();
    }
    expect(validAuthorFunctions(structuredClone(analysis.functions!), v2Source, v2Options.documentExpressionsV2)).toBe(true);
    const malformed = structuredClone(analysis.functions!);
    malformed[0].calls[0].commas[0]++;
    expect(validAuthorFunctions(malformed, v2Source, v2Options.documentExpressionsV2)).toBe(false);
    for (const backend of ['v2', 'v3'] as const) {
      const result = compileLocal(v2Source, v2Options, { backend });
      if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
      expect(analyzeLocalSource(v2Source, v2Options, { document: result.document, diagnostics: false })).toStrictEqual(analysis);
    }
    for (const name of ['price', 'rate']) {
      const binding = analysis.bindings.find((b) => b.name === name)!;
      expect(binding.references.map(sliceRange(v2Source))).toEqual([name, name]);
    }
    expect(analyzeLocalSource(v2Source).functions).toBeUndefined();
  });

  it('offers only legal completions and moves the caret into a newly inserted call', () => {
    for (const text of ['中文🧾 {{ dis', '<computed name="total" value="{{ dis', '<const name="final" value="{{ dis']) {
      const items = completeWithFunctions(text, text.length, v2Options);
      expect(items).toContainEqual({
        label: 'discount', detail: signature, kind: 'function', insertText: 'discount()',
        cursorOffset: 9, range: { start: text.length - 3, end: text.length },
      });
    }
    const filled = '{{ discount(price, rate) }}';
    expect(completeWithFunctions(filled, 6, v2Options)).toContainEqual(expect.objectContaining({ insertText: 'discount' }));
    for (const text of [
      'ordinary dis', '{{ "dis', '{{ min(dis', '{{ 2 + dis', '<number label="{{ dis',
      '<number bind="{{ dis', '<computed name="x" value="{{ &quot;dis', '~~~\n{{ dis\n~~~', String.raw`\{{ dis`,
    ]) {
      expect(completeWithFunctions(text, text.indexOf('dis') + 3, v2Options).filter((item) => item.kind === 'function'), text).toEqual([]);
    }
    const prefix = v2Controls + '{{ discount(price, ra';
    expect(completeWithFunctions(prefix, prefix.length, v2Options).map((c) => c.label)).toContain('rate');
  });

  it('tracks the active argument after nested commas, quoted commas, entities and unclosed input', () => {
    for (const text of [
      '前缀🧾\r\n\r\n{{ discount(max(42, 90), ra',
      '{{ discount("string,)", ra }}',
      '<computed name="cost" value="{{ discount(&quot;x,y&quot;, ra) }}">',
      '<computed name="cost" value="{{ discount(price, ra">',
    ]) {
      const analysis = analyzeLocalSource(text, v2Options);
      const help = localSignatureAt(analysis, text.lastIndexOf('ra') + 2);
      expect(help?.activeParameter, text).toBe(1);
      expect(sliceRange(text)(help!.call.args[1])).toBe('ra');
      expect(validAuthorFunctions(analysis.functions!, text, v2Options.documentExpressionsV2)).toBe(true);
    }
  });

  it('does not carry a literal opening into later prose or offer calls in strings and larger expressions', () => {
    for (const text of [
      '{{ "{{ dis" }}', '{{ "unfinished {{ dis', '<computed name="cost" value="{{ &quot;{{ dis&quot; }}">',
      '{{ dis + 2 }}', '{{ discount(price, rate) + 2 }}',
    ]) {
      const at = text.indexOf('dis') + 3;
      expect(completeWithFunctions(text, at, v2Options).filter((item) => item.kind === 'function'), text).toEqual([]);
    }
    for (const literal of ['~~~\n{{ price\n~~~', '<!-- {{ price -->']) {
      const text = v2Controls + literal + '\n\npr';
      expect(completeWithFunctions(text, text.length, v2Options), text).toEqual([]);
    }
  });

  it('keeps function parameters, strings, opaque bodies, macro locals and code out of a document rename', () => {
    const outside = [
      '文字 price discount(price, rate)',
      '{{ "price" }}',
      '~~~rmd\n{{ discount(price, rate) }}\n~~~',
      '<raw-test>\n{{ discount(price, rate) }}\n</raw-test>',
      '<macro name="local">\n<number bind="price" label="Local">\n{{ price }}\n</macro>',
    ].join('\r\n\r\n');
    const opts: LocalCompileOptions = {
      ...v2Options,
      hostComponents: [{ name: 'raw-test', form: 'container', props: {}, body: 'raw' }],
    };
    const text = '<!-- rhemlet: local-draft-4 + macros -->\r\n' + v2Source + '\r\n\r\n' + outside;
    const analysis = analyzeLocalSource(text, opts);
    expect(analysis.functions![0].calls).toHaveLength(2);
    expect(analysis.bindings.find((b) => b.name === 'price')!.references.map(sliceRange(text))).toEqual(['price', 'price']);
    const renamed = renameLocalBinding(text, 'price', 'subtotal', opts);
    expect(renamed.source.endsWith(outside)).toBe(true);
    expect(renamed.edits).toHaveLength(3);
    expect(renamed.source.match(/discount\(subtotal, rate\)/g)).toHaveLength(2);
    expect(() => renameLocalBinding(text, 'price', 'rate', opts)).toThrow(/already exists/);
    expect(completeWithFunctions(text, text.lastIndexOf('discount(') + 3, opts)).toEqual([]);
  });

  it('supports v1 without fabricating references for an implicit capture', () => {
    const fn = v2Offer.functions[0];
    const opts = {
      documentExpressions: negotiateLocalDocumentExpressions({
        ...v2Offer,
        protocols: [LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL],
        functions: [{
          name: fn.name, version: fn.version, parameter: fn.parameters[0], dependencies: [fn.parameters[1]],
          body: fn.body, result: 'number',
        }],
      }),
    };
    const source = v2Controls + '{{ discount(price) }}';
    const analysis = analyzeLocalSource(source, opts);
    expect(analysis.functions![0]).toMatchObject({ dependencies: ['rate'], signature: 'discount(price: number): number' });
    expect(analysis.bindings.find((b) => b.name === 'rate')!.references).toEqual([]);
    const attr = '<computed name="total" value="{{ dis';
    expect(completeWithFunctions(attr, attr.length, opts).filter((item) => item.kind === 'function')).toEqual([]);
    expect(() => renameLocalBinding(source, 'rate', 'newRate', opts)).toThrow();
  });

  it('offers exact quick fixes and leaves ambiguous diagnostics untouched', () => {
    for (const [args, fixed, kind] of [
      ['price', 'price, rate', 'insert-argument'],
      ['price, rate, 5', 'price, rate', 'remove-argument'],
      ['price, "0"', 'price, 0', 'unquote-number'],
      ['price, &quot;2&quot;', 'price, 2', 'unquote-number'],
    ]) {
      const source = v2Controls + '<computed name="cost" value="{{ discount(' + args + ') }}">';
      const { fix, text } = applyFix(source);
      expect(fix.kind).toBe(kind);
      expect(text).toBe(source.replace(args + ')', fixed + ')'));
    }
    const typo = '<number bind="amount" lable="Cost">';
    expect(applyFix(typo, {}).text).toBe(typo.replace('lable', 'label'));
    for (const text of [
      '{{ discount(10) }}', '{{ discount() }}', '{{ discount(20, "ten") }}',
      '<input bind="rate" label="Not numeric">\n\n{{ discount(10) }}',
      '<number bind="amount" label="X" lable="Cost">',
    ]) {
      const analysis = analyzeLocalSource(text, v2Options);
      expect(analysis.diagnostics.length).toBeGreaterThan(0);
      expect(localQuickFixForDiagnostic(text, analysis, analysis.diagnostics[0])).toBeUndefined();
    }
  });
});

describe('portable numeric declarations', () => {
  const different = v2Changed('price - rate');
  const compiledResult = compileLocal(v2Source, v2Options);
  if (!compiledResult.ok) throw new Error(JSON.stringify(compiledResult.diagnostics));
  const compiled = compiledResult;

  function tamper(file: string, mutate: (result: Extract<LocalCompileResult, { ok: true }>) => void) {
    const [header, payload] = file.split('\n');
    const altered = JSON.parse(payload);
    mutate(altered);
    const text = JSON.stringify(altered);
    return JSON.stringify({ ...JSON.parse(header), checksum: createHash('sha256').update(text).digest('hex') }) + '\n' + text;
  }

  for (const phase of [undefined, 'final'] as const) {
    it('seals both one-shot and session function IR: ' + (phase ?? 'implicit'), async () => {
      const opts = { ...v2Options, ...(phase && { sourcePhase: phase }) };
      const session = createLocalCompileSession();
      try {
        for (const item of [compileLocal(v2Source, opts), session.compile(v2Source, opts)]) {
          if (!item.ok) throw new Error(JSON.stringify(item.diagnostics));
          const file = await serializeLocalPrecompiled(item, opts);
          expect(await readLocalPrecompiled(file, v2Source, opts)).toStrictEqual({ ok: true, result: item });
          const html = createShareableHtml({
            source: v2Source, compiled: item, title: 'Quote', css: 'body{}', staticMarkup: '<p>170</p>',
            compileOptions: opts, runtimeScript: JSON.stringify(OFFLINE_IR_PIN),
            state: createLocalStateFile(item.document, item.document.initialState),
          });
          expect(html).toContain('"precompiled":');
          expect(html).not.toContain(OFFLINE_IR_PIN);
        }
      } finally { session.dispose(); }
    });
  }

  it('rejects stale cached values for a numeric constant', async () => {
    const text = '<const name="base" value="{{ 200 }}">\n<const name="quote" value="{{ discount(base, 15) }}">';
    const result = compileLocal(text, v2Options);
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    const file = await serializeLocalPrecompiled(result, v2Options);
    const changed = tamper(file, ({ document }) => { document.computations!.quote.value = 185; });
    expect(await readLocalPrecompiled(changed, text, v2Options)).toEqual({ ok: false, reason: 'corrupt' });
  });

  it('requires exact lowering and complete read sets even with a matching transport checksum', async () => {
    const file = await serializeLocalPrecompiled(compiled, v2Options);
    expect(await readLocalPrecompiled(file, v2Source, structuredClone(v2Options))).toStrictEqual({ ok: true, result: compiled });
    expect(await readLocalPrecompiled(file, v2Source, different)).toEqual({ ok: false, reason: 'options' });
    expect(await readLocalPrecompiled(file, v2Source)).toEqual({ ok: false, reason: 'options' });
    for (const bad of [
      tamper(file, ({ document }) => { delete document.documentExpressionsV2; }),
      tamper(file, ({ document }) => {
        Object.assign(document, { documentExpressions: document.documentExpressionsV2 });
        delete document.documentExpressionsV2;
      }),
      tamper(file, ({ document }) => { document.documentExpressionsV2 = { ...document.documentExpressionsV2!, key: 'other' }; }),
      tamper(file, ({ document }) => { Object.assign(document.documentExpressionsV2!, { protocol: 'rhemlet-document-expressions/v1' }); }),
      tamper(file, ({ document }) => { delete document.dependencies; }),
      tamper(file, ({ document }) => { delete document.bindings.rate; }),
      tamper(file, ({ document }) => { document.computations!.total.dependencies.pop(); }),
      tamper(file, ({ document }) => { document.computations!.total.source = 'price - rate'; }),
      tamper(file, ({ document }) => { document.nodes.at(-1)!.children!.find((n) => n.type === 'interpolation')!.value = 'price - rate'; }),
    ]) expect(await readLocalPrecompiled(bad, v2Source, v2Options)).toEqual({ ok: false, reason: 'corrupt' });
    await expect(serializeLocalPrecompiled(compiled, different)).rejects.toThrow(/Document expressions/);
  });

  it('restores an exact Worker artifact; a changed contract or missing dependency uses source instead', async () => {
    const file = await serializeLocalPrecompiled(compiled, v2Options);
    const stale = tamper(file, ({ document }) => { delete document.dependencies; });
    for (const [payload, config, hit] of [[file, v2Options, true], [file, different, false], [stale, v2Options, false]] as const) {
      const responses: LocalCompileResponse[] = [];
      const scope: LocalCompileWorkerScope = { onmessage: null, postMessage: (frame) => responses.push(frame) };
      const worker = startLocalCompileWorker(scope, { loadPrecompiled: () => payload });
      try {
        scope.onmessage!({ data: { id: 1, source: v2Source, options: config, documentId: 'quote', revision: 1, includeAuthorAnalysis: true } });
        await vi.waitFor(() => expect(responses).toHaveLength(1));
        const frame = responses[0];
        if (!frame.ok) throw new Error(frame.message);
        expect(frame.result).toStrictEqual(compileLocal(v2Source, config));
        expect(frame.incremental?.route === 'precompiled').toBe(hit);
        expect(frame.documentExpressionKey).toBe(config.documentExpressionsV2.key);
        expect(frame.analysis?.tokens.length).toBeGreaterThan(0);
      } finally { worker.dispose(); }
    }
  });

  it('exports script-free static output and pins interactive IR to verified declarations', () => {
    const config = getDefaultLocalConfig();
    const document = compiled.document;
    const plan = { document, config, target: 'static' as const };
    expect(createLocalExportPlan({ ...plan, compileOptions: v2Options }).ok).toBe(true);
    expect(createLocalExportPlan({ ...plan, compileOptions: different }).ok).toBe(false);
    const input = {
      compiled, title: 'Quote', source: v2Source, css: 'body{}', staticMarkup: '<p>170</p>',
      compileOptions: v2Options, state: createLocalStateFile(document, document.initialState),
    };
    const html = createShareableHtml({ ...input, mode: 'static' });
    expect(html).toContain('<p>170</p>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('documentExpressions');
    expect(() => createShareableHtml({ ...input, mode: 'static', compileOptions: different })).toThrow(/Document expressions/);
    const interactive = createShareableHtml({ ...input, mode: 'interactive', runtimeScript: JSON.stringify(OFFLINE_IR_PIN) });
    expect(interactive).toContain('"precompiled":');
    expect(interactive).toContain(v2Options.documentExpressionsV2.key);
    expect(interactive).not.toContain(OFFLINE_IR_PIN);
  });
});
