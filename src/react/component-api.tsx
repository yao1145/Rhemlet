import type { ComponentType, CSSProperties, ReactNode } from 'react';
import { optionValues, usesDynamicOptions } from '../local/evaluation/choice-values';
import { datasetName } from '../local/evaluation/expression/internal-names';
import { isTable, snapshot as tableSnapshot } from '../local/evaluation/structured';
import { nextConditionalSiblingIndex } from '../local/parsing/conditional-branches';
import type {
  Diagnostic, LocalNode, LocalRuntime, LocalSnapshot, LocalSubmissionFieldCheck,
  LocalSubmissionFieldsResult, LocalTable, LocalValue, SourceRange,
} from '../local/types';
import type { LocalRenderMode, LocalSourceTarget } from './rendering/render-types';
import type { LocalUrlPolicy } from './rendering/document/LocalDocumentView';
import type { LocalLocale } from './localization';
import { localComponentDigest } from '../sdk/manifest';
import { resolveLocalComponentProp } from '../sdk/props';
import type {
  LocalComponentDefinition, LocalComponentPropsOf, LocalComponentRequirement, LocalExtensionRequirements,
} from '../sdk/types';
import { createDetachedRuntimeServices, type LocalRuntimeServices } from '../runtime-services/runtime';
import { deriveSeed, localSourceDigest, normalizeStateKey, resolveComponentSeed } from '../runtime-services/identity';
import type { LocalComponentStateHandle } from '../runtime-services/component-state';
import type { LocalClock, LocalScheduler } from '../runtime-services/scheduler';
import { unavailableNetwork, type ComponentNetwork } from '../runtime-services/network';

/** A public component value. Arrays and tables are immutable snapshots. */
export type LocalComponentValue =
  | string | number | boolean | null | readonly string[] | readonly number[] | LocalTable;

/** @deprecated phase-one alias; scalar-only views can keep using it. */
export type LocalComponentPropValue = string | number | boolean | null;

export interface LocalComponentSetResult {
  readonly ok: boolean;
  readonly diagnostics: Diagnostic[];
}

export interface LocalComponentBindingHandle {
  get(): LocalComponentValue;
  set(next: LocalComponentValue): LocalComponentSetResult;
}

/** Normalized content projection handed to builtin and external components (no raw AST). */
export interface LocalComponentContent {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly form?: 'leaf' | 'inline' | 'container';
  readonly props: Readonly<Record<string, LocalComponentValue>>;
  readonly attrs: Readonly<Record<string, string>>;
  readonly value: LocalComponentValue;
  readonly text: string;
  readonly format?: string;
  readonly macroMathScope?: Readonly<Record<string, string>>;
  readonly visible: boolean;
  readonly children: readonly LocalComponentContent[];
  readonly range: Readonly<SourceRange>;
}

const CONTENT_NODE = Symbol('rhemlet.content-node');

export function readContentNode(content: LocalComponentContent): LocalNode {
  return (content as unknown as { [CONTENT_NODE]: LocalNode })[CONTENT_NODE];
}

function attachNode(content: LocalComponentContent, node: LocalNode): LocalComponentContent {
  Object.defineProperty(content, CONTENT_NODE, {
    value: node, enumerable: false, configurable: false, writable: false,
  });
  return Object.freeze(content);
}

export type LocalComponentTableCellKind = 'number' | 'string' | 'boolean' | 'null' | 'array' | 'empty' | 'error';

export interface LocalComponentTableCell {
  readonly text: string;
  readonly value: LocalValue | undefined;
  readonly kind: LocalComponentTableCellKind;
  readonly numeric: number | null;
  readonly error: string | null;
  readonly render: () => ReactNode;
}

export interface LocalComponentTableProjection {
  readonly header: readonly LocalComponentTableCell[];
  readonly headerText: readonly string[];
  readonly rows: readonly { readonly index: number; readonly cells: readonly LocalComponentTableCell[] }[];
}

export interface LocalComponentOption {
  readonly value: string;
  readonly content: LocalComponentContent;
  readonly label: string;
  render(): ReactNode;
}

export interface LocalComponentField { readonly describedBy?: string; readonly invalid: boolean; }
export interface LocalComponentHint {
  readonly id: string;
  readonly failed: boolean;
  readonly error: boolean;
  readonly message: string;
}

export interface LocalComponentRuntime {
  readonly identity: object;
  get(item: LocalComponentContent, slot?: string): LocalComponentValue;
  set(item: LocalComponentContent, next: LocalComponentValue, slot?: string): Diagnostic[];
  setMany(item: LocalComponentContent, values: Readonly<Record<string, LocalComponentValue>>): Diagnostic[];
  reset(item: LocalComponentContent): void;
  resetToken(item: LocalComponentContent): number;
  evaluate(expression: string): LocalComponentValue;
  snapshot(): LocalSnapshot;
  readSubmissionFields?(fields: readonly string[]): LocalSubmissionFieldsResult;
  registerSubmissionField?(item: LocalComponentContent, check: LocalSubmissionFieldCheck): () => void;
  validate(): Diagnostic[];
  text(template: string): string;
}

export interface LocalComponentChildrenApi {
  render(): ReactNode;
  inline(): ReactNode;
  text(): string;
  items(): readonly LocalComponentContent[];
  renderItems(items: readonly LocalComponentContent[], visible?: boolean): ReactNode;
  renderInlineItems(items: readonly LocalComponentContent[], visible?: boolean): ReactNode;
  textOf(items: readonly LocalComponentContent[]): string;
  options(): readonly LocalComponentOption[];
  table(): LocalComponentTableProjection | null;
  math(): readonly LocalComponentContent[];
}

export interface LocalComponentNavigationApi {
  targetId(to: string): string | undefined;
  anchorId(): string | undefined;
  allowed(to: string): boolean;
  jump(to: string): 'ok' | 'missing' | 'hidden';
}

