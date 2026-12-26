import { expandLocalMacros as expand } from '../../core/semantics/compiler-macros';
import { collectLegacyFences as fences, validateConditionalBranches as branches } from '../../core/semantics/compiler-structure';
import { compileDocumentCapabilities as capabilities } from '../../core/semantics/compiler-capabilities';
import type { ParsedLocal } from '../../core/syntax/document-parser';
import type { LocalNode } from '../../../local/types';
import type { ColdSyntaxFacts } from './lower';

export * from '../../core/semantics/compiler-structure';

type Proof = { noAuthor: boolean; noElse: boolean; noFence: boolean };
const proofs = new WeakMap<LocalNode[], Proof>();

export function registerMacroFacts(parsed: ParsedLocal, cold: ColdSyntaxFacts) {
  proofs.set(parsed.nodes, {
    noAuthor: !cold.hasAuthorContent,
    noElse: parsed.checkpointFacts?.hasElse === false,
    noFence: parsed.checkpointFacts?.hasLegacyFence === false,
  });
}

export function expandLocalMacros(...args: Parameters<typeof expand>) {
  const proof = proofs.get(args[0]), result = expand(...args);
  if (result && proof) proofs.set(result.nodes, proof);
  return result;
}
export const collectLegacyFences = (nodes: LocalNode[]) => proofs.get(nodes)?.noFence ? [] : fences(nodes);
export const validateConditionalBranches = (state: Parameters<typeof branches>[0]) => { if (!proofs.get(state.nodes)?.noElse) branches(state); };
export const compileDocumentCapabilities = (...args: Parameters<typeof capabilities>) => proofs.get(args[0].nodes)?.noAuthor ? undefined : capabilities(...args);
