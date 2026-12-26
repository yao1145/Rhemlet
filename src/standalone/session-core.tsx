import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import type { ComponentType } from 'react';
import type { LocalDocumentViewProps, LocalImageResolver, LocalUrlPolicy } from '../react/rendering/document/LocalDocumentViewCore';
import type { Diagnostic, LocalCompileOptions, LocalLocale, LocalRuntime } from '../local/types';
import { restoreLocalRuntimeValues } from '../local/runtime/runtime-core';
import {
  captureLocalMacroState,
  exportLocalState,
  type LocalMacroStateFile,
  type LocalStateFile,
  type LocalStateGenerator,
} from '../local/runtime/state-core';
import type { LocalColorScheme, LocalThemeDefinition } from '../themes/document-theme';
import type { LocalReactConfig } from '../react/sdk-core';
import type { LocalExtensionRequirements } from '../sdk/types';
import type { LocalStyleResource } from '../sdk/theme';
import { LOCAL_STYLE_LAYER_ORDER } from '../themes/contract';
import { validateLocalExtensionRequirements } from '../export/contract-check';
import type { LocalRestorationRequirements } from '../export/restoration';
import { checkRestorationRequirements } from '../export/restoration-core';
import { readLocalExportResources } from '../export/resources';
import {
  diagnosticsFromError,
  dispatchStandaloneEvent,
  errorText,
  ReactiveMDMountError,
  standaloneDiagnostic,
  tryRun,
} from './diagnostics';
import { REACTIVE_MD_DIAGNOSTICS_EVENT } from './events';
import { DATA_IMAGE, MAX_IMAGES, parsePayload } from './payload-core';
import { prepareWithServices } from './prepare-core';
import type { StandaloneServices } from './services';
import { REACTIVE_MD_STANDALONE_GENERATOR } from './version';

export interface ReactiveMDMountOptions {
  source: string;
  state?: LocalStateFile | string;
  macroState?: LocalMacroStateFile | string;
  locale?: LocalLocale;
  colorScheme?: LocalColorScheme;
  themes?: readonly LocalThemeDefinition[];
  urlPolicy?: LocalUrlPolicy;
  imageResolver?: LocalImageResolver;
  images?: Readonly<Record<string, string>>;
  hydrate?: boolean;
  generator?: LocalStateGenerator;
  compileOptions?: LocalCompileOptions;
  reactConfig?: LocalReactConfig;
  extensions?: LocalExtensionRequirements;
  restoration?: LocalRestorationRequirements;
  resources?: readonly LocalStyleResource[];
  documentId?: string;
  randomSeed?: number;
  componentState?: unknown;
}

export interface ReactiveMDHandle {
  element: HTMLElement;
  getState(): LocalStateFile;
  getMacroState(): LocalMacroStateFile | undefined;
  unmount(): void;
}

/** Internal hooks used by the Web Component; not part of the public mount API. */
export interface StandaloneHostHooks {
  legacyPayload?: boolean;
  offlineIr?: string;
  theme?: string;
  onDiagnostics?: (diagnostics: Diagnostic[]) => void;
  onStateChange?: (state: LocalStateFile) => void;
}

export const REACTIVE_MD_MOUNTED_ATTRIBUTE = 'data-reactive-md-mounted';
const AUTO_MOUNT_SELECTOR = 'script[type="application/reactive-md+json"][data-reactive-md-auto]';
const mountedElements = new WeakSet<HTMLElement>();

export function isReactiveMDMounted(element: HTMLElement): boolean {
  return mountedElements.has(element) || element.hasAttribute(REACTIVE_MD_MOUNTED_ATTRIBUTE);
}

function failMount(message: string, code: string, detail: string): never {
  throw new ReactiveMDMountError(message, [standaloneDiagnostic(code, detail)]);
}

function imageCallbacks(images: Readonly<Record<string, string>> | undefined): {
  urlPolicy?: LocalUrlPolicy;
  imageResolver?: LocalImageResolver;
} {
  if (!images) return {};
  const verified = new Map<string, string>();
  for (const [url, data] of Object.entries(images).slice(0, MAX_IMAGES)) {
    if (typeof url === 'string' && url.length > 0 && typeof data === 'string' && DATA_IMAGE.test(data)) {
      verified.set(url, data);
    }
  }
  if (verified.size === 0) return {};
  return {
    urlPolicy: (url, kind) => kind === 'link' || /^data:image\//i.test(url) || verified.has(url),
    imageResolver: (url) => /^data:image\//i.test(url) ? url : verified.get(url) ?? null,
  };
}

