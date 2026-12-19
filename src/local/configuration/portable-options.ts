import { standardAssembly } from '../../assemblies/default-options';
import type { LocalCompileOptions } from '../types';
import { portableOptions } from './portable-options-core';

export function portableCompileOptions(input?: LocalCompileOptions) {
  return portableOptions(standardAssembly, input);
}
