import {
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import type { LocalComponentContext } from '../../react/component-api';
import { parsePositiveNumberLiteral } from '../../contracts/number-literal';
import { LocalFontAliasesContext } from '../../react/font-aliases';
import { useTooltipLayoutEffect, useTooltipPopover } from '../../react/tooltip-layer';
import {
  FieldError,
  LocalBranchContext,
  LocalError,
  PrintValue,
  ToneProblem,
  accentStyle,
  boolAttr,
  itemText,
  localColor,
  rawAttr,
  textAttr,
  toneAttr,
  useAuthorComponentRoot,
  useComponentView,
  useResetToken,
  useValidationField,
  useWriter,
} from '../../react/component-utils';

export { PanelView } from './panel';
export { OptionView, ColumnView, EdgeView } from './structural-views';

function useSectionItems(context: LocalComponentContext, name: 'tab' | 'step') {
  const { content } = context;
  const items = content.children.filter((child) => child.kind === 'component' && child.name === name);
  const values = items.map((item, index) => rawAttr(item, 'value') ?? `${name}-${index + 1}`);
  const labels = items.map((item, index) => itemText(context, item, 'label', values[index]));
  const initial = rawAttr(content, 'initial') ?? (name === 'tab' ? values[0] ?? '' : '');
  const first = values.includes(initial) ? initial : values[0] ?? '';
  const stored = context.runtime.get(content);
  const boundValue = typeof stored === 'string' ? stored : '';
  return { items, values, labels, first, boundValue };
}

function StepRail({ ids, activeIndex }: { ids: string[]; activeIndex: number }) {
  const progress = ids.length <= 1 ? 100 : (activeIndex / (ids.length - 1)) * 100;
  return (
    <ol className="local-steps-rail" aria-hidden="true" style={{ '--local-steps-progress': `${progress}%` } as CSSProperties}>
      {ids.map((id, index) => (
        <li key={id} className={`local-steps-dot${index < activeIndex ? ' is-complete' : index === activeIndex ? ' is-current' : ''}`}>
          <span>{index + 1}</span>
        </li>
      ))}
    </ol>
  );
}

const DisclosureChevron = ({ open }: { open: boolean }) => (
  <svg
    className={`local-chevron${open ? ' is-open' : ''}`}
    viewBox="0 0 24 24"
    width="17"
    height="17"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    <path d="m6 9 6 6 6-6" />
  </svg>
);

function ConditionalBranch({
  context,
  shown,
  error,
  className,
  label,
}: {
  context: LocalComponentContext;
  shown: boolean;
  error: boolean;
  className: string;
  label: string;
}) {
  const authorRoot = useAuthorComponentRoot(context)();
  const view = useComponentView(context);
  const container = useRef<HTMLDivElement>(null);
  const wasShown = useRef(shown);
  const hadFocus = useRef(false);

  useEffect(() => {
    if (wasShown.current && !shown) {
      if (hadFocus.current) {
        const target = container.current?.closest('.local-document') as HTMLElement | null;
        if (target) { target.tabIndex = -1; target.focus({ preventScroll: true }); }
      }
      hadFocus.current = false;
    }
    wasShown.current = shown;
  }, [shown]);

  return (
    <>
      {error ? <LocalError message={view.t('Cannot compute', '无法计算')} /> : null}
      <div
        style={authorRoot.style}
        ref={(element) => { container.current = element; authorRoot.ref?.(element); }}
        className={className}
        role="group"
        aria-label={label}
        tabIndex={-1}
        hidden={!shown}
        aria-hidden={!shown}
        onFocus={() => { hadFocus.current = true; }}
        onBlur={(event) => {
          if (!container.current?.contains(event.relatedTarget as Node | null)) hadFocus.current = false;
        }}
      >
        {view.render(undefined, view.visible && shown)}
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ layout */

export function CardView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  const title = textAttr(context, 'title', '');
  return (
    <section {...authorRoot()} className="md-card local-card">
      {title ? <h3 className="md-card-title">{title}</h3> : null}
      <div className="md-card-body">{view.render()}</div>
    </section>
  );
}

export function GridView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  const columns = Math.min(4, Math.max(1, Math.floor(Number(context.props.columns ?? 2) || 2)));
  return <div className="local-grid" {...authorRoot({ '--local-grid-columns': String(columns) } as CSSProperties)}>{view.render()}</div>;
}

export function TabView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  return <div {...authorRoot()} className="local-tabpanel-body">{view.render()}</div>;
}

