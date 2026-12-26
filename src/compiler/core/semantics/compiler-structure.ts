import type { LocalBinding, LocalDiagnosticRelatedRange, LocalNode, LocalValue } from '../../../local/types';
import {
  kernelProjectionForFamily, kernelRule, kernelRules, kernelSlotBindings, kernelSlotRelations,
  kernelStructure, kernelUsesLegacyDiagnostics, kernelValueBinding,
  type KernelRule, type KernelStructure, type NormalizedComponent,
} from '../../../contracts/component-kernel';
import { kernelValueRules, type KernelValueRule } from '../../../local/configuration/kernel-value-rules';
import {
  LOCAL_EXTENSIONS_PROTOCOL, type LocalComponentDefinition,
  type LocalComponentRequirement, type LocalExtensionRequirements,
} from '../../../sdk/types';
import type { LocalDiagnosticDetails } from '../../../local/configuration/diagnostics';
import {
  hasComponent, meaningful, numberValue, parseNumberText,
  singleFullInterpolation, staticAttributeString, suggestName,
} from './compiler-values';
import { MAX_LOCAL_ARRAY_LENGTH, MAX_LOCAL_DATA_TABLE_COLUMNS } from '../../../contracts/limits';
import { walkLocalNodes } from '../../../local/source/source-context';
import { conditionalBranchIssue } from '../../../local/parsing/conditional-branches';
import { usesDynamicOptions, usesGeneratedChart } from '../../../local/evaluation/choice-values';
import { reportWarning, semanticBodyKey, semanticTask, type CompileState } from './compiler-services';
import { localComponentRequirement } from '../../../sdk/manifest';

export interface AttrState {
  raw: string;
  value?: LocalValue;
  dynamic: boolean;
  expression?: string;
  offset: number;
  expressionOffset?: number;
}
export type AttrMap = Record<string, AttrState>;
export interface Entry {
  node: LocalNode;
  name: string;
  kernel: NormalizedComponent;
  definition?: LocalComponentDefinition;
  legacy: boolean;
  parent: Entry | null;
}
export interface ChecklistInfo {
  ids: string[];
  checked: string[];
}
export type ReportDiagnostic = (
  code: string, message: string | LocalDiagnosticDetails, start: number, end?: number,
  details?: LocalDiagnosticDetails, relatedRanges?: readonly LocalDiagnosticRelatedRange[], bindingNodeId?: string,
) => void;
export interface StructureState {
  readonly schemaByName: ReadonlyMap<string, NormalizedComponent>;
  readonly report: ReportDiagnostic;
  readonly attrs: Map<string, AttrMap>;
  readonly options: Map<string, string[]>;
  readonly tabs: Map<string, string[]>;
  readonly steps: Map<string, string[]>;
  readonly selections: Map<string, string[]>;
  readonly diagramNodes: Map<string, string[]>;
  readonly checklists: Map<string, ChecklistInfo>;
  readonly tables: Map<string, LocalNode>;
}

type ChildComponent = LocalNode & { name: string };
type DependencyRuleMeta = { selfBinding?: { mode: 'always' | 'attribute'; attribute?: string }; inlineMathReads?: boolean };

const PROJECTION_KEY = { options: 'options', tabs: 'tabs', steps: 'steps', 'diagram-nodes': 'diagramNodes' } as const;
const KERNEL_INLINE_TYPES = new Set([
  'text', 'emphasis', 'strong', 'delete', 'underline', 'mark', 'link', 'image',
  'inlineCode', 'inlineMath', 'interpolation', 'break', 'comment', 'fallback', 'footnoteReference',
]);

const isCompNode = (node: LocalNode): boolean => node.type === 'component' || node.type === 'hostComponent';
const isInlineBody = (node: LocalNode): boolean =>
  KERNEL_INLINE_TYPES.has(node.type) && (node.children ?? []).every(isInlineBody);
const structureItems = (s: KernelStructure): readonly string[] => s.children ?? s.items ?? (s.child ? [s.child] : []);
const structureMin = (s: KernelStructure): number => s.min ?? s.minItems ?? 0;
const structureMax = (s: KernelStructure): number | undefined => s.max ?? s.maxItems ?? s.maxItemsCount;
const attrStr = (attrs: AttrMap | undefined, key?: string): string =>
  key && typeof attrs?.[key]?.value === 'string' ? attrs[key].value : '';
