import { compileLocal } from '../local/compilation/compiler';
import { RESERVED_NAMES } from '../local/evaluation/expression/compile';
import { insertTemplate } from './editor-commands';
import { renderNativeSnippet, type NativeComponentDefinition } from './native-components';
import type { LocalComponentDefinition } from '../sdk/types';
import type { LocalCompileOptions } from '../local/types';
import type { LocalPropKind } from '../contracts/schema-core';

/**
 * Minimal legal insertion-template synthesis and compile verification for
 * manifests that do not supply `authoring.insertText`.
 */

export interface TemplateProp {
  readonly kind: LocalPropKind;
  readonly required: boolean;
  readonly values?: readonly string[];
  readonly defaultValue?: string | number | boolean | null;
  readonly pattern?: string;
  readonly min?: number;
  readonly max?: number;
  readonly integer: boolean;
  readonly color: boolean;
}

export function templateProps(definition: LocalComponentDefinition): Record<string, TemplateProp> {
  const props: Record<string, TemplateProp> = {};
  for (const [name, prop] of Object.entries(definition.props)) {
    props[name] = {
      kind: prop.kind,
      required: prop.required === true,
      ...(prop.enum ? { values: prop.enum } : {}),
      ...(prop.default !== undefined ? { defaultValue: prop.default } : {}),
      ...(prop.pattern !== undefined ? { pattern: prop.pattern } : {}),
      ...(prop.min !== undefined ? { min: prop.min } : {}),
      ...(prop.max !== undefined ? { max: prop.max } : {}),
      integer: prop.integer === true,
      color: prop.color === true,
    };
  }
  return props;
}

const escapeAttribute = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const formatAttribute = (value: string | number | boolean | null): string =>
  value === null ? '' : escapeAttribute(String(value));

function bindingName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_]/g, '_');
  const base = /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
  return RESERVED_NAMES.has(base) ? `${base}_value` : base;
}

function requiredSample(prop: TemplateProp, lead: string): string {
  if (prop.defaultValue !== undefined && prop.defaultValue !== null) {
    return formatAttribute(prop.defaultValue);
  }
  switch (prop.kind) {
    case 'boolean':
      return 'false';
    case 'enum':
      if (prop.values?.length) return formatAttribute(prop.values[0]);
      throw new Error(`${lead} is a required enum without values; provide an authoring.insertText.`);
    case 'number': {
      const low = prop.min === undefined ? undefined : (prop.integer ? Math.ceil(prop.min) : prop.min);
      const high = prop.max === undefined ? undefined : (prop.integer ? Math.floor(prop.max) : prop.max);
      if (low !== undefined && high !== undefined && low > high) {
        throw new Error(`${lead} has no integer inside its declared range; provide an authoring.insertText.`);
      }
      let value = low !== undefined && low > 0 ? low : high !== undefined && high < 0 ? high : 0;
      if (low !== undefined && value < low) value = low;
      if (high !== undefined && value > high) value = high;
      if (!Number.isFinite(value)) {
        throw new Error(`${lead} is a required number without a legal finite value; provide an authoring.insertText.`);
      }
      return String(value);
    }
    case 'string':
      if (prop.color) return '#000000';
      if (prop.pattern) {
        throw new Error(`${lead} is a required pattern-constrained string; provide an authoring.insertText.`);
      }
      return '';
    case 'table':
      throw new Error(`${lead} is a required table property; provide an authoring.insertText.`);
    default:
      throw new Error(`${lead} has an unsupported property kind; provide an authoring.insertText.`);
  }
}

function entryRequiresChild(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return false;
  const spec = entry as { required?: unknown; min?: unknown };
  return spec.required === true || (typeof spec.min === 'number' && spec.min > 0);
}

function manifestRequiresChildren(definition: LocalComponentDefinition): boolean {
  const rule = definition.structure?.rule;
  if (definition.structure && rule !== 'none' && rule !== 'any' && rule !== 'inline') return true;
  const children: unknown = (definition as unknown as { children?: unknown }).children;
  return Array.isArray(children) ? children.some(entryRequiresChild) : entryRequiresChild(children);
}

