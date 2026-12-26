import type { EditorLocale } from './command-types';
import { compileLocal } from '../local/compilation/compiler';
import { readLocalConfig } from '../assemblies/default-config';
import type { LocalConfig } from '../sdk/types';
import { createLocalComponentCatalogUnchecked, localCatalogParentContext } from './catalog';
import { insertCatalogEntryFromOptions } from './insert';

/** Deferred insertion-template conformance check for external components. */
export interface LocalInsertTemplateIssue {
  readonly id: string;
  readonly name: string;
  readonly message: string;
  readonly diagnostics: readonly { readonly code: string; readonly message: string }[];
}

/** Compile every external catalog insertion template with `config`. */
export function validateLocalComponentInsertTemplates(
  config: LocalConfig,
  locale: EditorLocale = 'en',
): readonly LocalInsertTemplateIssue[] {
  const validated = readLocalConfig(config);
  const external = new Set(validated.components.map((component) => component.name));
  const options = { config: validated };
  const entries = createLocalComponentCatalogUnchecked(validated, locale);
  const issues: LocalInsertTemplateIssue[] = [];
  for (const entry of entries) {
    if (!external.has(entry.name)) continue;
    const text = insertCatalogEntryFromOptions(entry, options, '', { start: 0, end: 0 }).value;
    const context = localCatalogParentContext(entry, entries);
    const result = compileLocal(context ? `${context.before}${text}${context.after}` : text, options);
    if (result.ok) continue;
    issues.push(Object.freeze({
      id: entry.id,
      name: entry.name,
      message: `Insert template for <${entry.name}> does not compile with this configuration.`,
      diagnostics: Object.freeze(result.diagnostics.map((d) => Object.freeze({ code: d.code, message: d.message }))),
    }));
  }
  return Object.freeze(issues);
}