const capArray = (limit?: number) => Math.min(limit ?? MAX_LOCAL_ARRAY_LENGTH, MAX_LOCAL_ARRAY_LENGTH);

const reportNode = (
  state: StructureState, node: LocalNode, code: string,
  message: string | LocalDiagnosticDetails, details?: LocalDiagnosticDetails,
) => state.report(code, message, node.range.start, node.range.end, details);

const reportKey = (
  state: StructureState, node: LocalNode, code: string, key: string, params?: Record<string, string | number>,
) => reportNode(state, node, code, params ? { key, params } : { key });

const componentChildren = (entry: Entry, state: StructureState): ChildComponent[] =>
  (entry.node.children ?? []).filter(
    (node): node is ChildComponent => isCompNode(node) && !!node.name && state.schemaByName.has(node.name),
  );

function checkAllowedChildren(
  entry: Entry, state: StructureState, children: readonly ChildComponent[], allowed: readonly string[],
  onlyKey: string, params?: Record<string, string | number>, allowAnyRegistered = false,
): void {
  for (const child of children) {
    if (!allowed.includes(child.name)) reportKey(state, child, 'local.structure.children', onlyKey, params);
  }
  const hasDisallowed = meaningful(entry.node.children).some((kid) => !(
    isCompNode(kid) && !!kid.name && (allowAnyRegistered ? state.schemaByName.has(kid.name) : allowed.includes(kid.name))
  ));
  if (hasDisallowed) reportKey(state, entry.node, 'local.structure.children', onlyKey, params);
}

export function projectionMap(
  state: StructureState, kind: 'options' | 'tabs' | 'steps' | 'diagram-nodes',
): Map<string, string[]> {
  return state[PROJECTION_KEY[kind]];
}

function parentDeclaresChild(parent: Entry, childName: string): boolean {
  return structureItems(kernelStructure(parent.kernel)).includes(childName)
    || kernelRules(parent.kernel).some((rule) =>
      rule.kind === 'only-children' ? rule.children.includes(childName)
        : rule.kind === 'diagram-body' ? rule.node === childName || rule.edge === childName
        : (rule.kind === 'options-body' || rule.kind === 'value-sequence' || rule.kind === 'data-table' || rule.kind === 'quiz-body')
          && rule.child === childName,
    );
}

function reportInlineBody(entry: Entry, kids: LocalNode[], state: StructureState, strict: boolean): void {
  if (strict) {
    const body = kids.length === 1 && kids[0].type === 'paragraph' ? kids[0].children ?? [] : kids;
    if (!body.every(isInlineBody)) reportKey(state, entry.node, 'local.structure.children', 'local.structure.inline-only', { name: entry.name });
  }
  for (const child of kids) {
    if (hasComponent(child)) reportKey(state, child, 'local.structure.children', 'local.structure.no-nested-components', { name: entry.name });
  }
}

function reportNoComponents(entry: Entry, state: StructureState): void {
  const walk = (nodes: LocalNode[]) => {
    for (const node of nodes) {
      if (isCompNode(node)) reportKey(state, node, 'local.structure.children', 'local.structure.no-components', { name: entry.name });
      else if (node.children) walk(node.children);
    }
  };
  walk(entry.node.children ?? []);
}

