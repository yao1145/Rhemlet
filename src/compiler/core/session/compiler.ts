import type { SessionAssembly } from '../../../local/configuration/session-assembly';
import type { LocalOptionCheck } from '../../../local/configuration/options-core';
import {
  DEFAULT_MAX_LOCAL_MARKDOWN_DEPTH, DEFAULT_MAX_LOCAL_PARSE_WORK,
  DEFAULT_MAX_LOCAL_RAW_BODY_CHARS, DEFAULT_MAX_LOCAL_SYNTAX_NODES, MAX_LOCAL_DOCUMENT_LENGTH,
} from '../../../contracts/limits';
import { inheritControlRevision, markControlRevision } from '../../../local/compilation/control-revision';
import { markStaticBlock, staticBlockIdentity } from '../../../local/compilation/static-block-identity';
import { inheritDocumentPresentation, inheritPresentationRevision, markPresentationRevision } from '../../../local/compilation/presentation-revision';
import { editControlLabel } from '../incremental/control-label-edit';
import { compileLocalWithParser } from '../semantics/compiler-pipeline';
import { compileLocalCore, invalidOptionsResult } from '../semantics/compiler-core';
import { compileRecovering, compileStreaming } from './recovery';
import { readEmbedding } from '../../../local/configuration/embedding';
import { compilerComponentConfigKey } from '../../../local/configuration/options-core';
import type { LocalParseCache } from '../../../local/parsing/parse-cache';
import { LocalSemanticCache } from '../semantics/semantic-cache';
import { SemanticGraph, type SemanticTaskStats } from '../semantics/semantic-graph';
import { sourceChange } from '../../../local/source/source-change';
import { plainCompiledData } from '../publication/compiled-data';
import type { LocalCompileOptions, LocalCompileResult, LocalNode, LocalSourcePhase } from '../../../local/types';
import { DocumentContextRequired, type BlockOptions } from '../syntax/block-parser';
import { parseRevision, unchangedWork, type SourceEdit, type SyntaxRevision, type SyntaxWork } from '../incremental/revision';
import { isFlatControlSnapshot, publishFlatControls } from '../incremental/control-label';
import { retainMacroSyntax } from '../syntax/authored-syntax';
import { parseDocumentSyntax, type ParsedLocal } from '../syntax/document-parser';
import { DocumentNodePublisher, editDocumentSyntax, editDocumentBlock, preserveDocumentPublication, retainPresentationEdit } from '../incremental/document-edit';
import { editNestedControlLabel, nestedNumericControls } from '../incremental/nested-control-label';
import { SourceText } from '../syntax/source-text';
import { mayContainInlineImages } from '../syntax/inline-images';
import { editTableRow } from '../incremental/table-edit';
import { localDiagnosticDetails } from '../../../local/configuration/diagnostics';
import { findSyntaxNodeOverflow, lowerSyntax } from '../syntax/syntax';
import { StaticMarkdownPublisher } from '../publication/static-markdown';
import { proseSnapshot, publishReusedProse, reuseAfterProseEdit, type ProseSnapshot } from '../semantics/semantic-reuse';

const CONTAINER_HINT = /(?:^|[\r\n])(?:[ \t]{0,3}>|[ \t]*(?:[-+*]|\d{1,9}[.)])(?=[ \t]|[\r\n]|$))/;
const NESTED_LIST_OR_QUOTE = /^(?:[ \t]{2,}(?:[-+*]|\d{1,9}[.)])|\t(?:[-+*]|\d{1,9}[.)])|[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+(?:(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)|>)|[ \t]*>)/m;
const DECL_NAMES = new Set(['const', 'computed', 'external', 'dataset']);

function positionAt(text: string, offset: number): { line: number; column: number } {
  let line = 1, lineStart = 0;
  for (let i = 0; i < offset; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 10) { line++; lineStart = i + 1; }
    else if (ch === 13) {
      if (text.charCodeAt(i + 1) === 10) { if (i + 1 >= offset) break; i++; }
      line++; lineStart = i + 1;
    }
  }
  return { line, column: offset - lineStart + 1 };
}

function fastSyntaxBudgetResult(
  text: string, revision: SyntaxRevision, checked: Extract<LocalOptionCheck, { ok: true }>,
): LocalCompileResult | undefined {
  if (!checked.strict || checked.maxParseWork !== DEFAULT_MAX_LOCAL_PARSE_WORK
    || revision.hasDocumentReferences || text.includes('<!--')
    || (revision.overflowEarly && CONTAINER_HINT.test(text) && (checked.maxMarkdownDepth < 1 || NESTED_LIST_OR_QUOTE.test(text)))) return;
  const overflow = findSyntaxNodeOverflow(revision.tree, checked.maxSyntaxNodes, revision.lexicalSpans > 0);
  if (!overflow) return;
  const safeStart = Math.max(0, Math.min(text.length, overflow.start));
  const safeEnd = Math.max(safeStart, Math.min(text.length, Math.max(safeStart, overflow.end)));
  const limit = checked.maxSyntaxNodes, details = localDiagnosticDetails('local.budget.nodes', { limit });
  return {
    ok: false,
    diagnostics: [{
      code: 'local.budget', message: `Syntax nodes exceed the limit of ${limit}.`,
      severity: 'error', range: { start: safeStart, end: safeEnd }, ...positionAt(text, safeStart),
      messageKey: details.key, phase: 'resource', recoverable: false,
      details: { budget: 'maxSyntaxNodes', limit, actual: limit + 1, unit: 'nodes' },
      ...(details.params && { params: details.params }),
    }],
  };
}

