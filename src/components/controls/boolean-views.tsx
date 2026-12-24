import { useId, type ChangeEvent } from 'react';
import type { LocalComponentContext } from '../../react/component-api';
import {
  useAuthorComponentRoot,
  PrintValue,
  FieldError,
  accentStyle,
  currentValue,
  localColor,
  textAttr,
  useComponentView,
  useDisabled,
  useSourceAttributes,
  useValidationField,
  useWriter,
} from '../../react/component-utils';

export function ToggleView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  const domId = useId();
  const sourceAttrs = useSourceAttributes(context);
  const { content, mode, t } = view;
  const { write, error } = useWriter(context);
  const label = textAttr(context, 'label', t('Toggle', '开关'));
  const { disabled, invalid: disabledInvalid } = useDisabled(context);
  const validation = useValidationField(context);
  const checked = currentValue(context) === true;
  const stateLabel = checked ? t('On', '开') : t('Off', '关');

  if (mode === 'static') {
    return (
      <div
        className="md-control md-toggle local-toggle local-static-control"
        {...authorRoot(accentStyle(localColor(content)))}
        data-rmd-component="toggle"
        data-disabled={disabled || undefined}
      >
        <div className="md-toggle-label local-static-toggle-row">
          <span className="local-static-switch" data-checked={checked ? '' : undefined} aria-hidden="true">
            <span className="local-static-switch-thumb" />
          </span>
          <span>{label}</span>
          <span className="local-static-sr" data-local-static-value="">{stateLabel}</span>
        </div>
      </div>
    );
  }

  return (
    <div
      className="md-control md-toggle local-toggle"
      {...authorRoot(accentStyle(localColor(content)))}
      data-rmd-component="toggle"
      {...sourceAttrs}
    >
      <label className="md-toggle-label" htmlFor={`${domId}-toggle`}>
        <input
          id={`${domId}-toggle`}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          aria-invalid={validation.invalid || undefined}
          aria-describedby={validation.describedBy}
          onChange={(event: ChangeEvent<HTMLInputElement>) => write(event.target.checked)}
        />
        <span>{label}</span>
      </label>
      <PrintValue value={stateLabel} />
      <FieldError message={disabledInvalid ? t('Cannot compute', '无法计算') : error} />
    </div>
  );
}

export function CheckboxView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  const domId = useId();
  const sourceAttrs = useSourceAttributes(context);
  const { content, mode, t } = view;
  const { write, error } = useWriter(context);
  const label = textAttr(context, 'label', t('Checkbox', '勾选'));
  const { disabled, invalid: disabledInvalid } = useDisabled(context);
  const validation = useValidationField(context);
  const checked = currentValue(context) === true;
  const stateLabel = checked ? t('Checked', '已勾选') : t('Unchecked', '未勾选');

  if (mode === 'static') {
    return (
      <div
        className="md-control local-checkbox local-static-control"
        {...authorRoot(accentStyle(localColor(content)))}
        data-rmd-component="checkbox"
        data-disabled={disabled || undefined}
      >
        <div className="md-toggle-label local-static-toggle-row">
          <span className="local-static-checkbox" data-checked={checked ? '' : undefined} aria-hidden="true">
            {checked ? (
              <svg className="local-static-check-icon" viewBox="0 0 18 18" width="14" height="14" fill="none" aria-hidden="true">
                <path d="M4.25 9.25 7.25 12.25 13.75 5.75" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            ) : null}
          </span>
          <span>{label}</span>
          <span className="local-static-sr" data-local-static-value="">{stateLabel}</span>
        </div>
      </div>
    );
  }

  return (
    <div
      className="md-control local-checkbox"
      {...authorRoot(accentStyle(localColor(content)))}
      data-rmd-component="checkbox"
      {...sourceAttrs}
    >
      <label className="md-toggle-label" htmlFor={`${domId}-checkbox`}>
        <input
          id={`${domId}-checkbox`}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          aria-invalid={validation.invalid || undefined}
          aria-describedby={validation.describedBy}
          onChange={(event: ChangeEvent<HTMLInputElement>) => write(event.target.checked)}
        />
        <span>{label}</span>
      </label>
      <PrintValue value={stateLabel} />
      <FieldError message={disabledInvalid ? t('Cannot compute', '无法计算') : error} />
    </div>
  );
}
