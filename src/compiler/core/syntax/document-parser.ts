import { unified } from 'unified';
import remarkParse from 'remark-parse';
import { mayContainInlineImages, parseInlineImages } from './inline-images';
import type { LocalParserCapabilities } from '../../../local/parsing/parser-capabilities';
import type { Diagnostic, LocalNode, LocalRecovery, LocalVersionDeclaration, SourceRange } from '../../../local/types';
import type { FastMarkdownContext, FastMarkdownPlan, InlinePlanLookup } from '../../../local/parsing/fast-markdown';
import type { LocalOptionCheck } from '../../../local/configuration/options-core';
import { SourceContext, localCodeUnitPrefix, walkLocalNodes } from '../../../local/source/source-context';
import { ParseBudgetError, ParseWorkBudget, type ParseSessionCache } from '../../../local/parsing/parse-budget';
import { MAX_LOCAL_DIAGNOSTIC_LENGTH, MAX_LOCAL_DIAGNOSTICS, MAX_LOCAL_DOCUMENT_LENGTH } from '../../../contracts/limits';
import { diagnosticEnglish, localDiagnosticDetails, renderLocalDiagnostic, type LocalDiagnosticDetails } from '../../../local/configuration/diagnostics';
import { positionAutolinks } from '../../../local/parsing/autolink-positions';
import { markdownTreeFacts, parseMarkdownBlocks, type MarkdownStructure } from '../../../local/parsing/markdown-blocks';
import { HTML_NAMES, LocalBudgetError, MARK_CLOSE, MARK_OPEN, NATIVE_HTML_VOID, rangeEndAt, type DefinitionRange } from './document-internals';
import { parsePlainParagraphs } from '../../../local/parsing/plain-paragraphs';
import { maskLeakingAuthorBody } from '../../../local/parsing/author-markdown';
import { scanInterpolationEnd } from '../../../local/parsing/lexical';
import { createRegionScanner, type DocumentHeaders } from './document-region';
import { createMarkdownConverter } from './document-markdown';
import { createTagScanner } from './document-tags';
import { planRhmRecovery } from '../../../local/parsing/rhm-recovery';
import { HTML_VOID_ELEMENTS } from '../../../local/html/html-policy';
import { normalizeComponent } from '../../../contracts/component-kernel';

const MACRO_STRUCTURE = normalizeComponent({ name: 'macro', form: 'container', props: {} });
const USE_STRUCTURE = normalizeComponent({ name: 'use', form: 'leaf', props: {} });
const RECOVERY_CODES = new Set([
  'local.recovery.unclosed', 'local.recovery.mismatch', 'local.recovery.stray-close', 'local.html.repair', 'local.html.literal',
]);
const BUDGET_META: Readonly<Record<string, { budget: string; unit: string }>> = {
  'local.budget.nodes': { budget: 'maxSyntaxNodes', unit: 'nodes' },
  'local.budget.nesting': { budget: 'maxComponentDepth', unit: 'depth' },
  'local.budget.parse-work': { budget: 'maxParseWork', unit: 'work' },
  'local.budget.markdown-depth': { budget: 'maxMarkdownDepth', unit: 'depth' },
  'local.budget.raw': { budget: 'maxRawBodyChars', unit: 'characters' },
};
const DECL_COMPONENTS = new Set(['const', 'computed', 'dataset', 'external']);
const AUTHOR_NODE_TYPES = new Set(['authorCss', 'authorJavaScript', 'extendedHtmlRaw']);
const CONTAINER_HINT = /(?:^|[\r\n])(?:[ \t]{0,3}>|[ \t]*(?:[-+*]|\d{1,9}[.)])(?=[ \t]|[\r\n]|$))/;

const clock = () => globalThis.performance?.now?.() ?? Date.now();
const roundMs = (value: number) => Math.round(value * 1000) / 1000;
const mayHaveContainer = (source: string) =>
  CONTAINER_HINT.test(source) || (source.charCodeAt(0) === 0xfeff && CONTAINER_HINT.test(source.slice(1)));

