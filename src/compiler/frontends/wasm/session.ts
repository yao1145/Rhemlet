import type { SessionAssembly } from '../../../local/configuration/session-assembly';
import type { CompilerReport } from '../../../local/compilation/backend';
import { DEFAULT_MAX_LOCAL_SYNTAX_NODES, MAX_LOCAL_DOCUMENT_LENGTH } from '../../../contracts/limits';
import { LocalParseCache } from '../../../local/parsing/parse-cache';
import { SourceContext, type LexicalIndex } from '../../../local/source/source-context';
import { SharedCompileSession } from '../../core/session/compile-session';
import { compileRevision, type CompilerFrontend, type InitialParser } from '../../core/session/compiler';
import { optionSourcePhase, readSourcePhase, withFinalStatus } from '../../core/session/source-phase';
import {
  buildInlineImageSubstitution, confirmAndRestoreInlineImageResult, mayContainInlineImages,
  substituteInlineImages, type InlineImageReference,
} from '../../core/syntax/inline-images';
import { advancePresentation, editPresentation } from './live-edit';
import { projectRevision, type RegionProjection } from './project';
import type { compileSdkOneShot } from './sdk-one-shot';
import {
  ISLAND_FLAG_GFM, ISLAND_FLAG_INCLUDE_CODE, ISLAND_FLAG_LOCALE_ZH, ISLAND_FLAG_MARKDOWN_BREAKS,
  ISLAND_FLAG_STATIC_MODE, RECORD_WORDS, WasmParser, type Fallback, type HtmlIslandChunk,
} from './wasm';
import { Kind } from './structured';

const CONTAINER_HTML_OR_META_TAGS = new Set([
  'macro', 'dataset', 'style', 'script', 'div', 'details', 'table', 'section', 'summary',
]);

class IndexedDocumentSession extends LocalParseCache {
  private current?: SourceContext;
  constructor(assembly: SessionAssembly, private readonly index: (source: string) => LexicalIndex) { super(assembly); }
  override parse(...args: Parameters<LocalParseCache['parse']>) {
    const source = args[0];
    if (typeof source === 'string' && source.length <= MAX_LOCAL_DOCUMENT_LENGTH) {
      if (this.current?.source !== source) this.current = new SourceContext(source, this.index(source));
      args[2] = this.current;
    }
    return super.parse(...args);
  }
}

/** Wasm-assisted session. The host can share a compiled module across documents. */
interface InlineImageState { source: string; body: string; refs: InlineImageReference[]; bodyHasDataImage: boolean }

export class CompilerV3Session extends SharedCompileSession {
  private presentationEdits = 0;
  private retainedBlocks = 0;
  private latestFallback?: { reason: Fallback; offset: number };
  private route: 'js' | 'rust-blocks' | 'rust-hybrid' | 'rust-index' | 'presentation' = 'js';
  private parser?: WasmParser;
  private accepted = 0;
  private indexed = 0;
  private regions: RegionProjection['regions'] = [];
  private inlineState: { final?: InlineImageState; streaming?: InlineImageState } = {};
  private readonly fallbacks: Record<Fallback, number> = { context: 0, fence: 0, capacity: 0, projection: 0 };
  protected readonly frontend: CompilerFrontend;

  constructor(assembly: SessionAssembly, module: WebAssembly.Module, private readonly single?: typeof compileSdkOneShot, scanned?: WasmParser) {
    super();
    this.frontend = {
      assembly, backend: 'v3',
      document: () => new IndexedDocumentSession(assembly, this.index),
      projection: { initial: this.initial, advance: advancePresentation, sourceIndex: this.index },
    };
    this.parser = scanned ?? new WasmParser(module);
  }