export const StepsTabView = (context: LocalComponentContext) => TabView(context);

export function TabsView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  const domId = useId();
  const { content, mode, visible, t } = view;
  const { write, error } = useWriter(context);
  const label = textAttr(context, 'label', '');
  const validation = useValidationField(context);
  const { items: tabs, values, labels, first, boundValue } = useSectionItems(context, 'tab');
  const bound = rawAttr(content, 'bind') !== undefined;
  const [selected, setSelected] = useState(first);
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  useResetToken(context, () => setSelected(first));

  if (tabs.length === 0) {
    return <LocalError message={t('Tabs requires at least one tab', '标签页至少需要一个 tab')} />;
  }

  const ariaLabel = label || t('Tabs', '选项卡');
  if (mode === 'static') {
    return (
      <section {...authorRoot()} className="local-tabs local-static-tabs" aria-label={ariaLabel}>
        {label ? <div className="local-tabs-label">{label}</div> : null}
        {tabs.map((tab, index) => (
          <section className="local-static-tab" key={tab.id}>
            <h4 className="local-static-tab-label">{labels[index]}</h4>
            <div className="local-static-tab-body">{view.render(tab.children, visible)}</div>
          </section>
        ))}
      </section>
    );
  }

  const current = bound ? (values.includes(boundValue) ? boundValue : values[0]) : (values.includes(selected) ? selected : values[0]);
  const activeIndex = Math.max(0, values.indexOf(current));
  const selectTab = (value: string) => { if (bound) write(value); else setSelected(value); };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = event.key === 'ArrowRight' ? (activeIndex + 1) % tabs.length
      : event.key === 'ArrowLeft' ? (activeIndex - 1 + tabs.length) % tabs.length
      : event.key === 'Home' ? 0
      : event.key === 'End' ? tabs.length - 1
      : -1;
    if (next < 0) return;
    event.preventDefault();
    if (values[next] !== undefined) { selectTab(values[next]); refs.current[next]?.focus(); }
  };

  return (
    <section {...authorRoot()} className="md-tabs local-tabs" aria-label={ariaLabel} aria-invalid={validation.invalid || undefined} aria-describedby={validation.describedBy}>
      {label ? <div className="local-tabs-label">{label}</div> : null}
      <div className="md-tablist local-tablist" role="tablist" aria-label={ariaLabel} onKeyDown={onKeyDown}>
        {tabs.map((tab, index) => {
          const value = values[index];
          const active = value === current;
          return (
            <button
              key={tab.id}
              ref={(element) => { refs.current[index] = element; }}
              id={`${domId}-tab-${index}`}
              type="button"
              role="tab"
              className={`md-tab local-tab${active ? ' is-selected' : ''}`}
              aria-selected={active}
              aria-controls={`${domId}-panel-${index}`}
              tabIndex={active ? 0 : -1}
              onClick={() => selectTab(value)}
            >
              {labels[index]}
            </button>
          );
        })}
      </div>
      {tabs.map((tab, index) => {
        const active = values[index] === current;
        return (
          <div key={tab.id} id={`${domId}-panel-${index}`} className="md-tabpanel local-tabpanel" role="tabpanel" aria-labelledby={`${domId}-tab-${index}`} tabIndex={0} hidden={!active}>
            <PrintValue block value={labels[index]} />
            {view.render(tab.children, visible && active)}
          </div>
        );
      })}
      <FieldError message={error} />
    </section>
  );
}