export interface LocalComponentUrlApi {
  resolve(raw: string | undefined, kind: 'image' | 'link'): string | null;
  image(raw: string | undefined): string | null;
}

export interface LocalComponentLocaleApi {
  readonly locale: LocalLocale;
  t(en: string, zh: string): string;
  formatNumber(value: number): string;
}

export interface LocalRandomService {
  readonly seed: number;
  derive(label: string): number;
}

export interface LocalComponentServices {
  readonly random: LocalRandomService;
  readonly clock: LocalClock;
  readonly scheduler: LocalScheduler;
  readonly state: LocalComponentStateHandle;
  readonly network?: ComponentNetwork;
}

export interface LocalComponentContext {
  readonly props: Readonly<Record<string, LocalComponentValue>>;
  readonly authorStyle?: CSSProperties;
  readonly authorStyleText?: string;
  readonly dispatchAuthorAction?: (action: import('../local/runtime/author-script-protocol').AuthorAction) => boolean;
  readonly content: LocalComponentContent;
  readonly services: LocalComponentServices;
  readonly bindings: {
    readonly value: LocalComponentBindingHandle;
    readonly slots: Readonly<Record<string, LocalComponentBindingHandle>>;
    readonly isReadOnly: boolean;
    get(name?: string): LocalComponentValue;
    set(name: string, next: LocalComponentValue): LocalComponentSetResult;
    setMany(values: Readonly<Record<string, LocalComponentValue>>): LocalComponentSetResult;
  };
  readonly children: LocalComponentChildrenApi;
  readonly runtime: LocalComponentRuntime;
  readonly instance: LocalComponentInstance;
  readonly mode: LocalRenderMode;
  readonly visible: boolean;
  readonly disabled: boolean;
  readonly disabledInvalid: boolean;
  readonly resetToken: number;
  readonly validation: {
    fieldFor(item: LocalComponentContent): LocalComponentField;
    hintFor(item: LocalComponentContent): LocalComponentHint | null;
  };
  readonly source: { attributes(item?: LocalComponentContent): Record<string, string> };
  readonly navigation: LocalComponentNavigationApi;
  readonly url: LocalComponentUrlApi;
  readonly locale: LocalComponentLocaleApi;
  report(diagnostics: Diagnostic[]): void;
}

export interface LocalComponentInstance {
  readonly id: string;
  readonly componentId: string;
  readonly range: Readonly<SourceRange>;
}

export type LocalComponentRender = ComponentType<LocalComponentContext>;

export interface LocalReactComponentImplementation {
  render: LocalComponentRender;
  renderStatic?: LocalComponentRender;
}

export interface LocalReactComponent extends LocalReactComponentImplementation {
  readonly definition: LocalComponentDefinition;
  readonly digest: string;
}

export interface LocalReactPreset {
  readonly id: string;
  readonly version: string;
  readonly components: readonly LocalReactComponent[];
}

export interface LocalComponentAdapterEnvironment {
  readonly authorStyle?: LocalComponentContext['authorStyle'];
  readonly authorStyleText?: LocalComponentContext['authorStyleText'];
  readonly dispatchAuthorAction?: LocalComponentContext['dispatchAuthorAction'];
  readonly runtime: LocalRuntime;
  readonly network?: ComponentNetwork;
  readonly services?: LocalRuntimeServices;
  readonly mode: LocalRenderMode;
  readonly locale: LocalLocale;
  readonly visible: boolean;
  readonly disabled: boolean;
  readonly disabledInvalid: boolean;
  readonly resetToken: number;
  readonly definitionFor: (name: string) => LocalComponentDefinition | undefined;
  readonly validationFieldFor: (node: LocalNode) => LocalComponentField;
  readonly validationHintFor: (node: LocalNode) => LocalComponentHint | null;
  readonly sourceAttributes: (node: LocalNode, componentName?: string) => Record<string, string>;
  readonly renderChildren: (nodes: LocalNode[] | undefined, visible: boolean, block?: boolean) => ReactNode;
  readonly renderInline: (nodes: LocalNode[] | undefined, visible: boolean) => ReactNode;
  readonly renderToText: (nodes: LocalNode[] | undefined) => string;
  readonly report: (diagnostics: Diagnostic[]) => void;
  readonly positionOf?: (offset: number) => { line: number; column: number };
  readonly targetId: (to: string) => string | undefined;
  readonly anchorId: (node: LocalNode) => string | undefined;
  readonly jumpAllowed: (to: string) => boolean;
  readonly jumpTo: (target: string) => 'ok' | 'missing' | 'hidden';
  readonly urlPolicy?: LocalUrlPolicy;
  readonly imageResolver?: (url: string) => string | null;
}

/* -------------------------------------------------------- shared helpers */

const NUMBER_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const EMPTY_PROPS: Readonly<Record<string, LocalComponentValue>> = Object.freeze({});
const EMPTY_ATTRS: Readonly<Record<string, string>> = Object.freeze({});
const EMPTY_CONTENT: readonly LocalComponentContent[] = Object.freeze([]);
const DEFAULT_POSITION = { line: 1, column: 1 };

const errMsg = (error: unknown): string => error instanceof Error ? error.message : String(error);
const cannotCompute = (locale: LocalLocale): string => locale === 'zh' ? '无法计算' : 'Cannot compute';
const arrayError = (locale: LocalLocale): string => locale === 'zh'
  ? '数组需要先用 len 等函数转换' : 'Arrays must first be converted with a function such as len';

function makeDiagnostic(
  code: string, message: string, range: SourceRange, position = DEFAULT_POSITION,
  extra?: Partial<Diagnostic>,
): Diagnostic {
  return {
    code, message, severity: 'error',
    range: { start: range.start, end: range.end },
    line: position.line, column: position.column, ...extra,
  };
}