function validateOptionsBody(
  entry: Entry, state: StructureState, attrs: AttrMap, child: string,
  valueAttribute: string, unique: boolean, maxItems: number, forbidSeparator: string | undefined,
): void {
  const children = componentChildren(entry, state);
  const options = children.filter((c) => c.name === child);
  const source = attrs.options;
  if (usesDynamicOptions(entry.definition) && source !== undefined && singleFullInterpolation(source.raw)) {
    if (options.length || children.length > options.length
      || meaningful(entry.node.children).some((kid) => !(isCompNode(kid) && kid.name === child))) {
      state.report('local.dynamic-options', { key: 'local.dynamic-options.conflict', params: { name: entry.name } }, source.offset, source.offset + source.raw.length);
    }
    state.options.set(entry.node.id, []);
    return;
  }
  if (!options.length) reportKey(state, entry.node, 'local.structure.children', 'local.structure.options.needed', { name: entry.name });
  checkAllowedChildren(entry, state, children, [child], 'local.structure.options.only', { name: entry.name });
  if (options.length > maxItems) reportKey(state, entry.node, 'local.budget.array', 'local.budget.array.options', { name: entry.name, limit: maxItems });
  const values: string[] = [];
  for (const option of options) {
    const value = attrStr(state.attrs.get(option.id), valueAttribute);
    if (!value) { reportKey(state, option, 'local.option.value', 'local.option.value.required'); continue; }
    if (forbidSeparator !== undefined && value.includes(forbidSeparator)) {
      reportKey(state, option, 'local.option.value', 'local.option.value.comma', { value });
      continue;
    }
    if (unique && values.includes(value)) {
      reportKey(state, option, 'local.option.value', 'local.option.value.duplicate', { name: entry.name, value });
      continue;
    }
    if ((option.children ?? []).some(hasComponent)) reportKey(state, option, 'local.structure.children', 'local.structure.option.no-components');
    values.push(value);
  }
  state.options.set(entry.node.id, values);
}

function validateValueSequence(
  entry: Entry, state: StructureState, child: string,
  valueAttribute: string, generatedPrefix: string, duplicateCode: string,
): void {
  const children = componentChildren(entry, state);
  const items = children.filter((c) => c.name === child);
  if (!items.length) reportKey(state, entry.node, 'local.structure.children', 'local.structure.sequence.minimum', { name: entry.name, child });
  checkAllowedChildren(entry, state, children, [child], 'local.structure.sequence.only', { name: entry.name, child });
  const values: string[] = [];
  items.forEach((item, index) => {
    const value = attrStr(state.attrs.get(item.id), valueAttribute).trim() || `${generatedPrefix}${index + 1}`;
    if (values.includes(value)) {
      reportNode(state, item, duplicateCode, `Values in <${entry.name}> must be unique; duplicate value "${value}".`, { key: `${duplicateCode}.duplicate`, params: { value } });
      return;
    }
    values.push(value);
  });
  const family = kernelValueBinding(entry.kernel)?.family;
  projectionMap(state, kernelProjectionForFamily(family ?? '') === 'tabs' ? 'tabs' : 'steps').set(entry.node.id, values);
}

function validateOnlyChildren(
  entry: Entry, state: StructureState, allowed: readonly string[],
  min: number, max: number | undefined, onlyCode: string | undefined, maxCode: string | undefined,
): void {
  const label = allowed.map((name) => `<${name}>`).join(' or ');
  const children = componentChildren(entry, state);
  const matching = children.filter((c) => allowed.includes(c.name));
  const limit = max !== undefined && maxCode === 'local.budget.data-table.columns'
    ? Math.min(max, MAX_LOCAL_DATA_TABLE_COLUMNS)
    : max;
  if (matching.length < min) {
    reportKey(state, entry.node, 'local.structure.children', 'local.structure.children.minimum', { name: entry.name, min, children: label });
  }
  if (limit !== undefined && matching.length > limit) {
    reportNode(state, entry.node, maxCode ?? 'local.budget.array', `<${entry.name}> supports at most ${limit} ${label}, but has ${matching.length}.`);
  }
  checkAllowedChildren(entry, state, children, allowed, onlyCode ?? 'local.structure.children.only', { name: entry.name, children: label }, true);
}

