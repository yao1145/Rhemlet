import type { Localize } from '../../localization';
import { useRef } from 'react';
import type { Diagnostic, LocalDocument, LocalNode, LocalRuntime } from '../../../local/types';
import {
  LOCAL_VALIDATION_EXPRESSION_CODE, LOCAL_VALIDATION_FAILED_CODE,
  validationDiagnosticNodeId, validationRangeKey, validationRuleIndicesByRange,
} from '../../../local/evaluation/validation';
import { localCodeUnitPrefix } from '../../../local/source/source-context';

export interface LocalValidationHint { id: string; failed: boolean; error: boolean; message: string; }
export interface LocalValidationField { describedBy?: string; invalid: boolean; }
export interface LocalValidationState { hintFor(node: LocalNode): LocalValidationHint | null; fieldFor(node: LocalNode): LocalValidationField; }
export type LocalizeValidation = (english: string, chinese: string) => string;

const VALIDATION_MESSAGE_BUDGET = 2_000;
const NO_VALIDATION_FIELD: LocalValidationField = { invalid: false };
export const NO_VALIDATIONS: LocalValidationState = { hintFor: () => null, fieldFor: () => NO_VALIDATION_FIELD };

const boundedText = (message: string) =>
  message.length > VALIDATION_MESSAGE_BUDGET ? `${localCodeUnitPrefix(message, VALIDATION_MESSAGE_BUDGET - 1)}…` : message;

/** Project runtime validation results onto rule hints and their bound fields. */
export function createValidationState(
  document: LocalDocument, runtime: LocalRuntime, instanceId: string, t: LocalizeValidation,
): LocalValidationState {
  const rules = Array.isArray(document.validations) ? document.validations : [];
  if (!rules.length) return NO_VALIDATIONS;
  let diagnostics: Diagnostic[] | null = null;
  try { if (typeof runtime.validate === 'function') diagnostics = runtime.validate(); } catch { diagnostics = null; }

  const byRange = new Map<string, Diagnostic>(), byNode = new Map<string, Diagnostic>();
  const ruleIndices = validationRuleIndicesByRange(rules);
  for (const diagnostic of diagnostics ?? []) {
    if (diagnostic.code !== LOCAL_VALIDATION_FAILED_CODE && diagnostic.code !== LOCAL_VALIDATION_EXPRESSION_CODE) continue;
    const nodeId = validationDiagnosticNodeId(diagnostic);
    if (nodeId !== undefined) byNode.set(nodeId, diagnostic);
    else byRange.set(validationRangeKey(diagnostic.range), diagnostic);
  }

  const hintsByNode = new Map<string, LocalValidationHint>(), hintsByRange = new Map<string, LocalValidationHint>();
  const fields = new Map<string, string[]>();
  const errorMessage = t('This rule cannot be evaluated', '无法计算此规则');
  const fallbackMessage = t('Validation failed.', '校验未通过。');

  for (const [index, rule] of rules.entries()) {
    const key = validationRangeKey(rule.range), primary = ruleIndices.get(key) === index;
    const diagnostic = byNode.get(rule.nodeId) ?? (primary ? byRange.get(key) : undefined);
    const error = diagnostics === null || diagnostic?.code === LOCAL_VALIDATION_EXPRESSION_CODE;
    const failed = diagnostic?.code === LOCAL_VALIDATION_FAILED_CODE;
    const message = failed ? boundedText(diagnostic?.message || rule.message || fallbackMessage)
      : error ? (diagnostic?.message ? `${errorMessage}: ${boundedText(diagnostic.message)}` : errorMessage) : '';
    const hint: LocalValidationHint = { id: `${instanceId}-validation-${index}`, failed, error, message };
    hintsByNode.set(rule.nodeId, hint);
    if (primary) hintsByRange.set(key, hint);
    if (!failed && !error) continue;
    for (const name of rule.fields ?? []) {
      const binding = Object.hasOwn(document.bindings, name) ? document.bindings[name] : undefined;
      for (const nodeId of binding?.nodeIds ?? []) {
        const current = fields.get(nodeId);
        if (!current) fields.set(nodeId, [hint.id]);
        else if (!current.includes(hint.id)) current.push(hint.id);
      }
    }
  }

  return {
    hintFor: (node) => hintsByNode.get(node.id) ?? hintsByRange.get(validationRangeKey(node.range)) ?? null,
    fieldFor: (node) => { const ids = fields.get(node.id); return ids?.length ? { describedBy: ids.join(' '), invalid: true } : NO_VALIDATION_FIELD; },
  };
}

/** Memoize validation projection against runtime, locale, and diagnostic signature. */
export function useStableValidation(
  document: LocalDocument, runtime: LocalRuntime, instanceId: string, t: Localize, key: string,
): LocalValidationState {
  const cache = useRef<{ runtime: LocalRuntime; t: Localize; key: string; value: LocalValidationState } | null>(null);
  let entry = cache.current;
  if (!entry || entry.runtime !== runtime || entry.t !== t || entry.key !== key) {
    entry = cache.current = { runtime, t, key, value: createValidationState(document, runtime, instanceId, t) };
  }
  return entry.value;
}
