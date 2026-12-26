import { describe, expect, it } from 'vitest';
import { localCompileOptionsKey, readLocalCompileOptions } from '../src/assemblies/default-options';
import { DEFAULT_LOCAL_BUILD_BUDGETS, collectLocalBuildResources } from '../src/build';
import { CompilerConfigurationError, createCompiler } from '../src/compiler/index';
import { MINIMAL_CHECKS, toCompileResult } from '../src/compiler/result';
import { createStandardCompiler } from '../src/compiler/standard';
import {
  MAX_LOCAL_ARRAY_LENGTH,
  MAX_LOCAL_DIAGNOSTICS,
  MAX_LOCAL_STRING_LENGTH,
} from '../src/contracts/limits';
import { createLocalExportPlan, readLocalExportResources } from '../src/export';
import {
  LOCAL_DIAGNOSTIC_CODES,
  compileExpression,
  compileLocal,
  countLocalCodePoints,
  createLocalRuntime,
  formatLocalDiagnostic,
  isLocalDiagnosticCode,
  localDiagnosticTemplate,
  localDiagnosticTemplateKeys,
} from '../src/local';
import { LOCAL_RECOVERY_STRATEGY_VERSION } from '../src/local/configuration/options-core';
import { localValueBudgetError } from '../src/local/evaluation/expression/compile';
import { parseLocal, type ParsedLocal } from '../src/local/parsing/parser';
import type {
  Diagnostic,
  LocalCompileOptions,
  LocalCompileResult,
  LocalNode,
  LocalRecovery,
} from '../src/local/types';
import { createLocalConfig } from '../src/sdk/config';
import type { LocalStyleResource } from '../src/sdk/theme';
import existingCodes from './fixtures/diagnostic-codes-0.4.json';

interface TreeNode {
  type: string;
  depth?: number;
  name?: string;
  value?: string;
  children?: readonly TreeNode[];
}

const flatten = (nodes: readonly LocalNode[]): LocalNode[] => nodes.flatMap((node) => [node, ...flatten(node.children ?? [])]);
const flattenTree = (nodes: readonly TreeNode[]): TreeNode[] => nodes.flatMap((node) => [node, ...flattenTree(node.children ?? [])]);
const loose = { strict: false } as const;

const RECOVERY_WARNING_CODES = [
  'local.recovery.unclosed',
  'local.recovery.mismatch',
  'local.recovery.stray-close',
  'local.html.repair',
  'local.html.literal',
] as const;

const RECOVERY_WARNING_CODE_SET = new Set<string>(RECOVERY_WARNING_CODES);

const recoveryKey = (code: string, range: { start: number; end: number }): string => `${code}@${range.start}-${range.end}`;

function recoveryWarningsFrom(diagnostics: readonly Diagnostic[]): Diagnostic[] {
  return diagnostics.filter(
    (diagnostic) => diagnostic.severity === 'warning' && RECOVERY_WARNING_CODE_SET.has(diagnostic.code),
  );
}

function expectWarningMatchesRecovery(warning: Diagnostic, code: string, range: { start: number; end: number }): void {
  expect(warning).toMatchObject({ code, severity: 'warning', range });
  expect(warning.messageKey).toBeTypeOf('string');
  expect(warning.messageKey!.length).toBeGreaterThan(0);
  const zh = formatLocalDiagnostic(warning, 'zh');
  expect(zh).toMatch(/[㐀-鿿]/);
  expect(zh).not.toBe(warning.message);
}

/**
 * Assert the exact one-warning-per-finalized-recovery contract: no recovery is
 * silent, no recovery warns twice, and every warning points at its cause range
 * with a registered, localized message.
 */
function expectRecoveryWarnings(parsed: ParsedLocal): Diagnostic[] {
  const recoveries = parsed.recoveries ?? [];
  const identities = new Set(recoveries.map((recovery) => [
    recoveryKey(recovery.code, recovery.causeRange),
    recovery.affectedRange.start,
    recovery.affectedRange.end,
    recovery.boundary,
  ].join(':')));
  const recoveryKeys = new Set(recoveries.map((recovery) => recoveryKey(recovery.code, recovery.causeRange)));
  const warnings = recoveryWarningsFrom(parsed.diagnostics);
  expect(warnings).toHaveLength(identities.size);
  for (const warning of warnings) {
    expect(recoveryKeys.has(recoveryKey(warning.code, warning.range))).toBe(true);
    expect(warning.messageKey).toBeTypeOf('string');
    expect(warning.messageKey!.length).toBeGreaterThan(0);
    const zh = formatLocalDiagnostic(warning, 'zh');
    expect(zh).toMatch(/[㐀-鿿]/);
    expect(zh).not.toBe(warning.message);
  }
  return warnings;
}

function compiledOk(source: string) {
  const result = compileLocal(source);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return { document: result.document, diagnostics: result.diagnostics };
}

