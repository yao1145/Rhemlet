/**
 * Standard's presentation side for already-compiled documents, including
 * Worker results. No compiler, Worker server, string-to-document or export API.
 */
export { LocalDocumentView } from './rendering/document/StandardCompiledDocument';
export type { LocalDocumentViewProps, LocalUrlPolicy, LocalImageResolver } from './rendering/document/LocalDocumentViewCore';
export { createReactHost } from './package';
export type { LocalReactHost, LocalReactHostInput } from './package-core';
export { createLocalRuntime, updateLocalRuntime, notifyLocalRuntime } from '../local/runtime/runtime';
export type { LocalRuntimeDocumentUpdate, LocalRuntimeUpdateOptions } from '../local/runtime/runtime';
export { planLocalStateRetention, applyLocalStateRetention } from '../local/runtime/retention';
export type { LocalStateRetentionInput, LocalStateRetentionResult } from '../local/runtime/retention';
export type { Diagnostic, LocalDocument, LocalNode, LocalRuntime, LocalRuntimeOptions, LocalValue, SourceRange } from '../local/types';
