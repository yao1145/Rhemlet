import { ChevronDown } from 'lucide-react';
import type { LocalComponentContext } from '../../react/component-api';
import {
  FieldError,
  PrintValue,
  accentStyle,
  localColor,
  optionLabel,
  staticText,
} from '../../react/component-utils';
import { Select as UiarcSelect } from '../uiarc/select/select';
import selectStyles from '../uiarc/select/select.module.css';
import { disabledError, dynamicOptions, missingOptionsView, useOptionControl } from './options';

export function SelectView(context: LocalComponentContext) {
  const { authorRoot, view, domId, write, error, label, disabled, disabledInvalid, validation, options, stored } =
    useOptionControl(context, 'Select', '选择');
  const { content, mode, t } = view;
  const current = typeof stored === 'string' ? stored : '';
  const active = options.some((option) => option.value === current)
    ? current
    : dynamicOptions(context) ? '' : options[0]?.value ?? '';
  const activeOption = options.find((option) => option.value === active);
  const activeLabel = activeOption ? optionLabel(context, activeOption) || active : '';

  if (options.length === 0) {
    return missingOptionsView(context, authorRoot(), 'local-select', 'select', label, t);
  }

  const rootClass = `md-control md-select local-select${mode === 'static' ? ' local-static-control' : ''}`;
  if (mode === 'static') {
    return (
      <div className={rootClass} {...authorRoot(accentStyle(localColor(content)))} data-rmd-part="control" data-disabled={disabled || undefined}>
        <div className={selectStyles.field} data-rmd-component="select" data-rmd-part="field">
          <label data-rmd-part="label">{label}</label>
          <div className={selectStyles.trigger} data-rmd-part="trigger" data-disabled={disabled || undefined}>
            <span className={selectStyles.valueText} data-rmd-part="value">
              <span data-local-static-value="" data-placeholder={activeLabel ? undefined : ''}>{staticText(activeLabel)}</span>
            </span>
            <span className={selectStyles.chevron} data-rmd-part="chevron" aria-hidden="true">
              <ChevronDown size={16} strokeWidth={1.75} aria-hidden="true" />
            </span>
          </div>
        </div>
      </div>
    );
  }

  // Map every option to an internal key so empty or sentinel-like strings stay distinct.
  const uiOptions = options.map((option, index) => ({
    value: `${domId}-option-${index}`,
    label: optionLabel(context, option) || option.value,
  }));
  const uiValue = uiOptions[Math.max(0, options.findIndex((option) => option.value === active))]?.value ?? '';
  const message = disabledError(t, disabledInvalid, error);
  const errorId = message ? `${domId}-select-error` : undefined;

  return (
    <div className={rootClass} {...authorRoot(accentStyle(localColor(content)))} data-rmd-part="control">
      <UiarcSelect
        deferMenu
        key={view.resetToken}
        id={`${domId}-select`}
        label={label}
        options={uiOptions}
        value={uiValue}
        placeholder={t('Select an option', '请选择选项')}
        onValueChange={(next) => {
          const option = options[uiOptions.findIndex((item) => item.value === next)];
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