/** Build a document-independent, directly compilable template with literal bindings. */
export function synthesizeInsertText(
  definition: LocalComponentDefinition,
  props: Readonly<Record<string, TemplateProp>>,
): string {
  const { name, form } = definition;
  if (form !== 'leaf' && form !== 'inline' && form !== 'container') {
    throw new Error(`component "${name}" has an unsupported form; provide an authoring.insertText.`);
  }
  const rawBody = definition.structure?.rule === 'raw-body';
  if (rawBody && form !== 'container') {
    throw new Error(`component "${name}" declares a raw body on a non-container form; provide an authoring.insertText.`);
  }
  if (!rawBody && manifestRequiresChildren(definition)) {
    throw new Error(`component "${name}" requires children; provide an authoring.insertText.`);
  }
  const bindings = Object.entries(definition.bindings ?? {});
  const bindingAttributes = new Set(bindings.flatMap(([, binding]) => [binding.bind, binding.initial]));
  const attributes = bindings.map(
    ([slot, binding]) => `${binding.bind}="${bindingName(slot === 'value' ? name : `${name}_${slot}`)}"`,
  );
  for (const [propName, prop] of Object.entries(props)) {
    if (prop.required && !bindingAttributes.has(propName)) {
      attributes.push(`${propName}="${requiredSample(prop, `component "${name}" property "${propName}"`)}"`);
    }
  }
  const head = `<${name}${attributes.length > 0 ? ` ${attributes.join(' ')}` : ''}`;
  if (form === 'leaf') return `${head}>`;
  if (form === 'inline') return `${head}></${name}>`;
  // Raw body closes only on its own line; use a literal placeholder when required.
  return rawBody
    ? `${head}>${(definition.structure?.min ?? 0) > 0 ? '\n…\n' : '\n\n'}</${name}>`
    : `${head}>\n\n</${name}>`;
}

const TEMPLATE_SNIPPET_DEFINITION: NativeComponentDefinition = {
  id: 'authoring-template',
  label: '',
  description: '',
  group: 'input',
  keywords: [],
  template: '',
};

/** Resolve snippet and binding tokens for insertion into `source`. */
export function expandInsertTemplate(template: string, source = ''): string {
  const withBindings = renderNativeSnippet({ ...TEMPLATE_SNIPPET_DEFINITION, template }, source);
  return insertTemplate(source, { start: source.length, end: source.length }, withBindings).value
    .slice(source.length);
}

/** Place a child insertion just before a container template's closing tag. */
export function parentInsertionWrapper(
  parentName: string,
  parentTemplate: string,
): { before: string; after: string } | undefined {
  const expanded = expandInsertTemplate(parentTemplate);
  const close = `</${parentName}>`;
  const index = expanded.lastIndexOf(close);
  return index < 0 ? undefined : { before: `${expanded.slice(0, index)}\n`, after: `\n${expanded.slice(index)}` };
}

function compileTemplateOrThrow(
  source: string,
  options: LocalCompileOptions | undefined,
  lead: string,
  suffix = '',
): void {
  let result: ReturnType<typeof compileLocal>;
  try {
    result = compileLocal(source, options ?? {});
  } catch (error) {
    throw new Error(`${lead} could not be compiled: ${error instanceof Error ? error.message : String(error)}.${suffix}`);
  }
  if (result.ok) return;
  const detail = result.diagnostics.map((d) => `${d.code}: ${d.message}`).join('; ');
  throw new Error(`${lead} does not compile with this configuration${detail ? ` (${detail})` : ''}.${suffix}`);
}

/** Compile a supplied `authoring.insertText` after resolving snippet tokens. */
export function assertSuppliedTemplateCompiles(
  template: string,
  options: LocalCompileOptions | undefined,
  label: string,
  context?: { readonly before: string; readonly after: string },
): void {
  const expanded = expandInsertTemplate(template, context?.before ?? '');
  const source = context === undefined ? expanded : `${context.before}${expanded}${context.after}`;
  compileTemplateOrThrow(source, options, `${label} authoring.insertText`);
}

/** Compile a synthesized template with the editor configuration. */
export function assertTemplateCompiles(
  template: string,
  options: LocalCompileOptions | undefined,
  label: string,
  context?: { readonly before: string; readonly after: string },
): void {
  const source = context === undefined ? template : `${context.before}${template}${context.after}`;
  compileTemplateOrThrow(
    source,
    options,
    `${label} has no authoring.insertText and its synthesized template`,
    ' Provide authoring.insertText.',
  );
}
