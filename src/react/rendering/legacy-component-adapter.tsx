import { createElement, type ReactNode } from 'react';
import type { Diagnostic, LocalNode, LocalRuntime, LocalValue } from '../../local/types';
import type { LocalRenderMode } from './render-types';
import type { LocalLocale, Localize } from '../localization';
import { localize } from '../localization';
import { getLocalComponentDefinition } from '../../assemblies/default-registry';
import {
  createLocalComponentContext,
  type LocalComponentAdapterEnvironment,
  type LocalComponentContext,
  type LocalReactComponent,
} from '../component-api';
import { defaultReactPreset } from '../../components/default-preset';

/**
 * Legacy fixture adapter resolving nodes from the default React preset into
 * the public component context for older visual/data-table tests.
 */
export interface LegacyComponentAdapterOptions {
  readonly node: LocalNode;
  readonly runtime: LocalRuntime;
  readonly mode?: LocalRenderMode;
  readonly visible?: boolean;
  readonly render?: (nodes?: LocalNode[], visible?: boolean) => ReactNode;
  readonly t?: Localize;
  readonly locale?: LocalLocale;
  readonly report?: (diagnostics: Diagnostic[]) => void;
}

let viewIndex: ReadonlyMap<string, LocalReactComponent> | null = null;
const defaultViews = () => (viewIndex ??= new Map(defaultReactPreset.components.map(c => [c.definition.name, c])));

const LITERAL_TEXT_TYPES = new Set(['text', 'inlineCode', 'code', 'rawBody', 'fallback', 'inlineMath', 'math']);

function plainNodeText(runtime: Pick<LocalRuntime, 'evaluate'>, nodes: LocalNode[] | undefined, t: Localize, depth = 0): string {
  if (!nodes || depth > 64) return '';
  let text = '';
  for (const node of nodes) {
    if (LITERAL_TEXT_TYPES.has(node.type)) text += node.value ?? '';
    else if (node.type === 'break') text += ' ';
    else if (node.type === 'image') text += node.alt ?? '';
    else if (node.type === 'interpolation') {
      try {
        const value: LocalValue = runtime.evaluate((node.value ?? '').trim());
        text += value === null ? ''
          : typeof value === 'string' ? value
          : typeof value === 'number' && Number.isFinite(value) ? String(value)
          : typeof value === 'boolean' ? String(value)
          : t('Cannot compute', '无法计算');
      } catch {
        text += t('Cannot compute', '无法计算');
      }
    } else text += plainNodeText(runtime, node.children, t, depth + 1);
  }
  return text;
}

/** Build the public context for one legacy fixture node. */
export function createLegacyComponentContext(options: LegacyComponentAdapterOptions): LocalComponentContext {
  const locale = options.locale ?? 'en';
  const t = options.t ?? ((en, zh) => localize(locale, en, zh));
  const render = options.render ?? (() => null);
  let resetToken = 0;
  try { resetToken = options.runtime.resetToken(options.node); } catch { resetToken = 0; }
  const environment: LocalComponentAdapterEnvironment = {
    runtime: options.runtime,
    mode: options.mode ?? 'interactive',
    locale,
    visible: options.visible ?? true,
    disabled: false,
    disabledInvalid: false,
    resetToken,
    definitionFor: (name) => getLocalComponentDefinition(name),
    validationFieldFor: () => ({ invalid: false }),
    validationHintFor: () => null,
    sourceAttributes: () => ({}),
    renderChildren: (nodes, visible) => render(nodes ?? [], visible),
    renderInline: (nodes, visible) => render(nodes ?? [], visible),
    renderToText: (nodes) => plainNodeText(options.runtime, nodes, t),
    report: options.report ?? (() => {}),
    targetId: () => undefined,
    anchorId: () => undefined,
    jumpAllowed: () => false,
    jumpTo: () => 'missing',
  };
  return createLocalComponentContext(options.node, environment);
}

/** Render one legacy fixture node through the default manifest implementation. */
export function renderLegacyComponent(name: string, options: LegacyComponentAdapterOptions): ReactNode {
  const implementation = defaultViews().get(name);
  return implementation ? createElement(implementation.render, createLegacyComponentContext(options)) : null;
}

export interface DataTableViewProps {
  node: LocalNode;
  visible: boolean;
  runtime: Pick<LocalRuntime, 'evaluate'>;
  t: Localize;
}

/** Compatibility wrapper around the public `<data-table>` view. */
export function DataTableView({ node, visible, runtime, t }: DataTableViewProps): ReactNode {
  const stub = {
    get: () => null, set: () => [], setMany: () => [],
    evaluate: (expression: string) => runtime.evaluate(expression),
    snapshot: () => ({ revision: 0, state: {} }),
    validate: () => [], text: (template: string) => template,
    reset: () => {}, resetToken: () => 0,
  } as unknown as LocalRuntime;
  return renderLegacyComponent('data-table', {
    node, runtime: stub, mode: 'interactive', visible, t,
    locale: t('en', 'zh') === 'zh' ? 'zh' : 'en', render: () => null,
  });
}
