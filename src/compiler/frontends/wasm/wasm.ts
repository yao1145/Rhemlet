import { MAX_LOCAL_DOCUMENT_LENGTH } from '../../../contracts/limits';
import { sourceChange } from '../../../local/source/source-change';
import type { LocalHtmlIslandMeta } from '../../../local/types';

export const RECORD_WORDS = 7;
export const ISLAND_DESC_WORDS = 8;
const MAX_RECORDS = 20_001;
const utf8Decoder = new TextDecoder();

export const ISLAND_FLAG_INCLUDE_CODE = 1 << 0;
export const ISLAND_FLAG_GFM = 1 << 1;
export const ISLAND_FLAG_LOCALE_ZH = 1 << 2;
export const ISLAND_FLAG_STATIC_MODE = 1 << 3;
export const ISLAND_FLAG_USE_FORMS = 1 << 4;
export const ISLAND_FLAG_MARKDOWN_BREAKS = 1 << 5;

export interface HtmlIslandChunk {
  readonly html: string;
  readonly sourceStart: number;
  readonly sourceEnd: number;
  readonly sourceNext: number;
  readonly meta: LocalHtmlIslandMeta;
}

export interface BuiltHtmlIslands {
  readonly chunksByStart: Map<number, HtmlIslandChunk>;
  readonly htmlChunks: number;
  readonly reactRanges: number;
  readonly totalBlocks: number;
  readonly headingSlugs: readonly string[];
}

type NativeBuffer = {
  from(memory: ArrayBuffer, offset: number, length: number): { write(text: string, encoding: 'utf16le'): number };
  isBuffer(value: unknown): boolean;
};
const host = globalThis as typeof globalThis & { Buffer?: NativeBuffer };
const nativeBuffer = typeof host.Buffer?.from === 'function' && typeof host.Buffer?.isBuffer === 'function' ? host.Buffer : undefined;

interface ParserExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  prepare_forms(): number; plan_components(): number; component_ops(): number;
  abi_version(): number; record_size(): number;
  prepare_source(length: number): number; prepare_edit(length: number): number;
  parse_edit(from: number, to: number): number; reused_records(): number;
  fallback_offset(): number; parse_document(): number; records(): number;
  index_source(): number; lexical_index(): number; island_desc_size(): number;
  build_html_islands(flags: number): number; island_descriptors(): number;
  island_html(): number; island_html_len(): number; island_slugs(): number; island_slugs_len(): number;
}

const REQUIRED_EXPORTS = [
  'prepare_source', 'parse_document', 'prepare_edit', 'parse_edit', 'reused_records',
  'fallback_offset', 'records', 'index_source', 'prepare_forms', 'plan_components',
  'component_ops', 'lexical_index', 'build_html_islands', 'island_descriptors',
  'island_html', 'island_html_len', 'island_slugs', 'island_slugs_len',
] as const;

const FALLBACK_CODES: Readonly<Record<number, Fallback>> = { [-1]: 'context', [-2]: 'fence', [-3]: 'capacity' };
export type Fallback = 'context' | 'fence' | 'capacity' | 'projection';

/** Instantiate the trusted binary built alongside this adapter once per session. */
export class WasmParser {
  private readonly api: ParserExports;
  private loaded?: string;
  private parsed = false;
  private lastCount?: number;
  private pending?: { text: string; changes: { from: number; to: number; insert: string }[] };
  reusedRecords = 0;
  fallbackOffset = 0;
  transferredCodeUnits = 0;

  constructor(module: WebAssembly.Module) {
    const api = new WebAssembly.Instance(module).exports as ParserExports;
    if (!(api.memory instanceof WebAssembly.Memory)
      || api.abi_version?.() !== 10
      || api.record_size?.() !== RECORD_WORDS * Uint32Array.BYTES_PER_ELEMENT
      || api.island_desc_size?.() !== ISLAND_DESC_WORDS * Uint32Array.BYTES_PER_ELEMENT
      || REQUIRED_EXPORTS.some(name => typeof api[name] !== 'function')) {
      throw new Error('Incompatible ReactiveMD compiler V3 module');
    }
    this.api = api;
  }

  private u32(ptr: number, len: number) { return new Uint32Array(this.api.memory.buffer, ptr, len); }
  private u8(ptr: number, len: number) { return new Uint8Array(this.api.memory.buffer, ptr, len); }