const coreMarkdown: any = unified().use(remarkParse);
const markdownCache = new WeakMap<object, any>();

function markdownFor(capabilities?: LocalParserCapabilities): any {
  const plugins = capabilities?.markdownPlugins;
  if (!plugins?.length) return coreMarkdown;
  let processor = markdownCache.get(capabilities as object);
  if (!processor) {
    processor = unified().use(remarkParse);
    for (const plugin of plugins) processor.use(plugin as any);
    markdownCache.set(capabilities as object, processor);
  }
  return processor;
}

export interface ParsedLocal {
  nodes: LocalNode[];
  diagnostics: Diagnostic[];
  syntaxNodes?: number;
  regionNodes?: number;
  work?: ParserWork;
  hasAuthorOrDeclarations?: boolean;
  hasAuthorContent?: boolean;
  hasSemanticNodes?: boolean;
  checkpointFacts?: { hasElse: boolean; hasLegacyFence: boolean; hasDisplayMath: boolean };
  versionDeclaration?: LocalVersionDeclaration;
  theme?: string;
  themeRange?: SourceRange;
  plans?: FastMarkdownPlan[];
  recoveries?: LocalRecovery[];
}

export interface ParserWork {
  markdownCalls: number;
  fastBlocks: number;
  generalBlocks: number;
  fastCharacters: number;
  generalCharacters: number;
  mappingSegments: number;
  sourceLines: number;
  maxComponentDepth: number;
  parseWork?: number;
  maxMarkdownDepth?: number;
  cacheHits?: number;
  cacheMisses?: number;
  reusedBlocks?: number;
  reusedRows?: number;
  reusedItems?: number;
  reusedAst?: number;
  timings?: { shieldMs: number; regionMs: number; convertMs: number; totalMs: number };
}

