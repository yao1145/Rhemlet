import { createSessionWithModule } from '../compiler/dispatch/session';
import type { SessionAssembly } from '../assemblies/session-assembly';

export { loadCompilerV3Module } from '../compiler/load-wasm';

/** Pass the verified module to any number of independent Lite hosts. */
export function compilerV3WithModule(module: WebAssembly.Module | null) {
  return Object.freeze({
    engine: 'compiler-v3',
    createSession: (assembly: SessionAssembly) => createSessionWithModule(assembly, module),
  });
}
