import { useId } from 'react';
import type { LocalValue } from '../../local/types';
import type { LocalComponentContext } from '../../react/component-api';
import {
  LocalError,
  currentValue,
  rawAttr,
  textAttr,
  useAuthorComponentRoot,
  useComponentView,
  useDisabled,
  useValidationField,
  useWriter,
} from '../../react/component-utils';

/** True when the component reads its options from an `options` expression. */
export const dynamicOptions = (context: LocalComponentContext): boolean =>
  rawAttr(context.content, 'options') !== undefined;

export const disabledError = (
  t: (en: string, zh: string) => string,
  disabledInvalid: boolean,
  error: string | null,
): string | null => (disabledInvalid ? t('Cannot compute', '无法计算') : error);

export function useOptionControl(context: LocalComponentContext, fallbackEn: string, fallbackZh: string) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  const domId = useId();
  const writer = useWriter(context);
  const write: (value: LocalValue, slot?: string) => boolean = writer.write;
  const writeMany: (values: Readonly<Record<string, LocalValue>>) => boolean = writer.writeMany;
  const label = textAttr(context, 'label', view.t(fallbackEn, fallbackZh));
  const { disabled, invalid: disabledInvalid } = useDisabled(context);
  const validation = useValidationField(context);
  const options = context.children.options();
  const stored = currentValue(context);
  return { authorRoot, view, domId, write, writeMany, error: writer.error, setError: writer.setError, label, disabled, disabledInvalid, validation, options, stored };
}

export function EmptyOptions({
  authorRoot,
  className,
  component,
  label,
  message,
}: {
  authorRoot: ReturnType<ReturnType<typeof useAuthorComponentRoot>>;
  className: string;
  component: string;
  label: string;
  message: string;
}) {
  return (
    <div
      {...authorRoot}
      className={`md-control ${className} local-empty-options`}
      data-rmd-component={component}
      data-rmd-empty-options=""
      aria-disabled="true"
    >
      <span className="md-label">{label}</span>
      <span className="md-hint">{message}</span>
    </div>
  );
}

export function missingOptionsView(
  context: LocalComponentContext,
  authorRoot: ReturnType<ReturnType<typeof useAuthorComponentRoot>>,
  className: string,
  component: string,
  label: string,
  t: (en: string, zh: string) => string,
) {
  return dynamicOptions(context)
    ? <EmptyOptions authorRoot={authorRoot} className={className} component={component} label={label} message={t('No options', '没有选项')} />
    : <LocalError message={t('Missing options', '缺少选项')} />;
}

export function StaticCheckboxMark({ checked, variant = 'list' }: { checked: boolean; variant?: 'list' | 'field' }) {
  return (
    <span className="local-static-checkbox" data-checked={checked ? '' : undefined} aria-hidden="true">
      {checked ? variant === 'field' ? (
        <svg className="local-static-check-icon" viewBox="0 0 18 18" width="14" height="14" fill="none" aria-hidden="true">
          <path d="M4.25 9.25 7.25 12.25 13.75 5.75" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : (
        <svg className="local-static-check-icon" viewBox="0 0 18 18" focusable="false">
          <path d="M4.25 9.25 7.25 12.25 13.75 5.75" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : null}
    </span>
  );
}
