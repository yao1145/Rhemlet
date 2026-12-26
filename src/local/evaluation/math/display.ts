import { renderLocalDiagnostic } from '../../configuration/diagnostics';
import { localCodeUnitPrefix } from '../../source/source-context';
import type { LocalDiagnosticParams, LocalMathDisplayIssue } from '../../types';
import katex from './typesetter';

export type { LocalMathDisplayIssue } from '../../types';

export type LocalMathDisplayIssueReason =
  | 'unsupported-command'
  | 'unsupported-environment'
  | 'budget'
  | 'syntax';

/** Result of typesetting one formula; `html === null` means literal fallback. */
export interface LocalMathDisplayRender {
  html: string | null;
  issues: LocalMathDisplayIssue[];
}

export const MATH_DISPLAY_DIAGNOSTIC_CODE = 'local.math.display';
export const MATH_DISPLAY_MESSAGE_KEYS = {
  'unsupported-command': 'local.math.display.unsupported-command',
  'unsupported-environment': 'local.math.display.unsupported-environment',
  budget: 'local.math.display.budget',
  'stray-end': 'local.math.display.stray-end',
  'environment-unclosed': 'local.math.display.environment-unclosed',
  'environment-missing-name': 'local.math.display.environment-missing-name',
  syntax: 'local.math.display.syntax',
} as const;

export const MAX_LOCAL_MATH_DISPLAY_SOURCE = 50_000;
export const MAX_LOCAL_MATH_DISPLAY_TOKENS = 20_000;
export const MAX_LOCAL_MATH_DISPLAY_DEPTH = 120;
export const MAX_LOCAL_MATH_DISPLAY_FALLBACK = 2_000;
export const MAX_LOCAL_MATH_DISPLAY_CACHE_ENTRIES = 512;
export const MAX_LOCAL_MATH_DISPLAY_CACHE_WEIGHT = 4 * 1024 * 1024;

const MAX_LOCAL_MATH_DISPLAY_ISSUES = 50;
const MAX_DISPLAY_NAME = 64;
const MAX_KATEX_EXPANSIONS = 1_000;
const MAX_KATEX_SIZE = 20;

const FORBIDDEN_COMMANDS = new Set([
  'def', 'gdef', 'edef', 'xdef', 'let', 'futurelet', 'global',
  'newcommand', 'renewcommand', 'providecommand', 'newenvironment', 'renewenvironment',
  'csname', 'endcsname', 'expandafter', 'noexpand', 'long', 'outer', 'protected',
  'catcode', 'makeatletter', 'makeatother',
  'chardef', 'mathchardef', 'countdef', 'dimendef', 'skipdef', 'toksdef',
  'newcount', 'newdimen', 'newskip', 'newtoks', 'newbox', 'newif',
  'href', 'url', 'includegraphics', 'htmlClass', 'htmlId', 'htmlStyle', 'htmlData',
  'input', 'include', 'includeonly', 'openin', 'openout', 'read', 'write', 'immediate',
  'special', 'shipout',
]);

const RECURSIVE_ARGUMENT_COMMANDS = new Set([
  'sqrt', 'frac', 'dfrac', 'tfrac', 'binom', 'dbinom', 'tbinom',
  'overline', 'underline', 'hat', 'tilde', 'vec', 'dot', 'ddot',
  'overrightarrow', 'overleftarrow', 'widehat', 'widetilde',
  'overbrace', 'underbrace', 'boxed', 'pmod', 'not',
  'overset', 'stackrel', 'underset',
  'xrightarrow', 'xleftarrow', 'xrightleftharpoons', 'xleftrightharpoons', 'xleftrightarrow', 'mathchoice',
  'mathrm', 'mathbf', 'mathit', 'mathsf', 'mathbb', 'mathcal', 'mathscr', 'mathfrak', 'mathnormal', 'operatorname',
  'text', 'textrm', 'mbox', 'textbf', 'textit', 'textsf', 'texttt',
  'phantom', 'hphantom', 'vphantom', 'smash', 'llap', 'rlap',
  'raisebox', 'rule', 'kern', 'mkern', 'mskip', 'raise', 'lower',
  'color', 'textcolor', 'fcolorbox', 'ce', 'pu',
]);

