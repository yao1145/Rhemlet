import { MAX_LOCAL_DOCUMENT_LENGTH } from '../../../contracts/limits';
import { sourceChange } from '../../../local/source/source-change';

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
  readonly meta: import('../../../local/types').LocalHtmlIslandMeta;
}

export interface BuiltHtmlIslands {
  readonly chunksByStart: Map<number, HtmlIslandChunk>;
  readonly htmlChunks: number;
  readonly reactRanges: number;
  readonly totalBlocks: number;
  readonly headingSlugs: readonly string[];
}

// Node can transcode a JS string straight into the Wasm input view.
// Do not import a Node shim into the browser build or UTF-8-normalize lone
// surrogates: source offsets are measured in UTF-16 code units.
type NativeBuffer = {
  from(memory: ArrayBuffer, offset: number, length: number): {
    write(text: string, encoding: 'utf16le'): number;
  };
  isBuffer(value: unknown): boolean;
};
const host = globalThis as typeof globalThis & { Buffer?: NativeBuffer };
const nativeBuffer = typeof host.Buffer?.from === 'function' && typeof host.Buffer?.isBuffer === 'function'
  ? host.Buffer
  : undefined;

interface ParserExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  prepare_forms(): number;
  plan_components(): number;
  component_ops(): number;
  abi_version(): number;
  record_size(): number;
  prepare_source(length: number): number;
  prepare_edit(length: number): number;
  parse_edit(from: number, to: number): number;
  reused_records(): number;
  fallback_offset(): number;
  parse_document(): number;
  records(): number;
  index_source(): number;
  lexical_index(): number;
  island_desc_size(): number;
  build_html_islands(flags: number): number;
  island_descriptors(): number;
  island_html(): number;
  island_html_len(): number;
  island_slugs(): number;
  island_slugs_len(): number;
}

export type Fallback = 'context' | 'fence' | 'capacity' | 'projection';

/** Instantiate the trusted binary built alongside this adapter once per session. */
export class WasmParser {
  private readonly api: ParserExports;
  private loaded?: string;
  private parsed = false;
  private lastCount?: number;
  // Presentation and table checkpoints can advance without consulting Wasm.
  // Retain one latest string and a bounded list of consecutive UTF-16 deltas.
  private pending?: { text: string; changes: { from: number; to: number; insert: string }[] };
  reusedRecords = 0;
  fallbackOffset = 0;
  transferredCodeUnits = 0;

  constructor(module: WebAssembly.Module) {
    const api = new WebAssembly.Instance(module).exports as ParserExports;
    if (!(api.memory instanceof WebAssembly.Memory) || api.abi_version?.() !== 10
      || api.record_size?.() !== RECORD_WORDS * Uint32Array.BYTES_PER_ELEMENT
      || api.island_desc_size?.() !== ISLAND_DESC_WORDS * Uint32Array.BYTES_PER_ELEMENT
      || typeof api.prepare_source !== 'function' || typeof api.parse_document !== 'function'
      || typeof api.prepare_edit !== 'function' || typeof api.parse_edit !== 'function'
      || typeof api.reused_records !== 'function'
      || typeof api.fallback_offset !== 'function'
      || typeof api.records !== 'function' || typeof api.index_source !== 'function'
      || typeof api.prepare_forms !== 'function' || typeof api.plan_components !== 'function'
      || typeof api.component_ops !== 'function' || typeof api.lexical_index !== 'function'
      || typeof api.build_html_islands !== 'function' || typeof api.island_descriptors !== 'function'
      || typeof api.island_html !== 'function' || typeof api.island_html_len !== 'function'
      || typeof api.island_slugs !== 'function' || typeof api.island_slugs_len !== 'function') {
      throw new Error('Incompatible ReactiveMD compiler V3 module');
    }
    this.api = api;
  }

