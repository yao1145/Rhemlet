import { MAX_LOCAL_DIAGNOSTICS } from '../../contracts/limits';
import type { Diagnostic, LocalHtmlPolicy } from '../types';
import {
  localHtmlContentSecurityPolicy,
  localHtmlSandbox,
  sanitizeLocalHtmlFragment,
  type LocalHtmlFragmentResult,
} from './html';

/** Result of sanitizing one fragment; `markup` is absent when nothing is renderable. */
export type ExtendedFragmentResult = LocalHtmlFragmentResult;

/** Sanitize one extended HTML fragment for isolated rendering. */
export function sanitizeExtendedFragment(
  source: string,
  policy: LocalHtmlPolicy,
  maxSyntaxNodes: number,
  allowedFrameOrigins?: readonly string[],
): ExtendedFragmentResult {
  if (typeof source !== 'string') return { diagnostics: [] };
  if (!Number.isFinite(maxSyntaxNodes) || maxSyntaxNodes < 0) {
    return {
      diagnostics: [{
        code: 'local.budget',
        message: 'The HTML fragment node budget must be a non-negative number.',
        severity: 'error',
        range: { start: 0, end: 0 },
        line: 1,
        column: 1,
        messageKey: 'local.budget.nodes',
        params: { limit: 0 },
      }],
    };
  }
  const result = sanitizeLocalHtmlFragment(source, policy, maxSyntaxNodes, allowedFrameOrigins ?? []);
  const diagnostics = result.diagnostics.slice(0, MAX_LOCAL_DIAGNOSTICS);
  if (!result.markup?.trim()) return { diagnostics };
  return { markup: result.markup, inlineSafe: result.inlineSafe, diagnostics };
}

/** Complete sandbox `srcdoc` for one fragment: trusted head plus sanitized body. */
export function extendedFragmentDocument(
  markup: string,
  policy: LocalHtmlPolicy,
  allowedFrameOrigins?: readonly string[],
): string {
  const csp = localHtmlContentSecurityPolicy(policy, allowedFrameOrigins ?? [], true)
    .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"></head><body>${markup}</body></html>`;
}

/** Sandbox tokens for the fragment container; never same-origin or top-level navigation. */
export function extendedFragmentSandbox(policy: LocalHtmlPolicy): string {
  return localHtmlSandbox(policy);
}

/** Compiler-service adapter matching `LocalHtmlDocumentSanitizer`. */
export function sanitizeExtendedHtmlFragmentService(
  source: string,
  policy: LocalHtmlPolicy,
  maxSyntaxNodes: number,
): { markup: string; diagnostics: Diagnostic[] } {
  const result = sanitizeLocalHtmlFragment(source, policy, maxSyntaxNodes);
  return { markup: result.markup ?? '', diagnostics: result.diagnostics };
}
