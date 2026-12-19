import { standardAssembly } from '../../assemblies/default-options';
import { createSessionWithModule, type CompilerV3CompileSession } from './session';

export type { CompilerV3CompileSession, CompilerV3Stats } from './session';

export function createCompilerV3SessionWithModule(module: WebAssembly.Module | null): CompilerV3CompileSession {
  return createSessionWithModule(standardAssembly, module);
}