describe('loose RMD structure recovery', () => {
  it.each(['pre', 'code', 'script', 'style', 'xmp'])('keeps an unclosed raw HTML %s region opaque across blank lines', (tag) => {
    const source = `<${tag}>\nliteral\n\n## Still raw\n\n<counter bind="hidden" label="Hidden" initial="1">`;
    const parsed = parseLocal(source, loose);
    expect(parsed.diagnostics.some((diagnostic) => diagnostic.severity === 'error')).toBe(false);
    const nodes = flatten(parsed.nodes);
    expect(nodes.some((item) => item.name === 'counter')).toBe(false);
    expect(nodes.some((item) => item.type === 'heading')).toBe(false);
    expect(parsed.recoveries?.length).toBeGreaterThan(0);
    expect(expectRecoveryWarnings(parsed).length).toBeGreaterThan(0);
  });

  it('charges unmatched closing-tag searches against the work budget', () => {
    const source = '<card>\n'.repeat(1000) + '</unknown>\n'.repeat(1000);
    const parsed = parseLocal(source, { strict: false, limits: { maxParseWork: source.length * 12 } });
    expect(parsed.diagnostics.some((diagnostic) => diagnostic.code === 'local.budget' && diagnostic.severity === 'error')).toBe(true);
    expect(parsed.nodes).toEqual([]);
    expect(parsed.recoveries).toBeUndefined();
    expect(recoveryWarningsFrom(parsed.diagnostics)).toEqual([]);
  });

  it('preserves the serialized field order of parser diagnostics', () => {
    const diagnostic = compileLocal('<card>').diagnostics[0];
    expect(Object.keys(diagnostic)).toEqual([
      'code', 'message', 'severity', 'range', 'line', 'column', 'messageKey', 'phase', 'recoverable', 'params',
    ]);
  });

  it('resynchronizes an unclosed container at a later ATX heading', () => {
    const source = '前文\n\n<card>\n片段 {{ hidden }}\n\n## 后续\n\n后文 **粗体**';
    const parsed = parseLocal(source, loose);

    expect(parsed.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    expect(parsed.recoveries).toHaveLength(1);
    expect(parsed.recoveries?.[0].code).toBe('local.recovery.unclosed');
    expect(parsed.recoveries?.[0].boundary).toBe('heading');
    expect(parsed.recoveries?.[0].affectedRange).toEqual({
      start: source.indexOf('<card>'),
      end: source.indexOf('## 后续'),
    });
    const warnings = expectRecoveryWarnings(parsed);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: 'local.recovery.unclosed',
      severity: 'warning',
      range: { start: source.indexOf('<card>'), end: source.indexOf('<card>') + '<card>'.length },
    });
    expect(warnings[0].line).toBe(3);
    expect(warnings[0].column).toBe(1);

    const all = flatten(parsed.nodes);
    expect(all.some((node) => node.name === 'card')).toBe(false);
    expect(all.some((node) => node.type === 'interpolation')).toBe(false);
    expect(all.find((node) => node.type === 'heading')?.depth).toBe(2);
    expect(all.some((node) => node.type === 'strong')).toBe(true);
  });

  it('resynchronizes at a root heading after a list that the blank line closed', () => {
    const source = '<alert>\nx\n\n- item\n\n## real\n\nok';
    const parsed = parseLocal(source, loose);
    expect(parsed.recoveries).toHaveLength(1);
    expect(parsed.recoveries?.[0].boundary).toBe('heading');
    expect(parsed.recoveries?.[0].affectedRange).toEqual({ start: 0, end: source.indexOf('## real') });
    expect(flatten(parsed.nodes).find((node) => node.type === 'heading')?.depth).toBe(2);
  });

  it('keeps a legally paired container and undamaged loose sources free of recovery warnings', () => {
    const source = '<card>\n\n## 内部\n\n正文\n\n</card>\n\n后文';
    const parsed = parseLocal(source, loose);

    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.recoveries).toBeUndefined();
    expect(expectRecoveryWarnings(parsed)).toEqual([]);
    const card = parsed.nodes.find((node) => node.name === 'card');
    expect(card).toBeTruthy();
    expect(flatten(card?.children ?? []).find((node) => node.type === 'heading')?.depth).toBe(2);

    const compiled = createStandardCompiler(loose).compile('# Title');
    expect(compiled.ok).toBe(true);
    expect(compiled.status).toBe('valid');
    expect(recoveryWarningsFrom(compiled.diagnostics)).toEqual([]);
  });

  it('uses an outer closing tag to rescue the outer container', () => {
    const source = '<card>\n<alert>\n内文\n</card>';
    const parsed = parseLocal(source, loose);

    expect(parsed.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    expect(parsed.recoveries).toHaveLength(1);
    expect(parsed.recoveries?.[0].code).toBe('local.recovery.mismatch');
    expect(parsed.recoveries?.[0].boundary).toBe('container-end');
    expect(parsed.recoveries?.[0].affectedRange).toEqual({
      start: source.indexOf('<alert>'),
      end: source.indexOf('</card>'),
    });
    const warnings = expectRecoveryWarnings(parsed);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: 'local.recovery.mismatch',
      severity: 'warning',
      range: { start: source.indexOf('<alert>'), end: source.indexOf('<alert>') + '<alert>'.length },
    });

    const all = flatten(parsed.nodes);
    expect(all.find((node) => node.name === 'card')).toBeTruthy();
    expect(all.some((node) => node.name === 'alert')).toBe(false);
  });

  it('degrades only an isolated closing tag', () => {
    const source = '前文\n\n</alert>\n\n后文';
    const parsed = parseLocal(source, loose);

    expect(parsed.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    expect(parsed.recoveries).toHaveLength(1);
    expect(parsed.recoveries?.[0].code).toBe('local.recovery.stray-close');
    expect(parsed.recoveries?.[0].boundary).toBe('token');
    expect(parsed.recoveries?.[0].affectedRange).toEqual({
      start: source.indexOf('</alert>'),
      end: source.indexOf('</alert>') + '</alert>'.length,
    });
    const warnings = expectRecoveryWarnings(parsed);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: 'local.recovery.stray-close',
      severity: 'warning',
      range: { start: source.indexOf('</alert>'), end: source.indexOf('</alert>') + '</alert>'.length },
    });
    expect(flatten(parsed.nodes).some((node) => node.type === 'fallback')).toBe(true);
  });

  it('does not resynchronize at a heading inside fenced code or a comment', () => {
    const fenced = '<card>\n```md\n## 代码标题\n```\n\n正文';
    const parsedFence = parseLocal(fenced, loose);
    expect(parsedFence.recoveries?.[0].code).toBe('local.recovery.unclosed');
    expect(parsedFence.recoveries?.[0].boundary).toBe('eof');
    expect(parsedFence.recoveries?.[0].affectedRange.end).toBe(fenced.length);
    expect(flatten(parsedFence.nodes).some((node) => node.type === 'heading')).toBe(false);
    expect(expectRecoveryWarnings(parsedFence)).toHaveLength(1);

    const commented = '<card>\n<!--\n## 注释标题\n-->\n\n正文';
    const parsedComment = parseLocal(commented, loose);
    expect(parsedComment.recoveries?.[0].code).toBe('local.recovery.unclosed');
    expect(parsedComment.recoveries?.[0].boundary).toBe('eof');
    expect(parsedComment.recoveries?.[0].affectedRange.end).toBe(commented.length);
    expect(expectRecoveryWarnings(parsedComment)).toHaveLength(1);
  });

  it('uses the conservative boundary when the opening tag is lexically incomplete', () => {
    const source = '<card title="never\n## 标题';
    const parsed = parseLocal(source, loose);

    expect(parsed.recoveries).toHaveLength(1);
    expect(parsed.recoveries?.[0].code).toBe('local.recovery.unclosed');
    expect(parsed.recoveries?.[0].boundary).toBe('eof');
    expect(parsed.recoveries?.[0].affectedRange).toEqual({ start: 0, end: source.length });
    expect(flatten(parsed.nodes).some((node) => node.type === 'heading')).toBe(false);
    const warnings = expectRecoveryWarnings(parsed);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].range).toEqual(parsed.recoveries?.[0].causeRange);
  });

  it('recovers an unknown line-leading tag but keeps inline prose lazy', () => {
    const unclosed = '<widget>\n内容\n\n## 后续';
    const parsed = parseLocal(unclosed, loose);
    expect(parsed.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    expect(parsed.recoveries).toHaveLength(1);
    expect(parsed.recoveries?.[0].code).toBe('local.recovery.unclosed');
    expect(parsed.recoveries?.[0].boundary).toBe('heading');
    const warnings = expectRecoveryWarnings(parsed);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: 'local.recovery.unclosed',
      severity: 'warning',
      range: { start: unclosed.indexOf('<widget>'), end: unclosed.indexOf('<widget>') + '<widget>'.length },
    });

    const inline = '正文 <widget> 继续';
    const prose = parseLocal(inline, loose);
    expect(prose.recoveries).toBeUndefined();
    expect(prose.diagnostics).toEqual([]);
    expect(expectRecoveryWarnings(prose)).toEqual([]);
  });

  it('keeps registered leaf components and their shape errors out of recovery', () => {
    const leaf = '<input bind="x" label="X">\n\n正文';
    const parsedLeaf = parseLocal(leaf, loose);
    expect(parsedLeaf.recoveries).toBeUndefined();
    expect(expectRecoveryWarnings(parsedLeaf)).toEqual([]);
    expect(flatten(parsedLeaf.nodes).some((node) => node.name === 'input')).toBe(true);

    const closing = '<input></input>';
    const parsedClosing = parseLocal(closing, loose);
    expect(parsedClosing.recoveries).toBeUndefined();
    expect(expectRecoveryWarnings(parsedClosing)).toEqual([]);
    expect(parsedClosing.diagnostics.some((item) => item.code === 'local.tag.mismatch')).toBe(true);
  });

  it('keeps strict diagnostics and adds no recoveries when strict is true', () => {
    const source = '<card>\n正文';
    const strict = parseLocal(source);
    expect(strict.recoveries).toBeUndefined();
    expect(expectRecoveryWarnings(strict)).toEqual([]);
    expect(strict.diagnostics.map((item) => item.code)).toContain('local.tag.unclosed');
    expect(strict.diagnostics.some((item) => item.code === 'local.tag.unclosed' && item.severity === 'error')).toBe(true);
  });

  it('preserves original UTF-16 ranges with Unicode and CRLF sources', () => {
    const source = '😀 前\r\n<card>\r\n文\r\n\r\n## 后\r\n尾';
    const parsed = parseLocal(source, loose);
    expect(parsed.recoveries).toHaveLength(1);
    expect(parsed.recoveries?.[0].code).toBe('local.recovery.unclosed');
    expect(parsed.recoveries?.[0].affectedRange).toEqual({
      start: source.indexOf('<card>'),
      end: source.indexOf('## 后'),
    });
    expect(source.slice(parsed.recoveries![0].affectedRange.start, parsed.recoveries![0].affectedRange.end))
      .toBe('<card>\r\n文\r\n\r\n');
    const warnings = expectRecoveryWarnings(parsed);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].range).toEqual(parsed.recoveries?.[0].causeRange);
    expect(source.slice(warnings[0].range.start, warnings[0].range.end)).toBe('<card>');
    expect(warnings[0].line).toBe(2);
    expect(warnings[0].column).toBe(1);
  });
});