function validateDiagramBody(entry: Entry, state: StructureState, rule: Extract<KernelRule, { kind: 'diagram-body' }>): void {
  const children = componentChildren(entry, state);
  const nodes = children.filter((child) => child.name === rule.node);
  const edges = children.filter((child) => child.name === rule.edge);
  if (!nodes.length) reportKey(state, entry.node, 'local.diagram.node', 'local.diagram.node.required');
  checkAllowedChildren(entry, state, children, [rule.node, rule.edge], 'local.structure.diagram.only');
  const ids: string[] = [];
  for (const node of nodes) {
    const id = attrStr(state.attrs.get(node.id), rule.id);
    if (!id) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(id)) reportKey(state, node, 'local.diagram.node', 'local.diagram.node.invalid', { id });
    if (ids.includes(id)) { reportKey(state, node, 'local.diagram.node', 'local.diagram.node.duplicate', { id }); continue; }
    ids.push(id);
  }
  state.diagramNodes.set(entry.node.id, ids);

  const seen = new Set<string>();
  for (const edge of edges) {
    const edgeAttrs = state.attrs.get(edge.id);
    const from = attrStr(edgeAttrs, rule.from), to = attrStr(edgeAttrs, rule.to), label = attrStr(edgeAttrs, rule.label);
    if (from && !ids.includes(from)) reportKey(state, edge, 'local.diagram.edge', 'local.diagram.edge.from', { id: from });
    if (to && !ids.includes(to)) reportKey(state, edge, 'local.diagram.edge', 'local.diagram.edge.to', { id: to });
    const key = `${from}\u0000${to}\u0000${label}`;
    if (seen.has(key)) reportKey(state, edge, 'local.diagram.edge', 'local.diagram.edge.duplicate', { from, to, label: label ? ` (${label})` : '' });
    seen.add(key);
  }
}

function validateQuizBody(entry: Entry, state: StructureState, attrs: AttrMap, rule: Extract<KernelRule, { kind: 'quiz-body' }>): void {
  const type = attrStr(attrs, rule.type) || 'choice';
  const answer = staticAttributeString(entry, attrs, rule.answer) ?? '';
  const answerOffset = attrs[rule.answer]?.offset ?? entry.node.range.start;
  if (!answer.trim()) state.report('local.quiz.answer', { key: 'local.quiz.answer.required' }, answerOffset);
  if (type === 'number') {
    if (meaningful(entry.node.children).length) reportKey(state, entry.node, 'local.structure.children', 'local.structure.quiz.numeric-no-body');
    if (answer.trim() && parseNumberText(answer) === null) state.report('local.quiz.answer', { key: 'local.quiz.answer.numeric' }, answerOffset);
    const tolerance = numberValue(entry, attrs, rule.tolerance);
    if (tolerance !== undefined && (!Number.isFinite(tolerance) || tolerance < 0)) {
      state.report('local.constraint', { key: 'local.constraint.quiz-tolerance' }, attrs[rule.tolerance]?.offset ?? entry.node.range.start);
    }
    return;
  }
  validateOptionsBody(entry, state, attrs, rule.child, rule.valueAttribute, true, capArray(rule.max), undefined);
  const options = state.options.get(entry.node.id) ?? [];
  if (answer.trim() && options.length && !options.includes(answer)) {
    state.report('local.quiz.answer', { key: 'local.quiz.answer.not-option', params: { answer, options: options.join(', ') } }, answerOffset);
  }
}

