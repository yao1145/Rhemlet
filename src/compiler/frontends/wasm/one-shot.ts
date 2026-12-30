import { DEFAULT_MAX_LOCAL_MARKDOWN_DEPTH, DEFAULT_MAX_LOCAL_SYNTAX_NODES } from '../../../contracts/limits';
import { StaticMarkdownPublisher } from '../../core/publication/static-markdown';
import type { ParsedLocal } from '../../core/syntax/document-parser';
import type { LocalCompileResult } from '../../../local/types';
import type { DirectCompiler } from './direct';
import type { ColdSyntaxFacts } from './lower';
import { projectRevision } from './project';
import { Kind } from './structured';
import { RECORD_WORDS, type WasmParser } from './wasm';

const markdown = {
  components: new Map(), externalNames: new Set<string>(), gfm: true, markdownBreaks: false,
  maxMarkdownDepth: DEFAULT_MAX_LOCAL_MARKDOWN_DEPTH,
};

export function usesComponents(source: string, words: Uint32Array): boolean {
  if (!source.includes('<')) return false;
  for (let at = 0; at < words.length; at += RECORD_WORDS) {
    if (words[at] === Kind.Tag
      || (words[at] === Kind.InlineBlock && /<[a-z][a-z0-9-]*(?:\s|\/?>)/i.test(source.slice(words[at + 4], words[at + 5])))) return true;
  }
  return false;
}

interface Projection {
  readonly revision: ParsedLocal;
  readonly syntaxNodes: number;
  readonly cold: ColdSyntaxFacts;
  readonly records: Uint32Array;
  readonly staticOnly: boolean;
  readonly options: Parameters<typeof projectRevision>[1];
}

export function projectOneShot(
  parser: WasmParser, source: string, records: Uint32Array, direct: DirectCompiler | undefined,
  markdownBreaks = false, maxSyntaxNodes = DEFAULT_MAX_LOCAL_SYNTAX_NODES,
): Projection | undefined {
  for (let at = 0; at < records.length; at += RECORD_WORDS) if (records[at] === Kind.Region) return;
  const staticOnly = !direct && !markdownBreaks && !/\{\{|\$|\\[\(\[]|reactive-md/i.test(source);
  const options = direct || markdownBreaks
    ? { ...markdown, markdownBreaks, ...(direct && { components: direct.options.schemaByName }) }
    : markdown;
  const cold: ColdSyntaxFacts = { ownedAttrs: [], displayFormulas: [], hasAuthorOrDeclarations: false };
  if (direct && records.length > 256 * RECORD_WORDS && !source.includes('<!--')) {
    const candidate = parser.plan(records, (forms, data) => direct.forms(source, forms, data));
    records = candidate.records;
    cold.plan = candidate.ops;
  }
  const revision = projectRevision(source, options, records, staticOnly, cold);
  if (revision && 'nodes' in revision && revision.syntaxNodes !== undefined && revision.syntaxNodes <= maxSyntaxNodes) {
    return { revision, syntaxNodes: revision.syntaxNodes, cold, options, records, staticOnly };
  }
}

export function publishOneShot(
  source: string, candidate: Projection, direct: DirectCompiler | undefined, componentConfigKey: string,
): { result: LocalCompileResult; strategy: 'static' | 'direct' } | undefined {
  const { revision, cold } = candidate;
  if (revision.hasSemanticNodes === false) {
    return { result: new StaticMarkdownPublisher(componentConfigKey).publish(source, revision.nodes, candidate.syntaxNodes), strategy: 'static' };
  }
  const result = direct?.compile(source, revision, cold);
  return result && { result, strategy: 'direct' };
}
