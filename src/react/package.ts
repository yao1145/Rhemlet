import { defaultReactPresetPackage } from '../components/default-preset';
import { createReactHostWithBase, type LocalReactHostInput } from './package-core';

export * from './package-core';
export { defaultReactPresetPackage };

export function createReactHost(input: LocalReactHostInput = {}) {
  return createReactHostWithBase(input, defaultReactPresetPackage);
}