function applyKernelRule(
  rule: KernelRule, entry: Entry, state: StructureState, attrs: AttrMap,
  kids: LocalNode[], structure: KernelStructure, generatedChart: boolean,
): 'body' | 'counted' | undefined {
  if (rule.kind === 'inline-body') {
    reportInlineBody(entry, kids, state, rule.strict === true || structure.inlineOnly === true);
    return 'body';
  }
  if (rule.kind === 'no-components') {
    reportNoComponents(entry, state);
    return 'body';
  }
  if (rule.kind === 'single-table') {
    if (!generatedChart) {
      const tables = kids.filter((kid) => kid.type === 'table');
      if (tables.length !== 1 || kids.length !== 1) {
        reportNode(state, entry.node, 'local.structure.children', `The body of <${entry.name}> must be exactly one Markdown table.`,
          { key: 'local.structure.table.single', params: { name: entry.name } });
      }
      if (tables.length) state.tables.set(entry.node.id, tables[0]);
      else if (rule.fallbackSingle === true && kids.length === 1) state.tables.set(entry.node.id, kids[0]);
    }
    return 'counted';
  }
  if (rule.kind === 'math-body') {
    if (!kids.some((kid) => kid.type === 'math')) {
      reportNode(state, entry.node, 'local.structure.children', `<${entry.name}> requires at least one $$...$$ formula block.`, { key: 'local.structure.plot.needs-formula' });
    }
    for (const kid of kids) {
      if (kid.type !== 'math') {
        reportNode(state, kid, 'local.structure.children', `The body of <${entry.name}> can only contain blank lines and $$...$$ formula blocks.`, { key: 'local.structure.plot.only-formulas' });
      }
    }
    return 'counted';
  }
  if (rule.kind === 'options-body') {
    validateOptionsBody(entry, state, attrs, rule.child, rule.valueAttribute, rule.unique, capArray(rule.max), rule.forbidSeparator);
  } else if (rule.kind === 'value-sequence') {
    validateValueSequence(entry, state, rule.child, rule.valueAttribute, rule.generatedPrefix, rule.duplicateCode ?? `local.${rule.child}.value`);
  } else if (rule.kind === 'only-children') {
    validateOnlyChildren(entry, state, rule.children, rule.min, rule.max, rule.onlyCode, rule.maxCode);
  } else if (rule.kind === 'diagram-body') {
    validateDiagramBody(entry, state, rule);
  } else if (rule.kind === 'quiz-body') {
    validateQuizBody(entry, state, attrs, rule);
  } else if (rule.kind === 'checklist-body') {
    validateChecklist(entry, state, capArray(rule.itemLimit));
  } else {
    return undefined;
  }
  return 'counted';
}

export function validateChildren(entry: Entry, state: StructureState): void {
  const attrs = state.attrs.get(entry.node.id) ?? {};
  const kids = meaningful(entry.node.children);
  const structure = kernelStructure(entry.kernel);
  const generatedChart = usesGeneratedChart(entry.definition, attrs.rows);

  if (structure.parents && !(entry.parent && (structure.parents.includes(entry.parent.name) || parentDeclaresChild(entry.parent, entry.name)))) {
    const tags = structure.parents.map((name) => `<${name}>`);
    reportNode(state, entry.node, 'local.structure.parent',
      `<${entry.name}> can only appear directly inside ${tags.join(' or ')}.`,
      { key: 'local.structure.parent', params: { name: entry.name, parents: tags.join(' / ') } });
  }

  let consumedBody = false;
  let countEnforced = false;
  if (structure.rule === 'raw-body') {
    consumedBody = countEnforced = true;
    const required = structureMin(structure);
    if (required > 0 && !(kids.find((kid) => kid.type === 'rawBody')?.value ?? '').trim()) {
      reportNode(state, entry.node, 'local.structure.children', `Component <${entry.name}> requires body content.`,
        { key: 'local.structure.children.minimum', params: { name: entry.name, min: required, children: 'body block' } });
    }
  } else {
    for (const rule of kernelRules(entry.kernel)) {
      const handled = applyKernelRule(rule, entry, state, attrs, kids, structure, generatedChart);
      if (handled) consumedBody = true;
      if (handled === 'counted') countEnforced = true;
    }
  }

  if (!consumedBody) {
    const noComponents = structure.noComponents === true || structure.allowComponents === false;
    const { rule } = structure;
    if (rule === 'none' && kids.length) {
      reportNode(state, kids[0], entry.legacy ? 'local.host.structure' : 'local.structure.children',
        entry.legacy ? `Host component <${entry.name}> is a leaf and cannot have body content.` : `<${entry.name}> does not accept body content.`,
        { key: entry.legacy ? 'local.host.structure.leaf' : 'local.structure.no-body', params: entry.legacy ? { component: entry.name } : { name: entry.name } });
    } else if (rule === 'inline') {
      reportInlineBody(entry, kids, state, structure.inlineOnly === true || structure.markdown === 'inline');
    } else if (rule === 'content' || rule === 'components') {
      if (noComponents) reportNoComponents(entry, state);
      const allowed = rule === 'components' ? structureItems(structure) : [];
      if (allowed.length) {
        countEnforced = true;
        validateOnlyChildren(entry, state, allowed, structureMin(structure), structureMax(structure), undefined,
          kernelRule(entry.kernel, 'data-table') ? 'local.budget.data-table.columns' : undefined);
      }
    } else if (rule === 'options') {
      countEnforced = true;
      validateOptionsBody(entry, state, attrs, structureItems(structure)[0] ?? 'option', structure.valueAttribute ?? 'value', true, capArray(structure.maxItems), structure.forbidSeparator);
    } else if (rule === 'tabs' || rule === 'steps') {
      countEnforced = true;
      const kind = rule === 'tabs' ? 'tab' : 'step';
      validateValueSequence(entry, state, structureItems(structure)[0] ?? kind,
        structure.valueAttribute ?? 'value', structure.generatedPrefix ?? structure.valuePrefix ?? `${kind}-`, `local.${kind}.value`);
    }
  }

  const minimum = structureMin(structure);
  if (!countEnforced && minimum > 0 && kids.length < minimum) {
    reportNode(state, entry.node, entry.legacy ? 'local.host.structure' : 'local.structure.children',
      `Component <${entry.name}> requires body content.`,
      { key: entry.legacy ? 'local.host.structure.leaf' : 'local.structure.content-required', params: { component: entry.name } });
  }
  const maximum = structureMax(structure);
  if (!countEnforced && maximum !== undefined && kids.length > maximum) {
    reportNode(state, entry.node, 'local.structure.children', `<${entry.name}> accepts at most ${maximum} body blocks.`,
      { key: 'local.structure.body-max', params: { name: entry.name, max: maximum } });
  }
}