  recordEdit(before: string, after: string, { from, oldTo, newTo }: ReturnType<typeof sourceChange>): void {
    if (!this.parsed || before !== (this.pending?.text ?? this.loaded) || after.length > MAX_LOCAL_DOCUMENT_LENGTH || newTo - from > 512) {
      this.pending = undefined;
      return;
    }
    const changes = this.pending?.changes ?? [], last = changes.at(-1);
    if (last && from >= last.from && oldTo <= last.from + last.insert.length) {
      last.insert = after.slice(last.from, last.from + last.insert.length + newTo - oldTo);
      if (last.insert.length > 512) { this.pending = undefined; return; }
    } else {
      if (changes.length >= 16) { this.pending = undefined; return; }
      changes.push({ from, to: oldTo, insert: after.slice(from, newTo) });
    }
    this.pending = { text: after, changes };
  }

  private load(source: string, timings?: Record<string, number>): void {
    this.pending = undefined;
    if (this.loaded === source) return;
    this.write(source, this.api.prepare_source(source.length), timings);
    this.loaded = source;
    this.parsed = false;
    this.lastCount = undefined;
  }

  private write(source: string, address: number, timings?: Record<string, number>): void {
    const start = timings ? performance.now() : 0;
    if (!address) throw new Error('V3 input allocation failed');
    this.transferredCodeUnits += source.length;
    if (nativeBuffer && source.length >= 1024) {
      const bytes = source.length * 2;
      if (nativeBuffer.from(this.api.memory.buffer, address, bytes).write(source, 'utf16le') !== bytes) {
        throw new Error('Incomplete V3 source transfer');
      }
    } else {
      const input = new Uint16Array(this.api.memory.buffer, address, source.length);
      for (let i = 0; i < source.length; i++) input[i] = source.charCodeAt(i);
    }
    if (timings) timings.transferMs = (timings.transferMs ?? 0) + (performance.now() - start);
  }

  index(source: string, timings?: Record<string, number>) {
    this.load(source, timings);
    const started = timings ? performance.now() : 0;
    const count = this.api.index_source();
    if (count < 0 || count > source.length) throw new Error('Invalid V3 lexical index');
    if (timings) timings.indexMs = performance.now() - started;
    const lineStarts = [0], delimiters = new Uint32Array(count);
    let size = 0, previous = -1;
    for (const word of this.u32(this.api.lexical_index(), count)) {
      const at = word & 0x7fffffff;
      if (at <= previous || at >= source.length) throw new Error('Invalid V3 source offset');
      if (word >>> 31) lineStarts.push(at + 1);
      else delimiters[size++] = at;
      previous = at;
    }
    return { lineStarts, delimiters: delimiters.subarray(0, size) };
  }

  plan(records: Uint32Array, fill: (forms: Uint8Array, data: Uint32Array) => boolean) {
    const length = records.length;
    const forms = this.u8(this.api.prepare_forms(), length / RECORD_WORDS);
    const count = fill(forms, this.u32(this.api.records(), length)) ? this.api.plan_components() : 0;
    if (count < 0 || count > 16_384) throw new Error('Invalid compiler V3 component plan');
    return {
      records: this.u32(this.api.records(), length),
      ops: count ? this.u32(this.api.component_ops(), count * RECORD_WORDS) : undefined,
    };
  }

