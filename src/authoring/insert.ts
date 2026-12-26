import { insertTemplate } from './editor-commands';
import type { EditorEdit, EditorLocale, EditorSelection } from './command-types';
import { RESERVED_NAMES } from '../local/evaluation/expression/compile';
import { analyzeLocalSource, renameLocalBinding } from '../local/source/authoring';
import { readLocalCompileOptions } from '../assemblies/default-options';
import type { LocalCompileOptions } from '../local/types';
import { readLocalConfig } from '../assemblies/default-config';
import type { LocalConfig } from '../sdk/types';
import { createLocalComponentCatalogForOptions, type LocalComponentCatalogEntry } from './catalog';
import { renderNativeSnippet } from './native-components';

/**
 * Insert one catalog component using the editor's active configuration,
 * retargeting binding tokens and literal declarations to fresh names.
 */

const IDENTIFIERS = /[A-Za-z_][A-Za-z0-9_]*/g;

function freshSnippetBindings(
  template: string,
  options: LocalCompileOptions | undefined,
  source: string,
): string {
  const used = new Set(source.match(IDENTIFIERS) ?? []);
  const declarations = analyzeLocalSource(template, options, { diagnostics: false }).bindings
    .filter((binding) => binding.declarations.length > 0)
    .map((binding) => binding.name);
  const declared = new Set(declarations);
  let result = template;
  for (const original of declarations) {
    let name = original;
    for (let suffix = 2; used.has(name) || RESERVED_NAMES.has(name) || (name !== original && declared.has(name)); suffix += 1) {
      name = `${original}${suffix}`;
    }
    used.add(name);
    if (name !== original) result = renameLocalBinding(result, original, name, options).source;
  }
  return result;
}

/** Insert one already-resolved catalog entry. */
export function insertCatalogEntryFromOptions(
  entry: LocalComponentCatalogEntry,
  options: LocalCompileOptions | undefined,
  source: string,
  selection: EditorSelection,
): EditorEdit {
  const snippet = renderNativeSnippet({
    id: entry.id,
    label: entry.title,
    description: entry.description,
    group: 'input',
    keywords: [],
    template: entry.insertText,
  }, source);
  return insertTemplate(source, selection, freshSnippetBindings(snippet, options, source), { block: !entry.inline });
}

/** Insert one component id from the compile-option catalog. */
export function insertLocalComponentFromOptions(
  options: LocalCompileOptions | undefined,
  componentId: string,
  source: string,
  selection: EditorSelection,
  locale: EditorLocale = 'en',
): EditorEdit {
  if (typeof source !== 'string') throw new TypeError('insertLocalComponent requires source text.');
  if (typeof componentId !== 'string' || componentId.length === 0) {
    throw new TypeError('insertLocalComponent requires a component id.');
  }
  const check = readLocalCompileOptions(options);
  if (!check.ok) throw new Error(`Invalid compile options: ${check.message}`);
  const entry = createLocalComponentCatalogForOptions(options, locale)
    .find((item) => item.id === componentId || item.name === componentId);
  if (!entry) throw new Error(`Unknown local component "${componentId}".`);
  return insertCatalogEntryFromOptions(entry, options, source, selection);
}

/** Compatibility wrapper for hosts that already hold a validated config. */
export function insertLocalComponent(
  config: LocalConfig,
  componentId: string,
  source: string,
  selection: EditorSelection,
  locale: EditorLocale = 'en',
): EditorEdit {
  return insertLocalComponentFromOptions({ config: readLocalConfig(config) }, componentId, source, selection, locale);
}