/** Rebind the table reference to the current tree when replaying projections. */
export function validateComponentStructure(entry: Entry, state: CompileState): void {
  const { node, parent } = entry;
  if (!state.graph || !node.children?.length) return validateChildren(entry, state);
  const { id } = node;
  const projections = [state.options, state.tabs, state.steps, state.selections, state.diagramNodes];
  const product = semanticTask(state, 'structure', node, (report) => {
    validateChildren(entry, { ...state, report });
    return {
      projections: projections.map((index) => index.get(id)),
      checklist: state.checklists.get(id),
      table: node.children!.indexOf(state.tables.get(id)!),
    };
  }, [parent?.name, semanticBodyKey(state, node)]);
  product.projections.forEach((values, index) => { if (values) projections[index].set(id, values); });
  if (product.checklist) state.checklists.set(id, product.checklist);
  if (product.table !== -1) state.tables.set(id, node.children[product.table]);
}

/** `<else>` must directly follow an `<if>` or conditional `<else>` in the same container. */
export function validateConditionalBranches(state: CompileState): void {
  if (state.definitionsByName.get('if')?.id !== 'reactive-md/if'
    || state.definitionsByName.get('else')?.id !== 'reactive-md/else') return;
  const visit = (nodes: readonly LocalNode[]): void => {
    nodes.forEach((node, index) => {
      if (node.type === 'component' && node.name === 'else') {
        const issue = conditionalBranchIssue(nodes, index);
        if (issue) reportKey(state, node, 'local.else', `local.else.${issue}`);
      }
      if (node.children?.length) visit(node.children);
    });
  };
  visit(state.nodes);
}

export function validateChecklist(entry: Entry, state: StructureState, itemLimit = MAX_LOCAL_ARRAY_LENGTH): ChecklistInfo {
  const cached = state.checklists.get(entry.node.id);
  if (cached) return cached;
  const kids = meaningful(entry.node.children);
  const lists = kids.filter((kid) => kid.type === 'list');
  if (kids.length !== 1 || lists.length !== 1) reportKey(state, entry.node, 'local.checklist.body', 'local.checklist.body.single');
  const info: ChecklistInfo = { ids: [], checked: [] };
  state.checklists.set(entry.node.id, info);
  const list = lists[0];
  if (!list) return info;
  const items = list.children ?? [];
  if (!items.length) reportKey(state, list, 'local.checklist.body', 'local.checklist.body.item-required');
  if (items.length > itemLimit) reportKey(state, list, 'local.budget.array', 'local.checklist.body.items-limit', { limit: itemLimit });
  items.slice(0, itemLimit).forEach((item, index) => {
    if (item.type !== 'listItem' || item.checked == null) return reportKey(state, item, 'local.checklist.body', 'local.checklist.body.task-only');
    if ((item.children ?? []).some((child) => child.type === 'list')) reportKey(state, item, 'local.checklist.body', 'local.checklist.body.no-nested');
    if (hasComponent(item)) reportKey(state, item, 'local.checklist.body', 'local.checklist.body.no-components');
    const id = `item-${index + 1}`;
    info.ids.push(id);
    if (item.checked) info.checked.push(id);
  });
  return info;
}

