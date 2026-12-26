import type { LocalCompileOptions, LocalCompileResult, LocalSourcePhase } from '../../../local/types';
import type { LocalParseCache } from '../../../local/parsing/parse-cache';
import type { SemanticCacheStats } from '../semantics/compiler-services';
import type { SemanticTaskStats } from '../semantics/semantic-graph';

export interface LocalIncrementalStats {
  backend?: 'v2' | 'v3';
  route?: 'rust-blocks' | 'rust-hybrid' | 'rust-index' | 'shared-edit' | 'presentation' | 'cached' | 'js' | 'precompiled';
  mode: 'full' | 'incremental' | 'cached' | 'streaming';
  totalBlocks: number;
  compiledBlocks: number;
  reusedBlocks: number;
  compiledCharacters: number;
  fallbackReason?: string;
  syntaxFallback?: { readonly reason: string; readonly offset: number };
  fallbackCodeUnits?: number;
  sessionReason?: 'initial' | 'declarations' | 'options' | 'invalid-options' | 'observer';
  cacheBuilds?: number;
  sharedNodes?: number;
  semantic?: SemanticCacheStats;
  semanticTasks?: SemanticTaskStats;
  parse?: Readonly<LocalParseCache['stats']>;
  stages?: Readonly<Record<string, number>>;
}

/** Session surface the compile worker drives, including custom host sessions. */
export interface LocalWorkerCompileSession {
  readonly supportsDocumentExpressionUpdates?: boolean;
  compile(source: string, options?: LocalCompileOptions, phase?: LocalSourcePhase): LocalCompileResult;
  compileShared?(source: string, options?: LocalCompileOptions, phase?: LocalSourcePhase, collectPerformance?: boolean): LocalCompileResult;
  readonly ready?: Promise<void>;
  readonly hasPendingPreparation?: boolean;
  prepareAsync?(signal?: { readonly aborted: boolean }, yieldTask?: () => Promise<void>): Promise<boolean>;
  readonly stats: Readonly<LocalIncrementalStats>;
  clear(): void;
  dispose(): void;
}
