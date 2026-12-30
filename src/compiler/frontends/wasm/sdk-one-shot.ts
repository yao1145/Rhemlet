import { standardAssembly } from '../../../assemblies/default-options';
import { LocalSemanticCache } from '../../core/semantics/semantic-cache';
import type { SinglePassDefaults, SinglePassPublication } from '../../core/session/compiler';
import { directCompiler, type DirectCompiler } from './direct';
import { directProfile } from './profile';
import { projectOneShot, publishOneShot, usesComponents } from './one-shot';
import { evaluateOneShot } from './one-shot-semantics';
import type { WasmParser } from './wasm';

const MAX_DEFAULT_DIRECT_CACHE = 4;
const defaults = new Map<string, DirectCompiler>();
const defaultDirect = (options: SinglePassDefaults) => {
  const key = options.componentConfigKey;
  let compiler = defaults.get(key);
  if (!compiler) {
    if (defaults.size >= MAX_DEFAULT_DIRECT_CACHE) defaults.delete(defaults.keys().next().value!);
    defaults.set(key, compiler = directCompiler(options, directProfile(options.schemaByName)));
  }
  return compiler;
};

export function compileSdkOneShot(
  parser: WasmParser, source: string, records: Uint32Array, options: SinglePassDefaults,
): SinglePassPublication | undefined {
  const direct = usesComponents(source, records) ? defaultDirect(options) : undefined;
  const candidate = projectOneShot(parser, source, records, direct, options.markdownBreaks, options.maxSyntaxNodes);
  if (!candidate) return;
  const product = publishOneShot(source, candidate, direct, options.componentConfigKey);
  if (product) return { publication: product.result, syntaxNodes: candidate.syntaxNodes, semantics: product.strategy === 'static' ? 'static' : 'evaluated' };
  const semantic = new LocalSemanticCache(standardAssembly.semantics.display);
  semantic.begin(options.componentConfigKey);
  const publication = evaluateOneShot(source, candidate.revision, options, candidate.cold, {
    semantic, publishDependencies: true,
    display: (value, block = true) => semantic.display(value, block),
    htmlFragment: standardAssembly.semantics.htmlFragment,
    plotMath: standardAssembly.semantics.plotMath,
  });
  return publication && { publication, syntaxNodes: candidate.syntaxNodes, semantics: 'evaluated' };
}