export function scalarText(value: LocalValue | LocalComponentValue): string | null {
  if (value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return null;
}

export function formatComponentNumber(value: number): string {
  if (!Number.isFinite(value)) return '—';
  if (Object.is(value, -0)) return '0';
  const magnitude = Math.abs(value);
  if (magnitude >= 1e12 || (magnitude > 0 && magnitude < 1e-4)) {
    return value.toExponential(3).replace(/(\.\d*?)0+e/, '$1e').replace(/\.e/, 'e');
  }
  return Number(value.toFixed(6)).toString();
}

/** Public values are immutable; kernel arrays are copied and tables are frozen snapshots. */
export function publicComponentValue(value: LocalValue | undefined): LocalComponentValue {
  if (isTable(value)) return tableSnapshot(value);
  if (Array.isArray(value)) return Object.freeze(value.slice()) as LocalComponentValue;
  return value === undefined || typeof value === 'object' ? null : value;
}

const kernelValue = (value: LocalComponentValue): LocalValue =>
  (Array.isArray(value) ? value.slice() : isTable(value) ? tableSnapshot(value) : value) as LocalValue;

export type LenientPropRead = { ok: true; value: LocalComponentValue } | { ok: false; error: unknown };

function readPropValue(
  definition: LocalComponentDefinition, name: string, raw: string | undefined,
  runtime: LocalRuntime, literal: boolean,
): LenientPropRead {
  try {
    return { ok: true, value: resolveLocalComponentProp(definition, name, raw, runtime, literal) };
  } catch (error) {
    return { ok: false, error };
  }
}

export interface LocalConditionalBranchRead {
  readonly condition: LenientPropRead;
  readonly selection: boolean | null;
}

const skippedCondition: LenientPropRead = Object.freeze({ ok: true, value: null });
const trueCondition: LenientPropRead = Object.freeze({ ok: true, value: true });
const falseCondition: LenientPropRead = Object.freeze({ ok: true, value: false });

export function isConditionalBranch(
  node: LocalNode | undefined, name: 'if' | 'else',
  definitionFor: LocalComponentAdapterEnvironment['definitionFor'],
): node is LocalNode {
  return node?.type === 'component' && node.name === name && definitionFor(name)?.id === `rhemlet/${name}`;
}

function readWhen(node: LocalNode, definition: LocalComponentDefinition, runtime: LocalRuntime): LenientPropRead {
  const literal = node.literalAttributes === true || node.macroLiteralAttrs?.includes('when') === true;
  const read = readPropValue(definition, 'when', node.attrs?.when, runtime, literal);
  if (!read.ok) return read;
  return read.value === true ? trueCondition : read.value === false ? falseCondition : read;
}

const EMPTY_BRANCH_READS: ReadonlyMap<LocalNode, () => LocalConditionalBranchRead> = new Map();

/** A sibling chain evaluates at most once, when its first decision is requested. */
export function conditionalBranchReads(
  nodes: readonly LocalNode[],
  definitionFor: LocalComponentAdapterEnvironment['definitionFor'],
  runtime: LocalRuntime,
): ReadonlyMap<LocalNode, () => LocalConditionalBranchRead> {
  if (nodes.length < 2) return EMPTY_BRANCH_READS;
  const ifDef = definitionFor('if');
  const elseDef = definitionFor('else');
  if (ifDef?.id !== 'rhemlet/if' || elseDef?.id !== 'rhemlet/else') return EMPTY_BRANCH_READS;
  let reads: Map<LocalNode, () => LocalConditionalBranchRead> | undefined;
  for (let index = 0; index < nodes.length; index += 1) {
    const first = nodes[index];
    if (!isConditionalBranch(first, 'if', definitionFor)) continue;
    let next = nextConditionalSiblingIndex(nodes, index);
    if (!isConditionalBranch(nodes[next], 'else', definitionFor)) continue;
    const branches = [first];
    while (isConditionalBranch(nodes[next], 'else', definitionFor)) {
      const branch = nodes[next];
      branches.push(branch);
      index = next;
      if (branch.attrs?.when === undefined) break;
      next = nextConditionalSiblingIndex(nodes, next);
    }
    let results: LocalConditionalBranchRead[] | undefined;
    const entries = reads ??= new Map();
    branches.forEach((branch, offset) => entries.set(branch, () => {
      if (!results) {
        let remaining = true;
        results = branches.map((item, position) => {
          if (!remaining) return { condition: skippedCondition, selection: false };
          if (position > 0 && item.attrs?.when === undefined) return { condition: skippedCondition, selection: true };
          const condition = readWhen(item, position === 0 ? ifDef : elseDef, runtime);
          const selection = condition.ok && typeof condition.value === 'boolean' ? condition.value : null;
          remaining = selection === false;
          return { condition, selection };
        });
      }
      return results[offset];
    }));
  }
  return reads ?? EMPTY_BRANCH_READS;
}

export interface PropFailureSink {
  readonly environment: LocalComponentAdapterEnvironment;
  readonly onFailure?: (diagnostic: Diagnostic) => void;
  readonly node: {
    readonly id: string;
    readonly name?: string;
    readonly range: SourceRange;
    readonly literalAttributes?: true;
    readonly macroLiteralAttrs?: readonly string[];
  };
}

interface PendingPropReport {
  diagnostics: Diagnostic[];
  scheduled: boolean;
  report: (diagnostics: Diagnostic[]) => void;
}

const runtimeIdentities = new WeakMap<LocalRuntime, object>();
const propFailureState = new WeakMap<object, Map<string, string>>();
const staticPropFailureState = new WeakMap<object, Map<string, string>>();
const pendingPropReports = new WeakMap<object, PendingPropReport>();
const MAX_PROP_FAILURE_ENTRIES = 4096;
const MAX_PENDING_PROP_DIAGNOSTICS = 512;

function runtimeIdentity(runtime: LocalRuntime): object {
  let identity = runtimeIdentities.get(runtime);
  if (!identity) runtimeIdentities.set(runtime, identity = Object.freeze({}));
  return identity;
}

/** Reset per-pass static diagnostic memory so independent renders still report. */
export function beginLocalComponentRender(runtime: LocalRuntime): void {
  staticPropFailureState.delete(runtimeIdentity(runtime));
}

function propFailureDiagnostic(sink: PropFailureSink, name: string, error: unknown): Diagnostic {
  const { environment, node } = sink;
  return makeDiagnostic(
    'local.component.prop',
    `Component <${node.name ?? node.id}> prop "${name}" is invalid: ${errMsg(error)}`,
    node.range,
    environment.positionOf?.(node.range.start),
  );
}

/** Report synchronously in SSR; batch into one microtask in browsers to avoid setState-during-render. */
function deliverPropDiagnostics(
  environment: LocalComponentAdapterEnvironment, identity: object, diagnostics: Diagnostic[],
): void {
  if (diagnostics.length === 0) return;
  if (typeof window === 'undefined') { environment.report(diagnostics); return; }
  let pending = pendingPropReports.get(identity);
  if (!pending) pendingPropReports.set(identity, pending = { diagnostics: [], scheduled: false, report: environment.report });
  pending.report = environment.report;
  for (const diagnostic of diagnostics) {
    if (pending.diagnostics.length >= MAX_PENDING_PROP_DIAGNOSTICS) break;
    pending.diagnostics.push(diagnostic);
  }
  if (pending.scheduled) return;
  pending.scheduled = true;
  const entry = pending;
  const flush = () => {
    entry.scheduled = false;
    const items = entry.diagnostics.splice(0);
    if (items.length > 0) entry.report(items);
  };
  if (typeof queueMicrotask === 'function') queueMicrotask(flush);
  else setTimeout(flush, 0);
}

export function resolveComponentProps(
  definition: LocalComponentDefinition | undefined,
  attrs: Readonly<Record<string, string>> | undefined,
  runtime: LocalRuntime,
  failure?: PropFailureSink,
  when?: LenientPropRead | (() => LenientPropRead),
): Record<string, LocalComponentValue> {
  if (!definition) return {};
  const attributes = attrs ?? {};
  const output: Record<string, LocalComponentValue> = {};
  const staticMode = failure?.environment.mode === 'static' && typeof window === 'undefined';
  const identity = failure ? runtimeIdentity(runtime) : null;
  let state: Map<string, string> | null = null;
  if (failure && identity) {
    const store = staticMode ? staticPropFailureState : propFailureState;
    state = store.get(identity) ?? null;
    if (!state) store.set(identity, state = new Map());
    else if (state.size > MAX_PROP_FAILURE_ENTRIES) state.clear();
  }
  const diagnostics: Diagnostic[] = [];
  for (const name of Object.keys(definition.props)) {
    const raw = Object.hasOwn(attributes, name) && typeof attributes[name] === 'string' ? attributes[name] : undefined;
    const stateKey = failure ? `${failure.node.id}\u0000${name}` : '';
    if (name === 'options' && usesDynamicOptions(definition) && raw !== undefined) {
      output[name] = dynamicOptionValues(definition, raw, runtime);
      state?.delete(stateKey);
      continue;
    }
    const condition = name === 'when' ? when : undefined;
    if (typeof condition === 'function') {
      let result: LenientPropRead | undefined;
      Object.defineProperty(output, name, {
        enumerable: true,
        get: () => { const read = result ??= condition(); return read.ok ? read.value : null; },
      });
      continue;
    }
    const literal = failure?.node.literalAttributes === true || failure?.node.macroLiteralAttrs?.includes(name) === true;
    const read = condition ?? readPropValue(definition, name, raw, runtime, literal);
    if (read.ok) {
      output[name] = read.value;
      state?.delete(stateKey);
      continue;
    }
    output[name] = null;
    if (!failure) continue;
    const diagnostic = propFailureDiagnostic(failure, name, read.error);
    if (failure.onFailure) { failure.onFailure(diagnostic); continue; }
    if (state) {
      const signature = `${raw ?? ''}\u0000${errMsg(read.error)}`;
      if (state.get(stateKey) === signature) continue;
      state.set(stateKey, signature);
    }
    diagnostics.push(diagnostic);
  }
  if (failure && identity) deliverPropDiagnostics(failure.environment, identity, diagnostics);
  return output;
}

/* --------------------------------------------------------------- adapter */

function readBindingSlots(
  definition: LocalComponentDefinition | undefined,
): Readonly<Record<string, { bind?: string; initial?: string }>> {
  return (definition as unknown as { bindings?: Readonly<Record<string, { bind?: string; initial?: string }>> })?.bindings ?? {};
}

function projectionFor(
  node: LocalNode, environment: LocalComponentAdapterEnvironment, visible: boolean,
  cache: Map<LocalNode, LocalComponentContent> | undefined,
  when?: LenientPropRead | (() => LenientPropRead),
  onPropFailure?: (diagnostic: Diagnostic) => void,
  onOptionLabelFailure?: (diagnostic: Diagnostic) => void,
): LocalComponentContent {
  const cached = cache?.get(node);
  if (cached) return cached;
  const isComponent = node.type === 'component' || node.type === 'hostComponent';
  const definition = isComponent ? environment.definitionFor(node.name ?? '') : undefined;
  const props = isComponent
    ? Object.freeze(resolveComponentProps(
      definition, node.attrs, environment.runtime,
      { environment, node, onFailure: onPropFailure },
      when ?? (isConditionalBranch(node, 'else', environment.definitionFor) ? skippedCondition : undefined),
    ))
    : EMPTY_PROPS;
  const childNodes = node.children;
  const childConditions = childNodes
    ? conditionalBranchReads(childNodes, environment.definitionFor, environment.runtime)
    : EMPTY_BRANCH_READS;
  const children = childNodes?.length ? childNodes.map(child => {
    const read = childConditions.get(child);
    const childWhen = read ? () => read().condition
      : isConditionalBranch(child, 'if', environment.definitionFor)
        ? () => readWhen(child, environment.definitionFor('if')!, environment.runtime)
        : undefined;
    return projectionFor(
      child, environment, visible, cache, childWhen, undefined,
      child.name === 'option' ? onPropFailure : onOptionLabelFailure,
    );
  }) : EMPTY_CONTENT;
  let value: LocalComponentValue = null;
  if (isComponent) {
    try { value = publicComponentValue(environment.runtime.get(node)); } catch { value = null; }
  } else if (node.type === 'interpolation') {
    try {
      value = publicComponentValue(environment.runtime.evaluate(node.value ?? ''));
    } catch (error) {
      onOptionLabelFailure?.(makeDiagnostic(
        'local.runtime.render', errMsg(error), node.range, environment.positionOf?.(node.range.start),
        { phase: 'runtime', recoverable: true },
      ));
    }
  }
  const format = node.lang !== undefined ? node.lang
    : node.type === 'math' || node.type === 'inlineMath' ? node.type : undefined;
  const content: LocalComponentContent = {
    id: node.id,
    kind: isComponent ? 'component' : node.type,
    name: isComponent ? (node.name ?? '') : '',
    ...(isComponent && definition ? { form: definition.form } : {}),
    props,
    attrs: Object.freeze({ ...(node.attrs ?? {}) }),
    value,
    text: typeof node.value === 'string' ? node.value : '',
    ...(node.macroMathScope ? { macroMathScope: node.macroMathScope } : {}),
    ...(format !== undefined ? { format } : {}),
    visible,
    children: Object.freeze(children),
    range: Object.freeze({ start: node.range.start, end: node.range.end }),
  };
  const attached = attachNode(content, node);
  cache?.set(node, attached);
  return attached;
}

const componentRuntimes = new WeakMap<LocalComponentRuntime, LocalRuntime>();
type ComponentReporter = (diagnostics: Diagnostic[]) => void;
const runtimeProjections = new WeakMap<LocalRuntime, WeakMap<ComponentReporter, Partial<Record<LocalRenderMode, LocalComponentRuntime>>>>();

/** Resolve a free reference for an expression evaluated in a generated row scope. */
export function readComponentExpressionDependency(runtime: LocalComponentRuntime, name: string): LocalValue {
  if (datasetName(name) !== undefined) {
    const dataset = componentRuntimes.get(runtime)?.document?.computations?.[name];
    if (dataset?.kind === 'const' && Array.isArray(dataset.value)) return dataset.value;
  }
  return (componentRuntimes.get(runtime) ?? runtime).evaluate(name) as LocalValue;
}

function contentRuntime(
  runtime: LocalRuntime, mode: LocalRenderMode, report: ComponentReporter,
): LocalComponentRuntime {
  let byReporter = runtimeProjections.get(runtime);
  if (!byReporter) runtimeProjections.set(runtime, byReporter = new WeakMap());
  let projections = byReporter.get(report);
  if (!projections) byReporter.set(report, projections = {});
  if (projections[mode]) return projections[mode]!;

  const readOnly = mode === 'static';
  const identity = runtimeIdentity(runtime);
  const failure = (item: LocalComponentContent, error: unknown): Diagnostic[] => [
    makeDiagnostic('local.extension.write', `Component <${item.name || item.id}> write failed: ${errMsg(error)}`, item.range),
  ];
  const runWrite = (item: LocalComponentContent, fn: () => Diagnostic[]): Diagnostic[] => {
    if (readOnly) return failure(item, new Error('Runtime is read-only in static mode.'));
    try {
      const diagnostics = fn();
      if (diagnostics.length > 0) report(diagnostics);
      return diagnostics;
    } catch (error) {
      return failure(item, error);
    }
  };
  const safe = <T,>(fn: () => T, fallback: T): T => { try { return fn(); } catch { return fallback; } };

  const projected: LocalComponentRuntime = Object.freeze<LocalComponentRuntime>({
    identity,
    get: (item, slot) => publicComponentValue(runtime.get(readContentNode(item), slot === 'value' ? undefined : slot)),
    set: (item, next, slot) => runWrite(item, () => runtime.set(readContentNode(item), kernelValue(next), slot === 'value' ? undefined : slot)),
    setMany: (item, values) => runWrite(item, () => {
      const copied: Record<string, LocalValue> = {};
      for (const [name, value] of Object.entries(values)) copied[name] = kernelValue(value);
      return runtime.setMany(readContentNode(item), copied);
    }),
    reset: (item) => { if (!readOnly) safe(() => runtime.reset(readContentNode(item)), undefined); },
    resetToken: (item) => safe(() => runtime.resetToken(readContentNode(item)), 0),
    evaluate: (expression) => publicComponentValue(runtime.evaluate(expression)),
    snapshot: () => safe(() => {
      const snapshot = runtime.snapshot();
      const state: Record<string, LocalValue> = {};
      for (const [name, value] of Object.entries(snapshot.state)) state[name] = publicComponentValue(value) as LocalValue;
      return { revision: snapshot.revision, state: Object.freeze(state) };
    }, { revision: 0, state: {} }),
    readSubmissionFields: (fields) => {
      const unavailable = { ok: false, field: fields[0] ?? '', reason: 'unavailable' } as const;
      return readOnly ? unavailable : safe(() => runtime.readSubmissionFields?.(fields) ?? unavailable, unavailable);
    },
    registerSubmissionField: (item, check) => readOnly ? () => {} : runtime.registerSubmissionField?.(readContentNode(item), check) ?? (() => {}),
    validate: () => safe(() => runtime.validate(), []),
    text: (template) => safe(() => runtime.text(template), ''),
  });
  componentRuntimes.set(projected, runtime);
  projections[mode] = projected;
  return projected;
}

function bindingHandle(
  runtime: LocalComponentRuntime, node: LocalComponentContent, slot: string, readOnly: boolean,
): LocalComponentBindingHandle {
  return Object.freeze({
    get: (): LocalComponentValue => { try { return runtime.get(node, slot); } catch { return null; } },
    set: (next: LocalComponentValue): LocalComponentSetResult => {
      if (readOnly) return { ok: false, diagnostics: [] };
      const diagnostics = runtime.set(node, next, slot);
      return { ok: diagnostics.length === 0, diagnostics };
    },
  });
}

const OPTION_SOURCE_EXPRESSION = /^\s*\{\{([\s\S]*)\}\}\s*$/;

function dynamicOptionValues(
  definition: LocalComponentDefinition | undefined, raw: string | undefined,
  runtime: Pick<LocalRuntime, 'evaluate'>,
): readonly string[] | null {
  if (!usesDynamicOptions(definition) || raw === undefined) return null;
  const match = OPTION_SOURCE_EXPRESSION.exec(raw);
  if (!match) return null;
  try {
    return optionValues(runtime.evaluate(match[1]));
  } catch {
    return null;
  }
}

function makeSyntheticContent(
  id: string, kind: string, name: string, attrs: Readonly<Record<string, string>>, text: string,
  visible: boolean, children: readonly LocalComponentContent[], range: Readonly<SourceRange>, node: LocalNode,
): LocalComponentContent {
  return attachNode({
    id, kind, name, props: EMPTY_PROPS, attrs, value: null, text, visible,
    children: Object.freeze(children), range,
  }, node);
}

function dynamicOption(
  content: LocalComponentContent, environment: LocalComponentAdapterEnvironment, label: string, index: number,
): LocalComponentOption {
  const id = `${content.id}:option:${index}`;
  const textId = `${id}:text`;
  const range = Object.freeze({ start: content.range.start, end: content.range.end });
  const textNode: LocalNode = { id: textId, type: 'text', value: label, range: { ...range } };
  const textContent = makeSyntheticContent(textId, 'text', '', EMPTY_ATTRS, label, content.visible, [], range, textNode);
  const node: LocalNode = { id, type: 'component', name: 'option', attrs: { value: label }, children: [textNode], range: { ...range } };
  const optionContent = makeSyntheticContent(
    id, 'component', 'option', Object.freeze({ value: label }), '', content.visible, [textContent], range, node,
  );
  return Object.freeze({
    value: label, content: optionContent, label,
    render: () => environment.renderInline(node.children, content.visible),
  });
}

function readOptions(
  content: LocalComponentContent, environment: LocalComponentAdapterEnvironment,
): LocalComponentOption[] {
  const definition = environment.definitionFor(content.name);
  if (usesDynamicOptions(definition) && content.attrs.options !== undefined) {
    return (dynamicOptionValues(definition, content.attrs.options, environment.runtime) ?? [])
      .map((value, index) => dynamicOption(content, environment, value, index));
  }
  const rule = definition?.rules?.find(item => item.kind === 'options-body');
  const childName = rule?.kind === 'options-body' ? rule.child : definition?.structure?.child ?? 'option';
  const valueAttribute = rule?.kind === 'options-body' ? rule.valueAttribute : definition?.structure?.valueAttribute ?? 'value';
  const options: LocalComponentOption[] = [];
  for (const child of content.children) {
    if (child.kind !== 'component' || child.name !== childName) continue;
    const node = readContentNode(child);
    const value = child.attrs[valueAttribute] ?? `option-${options.length + 1}`;
    const label = environment.renderToText(node.children) || child.attrs[valueAttribute] || '';
    options.push(Object.freeze({
      value, content: child, label,
      render: () => environment.renderInline(node.children, content.visible),
    }));
  }
  return options;
}

function tableCellNode(
  node: LocalNode, environment: LocalComponentAdapterEnvironment,
): LocalComponentTableCell {
  const { locale, runtime } = environment;
  const children = node.children ?? [];
  const significant = children.filter(child => !(child.type === 'text' && !(child.value ?? '').trim()));
  let value: LocalValue | undefined;
  let kind: LocalComponentTableCellKind = 'empty';
  let text = '';
  let numeric: number | null = null;
  let error: string | null = null;

  if (significant.length === 1 && significant[0].type === 'interpolation') {
    try {
      value = runtime.evaluate(significant[0].value ?? '');
      if (value === null) kind = 'null';
      else if (typeof value === 'string') { kind = 'string'; text = value; }
      else if (typeof value === 'boolean') { kind = 'boolean'; text = String(value); }
      else if (typeof value === 'number') {
        if (Number.isFinite(value)) { kind = 'number'; text = formatComponentNumber(value); numeric = value; }
        else { kind = 'error'; text = cannotCompute(locale); error = locale === 'zh' ? '结果不是有限数字' : 'Result is not a finite number'; }
      } else {
        kind = 'array'; text = scalarText(value) ?? ''; error = arrayError(locale);
      }
    } catch (cause) {
      kind = 'error'; text = cannotCompute(locale); error = errMsg(cause);
    }
  } else {
    let collected = '';
    let collectedError: string | null = null;
    const walk = (nodes: LocalNode[] | undefined): void => {
      for (const child of nodes ?? []) {
        if (child.type === 'interpolation') {
          try {
            const scalar = scalarText(runtime.evaluate(child.value ?? ''));
            if (scalar === null) collectedError ??= arrayError(locale);
            else collected += scalar;
          } catch (cause) {
            collectedError ??= errMsg(cause);
            collected += cannotCompute(locale);
          }
        } else if (child.type === 'text' || child.type === 'inlineCode' || child.type === 'code' || child.type === 'inlineMath' || child.type === 'math') {
          collected += child.value ?? '';
        } else if (child.type === 'image') {
          collected += child.alt ?? '';
        } else if (child.children?.length) {
          walk(child.children);
        } else if (child.value) {
          collected += child.value;
        }
      }
    };
    walk(children);
    const trimmed = collected.trim();
    const parsed = significant.length > 0 && significant.every(child => child.type === 'text') && NUMBER_TEXT.test(trimmed)
      ? Number(trimmed) : NaN;
    if (Number.isFinite(parsed)) {
      kind = 'number'; text = collected; numeric = parsed; value = parsed;
    } else if (collectedError) {
      kind = 'error'; text = cannotCompute(locale); error = collectedError;
    } else {
      kind = trimmed === '' ? 'empty' : 'string'; text = collected; value = collected;
    }
  }
  return Object.freeze({ text, value, kind, numeric, error, render: () => environment.renderInline(children, true) });
}

function buildTableProjection(
  content: LocalComponentContent, environment: LocalComponentAdapterEnvironment,
): LocalComponentTableProjection | null {
  const table = content.children.find(child => child.kind === 'table');
  if (!table) return null;
  const rows = (readContentNode(table).children ?? []).filter(child => child.type === 'tableRow');
  if (rows.length === 0) return null;
  const projectRow = (row: LocalNode) => Object.freeze((row.children ?? []).map(cell => tableCellNode(cell, environment)));
  const header = projectRow(rows[0]);
  return Object.freeze({
    header,
    headerText: Object.freeze(header.map(cell => cell.error ? cannotCompute(environment.locale) : cell.text)),
    rows: Object.freeze(rows.slice(1).map((row, index) => Object.freeze({ index, cells: projectRow(row) }))),
  });
}

function componentStateKeyFrom(
  props: Readonly<Record<string, LocalComponentValue>>, attrs: Readonly<Record<string, string>>,
): string | undefined {
  const declared = props['state-key'];
  return normalizeStateKey(typeof declared === 'string' ? declared : attrs['state-key']);
}

const detachedServices = new WeakMap<LocalRuntime, LocalRuntimeServices>();

function runtimeServicesFor(runtime: LocalRuntime): LocalRuntimeServices {
  if (runtime.services !== undefined) return runtime.services;
  let services = detachedServices.get(runtime);
  if (services === undefined) {
    let source = '';
    try { source = runtime.document.source; } catch { /* detached */ }
    services = createDetachedRuntimeServices({ sourceDigest: localSourceDigest(source) });
    detachedServices.set(runtime, services);
  }
  return services;
}

const EMPTY_VALUE_HANDLE: LocalComponentBindingHandle = Object.freeze({
  get: (): LocalComponentValue => null,
  set: (): LocalComponentSetResult => ({ ok: false, diagnostics: [] }),
});

/** Build the public context for one component node. */
export function createLocalComponentContext(
  node: LocalNode, environment: LocalComponentAdapterEnvironment,
  condition?: LenientPropRead, onPropFailure?: (diagnostic: Diagnostic) => void,
): LocalComponentContext {
  const definition = environment.definitionFor(node.name ?? '');
  const cache = node.children?.length ? new Map<LocalNode, LocalComponentContent>() : undefined;
  const content = projectionFor(node, environment, environment.visible, cache, condition, onPropFailure);
  const runtime = contentRuntime(environment.runtime, environment.mode, environment.report);
  const runtimeServices = environment.services ?? runtimeServicesFor(environment.runtime);
  const componentId = definition?.id ?? node.name ?? node.type;
  const stateKey = componentStateKeyFrom(content.props, content.attrs);
  let stateHandle: LocalComponentStateHandle | null = null;
  const explicitSeed = typeof content.props.seed === 'number' && Number.isFinite(content.props.seed) ? content.props.seed : undefined;
  const seed = resolveComponentSeed({
    explicitSeed, documentSeed: runtimeServices.randomSeed, componentId, nodeId: node.id, stateKey,
  });
  const readOnly = environment.mode === 'static';
  const handles: Record<string, LocalComponentBindingHandle> = {};
  for (const slot of Object.keys(readBindingSlots(definition))) {
    handles[slot] = bindingHandle(runtime, content, slot, readOnly);
  }
  const nodesOf = (items: readonly LocalComponentContent[]) => items.map(readContentNode);
  const url: LocalComponentUrlApi = Object.freeze<LocalComponentUrlApi>({
    resolve(raw, kind) {
      const trimmed = raw?.trim();
      if (!trimmed) return null;
      const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed.replace(/[\u0000- ]+/g, ''));
      if (scheme) {
        const s = scheme[1].toLowerCase();
        const allowed = s === 'http' || s === 'https' || (kind === 'link' && (s === 'mailto' || s === 'tel'));
        if (!allowed) return null;
      }
      if (!environment.urlPolicy) return kind === 'image' ? null : trimmed;
      try { return environment.urlPolicy(trimmed, kind) ? trimmed : null; } catch { return null; }
    },
    image(raw) {
      const accepted = url.resolve(raw, 'image');
      if (!accepted || !environment.imageResolver) return accepted;
      try {
        const mapped = environment.imageResolver(accepted);
        return typeof mapped === 'string' && mapped.trim() !== '' ? mapped : null;
      } catch {
        return null;
      }
    },
  });

  return Object.freeze<LocalComponentContext>({
    props: content.props,
    authorStyle: environment.authorStyle,
    authorStyleText: environment.authorStyleText,
    dispatchAuthorAction: environment.dispatchAuthorAction,
    content,
    services: Object.freeze<LocalComponentContext['services']>({
      network: readOnly ? unavailableNetwork : environment.network ?? environment.runtime.network ?? unavailableNetwork,
      random: Object.freeze({ seed, derive: (label: string) => deriveSeed(seed, label) }),
      clock: runtimeServices.clock,
      scheduler: runtimeServices.scheduler,
      get state(): LocalComponentStateHandle {
        return stateHandle ??= runtimeServices.state.handle({
          nodeId: node.id, component: componentId, componentVersion: definition?.version ?? '0.0.0', stateKey, stateVersion: 0,
        });
      },
    }),
    bindings: Object.freeze<LocalComponentContext['bindings']>({
      value: handles.value ?? EMPTY_VALUE_HANDLE,
      slots: Object.freeze(handles),
      isReadOnly: readOnly,
      get: (name = 'value') => handles[name]?.get() ?? null,
      set: (name, next) => handles[name]?.set(next) ?? {
        ok: false,
        diagnostics: [makeDiagnostic('local.extension.binding',
          `Component <${content.name || content.id}> has no binding slot "${name}".`, content.range)],
      },
      setMany: (values) => {
        if (readOnly) return { ok: false, diagnostics: [] };
        const diagnostics = runtime.setMany(content, values);
        return { ok: diagnostics.length === 0, diagnostics };
      },
    }),
    children: Object.freeze<LocalComponentContext['children']>({
      render: () => environment.renderChildren(node.children, environment.visible),
      inline: () => environment.renderInline(node.children, environment.visible),
      text: () => environment.renderToText(node.children),
      items: () => content.children,
      renderItems: (items, visible) => environment.renderChildren(nodesOf(items), visible ?? environment.visible),
      renderInlineItems: (items, visible) => environment.renderInline(nodesOf(items), visible ?? environment.visible),
      textOf: (items) => environment.renderToText(nodesOf(items)),
      options: () => readOptions(content, environment),
      table: () => buildTableProjection(content, environment),
      math: () => content.children.filter(child => child.kind === 'math' || child.kind === 'inlineMath'),
    }),
    runtime,
    instance: Object.freeze({
      id: node.id,
      componentId: definition?.id ?? node.name ?? '',
      range: Object.freeze({ start: node.range.start, end: node.range.end }),
    }),
    mode: environment.mode,
    visible: environment.visible,
    disabled: environment.disabled,
    disabledInvalid: environment.disabledInvalid,
    resetToken: environment.resetToken,
    validation: Object.freeze<LocalComponentContext['validation']>({
      fieldFor: (item) => environment.validationFieldFor(readContentNode(item)),
      hintFor: (item) => environment.validationHintFor(readContentNode(item)),
    }),
    source: Object.freeze<LocalComponentContext['source']>({
      attributes: (item) => environment.sourceAttributes(item ? readContentNode(item) : node, node.name),
    }),
    navigation: Object.freeze<LocalComponentContext['navigation']>({
      targetId: (to) => environment.targetId(to),
      anchorId: () => environment.anchorId(node),
      allowed: (to) => environment.jumpAllowed(to),
      jump: (to) => {
        const target = environment.targetId(to);
        return target === undefined ? 'missing' : environment.jumpTo(target);
      },
    }),
    url,
    locale: Object.freeze<LocalComponentContext['locale']>({
      locale: environment.locale,
      t: (en, zh) => (environment.locale === 'zh' ? zh : en),
      formatNumber: formatComponentNumber,
    }),
    report: environment.report,
  });
}

