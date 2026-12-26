import { useEffect, useMemo, useRef } from 'react';
import type { Diagnostic, LocalHtmlPolicy } from '../../../local/types';
import { localize, useLocalLocale } from '../../localization';
import type { ExtendedFragmentResult } from '../../../local/html/extended-fragment';
import type { RhemletViewServices } from '../../../engine-plugins';

export interface ExtendedHtmlFragmentProps {
  source: string;
  policy: LocalHtmlPolicy;
  allowedFrameOrigins?: readonly string[];
  inline?: boolean;
  sourceAttributes?: Record<string, string>;
  onDiagnostics?: (items: Diagnostic[]) => void;
}

/** Render sanitized inert HTML in the document and isolate active fragments. */
export function ExtendedHtmlFragmentCore({
  html, source, policy, allowedFrameOrigins, inline, sourceAttributes, onDiagnostics,
}: ExtendedHtmlFragmentProps & Required<Pick<RhemletViewServices, 'html'>>) {
  const locale = useLocalLocale(), granted = policy.enableExtendedHtml === true;
  const result = useMemo<ExtendedFragmentResult>(
    () => granted ? html.fragment(source, policy, Math.max(1_000, source.length * 2 + 10), allowedFrameOrigins) : { diagnostics: [] },
    [html, granted, source, policy, allowedFrameOrigins],
  );
  const report = useRef(onDiagnostics);
  report.current = onDiagnostics;
  useEffect(() => { if (granted && result.diagnostics.length) report.current?.(result.diagnostics); }, [granted, result]);
  const Frame = inline ? 'span' : 'div';
  if (!granted || result.markup === undefined) {
    return (
      <Frame className="local-extended-fragment local-extended-fragment-fallback" data-extended-html="fallback" {...sourceAttributes}>
        <span className="local-fallback local-fallback-block" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{source}</span>
      </Frame>
    );
  }
  if (result.inlineSafe) {
    return <Frame className="local-extended-fragment" data-extended-html="direct" {...sourceAttributes} dangerouslySetInnerHTML={{ __html: result.markup }} />;
  }
  return (
    <Frame className="local-extended-fragment" data-extended-html="sandbox" data-rhm-snapshot-css={policy.enableCss ? '' : undefined} {...sourceAttributes}>
      <iframe
        key={`${Number(policy.enableCss)}${Number(policy.enableJavaScript)}${Number(policy.enableExtendedHtml)}:${source}`}
        className="local-extended-fragment-frame" title={localize(locale, 'Extended HTML fragment', '扩展 HTML 片段')}
        sandbox={html.sandbox(policy)} referrerPolicy="no-referrer" srcDoc={html.frame(result.markup, policy, allowedFrameOrigins)}
        style={{ display: inline ? 'inline-block' : 'block', width: '100%', minHeight: '4rem', border: 0, background: 'transparent', colorScheme: 'light' }}
      />
    </Frame>
  );
}