type TokenKind = 'number' | 'letter' | 'command' | 'punct' | 'newline' | 'eof';
interface ScanToken { kind: TokenKind; value: string; start: number; end: number }
interface SourceRange { start: number; end: number }
interface ScannedEnvironment { name: string; start: number; groupEnd: number }
interface ScanResult {
  issues: LocalMathDisplayIssue[];
  commands: Map<string, SourceRange[]>;
  environments: ScannedEnvironment[];
}
interface ErrorDetails { position?: number; length?: number; rawMessage?: string; message?: string }

class MathDisplayBudget extends Error {
  constructor(
    readonly kind: 'source' | 'tokens' | 'depth',
    readonly limit: number,
    readonly offset: number,
  ) {
    super('Formula exceeds a display resource budget.');
  }
}

function clampRange(sourceLength: number, start: number, end: number): SourceRange {
  const safeStart = Math.max(0, Math.min(sourceLength, start));
  const safeEnd = Math.max(safeStart, Math.min(sourceLength, end));
  if (safeEnd === safeStart && sourceLength > 0) {
    return safeStart < sourceLength ? { start: safeStart, end: safeStart + 1 } : { start: sourceLength - 1, end: sourceLength };
  }
  return { start: safeStart, end: safeEnd };
}

function makeIssue(
  sourceLength: number,
  reason: LocalMathDisplayIssueReason,
  messageKey: string,
  params: LocalDiagnosticParams | undefined,
  start: number,
  end: number,
): LocalMathDisplayIssue {
  return {
    ...clampRange(sourceLength, start, end),
    reason,
    message: renderLocalDiagnostic(messageKey, 'en', params) || messageKey,
    code: MATH_DISPLAY_DIAGNOSTIC_CODE,
    messageKey,
    ...(params ? { params } : {}),
  };
}

const budgetIssue = (sourceLength: number, kind: 'source' | 'tokens' | 'depth', limit: number, start: number, end: number) =>
  makeIssue(sourceLength, 'budget', MATH_DISPLAY_MESSAGE_KEYS.budget, { limit, kind }, start, end);

const boundedDisplayName = (name: string): string =>
  name.length > MAX_DISPLAY_NAME ? `${localCodeUnitPrefix(name, MAX_DISPLAY_NAME - 1)}…` : name;

function tokenize(source: string): ScanToken[] {
  const tokens: ScanToken[] = [];
  const push = (kind: TokenKind, value: string, start: number, end: number): void => {
    if (tokens.length >= MAX_LOCAL_MATH_DISPLAY_TOKENS) {
      throw new MathDisplayBudget('tokens', MAX_LOCAL_MATH_DISPLAY_TOKENS, start);
    }
    tokens.push({ kind, value, start, end });
  };
  for (let i = 0; i < source.length;) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { i += 1; continue; }
    if (ch === '%') { while (i < source.length && source[i] !== '\n') i += 1; continue; }
    if (ch === '\\') {
      const next = source[i + 1];
      if (next === undefined) { push('command', '\\', i, i + 1); i += 1; }
      else if (next === '\\') { push('newline', '\\\\', i, i + 2); i += 2; }
      else if (/[A-Za-z]/.test(next)) {
        let j = i + 1;
        while (j < source.length && /[A-Za-z]/.test(source[j])) j += 1;
        push('command', source.slice(i + 1, j), i, j);
        i = j;
      } else {
        push('command', next, i, i + 2);
        i += 2;
      }
      continue;
    }
    if ((ch >= '0' && ch <= '9') || (ch === '.' && source[i + 1] >= '0' && source[i + 1] <= '9')) {
      const match = /^(?:\d+(?:\.\d*)?|\.\d+)/.exec(source.slice(i))!;
      push('number', match[0], i, i + match[0].length);
      i += match[0].length;
    } else if (/[A-Za-z]/.test(ch)) {
      push('letter', ch, i, i + 1);
      i += 1;
    } else {
      push('punct', ch, i, i + 1);
      i += 1;
    }
  }
  push('eof', '', source.length, source.length);
  return tokens;
}

