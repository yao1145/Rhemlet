import type { FastMarkdownCache } from './fast-markdown';
import { DEFAULT_MAX_LOCAL_RAW_BODY_CHARS } from '../../contracts/limits';

export type ParseBudgetKind = 'parse-work' | 'markdown-depth' | 'raw-body';

export interface ParseBudgetLimits {
  readonly maxParseWork: number;
  readonly maxMarkdownDepth: number;
  readonly maxRawBodyChars?: number;
}

/** Deterministic budget error converted by the parser into a `local.budget` diagnostic. */
export class ParseBudgetError extends Error {
  constructor(
    readonly kind: ParseBudgetKind,
    readonly limit: number,
    readonly start: number,
    readonly end: number,
    readonly component?: string,
    readonly actual?: number,
  ) {
    super(kind === 'parse-work'
      ? `Parsing work exceeds the limit of ${limit}.`
      : kind === 'markdown-depth'
        ? `Markdown nesting exceeds the ${limit}-level limit.`
        : `Raw body of <${component ?? 'component'}> exceeds the ${limit}-character limit.`);
    this.name = 'ParseBudgetError';
  }
}

/** Per-parse deterministic work, depth, and raw-body accounting. */
export class ParseWorkBudget {
  private usedWork = 0;
  private observedDepth = 0;
  constructor(readonly limits: ParseBudgetLimits) {}

  get parseWork(): number { return this.usedWork; }
  get maxDepth(): number { return this.observedDepth; }

  charge(units: number, start: number, end: number): void {
    if (!Number.isFinite(units) || units <= 0) return;
    this.usedWork += Math.floor(units);
    if (this.usedWork > this.limits.maxParseWork) {
      throw new ParseBudgetError('parse-work', this.limits.maxParseWork, start, Math.max(start + 1, end));
    }
  }

  observeDepth(depth: number, start: number, end: number): void {
    if (depth > this.observedDepth) this.observedDepth = depth;
    if (Number.isFinite(depth) && depth > 0 && depth > this.limits.maxMarkdownDepth) {
      throw new ParseBudgetError('markdown-depth', this.limits.maxMarkdownDepth, start, Math.max(start + 1, end));
    }
  }

  checkRawBody(length: number, start: number, end: number, component: string): void {
    const limit = this.limits.maxRawBodyChars ?? DEFAULT_MAX_LOCAL_RAW_BODY_CHARS;
    if (length > limit) {
      throw new ParseBudgetError('raw-body', limit, start, Math.max(start + 1, end), component, length);
    }
  }
}

export interface ParseSessionCounters {
  readonly hits: number;
  readonly misses: number;
  readonly reusedBlocks: number;
  readonly reusedRows: number;
  readonly reusedItems: number;
  readonly reusedRowNodes: number;
  readonly reusedItemNodes: number;
  readonly reusedAst: number;
}

export interface ParseSessionCache extends FastMarkdownCache {
  counters(): ParseSessionCounters;
  readTree(text: string): { readonly hit: true; readonly value: unknown } | { readonly hit: false };
  writeTree(text: string, value: unknown): void;
}
