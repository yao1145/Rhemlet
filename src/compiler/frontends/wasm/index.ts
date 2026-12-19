import { standardAssembly } from '../../../assemblies/default-options';
import { CompilerV3Session as WasmSession } from './session';
import type { compileSdkOneShot } from './sdk-one-shot';
import type { WasmParser } from './wasm';

export class CompilerV3Session extends WasmSession {
  constructor(module: WebAssembly.Module, single?: typeof compileSdkOneShot, scanned?: WasmParser) {
    super(standardAssembly, module, single, scanned);
  }
}

export function createCompilerV3Session(module: WebAssembly.Module): CompilerV3Session {
  return new CompilerV3Session(module);
}
