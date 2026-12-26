import { publishDependencyIndex } from '../../contracts/dependency-index';
import type { LocalDocument, LocalNode, LocalRuntime } from '../types';
import { localKey } from '../types';
import { MAX_LOCAL_STRING_LENGTH } from '../../contracts/limits';
import { compileExpression, templateDependencies } from '../evaluation/expression/compile';
import { isMacroArgument, MACRO_SYMBOL_PREFIX } from '../evaluation/expression/internal-names';
import { compileLatex } from '../evaluation/math/latex';
import { kernelRules, type KernelComponentSchema, type KernelRule } from '../../contracts/component-kernel';
import { kernelDocumentMetadata } from '../configuration/kernel-value-rules';
import { walkLocalNodes } from '../source/source-context';
import type { LocalComponentDefinition } from '../../sdk/types';

interface DependencySemanticReaders {
  expression(source: string): ReturnType<typeof compileExpression>;
  latex(source: string): ReturnType<typeof compileLatex>;
}

/** Binding keys a subtree reads; `null` marks statically undecidable reads. */
export type NodeDependencies = readonly string[] | null;
export type DependencyIndex = ReadonlyMap<string, NodeDependencies>;
export const EMPTY_DEPENDENCY_INDEX: DependencyIndex = new Map();

const NO_DEPENDENCIES: readonly string[] = Object.freeze([]);
const dependencyIndexCache = new WeakMap<LocalDocument, {
  readonly definitions: readonly LocalComponentDefinition[] | undefined;
  readonly index: DependencyIndex;
}>();
const subtreeResetCache = new WeakMap<LocalRuntime, {
  revision: number;
  tokens: ReadonlyMap<string, number>;
}>();

/** Sum descendant reset tokens per node so memo boundaries observe nested resets. */
export function collectSubtreeResetTokens(runtime: LocalRuntime): ReadonlyMap<string, number> {
  const revision = runtime.snapshot().revision;
  const cached = subtreeResetCache.get(runtime);
  if (cached?.revision === revision) return cached.tokens;
  const tokens = new Map<string, number>();
  const values = new WeakMap<LocalNode, number>();
  for (const node of walkLocalNodes(runtime.document.nodes, true)) {
    let token = runtime.resetToken(node);
    for (const child of node.children ?? []) token += values.get(child)!;
    tokens.set(node.id, token);
    values.set(node, token);
  }
  subtreeResetCache.set(runtime, { revision, tokens });
  return tokens;
}

function addAll(target: Set<string>, values: readonly string[]): void {
  for (const value of values) target.add(value);
}

function unionDependencies(target: Set<string> | undefined, source: readonly string[]): Set<string> | undefined {
  if (!source.length) return target;
  const union = target ?? new Set<string>();
  addAll(union, source);
  return union;
}

/** Collect union of binding keys read by each node and its descendants. */
export function collectNodeDependencies(
  document: LocalDocument,
  installed?: readonly LocalComponentDefinition[],
  semantic?: DependencySemanticReaders,
): DependencyIndex {
  const cached = dependencyIndexCache.get(document);
  if (cached !== undefined && cached.definitions === installed) return cached.index;
  const persisted = document.dependencies;
  const index = new Map<string, NodeDependencies>(persisted === undefined ? undefined : Object.entries(persisted));
  if (persisted === undefined) {
    walkNodeDependencies(document, installed, semantic, (id, deps) => index.set(id, deps));
  }
  dependencyIndexCache.set(document, { definitions: installed, index });
  return index;
}

