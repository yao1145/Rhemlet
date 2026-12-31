import { compileLocal } from '../compilation/compiler';
import { diagnosticEnglish, localDiagnosticDetails } from '../configuration/diagnostics';
import { MAX_LOCAL_DIAGNOSTICS } from '../../contracts/limits';
import { parseLocal, type ParsedLocal } from '../parsing/parser';
import { isCurrentSyntaxVersion, LOCAL_SYNTAX_VERSION, type Diagnostic, type LocalNode, type SourceRange } from '../types';

export interface LocalSourceVersion {
  declaredVersion: string | null;
  effectiveVersion: string;
  supported: boolean;
  range: SourceRange | null;
  diagnostics: Diagnostic[];
  features?: readonly 'macros'[];
}

export interface LocalUpgradeOptions {
  fromVersion?: string;
  allowSemanticChanges?: boolean;
}

export interface LocalUpgradeReport {
  ok: boolean;
  fromVersion: string;
  toVersion: typeof LOCAL_SYNTAX_VERSION;
  needsMigration: boolean;
  diagnostics: Diagnostic[];
}

export interface LocalMigrationResult extends LocalUpgradeReport {
  source: string;
  changed: boolean;
  edits: { range: SourceRange; text: string }[];
}

const NEW_NAMES = new Set([
  'sum', 'average', 'minOf', 'maxOf', 'formatNumber', 'formatPercent', 'formatScientific', 'formatCurrency',
  'trim', 'lower', 'upper', 'startsWith', 'endsWith', 'replace', 'slice', 'dateCompare', 'dateDiff',
]);
const NEW_CALL_NAMES = new Set([...NEW_NAMES, 'filter', 'map', 'sortBy']);
const NEW_TAGS = new Set([
  'jump', 'anchor', 'text', 'section', 'multi-select', 'range-slider', 'coordinate', 'quiz', 'steps', 'step',
  'computed', 'const', 'validation', 'data-table', 'column', 'external', 'else', 'dataset',
]);
const DRAFT4_TAGS = new Set(['else', 'dataset']);
const DRAFT2_TO_4_TAGS = new Set(['external', ...DRAFT4_TAGS]);
const BIND_ATTRS = ['bind', 'bind-start', 'bind-end', 'bind-x', 'bind-y'] as const;
const HISTORICAL_SOURCES = new Set(['local-draft-1', 'local-draft-2', 'local-draft-3']);
const CURRENT_DECLARATION = `<!-- rhemlet: ${LOCAL_SYNTAX_VERSION} -->`;

function effectiveVersion(version: string | null): string {
  return version === null || isCurrentSyntaxVersion(version) ? LOCAL_SYNTAX_VERSION : version;
}

function versionInfo(parsed: ParsedLocal): LocalSourceVersion {
  const diagnostics = parsed.diagnostics.filter(item => item.code.startsWith('local.version.')
    || item.code === 'local.budget' || (item.code === 'local.parse' && !parsed.nodes.length));
  const declaredVersion = parsed.versionDeclaration?.version ?? null;
  return {
    declaredVersion,
    effectiveVersion: effectiveVersion(declaredVersion),
    supported: !diagnostics.some(item => item.severity === 'error'),
    range: parsed.versionDeclaration ? { ...parsed.versionDeclaration.range } : null,
    diagnostics,
    ...(parsed.versionDeclaration?.features ? { features: parsed.versionDeclaration.features } : {}),
  };
}

/** Inspect source metadata without constructing a runtime or evaluating declarations. */
export const inspectLocalSourceVersion = (source: string): LocalSourceVersion => versionInfo(parseLocal(source));

function issue(
  source: string, code: string, range: SourceRange,
  params?: Record<string, string>, severity: 'error' | 'warning' = 'error',
): Diagnostic {
  const detail = localDiagnosticDetails(code, params);
  const prefix = source.slice(0, range.start);
  return {
    code, severity, range: { ...range }, message: diagnosticEnglish(detail),
    line: prefix.split('\n').length, column: range.start - prefix.lastIndexOf('\n'),
    messageKey: detail.key, ...(detail.params ? { params: detail.params } : {}),
  };
}

