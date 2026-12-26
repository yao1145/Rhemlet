import { useId, type CSSProperties, type ChangeEvent, type CompositionEvent } from 'react';
import type { LocalComponentContext } from '../../react/component-api';
import {
  EMPTY_STATIC_VALUE,
  FieldError,
  PrintValue,
  currentValue,
  displayValue,
  numberAttr,
  rawAttr,
  readBooleanAttr,
  staticText,
  textAttr,
  useAuthorComponentRoot,
  useComponentView,
  useDisabled,
  useSourceAttributes,
  useValidationField,
  useWriter,
} from '../../react/component-utils';
import { textProblem } from '../../react/field-validation';
import { useDraftField, useSubmissionField } from '../../react/use-draft-field';
import { disabledError } from './options';

const lengthProp = (context: LocalComponentContext, name: string): number | undefined =>
  context.content.attrs[name] === undefined ? undefined : Math.max(0, Math.floor(numberAttr(context, name, 0)));

export function InputView(context: LocalComponentContext) {
  const view = useComponentView(context);
  return (
    <TextFieldView
      context={context}
      label={textAttr(context, 'label', view.content.name || view.t('Input', '输入'))}
      email={(rawAttr(view.content, 'type') ?? 'text') === 'email'}
    />
  );
}

export function TextareaView(context: LocalComponentContext) {
  const view = useComponentView(context);
  return (
    <TextFieldView
      context={context}
      label={textAttr(context, 'label', view.t('Text', '文本'))}
      multiline
      rows={Math.min(40, Math.max(1, Math.floor(numberAttr(context, 'rows', 4))))}
    />
  );
}

function TextFieldView({
  context,
  label,
  email = false,
  multiline = false,
  rows,
}: {
  context: LocalComponentContext;
  label: string;
  email?: boolean;
  multiline?: boolean;
  rows?: number;
}) {
  const authorRoot = useAuthorComponentRoot(context);
  const { content, mode, t } = useComponentView(context);
  const domId = useId();
  const sourceAttrs = useSourceAttributes(context);
  const { write, error, setError } = useWriter(context);
  const placeholder = textAttr(context, 'placeholder', '');
  const requiredRead = readBooleanAttr(context, 'required', false);
  const required = requiredRead.ok ? requiredRead.value : false;
  const requiredDynamic = (rawAttr(content, 'required') ?? '').includes('{{');
  const { disabled, invalid: disabledInvalid } = useDisabled(context);
  const validation = useValidationField(context);
  const minLength = lengthProp(context, 'min-length');
  const maxLength = lengthProp(context, 'max-length');
  const display = displayValue(currentValue(context));
  const component = multiline ? 'textarea' : 'input';
  const className = multiline ? 'local-textarea' : `local-input${email ? ' local-input-email' : ''}`;

  const { draft, setDraft, setFocused, touched, setTouched, draftError, setDraftError, composing, pendingDraft } =
    useDraftField(context, display, setError);

  const problemFor = (value: string) => textProblem(value, { required, minLength, maxLength, email }, t);
  useSubmissionField(context, (value) => {
    if (composing.current || (value && typeof value === 'object' && !Array.isArray(value))) return 'invalid';
    const current = displayValue(value);
    const candidate = pendingDraft.current ?? current;
    if (required && candidate === '') return 'required';
    if (candidate !== current) return 'invalid';
  });

  if (mode === 'static') {
    const isEmpty = display.trim() === '';
    return (
      <div {...authorRoot()} className={`md-control local-static-control ${className}`} data-rmd-component={component} data-disabled={disabled || undefined}>
        <span className="md-label">{label}</span>
        <div
          className={`md-text-input local-static-input${multiline ? ' local-static-textarea' : ''}`}
          data-local-static-value=""
          data-empty={isEmpty ? '' : undefined}
          style={multiline && rows ? ({ '--local-static-rows': rows } as CSSProperties) : undefined}
        >
          {isEmpty ? placeholder || EMPTY_STATIC_VALUE : display}
        </div>
      </div>
    );
  }

  const commitIfValid = (value: string) => {
    const problem = problemFor(value);
    if (touched) setDraftError(problem);
    if (!composing.current && problem === null && write(value)) pendingDraft.current = undefined;
  };

  const fieldProps = {
    id: `${domId}-${component}`,
    className: 'md-text-input',
    value: draft,
    placeholder: placeholder || undefined,
    disabled,
    'aria-required': required || undefined,
    'aria-invalid': draftError || error || validation.invalid || !requiredRead.ok ? true : undefined,
    'aria-describedby': validation.describedBy,
    onFocus: () => setFocused(true),
    onBlur: () => {
      setFocused(false);
      setTouched(true);
      const problem = problemFor(draft);
      setDraftError(problem);
      if (!problem && draft !== display && write(draft)) pendingDraft.current = undefined;
    },
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      setDraft(event.target.value);
      setError(null);
      commitIfValid(event.target.value);
    },
    onCompositionStart: () => { composing.current = true; },
    onCompositionEnd: (event: CompositionEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      composing.current = false;
      setDraft(event.currentTarget.value);
      commitIfValid(event.currentTarget.value);
    },
  };

  return (
    <div {...authorRoot()} className={`md-control ${className}`} data-rmd-component={component} {...sourceAttrs}>
      <label className="md-label" htmlFor={fieldProps.id}>{label}</label>
      {multiline ? <textarea {...fieldProps} rows={rows} /> : <input {...fieldProps} type={email ? 'email' : 'text'} />}
      <PrintValue value={staticText(display)} block={multiline} />
      <FieldError message={disabledError(t, disabledInvalid || !requiredRead.ok, draftError ?? error ?? (requiredDynamic && required && display === '' ? t('This field is required', '请填写此字段') : null))} />
    </div>
  );
}