/** Clamp, sort and merge source spans for the region scanner. */
export function normalizeSourceRanges(ranges: readonly SourceRange[] | undefined, length: number): SourceRange[] {
  if (!ranges?.length) return [];
  const clamped = ranges
    .filter(r => Number.isFinite(r.start) && Number.isFinite(r.end))
    .map(r => ({ start: Math.max(0, Math.min(length, r.start)), end: Math.max(0, Math.min(length, r.end)) }))
    .filter(r => r.end > r.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: SourceRange[] = [];
  for (const range of clamped) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

/** A lexical pass shields code before recognizing local tags, interpolation and math. */
export function parseDocumentSyntax(
  source: string, optionCheck: LocalOptionCheck, context?: SourceContext,
  cache?: ParseSessionCache, rowPlans?: InlinePlanLookup, literalRanges?: readonly SourceRange[],
): ParsedLocal {
  if (typeof source === 'string' && mayContainInlineImages(source)) {
    return parseInlineImages(source, cache, literalRanges, (body, ranges) =>
      parseBody(body, optionCheck, undefined, cache, undefined, ranges));
  }
  return parseBody(source, optionCheck, context, cache, rowPlans, literalRanges);
}

function parseBody(
  source: string, optionCheck: LocalOptionCheck, context?: SourceContext,
  cache?: ParseSessionCache, rowPlans?: InlinePlanLookup, literalRanges?: readonly SourceRange[],
): ParsedLocal {
  const diagnostics: Diagnostic[] = [];
  if (typeof source !== 'string' || source.length > MAX_LOCAL_DOCUMENT_LENGTH) {
    const isStr = typeof source === 'string';
    const details = isStr
      ? localDiagnosticDetails('local.budget.document', { limit: MAX_LOCAL_DOCUMENT_LENGTH })
      : localDiagnosticDetails('local.parse.source');
    return {
      nodes: [],
      diagnostics: [{
        code: isStr ? 'local.budget' : 'local.parse',
        message: isStr ? `Document exceeds the ${MAX_LOCAL_DOCUMENT_LENGTH}-character limit.` : 'Document source must be a string.',
        severity: 'error', range: { start: 0, end: isStr && source.length ? 1 : 0 }, line: 1, column: 1,
        messageKey: details.key, ...(details.params && { params: details.params }),
        phase: isStr ? 'resource' : 'source', recoverable: false,
        ...(isStr && { details: { budget: 'maxDocumentLength', limit: MAX_LOCAL_DOCUMENT_LENGTH, actual: source.length, unit: 'codeUnits' } }),
      }],
    };
  }
  if (!optionCheck.ok) {
    return {
      nodes: [],
      diagnostics: [{
        code: 'local.options.invalid', message: optionCheck.message, severity: 'error',
        phase: 'host', recoverable: false, range: { start: 0, end: 0 }, line: 1, column: 1,
        messageKey: optionCheck.key, ...(optionCheck.detail !== undefined && { params: { detail: optionCheck.detail } }),
      }],
    };
  }

  const { maxSyntaxNodes, markdownBreaks, schemaByName, externalComponentNames: externalNames, unmountedLeafNames, capabilities } = optionCheck;
  const strict = optionCheck.strict !== false, streaming = optionCheck.sourcePhase === 'streaming';
  const budget = new ParseWorkBudget({
    maxParseWork: optionCheck.maxParseWork, maxMarkdownDepth: optionCheck.maxMarkdownDepth, maxRawBodyChars: optionCheck.maxRawBodyChars,
  });
  const known = new Map(schemaByName);
  if (!known.has('macro')) known.set('macro', MACRO_STRUCTURE);
  if (!known.has('use')) known.set('use', USE_STRUCTURE);
  const htmlSupport = capabilities?.html, scanStructure = capabilities?.markdownStructure;
  const nativeHtmlNames: ReadonlySet<string> = htmlSupport?.nativeTagNames ?? HTML_NAMES;
  const decodeEntities = htmlSupport?.decodeEntities ?? ((v: string) => v);
  const markdown = markdownFor(capabilities);
  const sourceContext = context?.source === source ? context : new SourceContext(source);
  const { lineStarts } = sourceContext;
  const work: ParserWork = {
    markdownCalls: 0, fastBlocks: 0, generalBlocks: 0, fastCharacters: 0, generalCharacters: 0,
    mappingSegments: 0, sourceLines: lineStarts.length, maxComponentDepth: 0,
  };
  const cacheStart = cache?.counters(), startedAt = clock();
  let shieldPhaseMs = 0, regionPhaseMs = 0, convertPhaseMs = 0;
  const structures = new Map<string, MarkdownStructure>(), guarded = new Set<string>();

  const generalParse = (text: string): any => {
    const cached = cache?.readTree(text);
    if (cached?.hit) return cached.value;
    const tree = positionAutolinks(markdown.parse(text), text);
    cache?.writeTree(text, tree);
    return tree;
  };
  const ensureDepth = (text: string): void => {
    if (guarded.has(text) || !mayHaveContainer(text)) return;
    guarded.add(text);
    const { facts } = text === source ? sourceContext : new SourceContext(text);
    let depth = facts.maxMarkdownDepth;
    if (facts.potentialDepth > optionCheck.maxMarkdownDepth || depth > optionCheck.maxMarkdownDepth) {
      if (scanStructure) {
        const structure = scanStructure(text);
        structures.set(text, structure);
        depth = structure.maxDepth;
      } else {
        depth = 0;
        const pending = [{ node: generalParse(text), depth: 0 }];
        while (pending.length) {
          const cur = pending.pop()!;
          const nested = cur.depth + (cur.node.type === 'blockquote' || cur.node.type === 'list' ? 1 : 0);
          if ((depth = Math.max(depth, nested)) > optionCheck.maxMarkdownDepth) break;
          for (const child of cur.node.children ?? []) pending.push({ node: child, depth: nested });
        }
      }
    }
    budget.observeDepth(depth, 0, Math.max(1, text.length));
  };
  const finishWork = (): void => {
    work.parseWork = budget.parseWork;
    work.maxMarkdownDepth = budget.maxDepth;
    if (cache && cacheStart) {
      const end = cache.counters();
      work.cacheHits = end.hits - cacheStart.hits;
      work.cacheMisses = end.misses - cacheStart.misses;
      work.reusedBlocks = end.reusedBlocks - cacheStart.reusedBlocks;
      work.reusedRows = end.reusedRows - cacheStart.reusedRows;
      work.reusedItems = end.reusedItems - cacheStart.reusedItems;
      work.reusedAst = end.reusedAst - cacheStart.reusedAst;
    }
    work.timings = {
      shieldMs: roundMs(shieldPhaseMs), regionMs: roundMs(regionPhaseMs),
      convertMs: roundMs(convertPhaseMs), totalMs: roundMs(clock() - startedAt),
    };
  };
  const parseMarkdown = (text: string, tryFast = true, fastContext: FastMarkdownContext = { allowBraces: true }): any => {
    budget.charge(text.length + 1, 0, Math.max(1, text.length));
    ensureDepth(text);
    if (!tryFast || (!capabilities.markdownPlugins?.length && text.includes('|'))) {
      const tree = generalParse(text);
      work.markdownCalls++;
      work.generalBlocks += tree.children.length;
      work.generalCharacters += text.length;
      return tree;
    }
    const structure = scanStructure && (() => {
      let value = structures.get(text);
      if (value === undefined) structures.set(text, value = scanStructure(text));
      return value;
    });
    const { tree, stats } = parseMarkdownBlocks(text, generalParse, sourceContext, cache, structure, rowPlans, fastContext);
    work.markdownCalls++;
    work.fastBlocks += stats.fastBlocks;
    work.generalBlocks += stats.generalBlocks;
    work.fastCharacters += stats.fastCharacters;
    work.generalCharacters += stats.generalCharacters;
    return tree;
  };

  let serial = 0, nodeCount = 0, hasAuthorContent = false, hasDeclarations = false, hasSemanticNodes = false;
  const checkpointFacts = { hasElse: false, hasLegacyFence: false, hasDisplayMath: false };
  const fastPlans = new Set<FastMarkdownPlan>();
  const node = (type: string, start: number, end: number, extra: Partial<LocalNode> = {}): LocalNode => {
    if (nodeCount >= maxSyntaxNodes) {
      throw new LocalBudgetError('local.budget', `Syntax nodes exceed the limit of ${maxSyntaxNodes}.`,
        start, end, 'local.budget.nodes', { limit: maxSyntaxNodes }, nodeCount + 1);
    }
    nodeCount++;
    if (type === 'component' || type === 'hostComponent') {
      hasAuthorContent ||= !!extra.attrs && (Object.hasOwn(extra.attrs, 'css') || Object.hasOwn(extra.attrs, 'action-id'));
      if (type === 'component') {
        hasDeclarations ||= DECL_COMPONENTS.has(extra.name ?? '');
        checkpointFacts.hasElse ||= extra.name === 'else';
      }
    } else if (AUTHOR_NODE_TYPES.has(type)) hasAuthorContent = true;
    else if (type === 'math' || type === 'inlineMath') checkpointFacts.hasDisplayMath = true;
    else if (type === 'code' && extra.lang?.trim().toLowerCase() === 'reactive-md') checkpointFacts.hasLegacyFence = true;
    hasSemanticNodes ||= type === 'component' || type === 'hostComponent' || type === 'interpolation';
    return { type, id: `local-${serial++}`, range: { start, end }, ...extra };
  };

  const emitDiagnostic = (
    code: string, message: string | LocalDiagnosticDetails, severity: 'error' | 'warning',
    start: number, end = start + 1, details?: LocalDiagnosticDetails, structuredDetails?: Diagnostic['details'],
  ) => {
    if (diagnostics.length >= MAX_LOCAL_DIAGNOSTICS) {
      if (severity === 'warning') return;
      let idx = diagnostics.length - 1;
      while (idx >= 0 && diagnostics[idx].severity !== 'warning') idx--;
      if (idx < 0) return;
      diagnostics.splice(idx, 1);
    }
    const text = typeof message === 'string' ? message : diagnosticEnglish(message);
    const resolved = typeof message === 'string' ? details : message;
    const safeStart = Math.max(0, Math.min(source.length, start));
    const safeEnd = Math.max(safeStart, Math.min(source.length, Math.max(safeStart, end)));
    const lineIndex = sourceContext.lineIndexAt(safeStart);
    const key = resolved?.key ?? code, bounded = localDiagnosticDetails(key, resolved?.params);
    const resource = BUDGET_META[key], limit = bounded.params?.limit;
    diagnostics.push({
      code,
      message: text.length > MAX_LOCAL_DIAGNOSTIC_LENGTH ? `${localCodeUnitPrefix(text, MAX_LOCAL_DIAGNOSTIC_LENGTH - 1)}…` : text,
      severity,
      range: { start: safeStart, end: safeEnd },
      line: lineIndex + 1,
      column: safeStart - lineStarts[lineIndex] + 1,
      messageKey: bounded.key,
      phase: code.startsWith('local.budget') ? 'resource' : 'parse', recoverable: severity === 'warning',
      ...(resource && typeof limit === 'number' && typeof structuredDetails?.actual === 'number'
        && { details: { ...resource, limit, actual: structuredDetails.actual, ...structuredDetails } }),
      ...(bounded.params && { params: bounded.params }),
    });
  };
  const error = (code: string, message: string | LocalDiagnosticDetails, start: number, end = start + 1, details?: LocalDiagnosticDetails, structured?: Diagnostic['details']) =>
    emitDiagnostic(code, message, 'error', start, end, details, structured);
  const warning = (code: string, message: string | LocalDiagnosticDetails, start: number, end = start + 1, details?: LocalDiagnosticDetails) =>
    emitDiagnostic(code, message, 'warning', start, end, details);

  const reportBudgetFailure = (cause: unknown, includeRecoveries = false): ParsedLocal | undefined => {
    if (cause instanceof ParseBudgetError) {
      const key = cause.kind === 'parse-work' ? 'local.budget.parse-work' : cause.kind === 'markdown-depth' ? 'local.budget.markdown-depth' : 'local.budget.raw';
      const actual = cause.kind === 'parse-work' ? budget.parseWork : cause.kind === 'markdown-depth' ? budget.maxDepth : cause.actual;
      const params: Record<string, string | number> = cause.kind === 'raw-body' ? { name: cause.component ?? '', limit: cause.limit } : { limit: cause.limit };
      error('local.budget', { key, params }, cause.start, cause.end, undefined,
        typeof actual === 'number' ? { ...BUDGET_META[key], limit: cause.limit, actual } : undefined);
      finishWork();
      return { nodes: [], diagnostics, work, ...(includeRecoveries && recoveries.length && { recoveries }) };
    }
    if (cause instanceof LocalBudgetError) {
      const resource = cause.key === 'local.budget.nodes' || cause.key === 'local.budget.nesting' ? BUDGET_META[cause.key] : undefined;
      const limit = cause.params?.limit;
      error(cause.code, cause.message, cause.start, cause.end,
        { key: cause.key, ...(cause.params && { params: cause.params }) },
        resource && typeof limit === 'number' && cause.actual !== undefined ? { ...resource, limit, actual: cause.actual } : undefined);
      if (includeRecoveries) finishWork();
      return { nodes: [], diagnostics, ...(includeRecoveries ? { work, ...(recoveries.length && { recoveries }) } : {}) };
    }
    return undefined;
  };

  let recoveries: LocalRecovery[] = [], recoveryRanges: readonly SourceRange[] = [];
  try {
    budget.charge(source.length, 0, Math.max(1, source.length));
    ensureDepth(source);
    const plain = literalRanges?.length ? undefined : parsePlainParagraphs(source, markdownBreaks, node);
    if (plain !== undefined) {
      work.fastBlocks = plain.length;
      work.fastCharacters = source.length;
      finishWork();
      return {
        nodes: plain, diagnostics, syntaxNodes: nodeCount, regionNodes: 0, work,
        hasAuthorOrDeclarations: false, hasAuthorContent: false, hasSemanticNodes: false, checkpointFacts,
      };
    }
  } catch (cause) {
    const failed = reportBudgetFailure(cause);
    if (failed) return failed;
    throw cause;
  }

  const reservedMarkers = new Set(source.match(new RegExp(MARK_OPEN + '[0-9]+' + MARK_CLOSE, 'g')) ?? []);
  const codeRanges: SourceRange[] = [], rootMathLiterals: SourceRange[] = [], rootDefinitions: DefinitionRange[] = [];
  const sourceBomOffset = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  let rootMarkdown: any, maskedAuthorBody = false;
  try {
    const markdownSource = source.slice(sourceBomOffset);
    rootMarkdown = parseMarkdown(markdownSource, true, {
      allowBraces: true,
      shield(text, offset) {
        if (!text.includes('{{')) return;
        const parts: string[] = [];
        let cursor = 0, search = 0;
        while (search < text.length) {
          const start = text.indexOf('{{', search);
          if (start < 0) break;
          const stop = scanInterpolationEnd(source, start + offset + sourceBomOffset, offset + sourceBomOffset + text.length) - offset - sourceBomOffset;
          if (stop <= start || /[\r\n]/.test(text.slice(start, stop))) return;
          parts.push(text.slice(cursor, start), 'v'.repeat(stop - start));
          cursor = search = stop;
        }
        return parts.length ? parts.join('') + text.slice(cursor) : undefined;
      },
    });
    if (!source.includes('{{') && rootMarkdown.children.length === 1 && rootMarkdown.children[0].type === 'rhmFastBlock') {
      const overflow = (rootMarkdown.children[0].plan as FastMarkdownPlan).overflowAt(maxSyntaxNodes);
      if (overflow) throw new LocalBudgetError('local.budget', `Syntax nodes exceed the limit of ${maxSyntaxNodes}.`,
        overflow.start + sourceBomOffset, overflow.end + sourceBomOffset, 'local.budget.nodes', { limit: maxSyntaxNodes }, maxSyntaxNodes + 1);
    }
    let facts = markdownTreeFacts(rootMarkdown);
    if (/<(?:css|javascript|iframe|dl|section|figure|figcaption)(?=[\s/>])/i.test(markdownSource)) {
      for (let shadow = markdownSource, cursor = 0;;) {
        const repaired = maskLeakingAuthorBody(shadow, facts.codeRanges, facts.definitions, known, cursor);
        if (!repaired) break;
        maskedAuthorBody = true;
        shadow = repaired.source;
        cursor = repaired.end;
        rootMarkdown = parseMarkdown(shadow, false);
        facts = markdownTreeFacts(rootMarkdown);
      }
    }
    const shift = (r: SourceRange): SourceRange => ({ start: r.start + sourceBomOffset, end: r.end + sourceBomOffset });
    for (const r of facts.codeRanges) codeRanges.push(shift(r));
    for (const r of facts.definitions) if (r.end > r.start) rootDefinitions.push(shift(r));
    for (const r of facts.mathLiterals) rootMathLiterals.push(shift(r));
    shieldPhaseMs = clock() - startedAt;
  } catch (cause) {
    const failed = reportBudgetFailure(cause);
    if (failed) return cause instanceof LocalBudgetError ? { ...failed, work } : failed;
    error('local.parse', { key: 'local.parse.markdown' }, 0, undefined);
    return { nodes: [], diagnostics };
  }

  rootDefinitions.sort((a, b) => a.start - b.start || b.end - a.end);
  rootMathLiterals.sort((a, b) => a.start - b.start);
  const rootDefinitionRanges: DefinitionRange[] = [];
  for (const r of rootDefinitions) {
    const last = rootDefinitionRanges.at(-1);
    if (last && r.start < last.end) last.end = Math.max(last.end, r.end);
    else rootDefinitionRanges.push({ ...r });
  }
  const codeEndAt = (offset: number) => rangeEndAt(codeRanges, offset);
  const headers: DocumentHeaders = { themeHeaders: 0, headerCursor: 0, versionHeaders: 0 };
  const convert = createMarkdownConverter({
    source, maxSyntaxNodes, budget, markdownBreaks, isInlineName: name => schemaByName.get(name)?.form === 'inline',
    sourceContext, work, parseMarkdown, readNodeCount: () => nodeCount, fastPlans, node,
    reservedMarkers, sourceBomOffset, rootMarkdown, maskedAuthorBody, error,
  });
  let region: ReturnType<typeof createRegionScanner>;
  const scanner = createTagScanner({
    source, strict, known, htmlSupport, decodeEntities, decodeAttribute: htmlSupport?.decodeAttribute ?? decodeEntities,
    sourceContext, node, codeEndAt, error, region: (...args) => region(...args), convert,
  });

  try {
    const rawCloseCache = new Map<number, { bodyEnd: number; closeStart: number; closeEnd: number } | null>();
    if (!strict && source.includes('<')) {
      const plan = planRhmRecovery(source, {
        facts: sourceContext.facts, definitions: rootDefinitionRanges,
        isKnown: name => known.has(name),
        isRawBody: name => known.get(name)?.form === 'container' && known.get(name)?.structure.rule === 'raw-body',
        rawBodyEnd(name, bodyStart) {
          if (rawCloseCache.has(bodyStart)) return rawCloseCache.get(bodyStart)?.closeEnd ?? null;
          const close = scanner.rawBodyClose(bodyStart, name, source.length, (u, f, t) => budget.charge(u, f, t));
          rawCloseCache.set(bodyStart, close);
          return close?.closeEnd ?? null;
        },
        checkRawBody: (length, start, end, name) => budget.checkRawBody(length, start, end, name),
        streaming,
        isPaired: name => { const s = known.get(name); return s === undefined ? !unmountedLeafNames.has(name) : s.form !== 'leaf'; },
        isHtmlName: name => htmlSupport !== undefined && (HTML_NAMES.has(name) || nativeHtmlNames.has(name)),
        isVoidHtml: name => NATIVE_HTML_VOID.has(name) || HTML_VOID_ELEMENTS.has(name),
        rawHtmlEnd(name, bodyStart, insideContainer) {
          if (name === 'plaintext') return source.length;
          if (name === 'pre' || name === 'code') return scanner.htmlCloseEnd(bodyStart, name, source.length, insideContainer)?.end ?? null;
          const close = new RegExp(`</${name}\\s*>`, 'i').exec(source.slice(bodyStart));
          return close ? bodyStart + close.index + close[0].length : null;
        },
        protectedEnd: (offset, insideContainer) => scanner.protectedEnd(offset, source.length, insideContainer),
        codeEndAt,
        readTag(offset) {
          const scanned = scanner.scanTag(offset, source.length);
          if (scanned) return { name: scanned.name, closing: scanned.closing, self: scanned.self, end: scanned.end, complete: true };
          const head = /^<(\/?)([A-Za-z][A-Za-z0-9_-]*)(?=[\s/>])/.exec(source.slice(offset, Math.min(source.length, offset + 256)));
          return head ? { name: head[2], closing: Boolean(head[1]), self: false, end: offset + head[0].length, complete: false } : null;
        },
        beginsLine: scanner.beginsLine, charge: (u, f, t) => budget.charge(u, f, t),
      });
      recoveryRanges = plan.ranges;
      recoveries = [...plan.recoveries];
    }
    if (literalRanges?.length) recoveryRanges = normalizeSourceRanges([...recoveryRanges, ...literalRanges], source.length);

    region = createRegionScanner({
      source, diagnostics, maxSyntaxNodes, strict, budget, known, externalNames,
      unmountedLeafNames, suggestionNames: [...schemaByName.keys()], htmlSupport, nativeHtmlNames, sourceContext,
      work, ensureDepth, parseMarkdown, node, codeRanges, recoveryRanges, recoveries,
      rootMathLiterals, rootDefinitionRanges, error, warning, headers, scanner, convert,
      streaming, literalExpressions: optionCheck.embedding.expressions === 'literal', rawCloseCache,
    });

    const regionStart = clock();
    const result = region(0, source.length);
    const regionNodes = nodeCount;
    regionPhaseMs = clock() - regionStart;
    const convertStart = clock();
    const nodes = convert(0, source.length, result.tokens);
    convertPhaseMs = clock() - convertStart;

    const defined = new Set<string>();
    for (const item of walkLocalNodes(nodes)) if (item.type === 'footnoteDefinition' && item.identifier) defined.add(item.identifier);
    for (const item of walkLocalNodes(nodes)) {
      if (item.type === 'footnoteReference' && (!item.identifier || !defined.has(item.identifier))) {
        item.type = 'text';
        item.value = source.slice(item.range.start, item.range.end);
        delete item.identifier;
        delete item.label;
      }
    }

    recoveries.sort((a, b) => a.causeRange.start - b.causeRange.start || a.causeRange.end - b.causeRange.end
      || a.affectedRange.start - b.affectedRange.start || a.affectedRange.end - b.affectedRange.end || a.code.localeCompare(b.code));
    if (!strict && recoveries.length) {
      const seen = new Set<string>();
      let emitted = false;
      for (const r of recoveries) {
        if (!RECOVERY_CODES.has(r.code)) continue;
        const id = `${r.code}:${r.causeRange.start}:${r.causeRange.end}:${r.affectedRange.start}:${r.affectedRange.end}:${r.boundary}`;
        if (seen.has(id)) continue;
        seen.add(id);
        warning(r.code, renderLocalDiagnostic(r.code, 'en'), r.causeRange.start, r.causeRange.end, { key: r.code });
        emitted = true;
      }
      if (emitted) diagnostics.sort((a, b) => a.range.start - b.range.start || a.range.end - b.range.end);
    }
    finishWork();
    const { theme, themeRange, versionDeclaration } = headers;
    return {
      nodes, diagnostics,
      hasAuthorOrDeclarations: hasAuthorContent || hasDeclarations,
      hasAuthorContent,
      hasSemanticNodes: hasSemanticNodes || hasAuthorContent || checkpointFacts.hasDisplayMath || checkpointFacts.hasLegacyFence,
      checkpointFacts, syntaxNodes: nodeCount, regionNodes, work,
      ...(fastPlans.size && { plans: [...fastPlans] }),
      ...(versionDeclaration && { versionDeclaration }),
      ...(theme !== undefined && { theme }),
      ...(themeRange && { themeRange }),
      ...(recoveries.length && { recoveries }),
    };
  } catch (cause) {
    const failed = reportBudgetFailure(cause, true);
    if (failed) return failed;
    error('local.parse', { key: 'local.parse.document', params: { detail: cause instanceof Error ? cause.message : String(cause) } }, 0, undefined);
    return { nodes: [], diagnostics, ...(recoveries.length && { recoveries }) };
  }
}