function readEnvironmentName(tokens: ScanToken[], source: string, index: number) {
  const open = tokens[index];
  if (!open || open.kind !== 'punct' || open.value !== '{') return null;
  let depth = 1;
  for (let i = index + 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.kind === 'eof') break;
    if (token.kind !== 'punct') continue;
    if (token.value === '{') depth += 1;
    else if (token.value === '}' && (depth -= 1) === 0) {
      return { name: source.slice(open.end, token.start).trim(), groupEnd: token.end, terminated: true };
    }
  }
  return { name: source.slice(open.end).trim(), groupEnd: source.length, terminated: false };
}

function scanSource(source: string): ScanResult {
  const tokens = tokenize(source);
  const issues: LocalMathDisplayIssue[] = [];
  const commands = new Map<string, SourceRange[]>();
  const environments: ScannedEnvironment[] = [];
  const openEnvironments: ScannedEnvironment[] = [];
  let braceDepth = 0, delimiterDepth = 0, recursiveRun = 0, previousRecursive = false;

  const checkDepth = (offset: number): void => {
    if (braceDepth + delimiterDepth + openEnvironments.length + recursiveRun > MAX_LOCAL_MATH_DISPLAY_DEPTH) {
      throw new MathDisplayBudget('depth', MAX_LOCAL_MATH_DISPLAY_DEPTH, offset);
    }
  };
  const report = (
    reason: LocalMathDisplayIssueReason,
    messageKey: string,
    params: LocalDiagnosticParams | undefined,
    start: number,
    end: number,
  ): void => {
    if (issues.length < MAX_LOCAL_MATH_DISPLAY_ISSUES) {
      issues.push(makeIssue(source.length, reason, messageKey, params, start, end));
    }
  };

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind === 'eof') break;

    if (token.kind === 'command') {
      const name = token.value;
      const ranges = commands.get(name);
      if (ranges) ranges.push({ start: token.start, end: token.end });
      else commands.set(name, [{ start: token.start, end: token.end }]);

      if (FORBIDDEN_COMMANDS.has(name)) {
        report('unsupported-command', MATH_DISPLAY_MESSAGE_KEYS['unsupported-command'], { name: boundedDisplayName(name) }, token.start, token.end);
      }
      if (name === 'left') { delimiterDepth += 1; checkDepth(token.start); }
      else if (name === 'right') delimiterDepth = Math.max(0, delimiterDepth - 1);

      if (name === 'begin' || name === 'end') {
        const group = readEnvironmentName(tokens, source, index + 1);
        if (name === 'begin') {
          if (!group || !group.name) {
            report('syntax', MATH_DISPLAY_MESSAGE_KEYS['environment-missing-name'], undefined, token.start, group?.groupEnd ?? token.end);
          } else if (!group.terminated) {
            report('syntax', MATH_DISPLAY_MESSAGE_KEYS['environment-unclosed'], { name: boundedDisplayName(group.name) || '?' }, token.start, group.groupEnd);
          } else {
            const environment = { name: group.name, start: token.start, groupEnd: group.groupEnd };
            environments.push(environment);
            openEnvironments.push(environment);
            checkDepth(token.start);
          }
        } else if (!group || !group.terminated || !group.name || openEnvironments.length === 0) {
          report('syntax', MATH_DISPLAY_MESSAGE_KEYS['stray-end'], undefined, token.start, group?.groupEnd ?? token.end);
        } else if (openEnvironments.pop()!.name !== group.name) {
          report('syntax', MATH_DISPLAY_MESSAGE_KEYS.syntax, undefined, token.start, group.groupEnd);
        }
        recursiveRun = 0;
        previousRecursive = false;
        continue;
      }

      if (RECURSIVE_ARGUMENT_COMMANDS.has(name)) {
        recursiveRun = previousRecursive ? recursiveRun + 1 : 1;
        checkDepth(token.start);
        previousRecursive = true;
      } else {
        recursiveRun = 0;
        previousRecursive = false;
      }
      continue;
    }

    if (token.kind === 'punct') {
      if (token.value === '{') { braceDepth += 1; checkDepth(token.start); }
      else if (token.value === '}') braceDepth = Math.max(0, braceDepth - 1);
    }
    recursiveRun = 0;
    previousRecursive = false;
  }

  for (const env of openEnvironments) {
    report('syntax', MATH_DISPLAY_MESSAGE_KEYS['environment-unclosed'], { name: boundedDisplayName(env.name) }, env.start, env.groupEnd);
  }
  issues.sort((a, b) => a.start - b.start || a.end - b.end);
  return { issues, commands, environments };
}

