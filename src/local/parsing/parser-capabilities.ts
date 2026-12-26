import type { MarkdownStructure } from './markdown-blocks';
import type { LocalNode, LocalRecovery } from '../types';

export type LocalHtmlTableReader = (
  source: string,
  start: number,
  limit: number,
  hooks: any,
) => { node: LocalNode; end: number } | null;

export type LocalHtmlFragmentRecovery = (
  source: string,
  start: number,
  end: number,
  createNode: (type: string, start: number, end: number, extra?: Partial<LocalNode>) => LocalNode,
  componentNames: ReadonlySet<string>,
  contextTag?: string,
) => { nodes: LocalNode[]; recovery: LocalRecovery; end: number } | null;

export interface LocalParserHtmlCapability {
  readonly nativeTagNames: ReadonlySet<string>;
  decodeEntities(value: string): string;
  decodeAttribute?(value: string): string;
  readonly readTable: LocalHtmlTableReader;
  readonly recoverFragment: LocalHtmlFragmentRecovery;
}

export type LocalMarkdownPlugin = (...args: any[]) => unknown;

export interface LocalParserCapabilities {
  readonly markdownPlugins?: readonly LocalMarkdownPlugin[];
  readonly html?: LocalParserHtmlCapability;
  readonly markdownStructure?: (source: string) => MarkdownStructure;
}

/** Empty assembly used by the minimal compiler. */
export const NO_PARSER_CAPABILITIES: LocalParserCapabilities = Object.freeze({});