describe('unknown components become inert fallback text', () => {
  it('preserves the whole paired region, its source position and a warning', () => {
    const source = '开头文本\n\n<fancy-box tone="x">\n内部 <input bind="hidden" label="隐藏"> 与 {{ hidden }}\n</fancy-box>\n\n<counter bind="after" label="之后">';
    const start = source.indexOf('<fancy-box');
    const end = source.indexOf('</fancy-box>') + '</fancy-box>'.length;
    const { document, diagnostics } = compiledOk(source);
    const fallback = flatten(document.nodes).find((node) => node.type === 'fallback')!;

    expect(fallback.value).toBe(source.slice(start, end));
    expect(fallback.range).toEqual({ start, end });
    expect(fallback.children).toBeUndefined();
    expect(fallback.attrs).toBeUndefined();

    const warning = diagnostics.find((diagnostic) => diagnostic.code === 'local.component.unknown')!;
    expect(warning.severity).toBe('warning');
    expect(warning.range).toEqual({ start, end });
    expect(warning.line).toBe(3);
    expect(warning.column).toBe(1);

    expect(document.bindings.hidden).toBeUndefined();
    expect(document.initialState.hidden).toBeUndefined();
    expect(flatten(document.nodes).some((node) => node.type === 'interpolation')).toBe(false);
    expect(flatten(document.nodes).filter((node) => node.type === 'component').map((node) => node.name)).toEqual(['counter']);
    expect(document.bindings.after).toBeTruthy();
  });

  it('keeps spelling suggestions and treats self-closing tags as single fallbacks', () => {
    const parsed = parseLocal('<panl>正文</panl>');
    expect(parsed.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['local.component.unknown']);
    expect(parsed.diagnostics[0].severity).toBe('warning');
    expect(parsed.diagnostics[0].message).toContain('<panel>');
    expect(parsed.nodes[0].type).toBe('fallback');

    const source = '<widget bind="ghost" label="Ghost" />\n\n<counter bind="count" label="计数">';
    const { document } = compiledOk(source);
    const fallback = flatten(document.nodes).find((node) => node.type === 'fallback')!;
    expect(fallback.value).toBe('<widget bind="ghost" label="Ghost" />');
    expect(document.bindings.ghost).toBeUndefined();
    expect(document.bindings.count).toBeTruthy();
  });

  it('keeps controls before and after a region usable', () => {
    const source = '<counter bind="before" label="前">\n\n<unknown-widget>内部 {{ absent }} 与 <slider bind="ghost" label="G"> 不执行</unknown-widget>\n\n<counter bind="after" label="后">';
    const { document } = compiledOk(source);
    const runtime = createLocalRuntime(document);
    const counters = flatten(document.nodes).filter((node) => node.name === 'counter');
    expect(counters).toHaveLength(2);
    expect(runtime.set(counters[0], 4)).toEqual([]);
    expect(runtime.snapshot().state.before).toBe(4);
    expect(runtime.snapshot().state.after).toBe(0);
    expect(runtime.snapshot().state.ghost).toBeUndefined();
    runtime.dispose();
  });

  it('never diagnoses malformed controls or expressions hidden inside a region', () => {
    const result = compileLocal('<mysterious><slider onClick="x"> 与 {{ 1 + }}</mysterious>');
    expect(result.ok).toBe(true);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['local.component.unknown']);
  });

  it('shields unknown-looking tags inside inline and fenced code', () => {
    const source = '`<phantom>{{ absent }}</phantom>`\n\n```md\n<phantom>{{ absent }}</phantom>\n```\n\n<phantom>真实区域 {{ absent }}</phantom>';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['local.component.unknown']);
    const fallbacks = flatten(parsed.nodes).filter((node) => node.type === 'fallback');
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0].value).toBe('<phantom>真实区域 {{ absent }}</phantom>');

    const comment = parseLocal('<!-- {{ absent }} <phantom>x</phantom> -->\n\n<counter bind="n" label="N">');
    expect(comment.diagnostics).toEqual([]);
    expect(flatten(comment.nodes).some((node) => node.type === 'fallback' || node.type === 'interpolation')).toBe(false);
    expect(flatten(comment.nodes).filter((node) => node.type === 'component').map((node) => node.name)).toEqual(['counter']);
  });
});

