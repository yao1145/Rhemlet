import { flatNumericControls } from './control-label-edit';
import { plainCompiledData } from '../publication/compiled-data';
import type { LocalCompileResult } from '../../../local/types';

type Success = Extract<LocalCompileResult, { ok: true }>;

export function isFlatControlSnapshot(result: LocalCompileResult): result is Success {
  return result.ok && result.diagnostics.length === 0 && !result.recoveries?.length && flatNumericControls(result);
}

/** Copy mutable parts of a certified flat control result for a standalone caller. */
export function publishFlatControls(result: Success): Success {
  const { document } = result;
  const { source, nodes, initialState, bindings, kernel, dependencies, ...metadata } = document;
  const mapRecord = <T, U>(record: Record<string, T>, fn: (v: T) => U) =>
    Object.fromEntries(Object.entries(record).map(([key, value]) => [key, fn(value)]));
  const copyKernel = kernel && (() => {
    const { bindingAttributes, ...rest } = kernel;
    return {
      ...plainCompiledData(rest),
      ...(bindingAttributes && { bindingAttributes: Object.freeze(mapRecord(bindingAttributes, a => ({ ...a }))) }),
    };
  })();
  return {
    ...result,
    diagnostics: [],
    document: {
      ...document,
      ...plainCompiledData(metadata),
      source,
      nodes: nodes.map(node => ({ ...node, attrs: { ...node.attrs }, range: { ...node.range }, ...(node.children && { children: [] }) })),
      initialState: { ...initialState },
      bindings: mapRecord(bindings, binding => ({ ...binding, nodeIds: binding.nodeIds.slice() })),
      ...(copyKernel && { kernel: copyKernel }),
    },
  };
}
