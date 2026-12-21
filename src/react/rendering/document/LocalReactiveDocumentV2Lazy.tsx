import { useEffect, useState } from 'react';
import { getDefaultLocalConfig } from '../../../assemblies/default-config';
import { standardAssembly } from '../../../assemblies/default-options';
import { getLocalComponentDefinition } from '../../../assemblies/default-registry';
import { standardServices } from '../../../assemblies/standard-services';
import { createLocalCompileSession } from '../../../local/compilation/dispatch';
import { localComponentDigest } from '../../../sdk/manifest';
import type { LocalComponentDefinition } from '../../../sdk/types';
import { NumberView } from '../../../components/controls/number';
import { SliderView } from '../../../components/controls/numeric-sliders';
import { PanelView } from '../../../components/layout/panel';
import { loadDefaultComponentView } from '../../../components/default-lazy-views';
import type { RMDViewServices } from '../../../engine-plugins';
import { defineReactComponent } from '../../component-api';
import { createDeferredReactConfigWithDefaults, type LocalReactConfig } from '../../sdk-core';
import { LocalReactiveDocumentCore } from './LocalReactiveDocumentCore';
import type { LocalReactiveDocumentV2Props } from './LocalReactiveDocumentV2';

type DefaultLocalConfig = NonNullable<LocalReactiveDocumentV2Props['config']>;

const baseConfigs = new WeakMap<DefaultLocalConfig, LocalReactConfig>();
const CODE_BLOCK_HINT = /```|~~~|^(?: {4}|\t)\S/m;
const baseViews: RMDViewServices = Object.freeze({ math: standardServices.math, html: standardServices.html });
let highlightedViews: RMDViewServices | undefined;
let highlightPending: Promise<RMDViewServices> | undefined;

function loadHighlightViews(): Promise<RMDViewServices> {
  if (highlightedViews) return Promise.resolve(highlightedViews);
  highlightPending ??= import('../code/highlight').then(({ highlightCode }) => {
    const plugin = Object.freeze({ engine: 'highlight' as const, code: highlightCode });
    highlightedViews = Object.freeze({ ...baseViews, highlight: plugin });
    return highlightedViews;
  }).catch((error: unknown) => {
    highlightPending = undefined;
    throw error;
  });
  return highlightPending;
}

function usesStockView(definition: LocalComponentDefinition): boolean {
  const stock = getLocalComponentDefinition(definition.name);
  return stock !== undefined && stock.id === definition.id && stock.version === definition.version
    && localComponentDigest(stock) === localComponentDigest(definition);
}

const eagerViews = new Map([['slider', SliderView], ['number', NumberView], ['panel', PanelView]]);

function getBaseConfig(config: DefaultLocalConfig = getDefaultLocalConfig()): LocalReactConfig {
  let base = baseConfigs.get(config);
  if (!base) {
    base = createDeferredReactConfigWithDefaults(config, {
      components: [],
      async resolver({ name, definition }) {
        const render = usesStockView(definition) ? await loadDefaultComponentView(name) : undefined;
        return render ? defineReactComponent(definition, { render }) : null;
      },
    }, config.registry.flatMap(definition => {
      const render = eagerViews.get(definition.name);
      return render && usesStockView(definition) ? [defineReactComponent(definition, { render })] : [];
    }));
    baseConfigs.set(config, base);
  }
  return base;
}

/** Client-only entry that loads stock component views and code highlighting on demand. */
export function LocalReactiveDocumentV2Lazy({ config, ...props }: LocalReactiveDocumentV2Props) {
  const [views, setViews] = useState<RMDViewServices>(() => highlightedViews ?? baseViews);
  const needsHighlight = views.highlight === undefined && CODE_BLOCK_HINT.test(props.source);
  useEffect(() => {
    if (!needsHighlight) return;
    let active = true;
    void loadHighlightViews().then(next => {
      if (active) setViews(next);
    }, () => {
      // Keep plain code blocks when the optional highlighter fails to load.
    });
    return () => { active = false; };
  }, [needsHighlight]);
  const reactConfig = props.reactConfig ?? (config ? getBaseConfig(config) : undefined);
  return (
    <LocalReactiveDocumentCore
      {...props}
      views={views}
      assembly={standardAssembly}
      createSession={createLocalCompileSession}
      reactConfig={reactConfig}
      getBaseConfig={getBaseConfig}
    />
  );
}
