import { parseDocumentSyntax, type ParsedLocal } from '../../compiler/core/syntax/document-parser';
import { clearInlineImageCache } from '../../compiler/core/syntax/inline-images';
import type { SessionAssembly } from '../configuration/session-assembly';
import type { LocalCompileOptions, SourceRange } from '../types';
import type { SourceContext } from '../source/source-context';
import type { CacheLookup, FastMarkdownPlan, InlinePlan, InlinePlanLookup } from './fast-markdown';
import type { ParseSessionCache, ParseSessionCounters } from './parse-budget';

const MAX_PLAN_ENTRIES = 128;
const MAX_INLINE_ENTRIES = 512;
const MAX_TREE_ENTRIES = 32;
const MAX_INLINE_KEY_LENGTH = 128 * 1024;

type MutableCounters = { -readonly [K in keyof ParseSessionCounters]: ParseSessionCounters[K] };
const emptyCounts = (): MutableCounters => ({
  hits: 0, misses: 0, reusedBlocks: 0, reusedRows: 0, reusedItems: 0, reusedRowNodes: 0, reusedItemNodes: 0, reusedAst: 0,
});
const ownString = (text: string): string => JSON.parse(JSON.stringify(text));
const isRecoveryMode = (options: LocalCompileOptions | undefined): boolean =>
  typeof options === 'object' && options !== null && (options as { strict?: unknown }).strict === false;

class LruMap<T> {
  private readonly entries = new Map<string, { value: T }>();
  private bytes = 0;
  constructor(private readonly limit: number, private readonly byteLimit: number) {}
  get size(): number { return this.entries.size; }
  read(key: string): CacheLookup<T> {
    const entry = this.entries.get(key);
    if (entry === undefined) return { hit: false };
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { hit: true, value: entry.value };
  }
  write(key: string, value: T): void {
    if (key.length > this.byteLimit / 2) return;
    if (this.entries.delete(key)) this.bytes -= key.length;
    this.entries.set(key, { value });
    this.bytes += key.length;
    while (this.entries.size > this.limit || this.bytes > this.byteLimit) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
      this.bytes -= oldest.value.length;
    }
  }
  clear(): void { this.entries.clear(); this.bytes = 0; }
}

/** Session-scoped cache for validated fast plans, inline plans, and remark ASTs. */
export class LocalParseCache implements ParseSessionCache {
  constructor(private readonly assembly: SessionAssembly) {}

  private disposed = false;
  private optionKey: string | undefined;
  private recoveryMode: boolean | undefined;
  private readonly plans = new LruMap<FastMarkdownPlan | undefined>(MAX_PLAN_ENTRIES, 512 * 1024);
  private readonly inline = new LruMap<InlinePlan | undefined>(MAX_INLINE_ENTRIES, 256 * 1024);
  private readonly trees = new LruMap<unknown>(MAX_TREE_ENTRIES, 512 * 1024);
  private counts = emptyCounts();

  parse(
    source: string,
    options?: LocalCompileOptions,
    context?: SourceContext,
    rowPlans?: InlinePlanLookup,
    literalRanges?: readonly SourceRange[],
  ): ParsedLocal {
    if (this.disposed) throw new Error('Local parse session is disposed');
    const key = this.assembly.compileKey(options);
    const recovery = isRecoveryMode(options);
    if (key !== this.optionKey || recovery !== this.recoveryMode) {
      this.optionKey = key;
      this.recoveryMode = recovery;
      this.reset();
    }
    const checked = this.assembly.readOptions(options);
    return literalRanges?.length
      ? parseDocumentSyntax(source, checked, context, undefined, undefined, literalRanges)
      : parseDocumentSyntax(source, checked, context, this, rowPlans);
  }

  clear(): void { this.optionKey = undefined; this.recoveryMode = undefined; this.reset(); }
  dispose(): void { this.clear(); this.disposed = true; }

  get stats(): Readonly<Omit<ParseSessionCounters, 'reusedAst'> & { entries: number }> {
    const { reusedAst: _, ...rest } = this.counts;
    return { ...rest, entries: this.plans.size + this.inline.size + this.trees.size };
  }

  private reset(): void {
    this.plans.clear();
    this.inline.clear();
    this.trees.clear();
    this.counts = emptyCounts();
    clearInlineImageCache(this);
  }

  counters(): ParseSessionCounters { return { ...this.counts }; }
  readPlan(text: string): CacheLookup<FastMarkdownPlan> { return this.lookup(this.plans, text); }
  writePlan(text: string, value: FastMarkdownPlan | undefined): void { this.plans.write(text, value); }
  readInline(text: string): CacheLookup<InlinePlan> { return this.lookup(this.inline, text); }
  writeInline(text: string, value: InlinePlan | undefined): void {
    if (text.length <= MAX_INLINE_KEY_LENGTH) {
      this.inline.write(ownString(text), value?.map((token) => ({ ...token, value: ownString(token.value) })));
    }
  }
  notePlanReuse(): void { this.counts.reusedBlocks += 1; }
  noteInlineReuse(kind: 'row' | 'item'): void { this.counts[kind === 'row' ? 'reusedRows' : 'reusedItems'] += 1; }
  noteRowReuse(kind: 'row' | 'item'): void { this.counts[kind === 'row' ? 'reusedRowNodes' : 'reusedItemNodes'] += 1; }
  readTree(text: string): { readonly hit: true; readonly value: unknown } | { readonly hit: false } {
    return this.lookup(this.trees, text, true);
  }
  writeTree(text: string, value: unknown): void { this.trees.write(text, value); }

  private lookup<T>(map: LruMap<T>, key: string, tree = false): CacheLookup<T> {
    const result = map.read(key);
    if (result.hit) {
      this.counts.hits += 1;
      if (tree) this.counts.reusedAst += 1;
    } else {
      this.counts.misses += 1;
    }
    return result;
  }
}