describe('footnotes compile as first-class Markdown nodes', () => {
  it('keeps references and definitions with exact offsets and inert bodies', () => {
    const source = '正文[^note]后文\n\n[^note]: 定义中的 <input bind="hidden" label="隐藏"> 与 {{ hidden }}\n';
    const { document, diagnostics } = compiledOk(source);
    const all = flatten(document.nodes);

    const reference = all.find((node) => node.type === 'footnoteReference')!;
    expect(reference.identifier).toBe('note');
    expect(reference.label).toBe('note');
    expect(reference.children).toBeUndefined();
    expect(reference.range.start).toBe(source.indexOf('[^note]'));
    expect(source.slice(reference.range.start, reference.range.end)).toBe('[^note]');

    const definition = all.find((node) => node.type === 'footnoteDefinition')!;
    expect(definition.identifier).toBe('note');
    expect(definition.range.start).toBe(source.indexOf('[^note]:'));
    expect(source.slice(definition.range.start, definition.range.end)).toBe(source.slice(source.indexOf('[^note]:')).trimEnd());

    expect(diagnostics.map((diagnostic) => diagnostic.code)).not.toContain('local.footnote.unsupported');
    expect(diagnostics).toEqual([]);
    expect(document.bindings.hidden).toBeUndefined();
    expect(all.some((node) => node.type === 'interpolation' || node.type === 'component')).toBe(false);
  });

  it('does not treat footnote syntax inside inline or fenced code as footnotes', () => {
    const source = '`[^1]` 与 `[^1]: 代码定义`\n\n```md\n[^1]\n[^1]: 代码定义\n```\n\n真实[^1]\n\n[^1]: 真实定义';
    const parsed = parseLocal(source);
    const all = flatten(parsed.nodes);
    expect(all.filter((node) => node.type === 'footnoteReference')).toHaveLength(1);
    expect(all.filter((node) => node.type === 'footnoteDefinition')).toHaveLength(1);
    expect(all.some((node) => node.type === 'fallback')).toBe(false);
    expect(flatten(parsed.nodes).some((node) => node.type === 'code')).toBe(true);
  });

  it('never executes malformed controls or expressions inside a definition', () => {
    const result = compileLocal('[^bad]: <slider onClick="x"> 与 {{ 1 + }}');
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.ok && result.document.initialState).toEqual({});
  });

  it('leaves undefined footnote references as ordinary text without warnings', () => {
    const parsed = parseLocal('这里[^missing]没有定义');
    expect(parsed.diagnostics).toEqual([]);
    expect(flatten(parsed.nodes).some((node) => node.type === 'fallback')).toBe(false);
    expect(flatten(parsed.nodes).some((node) => node.type === 'footnoteReference')).toBe(false);
    expect(flatten(parsed.nodes).filter((node) => node.type === 'text').map((node) => node.value).join('')).toContain('[^missing]');
  });
});

describe('structural errors stay fatal', () => {
  it('still rejects known-component attribute, expression and binding errors', () => {
    expect(compileLocal('<slider onClick="x">').ok).toBe(false);
    expect(compileLocal('{{ 1 + }}').ok).toBe(false);
    expect(compileLocal('<counter bind="x" label="X" min="2" max="1">').ok).toBe(false);
  });

  it('still rejects unclosed and mismatched tag structures', () => {
    const unknown = compileLocal('<mystery>\n<counter bind="x" label="X">');
    expect(unknown.ok).toBe(false);
    expect(unknown.diagnostics.map((diagnostic) => diagnostic.code)).toContain('local.tag.unclosed');

    const known = compileLocal('<card>\n正文');
    expect(known.ok).toBe(false);
    expect(known.diagnostics.map((diagnostic) => diagnostic.code)).toContain('local.tag.unclosed');

    const mismatch = compileLocal('<panel></card>');
    expect(mismatch.ok).toBe(false);
    expect(mismatch.diagnostics.map((diagnostic) => diagnostic.code)).toContain('local.tag.mismatch');
  });
});

