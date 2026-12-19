import { getLocalComponentDefinition } from '../../assemblies/default-registry';
import { planRetention, type LocalStateRetentionInput } from './retention-core';

export { applyLocalStateRetention } from './retention-core';
export type {
  LocalRetainedState, LocalStateRetentionDrop, LocalStateRetentionInput, LocalStateRetentionReason, LocalStateRetentionResult,
} from './retention-core';

export function planLocalStateRetention(input: LocalStateRetentionInput) {
  return planRetention(input, getLocalComponentDefinition);
}
