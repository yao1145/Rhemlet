import { useState } from 'react';
import type { LocalComponentContext } from '../../react/component-api';
import { FieldError, boolAttr, textAttr, useAuthorComponentRoot, useComponentView } from '../../react/component-utils';

export function PanelView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const { content, runtime, mode, t, render } = useComponentView(context);
  const title = textAttr(context, 'title', '');
  const showReset = boolAttr(context, 'reset', true) && mode !== 'static';
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    try {
      runtime.reset(content);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('Cannot reset', '无法恢复默认'));
    }
  };

  return (
    <section {...authorRoot()} className="md-panel local-panel" aria-label={title || t('Parameter panel', '参数面板')}>
      {title || showReset ? (
        <div className="local-panel-head">
          {title ? <h3 className="md-panel-title local-panel-title">{title}</h3> : <span />}
          {showReset ? (
            <button type="button" className="md-button md-button-quiet local-panel-reset" onClick={reset} aria-label={title ? t(`Reset ${title}`, `${title} 恢复默认`) : t('Reset', '恢复默认')}>
              {t('Reset', '恢复默认')}
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="md-panel-body local-panel-body">{render()}</div>
      <FieldError message={error} />
    </section>
  );
}
