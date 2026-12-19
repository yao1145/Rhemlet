import type { SessionAssembly } from '../assemblies/session-assembly';
import type { LocalCompileOptions } from '../local/types';
import { compileLocalCore } from './core/semantics/compiler-core';
import { MINIMAL_CHECKS, STANDARD_CHECKS, toCompileResult } from './result';
import { CompilerConfigurationError, type Compiler } from './types';
import { WasmParser } from './frontends/wasm/wasm';
import { compilerModule, reportBackend, type CompilerInvocation, type CompilerReport } from '../local/compilation/backend';

/**
 * Narrow single-pass factories deliberately do not import the checkpoint
 * compiler, its default preset or Worker transport. Supply the same UTF-16
 * index to their capability-specific grammar without retaining source text.
 */
function singlePassIndex(selection?: CompilerInvocation) {
  const snapshot = { backend: selection?.backend, onBackend: selection?.onBackend };
  let reason: CompilerReport['fallbackReason'];
  let parser: WasmParser | null | undefined;
  return (source: string) => {
    const js = () => { reportBackend(snapshot, { backend: 'v2', route: 'js', ...(reason && { fallbackReason: reason }) }); return undefined; };
    if (parser === null) return js();
    try {
      if (!parser) {
        const module = compilerModule(snapshot);
        if (!module) {
          parser = null;
          reason = snapshot.backend === 'v2' ? undefined : 'wasm-load';
          return js();
        }
        parser = new WasmParser(module);
      }
      const index = parser.index(source);
      parser.clear();
      reportBackend(snapshot, { backend: 'v3', route: 'rust-index' });
      return index;
    } catch {
      reason = parser ? 'wasm-session' : 'wasm-init';
      parser = null;
      return js();
    }
  };
}


export function singlePassCompiler(
  assembly: SessionAssembly, options?: LocalCompileOptions, selection?: CompilerInvocation,
): Compiler {
  const check = assembly.readOptions(options);
  if (!check.ok) {
    throw new CompilerConfigurationError(check.message, {
      code: check.key,
      ...(check.detail === undefined ? {} : { detail: check.detail }),
    });
  }
  const snapshot = options === undefined ? undefined : Object.freeze({ ...options });
  const services = { ...assembly.semantics, sourceIndex: singlePassIndex(selection) };
  const coverage = services.display ? STANDARD_CHECKS : MINIMAL_CHECKS;
  return {
    compile(source) {
      return toCompileResult(compileLocalCore(source, snapshot, check, services), coverage);
    },
  };
}