function check(source: string, options: LocalUpgradeOptions = {}): { report: LocalUpgradeReport; declaration: ParsedLocal['versionDeclaration'] } {
  const parsed = parseLocal(source);
  const info = versionInfo(parsed);
  const validOptions = options !== null && typeof options === 'object' && !Array.isArray(options);
  const from = (validOptions ? options.fromVersion : undefined) ?? info.declaredVersion ?? info.effectiveVersion;
  const fromVersion = typeof from === 'string' ? from : '';
  const report: LocalUpgradeReport = {
    ok: false, fromVersion, toVersion: LOCAL_SYNTAX_VERSION,
    needsMigration: !parsed.versionDeclaration || !isCurrentSyntaxVersion(fromVersion),
    diagnostics: info.diagnostics.filter(item => item.code !== 'local.version.unsupported'),
  };
  const output = { report, declaration: parsed.versionDeclaration };
  if (typeof source !== 'string' || report.diagnostics.some(item => item.severity === 'error')) return output;
  const range = info.range ?? { start: 0, end: 0 };
  const append = (diagnostic: Diagnostic): void => {
    if (report.diagnostics.length >= MAX_LOCAL_DIAGNOSTICS) {
      if (diagnostic.severity === 'warning') return;
      let replace = report.diagnostics.length - 1;
      while (replace >= 0 && report.diagnostics[replace].severity !== 'warning') replace--;
      if (replace < 0) return;
      report.diagnostics.splice(replace, 1);
    }
    report.diagnostics.push(diagnostic);
  };
  const add = (code: string, at: SourceRange, params?: Record<string, string>, severity?: 'error' | 'warning'): void => {
    append(issue(source, code, at, params, severity));
  };
  if (!validOptions || typeof from !== 'string' || (!isCurrentSyntaxVersion(fromVersion) && !HISTORICAL_SOURCES.has(fromVersion))
    || (options.allowSemanticChanges !== undefined && typeof options.allowSemanticChanges !== 'boolean')
    || (options.fromVersion !== undefined && info.declaredVersion !== null && effectiveVersion(fromVersion) !== info.effectiveVersion)) {
    add('local.upgrade.from-version', range, {
      from: fromVersion, detail: 'use v1, local-draft-1, local-draft-2, local-draft-3 or local-draft-4 and match the source declaration',
    });
    return output;
  }

  // Blank out the declaration with equal-length whitespace so offsets stay original.
  const body = parsed.versionDeclaration && !parsed.versionDeclaration.features
    ? source.slice(0, range.start) + source.slice(range.start, range.end).replace(/[^\r\n]/g, ' ') + source.slice(range.end)
    : source;
  const bodyParsed = body === source ? parsed : parseLocal(body);
  if (!isCurrentSyntaxVersion(fromVersion)) {
    const newlyActive = fromVersion === 'local-draft-1' ? NEW_TAGS : fromVersion === 'local-draft-2' ? DRAFT2_TO_4_TAGS : DRAFT4_TAGS;
    const visit = (nodes: LocalNode[]): void => {
      for (const node of nodes) {
        if (node.name && newlyActive.has(node.name)) { add('local.upgrade.tag', node.range, { name: node.name }); continue; }
        if (fromVersion === 'local-draft-1') {
          for (const attr of BIND_ATTRS) {
            const binding = node.attrs?.[attr];
            if (binding && NEW_NAMES.has(binding)) add('local.upgrade.reserved-binding', node.range, { name: binding });
          }
          if ((node.name === 'input' || node.name === 'textarea')
            && (node.attrs?.['max-length'] !== undefined || Number(node.attrs?.['min-length'] ?? 0) > 0)) {
            add('local.upgrade.text-length', node.range, undefined, options.allowSemanticChanges ? 'warning' : 'error');
          }
          const expressions = [
            ...(node.type === 'interpolation' ? [node.value ?? ''] : []),
            ...Object.values(node.attrs ?? {}).flatMap(value => [...value.matchAll(/\{\{([\s\S]*?)\}\}/g)].map(m => m[1])),
          ];
          for (const expression of expressions) {
            const surface = expression.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, '');
            if (surface.includes('[') || [...NEW_CALL_NAMES].some(name => new RegExp(`\\b${name}\\s*\\(`).test(surface))) {
              add('local.upgrade.expression', node.range);
            }
          }
        }
        if (node.type !== 'fallback' && node.children) visit(node.children);
      }
    };
    visit(bodyParsed.nodes);
  }
  if (report.diagnostics.some(item => item.severity === 'error')) return output;
  const compiled = compileLocal(body);
  for (const diagnostic of compiled.diagnostics) append(diagnostic);
  if (!compiled.ok) return output;
  if (!parsed.versionDeclaration && report.diagnostics.length < MAX_LOCAL_DIAGNOSTICS) {
    const start = source.charCodeAt(0) === 0xfeff ? 1 : 0;
    add('local.upgrade.version-missing', { start, end: start }, { version: LOCAL_SYNTAX_VERSION }, 'warning');
  }
  report.ok = true;
  return output;
}

/** Report blockers and declared compatibility exceptions before editing source. */
export const checkLocalUpgrade = (source: string, options?: LocalUpgradeOptions): LocalUpgradeReport => check(source, options).report;

/** Pure, idempotent metadata migration. Failure returns the original source. */
export function migrateLocalSource(source: string, options?: LocalUpgradeOptions): LocalMigrationResult {
  const { report, declaration } = check(source, options);
  if (!report.ok || !report.needsMigration) return { ...report, source, changed: false, edits: [] };
  const offset = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  const range = declaration?.range ?? { start: offset, end: offset };
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const text = declaration ? CURRENT_DECLARATION : `${CURRENT_DECLARATION}${newline}${newline}`;
  const migrated = source.slice(0, range.start) + text + source.slice(range.end);
  return { ...report, source: migrated, changed: migrated !== source, edits: [{ range: { ...range }, text }] };
}