  buildIslands(
    recordWords: number, flags: number, fillForms?: (forms: Uint8Array, data: Uint32Array) => boolean, timings?: Record<string, number>,
  ): { built?: BuiltHtmlIslands; records: Uint32Array } {
    const { api } = this, started = timings ? performance.now() : 0;
    let effectiveFlags = flags;
    if (fillForms && fillForms(this.u8(api.prepare_forms(), recordWords / RECORD_WORDS), this.u32(api.records(), recordWords))) {
      effectiveFlags |= ISLAND_FLAG_USE_FORMS;
    }
    const count = api.build_html_islands(effectiveFlags), records = this.u32(api.records(), recordWords);
    if (count <= 0) { if (timings) timings.islandsMs = performance.now() - started; return { records }; }
    const descWords = this.u32(api.island_descriptors(), count * ISLAND_DESC_WORDS);
    const htmlBytes = this.u8(api.island_html(), api.island_html_len());
    const slugsLen = api.island_slugs_len(), headingSlugs: string[] = [];
    const islandHeadings: Array<{ id: string; depth: number; title: string; slug: string; range: { start: number; end: number } }> = [];
    if (slugsLen > 0) {
      for (const line of utf8Decoder.decode(this.u8(api.island_slugs(), slugsLen)).split('\n')) {
        if (!line) continue;
        const parts = line.split('\t');
        headingSlugs.push(parts[0]);
        if (parts.length >= 5) {
          const [depth, start, end] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
          if (Number.isInteger(depth) && Number.isInteger(start) && Number.isInteger(end)) {
            const title = line.slice(parts[0].length + parts[1].length + parts[2].length + parts[3].length + 4);
            islandHeadings.push({ id: `ih-${islandHeadings.length}`, depth, title, slug: parts[0], range: { start, end } });
          }
        }
      }
    }
    const chunksByStart = new Map<number, HtmlIslandChunk>();
    let htmlChunks = 0, reactRanges = 0, totalBlocks = 0, attachedSlugs = false, headingCursor = 0;
    for (let i = 0; i < count; i++) {
      const [kind, a, len, sourceStart, sourceEnd, sourceNext, blockCount, metaWord] = descWords.subarray(i * ISLAND_DESC_WORDS, (i + 1) * ISLAND_DESC_WORDS);
      totalBlocks += blockCount;
      if (kind !== 0) { reactRanges++; continue; }
      htmlChunks++;
      while (headingCursor < islandHeadings.length && islandHeadings[headingCursor].range.start < sourceStart) headingCursor++;
      let chunkHeadings: typeof islandHeadings | undefined;
      while (headingCursor < islandHeadings.length && islandHeadings[headingCursor].range.start < sourceEnd) {
        (chunkHeadings ??= []).push(islandHeadings[headingCursor++]);
      }
      chunksByStart.set(sourceStart, {
        html: utf8Decoder.decode(htmlBytes.subarray(a, a + len)),
        sourceStart, sourceEnd, sourceNext,
        meta: {
          blockCount, estimatedHeight: metaWord & 0x00ff_ffff,
          ...((metaWord & (1 << 24)) !== 0 && { hasNamespaceTokens: true }),
          ...((metaWord & (1 << 25)) !== 0 && { hasCodeBlocks: true }),
          ...(!attachedSlugs && headingSlugs.length > 0 && { headingSlugs }),
          ...(chunkHeadings && { headings: chunkHeadings }),
        },
      });
      attachedSlugs = true;
    }
    if (timings) timings.islandsMs = performance.now() - started;
    return htmlChunks === 0 ? { records } : { records, built: { chunksByStart, htmlChunks, reactRanges, totalBlocks, headingSlugs } };
  }

  clear(): void { this.loaded = this.lastCount = this.pending = undefined; this.parsed = false; }

  /** Borrowed until the next parse; materialize the tree before returning to the caller. */
  parse(source: string, timings?: Record<string, number>): Uint32Array | Fallback {
    this.fallbackOffset = 0;
    if (source.length > MAX_LOCAL_DOCUMENT_LENGTH) return 'capacity';
    const { api } = this, sameScan = this.loaded === source && this.lastCount !== undefined;
    let count: number;
    if (sameScan) { this.pending = undefined; count = this.lastCount!; }
    else if (this.parsed && this.loaded !== undefined && this.loaded !== source) {
      const pending = this.pending;
      this.pending = undefined;
      if (pending?.text === source) {
        count = -1;
        for (const { from, to, insert } of pending.changes) {
          this.write(insert, api.prepare_edit(insert.length), timings);
          if ((count = api.parse_edit(from, to)) < 0) break;
        }
        if (count < 0) { this.loaded = undefined; this.load(source, timings); count = api.parse_document(); }
      } else {
        const { from, oldTo, newTo } = sourceChange(this.loaded, source);
        this.write(source.slice(from, newTo), api.prepare_edit(newTo - from), timings);
        count = api.parse_edit(from, oldTo);
      }
      this.loaded = source;
    } else {
      this.load(source, timings);
      count = api.parse_document();
    }
    this.parsed = count >= 0;
    this.lastCount = count;
    if (count < 0) {
      const offset = api.fallback_offset();
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > source.length) throw new Error('Invalid V3 fallback offset');
      this.fallbackOffset = offset;
      return FALLBACK_CODES[count] ?? (() => { throw new Error('Invalid V3 record count'); })();
    }
    if (count > MAX_RECORDS) throw new Error('Invalid V3 record count');
    const reused = api.reused_records();
    if (reused < 0 || reused > count) throw new Error('Invalid V3 checkpoint count');
    if (!sameScan) this.reusedRecords += reused;
    return this.u32(api.records(), count * RECORD_WORDS);
  }
}