/** Collect static-first fallback markers a frame after hydration. */
function clearStaticFirstMarkers(element: HTMLElement): () => void {
  const clean = (): void => {
    const article = element.querySelector('article.local-document');
    if (article) {
      article.classList.remove('local-static-first', 'reactive-md-static-first', 'reactive-md-hydrating');
      article.removeAttribute('data-static-first');
      article.removeAttribute('data-reactive-md-static-first');
    }
    element.classList.remove('local-static-first', 'reactive-md-static-first');
    element.removeAttribute('data-static-first');
  };
  if (typeof requestAnimationFrame !== 'function') {
    clean();
    return () => {};
  }
  let second = 0;
  const first = requestAnimationFrame(() => {
    clean();
    second = requestAnimationFrame(clean);
  });
  return () => {
    if (typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(first);
      if (second) cancelAnimationFrame(second);
    }
  };
}

/**
 * Mount a compiled document and wrap the live runtime in a disposable handle.
 */
export function createStandaloneMountWithView(
  services: StandaloneServices,
  element: HTMLElement,
  options: ReactiveMDMountOptions,
  DocumentView: ComponentType<LocalDocumentViewProps>,
  hooks: StandaloneHostHooks = {},
): ReactiveMDHandle {
  if (!element || typeof element !== 'object' || !('nodeType' in element) || !element.hasAttribute) {
    failMount('Cannot mount a Reactive MD document: element must be an HTMLElement.', 'standalone.element', 'element must be an HTMLElement.');
  }
  if (isReactiveMDMounted(element)) {
    failMount('Cannot mount a Reactive MD document: this element is already mounted.', 'standalone.mount', 'The target element already hosts a Reactive MD document.');
  }
  if (!options || typeof options !== 'object') {
    failMount('Cannot mount a Reactive MD document: options are required.', 'standalone.options', 'mount requires an options object with a source string.');
  }

  let compileOptions = options.compileOptions;
  if (options.reactConfig) {
    if (compileOptions?.hostComponents !== undefined || options.themes !== undefined) {
      failMount('Conflicting extension registration.', 'local.extension.config', 'reactConfig cannot be combined with hostComponents or themes.');
    }
    if (compileOptions?.config && services.readConfig(compileOptions.config).key !== options.reactConfig.config.key) {
      failMount('The export configuration differs from the installed bundle.', 'local.extension.config', 'Compile configuration does not match installed implementations.');
    }
    compileOptions = { ...compileOptions, config: options.reactConfig.config };
  }
  const requirementErrors = validateLocalExtensionRequirements(options.extensions, options.reactConfig?.config, services.assembly.readConfig);
  if (requirementErrors.length) throw new ReactiveMDMountError('Extension requirements are not satisfied.', requirementErrors);
  const restorationErrors = checkRestorationRequirements(services.readConfig, options.restoration, {
    config: options.reactConfig?.config ?? compileOptions?.config,
    source: options.source,
    resources: options.resources,
  });
  if (restorationErrors.length) throw new ReactiveMDMountError('Restoration requirements are not satisfied.', restorationErrors);
  const styleResources = readLocalExportResources(options.resources ?? []);
  if (styleResources.diagnostics.length) throw new ReactiveMDMountError('Style resources are invalid.', styleResources.diagnostics);

  const prepared = prepareWithServices(
    services,
    options.source,
    options.state,
    hooks.theme,
    compileOptions,
    (document) => {
      const errors = [
        ...validateLocalExtensionRequirements(document.extensions, options.reactConfig?.config, services.assembly.readConfig),
        ...checkRestorationRequirements(services.readConfig, options.restoration, {
          config: options.reactConfig?.config ?? compileOptions?.config,
          source: options.source,
          resources: options.resources,
          document,
        }),
      ];
      if (errors.length) throw new ReactiveMDMountError('Installed contracts must match before state recovery.', errors);
    },
    hooks.legacyPayload,
    options.macroState,
    hooks.offlineIr,
  );
  const compiledRequirements = validateLocalExtensionRequirements(prepared.document.extensions, options.reactConfig?.config, services.assembly.readConfig);
  if (compiledRequirements.length) throw new ReactiveMDMountError('Installed extension implementations are required.', compiledRequirements);

  const mountedConfig = compileOptions?.config;
  const runtimeConfigKey = mountedConfig?.key ?? prepared.document.componentConfigKey;
  const legacyConfigKeys = mountedConfig?.legacyKeys.map((entry) => entry.key) ?? [];

  let runtime: LocalRuntime;
  try {
    runtime = services.createRuntime(prepared.document, {
      documentId: options.documentId,
      randomSeed: options.randomSeed,
      componentState: options.componentState,
      ...(runtimeConfigKey === undefined ? {} : { configKey: runtimeConfigKey }),
      ...(legacyConfigKeys.length === 0 ? {} : { legacyConfigKeys }),
    });
  } catch (error) {
    failMount('Cannot mount a Reactive MD document: the interactive runtime could not be created.', 'standalone.runtime', errorText(error));
  }
  if (prepared.restoredValues) {
    const errors = restoreLocalRuntimeValues(runtime!, prepared.restoredValues);
    if (errors.length) {
      runtime!.dispose();
      throw new ReactiveMDMountError('Cannot mount a Reactive MD document: macro state restoration failed.', errors);
    }
  }

  const generator = options.generator ?? REACTIVE_MD_STANDALONE_GENERATOR;
  const capture = (): LocalStateFile => exportLocalState(runtime, generator);

  let initialState: LocalStateFile;
  try {
    initialState = capture();
  } catch (error) {
    tryRun(() => runtime.dispose());
    failMount('Cannot mount a Reactive MD document: the initial state could not be captured.', 'standalone.state', errorText(error));
  }

  let disposed = false;
  const handleDiagnostics = (diagnostics: Diagnostic[]): void => {
    if (!disposed) tryRun(hooks.onDiagnostics ? () => hooks.onDiagnostics!(diagnostics) : undefined);
  };
  let serviceDiagnostics: readonly Diagnostic[] = [];
  try { serviceDiagnostics = runtime.services?.state.diagnostics() ?? []; } catch { /* ignore */ }

  const embeddedImages = imageCallbacks(options.images);
  const hydrating = options.hydrate === true && element.hasChildNodes();
  const view = (
    <DocumentView
      document={prepared.document}
      capabilityGrants={compileOptions}
      runtime={runtime}
      onDiagnostics={handleDiagnostics}
      urlPolicy={options.urlPolicy ?? embeddedImages.urlPolicy}
      locale={options.locale ?? 'en'}
      themes={options.themes}
      reactConfig={options.reactConfig}
      colorScheme={options.colorScheme ?? 'auto'}
      mode="interactive"
      staticFirst={hydrating}
      imageResolver={options.imageResolver ?? embeddedImages.imageResolver}
    />
  );

  if (!hydrating) while (element.firstChild) element.removeChild(element.firstChild);

  let root: Root | null = null;
  const installedStyles: HTMLStyleElement[] = [];
  try {
    const styleParent = element.ownerDocument.head ?? element.ownerDocument.documentElement;
    for (const [index, resource] of styleResources.resources.entries()) {
      const style = element.ownerDocument.createElement('style');
      style.setAttribute('data-reactive-md-resource', resource.id);
      style.textContent = index === 0 ? `${LOCAL_STYLE_LAYER_ORDER}\n${resource.css}` : resource.css;
      styleParent.appendChild(style);
      installedStyles.push(style);
    }
    root = hydrating ? hydrateRoot(element, view) : createRoot(element);
    if (!hydrating) root.render(view);
  } catch (error) {
    installedStyles.forEach((style) => style.remove());
    tryRun(() => root?.unmount());
    tryRun(() => runtime.dispose());
    throw new ReactiveMDMountError(
      'Cannot mount a Reactive MD document: React could not render the document.',
      diagnosticsFromError(error, 'standalone.render'),
    );
  }

  mountedElements.add(element);
  element.setAttribute(REACTIVE_MD_MOUNTED_ATTRIBUTE, '');
  element.setAttribute('data-reactive-md-compile', prepared.precompiled ? 'precompiled' : 'source');

  const emitState = (): void => {
    if (disposed || !hooks.onStateChange) return;
    let file: LocalStateFile;
    try { file = capture(); } catch { return; }
    tryRun(() => hooks.onStateChange!(file));
  };
  const unsubscribe = hooks.onStateChange ? runtime.subscribe(emitState) : () => {};
  tryRun(hooks.onStateChange ? () => hooks.onStateChange!(initialState!) : undefined);
  if (prepared.diagnostics.length > 0) handleDiagnostics(prepared.diagnostics);
  if (serviceDiagnostics.length > 0) handleDiagnostics([...serviceDiagnostics]);

  const cleanupStaticFirst = hydrating ? clearStaticFirstMarkers(element) : () => {};

  const unmount = (): void => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    cleanupStaticFirst();
    installedStyles.forEach((style) => style.remove());
    tryRun(() => root?.unmount());
    tryRun(() => runtime.dispose());
    mountedElements.delete(element);
    if (element.getAttribute(REACTIVE_MD_MOUNTED_ATTRIBUTE) === '') {
      element.removeAttribute(REACTIVE_MD_MOUNTED_ATTRIBUTE);
      element.removeAttribute('data-reactive-md-compile');
    }
  };

  return {
    element,
    getState(): LocalStateFile {
      if (disposed) throw new Error('This Reactive MD document has been unmounted.');
      return capture();
    },
    getMacroState(): LocalMacroStateFile | undefined {
      if (disposed) throw new Error('This Reactive MD document has been unmounted.');
      return runtime.document.macroConfigKey ? captureLocalMacroState(runtime) : undefined;
    },
    unmount,
  };
}