/* ------------------------------------------------- component definitions */

const CAPABILITY_KEYS = ['interactive', 'static', 'ssr', 'offline'] as const;
type LocalComponentCapabilities = Partial<Record<(typeof CAPABILITY_KEYS)[number], boolean>>;

function readCapabilities(definition: Partial<LocalComponentDefinition>): LocalComponentCapabilities | undefined {
  const raw = (definition as { capabilities?: unknown }).capabilities;
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('Component capabilities must be an object.');
  }
  const capabilities: LocalComponentCapabilities = {};
  for (const key of CAPABILITY_KEYS) {
    const value = (raw as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') throw new TypeError(`Component capability "${key}" must be a boolean.`);
    capabilities[key] = value;
  }
  return capabilities;
}

function assertSupportedCapabilities(
  definition: Partial<LocalComponentDefinition>,
  capabilities: LocalComponentCapabilities | undefined,
  implementation: LocalReactComponentImplementation,
): void {
  if (!capabilities) return;
  if (typeof implementation.render !== 'function') throw new TypeError('defineReactComponent requires a render function.');
  if (implementation.renderStatic !== undefined && typeof implementation.renderStatic !== 'function') {
    throw new TypeError('defineReactComponent renderStatic must be a function.');
  }
  const id = definition.id ?? '';
  if (capabilities.static === false && capabilities.ssr === true) {
    throw new TypeError(`Component "${id}" declares SSR without static rendering.`);
  }
  if (capabilities.static === false && capabilities.offline === true) {
    throw new TypeError(`Component "${id}" declares offline output without a static implementation.`);
  }
  if (capabilities.interactive === false && capabilities.offline === true && capabilities.static !== true) {
    throw new TypeError(`Component "${id}" declares offline output without any renderable implementation.`);
  }
}