  recordEdit(before: string, after: string, { from, oldTo, newTo }: ReturnType<typeof sourceChange>): void {
    if (!this.parsed || before !== (this.pending?.text ?? this.loaded)
      || after.length > MAX_LOCAL_DOCUMENT_LENGTH || newTo - from > 512) {
      this.pending = undefined;
      return;
    }
    const changes = this.pending?.changes ?? [];
    const last = changes.at(-1);
    if (last && from >= last.from && oldTo <= last.from + last.insert.length) {
      // Coalesce typing and corrections within the current insertion.
      last.insert = after.slice(last.from, last.from + last.insert.length + newTo - oldTo);
      if (last.insert.length > 512) {
        this.pending = undefined;
        return;
      }
    } else {
      if (changes.length >= 16) {
        this.pending = undefined;
        return;
      }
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
    const api = this.api;
    if (!address) throw new Error('V3 input allocation failed');
    this.transferredCodeUnits += source.length;
    if (nativeBuffer && source.length >= 1024) {
      const bytes = source.length * 2;
      const view = nativeBuffer.from(api.memory.buffer, address, bytes);
      if (view.write(source, 'utf16le') !== bytes) throw new Error('Incomplete V3 source transfer');
    } else {
      const input = new Uint16Array(api.memory.buffer, address, source.length);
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
    const start = this.api.lexical_index();
    const words = new Uint32Array(this.api.memory.buffer, start, count);
    const lineStarts = [0];
    const delimiters = new Uint32Array(count);
    let size = 0;
    let previous = -1;
    for (const word of words) {
      const at = word & 0x7fffffff;
      if (at <= previous || at >= source.length) throw new Error('Invalid V3 source offset');
      if (word >>> 31) lineStarts.push(at + 1);
      else delimiters[size++] = at;
      previous = at;
    }
    return { lineStarts, delimiters: delimiters.subarray(0, size) };
  }

  plan(records: Uint32Array, fill: (forms: Uint8Array, data: Uint32Array) => boolean) {
    const { api } = this;
    const length = records.length;
    const start = api.prepare_forms();
    const forms = new Uint8Array(api.memory.buffer, start, length / RECORD_WORDS);
    const data = () => new Uint32Array(api.memory.buffer, api.records(), length);
    const count = fill(forms, data()) ? api.plan_components() : 0;
    if (count < 0 || count > 16_384) throw new Error('Invalid compiler V3 component plan');
    return { records: data(), ops: count ? new Uint32Array(api.memory.buffer, api.component_ops(), count * RECORD_WORDS) : undefined };
  }

  buildIslands(
    recordWords: number,
    flags: number,
    fillForms?: (forms: Uint8Array, data: Uint32Array) => boolean,
    timings?: Record<string, number>,
  ): { built?: BuiltHtmlIslands; records: Uint32Array } {
    const { api } = this;
    const started = timings ? performance.now() : 0;
    let effectiveFlags = flags;
    if (fillForms) {
      const formsPtr = api.prepare_forms();
      const forms = new Uint8Array(api.memory.buffer, formsPtr, recordWords / RECORD_WORDS);
      const data = new Uint32Array(api.memory.buffer, api.records(), recordWords);
      if (fillForms(forms, data)) {
        effectiveFlags |= ISLAND_FLAG_USE_FORMS;
      }
    }
    const count = api.build_html_islands(effectiveFlags);
    const freshRecords = new Uint32Array(api.memory.buffer, api.records(), recordWords);
    if (count <= 0) {
      if (timings) timings.islandsMs = performance.now() - started;
      return { records: freshRecords };
    }
    const descPtr = api.island_descriptors();
    const htmlPtr = api.island_html();
    const htmlLen = api.island_html_len();
    const slugsPtr = api.island_slugs();
    const slugsLen = api.island_slugs_len();
    const descWords = new Uint32Array(api.memory.buffer, descPtr, count * ISLAND_DESC_WORDS);
    const htmlBytes = new Uint8Array(api.memory.buffer, htmlPtr, htmlLen);
    const headingSlugs: string[] = [];
    const islandHeadings: Array<{
      id: string;
      depth: number;
      title: string;
      slug: string;
      range: { start: number; end: number };
    }> = [];
    if (slugsLen > 0) {
      const lines = utf8Decoder.decode(new Uint8Array(api.memory.buffer, slugsPtr, slugsLen)).split('\n');
      for (const line of lines) {
        if (!line) continue;
        const tab1 = line.indexOf('\t');
        if (tab1 < 0) {
          headingSlugs.push(line);
          continue;
        }
        const slug = line.slice(0, tab1);
        headingSlugs.push(slug);
        const tab2 = line.indexOf('\t', tab1 + 1);
        const tab3 = tab2 >= 0 ? line.indexOf('\t', tab2 + 1) : -1;
        const tab4 = tab3 >= 0 ? line.indexOf('\t', tab3 + 1) : -1;
        if (tab2 >= 0 && tab3 >= 0 && tab4 >= 0) {
          const depth = Number(line.slice(tab1 + 1, tab2));
          const start = Number(line.slice(tab2 + 1, tab3));
          const end = Number(line.slice(tab3 + 1, tab4));
          const title = line.slice(tab4 + 1);
          if (Number.isInteger(depth) && Number.isInteger(start) && Number.isInteger(end)) {
            islandHeadings.push({
              id: `ih-${islandHeadings.length}`,
              depth,
              title,
              slug,
              range: { start, end },
            });
          }
        }
      }
    }

    const chunksByStart = new Map<number, HtmlIslandChunk>();
    let htmlChunks = 0;
    let reactRanges = 0;
    let totalBlocks = 0;
    let attachedSlugs = false;
    let headingCursor = 0;
    for (let i = 0; i < count; i++) {
      const base = i * ISLAND_DESC_WORDS;
      const kind = descWords[base];
      const a = descWords[base + 1];
      const b = descWords[base + 2];
      const sourceStart = descWords[base + 3];
      const sourceEnd = descWords[base + 4];
      const sourceNext = descWords[base + 5];
      const blockCount = descWords[base + 6];
      const metaWord = descWords[base + 7];
      totalBlocks += blockCount;
      if (kind === 0) {
        htmlChunks++;
        const html = utf8Decoder.decode(htmlBytes.subarray(a, a + b));
        while (headingCursor < islandHeadings.length && islandHeadings[headingCursor].range.start < sourceStart) {
          headingCursor++;
        }
        let chunkHeadings: typeof islandHeadings | undefined;
        while (headingCursor < islandHeadings.length && islandHeadings[headingCursor].range.start < sourceEnd) {
          (chunkHeadings ??= []).push(islandHeadings[headingCursor++]);
        }
        const meta: import('../../../local/types').LocalHtmlIslandMeta = {
          blockCount,
          estimatedHeight: metaWord & 0x00ff_ffff,
          ...((metaWord & (1 << 24)) !== 0 ? { hasNamespaceTokens: true } : {}),
          ...((metaWord & (1 << 25)) !== 0 ? { hasCodeBlocks: true } : {}),
          ...(!attachedSlugs && headingSlugs.length > 0 ? { headingSlugs } : {}),
          ...(chunkHeadings ? { headings: chunkHeadings } : {}),
        };
        attachedSlugs = true;
        chunksByStart.set(sourceStart, { html, sourceStart, sourceEnd, sourceNext, meta });
      } else {
        reactRanges++;
      }
    }
    if (timings) timings.islandsMs = performance.now() - started;
    if (htmlChunks === 0) return { records: freshRecords };
    return {
      records: freshRecords,
      built: { chunksByStart, htmlChunks, reactRanges, totalBlocks, headingSlugs },
    };
  }

  clear(): void {
    this.loaded = undefined;
    this.parsed = false;
    this.lastCount = undefined;
    this.pending = undefined;
  }

  /** Borrowed until the next parse. Materialize the tree before returning to the caller. */
  parse(source: string, timings?: Record<string, number>): Uint32Array | Fallback {
    this.fallbackOffset = 0;
    if (source.length > MAX_LOCAL_DOCUMENT_LENGTH) return 'capacity';
    const api = this.api;
    const sameScan = this.loaded === source && this.lastCount !== undefined;
    let count: number;
    if (sameScan) {
      this.pending = undefined;
      count = this.lastCount!;
    }
    else if (this.parsed && this.loaded !== undefined && this.loaded !== source) {
      const pending = this.pending;
      this.pending = undefined;
      if (pending?.text === source) {
        // Replay sparse changes in their original coordinate spaces. A single
        // enclosing diff would discard every checkpoint between distant edits.
        count = -1;
        for (const { from, to, insert } of pending.changes) {
          this.write(insert, api.prepare_edit(insert.length), timings);
          count = api.parse_edit(from, to);
          if (count < 0) break;
        }
        if (count < 0) {
          // The final source can be valid even if an intermediate edit was
          // not. Rebuild from the authoritative text, never a partial arena.
          this.loaded = undefined;
          this.load(source, timings);
          count = api.parse_document();
        }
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
    }
    if (count === -1) return 'context';
    if (count === -2) return 'fence';
    if (count === -3) return 'capacity';
    if (count < 0 || count > MAX_RECORDS) throw new Error('Invalid V3 record count');
    const reused = api.reused_records();
    if (reused < 0 || reused > count) throw new Error('Invalid V3 checkpoint count');
    if (!sameScan) this.reusedRecords += reused;
    // Growing the output arena can detach the input buffer.
    const start = api.records();
    return new Uint32Array(api.memory.buffer, start, count * RECORD_WORDS);
  }
}
