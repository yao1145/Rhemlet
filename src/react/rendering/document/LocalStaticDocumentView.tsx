import { MathDisplayContext } from '../math-view-core';
import { standardViews } from '../../../standard-views';
import { useEffect, useId, useMemo, useRef, type ReactNode } from 'react';
import { getLocalComponentRegistry } from '../../../assemblies/default-registry';
import { localReactExtensionRenderer, validateLocalReactExtensions } from '../../sdk-core';
import { createStaticRuntime, type LocalStaticExternalResolver, type LocalStaticHostDataResolver } from './static-support';
import { validateLocalDocumentConfig } from '../../../assemblies/default-config';
import { extensionDiagnostic, validateLocalComponentContracts } from '../../../export/requirements';
import { localDocumentRequiresRuntime } from '../../../local/compilation/runtime-requirement';
import { intersectCapabilityPolicy } from '../../../local/configuration/capability-policy';
import { diagnosticEnglish } from '../../../local/configuration/diagnostics';
import { scopeAuthorStyles } from '../../../local/css/author-css';
import { collectLocalFootnotes } from '../../../local/parsing/footnotes';
import { createHeadingAnchors } from '../../../local/parsing/heading-anchors';
import { isCurrentSyntaxVersion, type Diagnostic } from '../../../local/types';
import { resolveLocalTheme } from '../../../themes/document-theme';
import { activeLocalFontAliases } from '../../../contracts/font-aliases';
import { LocalFontAliasesContext } from '../../font-aliases';
import { LocalLocaleProvider, localize } from '../../localization';
import type { LocalDocumentViewProps } from './LocalDocumentViewCore';
import { EndnotesView, renderNodes } from './render-nodes';
import { useResolvedColorScheme } from './use-color-scheme';
import type { LocalStaticExternalSlot, StaticRenderEnv } from './view-render-context';
import { RenderLifecycle } from '../../render-lifecycle';

export type { LocalStaticExternalSlot } from './view-render-context';
export type { LocalStaticExternalResolver, LocalStaticHostDataResolver } from './static-support';
export type { LocalHostComponentContext, LocalHostData, LocalHostRenderer } from '../render-types';

export type LocalStaticDocumentViewProps = Pick<LocalDocumentViewProps,
  'document' | 'reactConfig' | 'themes' | 'colorScheme' | 'locale' | 'urlPolicy' | 'imageResolver'
  | 'allowedFrameOrigins' | 'capabilityGrants' | 'onDiagnostics' | 'trace' | 'hostData' | 'hostRenderer'> & {
  renderExternalSlot?: (slot: LocalStaticExternalSlot) => ReactNode;
  resolveExternalSlot?: LocalStaticExternalResolver;
  resolveHostData?: LocalStaticHostDataResolver;
};

export function staticDocumentDiagnostics({ document, reactConfig }: LocalStaticDocumentViewProps): Diagnostic[] {
  const key = 'local.render.runtime-required';
  if (document.syntax !== 'local' || !isCurrentSyntaxVersion(document.syntaxVersion)
    || document.requiresRuntime !== false || localDocumentRequiresRuntime(document)) {
    return [{ ...extensionDiagnostic(key, diagnosticEnglish({ key })), messageKey: key }];
  }
  const config = reactConfig?.config;
  return [
    ...validateLocalDocumentConfig(document, config),
    ...(reactConfig && document.extensions ? validateLocalReactExtensions(reactConfig, document.extensions) : []),
    ...validateLocalComponentContracts({
      document,
      installed: getLocalComponentRegistry(config),
      externalNames: config && document.extensions ? new Set(config.components.map(d => d.name)) : undefined,
    }),
  ];
}

export function LocalStaticDocumentView(props: LocalStaticDocumentViewProps) {
  const diagnostic = staticDocumentDiagnostics(props)[0];
  useEffect(() => { if (diagnostic) props.onDiagnostics?.([diagnostic]); }, [diagnostic?.code, diagnostic?.message, props.onDiagnostics]);
  if (diagnostic) return <p role="alert" className="local-extension-error">{diagnostic.message}</p>;
  return <MathDisplayContext.Provider value={standardViews.math}><StaticProjection {...props} /></MathDisplayContext.Provider>;
}

function StaticProjection({
  document, reactConfig, themes, colorScheme = 'auto', locale = 'en', urlPolicy, imageResolver,
  allowedFrameOrigins, capabilityGrants, onDiagnostics, renderExternalSlot, resolveExternalSlot,
  hostData, hostRenderer, resolveHostData, trace,
}: LocalStaticDocumentViewProps) {
  const instanceId = useId(), rootRef = useRef<HTMLElement>(null);
  const scheme = useResolvedColorScheme(rootRef, colorScheme);
  const t = (en: string, zh: string) => localize(locale, en, zh);
  const theme = resolveLocalTheme(document.theme, reactConfig?.config.themes ?? themes, document.themeRange, document.source);
  const fontAliases = useMemo(() => activeLocalFontAliases(reactConfig?.config, document.theme), [reactConfig?.config, document.theme]);
  const policy = intersectCapabilityPolicy(document.capabilities?.policy, capabilityGrants);
  const authorCss = policy.enableCss ? document.capabilities?.styles.map(s => scopeAuthorStyles(s.text)).join('\n') : undefined;
  const staticRuntime = useMemo(() => createStaticRuntime(document), [document]);
  const definitions = useMemo(() => new Map(getLocalComponentRegistry(reactConfig?.config).map(d => [d.name, d])), [reactConfig]);
  const componentRenderer = useMemo(() => reactConfig ? localReactExtensionRenderer(reactConfig) : undefined, [reactConfig]);
  const sdkHostNames = useMemo(() => new Set(document.extensions?.components.map(r => r.name)), [document.extensions]);
  const env: StaticRenderEnv = {
    views: standardViews, source: document.source, mode: 'static', locale, t, rootRef, urlPolicy, imageResolver,
    allowedFrameOrigins, renderExternalSlot, resolveExternalSlot, hostData, hostRenderer, resolveHostData, trace,
    capabilityPolicy: { ...policy, enableJavaScript: false }, report: onDiagnostics,
    anchors: createHeadingAnchors(document, `local-heading-${instanceId}`),
    footnotes: collectLocalFootnotes(document, instanceId),
    staticRuntime, sdkHostNames, definitions, componentRenderer, componentStyles: document.capabilities?.componentStyles,
  };
  return (
    <LocalLocaleProvider locale={locale}>
      <article ref={rootRef} className="md-document local-document local-static" lang={locale === 'zh' ? 'zh-CN' : 'en'}
        data-rhm-document="" data-rhm-theme={theme.name} data-rhm-snapshot-css={authorCss ? '' : undefined}
        data-render-mode="static" data-color-scheme={scheme} style={{ colorScheme: scheme }} aria-label={t('Static document', '静态文档')}>
        {authorCss && <style data-rhm-author-css="" dangerouslySetInnerHTML={{ __html: authorCss }} />}
        {trace?.observer?.onTrace && <RenderLifecycle trace={trace} />}
        <LocalFontAliasesContext.Provider value={fontAliases}>
          {renderNodes(env, document.nodes, true)}
          {env.footnotes.entries.length > 0 && <EndnotesView entries={env.footnotes.entries} env={env} t={t} titleId={`${instanceId}-footnotes-title`} />}
        </LocalFontAliasesContext.Provider>
      </article>
    </LocalLocaleProvider>
  );
}
