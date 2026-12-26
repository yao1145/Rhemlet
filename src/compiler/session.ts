/**
 * Incremental compile session entry.
 *
 * `@rhemlet/engine/compiler/session` exposes the stateful compile path for hosts
 * that keep one session per document: compile a snapshot, reuse unchanged
 * Markdown blocks across edits and dispose the session when the document goes
 * away. The session owns parser caches and the standard compile assembly, but
 * it creates no Worker, loads no React, theme implementation, CSS, or authoring
 * service/catalog modules, and performs no DOM access. The standard assembly
 * may carry preset authoring data such as localized titles and insertion text.
 *
 * This facade re-exports the existing implementation. It adds no logic and
 * does not depend on `@rhemlet/engine/compiler`, `@rhemlet/engine/compiler/standard`,
 * `@rhemlet/engine/authoring` or the root entry.
 */
export { createLocalCompileSession, LocalCompileSession } from '../local/compilation/dispatch';
export type { CompilerBackend, CompilerSelection } from '../local/compilation/backend';
export type { LocalIncrementalStats } from './core/session/worker-session';
/** Explicit JavaScript checkpoint backend, independent of host Wasm support. */
export { createCompilerV2CompileSession } from '../local/compilation/dispatch';
export type { LocalWorkerCompileSession } from './core/session/worker-session';
export { localCompileOptionsKey } from '../assemblies/standard-option-keys';
export { localCompileCacheKey, type LocalCompileCacheKeyOptions } from '../assemblies/compile-cache-key';