export function requireDefinition(definition: unknown): LocalComponentDefinition {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    throw new TypeError('defineReactComponent requires a component definition object.');
  }
  return definition as LocalComponentDefinition;
}

/** Bind a React implementation to a validated manifest, capturing its digest. */
export function defineReactComponent<const D extends LocalComponentDefinition>(
  definition: D,
  implementation: {
    render: ComponentType<LocalComponentContext & { readonly props: LocalComponentPropsOf<D> }>;
    renderStatic?: ComponentType<LocalComponentContext & { readonly props: LocalComponentPropsOf<D> }>;
  },
): LocalReactComponent;
export function defineReactComponent(
  definition: LocalComponentDefinition, implementation: LocalReactComponentImplementation,
): LocalReactComponent;
export function defineReactComponent(definition: LocalComponentDefinition, supplied: unknown): LocalReactComponent {
  const manifest = requireDefinition(definition);
  const implementation = supplied as LocalReactComponentImplementation;
  if (!implementation || typeof implementation !== 'object') {
    throw new TypeError('defineReactComponent requires an implementation object.');
  }
  assertSupportedCapabilities(manifest, readCapabilities(manifest), implementation);
  let digest: string;
  try {
    digest = localComponentDigest(manifest);
  } catch (error) {
    throw new TypeError(`Cannot bind a React implementation to component "${manifest.id}": ${errMsg(error)}`);
  }
  return Object.freeze({
    definition: manifest, digest, render: implementation.render,
    ...(implementation.renderStatic === undefined ? {} : { renderStatic: implementation.renderStatic }),
  });
}

export interface LocalExtensionRequirementsLike extends LocalExtensionRequirements {}
export type { LocalComponentDefinition, LocalComponentRequirement, LocalSourceTarget };
