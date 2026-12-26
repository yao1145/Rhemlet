import { useId, type ChangeEvent } from 'react';
import type { LocalComponentContext } from '../../react/component-api';
import {
  FieldError,
  PrintValue,
  accentStyle,
  currentValue,
  localColor,
  textAttr,
  useAuthorComponentRoot,
  useComponentView,
  useDisabled,
  useSourceAttributes,
  useValidationField,
  useWriter,
} from '../../react/component-utils';
import { StaticCheckboxMark, disabledError } from './options';

interface BooleanControlSpec {
  component: 'toggle' | 'checkbox';
  className: string;
  labelEn: string;
  labelZh: string;
  onEn: string;
  onZh: string;
  offEn: string;
  offZh: string;
}

const TOGGLE_SPEC: BooleanControlSpec = {
  component: 'toggle',
  className: 'md-control md-toggle local-toggle',
  labelEn: 'Toggle', labelZh: '开关',
  onEn: 'On', onZh: '开',
  offEn: 'Off', offZh: '关',
};

const CHECKBOX_SPEC: BooleanControlSpec = {
  component: 'checkbox',
  className: 'md-control local-checkbox',
  labelEn: 'Checkbox', labelZh: '勾选',
  onEn: 'Checked', onZh: '已勾选',
  offEn: 'Unchecked', offZh: '未勾选',
};

function BooleanControlView(context: LocalComponentContext, spec: BooleanControlSpec) {
  const authorRoot = useAuthorComponentRoot(context);
  const { content, mode, t } = useComponentView(context);
  const domId = useId();
  const sourceAttrs = useSourceAttributes(context);
  const { write, error } = useWriter(context);
  const label = textAttr(context, 'label', t(spec.labelEn, spec.labelZh));
  const { disabled, invalid: disabledInvalid } = useDisabled(context);
  const validation = useValidationField(context);
  const checked = currentValue(context) === true;
  const stateLabel = checked ? t(spec.onEn, spec.onZh) : t(spec.offEn, spec.offZh);
  const rootProps = { ...authorRoot(accentStyle(localColor(content))), 'data-rmd-component': spec.component };

  if (mode === 'static') {
    return (
      <div className={`${spec.className} local-static-control`} {...rootProps} data-disabled={disabled || undefined}>
        <div className="md-toggle-label local-static-toggle-row">
          {spec.component === 'toggle' ? (
            <span className="local-static-switch" data-checked={checked ? '' : undefined} aria-hidden="true">
              <span className="local-static-switch-thumb" />
            </span>
          ) : (
            <StaticCheckboxMark checked={checked} variant="field" />
          )}
          <span>{label}</span>
          <span className="local-static-sr" data-local-static-value="">{stateLabel}</span>
        </div>
      </div>
    );
  }

  const inputId = `${domId}-${spec.component}`;
  return (
    <div className={spec.className} {...rootProps} {...sourceAttrs}>
      <label className="md-toggle-label" htmlFor={inputId}>
        <input
          id={inputId}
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
      <FieldError message={disabledError(t, disabledInvalid, error)} />
    </div>
  );
}

export const ToggleView = (context: LocalComponentContext) => BooleanControlView(context, TOGGLE_SPEC);
export const CheckboxView = (context: LocalComponentContext) => BooleanControlView(context, CHECKBOX_SPEC);