describe('central diagnostic registry', () => {
  const compileDiagnostics = (source: string): Diagnostic[] => compileLocal(source).diagnostics;

  it('registers every message key with distinct English and Chinese templates', () => {
    expect(new Set(localDiagnosticTemplateKeys).size).toBe(localDiagnosticTemplateKeys.length);
    for (const key of localDiagnosticTemplateKeys) {
      const en = localDiagnosticTemplate(key, 'en');
      const zh = localDiagnosticTemplate(key, 'zh');
      expect(en, key).toBeTypeOf('string');
      expect(zh, key).toBeTypeOf('string');
      expect(en!.length, key).toBeGreaterThan(0);
      expect(zh!.length, key).toBeGreaterThan(0);
      expect(zh, key).toMatch(/[㐀-鿿]/);
    }
  });

  it('exposes a unique code list that contains the 0.4 compatibility surface', () => {
    expect(new Set(LOCAL_DIAGNOSTIC_CODES).size).toBe(LOCAL_DIAGNOSTIC_CODES.length);
    expect(LOCAL_DIAGNOSTIC_CODES).toEqual(expect.arrayContaining(existingCodes));
    for (const code of existingCodes) expect(isLocalDiagnosticCode(code), code).toBe(true);
    expect(LOCAL_DIAGNOSTIC_CODES).toContain('local.expression.expression-syntax');
    expect(isLocalDiagnosticCode('host.unknown')).toBe(false);
  });

  it('localizes parser, compiler, expression, LaTeX, runtime and theme diagnostics', () => {
    const diagnostics: Diagnostic[] = [
      ...compileDiagnostics('<slidr />'),
      ...compileDiagnostics('<panel title="Hello">'),
      ...compileDiagnostics('<input bind="n" label="Name" initial="abc" max-length="1">'),
      ...compileDiagnostics('{{ count + }}'),
      ...compileDiagnostics('<plot label="Curve">\n$$ y = \\int x $$\n</plot>'),
    ];
    const runtimeResult = compileLocal('<textarea bind="text" label="Text" max-length="1">');
    expect(runtimeResult.ok).toBe(true);
    if (runtimeResult.ok) {
      const runtime = createLocalRuntime(runtimeResult.document);
      try {
        const control = runtimeResult.document.nodes.find((node) => node.name === 'textarea')!;
        diagnostics.push(...runtime.set(control, '😀a'));
      } finally {
        runtime.dispose();
      }
    }

    expect(diagnostics.length).toBeGreaterThan(0);
    for (const diagnostic of diagnostics) {
      const before = structuredClone(diagnostic);
      const en = formatLocalDiagnostic(diagnostic, 'en');
      const zh = formatLocalDiagnostic(diagnostic, 'zh');
      expect(en.length).toBeGreaterThan(0);
      expect(zh).toMatch(/[㐀-鿿]/);
      expect(zh.length).toBeLessThanOrEqual(2_000);
      expect(diagnostic).toEqual(before);
      expect(LOCAL_DIAGNOSTIC_CODES).toContain(diagnostic.code);
    }
  });

  it('preserves parameters as readable context across languages', () => {
    const unknown = compileDiagnostics('<slidr />')[0];
    expect(formatLocalDiagnostic(unknown, 'en')).toContain('slider');
    expect(formatLocalDiagnostic(unknown, 'zh')).toContain('slider');

    const expression = compileDiagnostics('{{ count + }}')[0];
    expect(expression.code).toBe('local.expression.expression-syntax');
    expect(formatLocalDiagnostic(expression, 'en')).toContain('Expression error');
    expect(formatLocalDiagnostic(expression, 'zh')).toContain('表达式错误');
  });

  it('keeps unknown host diagnostics verbatim', () => {
    const host: Diagnostic = {
      code: 'host.custom',
      message: 'Host says no.',
      severity: 'warning',
      range: { start: 1, end: 2 },
      line: 1,
      column: 2,
    };
    expect(formatLocalDiagnostic(host, 'en')).toBe(host.message);
    expect(formatLocalDiagnostic(host, 'zh')).toBe(host.message);
  });

  it('keeps the default English message backwards compatible', () => {
    const diagnostic = compileDiagnostics('{{ missing }}')[0];
    expect(formatLocalDiagnostic(diagnostic)).toBe(diagnostic.message);
    expect(formatLocalDiagnostic(diagnostic, 'zh')).toContain('missing');
  });
});

describe('build and export diagnostic recoverability', () => {
  it('marks a build resource budget failure as unrecoverable with structured details', async () => {
    const root = process.cwd();
    const declared = ['first', 'second', 'third'].map((name) => ({ id: `${name}.css`, css: `.${name} { color: red; }` }));
    const collected = await collectLocalBuildResources({
      config: createLocalConfig(),
      declared,
      themes: [],
      root,
      allowlist: [root],
      budgets: { ...DEFAULT_LOCAL_BUILD_BUDGETS, maxResources: 1 },
    });

    expect(collected.resources).toHaveLength(1);
    const budget = collected.diagnostics.find((diagnostic) => diagnostic.code === 'local.build.resource-budget');
    expect(budget).toMatchObject({
      phase: 'resource',
      severity: 'error',
      recoverable: false,
      messageKey: 'local.resource.budget',
      details: { budget: 'maxResources', limit: 1, actual: 3, unit: 'files' },
    });
  });

  it('marks export resource errors as unrecoverable', () => {
    const many = Array.from({ length: 257 }, (_, index) => ({ id: `style-${index}.css`, css: '.x { color: red; }' }));
    const overEntries = readLocalExportResources(many).diagnostics;
    expect(overEntries[0]).toMatchObject({
      code: 'local.extension.resource-budget',
      phase: 'resource',
      recoverable: false,
      details: { budget: 'maxStyleEntries', limit: 256, actual: 257, unit: 'files' },
    });

    const oversized = readLocalExportResources([
      { id: 'huge.css', css: `.a { content: "${'中'.repeat(1_400_000)}"; }` },
    ]).diagnostics;
    expect(oversized[0]).toMatchObject({
      code: 'local.extension.resource-budget',
      recoverable: false,
      details: { budget: 'maxStyleBytes', limit: 4 * 1024 * 1024, unit: 'bytes' },
    });

    const tooManyResources = readLocalExportResources(
      Array.from({ length: 129 }, (_, index) => ({ id: `entry-${index}.css`, css: '.x { color: red; }' })),
    ).diagnostics;
    expect(tooManyResources[0]).toMatchObject({
      code: 'local.extension.resource-budget',
      recoverable: false,
      details: { budget: 'maxStyles', limit: 128, unit: 'files' },
    });

    const invalid = readLocalExportResources([{ id: 'remote.css', css: '.a { background: url(https://example.com/x.png); }' }]).diagnostics;
    expect(invalid[0]).toMatchObject({ code: 'local.extension.resource-invalid', phase: 'export', recoverable: false });

    const conflict = readLocalExportResources([
      { id: 'same.css', css: '.a { color: red; }' },
      { id: 'same.css', css: '.a { color: blue; }' },
    ]).diagnostics;
    expect(conflict[0]).toMatchObject({ code: 'local.extension.resource-conflict', phase: 'export', recoverable: false });
  });

  it('reports an unrecoverable export plan failure for an over-budget resource set', () => {
    const compiled = compileLocal('plain text');
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const resources: LocalStyleResource[] = Array.from({ length: 257 }, (_, index) => ({
      id: `plan-${index}.css`,
      css: '.p { color: red; }',
    }));
    const plan = createLocalExportPlan({
      document: compiled.document,
      config: createLocalConfig(),
      target: 'static',
      resources,
    });

    expect(plan.ok).toBe(false);
    const budget = plan.diagnostics.find((diagnostic) => diagnostic.code === 'local.extension.resource-budget');
    expect(budget).toMatchObject({ recoverable: false, details: { budget: 'maxStyleEntries', limit: 256, actual: 257 } });
    expect(plan.diagnostics.every((diagnostic) => diagnostic.recoverable !== true)).toBe(true);
  });
});