export interface RevisionResult {
  readonly supported: true;
  readonly result: LocalCompileResult;
  readonly work: SyntaxWork & {
    readonly scope?: 'document';
    readonly semantics: 'static' | 'evaluated' | 'reused';
    readonly semanticTasks?: SemanticTaskStats;
    readonly documentTimings?: Readonly<Record<string, number>>;
  };
}

export interface RevisionSession {
  withDocumentExpressions?(options: LocalCompileOptions): RevisionSession;
  cacheStats(): { parse?: LocalParseCache['stats']; semantic?: LocalSemanticCache['stats'] };
  advancePresentation?(text: string, leaf: LocalNode): boolean;
  compile(collectPerformance?: boolean): RevisionResult;
  edit(from: number, to: number, insert: string, collectPerformance?: boolean, publication?: LocalCompileResult, snapshot?: string): RevisionResult;
}

interface DocumentSyntax {
  source: string;
  parsed: ParsedLocal;
  pending?: { replacement: LocalNode; edit: SourceEdit; delta: number };
}

interface DeclarationReplay {
  graph?: SemanticGraph;
  semantic?: LocalSemanticCache;
  revision?: SyntaxRevision;
  parsed?: ParsedLocal;
}

function materializeSyntax(syntax: DocumentSyntax): DocumentSyntax | undefined {
  if (!syntax.pending) return syntax;
  const parsed = retainPresentationEdit(syntax.parsed, syntax.pending.replacement, syntax.pending.edit, syntax.pending.delta);
  return parsed && { source: syntax.source, parsed };
}

function retainSyntax(syntax: DocumentSyntax, text: string, edit: SourceEdit, replacement?: LocalNode): DocumentSyntax | undefined {
  const { pending } = syntax, delta = text.length - syntax.source.length;
  if (replacement?.type === 'paragraph' && (!pending || pending.replacement.id === replacement.id)) {
    return { source: text, parsed: syntax.parsed, pending: { replacement, delta: delta + (pending?.delta ?? 0), edit: pending?.edit ?? edit } };
  }
  const current = materializeSyntax(syntax);
  const parsed = current && retainPresentationEdit(current.parsed, replacement, edit, delta);
  return parsed && { source: text, parsed };
}

function onlyStrippedDeclarations(input: LocalNode[], output: LocalNode[]): boolean {
  let at = 0;
  for (const node of input) {
    if (node === output[at]) at++;
    else if (node.type !== 'component' || !DECL_NAMES.has(node.name ?? '')) return false;
  }
  return at === output.length;
}

const defaultOptions = new WeakMap<SessionAssembly, LocalOptionCheck>();
function defaultCheck(assembly: SessionAssembly): LocalOptionCheck {
  let checked = defaultOptions.get(assembly);
  if (!checked) defaultOptions.set(assembly, checked = assembly.readOptions());
  return checked;
}

export const compileRevision = (
  frontend: CompilerFrontend, source: string, options?: LocalCompileOptions, mark?: (stage: string) => void,
): RevisionResult => createSession(frontend, source, options, false, false, undefined, mark).compile();

export const createRevisionSession = (
  frontend: CompilerFrontend, source: string, options?: LocalCompileOptions,
): RevisionSession => createSession(frontend, source, options, true);

export type SinglePassDefaults = Extract<LocalOptionCheck, { ok: true }>;
export interface SinglePassPublication {
  readonly publication: LocalCompileResult;
  readonly syntaxNodes: number;
  readonly semantics: 'static' | 'evaluated';
}

export type InitialParser = (
  source: string, options: BlockOptions, singlePass: SinglePassDefaults | undefined,
  parseRegion: (text: string) => ParsedLocal, maxParseWork: number,
) => SyntaxRevision | ParsedLocal | SinglePassPublication | undefined;

export interface CompilerFrontend {
  readonly assembly: SessionAssembly;
  readonly backend: NonNullable<import('./worker-session').LocalIncrementalStats['backend']>;
  document(): LocalParseCache;
  readonly projection?: SyntaxProjection;
}

interface SyntaxProjection {
  sourceIndex?: import('../semantics/compiler-services').LocalCompilerCoreServices['sourceIndex'];
  initial: InitialParser;
  advance(revision: SyntaxRevision, leaf: LocalNode, delta: number): SyntaxRevision | undefined;
}