export function collectLegacyFences(nodes: LocalNode[]): LocalNode[] {
  const found: LocalNode[] = [];
  for (const node of walkLocalNodes(nodes)) {
    if (node.type === 'code' && (node.lang ?? '').trim().toLowerCase() === 'reactive-md') found.push(node);
  }
  return found;
}

export function collectEntries(
  nodes: LocalNode[], parent: Entry | null, out: Entry[], state: CompileState,
  publication?: { postorder: LocalNode[] },
): { interpolations: readonly LocalNode[]; hostNodes: readonly LocalNode[]; usedComponentNames?: ReadonlySet<string> } {
  const interpolations: LocalNode[] = [];
  const hostNodes: LocalNode[] = [];
  const usedComponentNames = publication && new Set<string>();
  const pending: { nodes: LocalNode[]; parent: Entry | null; index: number; owner?: LocalNode }[] = [{ nodes, parent, index: 0 }];
  while (pending.length) {
    const frame = pending[pending.length - 1];
    if (frame.index === frame.nodes.length) {
      pending.pop();
      if (publication && frame.owner) publication.postorder.push(frame.owner);
      continue;
    }
    const node = frame.nodes[frame.index++];
    let nextParent = frame.parent;
    if (node.type === 'interpolation') interpolations.push(node);
    else if (node.type === 'hostComponent') hostNodes.push(node);
    if (isCompNode(node) && node.name) {
      if (node.type === 'component' || node.hostForm !== undefined) usedComponentNames?.add(node.name);
      const kernel = state.schemaByName.get(node.name);
      if (kernel) {
        const definition = state.definitionsByName.get(node.name);
        const legacy = kernelUsesLegacyDiagnostics(kernel) || (definition !== undefined && !definition.rules?.length && node.type === 'hostComponent');
        const entry: Entry = { node, name: node.name, kernel, ...(definition && { definition }), legacy, parent: frame.parent };
        out.push(entry);
        nextParent = entry;
      } else if (node.type === 'component') {
        const suggestion = suggestName(node.name, [...state.schemaByName.keys()]);
        reportKey(state, node, 'local.component.unknown',
          suggestion ? 'local.component.unknown.suggestion' : 'local.component.unknown',
          suggestion ? { name: node.name, suggestion } : { name: node.name });
      }
    }
    if (node.children?.length) pending.push({ nodes: node.children, parent: nextParent, index: 0, owner: node });
    else publication?.postorder.push(node);
  }
  return { interpolations, hostNodes, usedComponentNames };
}