const AUTHOR_TEXT_CASES: [string, number][] = [
  ['😀', 1],
  ['中文', 2],
  ['é', 2],
  ['👩‍💻', 3],
  ['\ud800', 1],
];

function textareaRuntime(maxLength: number) {
  const result = compileLocal(`<textarea bind="value" label="Value" max-length="${maxLength}">`);
  if (!result.ok) throw new Error(result.diagnostics.map((item) => item.message).join('\n'));
  const runtime = createLocalRuntime(result.document);
  const control = result.document.nodes.find((node) => node.name === 'textarea')!;
  return { runtime, control };
}

describe('author-visible length counts Unicode code points', () => {
  it.each(AUTHOR_TEXT_CASES)('counts %j as %i code points', (text, length) => {
    expect(countLocalCodePoints(text)).toBe(length);
    expect(compileExpression('len(value)').evaluate({ value: text })).toBe(length);
  });

  it.each(AUTHOR_TEXT_CASES)('accepts %j at the exact code-point limit', (text, length) => {
    const result = compileLocal(`<input bind="value" label="Value" max-length="${length}" initial="${text}">`);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);

    const { runtime, control } = textareaRuntime(length);
    try {
      expect(runtime.set(control, text)).toEqual([]);
    } finally {
      runtime.dispose();
    }
  });

  it.each(AUTHOR_TEXT_CASES)('rejects one extra code point for %j', (text, length) => {
    const initial = compileLocal(`<input bind="value" label="Value" max-length="${length}" initial="${text}a">`);
    expect(initial.ok).toBe(false);
    expect(initial.diagnostics.map((item) => item.code)).toContain('local.initial.length');

    const { runtime, control } = textareaRuntime(length);
    const before = runtime.snapshot();
    try {
      const diagnostics = runtime.set(control, `${text}a`);
      expect(diagnostics).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'local.runtime.value', severity: 'error' }),
      ]));
      expect(runtime.snapshot()).toEqual(before);
    } finally {
      runtime.dispose();
    }
  });
});

describe('resource budgets stay UTF-16 code units', () => {
  it('keeps the string budget boundary inclusive', () => {
    const exact = '😀'.repeat(MAX_LOCAL_STRING_LENGTH / 2);
    expect(exact.length).toBe(MAX_LOCAL_STRING_LENGTH);
    expect(countLocalCodePoints(exact)).toBe(MAX_LOCAL_STRING_LENGTH / 2);
    expect(localValueBudgetError('a'.repeat(MAX_LOCAL_STRING_LENGTH - 1))).toBeNull();
    expect(localValueBudgetError('a'.repeat(MAX_LOCAL_STRING_LENGTH))).toBeNull();
    expect(localValueBudgetError('a'.repeat(MAX_LOCAL_STRING_LENGTH + 1))).toContain(String(MAX_LOCAL_STRING_LENGTH));
  });

  it('counts array members by UTF-16 length and items by elements', () => {
    expect(localValueBudgetError(Array.from({ length: MAX_LOCAL_ARRAY_LENGTH }, () => 'a'))).toBeNull();
    expect(localValueBudgetError(Array.from({ length: MAX_LOCAL_ARRAY_LENGTH + 1 }, () => 'a'))).not.toBeNull();
    expect(localValueBudgetError(['a'.repeat(MAX_LOCAL_STRING_LENGTH - 1)])).toBeNull();
    expect(localValueBudgetError(['a'.repeat(MAX_LOCAL_STRING_LENGTH + 1)])).not.toBeNull();
  });
});

describe('diagnostic positions stay UTF-16 while visible lengths use code points', () => {
  it('keeps CRLF as two source code units and columns UTF-16 based', () => {
    const source = 'line\r\n{{ missing }}';
    const diagnostic = compileLocal(source).diagnostics.find((item) => item.code === 'local.binding.unknown');
    expect(diagnostic).toBeDefined();
    expect(diagnostic).toMatchObject({ line: 2, column: 4, range: { start: 9 } });
    expect(source.startsWith('missing', diagnostic!.range.start)).toBe(true);
  });

  it('counts surrogate pairs as two columns but one code point', () => {
    const source = '😀 {{ missing }}';
    const diagnostic = compileLocal(source).diagnostics.find((item) => item.code === 'local.binding.unknown');
    expect(diagnostic).toMatchObject({ line: 1, column: 7, range: { start: 6 } });
    expect(countLocalCodePoints('😀')).toBe(1);
  });
});

describe('diagnostic budget retains a real error behind warnings', () => {
  it('replaces a disposable warning when the limit is full', () => {
    const source = `${'<slidr />\n'.repeat(MAX_LOCAL_DIAGNOSTICS)}{{ count + }}`;
    const diagnostics = compileLocal(source).diagnostics;
    expect(diagnostics.length).toBeLessThanOrEqual(MAX_LOCAL_DIAGNOSTICS);
    expect(diagnostics.some((item) => item.severity === 'error' && item.code.startsWith('local.expression.'))).toBe(true);
  });
});

describe('parser hardening', () => {
  it('does not interpret literal private-use text as a second syntax token', () => {
    const source = '\uE0000\uE001\n\n<counter label="人数">';
    const result = parseLocal(source);
    expect(result.diagnostics).toEqual([]);
    expect(flatten(result.nodes).filter((node) => node.type === 'component')).toHaveLength(1);
    expect(flatten(result.nodes).filter((node) => node.type === 'text').map((node) => node.value).join('')).toContain('\uE0000\uE001');
  });

  it('keeps root-level indented Markdown code inert', () => {
    const result = parseLocal('    <slider bind="sample" label="示例">\n    {{ sample }}');
    expect(result.diagnostics).toEqual([]);
    const nodes = flatten(result.nodes);
    expect(nodes.some((node) => node.type === 'component' || node.type === 'interpolation')).toBe(false);
    expect(nodes.some((node) => node.type === 'code')).toBe(true);
  });
});