function reportAutoDiagnostics(doc: Document, target: EventTarget, diagnostics: Diagnostic[]): void {
  if (typeof console !== 'undefined' && typeof console.error === 'function') {
    tryRun(() => console.error(`Reactive MD: ${diagnostics.map((item) => `[${item.code}] ${item.message}`).join(' ')}`));
  }
  dispatchStandaloneEvent(doc, target, REACTIVE_MD_DIAGNOSTICS_EVENT, diagnostics);
}

function isHtmlElement(target: Element, doc: Document): target is HTMLElement {
  const HtmlElementCtor = doc.defaultView?.HTMLElement;
  return HtmlElementCtor ? target instanceof HtmlElementCtor : target.namespaceURI === 'http://www.w3.org/1999/xhtml';
}

/**
 * Scan the document once for `application/reactive-md+json` auto-mount payloads.
 */
export function mountAllWithView(
  services: StandaloneServices,
  DocumentView: ComponentType<LocalDocumentViewProps>,
  root?: ParentNode,
  host: Pick<ReactiveMDMountOptions, 'reactConfig'> = {},
): ReactiveMDHandle[] {
  if (typeof document === 'undefined') return [];
  const scope = root ?? document;
  const scopeNode = scope as Node;
  const doc = scopeNode.nodeType === 9 ? (scope as Document) : scopeNode.ownerDocument ?? document;
  const handles: ReactiveMDHandle[] = [];

  let scripts: HTMLScriptElement[];
  try {
    scripts = Array.from(scope.querySelectorAll<HTMLScriptElement>(AUTO_MOUNT_SELECTOR));
  } catch {
    return handles;
  }

  for (const script of scripts) {
    const report = (target: EventTarget, code: string, message: string) =>
      reportAutoDiagnostics(doc, target, [standaloneDiagnostic(code, message)]);
    let parsed: ReturnType<typeof parsePayload>;
    try {
      parsed = parsePayload(services, JSON.parse(script.textContent ?? ''));
    } catch (error) {
      report(script, 'standalone.payload.json', `The reactive-md payload is not valid JSON: ${errorText(error)}`);
      continue;
    }
    if (!parsed.ok) {
      reportAutoDiagnostics(doc, script, parsed.diagnostics);
      continue;
    }

    const { payload } = parsed;
    const fragment = scope as Partial<DocumentFragment>;
    const target = (typeof fragment.getElementById === 'function' ? fragment.getElementById(payload.target) : null)
      ?? doc.getElementById(payload.target);
    if (!target) { report(script, 'standalone.target.missing', `The reactive-md payload target "#${payload.target}" was not found.`); continue; }
    if (scopeNode !== doc && !scopeNode.contains(target)) { report(script, 'standalone.target.scope', 'The reactive-md payload target is outside the scanned root.'); continue; }
    if (!isHtmlElement(target, doc)) { report(script, 'standalone.target.type', 'The reactive-md payload target must be an HTML element.'); continue; }
    if (isReactiveMDMounted(target)) continue;

    try {
      handles.push(createStandaloneMountWithView(services, target, {
        source: payload.source,
        state: payload.state,
        macroState: payload.macroState,
        locale: payload.locale,
        colorScheme: payload.colorScheme,
        hydrate: payload.hydrate,
        images: payload.images,
        compileOptions: payload.compileOptions,
        extensions: payload.extensions,
        restoration: payload.restoration,
        resources: payload.resources,
        documentId: payload.documentId,
        randomSeed: payload.randomSeed,
        componentState: payload.componentState,
        reactConfig: host.reactConfig,
      }, DocumentView, {
        legacyPayload: payload.sourceSemantics === undefined,
        offlineIr: payload.precompiled,
        onDiagnostics: (diagnostics) => reportAutoDiagnostics(doc, target, diagnostics),
      }));
    } catch (error) {
      reportAutoDiagnostics(doc, target, diagnosticsFromError(error));
    }
  }

  return handles;
}