export function StepsView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  const domId = useId();
  const { mode, visible, t } = view;
  const { write, error, setError } = useWriter(context);
  const label = textAttr(context, 'label', '');
  const validation = useValidationField(context);
  const { items: steps, values, labels, first, boundValue } = useSectionItems(context, 'step');
  const panelRefs = useRef<Array<HTMLDivElement | null>>([]);
  const focusAfterNavigation = useRef(false);
  useResetToken(context, () => { setError(null); focusAfterNavigation.current = false; });

  const current = values.includes(boundValue) ? boundValue : first;
  const activeIndex = Math.max(0, values.indexOf(current));

  useEffect(() => {
    if (!focusAfterNavigation.current) return;
    focusAfterNavigation.current = false;
    panelRefs.current[activeIndex]?.focus({ preventScroll: true });
  }, [activeIndex, current]);

  if (steps.length === 0) {
    return <LocalError message={t('Steps requires at least one step', '步骤至少需要一个 step')} />;
  }

  const ariaLabel = label || t('Steps', '步骤');
  const statusText = t(`Step ${activeIndex + 1} of ${steps.length}`, `第 ${activeIndex + 1} 步，共 ${steps.length} 步`);
  const railIds = steps.map((step) => step.id);

  if (mode === 'static') {
    return (
      <section {...authorRoot()} className="local-steps local-static-steps" aria-label={ariaLabel}>
        {label ? <div className="local-steps-label">{label}</div> : null}
        <StepRail ids={railIds} activeIndex={activeIndex} />
        <div className="local-steps-nav local-static-steps-nav">
          <span className="local-steps-status" role="status" aria-live="polite">{statusText}</span>
        </div>
        <div className="local-steps-panel" role="group" aria-label={labels[activeIndex]}>{view.render(steps[activeIndex].children, visible)}</div>
      </section>
    );
  }

  const go = (index: number) => {
    if (values[index] === undefined) return;
    focusAfterNavigation.current = true;
    write(values[index]);
  };

  return (
    <section {...authorRoot()} className="local-steps" aria-label={ariaLabel} aria-invalid={validation.invalid || undefined} aria-describedby={validation.describedBy}>
      {label ? <div className="local-steps-label">{label}</div> : null}
      <StepRail ids={railIds} activeIndex={activeIndex} />
      <div className="local-steps-nav">
        <button type="button" className="md-button md-button-secondary local-steps-prev" disabled={activeIndex <= 0} onClick={() => go(activeIndex - 1)}>{t('Previous', '上一步')}</button>
        <span className="local-steps-status" role="status" aria-live="polite">{statusText}</span>
        <button type="button" className="md-button md-button-secondary local-steps-next" disabled={activeIndex >= steps.length - 1} onClick={() => go(activeIndex + 1)}>{t('Next', '下一步')}</button>
      </div>
      {steps.map((step, index) => {
        const active = index === activeIndex;
        return (
          <div key={step.id} id={`${domId}-step-${index}`} ref={(element) => { panelRefs.current[index] = element; }} className="local-steps-panel" role="group" aria-label={labels[index]} tabIndex={-1} hidden={!active}>
            {view.render(step.children, visible && active)}
          </div>
        );
      })}
      <FieldError message={error} />
    </section>
  );
}

export const StepView = () => null;

export function AccordionView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  const label = textAttr(context, 'label', '');
  return (
    <div {...authorRoot()} className="local-accordion" role="group" aria-label={label || view.t('Accordion', '折叠面板')}>
      {label ? <div className="local-accordion-label">{label}</div> : null}
      {view.render()}
    </div>
  );
}

export function DisclosureView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  const domId = useId();
  const { mode, visible, t } = view;
  const label = textAttr(context, 'label', t('Details', '折叠内容'));
  const initialOpen = boolAttr(context, 'open', false);
  const [open, setOpen] = useState(initialOpen);
  useResetToken(context, () => setOpen(initialOpen));

  if (mode === 'static') {
    return (
      <section {...authorRoot()} className="local-disclosure local-static-disclosure">
        <h3 className="local-disclosure-heading">
          <span className="local-disclosure-trigger local-static-disclosure-trigger">
            <span className="local-disclosure-label">{label}</span>
            <DisclosureChevron open />
          </span>
        </h3>
        <div className="local-disclosure-panel"><div className="local-disclosure-body">{view.render()}</div></div>
      </section>
    );
  }

  const triggerId = `${domId}-disclosure-trigger`;
  const panelId = `${domId}-disclosure-panel`;
  return (
    <div {...authorRoot()} className="local-disclosure">
      <h3 className="local-disclosure-heading">
        <button id={triggerId} type="button" className="local-disclosure-trigger" data-rmd-appearance="custom" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((value) => !value)}>
          <span className="local-disclosure-label">{label}</span>
          <DisclosureChevron open={open} />
        </button>
        <PrintValue value={label} />
      </h3>
      <div id={panelId} className="local-disclosure-panel" role="region" aria-labelledby={triggerId} hidden={!open} inert={!open}>
        <div className="local-disclosure-body">{view.render(undefined, visible)}</div>
      </div>
    </div>
  );
}

