import { createLocalRuntime } from './runtime';
import { resolveStateWithRuntime, type LocalStateResolutionOptions } from './state-core';
import type { LocalDocument } from '../types';

export {
  localSourceDigest,
  LOCAL_STATE_FORMAT,
  LOCAL_MACRO_STATE_FORMAT,
  type LocalStateGenerator,
  type LocalStateFile,
  type LocalMacroStateFile,
  type LocalMacroStateParseResult,
  type LocalStateParseResult,
  type LocalStateResolution,
  parseLocalMacroState,
  createLocalMacroStateFile,
  captureLocalMacroState,
  createLocalStateFile,
  parseLocalState,
  type LocalStateResolutionOptions,
  applyLocalState,
  exportLocalState,
  importLocalState,
  serializeLocalState,
} from './state-core';

export function resolveLocalState(document: LocalDocument, input: unknown, options?: LocalStateResolutionOptions) {
  return resolveStateWithRuntime(createLocalRuntime, document, input, options);
}