describe('strict option', () => {
  function effectiveStrict(options?: LocalCompileOptions): boolean {
    const check = readLocalCompileOptions(options);
    if (!check.ok) throw new Error(check.message);
    return check.strict;
  }

  it('defaults to true when omitted or undefined', () => {
    expect(effectiveStrict()).toBe(true);
    expect(effectiveStrict({})).toBe(true);
    expect(effectiveStrict({ strict: undefined })).toBe(true);
    expect(effectiveStrict({ strict: true })).toBe(true);
    expect(effectiveStrict({ strict: false })).toBe(false);
  });

  it('rejects every non-boolean value in the legacy entry', () => {
    for (const value of ['yes', 0, 1, null, {}, []]) {
      const result = compileLocal('hello', { strict: value } as unknown as LocalCompileOptions);
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toEqual([expect.objectContaining({
        code: 'local.options.invalid',
        messageKey: 'local.options.invalid.strict',
        message: 'Compile option strict must be a boolean.',
      })]);
      expect('recoveries' in result).toBe(false);
    }
  });

  it('throws CompilerConfigurationError from both factories', () => {
    for (const factory of [createCompiler, createStandardCompiler]) {
      expect(() => factory({ strict: 'yes' } as unknown as LocalCompileOptions)).toThrow(CompilerConfigurationError);
      try {
        factory({ strict: 'yes' } as unknown as LocalCompileOptions);
      } catch (error) {
        expect(error).toBeInstanceOf(CompilerConfigurationError);
        expect((error as CompilerConfigurationError).code).toBe('local.options.invalid.strict');
      }
    }
  });

  it('localizes the strict configuration diagnostic', () => {
    const result = compileLocal('hello', { strict: 'false' } as unknown as LocalCompileOptions);
    expect(formatLocalDiagnostic(result.diagnostics[0], 'zh')).toBe('编译选项 strict 必须为布尔值。');
  });

  it('keeps the historical result for an explicit strict true', () => {
    expect(compileLocal('hello', { strict: true })).toEqual(compileLocal('hello'));
    expect('recoveries' in compileLocal('hello')).toBe(false);
  });
});

describe('strict option key', () => {
  it('treats omission, undefined and true as one identity', () => {
    const omitted = localCompileOptionsKey({});
    expect(localCompileOptionsKey()).toBe(omitted);
    expect(localCompileOptionsKey({ strict: undefined })).toBe(omitted);
    expect(localCompileOptionsKey({ strict: true })).toBe(omitted);
  });

  it('separates false and invalid values from every valid mode', () => {
    const strict = localCompileOptionsKey({});
    const looseKey = localCompileOptionsKey({ strict: false });
    const invalid = localCompileOptionsKey({ strict: 'yes' } as unknown as LocalCompileOptions);
    expect(looseKey).not.toBe(strict);
    expect(invalid).not.toBe(strict);
    expect(invalid).not.toBe(looseKey);
  });

  it('carries the pinned recovery strategy version only in the loose identity', () => {
    expect(LOCAL_RECOVERY_STRATEGY_VERSION).toBe('2');
    const looseKey = localCompileOptionsKey({ strict: false });
    expect(looseKey).toContain(`recovery=${LOCAL_RECOVERY_STRATEGY_VERSION}`);
    expect(localCompileOptionsKey({ strict: true })).not.toContain('recovery=');
    expect(localCompileOptionsKey({ strict: true })).toBe(localCompileOptionsKey());
  });
});

describe('factory result contract', () => {
  const NO_RECOVERY: LocalRecovery = {
    code: 'local.recovery.test',
    causeRange: { start: 0, end: 1 },
    affectedRange: { start: 0, end: 1 },
    action: 'literal-fallback',
    boundary: 'eof',
  };

  it('publishes valid status with task-one aliases and a frozen program copy', () => {
    const result = createCompiler().compile('# Title');
    expect(result.ok).toBe(true);
    expect(result.status).toBe('valid');
    if (!result.ok) return;
    expect(result.document.syntax).toBe('local');
    expect(result.diagnostics).toEqual([]);
    expect(result.recoveries).toEqual([]);
    expect(result.checks).toEqual({ optional: [] });
    expect(result.program).not.toBe(result.document);
    expect(result.program.nodes).not.toBe(result.document.nodes);
    expect(Object.isFrozen(result.program)).toBe(true);
    expect(Object.isFrozen(result.program.nodes)).toBe(true);
    expect(Object.isFrozen(result.program.nodes[0])).toBe(true);
    expect(Object.isFrozen(result.document)).toBe(false);
    expect(Object.isFrozen(result.document.nodes)).toBe(false);
    expect(() => {
      (result.program.nodes as unknown[]).length = 0;
    }).toThrow(TypeError);
    result.document.nodes.length = 0;
    expect(result.program.nodes.length).toBeGreaterThan(0);
  });

  it('reports the standard optional check without enabling others', () => {
    const result = createStandardCompiler().compile('# Title');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.checks).toEqual({ optional: [{ id: 'math-display', version: '1' }] });
  });

  it('returns failed without a program for source errors', () => {
    const result = createCompiler().compile('<computed name="value" value="{{ missing }}">');
    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');
    expect('program' in result).toBe(false);
    expect('document' in result).toBe(false);
    expect(result.recoveries).toEqual([]);
  });

  it('marks a pass recovered only when recoveries were actually produced', () => {
    const base = compileLocal('# Title') as Extract<LocalCompileResult, { ok: true }>;
    const recovered = toCompileResult({ ...base, recoveries: [NO_RECOVERY] }, MINIMAL_CHECKS);
    expect(recovered.ok).toBe(true);
    expect(recovered.status).toBe('recovered');
    expect(recovered.recoveries).toEqual([NO_RECOVERY]);

    const failed = toCompileResult({ ok: false, diagnostics: [], recoveries: [NO_RECOVERY] }, MINIMAL_CHECKS);
    expect(failed.ok).toBe(false);
    expect(failed.status).toBe('failed');
    expect(failed.recoveries).toEqual([NO_RECOVERY]);
    expect('program' in failed).toBe(false);
  });
});

