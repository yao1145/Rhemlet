import {
  DEFAULT_MAX_LOCAL_MARKDOWN_DEPTH, DEFAULT_MAX_LOCAL_PARSE_WORK,
  DEFAULT_MAX_LOCAL_RAW_BODY_CHARS, DEFAULT_MAX_LOCAL_SYNTAX_NODES,
} from '../../../contracts/limits';
import { invalidSourcePhaseResult, optionSourcePhase, readSourcePhase, withFinalStatus } from './source-phase';
import type { LocalIncrementalStats, LocalWorkerCompileSession } from './worker-session';
import { sourceChange } from '../../../local/source/source-change';
import { plainCompiledData } from '../publication/compiled-data';
import { countSharedNodes } from '../publication/shared-data';
import type { LocalCompileOptions, LocalCompileResult, LocalNode, LocalSourcePhase } from '../../../local/types';
import { createSharedRevisionSession, type CompilerFrontend, type RevisionResult, type RevisionSession } from './compiler';

interface Snapshot {
  readonly parser: RevisionSession;
  readonly key: string;
  readonly declarationBase?: string;
  readonly observer: LocalCompileOptions['observer'];
  readonly timing: { mark?: (stage: string) => void };
  source: string;
  parserSource?: string;
  result?: LocalCompileResult;
  lastValid?: { source: string; result: LocalCompileResult; blocks: number };
  blocks: number;
}

const emptyStats: LocalIncrementalStats = { mode: 'full', totalBlocks: 0, compiledBlocks: 0, reusedBlocks: 0, compiledCharacters: 0 };
const clock = (): number => globalThis.performance?.now() ?? Date.now();

function stageTiming() {
  const stages: Record<string, number> = {};
  let checkpointStart: number | undefined, semanticStart: number | undefined, previous = 0;
  return {
    stages,
    mark(stage: string): void {
      const now = clock();
      if (stage === 'publication-start') { previous = now; return; }
      if (stage === 'checkpoint-start') { checkpointStart = previous = now; return; }
      if (stage === 'parse-start') {
        if (checkpointStart !== undefined) { stages.checkpointMs = now - checkpointStart; checkpointStart = undefined; }
        previous = now;
        return;
      }
      if (stage === 'checkpointMs') checkpointStart = undefined;
      if (stage === 'publicationMs' && stages.publicationMs !== undefined) {
        stages.snapshotMs = now - previous;
        stages.publicationMs += stages.snapshotMs;
      } else stages[stage] = now - previous;
      if (stage === 'parseMs') { stages.parseMs += stages.checkpointMs ?? 0; semanticStart = now; }
      else if ((stage === 'mathDisplayMs' || stage === 'staticProjectionMs') && semanticStart !== undefined) stages.semanticMs = now - semanticStart;
      previous = now;
    },
  };
}

/** One checkpoint compile session per document, with separate streaming and final revisions. */
export abstract class SharedCompileSession implements LocalWorkerCompileSession {
  readonly supportsDocumentExpressionUpdates = true;
  protected recordEdit?: (before: string, after: string, edit: ReturnType<typeof sourceChange>) => void;
  protected editPresentation?: (
    previous: LocalCompileResult, source: string, edit: ReturnType<typeof sourceChange>, blocks: number, profile: boolean, loose: boolean,
    maxParseWork?: number,
  ) => (RevisionResult & { sharedNodes?: number; leaf: LocalNode }) | undefined;
  protected abstract readonly frontend: CompilerFrontend;
  protected parserTimings?: Record<string, number>;
  private final: Snapshot | undefined;
  private streaming: Snapshot | undefined;
  private disposed = false;
  private lastStats = emptyStats;

  get stats(): Readonly<LocalIncrementalStats> {
    return { backend: this.frontend.backend, route: this.lastStats.mode === 'cached' ? 'cached' : 'js', ...this.lastStats };
  }

