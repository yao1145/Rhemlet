import type { SessionAssembly } from '../assemblies/session-assembly';
import type { LocalCompileOptions, LocalCompileResult, LocalDocument, LocalRuntime, LocalRuntimeOptions } from '../local/types';
import type { LocalConfig } from '../sdk/types';
import type { RMDViewServices } from '../engine-plugins';

export interface StandaloneServices {
  readonly assembly: SessionAssembly;
  readonly views: RMDViewServices;
  readConfig(value?: LocalConfig): LocalConfig;
  compile(source: string, options?: LocalCompileOptions): LocalCompileResult;
  createRuntime(document: LocalDocument, options?: LocalRuntimeOptions): LocalRuntime;
  readOfflineIr?: typeof import('../precompiled').readOfflineIr;
}