describe('recovery warning registry', () => {
  it('registers all five recovery codes with bilingual templates', () => {
    for (const code of RECOVERY_WARNING_CODES) {
      expect(LOCAL_DIAGNOSTIC_CODES).toContain(code);
      expect(isLocalDiagnosticCode(code)).toBe(true);
      const en = localDiagnosticTemplate(code, 'en');
      const zh = localDiagnosticTemplate(code, 'zh');
      expect(en, code).toBeTypeOf('string');
      expect(en!.length, code).toBeGreaterThan(0);
      expect(zh ?? '', code).toMatch(/[㐀-鿿]/);
      expect(zh ?? '', code).not.toBe(en);
    }
  });
});

describe('loose recovery warnings', () => {
  it('marks a successful factory pass recovered while program content outside the region renders', () => {
    const source = '<card>\n隐藏 {{ ghost }}\n\n## 后续\n\n后文 **粗体**\n';
    const result = createStandardCompiler({ strict: false }).compile(source);

    expect(result.ok).toBe(true);
    expect(result.status).toBe('recovered');
    expect(result.diagnostics.some((diagnostic) => diagnostic.severity === 'error')).toBe(false);
    expect(result.recoveries).toHaveLength(1);
    expect(result.recoveries[0].code).toBe('local.recovery.unclosed');
    const warnings = recoveryWarningsFrom(result.diagnostics);
    expect(warnings).toHaveLength(1);
    expectWarningMatchesRecovery(warnings[0], result.recoveries[0].code, result.recoveries[0].causeRange);
    if (!result.ok) return;

    const documentNodes = flattenTree(result.document.nodes);
    expect(documentNodes.some((node) => node.type === 'fallback')).toBe(true);
    expect(documentNodes.some((node) => node.type === 'interpolation')).toBe(false);
    expect(documentNodes.find((node) => node.type === 'heading')?.depth).toBe(2);
    expect(documentNodes.some((node) => node.type === 'strong')).toBe(true);
    expect(result.document.bindings.ghost).toBeUndefined();
    expect(result.document.initialState.ghost).toBeUndefined();

    const programNodes = flattenTree(result.program.nodes);
    expect(programNodes.some((node) => node.type === 'heading' && node.depth === 2)).toBe(true);
    expect(programNodes.some((node) => node.type === 'strong')).toBe(true);
    expect(programNodes.some((node) => node.type === 'fallback')).toBe(true);
  });

  it('keeps expressions and declarations inside a literal fallback inert', () => {
    const source = '<card>\n<computed name="inside" value="1">\n{{ ghost }}\n<input bind="ghost" label="Ghost">\n\n## 后续\n\n<counter bind="count" label="计数">';
    const result = createStandardCompiler({ strict: false }).compile(source);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const nodes = flattenTree(result.document.nodes);
    const fallback = nodes.find((node) => node.type === 'fallback');
    expect(fallback?.value).toContain('<computed name="inside"');
    expect(fallback?.value).toContain('{{ ghost }}');
    expect(nodes.some((node) => node.type === 'interpolation')).toBe(false);
    expect(nodes.some((node) => node.type === 'component' && node.name === 'input')).toBe(false);
    expect(result.document.bindings.ghost).toBeUndefined();
    expect(result.document.computations?.inside).toBeUndefined();
    expect(result.document.bindings.count).toBeTruthy();
  });
});

describe('recovery warnings do not mask failures', () => {
  it('keeps semantic errors as errors and the pass failed alongside a recovery', () => {
    const source = '<card>\n隐藏 {{ ghost }}\n\n## 后续\n\n{{ missing }}';
    const result = createStandardCompiler({ strict: false }).compile(source);

    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.recoveries.length).toBeGreaterThan(0);
    expect(recoveryWarningsFrom(result.diagnostics).length).toBeGreaterThan(0);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'local.binding.unknown',
      severity: 'error',
    }));
    expect('program' in result).toBe(false);
  });

  it('keeps version errors as errors and the pass failed alongside a recovery', () => {
    const source = '<!-- reactive-md: local-draft-99 -->\n\n<card>\n隐藏\n\n## 后续';
    const result = createStandardCompiler({ strict: false }).compile(source);

    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.recoveries.length).toBeGreaterThan(0);
    expect(recoveryWarningsFrom(result.diagnostics).length).toBeGreaterThan(0);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'local.version.unsupported',
      severity: 'error',
    }));
  });

  it('keeps budget errors as errors and the pass failed alongside a recovery', () => {
    const source = '<card>\n隐藏 {{ ghost }}\n\n## 后续\n\n后文 **粗体**';
    const result = createStandardCompiler({ strict: false, limits: { maxSyntaxNodes: 1 } }).compile(source);

    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.recoveries.length).toBeGreaterThan(0);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'local.budget',
      severity: 'error',
    }));
  });

  it('keeps option/config errors before parsing and reports no recovery', () => {
    const options = {
      config: {},
      hostComponents: [],
    } as unknown as LocalCompileOptions;
    const result = compileLocal('<card>\n隐藏\n\n## 后续', options);

    expect(result.ok).toBe(false);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'local.options.invalid',
      severity: 'error',
    }));
    expect(result.recoveries ?? []).toEqual([]);
    expect(recoveryWarningsFrom(result.diagnostics)).toEqual([]);
  });
});

describe('recovery warning limits', () => {
  it('retains a later semantic error when recovery warnings fill the budget', () => {
    const result = compileLocal('</x>\n'.repeat(150) + '\n{{ missing }}', { strict: false });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.length).toBeLessThanOrEqual(100);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'local.binding.unknown',
      severity: 'error',
    }));
  });

  it('never duplicates a warning and preserves errors when the diagnostic budget fills', () => {
    const source = '<!-- reactive-md: local-draft-99 -->\n\n' + '</x>\n'.repeat(150);
    const parsed = parseLocal(source, { strict: false });

    expect(parsed.recoveries).toHaveLength(150);
    expect(parsed.diagnostics.length).toBeLessThanOrEqual(100);
    expect(parsed.diagnostics).toContainEqual(expect.objectContaining({
      code: 'local.version.unsupported',
      severity: 'error',
    }));

    const warnings = recoveryWarningsFrom(parsed.diagnostics);
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings.length).toBeLessThanOrEqual(99);
    const recoveryKeys = new Set(parsed.recoveries!.map((recovery) => recoveryKey(recovery.code, recovery.causeRange)));
    const warningKeys = warnings.map((warning) => recoveryKey(warning.code, warning.range));
    expect(new Set(warningKeys).size).toBe(warningKeys.length);
    for (const key of warningKeys) expect(recoveryKeys.has(key)).toBe(true);
  });
});