  override compileShared(...args: Parameters<SharedCompileSession['compileShared']>) {
    this.resetTrace();
    const [source, options, phase, collectPerformance] = args;
    if (phase !== undefined && readSourcePhase(phase) === undefined) return super.compileShared(...args);
    const effective = (phase !== undefined ? readSourcePhase(phase) : undefined) ?? optionSourcePhase(options);
    const slot: 'final' | 'streaming' = effective === 'streaming' ? 'streaming' : 'final';
    if (typeof source !== 'string' || !mayContainInlineImages(source)) {
      this.inlineState[slot] = undefined;
      return super.compileShared(...args);
    }
    const previous = this.inlineState[slot];
    let sub = substituteInlineImages(source, previous);
    for (let pass = 0; sub.refs.length && pass < 2; pass++) {
      const compiled = super.compileShared(sub.body, options, phase, collectPerformance);
      if (!compiled.ok) {
        this.inlineState[slot] = undefined;
        this.resetTrace();
        return super.compileShared(source, options, phase, collectPerformance);
      }
      const restored = confirmAndRestoreInlineImageResult(source, sub.refs, compiled);
      if (restored.status === 'ok') {
        this.inlineState[slot] = { source, body: sub.body, refs: sub.refs, bodyHasDataImage: sub.bodyHasDataImage };
        return restored.result;
      }
      if (restored.status === 'budget') {
        this.inlineState[slot] = undefined;
        return slot === 'streaming'
          ? { ...restored.result, status: 'failed' as const, transientDiagnostics: [] }
          : withFinalStatus(restored.result, effective);
      }
      sub = restored.confirmed.length
        ? buildInlineImageSubstitution(source, restored.confirmed)
        : { body: source, refs: [], bodyHasDataImage: true };
    }
    this.inlineState[slot] = undefined;
    this.resetTrace();
    return super.compileShared(source, options, phase, collectPerformance);
  }

  override get stats(): SharedCompileSession['stats'] {
    const stats = super.stats;
    const route = stats.route === 'cached' || stats.mode === 'cached' ? 'cached'
      : this.route === 'js' && stats.mode === 'incremental' ? 'shared-edit' : this.route;
    return {
      ...stats, backend: 'v3', route,
      ...(this.latestFallback && { syntaxFallback: { ...this.latestFallback } }),
      ...(this.regions.length && { fallbackCodeUnits: this.fallbackCodeUnits() }),
    };
  }

  protected override editPresentation: typeof editPresentation = (...args) => {
    const patch = editPresentation(...args);
    if (patch) { this.presentationEdits++; this.route = 'presentation'; }
    return patch;
  };

  protected override recordEdit: WasmParser['recordEdit'] = (before, after, edit) =>
    this.parser?.recordEdit(before, after, edit);

  get backendStats() {
    return {
      accepted: this.accepted, indexed: this.indexed, presentationEdits: this.presentationEdits,
      reusedRecords: this.parser?.reusedRecords ?? 0, transferredCodeUnits: this.parser?.transferredCodeUnits ?? 0,
      retainedBlocks: this.retainedBlocks, fallbacks: { ...this.fallbacks },
      ...(this.latestFallback && { latestFallback: { ...this.latestFallback } }),
      fallbackRegions: this.regions.map(region => ({ ...region })),
      fallbackCodeUnits: this.fallbackCodeUnits(),
    };
  }

  private fallbackCodeUnits() { return this.regions.reduce((sum, r) => sum + r.end - r.start, 0); }
  private resetTrace() { this.route = 'js'; this.regions = []; this.retainedBlocks = 0; this.latestFallback = undefined; }
  private recordFallback(reason: Fallback, offset: number): undefined {
    this.fallbacks[reason]++;
    this.latestFallback = { reason, offset };
    return undefined;
  }