export function IfView(context: LocalComponentContext) {
  const whenValue = context.props.when;
  return (
    <ConditionalBranch
      context={context}
      shown={typeof whenValue === 'boolean' && whenValue}
      error={rawAttr(context.content, 'when') !== undefined && typeof whenValue !== 'boolean'}
      className="local-if md-if"
      label={context.locale.t('Conditional content', '条件内容')}
    />
  );
}

/**
 * Alternative branch. The renderer provides the decision for this node only,
 * so a detached branch cannot use an ancestor chain's selection.
 */
export function ElseView(context: LocalComponentContext) {
  const branch = useContext(LocalBranchContext);
  const selection = branch?.elseId === context.content.id ? branch : null;
  return (
    <ConditionalBranch
      context={context}
      shown={selection?.shown === true}
      error={Boolean(selection?.error)}
      className="local-if md-if local-else"
      label={context.locale.t('Alternative content', '否则内容')}
    />
  );
}

/* --------------------------------------------------------------- feedback */

export function AlertView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  const title = textAttr(context, 'title', '');
  const { tone, error } = toneAttr(context, 'tone', ['info', 'success', 'warning', 'error'] as const, 'info');
  return (
    <>
      {error ? <ToneProblem message={view.t('Invalid tone; using the default style', '色调无效，已使用默认样式')} /> : null}
      <div className={`md-alert md-alert-${tone} local-alert local-alert-${tone}`} role={tone === 'warning' || tone === 'error' ? 'alert' : 'status'} {...authorRoot()}>
        {title ? <div className="md-alert-title local-alert-title">{title}</div> : null}
        <div className="md-alert-body local-alert-body">{view.render()}</div>
      </div>
    </>
  );
}

export function BadgeView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  const { tone, error } = toneAttr(context, 'tone', ['neutral', 'success', 'warning'] as const, 'neutral');
  const color = localColor(view.content);
  return (
    <>
      {error ? <ToneProblem message={view.t('Invalid tone; using the default style', '色调无效，已使用默认样式')} /> : null}
      <span className={`md-badge md-badge-${tone} local-badge`} {...authorRoot(color ? { color } : undefined)}>
        <span className="md-badge-label">{view.renderInline()}</span>
      </span>
    </>
  );
}

export function TooltipView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  const domId = useId();
  const { mode, t } = view;
  const text = textAttr(context, 'text', t('Tooltip', '提示'));
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLSpanElement>(null);
  const bubbleRef = useRef<HTMLSpanElement>(null);
  const bubbleId = `${domId}-tooltip`;
  const shown = open && context.visible && mode !== 'static';
  useTooltipPopover(bubbleRef, shown);
  useEffect(() => setOpen(false), [context.visible, context.resetToken, mode]);

  useTooltipLayoutEffect(() => {
    const bubble = bubbleRef.current;
    const trigger = triggerRef.current;
    if (!shown || !bubble || !trigger) return;
    const position = () => {
      const rect = bubble.getBoundingClientRect();
      const anchor = trigger.getBoundingClientRect();
      const gap = Number.parseFloat(getComputedStyle(bubble).getPropertyValue('--space-2')) || 8;
      const above = anchor.top - rect.height - gap;
      bubble.style.left = `${Math.max(8, Math.min(anchor.left, window.innerWidth - rect.width - 8))}px`;
      bubble.style.top = `${above >= 8 ? above : Math.max(8, Math.min(anchor.bottom + gap, window.innerHeight - rect.height - 8))}px`;
    };
    position();
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, { capture: true, passive: true });
    const observer = new ResizeObserver(position);
    observer.observe(trigger);
    observer.observe(bubble);
    return () => {
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      observer.disconnect();
    };
  }, [shown, text]);

  if (mode === 'static') {
    return (
      <span {...authorRoot()} className="local-tooltip local-static-tooltip">
        <span className="local-tooltip-trigger">{view.renderInline()}</span>
        <span className="md-tooltip local-tooltip-bubble is-visible" role="note">{text}</span>
      </span>
    );
  }

  return (
    <span {...authorRoot()} className="local-tooltip" onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
      <span
        className="local-tooltip-trigger"
        ref={triggerRef}
        tabIndex={0}
        aria-describedby={bubbleId}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(event: KeyboardEvent<HTMLSpanElement>) => {
          if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); }
        }}
      >
        {view.renderInline()}
      </span>
      {/* Manual popover keeps the bubble in the top layer while staying in the document theme subtree. */}
      <span id={bubbleId} ref={bubbleRef} role="tooltip" popover="manual" className={`md-tooltip local-tooltip-bubble${shown ? ' is-visible' : ''}`}>
        {text}
      </span>
      <PrintValue value={text} />
    </span>
  );
}

