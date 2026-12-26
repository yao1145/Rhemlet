import { createLocalRuntime } from './runtime';
import { resolveStateWithRuntime, type LocalStateResolutionOptions } from './state-core';
import type { LocalDocument } from '../types';

export {
  localSourceDigest, LOCAL_STATE_FORMAT, LOCAL_MACRO_STATE_FORMAT,
  parseLocalMacroState, createLocalMacroStateFile, captureLocalMacroState,
  createLocalStateFile, parseLocalState, applyLocalState, exportLocalState, importLocalState, serializeLocalState,
  type LocalStateGenerator, type LocalStateFile, type LocalMacroStateFile, type LocalMacroStateParseResult,
  type LocalStateParseResult, type LocalStateResolution, type LocalStateResolutionOptions,
} from './state-core';

export const resolveLocalState = (document: LocalDocument, input: unknown, options?: LocalStateResolutionOptions) =>
  resolveStateWithRuntime(createLocalRuntime, document, input, options);
