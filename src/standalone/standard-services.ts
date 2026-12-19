import { standardAssembly } from '../assemblies/default-options';
import { getDefaultLocalConfig, readLocalConfig } from '../assemblies/default-config';
import { compileLocal } from '../local/compilation/compiler';
import { createLocalRuntime } from '../local/runtime/runtime';
import { readOfflineIr } from '../precompiled';
import { standardViews } from '../standard-views';
import type { StandaloneServices } from './services';

export const standardStandalone: StandaloneServices = {
  assembly: standardAssembly, views: standardViews, compile: compileLocal, createRuntime: createLocalRuntime,
  readConfig: value => value === undefined ? getDefaultLocalConfig() : readLocalConfig(value),
  readOfflineIr,
};
