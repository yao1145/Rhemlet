import {
  createContext, useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode,
} from 'react';
import {
  formatLocalDiagnostic, isLocalColor, type Diagnostic, type LocalLocale, type Localize, type LocalValue,
} from './component-primitives';
import {
  formatComponentNumber, scalarText,
  type LocalComponentContext, type LocalComponentContent, type LocalComponentHint, type LocalComponentValue,
} from './component-api';
import { LocalRenderIssue } from './rendering/document/render-issue';

export * from './component-primitives';
export { scalarText };

/** Branch selection for one alternative, keyed by the `<else>` node id. */
export interface LocalBranchSelection {
  readonly elseId: string;
  readonly shown: boolean;
  readonly error: boolean;
}

export const LocalBranchContext = createContext<LocalBranchSelection | null | undefined>(undefined);

/** Convenience view over one public component context. */
export interface LocalComponentView {
  readonly context: LocalComponentContext;
  readonly content: LocalComponentContent;
  readonly props: Readonly<Record<string, LocalComponentValue>>;
  readonly runtime: LocalComponentContext['runtime'];
  readonly bindings: LocalComponentContext['bindings'];
  readonly children: LocalComponentContext['children'];
  readonly mode: LocalComponentContext['mode'];
  readonly visible: boolean;
  readonly disabled: boolean;
  readonly disabledInvalid: boolean;
  readonly resetToken: number;
  readonly t: Localize;
  readonly locale: LocalLocale;
  readonly validation: LocalComponentContext['validation'];
  readonly source: LocalComponentContext['source'];
  readonly navigation: LocalComponentContext['navigation'];
  readonly url: LocalComponentContext['url'];
  readonly report: (diagnostics: Diagnostic[]) => void;
  render(items?: readonly LocalComponentContent[], visible?: boolean): ReactNode;
  renderInline(items?: readonly LocalComponentContent[], visible?: boolean): ReactNode;
}

export function useComponentView(context: LocalComponentContext): LocalComponentView {
  const { content, props, runtime, bindings, children, mode, visible, disabled, disabledInvalid,
    resetToken, validation, source, navigation, url, report } = context;
  return {
    context, content, props, runtime, bindings, children, mode, visible, disabled, disabledInvalid,
    resetToken, t: context.locale.t, locale: context.locale.locale, validation, source, navigation, url, report,
    render: (items, nextVisible) => children.renderItems(items ?? children.items(), nextVisible),
    renderInline: (items, nextVisible) => children.renderInlineItems(items ?? children.items(), nextVisible),
  };
}

export function useWriter(context: LocalComponentContext) {
  const [error, setError] = useState<string | null>(null);
  const { locale, report, bindings } = context;
  const commit = useCallback((result: { ok: boolean; diagnostics: Diagnostic[] }): boolean => {
    if (!result.ok) {
      if (result.diagnostics.length > 0) {
        setError(result.diagnostics.map(item => formatLocalDiagnostic(item, locale.locale)).join('; '));
        report(result.diagnostics);
      } else {
        setError(locale.t('Cannot write this value', '无法写入此值'));
      }
      return false;
    }
    setError(null);
    return true;
  }, [locale, report]);
  const write = useCallback(
    (value: LocalValue, slot = 'value'): boolean => commit(bindings.set(slot, value as LocalComponentValue)),
    [bindings, commit],
  );
  const writeMany = useCallback(
    (values: Readonly<Record<string, LocalValue>>): boolean =>
      commit(bindings.setMany(values as Readonly<Record<string, LocalComponentValue>>)),
    [bindings, commit],
  );
  return { write, writeMany, error, setError };
}

export const useDisabled = (context: LocalComponentContext): { disabled: boolean; invalid: boolean } =>
  ({ disabled: context.disabled, invalid: context.disabledInvalid });

export const useValidationField = (context: LocalComponentContext, item?: LocalComponentContent) =>
  context.validation.fieldFor(item ?? context.content);

export const useValidationHint = (context: LocalComponentContext, item?: LocalComponentContent): LocalComponentHint | null =>
  context.validation.hintFor(item ?? context.content);

export const useSourceAttributes = (context: LocalComponentContext, item?: LocalComponentContent): Record<string, string> =>
  context.source.attributes(item);

export function useResetToken(context: LocalComponentContext, onReset: () => void): void {
  const token = context.resetToken;
  const previous = useRef(token);
  const handler = useRef(onReset);
  handler.current = onReset;
  useEffect(() => {
    if (previous.current !== token) { previous.current = token; handler.current(); }
  }, [token]);
}

/* -------------------------------------------------------------- attributes */

export const rawAttr = (content: LocalComponentContent, name: string): string | undefined => content.attrs[name];

export const componentProp = (context: LocalComponentContext, name: string): LocalComponentValue =>
  context.props[name] ?? null;

