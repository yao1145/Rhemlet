import type { LocalImageResolver, LocalUrlPolicy } from '../react/rendering/document/LocalDocumentView';
import type { Diagnostic, LocalLocale } from '../local/types';
import type { LocalStateFile } from '../local/runtime/state';
import type { LocalColorScheme, LocalThemeDefinition } from '../themes/document-theme';
import { diagnosticsFromError, dispatchStandaloneEvent, errorText, standaloneDiagnostic, tryRun } from './diagnostics';
import { REACTIVE_MD_DIAGNOSTICS_EVENT, REACTIVE_MD_STATE_CHANGE_EVENT } from './events';
import { createStandaloneMount, type ReactiveMDHandle } from './session';

export const REACTIVE_MD_DOC_TAG = 'reactive-md-doc' as const;

// Keep module import safe in DOM-less environments (SSR/docs tooling).
const HTMLElementBase = (
  typeof HTMLElement !== 'undefined' ? HTMLElement : class {}
) as unknown as typeof HTMLElement;

const isAbortError = (error: unknown): boolean =>
  error !== null && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError';

function createElementWith(doc: Document, tag: string, className: string, text?: string): HTMLElement {
  const el = doc.createElement(tag);
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

/**
 * Light-DOM custom element. Complex options are DOM properties, simple options
 * are attributes. The element owns one isolated runtime per instance.
 */
export class ReactiveMDDocElement extends HTMLElementBase {
  static observedAttributes = ['src', 'source', 'locale', 'color-scheme', 'theme'];

  private _source: string | undefined;
  private _state: LocalStateFile | string | undefined;
  private _documentId: string | undefined;
  private _randomSeed: number | undefined;
  private _componentState: unknown;
  private _urlPolicy: LocalUrlPolicy | undefined;
  private _imageResolver: LocalImageResolver | undefined;
  private _themes: readonly LocalThemeDefinition[] | undefined;

  private _connected = false;
  private _generation = 0;
  private _restartScheduled = false;
  private _session: ReactiveMDHandle | null = null;
  private _abort: AbortController | null = null;
  private _stateTimer: ReturnType<typeof setTimeout> | null = null;
  private _pendingState: LocalStateFile | null = null;
  private _cache: { src: string; text: string } | null = null;

  connectedCallback(): void {
    if (this._connected) return;
    this._connected = true;
    this._start();
  }

  disconnectedCallback(): void {
    if (!this._connected) return;
    this._connected = false;
    this._generation += 1;
    this._restartScheduled = false;
    this._abortFetch();
    this._clearStateTimer();
    this._teardown();
    this._cache = null;
  }

  attributeChangedCallback(name: string, oldValue: string | null, newValue: string | null): void {
    if (oldValue === newValue) return;
    if (name === 'src') this._cache = null;
    this._requestRestart();
  }

  private _setAttr(name: string, value: string | null | undefined): void {
    if (value === undefined || value === null) this.removeAttribute(name);
    else this.setAttribute(name, value);
  }

  private _setProp<T>(current: T, next: T, assign: (value: T) => void): void {
    if (next === current) return;
    assign(next);
    this._requestRestart();
  }

  /* ------------------------------------------------------------ attributes */

  get src(): string | undefined { return this.getAttribute('src') ?? undefined; }
  set src(value: string | null | undefined) { this._setAttr('src', value); }

  get theme(): string | undefined { return this.getAttribute('theme') ?? undefined; }
  set theme(value: string | null | undefined) { this._setAttr('theme', value); }

  /* ------------------------------------------------------------ properties */

  get source(): string | undefined {
    return this._source !== undefined ? this._source : this.getAttribute('source') ?? undefined;
  }
  set source(value: string | undefined) {
    this._setProp(this._source, typeof value === 'string' ? value : undefined, (v) => { this._source = v; });
  }

  get state(): LocalStateFile | string | undefined { return this._state; }
  set state(value: LocalStateFile | string | undefined) {
    this._setProp(this._state, value, (v) => { this._state = v; });
  }

  /** Stable identity for component-scoped state. */
  get documentId(): string | undefined { return this._documentId; }
  set documentId(value: string | undefined) {
    this._setProp(this._documentId, typeof value === 'string' ? value : undefined, (v) => { this._documentId = v; });
  }

  /** Document-level component random seed. */
  get randomSeed(): number | undefined { return this._randomSeed; }
  set randomSeed(value: number | undefined) {
    this._setProp(this._randomSeed, typeof value === 'number' ? value : undefined, (v) => { this._randomSeed = v; });
  }

  /** Validated `reactive-md-component-state/v1` sidecar. */
  get componentState(): unknown { return this._componentState; }
  set componentState(value: unknown) {
    this._setProp(this._componentState, value, (v) => { this._componentState = v; });
  }

  get urlPolicy(): LocalUrlPolicy | undefined { return this._urlPolicy; }
  set urlPolicy(value: LocalUrlPolicy | undefined) {
    this._setProp(this._urlPolicy, value, (v) => { this._urlPolicy = v; });
  }

  get imageResolver(): LocalImageResolver | undefined { return this._imageResolver; }
  set imageResolver(value: LocalImageResolver | undefined) {
    this._setProp(this._imageResolver, value, (v) => { this._imageResolver = v; });
  }

  get themes(): readonly LocalThemeDefinition[] | undefined { return this._themes; }
  set themes(value: readonly LocalThemeDefinition[] | undefined) {
    this._setProp(this._themes, value, (v) => { this._themes = v; });
  }

  /* ------------------------------------------------------------- lifecycle */

  private get _locale(): LocalLocale { return this.getAttribute('locale') === 'zh' ? 'zh' : 'en'; }

  private get _colorScheme(): LocalColorScheme {
    const value = this.getAttribute('color-scheme');
    return value === 'light' || value === 'dark' ? value : 'auto';
  }

  private _isCurrent(generation: number): boolean {
    return this._connected && generation === this._generation;
  }

  private _requestRestart(): void {
    if (!this._connected || this._restartScheduled) return;
    this._restartScheduled = true;
    queueMicrotask(() => {
      this._restartScheduled = false;
      if (this._connected) this._start();
    });
  }

  private _start(): void {
    this._generation += 1;
    this._abortFetch();
    this._clearStateTimer();
    this._teardown();
    void this._load(this._generation);
  }

  private async _load(generation: number): Promise<void> {
    const src = this.getAttribute('src')?.trim() ?? '';
    let source = this.source;

    if (src) {
      if (this._cache?.src === src) {
        source = this._cache.text;
      } else {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        this._abort = controller;
        try {
          const response = await fetch(src, controller ? { signal: controller.signal } : {});
          if (!response.ok) throw new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
          const text = await response.text();
          if (!this._isCurrent(generation)) return;
          this._cache = { src, text };
          source = text;
        } catch (error) {
          if (!this._isCurrent(generation) || isAbortError(error)) return;
          this._showError([standaloneDiagnostic('standalone.fetch', `Cannot load "${src}": ${errorText(error)}`)]);
          return;
        } finally {
          if (this._abort === controller) this._abort = null;
        }
      }
    }

    if (!this._isCurrent(generation)) return;
    if (typeof source !== 'string') {
      this._showError([standaloneDiagnostic(
        'standalone.source',
        'The <reactive-md-doc> element requires a "src" attribute or a "source" attribute/property.',
      )]);
      return;
    }

    try {
      const session = createStandaloneMount(this, {
        source,
        state: this._state,
        documentId: this._documentId,
        randomSeed: this._randomSeed,
        componentState: this._componentState,
        locale: this._locale,
        colorScheme: this._colorScheme,
        themes: this._themes,
        urlPolicy: this._urlPolicy,
        imageResolver: this._imageResolver,
      }, {
        theme: this.getAttribute('theme')?.trim() || undefined,
        onDiagnostics: (diagnostics) => this._emitDiagnostics(diagnostics),
        onStateChange: (file) => this._queueState(file),
      });
      // A synchronous diagnostics listener may have disconnected or restarted us.
      if (!this._isCurrent(generation)) {
        tryRun(() => session.unmount());
        return;
      }
      this._session = session;
    } catch (error) {
      this._session = null;
      this._showError(diagnosticsFromError(error));
    }
  }

  private _teardown(): void {
    const session = this._session;
    this._session = null;
    tryRun(session ? () => session.unmount() : undefined);
  }

  private _abortFetch(): void {
    const controller = this._abort;
    this._abort = null;
    tryRun(controller ? () => controller.abort() : undefined);
  }

  private _clearStateTimer(): void {
    if (this._stateTimer !== null) {
      clearTimeout(this._stateTimer);
      this._stateTimer = null;
    }
    this._pendingState = null;
  }

  private _queueState(file: LocalStateFile): void {
    if (!this._connected) return;
    this._pendingState = file;
    if (this._stateTimer !== null) return;
    this._stateTimer = setTimeout(() => {
      this._stateTimer = null;
      const pending = this._pendingState;
      this._pendingState = null;
      if (this._connected && pending) this._dispatch(REACTIVE_MD_STATE_CHANGE_EVENT, pending);
    }, 0);
  }

  private _emitDiagnostics(diagnostics: readonly Diagnostic[]): void {
    if (this._connected && diagnostics.length > 0) this._dispatch(REACTIVE_MD_DIAGNOSTICS_EVENT, diagnostics);
  }

  private _showError(diagnostics: Diagnostic[]): void {
    if (!this._connected) return;
    this._teardown();
    this._clearStateTimer();

    const doc = this.ownerDocument;
    while (this.firstChild) this.removeChild(this.firstChild);

    const box = createElementWith(doc, 'div', 'local-inactive reactive-md-standalone-error');
    box.setAttribute('role', 'alert');
    box.setAttribute('data-reactive-md-error', '');
    box.appendChild(createElementWith(doc, 'p', 'local-inactive-title', this._locale === 'zh'
      ? '无法加载交互文档。'
      : 'This interactive document could not be loaded.'));

    if (diagnostics.length > 0) {
      const list = createElementWith(doc, 'ul', 'local-inactive-list');
      for (const item of diagnostics.slice(0, 12)) {
        const entry = doc.createElement('li');
        entry.textContent = `${item.message} (line ${item.line}, column ${item.column})`;
        list.appendChild(entry);
      }
      box.appendChild(list);
    }

    this.appendChild(box);
    this._emitDiagnostics(diagnostics);
  }

  private _dispatch(name: string, detail: unknown): void {
    if (this._connected) dispatchStandaloneEvent(this.ownerDocument, this, name, detail);
  }
}

/** Register `<reactive-md-doc>` once, and only in a DOM that supports custom elements. */
export function defineReactiveMDDoc(): void {
  if (typeof customElements !== 'undefined' && !customElements.get(REACTIVE_MD_DOC_TAG)) {
    customElements.define(REACTIVE_MD_DOC_TAG, ReactiveMDDocElement);
  }
}

defineReactiveMDDoc();