function readErrorDetails(error: unknown): ErrorDetails {
  if (typeof error !== 'object' || error === null) return {};
  const v = error as Record<string, unknown>;
  return {
    position: typeof v.position === 'number' && Number.isFinite(v.position) ? v.position : undefined,
    length: typeof v.length === 'number' && Number.isFinite(v.length) ? v.length : undefined,
    rawMessage: typeof v.rawMessage === 'string' ? v.rawMessage : undefined,
    message: typeof v.message === 'string' ? v.message : undefined,
  };
}

function rangeFromError(sourceLength: number, details: ErrorDetails): SourceRange {
  if (details.position === undefined) return { start: 0, end: sourceLength };
  const length = details.length !== undefined && details.length > 0 ? details.length : 1;
  return clampRange(sourceLength, details.position, details.position + length);
}

function findCommandRange(scan: ScanResult, name: string, position?: number): SourceRange | null {
  const ranges = scan.commands.get(name);
  if (!ranges?.length) return null;
  if (position === undefined) return ranges[0];
  return ranges.find(r => r.start === position) ?? ranges.find(r => r.start >= position) ?? ranges[0];
}

function findEnvironmentRange(scan: ScanResult, name: string, position?: number): SourceRange | null {
  let match: ScannedEnvironment | null = null;
  for (const env of scan.environments) {
    if (env.name !== name) continue;
    if (position === undefined || env.start <= position || !match) match = env;
  }
  return match ? { start: match.start, end: match.groupEnd } : null;
}

function issueFromRenderError(source: string, scan: ScanResult, error: unknown): LocalMathDisplayIssue {
  const details = readErrorDetails(error);
  const raw = details.rawMessage ?? details.message ?? '';
  const commandMatch = /Undefined control sequence: (\\\S+)/.exec(raw);
  if (commandMatch) {
    const name = boundedDisplayName(commandMatch[1].slice(1));
    const range = findCommandRange(scan, name, details.position) ?? rangeFromError(source.length, details);
    return makeIssue(source.length, 'unsupported-command', MATH_DISPLAY_MESSAGE_KEYS['unsupported-command'], { name }, range.start, range.end);
  }
  const envMatch = /No such environment: (.+)$/.exec(raw);
  if (envMatch) {
    const name = boundedDisplayName(envMatch[1].trim());
    const range = findEnvironmentRange(scan, name, details.position) ?? rangeFromError(source.length, details);
    return makeIssue(source.length, 'unsupported-environment', MATH_DISPLAY_MESSAGE_KEYS['unsupported-environment'], { name }, range.start, range.end);
  }
  if (/Too many expansions/i.test(raw)) {
    const range = rangeFromError(source.length, details);
    return budgetIssue(source.length, 'tokens', MAX_KATEX_EXPANSIONS, range.start, range.end);
  }
  const range = /\\tag works only in display/.test(raw)
    ? findCommandRange(scan, 'tag', details.position) ?? rangeFromError(source.length, details)
    : rangeFromError(source.length, details);
  return makeIssue(source.length, 'syntax', MATH_DISPLAY_MESSAGE_KEYS.syntax, undefined, range.start, range.end);
}