  compile(source: string, options?: LocalCompileOptions, phase?: LocalSourcePhase): LocalCompileResult {
    const result = this.compileShared(source, options, phase), started = clock(), published = plainCompiledData(result);
    this.lastStats = { ...this.lastStats, stages: { ...this.lastStats.stages, publicSnapshotMs: clock() - started } };
    return published;
  }

  /** Return compiler-owned data. Callers needing an independent copy use compile(). */
  compileShared(
    source: string, options?: LocalCompileOptions, phase?: LocalSourcePhase,
    collectPerformance = !!options?.observer?.onTrace,
  ): LocalCompileResult {
    if (this.disposed) throw new Error('Local compile session is disposed');
    if (phase !== undefined && readSourcePhase(phase) === undefined) return invalidSourcePhaseResult();
    const started = collectPerformance ? clock() : 0, optionPhase = optionSourcePhase(options), effective = phase ?? optionPhase;
    const isStreaming = effective === 'streaming';
    const adjusted = effective === 'final' && optionPhase === 'streaming' ? { ...options, sourcePhase: 'final' as const } : options;
    if (isStreaming && adjusted && ['documentExpressions', 'documentExpressionsV2'].some(field => {
      const desc = Object.getOwnPropertyDescriptor(adjusted, field);
      return desc && (!('value' in desc) || desc.value !== undefined);
    })) {
      return { ok: false, status: 'failed', diagnostics: [{
        code: 'local.options.invalid', phase: 'host', severity: 'error', recoverable: false,
        range: { start: 0, end: 0 }, line: 1, column: 1,
        message: 'Document expressions require a final source.',
        messageKey: 'local.options.invalid.document-expressions', params: { detail: 'Expected a final source.' },
      }] };
    }
    const { readOptions, compileKey } = this.frontend.assembly;
    const checkedOptions = typeof source === 'string' && adjusted !== undefined ? readOptions(adjusted) : undefined;
    const cacheable = typeof source === 'string' && (checkedOptions === undefined || checkedOptions.ok);
    const key = cacheable ? compileKey(adjusted) : '', observer = adjusted?.observer;
    let snapshot = cacheable ? (isStreaming ? this.streaming : this.final) : undefined;
    let sessionReason: LocalIncrementalStats['sessionReason'];
    if (!snapshot || snapshot.key !== key || snapshot.observer !== observer) {
      const declarationBase = cacheable && (adjusted?.documentExpressions || adjusted?.documentExpressionsV2)
        ? compileKey({ ...adjusted, documentExpressions: undefined, documentExpressionsV2: undefined }) : undefined;
      const replay = declarationBase && snapshot && snapshot.declarationBase === declarationBase
        && snapshot.source === source && snapshot.parserSource === undefined && snapshot.observer === observer
        ? snapshot.parser.withDocumentExpressions?.(adjusted!) : undefined;
      sessionReason = !cacheable ? 'invalid-options' : !snapshot ? 'initial' : replay ? 'declarations'
        : snapshot.observer !== observer ? 'observer' : 'options';
      const timing: Snapshot['timing'] = replay ? snapshot!.timing : {};
      snapshot = {
        source, key, observer, blocks: 0, timing, declarationBase,
        parser: replay ?? createSharedRevisionSession(this.frontend, source, adjusted, effective ?? 'final', stage => timing.mark?.(stage)),
      };
    } else if (snapshot.lastValid?.source === source) {
      const { blocks, result } = snapshot.lastValid;
      this.lastStats = {
        mode: isStreaming ? 'streaming' : 'cached', route: 'cached',
        totalBlocks: blocks, compiledBlocks: 0, reusedBlocks: isStreaming ? 0 : blocks, compiledCharacters: 0,
        ...(collectPerformance && { ...snapshot.parser.cacheStats(), stages: { totalMs: clock() - started }, sharedNodes: countSharedNodes(result, result) }),
      };
      return withFinalStatus(result, effective);
    }
    const previous = snapshot.result, timing = collectPerformance ? stageTiming() : undefined;
    if (timing) timing.stages.assemblyMs = clock() - started;
    this.parserTimings = timing?.stages;
    snapshot.timing.mark = timing?.mark;
    let compiled: RevisionResult, sharedNodes: number | undefined;
    try {
      if (snapshot.source === source) compiled = snapshot.parser.compile(collectPerformance);
      else {
        const edit = sourceChange(snapshot.source, source);
        this.recordEdit?.(snapshot.source, source, edit);
        const hasLoweredLimits = !!checkedOptions?.ok && adjusted?.limits !== undefined && (
          checkedOptions.maxSyntaxNodes < DEFAULT_MAX_LOCAL_SYNTAX_NODES
          || checkedOptions.maxParseWork < DEFAULT_MAX_LOCAL_PARSE_WORK
          || checkedOptions.maxMarkdownDepth < DEFAULT_MAX_LOCAL_MARKDOWN_DEPTH
          || checkedOptions.maxRawBodyChars < DEFAULT_MAX_LOCAL_RAW_BODY_CHARS
        );
        const embeddingCompatible = !checkedOptions || (checkedOptions.ok && checkedOptions.embedding.expressions === 'evaluate');
        const patch = this.editPresentation && !isStreaming && previous && !adjusted?.documentExpressions && !adjusted?.documentExpressionsV2
          && !hasLoweredLimits && embeddingCompatible
          ? this.editPresentation(previous, source, edit, snapshot.blocks, collectPerformance, adjusted?.strict === false,
            checkedOptions?.ok ? checkedOptions.maxParseWork : undefined) : undefined;
        if (patch) {
          if (snapshot.parserSource === undefined && !snapshot.parser.advancePresentation?.(source, patch.leaf)) snapshot.parserSource = snapshot.source;
          compiled = patch;
          sharedNodes = patch.sharedNodes;
        } else {
          const replay = snapshot.parserSource === undefined ? edit : sourceChange(snapshot.parserSource, source);
          compiled = snapshot.parser.edit(replay.from, replay.oldTo, source.slice(replay.from, replay.newTo), collectPerformance, previous, source);
          snapshot.parserSource = undefined;
        }
        snapshot.source = source;
      }
    } catch (error) {
      if (isStreaming) this.streaming = undefined; else this.final = undefined;
      throw error;
    } finally {
      snapshot.timing.mark = this.parserTimings = undefined;
    }
    if (cacheable) { if (isStreaming) this.streaming = snapshot; else this.final = snapshot; }
    const { parsedSpans, reusedSpans, scannedCodeUnits, semanticTasks } = compiled.work;
    snapshot.result = compiled.result;
    snapshot.blocks = parsedSpans + reusedSpans;
    if (compiled.result.ok) snapshot.lastValid = { source, result: compiled.result, blocks: snapshot.blocks };
    this.lastStats = {
      mode: isStreaming ? 'streaming' : sessionReason !== 'declarations' && !parsedSpans && !scannedCodeUnits ? 'cached' : reusedSpans > 0 ? 'incremental' : 'full',
      totalBlocks: snapshot.blocks, compiledBlocks: parsedSpans, reusedBlocks: isStreaming ? 0 : reusedSpans, compiledCharacters: scannedCodeUnits,
      ...(semanticTasks && { semanticTasks }),
      ...(sessionReason && (collectPerformance || snapshot.declarationBase) && { sessionReason }),
      ...(timing && { ...snapshot.parser.cacheStats(), stages: { ...timing.stages, ...compiled.work.documentTimings, totalMs: clock() - started },
        sharedNodes: sharedNodes ?? countSharedNodes(previous ?? null, compiled.result) }),
    };
    return withFinalStatus(compiled.result, effective);
  }

  get hasPendingPreparation(): boolean { return false; }
  prepare(): boolean { return false; }
  async prepareAsync(_signal?: { readonly aborted: boolean }, _yieldTask?: () => Promise<void>): Promise<boolean> { return false; }
  clear(): void { this.final = this.streaming = undefined; this.lastStats = emptyStats; }
  dispose(): void { this.clear(); this.disposed = true; }
}
