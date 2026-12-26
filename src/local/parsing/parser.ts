import type { LocalCompileOptions, SourceRange } from '../types';
import { MAX_LOCAL_DOCUMENT_LENGTH } from '../../contracts/limits';
import { mayContainInlineImages } from '../../compiler/core/syntax/inline-images';
import type { LocalOptionCheck } from '../configuration/options-core';
import { readLocalCompileOptions } from '../../assemblies/default-options';
import { parseDocumentSyntax, type ParsedLocal } from '../../compiler/core/syntax/document-parser';
import type { SourceContext } from '../source/source-context';
import type { ParseSessionCache } from './parse-budget';
import type { InlinePlanLookup } from './fast-markdown';

export type { ParsedLocal, ParserWork } from '../../compiler/core/syntax/document-parser';

/** Compatibility facade for the pure parser kernel. */
export function parseLocal(
  source: string,
  options?: LocalCompileOptions,
  context?: SourceContext,
  cache?: ParseSessionCache,
  rowPlans?: InlinePlanLookup,
  literalRanges?: readonly SourceRange[],
): ParsedLocal {
  const checked = typeof source !== 'string' || (source.length > MAX_LOCAL_DOCUMENT_LENGTH && !mayContainInlineImages(source))
    ? (undefined as unknown as LocalOptionCheck)
    : readLocalCompileOptions(options);
  return parseDocumentSyntax(source, checked, context, cache, rowPlans, literalRanges);
}