const mathDisplayCache = new Map<string, { result: LocalMathDisplayRender; weight: number }>();
let mathDisplayCacheWeight = 0;

const cloneRender = (result: LocalMathDisplayRender): LocalMathDisplayRender => ({
  html: result.html,
  issues: result.issues.map(issue => issue.params ? { ...issue, params: { ...issue.params } } : { ...issue }),
});

function storeMathDisplay(key: string, source: string, result: LocalMathDisplayRender): void {
  const weight = source.length + (result.html?.length ?? 0) + 128 + result.issues.reduce((sum, i) => sum + i.message.length + 64, 0);
  if (weight > MAX_LOCAL_MATH_DISPLAY_CACHE_WEIGHT) return;
  const existing = mathDisplayCache.get(key);
  if (existing) {
    mathDisplayCacheWeight -= existing.weight;
    mathDisplayCache.delete(key);
  }
  mathDisplayCache.set(key, { result, weight });
  mathDisplayCacheWeight += weight;
  while (mathDisplayCache.size > MAX_LOCAL_MATH_DISPLAY_CACHE_ENTRIES || mathDisplayCacheWeight > MAX_LOCAL_MATH_DISPLAY_CACHE_WEIGHT) {
    const oldest = mathDisplayCache.keys().next().value;
    if (oldest === undefined) break;
    mathDisplayCacheWeight -= mathDisplayCache.get(oldest)!.weight;
    mathDisplayCache.delete(oldest);
  }
}

/** Bounded literal text used when the whole formula cannot be rendered. */
export const boundedLocalMathLiteral = (source: string): string =>
  source.length > MAX_LOCAL_MATH_DISPLAY_FALLBACK
    ? `${localCodeUnitPrefix(source, MAX_LOCAL_MATH_DISPLAY_FALLBACK)}…`
    : source;

/** Typeset one formula body with KaTeX using a bounded shared LRU cache. */
export function renderLocalMathDisplay(source: string, display = false): LocalMathDisplayRender {
  if (source.length > MAX_LOCAL_MATH_DISPLAY_SOURCE) {
    return { html: null, issues: [budgetIssue(source.length, 'source', MAX_LOCAL_MATH_DISPLAY_SOURCE, 0, source.length)] };
  }
  const key = (display ? 'B:' : 'I:') + source;
  const cached = mathDisplayCache.get(key);
  if (cached) {
    mathDisplayCache.delete(key);
    mathDisplayCache.set(key, cached);
    return cloneRender(cached.result);
  }

  let computed: LocalMathDisplayRender;
  let scan: ScanResult;
  try {
    scan = scanSource(source);
  } catch (error) {
    computed = {
      html: null,
      issues: [error instanceof MathDisplayBudget
        ? budgetIssue(source.length, error.kind, error.limit, error.offset, error.offset + 1)
        : makeIssue(source.length, 'syntax', MATH_DISPLAY_MESSAGE_KEYS.syntax, undefined, 0, source.length)],
    };
    storeMathDisplay(key, source, computed);
    return cloneRender(computed);
  }

  if (scan.issues.length > 0) {
    computed = { html: null, issues: scan.issues };
  } else {
    try {
      const html = katex.renderToString(source, {
        displayMode: display, output: 'htmlAndMathml', throwOnError: true, strict: 'ignore',
        trust: false, maxExpand: MAX_KATEX_EXPANSIONS, maxSize: MAX_KATEX_SIZE, macros: {},
      });
      computed = { html, issues: [] };
    } catch (error) {
      computed = { html: null, issues: [issueFromRenderError(source, scan, error)] };
    }
  }
  storeMathDisplay(key, source, computed);
  return cloneRender(computed);
}

/** Report every construct that the display renderer degrades to literal text. */
export const inspectLocalMathDisplay = (source: string, display = true): LocalMathDisplayIssue[] =>
  renderLocalMathDisplay(source, display).issues;