/* ------------------------------------------------------ inline additions */

export function JumpView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  const domId = useId();
  const { content, mode, t } = view;
  const feedbackId = `${domId}-jump-feedback`;
  const [message, setMessage] = useState<string | null>(null);
  const to = rawAttr(content, 'to') ?? '';
  const target = view.navigation.targetId(to);
  const appearance = rawAttr(content, 'appearance') === 'button' ? 'button' : 'link';
  const color = localColor(content);
  const allowed = target !== undefined && view.navigation.allowed(to);
  useResetToken(context, () => setMessage(null));

  if (mode === 'static') {
    return allowed && target
      ? <a href={`#${target}`} className="local-jump local-jump-link local-jump-static" {...authorRoot(accentStyle(color))}>{view.renderInline()}</a>
      : <span className="local-jump local-jump-static-blocked" {...authorRoot(accentStyle(color))}>{view.renderInline()}</span>;
  }

  const onJump = (event: ReactMouseEvent<HTMLAnchorElement>) => {
    if (!allowed || !target) {
      event.preventDefault();
      setMessage(target ? t('Jump is blocked by the host', '跳转已被主机策略阻止') : t('Jump target not found', '找不到跳转目标'));
      return;
    }
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const result = view.navigation.jump(to);
    setMessage(
      result === 'missing' ? t('Jump target not found', '找不到跳转目标')
        : result === 'hidden' ? t('Jump target is hidden', '跳转目标当前隐藏')
        : null,
    );
  };

  return (
    <>
      <a
        href={allowed && target ? `#${target}` : '#'}
        className={appearance === 'button' ? 'local-jump local-jump-button md-button md-button-secondary' : 'local-jump local-jump-link'}
        {...authorRoot(accentStyle(color))}
        data-local-custom-color={color ? 'true' : undefined}
        data-local-target-missing={target ? undefined : 'true'}
        data-local-jump-blocked={target && !allowed ? 'true' : undefined}
        aria-describedby={message ? feedbackId : undefined}
        onClick={onJump}
      >
        {view.renderInline()}
      </a>
      {message ? <span id={feedbackId} className="local-jump-feedback" role="status" aria-live="polite">{message}</span> : null}
    </>
  );
}

export function AnchorView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const id = useComponentView(context).navigation.anchorId();
  return id ? <span {...authorRoot()} className="local-anchor" id={id} data-local-anchor="" /> : null;
}

export function TextView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  const fontAliases = useContext(LocalFontAliasesContext);
  const color = localColor(view.content);
  const size = rawAttr(view.content, 'size');
  const fontSize = size === undefined ? undefined : parsePositiveNumberLiteral(size);
  const font = rawAttr(view.content, 'font');
  const family = font && fontAliases && Object.hasOwn(fontAliases, font) ? fontAliases[font] : undefined;
  const fontFamily = family === undefined ? undefined : `"${family}", var(--font-sans, sans-serif)`;
  const style = color || fontSize !== undefined || fontFamily ? { color, fontSize, fontFamily } : undefined;
  return (
    <span className="local-text" data-text-size={fontSize === undefined ? size : undefined} data-text-font={font} {...authorRoot(style)}>
      {view.renderInline()}
    </span>
  );
}

export function SectionView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  const color = localColor(view.content);
  return <div className="local-section" {...authorRoot(color ? { color } : undefined)}>{view.render()}</div>;
}

/* ------------------------------------------------------------- validation */

export function ValidationView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  const hint = context.validation.hintFor(context.content);
  if (!hint) return null;
  const failed = hint.failed || hint.error;
  const announce = view.visible && failed;
  return (
    <span
      {...authorRoot()}
      id={hint.id}
      className="local-validation-hint"
      data-local-validation={hint.error ? 'error' : hint.failed ? 'failed' : 'passed'}
      role={announce ? 'status' : undefined}
      aria-live={announce ? 'polite' : undefined}
    >
      {failed ? hint.message : null}
    </span>
  );
}
