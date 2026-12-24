import { useId } from 'react';
import { ChevronDown } from 'lucide-react';
import type { LocalComponentContext } from '../../react/component-api';
import {
  accentStyle, currentValue, FieldError, LocalError, localColor, optionLabel, PrintValue, staticText, textAttr,
  useAuthorComponentRoot, useComponentView, useDisabled, useValidationField, useWriter,
} from '../../react/component-utils';
import { Select as UiarcSelect } from '../uiarc/select/select';
import selectStyles from '../uiarc/select/select.module.css';
import { dynamicOptions, EmptyOptions } from './options';

export function SelectView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  const domId = useId();
  const { content, mode, t } = view;
  const { write, error } = useWriter(context);
  const label = textAttr(context, 'label', t('Select', '选择'));
  const { disabled, invalid: disabledInvalid } = useDisabled(context);
  const validation = useValidationField(context);
  const options = context.children.options();
  const stored = currentValue(context);
  const current = typeof stored === 'string' ? stored : '';
  const active = options.some((option) => option.value === current)
    ? current
    : dynamicOptions(context) ? '' : options[0]?.value ?? '';
  const activeOption = options.find((option) => option.value === active);
  const activeLabel = activeOption ? optionLabel(context, activeOption) || active : '';

  if (options.length === 0) {
    if (dynamicOptions(context)) {
      return (
        <EmptyOptions authorRoot={authorRoot()}
          className="local-select"
          component="select"
          label={label}
          message={t('No options', '没有选项')}
        />
      );
    }
    return <LocalError message={t('Missing options', '缺少选项')} />;
  }

  if (mode === 'static') {
    return (
      <div
        className="md-control md-select local-select local-static-control"
        {...authorRoot(accentStyle(localColor(content)))}
        data-rmd-part="control"
        data-disabled={disabled || undefined}
      >
        <div className={selectStyles.field} data-rmd-component="select" data-rmd-part="field">
          <label data-rmd-part="label">{label}</label>
          <div
            className={selectStyles.trigger}
            data-rmd-part="trigger"
            data-disabled={disabled || undefined}
          >
            <span className={selectStyles.valueText} data-rmd-part="value">
              <span
                data-local-static-value=""
                data-placeholder={activeLabel ? undefined : ''}
              >
                {staticText(activeLabel)}
              </span>
            </span>
            <span className={selectStyles.chevron} data-rmd-part="chevron" aria-hidden="true">
              <ChevronDown size={16} strokeWidth={1.75} aria-hidden="true" />
            </span>
          </div>
        </div>
      </div>
    );
  }

  // Map every option to an internal key: empty values and authored strings
  // that resemble a sentinel remain distinct without changing stored values.
  const uiOptions = options.map((option, index) => ({
    value: `${domId}-option-${index}`,
    label: optionLabel(context, option) || option.value,
  }));
  const uiValue = uiOptions[Math.max(0, options.findIndex(option => option.value === active))]?.value ?? '';
  const message = disabledInvalid ? t('Cannot compute', '无法计算') : error;
  const errorId = message ? `${domId}-select-error` : undefined;
  return (
    <div
      className="md-control md-select local-select"
      {...authorRoot(accentStyle(localColor(content)))}
      data-rmd-part="control"
    >
      <UiarcSelect
        deferMenu
        key={view.resetToken}
        id={`${domId}-select`}
        label={label}
        options={uiOptions}
        value={uiValue}
        placeholder={t('Select an option', '请选择选项')}
        onValueChange={(next) => {
          const index = uiOptions.findIndex((option) => option.value === next);
          const option = options[index];
          if (option) write(option.value);
        }}
        disabled={disabled}
        invalid={Boolean(message) || validation.invalid}
        describedBy={[validation.describedBy, errorId].filter(Boolean).join(' ') || undefined}
      />
      <FieldError id={errorId} message={message} />
      <PrintValue value={staticText(activeLabel)} />
    </div>
  );
}