export const createSharedRevisionSession = (
  frontend: CompilerFrontend, source: string, options?: LocalCompileOptions,
  preview?: LocalSourcePhase, mark?: (stage: string) => void,
): RevisionSession => createSession(frontend, source, options, true, true, preview, mark);

const toChange = (edit: SourceEdit) => {
  const newTo = edit.from + edit.inserted;
  return { from: edit.from, oldTo: edit.to, newTo, delta: newTo - edit.to };
};

function createSession(
  frontend: CompilerFrontend, initial: string, input: LocalCompileOptions | undefined,
  retain: boolean, shared = false, preview?: LocalSourcePhase,
  mark?: (stage: string) => void, replay?: DeclarationReplay,
): RevisionSession {
  const { assembly, projection } = frontend;
  const checked = input === undefined ? defaultCheck(assembly) : assembly.readOptions(input);
  const options = checked.ok && input ? Object.freeze({ ...input }) : input;
  const htmlIslands = checked.ok && options?.htmlIslands
    ? (options.htmlIslands === true ? { includeCodeBlocks: true } : options.htmlIslands) : undefined;
  const defaultEmbedding = checked.ok && checked.embedding === readEmbedding(undefined);
  const hasLoweredLimits = checked.ok && options?.limits !== undefined && (
    checked.maxSyntaxNodes < DEFAULT_MAX_LOCAL_SYNTAX_NODES || checked.maxParseWork < DEFAULT_MAX_LOCAL_PARSE_WORK
    || checked.maxMarkdownDepth < DEFAULT_MAX_LOCAL_MARKDOWN_DEPTH || checked.maxRawBodyChars < DEFAULT_MAX_LOCAL_RAW_BODY_CHARS
  );
  // The recovery parser is authoritative, not mandatory for every final revision.
  // The V3 checkpoint frontend accepts only syntax it can represent; its local
  // parser callbacks also receive the *original* loose option set.
  const loosePreview = preview === 'final' && checked.ok && !checked.strict;
  const looseProjection = !!projection && checked.ok && !checked.strict && !hasLoweredLimits;
  const streamingPreview = preview === 'streaming';
  const streamingProjection = !!projection && checked.ok && (streamingPreview || checked.sourcePhase === 'streaming') && !hasLoweredLimits;
  const blockOptions: BlockOptions | undefined = !checked.ok
    || ((checked.sourcePhase === 'streaming' || streamingPreview) && !streamingProjection)
    || checked.maxParseWork < DEFAULT_MAX_LOCAL_PARSE_WORK
    || (loosePreview && !looseProjection) ? undefined : {
    markdownBreaks: checked.markdownBreaks, gfm: !!checked.capabilities.markdownPlugins?.length,
    nativeHtml: !!checked.capabilities.html, maxMarkdownDepth: checked.maxMarkdownDepth,
    maxSyntaxNodes: checked.maxSyntaxNodes, components: checked.schemaByName,
    // Loose final and streaming publications expose the authored nodes/IDs even
    // when an HTML-island hint is supplied. Keep that public IR contract.
    externalNames: checked.externalComponentNames, ...(htmlIslands && !looseProjection && !streamingProjection && { htmlIslands }),
  };
  const staticPublisher = checked.ok && !checked.documentExpressions && checked.embedding.allowImages
    ? new StaticMarkdownPublisher(checked.config || !options?.hostComponents ? compilerComponentConfigKey(checked) : undefined) : undefined;
  const withStreamingStatus = <T extends LocalCompileResult>(result: T): T =>
    streamingPreview && result.ok && !result.diagnostics.length && !result.recoveries?.length
      ? { ...result, status: 'partial' as const, transientDiagnostics: [] as const }
      : result;
  const invalidSource = typeof initial === 'string' ? undefined : { value: initial };
  let source = SourceText.from(invalidSource ? '' : initial);
  let hasInlineImages = !invalidSource && mayContainInlineImages(initial);
  let revision = replay?.revision, authored = replay?.parsed, retainedSemantics = replay?.semantic;
  const graph = replay?.graph ?? (retain && checked.ok && checked.embedding.expressions === 'evaluate' ? new SemanticGraph() : undefined);
  replay = undefined;
  let documentResult: RevisionResult | undefined, documentEditWork: number | undefined, documentSyntax: DocumentSyntax | undefined;
  let lastGood: { syntax: DocumentSyntax; result: RevisionResult; work: number } | undefined;
  let documentParser: LocalParseCache | undefined, documentPublisher: DocumentNodePublisher | undefined;
  let retainedProse: ProseSnapshot | undefined;
  let retainedControls: Extract<LocalCompileResult, { ok: true }> | undefined, retainedNested: typeof retainedControls;

  const isStock = (name: string) => checked.ok && checked.componentByName.has(name) && checked.componentByName.get(name) === assembly.stockDefinition(name);
  const canReuseControls = retain && checked.ok && checked.embedding.allowInteractive && checked.embedding.expressions === 'evaluate'
    && isStock('slider') && isStock('number');
  const recovering = streamingPreview || (!!preview && checked.ok && !checked.strict);
  const editFeatures = projection ? { append: true, references: checked.ok && checked.strict && !recovering } : undefined;
  const fragmentOptions = streamingPreview ? assembly.readOptions({ ...options, sourcePhase: 'streaming' }) : checked;
  const canProjectDocument = (retain || !!projection) && checked.ok && fragmentOptions.ok && !hasLoweredLimits;
  const canEditDocument = retain && canProjectDocument
    && (options?.config === undefined || (!!projection && !!blockOptions && (checked.strict || looseProjection)));
  const emptyFacts = () => ({ hasElse: false, hasLegacyFence: false, hasDisplayMath: false });
  const clearRetained = () => { retainedProse = retainedControls = retainedNested = undefined; };

  function stockThemeBody(text: string): boolean {
    if (!checked.ok) return false;
    for (const [, name] of text.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9_.:-]*)/g)) {
      if (name === 'theme' || name === 'const' || name === 'computed') continue;
      const stock = assembly.stockDefinition(name), active = checked.componentByName.get(name);
      if (!stock || !active || checked.externalComponentNames.has(name)
        || active.id !== stock.id || active.version !== stock.version || active.protocol !== stock.protocol) return false;
    }
    return true;
  }

  const publishControls = (
    result: NonNullable<typeof retainedControls>, work: SyntaxWork & { semanticTasks?: SemanticTaskStats }, semantics: 'evaluated' | 'reused',
  ): RevisionResult => {
    retainedControls = result;
    return { supported: true, result: shared ? result : publishFlatControls(result), work: { ...work, semantics } };
  };

  function semanticServices() {
    const semantic = retain ? retainedSemantics ??= new LocalSemanticCache(assembly.semantics.display) : new LocalSemanticCache(assembly.semantics.display);
    if (checked.ok) semantic.begin(checked.componentConfigKey);
    return {
      graph, semantic, publishDependencies: projection !== undefined,
      display: assembly.semantics.display && ((value: string, block: boolean) => semantic.display(value, block)),
      htmlFragment: assembly.semantics.htmlFragment, plotMath: assembly.semantics.plotMath,
    };
  }

  function runSemantics(text: string, compile: () => LocalCompileResult) {
    graph?.begin(typeof text === 'string' ? text : '');
    const result = compile(), semanticTasks = graph?.end();
    return { result, semanticTasks: semanticTasks && (semanticTasks.evaluated || semanticTasks.reused) ? semanticTasks : undefined };
  }

  function publishDocumentEdit(
    result: LocalCompileResult, start: number, end: number, total: number,
    semantics: 'evaluated' | 'reused', semanticTasks?: SemanticTaskStats, spans = 1,
  ): RevisionResult {
    documentResult = {
      supported: true, result,
      work: {
        scope: 'document', semantics, reparsedFrom: start, reparsedTo: end,
        scannedCodeUnits: end - start, parsedSpans: spans, reusedSpans: Math.max(0, total - spans),
        ...(semanticTasks && { semanticTasks }),
      },
    };
    return shared ? documentResult : { ...documentResult, result: plainCompiledData(result) };
  }

  function compileDocument(profile: boolean, patch?: ReturnType<typeof editDocumentSyntax>, initialTree?: ParsedLocal): RevisionResult {
    if (documentResult) {
      const { work, result } = documentResult;
      return {
        supported: true, result: shared ? result : plainCompiledData(result),
        work: { scope: 'document', semantics: 'reused', reparsedFrom: 0, reparsedTo: 0, scannedCodeUnits: 0, parsedSpans: 0, reusedSpans: work.parsedSpans + work.reusedSpans },
      };
    }
    documentSyntax = undefined;
    const text = invalidSource ? invalidSource.value : source.toString();
    const parser = retain && checked.ok ? documentParser ??= frontend.document() : undefined;
    const services = parser ? {
      parser: patch ? { parse: (...args: Parameters<LocalParseCache['parse']>) => args[4]?.length ? parser.parse(...args) : patch.parsed } : parser,
      semantic: retainedSemantics ??= new LocalSemanticCache(assembly.semantics.display),
    } : undefined;
    const collectPerf = profile || options?.observer?.onTrace !== undefined;
    const recovered = streamingPreview && !initialTree ? compileStreaming(assembly, text, options, services, collectPerf)
      : loosePreview && !initialTree ? compileRecovering(assembly, text, options, services, collectPerf) : undefined;
    let parsed: ParsedLocal | undefined = recovered?.parsed;
    const compiled = recovered ?? runSemantics(text, () => {
      if (!checked.ok) return invalidOptionsResult(checked);
      if (initialTree) {
        parsed = initialTree;
        return compileLocalWithParser(text, options, checked, () => initialTree, semanticServices(), undefined, mark);
      }
      return compileLocalCore(text, options, checked, {
        ...semanticServices(), parser, sourceIndex: retain || hasInlineImages ? undefined : projection?.sourceIndex,
      }, tree => { parsed = canEditDocument && !tree.diagnostics.length ? { ...tree, plans: undefined } : tree; }, mark);
    });
    if ((loosePreview || streamingPreview) && initialTree && (!compiled.result.ok || compiled.result.diagnostics.length || compiled.result.recoveries?.length)) {
      return compileDocument(profile);
    }
    const semanticTasks = 'semanticTasks' in compiled ? compiled.semanticTasks : undefined;
    if (profile) mark?.('publication-start');
    const rawPublished = shared && canEditDocument && !recovered ? (documentPublisher ??= new DocumentNodePublisher()).publish(compiled.result) : plainCompiledData(compiled.result);
    const published = initialTree && !recovered ? withStreamingStatus(rawPublished) : rawPublished;
    if (profile) mark?.('publicationMs');
    const outcome: RevisionResult = {
      supported: true, result: published,
      work: {
        scope: 'document', semantics: 'evaluated', reparsedFrom: 0, reparsedTo: source.length,
        scannedCodeUnits: source.length, parsedSpans: parsed?.nodes.length ?? 0, reusedSpans: 0,
        ...(semanticTasks && { semanticTasks }), ...(profile && recovered && { documentTimings: recovered.timings }),
      },
    };
    if (shared && !recovered && parsed && published.ok) retainMacroSyntax(published.document, parsed);
    if (patch && recovered?.attempts === 1 && parsed === patch.parsed) {
      if (!parsed.diagnostics.length && !published.transientDiagnostics?.length) documentSyntax = { source: text, parsed };
      else documentEditWork = undefined;
      return publishDocumentEdit(published, patch.start, patch.end, parsed.nodes.length, 'evaluated', undefined, patch.spans);
    }
    if (retain && checked.ok) {
      documentEditWork = !hasInlineImages && canEditDocument && parsed && !parsed.diagnostics.length && !parsed.recoveries?.length
        && !recovered?.literalRanges.length && !published.transientDiagnostics?.length ? (initialTree ? text.length * 64 : parsed.work?.parseWork) : undefined;
      if (documentEditWork !== undefined && parsed) documentSyntax = { source: text, parsed };
      if (shared && documentEditWork !== undefined && published.ok) {
        markPresentationRevision(published.document, false);
        for (const node of published.document.nodes) if (!staticBlockIdentity(node)) markStaticBlock(node, {});
      }
      documentResult = outcome;
      if (!shared) return { ...outcome, result: plainCompiledData(outcome.result) };
    }
    return outcome;
  }

  function compilePatch(
    text: string, patch: NonNullable<ReturnType<typeof editDocumentSyntax>>, edit: SourceEdit, profile: boolean, previousDocument?: LocalCompileResult,
  ): RevisionResult {
    if (!checked.ok || recovering) return compileDocument(profile, patch);
    documentSyntax = patch.parsed.diagnostics.length ? undefined : { source: text, parsed: patch.parsed };
    const { result, semanticTasks } = runSemantics(text, () => compileLocalWithParser(text, options, checked, () => patch.parsed, {
      ...semanticServices(), ownedCheckpointNodes: !!projection && patch.parsed.hasAuthorOrDeclarations === false && !!patch.parsed.checkpointFacts,
    }, undefined, mark));
    if (profile) mark?.('publication-start');
    const published = shared ? (documentPublisher ??= new DocumentNodePublisher()).publish(result) : plainCompiledData(result);
    if (shared && published.ok) {
      retainMacroSyntax(published.document, patch.parsed);
      preserveDocumentPublication(previousDocument?.ok ? previousDocument.document : undefined, published.document, edit, edit.inserted - (edit.to - edit.from));
    }
    if (profile) mark?.('publicationMs');
    return publishDocumentEdit(published, patch.start, patch.end, patch.parsed.nodes.length, 'evaluated', semanticTasks, patch.spans);
  }

  function bridgeCheckpoint(
    previous: SyntaxRevision, original: SourceText | undefined, edit: SourceEdit | undefined, profile: boolean, publication?: LocalCompileResult,
  ): RevisionResult | undefined {
    if (!original || !edit || !checked.ok || !canEditDocument || original.length * 32 >= checked.maxParseWork / 2
      || edit.to - edit.from + edit.inserted > 512) return;
    if (profile) mark?.('checkpoint-start');
    const output = { facts: emptyFacts(), regionNodes: 0 };
    const parsed: ParsedLocal = {
      nodes: lowerSyntax(previous.tree, previous.lexicalSpans > 0, undefined, false, output),
      diagnostics: [], syntaxNodes: previous.syntaxNodes, regionNodes: output.regionNodes,
      ...(projection && { hasAuthorOrDeclarations: previous.authorSpans > 0, checkpointFacts: output.facts }),
    };
    const text = source.toString(), patch = editDocumentSyntax(parsed, original.toString(), text, edit,
      part => parseDocumentSyntax(part, checked), checked.maxSyntaxNodes, editFeatures);
    if (!patch) return;
    documentEditWork = text.length * 32;
    const prior = shared && projection && publication?.ok && publication.document.source === original.toString() ? publication : undefined;
    return compilePatch(text, patch, edit, profile, prior);
  }

  function run(
    previous?: SyntaxRevision, edit?: SourceEdit, before?: ProseSnapshot, controls?: typeof retainedControls,
    nested?: typeof retainedNested, profile = false, original?: SourceText, publication?: LocalCompileResult,
  ): RevisionResult {
    if (invalidSource || !checked.ok || !blockOptions || hasInlineImages || source.length > MAX_LOCAL_DOCUMENT_LENGTH || documentResult) {
      return compileDocument(profile);
    }
    const referenceRow = projection && previous?.hasDocumentReferences && edit ? editTableRow(source, blockOptions, previous, edit) : undefined;
    if (previous?.hasDocumentReferences && !referenceRow) {
      const patch = bridgeCheckpoint(previous, original, edit, profile, publication);
      if (patch) return patch;
      previous = edit = undefined;
    }
    let work: SyntaxWork;
    try {
      if (referenceRow) { revision = referenceRow; work = referenceRow.work; }
      else if (revision) work = unchangedWork(revision);
      else {
        mark?.('checkpoint-start');
        const baseDefaults = defaultCheck(assembly);
        const singlePass = !retain && !mark && !streamingPreview && checked.ok && checked.strict && checked.sourcePhase !== 'streaming'
          && !checked.documentExpressions && defaultEmbedding && !hasLoweredLimits
          && baseDefaults.ok && checked.maxMarkdownDepth === baseDefaults.maxMarkdownDepth
          && checked.maxRawBodyChars === baseDefaults.maxRawBodyChars
          && checked.componentConfigKey === baseDefaults.componentConfigKey
          && !options?.hostComponents && !options?.htmlIslands
          && checked.html.enableCss === baseDefaults.html.enableCss
          && !checked.html.enableJavaScript && !checked.html.enableExtendedHtml
          ? checked : undefined;
        const candidate = projection && canProjectDocument && (checked.strict || looseProjection || streamingProjection) && !previous
          ? projection.initial(source.toString(), blockOptions, singlePass, text => parseDocumentSyntax(text, checked), checked.maxParseWork) : undefined;
        if (candidate && 'publication' in candidate) {
          if (!singlePass || candidate.syntaxNodes > checked.maxSyntaxNodes) return compileDocument(profile);
          const len = source.length;
          return {
            supported: true, result: candidate.publication,
            work: { reparsedFrom: 0, reparsedTo: len, scannedCodeUnits: len, parsedSpans: candidate.publication.ok ? candidate.publication.document.nodes.length : 0, reusedSpans: 0, semantics: candidate.semantics },
          };
        }
        if (candidate && 'nodes' in candidate) { mark?.('checkpointMs'); return compileDocument(profile, undefined, candidate); }
        // A rejected tagged document may require document-wide literal ranges.
        // Do not reinterpret it as independent JS checkpoints in loose/streaming previews.
        if ((loosePreview || streamingPreview) && !previous && !candidate && source.toString().includes('<')) return compileDocument(profile);
        revision = candidate ?? parseRevision(source, blockOptions, previous, edit);
        mark?.('checkpointMs');
        work = revision.work;
      }
    } catch (error) {
      if (!(error instanceof DocumentContextRequired)) throw error;
      const patch = previous && bridgeCheckpoint(previous, original, edit, profile, publication);
      if (patch) return patch;
      return previous && projection && canProjectDocument && (checked.strict || looseProjection || streamingProjection)
        ? run(undefined, undefined, undefined, undefined, undefined, profile) : compileDocument(profile);
    }
    const { tree, syntaxNodes } = revision;
    if (syntaxNodes > checked.maxSyntaxNodes) {
      const current = revision;
      revision = undefined;
      const fast = fastSyntaxBudgetResult(source.toString(), current, checked);
      return fast ? { supported: true, result: fast, work: { ...work, semantics: 'static' } } : compileDocument(profile);
    }
    if (retainedControls) return publishControls(retainedControls, work, 'reused');
    if (retainedNested) return { supported: true, result: withStreamingStatus(retainedNested), work: { ...work, semantics: 'reused' } };
    const text = source.toString();
    if (previous && edit && previous.syntaxNodes === syntaxNodes) {
      if (nested) {
        const changed = editNestedControlLabel(nested.document, text, toChange(edit));
        if (changed) {
          const document = { ...nested.document, source: text, nodes: changed.nodes };
          retainedNested = { ...nested, document };
          inheritPresentationRevision(nested.document, document, changed.index);
          return { supported: true, result: withStreamingStatus(retainedNested), work: { ...work, semantics: 'reused' } };
        }
      }
      if (controls) {
        const changed = editControlLabel(controls, text, toChange(edit));
        if (changed) {
          if (shared) inheritControlRevision(controls.document, changed.result.document);
          return publishControls(withStreamingStatus(changed.result), work, 'reused');
        }
      }
    }
    if (staticPublisher && revision.semanticSpans === 0) {
      mark?.('parse-start'); mark?.('parseMs');
      const result = staticPublisher.compile(text, revision, shared, previous);
      mark?.('staticProjectionMs');
      return { supported: true, result: withStreamingStatus(result), work: { ...work, semantics: 'static' } };
    }
    if (!checked.documentExpressions && before && previous && edit) {
      const reused = reuseAfterProseEdit(before, text, previous, revision, edit);
      if (reused) {
        retainedProse = reused;
        if (shared) inheritPresentationRevision(before.result.document, reused.result.document);
        return { supported: true, result: withStreamingStatus(shared ? reused.result : publishReusedProse(reused)), work: { ...work, semantics: 'reused' } };
      }
    }
    const hasLexical = revision.lexicalSpans !== 0, hasAuthorOrDeclarations = revision.authorSpans !== 0;
    const ownsFreshGraph = shared || (!!projection && !retain);
    const ownsNodes = ownsFreshGraph && !hasAuthorOrDeclarations && defaultEmbedding;
    const canStrip = projection && ownsFreshGraph && hasAuthorOrDeclarations && defaultEmbedding;
    const attrs = ownsNodes || canStrip ? [] as Record<string, string>[] : undefined;
    const checkpointFacts = emptyFacts();
    let lowered: LocalNode[] | undefined;
    const { result: compiled, semanticTasks } = runSemantics(text, () => compileLocalWithParser(text, options, checked, () => ({
      nodes: lowered = lowerSyntax(tree, hasLexical, undefined, false, { ownedAttrs: attrs, facts: checkpointFacts }),
      diagnostics: [], syntaxNodes, hasAuthorOrDeclarations, checkpointFacts,
    }), { ...semanticServices(), ownedCheckpointNodes: ownsNodes }, undefined, mark));
    if ((loosePreview || streamingPreview) && (!compiled.ok || compiled.diagnostics.length || compiled.recoveries?.length)) {
      revision = undefined;
      return compileDocument(profile);
    }
    let owned: Set<object> | undefined;
    if (attrs && compiled.ok && !compiled.diagnostics.length && lowered
      && (ownsNodes ? compiled.document.nodes === lowered
        : !compiled.document.capabilities && !compiled.document.extensions && !compiled.document.macroConfigKey
          && !compiled.document.html && onlyStrippedDeclarations(lowered, compiled.document.nodes))) {
      for (const attributeMap of attrs) Object.setPrototypeOf(attributeMap, Object.prototype);
      owned = new Set([compiled.document.nodes]);
    }
    if (compiled.ok && (projection || owned) && compiled.document.dependencies && Object.getPrototypeOf(compiled.document.dependencies) === Object.prototype) {
      (owned ??= new Set()).add(compiled.document.dependencies);
    }
    if (profile) mark?.('publication-start');
    const published = withStreamingStatus(plainCompiledData(compiled, true, owned));
    if (profile) mark?.('publicationMs');
    if (canReuseControls && isFlatControlSnapshot(published)) {
      if (shared) markControlRevision(published.document);
      return publishControls(published, semanticTasks ? { ...work, semanticTasks } : work, 'evaluated');
    }
    if (retain && checked.ok && checked.embedding.expressions === 'evaluate' && checked.embedding.allowImages) {
      retainedProse = proseSnapshot(shared ? published : (streamingPreview ? published : compiled), published);
      if (shared && retainedProse) {
        const doc = retainedProse.result.document;
        if (!doc.bindingSlots && !doc.choiceConstraints && !doc.kernel?.retentionExclusions.length
          && !Object.keys(doc.bindings).some(name => name.startsWith('@'))) {
          const nestedPanel = canReuseControls && isStock('panel') && doc.usedComponents?.includes('panel') === true && nestedNumericControls(doc);
          markPresentationRevision(doc, nestedPanel);
          if (nestedPanel) { retainedNested = retainedProse.result; retainedProse = undefined; }
          else for (const node of doc.nodes) markStaticBlock(node, {});
        }
      }
    }
    return { supported: true, result: published, work: { ...work, semantics: 'evaluated', ...(semanticTasks && { semanticTasks }) } };
  }

  return {
    cacheStats: () => ({ ...(documentParser && { parse: documentParser.stats }), ...(retainedSemantics && { semantic: retainedSemantics.stats }) }),
    withDocumentExpressions: checked.ok && checked.documentExpressions && shared && !recovering
      ? next => createSession(frontend, source.toString(), next, true, true, preview, mark, {
        graph, semantic: retainedSemantics, revision: documentResult ? undefined : revision,
        parsed: documentSyntax && !documentSyntax.pending && documentSyntax.source === source.toString() ? documentSyntax.parsed : undefined,
      }) : undefined,
    compile(profile) {
      if (!authored) return run(undefined, undefined, undefined, undefined, undefined, profile);
      const tree = authored;
      authored = undefined;
      const pass = compileDocument(!!profile, undefined, tree);
      return { ...pass, work: { ...pass.work, parsedSpans: 0, reusedSpans: tree.nodes.length, scannedCodeUnits: 0, reparsedFrom: 0, reparsedTo: 0 } };
    },
    advancePresentation: projection && ((text, leaf) => {
      if (!revision || documentResult) return false;
      const updated = projection.advance(revision, leaf, text.length - source.length);
      if (!updated) return false;
      revision = updated;
      source = SourceText.from(text);
      clearRetained();
      return true;
    }),
    edit(from, to, insert, profile, publication, snapshot) {
      authored = undefined;
      if (invalidSource) throw new TypeError('Document source must be a string.');
      const updated = snapshot && snapshot.length > MAX_LOCAL_DOCUMENT_LENGTH ? SourceText.from(snapshot) : source.replace(from, to, insert);
      if (updated === source) return run(undefined, undefined, undefined, undefined, undefined, profile);
      const change = sourceChange(source.slice(from, to), insert);
      if (change.oldTo === change.from && change.newTo === change.from) return run(undefined, undefined, undefined, undefined, undefined, profile);
      const original = source;
      source = updated;
      hasInlineImages = source.length > MAX_LOCAL_DOCUMENT_LENGTH
        || mayContainInlineImages(updated.slice(Math.max(0, from - 32), from + insert.length + 32))
        || (hasInlineImages && mayContainInlineImages(updated.toString()));
      const previous = revision, before = retainedProse, controls = retainedControls, nested = retainedNested;
      let edit = { from: from + change.from, to: from + change.oldTo, inserted: change.newTo - change.from };
      if (shared && documentResult?.result.ok && documentSyntax && documentEditWork !== undefined) {
        lastGood = { syntax: documentSyntax, result: documentResult, work: documentEditWork };
      } else if (revision || documentResult?.result.ok) lastGood = undefined;
      else if (lastGood && !(projection && documentSyntax?.source === original.toString() && documentEditWork !== undefined)) {
        const rebased = sourceChange(lastGood.syntax.source, updated.toString());
        edit = { from: rebased.from, to: rebased.oldTo, inserted: rebased.newTo - rebased.from };
        ({ syntax: documentSyntax, result: documentResult, work: documentEditWork } = lastGood);
      }
      const previousDocument = documentResult?.result;
      revision = documentResult = undefined;
      clearRetained();
      if (!hasInlineImages && checked.ok && documentEditWork !== undefined && (previousDocument?.ok || documentSyntax)
        && source.length <= MAX_LOCAL_DOCUMENT_LENGTH && edit.to - edit.from + edit.inserted <= 512) {
        documentEditWork += (edit.to - edit.from + edit.inserted + 1) * 32;
        if (documentEditWork < checked.maxParseWork / 2) {
          const text = source.toString(), parse = (part: string) => parseDocumentSyntax(part, fragmentOptions);
          const pendingRoot = documentSyntax?.pending?.replacement;
          if (documentSyntax && pendingRoot && (edit.from <= pendingRoot.range.start || edit.to >= pendingRoot.range.end)) {
            documentSyntax = materializeSyntax(documentSyntax);
          }
          const patched = !checked.documentExpressions && defaultEmbedding && previousDocument?.ok && !previousDocument.diagnostics.length
            && editDocumentBlock(previousDocument, text, edit, parse, canReuseControls, documentSyntax?.pending ? undefined : documentSyntax?.parsed);
          if (patched && previousDocument?.ok) {
            if (documentSyntax) documentSyntax = retainSyntax(documentSyntax, text, edit, patched.replacement);
            if (shared) inheritDocumentPresentation(previousDocument.document, patched.result.document, patched.replacement);
            return publishDocumentEdit(withStreamingStatus(patched.result), patched.start, patched.end, patched.result.document.nodes.length, 'reused');
          }
          if (documentSyntax) documentSyntax = materializeSyntax(documentSyntax);
          if (documentSyntax) {
            if (profile) mark?.('checkpoint-start');
            const theme = documentSyntax.parsed.theme;
            const prior = previousDocument?.ok && !previousDocument.diagnostics.length && !previousDocument.recoveries?.length ? previousDocument.document : undefined;
            const themed = editFeatures?.references && theme && prior?.theme === theme && prior.source === documentSyntax.source
              && !prior.capabilities && !prior.extensions && !prior.macroConfigKey && !prior.html && !prior.documentExpressions && !prior.documentExpressionsV2
              && !checked.config?.replacements.length && checked.config?.themes.some(item => item.name === theme);
            const patch = editDocumentSyntax(documentSyntax.parsed, documentSyntax.source, text, edit, parse, checked.maxSyntaxNodes,
              themed ? { ...editFeatures, referenceTheme: () => stockThemeBody(prior.source) ? theme : undefined } : editFeatures);
            if (patch) return compilePatch(text, patch, edit, !!profile, previousDocument);
          }
        }
      }
      documentSyntax = undefined;
      return run(previous, edit, before, controls, nested, profile, original, publication);
    },
  };
}
