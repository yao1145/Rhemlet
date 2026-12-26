import { parseDocumentSyntax, type ParsedLocal } from '../syntax/document-parser';
import { mayContainInlineImages } from '../syntax/inline-images';
import { LOCAL_SYNTAX_VERSION, type LocalCompileOptions, type LocalCompileResult, type SourceRange } from '../../../local/types';
import type { LocalOptionCheck } from '../../../local/configuration/options-core';
import { MAX_LOCAL_DOCUMENT_LENGTH } from '../../../contracts/limits';
import type { SourceContext } from '../../../local/source/source-context';
import type { LocalCompilerCoreServices, LocalHtmlDocumentSanitizer } from './compiler-services';
import { compileLocalWithParser } from './compiler-pipeline';

type LiteralRangeParser = {
  parse(source: string, options?: LocalCompileOptions, context?: SourceContext, rowPlans?: LocalCompilerCoreServices['rowPlans'], literalRanges?: readonly SourceRange[]): ParsedLocal;
};

export const invalidOptionsResult = (optionCheck: Extract<LocalOptionCheck, { ok: false }>): LocalCompileResult => ({
  ok: false,
  diagnostics: [{
    code: 'local.options.invalid',
    message: optionCheck.message,
    severity: 'error',
    phase: 'host',
    recoverable: false,
    range: { start: 0, end: 0 },
    line: 1,
    column: 1,
    messageKey: optionCheck.key,
    ...(optionCheck.detail === undefined ? {} : { params: { detail: optionCheck.detail } }),
  }],
});

export function compileLocalCore(
  source: string,
  options: LocalCompileOptions | undefined,
  optionCheck: Extract<LocalOptionCheck, { ok: true }>,
  services?: LocalCompilerCoreServices,
  capture?: (tree: ParsedLocal) => void,
  mark?: (name: string) => void,
  literalRanges?: readonly SourceRange[],
): LocalCompileResult {
  if (typeof source !== 'string' || (source.length > MAX_LOCAL_DOCUMENT_LENGTH && !mayContainInlineImages(source))) {
    const shape = parseDocumentSyntax(source, optionCheck);
    return {
      ok: false,
      diagnostics: shape.diagnostics,
      ...(shape.recoveries?.length ? { recoveries: [...shape.recoveries] } : {}),
    };
  }
  return compileLocalWithParser(
    source, options, optionCheck,
    (input, context, ranges) => services?.parser
      ? (services.parser as LiteralRangeParser).parse(input, options, context, services.rowPlans, ranges)
      : parseDocumentSyntax(input, optionCheck, context, undefined, undefined, ranges),
    services, capture, mark, literalRanges,
  );
}

/** Whole-document native HTML branch bypassing the Markdown/expression compiler. */
export function compileLegacyHtmlLocal(
  source: string,
  check: Extract<LocalOptionCheck, { ok: true }>,
  sanitize: LocalHtmlDocumentSanitizer,
): LocalCompileResult {
  if (typeof source !== 'string' || source.length > MAX_LOCAL_DOCUMENT_LENGTH) {
    const isString = typeof source === 'string';
    return {
      ok: false,
      diagnostics: [{
        code: isString ? 'local.budget' : 'local.parse',
        message: isString ? `Document exceeds the ${MAX_LOCAL_DOCUMENT_LENGTH}-character limit.` : 'Document source must be a string.',
        severity: 'error',
        range: { start: 0, end: isString && source.length ? 1 : 0 },
        line: 1,
        column: 1,
        messageKey: isString ? 'local.budget.document' : 'local.parse.source',
        phase: isString ? 'resource' : 'source',
        recoverable: false,
        ...(isString ? {
          details: { budget: 'maxDocumentLength', limit: MAX_LOCAL_DOCUMENT_LENGTH, actual: source.length, unit: 'codeUnits' },
          params: { limit: MAX_LOCAL_DOCUMENT_LENGTH },
        } : {}),
      }],
    };
  }
  const sanitized = sanitize(source, check.html, check.maxSyntaxNodes);
  if (sanitized.diagnostics.some((item) => item.severity === 'error')) {
    return { ok: false, diagnostics: sanitized.diagnostics };
  }
  return {
    ok: true,
    document: {
      syntax: 'local', source, requiresRuntime: true, usedComponents: Object.freeze([]),
      syntaxVersion: LOCAL_SYNTAX_VERSION, html: check.html,
      nodes: [{ type: 'htmlDocument', id: 'local-0', range: { start: 0, end: source.length }, value: sanitized.markup }],
      initialState: {}, bindings: {},
    },
    diagnostics: sanitized.diagnostics,
  };
}