  private readonly initial: InitialParser = (source, options, singlePass, parseRegion, maxParseWork) => {
    if (!options.gfm && /[|~]|\[[ xX]\]/.test(source)) return;
    const stages = this.parserTimings, start = stages ? performance.now() : 0;
    let records = this.parser!.parse(source, stages);
    const scanned = stages ? performance.now() : 0;
    if (stages) stages.scanMs = scanned - start - (stages.transferMs ?? 0);
    if (typeof records === 'string') return this.recordFallback(records, this.parser!.fallbackOffset);
    if (singlePass && this.single && !options.htmlIslands && options.nativeHtml !== false && options.gfm) {
      const product = this.single(this.parser!, source, records, singlePass);
      if (product) { this.accepted++; this.route = 'rust-blocks'; return product; }
      if (source.length && !records.byteLength) {
        records = this.parser!.parse(source);
        if (typeof records === 'string') return this.recordFallback(records, this.parser!.fallbackOffset);
      }
    }
    let htmlIslands: Map<number, HtmlIslandChunk> | undefined;
    if (options.htmlIslands) {
      const cfg = options.htmlIslands;
      const flags = (cfg.includeCodeBlocks !== false ? ISLAND_FLAG_INCLUDE_CODE : 0)
        | (options.gfm ? ISLAND_FLAG_GFM : 0)
        | (cfg.locale === 'zh' ? ISLAND_FLAG_LOCALE_ZH : 0)
        | (cfg.staticMode ? ISLAND_FLAG_STATIC_MODE : 0)
        | (options.markdownBreaks ? ISLAND_FLAG_MARKDOWN_BREAKS : 0);
      let hasTags = false;
      for (let i = 0; i < records.length; i += RECORD_WORDS) if (records[i] === Kind.Tag) { hasTags = true; break; }
      const { built, records: updatedRecords } = this.parser!.buildIslands(records.length, flags, hasTags ? (forms, data) => {
        for (let i = 0, recIdx = 0; i < data.length; i += RECORD_WORDS, recIdx++) {
          if (data[i] !== Kind.Tag) continue;
          const name = data[i + 6] !== 0
            ? source.slice(data[i + 4], data[i + 5])
            : /^<\/?([a-zA-Z][a-zA-Z0-9-]*)/.exec(source.slice(data[i + 1], data[i + 2]))?.[1] ?? '';
          if (!name) continue;
          if (CONTAINER_HTML_OR_META_TAGS.has(name)) { forms[recIdx] = 2; continue; }
          const comp = options.components.get(name);
          if (comp) forms[recIdx] = comp.form === 'container' ? 2 : 1;
        }
        return true;
      } : undefined, stages);
      records = updatedRecords;
      htmlIslands = built?.chunksByStart;
    }
    const hybrid: RegionProjection = { parse: parseRegion, regions: [], maxParseWork, retainedBlocks: 0 };
    const revision = projectRevision(source, options, records, false, undefined, hybrid, htmlIslands);
    if (stages) stages.projectionMs = performance.now() - scanned;
    if (!revision) return this.recordFallback('projection', hybrid.rejectedAt ?? 0);
    if ((revision.syntaxNodes ?? 0) > (options.maxSyntaxNodes ?? DEFAULT_MAX_LOCAL_SYNTAX_NODES)) {
      this.recordFallback('capacity', 0);
      return 'nodes' in revision ? undefined : revision;
    }
    this.regions = hybrid.regions;
    this.retainedBlocks = hybrid.retainedBlocks;
    if (this.regions.length && !this.retainedBlocks) this.route = 'js';
    else { this.accepted++; this.route = this.regions.length ? 'rust-hybrid' : 'rust-blocks'; }
    return revision;
  };

  private readonly index = (text: string) => {
    this.indexed++;
    this.regions = [];
    this.route = 'rust-index';
    return this.parser!.index(text, this.parserTimings);
  };

  compileSingle(source: string, options?: Parameters<typeof compileRevision>[2], mark?: (stage: string) => void) {
    let result: ReturnType<typeof compileRevision>['result'];
    if (typeof source === 'string' && mayContainInlineImages(source)) {
      let sub = substituteInlineImages(source);
      let resolved: typeof result | undefined;
      for (let pass = 0; sub.refs.length && pass < 2; pass++) {
        const compiled = compileRevision(this.frontend, sub.body, options, mark).result;
        if (!compiled.ok) break;
        const restored = confirmAndRestoreInlineImageResult(source, sub.refs, compiled);
        if (restored.status === 'ok' || restored.status === 'budget') { resolved = restored.result; break; }
        sub = restored.confirmed.length
          ? buildInlineImageSubstitution(source, restored.confirmed)
          : { body: source, refs: [], bodyHasDataImage: true };
      }
      if (resolved) {
        result = resolved;
      } else {
        this.resetTrace();
        result = compileRevision(this.frontend, source, options, mark).result;
      }
    } else {
      result = compileRevision(this.frontend, source, options, mark).result;
    }
    const route: CompilerReport['route'] = this.route === 'presentation' ? 'js' : this.route;
    const { syntaxFallback, fallbackCodeUnits } = this.stats;
    return { result, route, ...(syntaxFallback && { syntaxFallback }), ...(fallbackCodeUnits !== undefined && { fallbackCodeUnits }) };
  }

  override clear() { super.clear(); this.inlineState = {}; this.resetTrace(); this.parser?.clear(); }
  override dispose() { super.dispose(); this.inlineState = {}; this.parser = undefined; }
}
