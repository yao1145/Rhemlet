import { createSessionWithModule } from '../compiler/dispatch/session';
import { compilerModule } from '../local/compilation/backend';
import type { SessionAssembly } from '../assemblies/session-assembly';

export const compilerV3 = Object.freeze({
  engine: 'compiler-v3',
  createSession: (assembly: SessionAssembly) => createSessionWithModule(assembly, compilerModule()),
});
export default compilerV3;