/** Requirements for external components actually referenced by the document. */
export function extensionRequirements(
  nodes: LocalNode[], sdkByName: ReadonlyMap<string, LocalComponentDefinition>, hostNodes?: readonly LocalNode[],
): LocalExtensionRequirements | undefined {
  if (!sdkByName.size) return undefined;
  const used = new Map<string, LocalComponentRequirement>();
  for (const node of hostNodes ?? walkLocalNodes(nodes)) {
    const definition = node.type === 'hostComponent' && node.name ? sdkByName.get(node.name) : undefined;
    if (definition) used.set(definition.id, localComponentRequirement(definition));
  }
  if (!used.size) return undefined;
  const components = Object.freeze([...used.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
  return Object.freeze({ protocol: LOCAL_EXTENSIONS_PROTOCOL, components });
}

/** Lower manifest rules to the serializable metadata the runtime consumes. */
export function compileKernelMetadata(state: CompileState, bindings: Record<string, LocalBinding>): {
  valueRules: Record<string, readonly KernelValueRule[]>;
  slotRelations: readonly { nodeId: string; lower: string; upper: string }[];
  retentionExclusions: readonly string[];
  bindingAttributes?: Record<string, { bind: string; initial: string }>;
  dependencyRules?: Record<string, DependencyRuleMeta>;
} {
  const valueRules: Record<string, readonly KernelValueRule[]> = {};
  const dependencyRules: Record<string, DependencyRuleMeta> = {};
  const bindingAttributes: Record<string, { bind: string; initial: string }> = {};
  const slotRelations: { nodeId: string; lower: string; upper: string }[] = [];
  const entryById = new Map<string, Entry>();
  for (const entry of state.entries) entryById.set(entry.node.id, entry);
  const slotOwner = new Map<string, { entry: Entry; slot: string }>();
  for (const [nodeId, map] of Object.entries(state.bindingSlots)) {
    const entry = entryById.get(nodeId);
    if (entry) for (const [slot, key] of Object.entries(map)) slotOwner.set(key, { entry, slot });
  }
  const retentionExclusions: string[] = [];
  for (const [key, binding] of Object.entries(bindings)) {
    const slot = slotOwner.get(key);
    const ownerEntry = entryById.get(binding.owner ?? binding.nodeIds[0] ?? '');
    const definition = slot
      ? kernelSlotBindings(slot.entry.kernel).find((c) => c.slot === slot.slot)
      : ownerEntry && kernelValueBinding(ownerEntry.kernel);
    if (definition) bindingAttributes[key] = { bind: definition.bind, initial: definition.initial };
    if (binding.nodeIds.some((id) => { const e = entryById.get(id); return !!e && kernelValueBinding(e.kernel)?.retain === false; })) {
      retentionExclusions.push(key);
    }
  }
  for (const entry of state.entries) {
    const rules = kernelValueRules(entry.kernel);
    if (rules.length) valueRules[entry.node.id] = Object.freeze([...rules]);
    const self = kernelRule(entry.kernel, 'self-binding-read');
    const inlineMath = kernelRule(entry.kernel, 'inline-math-reads');
    if (self || inlineMath) {
      dependencyRules[entry.node.id] = {
        ...(self && { selfBinding: { mode: self.mode, ...(self.attribute && { attribute: self.attribute }) } }),
        ...(inlineMath && { inlineMathReads: true }),
      };
    }
    const slots = state.bindingSlots[entry.node.id];
    if (slots) {
      for (const relation of kernelSlotRelations(entry.kernel)) {
        if (slots[relation.lower] && slots[relation.upper]) {
          slotRelations.push(Object.freeze({ nodeId: entry.node.id, lower: relation.lower, upper: relation.upper }));
        }
      }
    }
  }
  return {
    valueRules: Object.freeze(valueRules),
    slotRelations: Object.freeze(slotRelations),
    retentionExclusions: Object.freeze(retentionExclusions.sort()),
    ...(Object.keys(bindingAttributes).length > 0 && { bindingAttributes: Object.freeze(bindingAttributes) }),
    ...(Object.keys(dependencyRules).length > 0 && { dependencyRules: Object.freeze(dependencyRules) }),
  };
}

/** Distinct manifests referenced by the compiled document, in first-use order. */
export function componentDefinitionsFor(state: CompileState): LocalComponentDefinition[] {
  const seen = new Set<string>();
  const definitions: LocalComponentDefinition[] = [];
  for (const entry of state.entries) {
    if (!entry.definition || seen.has(entry.definition.id)) continue;
    seen.add(entry.definition.id);
    definitions.push(entry.definition);
  }
  return definitions;
}

/** Host-shaped nodes with no registry entry warn instead of failing the document. */
export function reportUnmatchedHostComponents(
  nodes: LocalNode[], state: CompileState, hostNodes?: readonly LocalNode[],
): void {
  for (const node of hostNodes ?? walkLocalNodes(nodes)) {
    if (node.type !== 'hostComponent' || (node.name && state.schemaByName.has(node.name))) continue;
    reportWarning(state, 'local.component.unknown', { key: 'local.component.unknown', params: { name: node.name ?? '' } }, node.range.start, node.range.end);
  }
}