function readTextProp(
  props: Readonly<Record<string, LocalComponentValue>>, attrs: Readonly<Record<string, string>>,
  name: string, fallback: string, t: Localize,
): string {
  const value = props[name];
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : fallback;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return attrs[name] !== undefined ? t('Cannot compute', '无法计算') : fallback;
}

/** Resolved text prop with the legacy fallback and failure marker. */
export const textAttr = (context: LocalComponentContext, name: string, fallback = ''): string =>
  readTextProp(context.props, context.content.attrs, name, fallback, context.locale.t);

export function numberAttr(context: LocalComponentContext, name: string, fallback: number): number {
  const value = context.props[name];
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Text prop of a projected child component (e.g. tab/step/option labels). */
export const itemText = (
  context: LocalComponentContext, item: LocalComponentContent, name: string, fallback = '',
): string => readTextProp(item.props, item.attrs, name, fallback, context.locale.t);

/** Boolean prop of a projected child component. */
export function itemBool(
  _context: LocalComponentContext, item: LocalComponentContent, name: string, fallback = false,
): boolean {
  const value = item.props[name];
  return typeof value === 'boolean' ? value : fallback;
}

export type ConstraintRead<T> =
  | { present: false; error: false }
  | { present: true; error: true }
  | { present: true; error: false; value: T };

function readConstraint<T extends LocalComponentValue>(
  context: LocalComponentContext, name: string, guard: (value: LocalComponentValue) => value is T,
): ConstraintRead<T> {
  if (context.content.attrs[name] === undefined) return { present: false, error: false };
  const value = context.props[name];
  return guard(value) ? { present: true, error: false, value } : { present: true, error: true };
}

export const numberConstraint = (context: LocalComponentContext, name: string): ConstraintRead<number> =>
  readConstraint(context, name, (value): value is number => typeof value === 'number' && Number.isFinite(value));

export const dateConstraint = (context: LocalComponentContext, name: string): ConstraintRead<string> =>
  readConstraint(context, name, (value): value is string => typeof value === 'string');

export function readBooleanAttr(
  context: LocalComponentContext, name: string, fallback: boolean,
): { ok: true; value: boolean } | { ok: false } {
  if (context.content.attrs[name] === undefined) return { ok: true, value: fallback };
  const value = context.props[name];
  return typeof value === 'boolean' ? { ok: true, value } : { ok: false };
}

export function boolAttr(context: LocalComponentContext, name: string, fallback = false): boolean {
  const read = readBooleanAttr(context, name, fallback);
  return read.ok ? read.value : fallback;
}

export function toneAttr<T extends string>(
  context: LocalComponentContext, name: string, values: readonly T[], fallback: T,
): { tone: T; error: boolean } {
  const raw = context.content.attrs[name];
  if (raw === undefined) return { tone: fallback, error: false };
  const value = context.props[name];
  if (typeof value === 'string' && (values as readonly string[]).includes(value)) return { tone: value as T, error: false };
  return { tone: fallback, error: /\{\{/.test(raw) };
}

export function localColor(content: LocalComponentContent): string | undefined {
  const value = content.attrs.color?.trim();
  return value && isLocalColor(value) ? value : undefined;
}

export const accentStyle = (color: string | undefined): CSSProperties | undefined => color ? {
  '--local-accent': color,
  '--local-accent-soft': `color-mix(in srgb, ${color} 14%, var(--surface))`,
  '--local-accent-strong': color,
} as CSSProperties : undefined;

/* ------------------------------------------------------------------ values */

export const displayValue = (value: LocalComponentValue): string => scalarText(value) ?? '';

export function currentValue(context: LocalComponentContext): LocalComponentValue {
  try { return context.runtime.get(context.content); } catch { return null; }
}

export function slotNumber(context: LocalComponentContext, slot: string, fallback: number): number {
  try {
    const value = context.runtime.get(context.content, slot);
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

export const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

export function snapToStep(value: number, min: number, max: number, step: number): number {
  const size = Number.isFinite(step) && step > 0 ? step : 1;
  const maxSteps = Math.max(0, Math.floor((max - min) / size + 1e-9));
  const steps = Math.max(0, Math.min(maxSteps, Math.round((value - min) / size)));
  return Number((min + steps * size).toPrecision(15));
}

export function numericRange(
  context: LocalComponentContext, minName: string, maxName: string,
  minFallback: number, maxFallback: number, stepFallback = 1,
): { min: number; max: number; step: number } {
  let min = numberAttr(context, minName, minFallback);
  let max = numberAttr(context, maxName, maxFallback);
  if (min > max) [min, max] = [max, min];
  const rawStep = numberAttr(context, 'step', stepFallback);
  return { min, max, step: Number.isFinite(rawStep) && rawStep > 0 ? rawStep : 1 };
}

/* --------------------------------------------------------------- display */

export const EMPTY_STATIC_VALUE = '—';
export const staticText = (value: string): string => value.trim() === '' ? EMPTY_STATIC_VALUE : value;

const cssProperty = (name: string): string => name.startsWith('--') ? name
  : name.replace(/^ms-?/, '-ms').replace(/[A-Z]/g, char => `-${char.toLowerCase()}`);

function applyOrderedAuthorStyle(element: HTMLElement, defaults: CSSProperties | undefined, source: string) {
  const baseline = element.ownerDocument.createElement('span').style;
  for (const [name, value] of Object.entries(defaults ?? {})) {
    if (value === null || value === undefined) continue;
    const property = cssProperty(name);
    baseline.setProperty(property, String(value));
    if (typeof value === 'number' && !property.startsWith('--') && !baseline.getPropertyValue(property)) {
      baseline.setProperty(property, `${value}px`);
    }
  }
  const base = baseline.cssText;
  element.style.cssText = base + source;
  return () => { element.style.cssText = base; };
}

export function useAuthorComponentRoot(context: LocalComponentContext) {
  const { authorStyle, authorStyleText } = context;
  const ref = useCallback((element: HTMLElement | null) => {
    if (!element || !authorStyle) return;
    // Reapply ordered author declarations so reordering and !important use the native cascade.
    element.style.cssText += Object.entries(authorStyle).map(([name, value]) => `${cssProperty(name)}:${value};`).join('');
  }, [authorStyle]);
  return (defaults?: CSSProperties) => {
    if (authorStyleText) {
      const style = { ...defaults, '--rhm-author-inline': `initial;${authorStyleText}` } as CSSProperties;
      return { style, ref: (element: HTMLElement | null) => element ? applyOrderedAuthorStyle(element, defaults, authorStyleText) : undefined };
    }
    if (!authorStyle) return { style: defaults, ref: undefined };
    const style = { ...defaults } as Record<string, string | number>;
    for (const [name, value] of Object.entries(authorStyle)) { delete style[name]; style[name] = value; }
    return { style: style as CSSProperties, ref };
  };
}

export function StaticValue({ label, value, hint, className = '', multiline = false, authorRoot }: {
  label: string; value: ReactNode; hint?: ReactNode; className?: string; multiline?: boolean;
  authorRoot?: ReturnType<ReturnType<typeof useAuthorComponentRoot>>;
}) {
  return (
    <div className={`md-control local-static-control ${className}`.trim()} {...authorRoot}>
      <span className="md-label">{label}</span>
      <span className={`local-static-value${multiline ? ' local-static-multiline' : ''}`} data-local-static-value="">
        {value}
      </span>
      {hint ? <span className="md-hint">{hint}</span> : null}
    </div>
  );
}

export function PrintValue({ value, block = false }: { value: ReactNode; block?: boolean }) {
  const Tag = block ? 'div' : 'span';
  return (
    <Tag className={block ? 'local-print-value local-print-block' : 'local-print-value'}
      aria-hidden="true" data-local-print-value="">
      {value}
    </Tag>
  );
}

export const FieldError = ({ message, id }: { message: string | null; id?: string }) => !message ? null : (
  <LocalRenderIssue message={message}><span id={id} className="field-error" role="alert">{message}</span></LocalRenderIssue>
);

export function LocalError({ message }: { message?: string }) {
  const detail = message ?? 'Cannot compute';
  return <LocalRenderIssue message={detail}><span className="local-error" role="alert">{detail}</span></LocalRenderIssue>;
}

export const ToneProblem = ({ message }: { message: string }) => (
  <LocalRenderIssue message={message}><span className="local-error local-tone-error" role="status">{message}</span></LocalRenderIssue>
);

export function formatSeconds(seconds: number, t: Localize): string {
  const safe = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(safe / 60);
  const rest = safe % 60;
  return minutes === 0 ? t(`${rest} seconds`, `${rest} 秒`) : `${minutes}:${String(rest).padStart(2, '0')}`;
}

export const formatNumber = (value: number): string => formatComponentNumber(value);

/* -------------------------------------------------------- inline text view */

/** Plain text of a projected inline child list (interpolations evaluated). */
export function inlinePlainText(
  context: LocalComponentContext, items: readonly LocalComponentContent[] | undefined, seen = 0,
): string {
  if (!items || seen > 64) return '';
  let text = '';
  for (const item of items) {
    if (item.kind === 'text' || item.kind === 'inlineCode' || item.kind === 'fallback') text += item.text;
    else if (item.kind === 'break') text += ' ';
    else if (item.kind === 'interpolation') {
      try {
        text += scalarText(context.runtime.evaluate(item.text)) ?? context.locale.t('Cannot compute', '无法计算');
      } catch {
        text += context.locale.t('Cannot compute', '无法计算');
      }
    } else {
      text += inlinePlainText(context, item.children, seen + 1);
    }
  }
  return text;
}

export const optionLabel = (context: LocalComponentContext, option: { content: LocalComponentContent }): string =>
  inlinePlainText(context, option.content.children) || option.content.attrs.value || '';

export const renderInlineNodes = (
  view: LocalComponentView, items: readonly LocalComponentContent[] | undefined, visible = view.visible,
): ReactNode => view.renderInline(items, visible);