function walkNodeDependencies(
  document: LocalDocument,
  installed: readonly LocalComponentDefinition[] | undefined,
  semantic: DependencySemanticReaders | undefined,
  emit: (id: string, dependencies: NodeDependencies) => void,
  checkpoint?: { postorder: readonly LocalNode[]; record: Record<string, NodeDependencies> },
): void {
  const readExpression = semantic === undefined ? compileExpression : semantic.expression.bind(semantic);
  const readLatex = semantic === undefined ? compileLatex : semantic.latex.bind(semantic);
  const definitions = installed ?? (Array.isArray(document.componentDefinitions) ? document.componentDefinitions : []);
  const kernelMetadata = kernelDocumentMetadata(document);
  const bindingByNode = new Map<string, string[]>();
  const nodesWithBinding = new Set<string>();
  for (const [key, binding] of Object.entries(document.bindings)) {
    for (const id of binding.nodeIds) nodesWithBinding.add(id);
    if (key.startsWith('@') && !key.startsWith(MACRO_SYMBOL_PREFIX)) continue;
    for (const id of binding.nodeIds) {
      const list = bindingByNode.get(id) ?? [];
      list.push(key);
      bindingByNode.set(id, list);
    }
  }
  const selfRead = (node: LocalNode): string[] => bindingByNode.get(node.id) ?? [localKey(node)];
  const addSlots = (target: Set<string> | undefined, node: LocalNode): Set<string> | undefined => {
    const slots = document.bindingSlots?.[node.id];
    if (slots === undefined) return target;
    target ??= new Set<string>();
    target.add(localKey(node));
    for (const key of Object.values(slots)) target.add(key);
    return target;
  };

  // A checkpoint publishes unique node ids in postorder, so no second WeakMap is needed.
  const values = checkpoint ? undefined : new WeakMap<LocalNode, NodeDependencies>();
  for (const node of checkpoint?.postorder ?? walkLocalNodes(document.nodes, true)) {
    if (!node.children?.length && node.attrs === undefined && node.name === undefined
      && node.type !== 'interpolation' && node.type !== 'math') {
      emit(node.id, NO_DEPENDENCIES);
      values?.set(node, NO_DEPENDENCIES);
      continue;
    }
    let dependencies: Set<string> | undefined;
    let undecidable = false;

    if (node.attrs !== undefined && !node.literalAttributes) {
      for (const name in node.attrs) {
        if (!Object.hasOwn(node.attrs, name) || node.macroLiteralAttrs?.includes(name)) continue;
        const value = node.attrs[name];
        if (typeof value === 'string' && value.length <= MAX_LOCAL_STRING_LENGTH && !value.includes('{{')) continue;
        try {
          dependencies = unionDependencies(dependencies, templateDependencies(value, readExpression));
        } catch {
          undecidable = true;
          break;
        }
      }
    }

    if (!undecidable) {
      if (node.type === 'interpolation') {
        try { dependencies = unionDependencies(dependencies, readExpression(node.value ?? '').dependencies); }
        catch { undecidable = true; }
      } else if (node.type === 'math') {
        try {
          const reads = readLatex(node.value ?? '').dependencies;
          dependencies = unionDependencies(dependencies, reads.map(name => node.macroMathScope?.[name] ?? name));
        } catch { undecidable = true; }
      } else if (node.name !== undefined) {
        let selfRule: { mode: 'always' | 'attribute'; attribute?: string } | undefined;
        let inlineMath = false;
        let fallbackSelf = false;
        if (kernelMetadata) {
          const rules = kernelMetadata.dependencyRules?.[node.id];
          selfRule = rules?.selfBinding;
          inlineMath = Boolean(rules?.inlineMathReads);
          fallbackSelf = !rules;
        } else {
          const definition = definitions.find(item => item.name === node.name);
          const rules = definition ? kernelRules(definition as unknown as KernelComponentSchema) : [];
          selfRule = rules.find((r): r is Extract<KernelRule, { kind: 'self-binding-read' }> => r.kind === 'self-binding-read');
          inlineMath = rules.some(r => r.kind === 'inline-math-reads');
          fallbackSelf = !selfRule && !inlineMath;
        }
        if (selfRule) {
          const present = selfRule.mode === 'always'
            || (selfRule.attribute !== undefined && (node.attrs?.[selfRule.attribute] ?? '').trim() !== '');
          if (present) dependencies = unionDependencies(dependencies, selfRead(node));
        } else if (fallbackSelf) {
          if (kernelMetadata && document.bindingSlots?.[node.id] !== undefined) {
            (dependencies ??= new Set<string>()).add(localKey(node));
          }
          if (nodesWithBinding.has(node.id)) dependencies = unionDependencies(dependencies, selfRead(node));
        }
        if (inlineMath) {
          for (const child of node.children ?? []) {
            if (child.type !== 'inlineMath') continue;
            const source = (child.value ?? '').trim();
            if (!/^y\s*=/u.test(source)) continue;
            try { dependencies = unionDependencies(dependencies, readLatex(source).dependencies); }
            catch { /* Renderer shows the same formula failure without state. */ }
          }
        }
        if (!kernelMetadata || fallbackSelf) dependencies = addSlots(dependencies, node);
      }
    }

    let descendantUndecidable = false;
    for (const child of node.children ?? []) {
      const childDependencies = checkpoint ? checkpoint.record[child.id] : values!.get(child)!;
      if (childDependencies === null) descendantUndecidable = true;
      else dependencies = unionDependencies(dependencies, childDependencies);
    }

    let entry: NodeDependencies = null;
    if (!undecidable && !descendantUndecidable) {
      if (dependencies === undefined) entry = NO_DEPENDENCIES;
      else {
        const names: string[] = [];
        for (const key of dependencies) {
          if (isMacroArgument(key)) addAll(dependencies, document.computations?.[key]?.dependencies ?? NO_DEPENDENCIES);
          else names.push(key);
        }
        entry = names;
      }
    }
    emit(node.id, entry);
    values?.set(node, entry);
  }
}

/** Persist the dependency index as plain frozen data on a compiled document. */
export function attachNodeDependencies(
  document: LocalDocument,
  installed?: readonly LocalComponentDefinition[],
  semantic?: DependencySemanticReaders,
  syntaxPostorder?: readonly LocalNode[],
  publishPlain = false,
): void {
  if (document.dependencies !== undefined) return;
  const record: Record<string, NodeDependencies> = Object.create(null);
  const write = (id: string, deps: NodeDependencies): void => {
    record[id] = deps === null ? null : deps.length === 0 ? NO_DEPENDENCIES : Object.freeze(deps);
  };
  const cached = dependencyIndexCache.get(document);
  if (cached !== undefined && cached.definitions === installed) {
    for (const [id, deps] of cached.index) write(id, deps?.length ? [...deps] : deps);
  } else {
    walkNodeDependencies(document, installed, semantic, write, syntaxPostorder && { postorder: syntaxPostorder, record });
  }
  document.dependencies = syntaxPostorder || publishPlain ? publishDependencyIndex(record) : Object.freeze(record);
}
