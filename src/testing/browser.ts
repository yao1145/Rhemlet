import { readLocalConfig } from '../assemblies/default-config';
import { getLocalComponentRegistry } from '../assemblies/default-registry';
import type { LocalConfig } from '../sdk/types';
import { failed, passed, skipped } from './cases';
import {
  LOCAL_BROWSER_SPEC_PROTOCOL,
  MAX_LOCAL_COMPLIANCE_CASES,
  MAX_LOCAL_COMPLIANCE_ERROR_PATTERNS,
  MAX_LOCAL_COMPLIANCE_EXPRESSION_LENGTH,
  MAX_LOCAL_COMPLIANCE_SELECTOR_LENGTH,
  MAX_LOCAL_COMPLIANCE_STRING_LENGTH,
  type LocalComplianceCaseResult,
  type LocalComplianceSuiteResult,
  type LocalComplianceValue,
} from './types';
import {
  checkKeys,
  componentRefOf,
  readBoolean,
  readCaseId,
  readComplianceValue,
  readEnumList,
  readErrorMessage,
  readInteger,
  readNonEmptyString,
  readString,
  readStringList,
  requireRecord,
  sameComplianceValue,
  suiteResult,
} from './values';

/** Portable browser driver contract; never imports a browser framework. */
export interface LocalBrowserPageDriver {
  goto(url: string): Promise<void>;
  reload(): Promise<void>;
  waitFor(selector: string, timeoutMs: number): Promise<void>;
  count(selector: string): Promise<number>;
  text(selector: string): Promise<string | null>;
  attribute(selector: string, name: string): Promise<string | null>;
  visible(selector: string): Promise<boolean>;
  enabled(selector: string): Promise<boolean>;
  click(selector: string): Promise<void>;
  fill(selector: string, value: string): Promise<void>;
  press(selector: string, key: string): Promise<void>;
  evaluate<T = unknown>(expression: string): Promise<T>;
}

export interface LocalBrowserSessionDriver {
  readonly page: LocalBrowserPageDriver;
  readonly errors: readonly string[];
  readonly requests: readonly string[];
  readonly offline: boolean;
  close(): Promise<void>;
}

export interface LocalBrowserOpenOptions {
  readonly url: string;
  readonly offline: boolean;
  readonly javaScriptEnabled?: boolean;
  readonly timeoutMs: number;
}

export interface LocalBrowserDriver {
  readonly name: string;
  open(options: LocalBrowserOpenOptions): Promise<LocalBrowserSessionDriver>;
}

export type LocalBrowserPhase =
  | 'mount' | 'hydration' | 'edit' | 'hide-show' | 'disabled' | 'reset' | 'descendant-error' | 'unmount';

export type LocalBrowserCaseKind =
  | 'visible' | 'text' | 'attribute' | 'count' | 'enabled' | 'wait' | 'click' | 'fill' | 'press' | 'evaluate' | 'isolation' | 'unmount';

export interface LocalBrowserCase {
  readonly id: string;
  readonly phase: LocalBrowserPhase;
  readonly kind: LocalBrowserCaseKind;
  readonly selector?: string;
  readonly name?: string;
  readonly value?: string;
  readonly key?: string;
  readonly expression?: string;
  readonly expected?: LocalComplianceValue;
  readonly trigger?: string;
  readonly placeholder?: string;
  readonly survivor?: string;
}

export interface LocalBrowserSpec {
  readonly protocol: typeof LOCAL_BROWSER_SPEC_PROTOCOL;
  readonly url: string;
  readonly offline: boolean;
  readonly javaScriptEnabled?: boolean;
  readonly timeoutMs?: number;
  readonly cases: readonly LocalBrowserCase[];
  readonly expectedErrors?: readonly string[];
  readonly unmountExpression?: string;
  readonly requiredPhases?: readonly LocalBrowserPhase[];
}

export interface LocalBrowserComplianceOptions {
  readonly driver: LocalBrowserDriver;
  readonly spec: LocalBrowserSpec | unknown;
  readonly config?: LocalConfig | unknown;
  readonly component?: string;
}

const SPEC_KEYS = new Set([
  'protocol', 'url', 'offline', 'javaScriptEnabled', 'timeoutMs', 'cases',
  'expectedErrors', 'unmountExpression', 'requiredPhases',
]);
const CASE_KEYS = new Set([
  'id', 'phase', 'kind', 'selector', 'name', 'value', 'key', 'expression',
  'expected', 'trigger', 'placeholder', 'survivor',
]);
const PHASES: readonly LocalBrowserPhase[] = ['mount', 'hydration', 'edit', 'hide-show', 'disabled', 'reset', 'descendant-error', 'unmount'];
const PHASE_SET = new Set<string>(PHASES);
const LIFECYCLE_PHASES: readonly LocalBrowserPhase[] = ['mount', 'edit', 'hide-show', 'disabled', 'reset', 'descendant-error', 'unmount'];
const KINDS = new Set<string>(['visible', 'text', 'attribute', 'count', 'enabled', 'wait', 'click', 'fill', 'press', 'evaluate', 'isolation', 'unmount']);
const NETWORK_URL = /^(?:https?|wss?):/i;
const DEFAULT_UNMOUNT = `(() => {
  const hook = globalThis.__reactiveMdTestUnmount;
  if (typeof hook === 'function') { hook(); return true; }
  const root = document.querySelector('#reactive-md-document, reactive-md-doc');
  if (root && root.parentNode) { root.remove(); return true; }
  return false;
})()`;

function readSelector(value: unknown, path: string): string {
  const selector = readNonEmptyString(value, path, MAX_LOCAL_COMPLIANCE_SELECTOR_LENGTH);
  if (/[\u0000\r\n]/.test(selector)) throw new TypeError(`${path} contains an unsupported character.`);
  return selector;
}

function readBrowserCase(value: unknown, index: number, seen: Set<string>): LocalBrowserCase {
  const path = `spec.cases[${index}]`;
  const record = requireRecord(value, path);
  checkKeys(record, CASE_KEYS, path);
  const kind = readString(record.kind, `${path}.kind`, 32) as LocalBrowserCaseKind;
  if (!KINDS.has(kind)) throw new TypeError(`${path}.kind is not supported.`);
  const phase = readString(record.phase, `${path}.phase`, 32) as LocalBrowserPhase;
  if (!PHASE_SET.has(phase)) throw new TypeError(`${path}.phase is not supported.`);
  const base = { id: readCaseId(record.id, `${path}.id`, seen, `browser.${index}.${kind}`), phase, kind };
  const sel = (field = 'selector') => readSelector(record[field], `${path}.${field}`);
  switch (kind) {
    case 'visible':
    case 'enabled':
      return Object.freeze({ ...base, selector: sel(), expected: readBoolean(record.expected, `${path}.expected`) });
    case 'text':
      return Object.freeze({ ...base, selector: sel(), expected: readString(record.expected, `${path}.expected`, MAX_LOCAL_COMPLIANCE_STRING_LENGTH) });
    case 'attribute':
      if (record.expected !== null && typeof record.expected !== 'string') throw new TypeError(`${path}.expected must be a string or null.`);
      return Object.freeze({
        ...base, selector: sel(), name: readString(record.name, `${path}.name`, 128),
        expected: record.expected === null ? null : readString(record.expected, `${path}.expected`, MAX_LOCAL_COMPLIANCE_STRING_LENGTH),
      });
    case 'count':
      return Object.freeze({ ...base, selector: sel(), expected: readInteger(record.expected, `${path}.expected`, 0, 10_000) });
    case 'wait':
    case 'click':
      return Object.freeze({ ...base, selector: sel() });
    case 'fill':
      return Object.freeze({ ...base, selector: sel(), value: readString(record.value, `${path}.value`, MAX_LOCAL_COMPLIANCE_STRING_LENGTH) });
    case 'press':
      return Object.freeze({ ...base, selector: sel(), key: readNonEmptyString(record.key, `${path}.key`, 32) });
    case 'evaluate': {
      const expected = readComplianceValue(record.expected, `${path}.expected`);
      if (Array.isArray(expected)) throw new TypeError(`${path}.expected must be a scalar.`);
      return Object.freeze({ ...base, expression: readNonEmptyString(record.expression, `${path}.expression`, MAX_LOCAL_COMPLIANCE_EXPRESSION_LENGTH), expected });
    }
    case 'isolation':
      return Object.freeze({ ...base, trigger: sel('trigger'), placeholder: sel('placeholder'), survivor: sel('survivor') });
    case 'unmount':
      return Object.freeze(base);
    default:
      throw new TypeError(`${path}.kind is not supported.`);
  }
}

/** Validate a browser spec before opening a browser. */
export function readLocalBrowserSpec(value: unknown): LocalBrowserSpec {
  const record = requireRecord(value, 'spec');
  checkKeys(record, SPEC_KEYS, 'spec');
  if (record.protocol !== LOCAL_BROWSER_SPEC_PROTOCOL) throw new TypeError(`spec.protocol must be "${LOCAL_BROWSER_SPEC_PROTOCOL}".`);
  const url = readString(record.url, 'spec.url', 2048);
  if (!/^(?:file|data):/i.test(url)) throw new TypeError('spec.url must be a local file: or data: URL.');
  const offline = readBoolean(record.offline, 'spec.offline');
  const timeoutMs = record.timeoutMs === undefined ? 5_000 : readInteger(record.timeoutMs, 'spec.timeoutMs', 1_000, 60_000);
  if (!Array.isArray(record.cases) || record.cases.length === 0) throw new TypeError(Array.isArray(record.cases) ? 'spec.cases must not be empty.' : 'spec.cases must be an array.');
  if (record.cases.length > MAX_LOCAL_COMPLIANCE_CASES) throw new TypeError(`spec.cases accepts at most ${MAX_LOCAL_COMPLIANCE_CASES} entries.`);
  const seen = new Set<string>();
  return Object.freeze({
    protocol: LOCAL_BROWSER_SPEC_PROTOCOL,
    url,
    offline,
    ...(record.javaScriptEnabled === undefined ? {} : { javaScriptEnabled: readBoolean(record.javaScriptEnabled, 'spec.javaScriptEnabled') }),
    timeoutMs,
    cases: Object.freeze(record.cases.map((item, index) => readBrowserCase(item, index, seen))),
    ...(record.expectedErrors === undefined ? {} : { expectedErrors: readStringList(record.expectedErrors, 'spec.expectedErrors', MAX_LOCAL_COMPLIANCE_ERROR_PATTERNS) }),
    ...(record.unmountExpression === undefined ? {} : { unmountExpression: readString(record.unmountExpression, 'spec.unmountExpression', MAX_LOCAL_COMPLIANCE_EXPRESSION_LENGTH) }),
    ...(record.requiredPhases === undefined ? {} : { requiredPhases: readEnumList<LocalBrowserPhase>(record.requiredPhases, 'spec.requiredPhases', PHASE_SET, 'phase') }),
  });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms: ${label}`)), timeoutMs);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
}

interface CaseOutcome {
  readonly issues: readonly string[];
  readonly observed?: Readonly<Record<string, LocalComplianceValue>>;
}

function scalarResult(value: unknown): LocalComplianceValue | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value) && (value.every((i) => typeof i === 'string') || value.every((i) => typeof i === 'number' && Number.isFinite(i)))) {
    return Object.freeze(value.slice()) as LocalComplianceValue;
  }
  return undefined;
}

const expectValue = (actual: LocalComplianceValue, expected: LocalComplianceValue | undefined, key: string, mismatch: string): CaseOutcome =>
  ({ issues: sameComplianceValue(actual, expected) ? [] : [mismatch], observed: { [key]: actual } });

async function executeCase(page: LocalBrowserPageDriver, item: LocalBrowserCase, timeoutMs: number, unmountExpression: string): Promise<CaseOutcome> {
  switch (item.kind) {
    case 'visible':
    case 'enabled': {
      const actual = await page[item.kind](item.selector!);
      return expectValue(actual, item.expected, item.kind, `Expected ${item.selector} ${item.kind}=${item.expected}, got ${actual}.`);
    }
    case 'count': {
      const actual = await page.count(item.selector!);
      return expectValue(actual, item.expected, 'count', `Expected ${item.expected} matches for ${item.selector}, got ${actual}.`);
    }
    case 'text': {
      const raw = await page.text(item.selector!);
      if (raw === null) return { issues: [`No element matched ${item.selector}.`] };
      const actual = raw.trim();
      const expected = String(item.expected).trim();
      return expectValue(actual, expected, 'text', `Expected text ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}.`);
    }
    case 'attribute': {
      const actual = await page.attribute(item.selector!, item.name!);
      return expectValue(actual ?? null, item.expected, 'attribute',
        `Expected ${item.selector} [${item.name}] = ${JSON.stringify(item.expected)}, got ${JSON.stringify(actual)}.`);
    }
    case 'wait': await page.waitFor(item.selector!, timeoutMs); return { issues: [] };
    case 'click': await page.click(item.selector!); return { issues: [] };
    case 'fill': await page.fill(item.selector!, item.value!); return { issues: [] };
    case 'press': await page.press(item.selector!, item.key!); return { issues: [] };
    case 'evaluate': {
      const actual = scalarResult(await page.evaluate(item.expression!));
      return actual === undefined
        ? { issues: ['The evaluated expression did not return a bounded scalar.'] }
        : expectValue(actual, item.expected, 'result', `Expected ${JSON.stringify(item.expected)}, got ${JSON.stringify(actual)}.`);
    }
    case 'isolation': {
      await page.click(item.trigger!);
      await page.waitFor(item.placeholder!, timeoutMs);
      const placeholder = await page.visible(item.placeholder!);
      const survivor = await page.visible(item.survivor!);
      const issues: string[] = [];
      if (!placeholder) issues.push(`The descendant error placeholder ${item.placeholder} is not visible.`);
      if (!survivor) issues.push(`The surviving sibling ${item.survivor} is not visible.`);
      return { issues, observed: { placeholder, survivor } };
    }
    case 'unmount':
      return (await page.evaluate(unmountExpression)) === true
        ? { issues: [] }
        : { issues: ['The unmount expression did not return true.'] };
    default:
      return { issues: [`Unknown case kind ${String(item.kind)}.`] };
  }
}

const matchesKinds = (id: string, phase: LocalBrowserPhase, kinds: readonly LocalBrowserCaseKind[]) =>
  kinds.some((kind) => id.startsWith(`browser.${phase}.${kind}`));

function phaseSatisfied(phase: LocalBrowserPhase, cases: readonly LocalComplianceCaseResult[]): boolean {
  const inPhase = cases.filter((item) => item.status === 'passed' && item.id.startsWith(`browser.${phase}.`));
  const has = (kinds: readonly LocalBrowserCaseKind[]) => inPhase.some((item) => matchesKinds(item.id, phase, kinds));
  const seenBool = (key: string) => { const v = inPhase.map((item) => item.observed?.[key]); return v.includes(true) && v.includes(false); };
  const assertKinds: readonly LocalBrowserCaseKind[] = ['text', 'attribute', 'count', 'enabled', 'evaluate'];
  switch (phase) {
    case 'mount': case 'hydration': return has(['visible', ...assertKinds]);
    case 'edit':
      return has(assertKinds) && inPhase.some((item, index) =>
        matchesKinds(item.id, phase, ['click', 'fill', 'press', 'evaluate'])
        && inPhase.slice(index + 1).some((next) => matchesKinds(next.id, phase, ['visible', ...assertKinds])));
    case 'hide-show': return seenBool('visible');
    case 'disabled': return seenBool('enabled');
    case 'reset': return has(['click', 'evaluate']) && has(assertKinds);
    case 'descendant-error': return has(['isolation']);
    case 'unmount': return has(['unmount']) && has(['count', 'visible', 'evaluate']);
    default: return false;
  }
}

/** Execute a portable browser compliance scenario. */
export async function runLocalBrowserCompliance(options: LocalBrowserComplianceOptions): Promise<LocalComplianceSuiteResult> {
  if (!options || typeof options !== 'object') throw new TypeError('runLocalBrowserCompliance requires an options object.');
  const { driver } = options;
  if (!driver || typeof driver !== 'object' || typeof driver.open !== 'function') throw new TypeError('options.driver must implement open().');
  const spec = readLocalBrowserSpec(options.spec);
  const config = options.config === undefined ? undefined : readLocalConfig(options.config);
  const configKey = config?.key ?? 'browser';
  const definition = config && options.component !== undefined
    ? getLocalComponentRegistry(config).find((item) => item.name === options.component)
    : undefined;
  const component = definition ? componentRefOf(definition) : null;
  const cases: LocalComplianceCaseResult[] = [];
  const finish = () => suiteResult('browser', configKey, component, cases);
  const timeoutMs = spec.timeoutMs ?? 5_000;
  const unmountExpression = spec.unmountExpression ?? DEFAULT_UNMOUNT;

  let active: LocalBrowserSessionDriver | null = null;
  try {
    active = await withTimeout(driver.open({
      url: spec.url, offline: spec.offline, timeoutMs,
      ...(spec.javaScriptEnabled === undefined ? {} : { javaScriptEnabled: spec.javaScriptEnabled }),
    }), timeoutMs, 'driver.open');
  } catch (error) {
    cases.push(failed('browser.open', 'browser', `Could not open the document: ${readErrorMessage(error)}`));
    return finish();
  }
  if (!active) { cases.push(failed('browser.open', 'browser', 'The driver did not return a session.')); return finish(); }

  try {
    for (const item of spec.cases) {
      const caseId = `browser.${item.phase}.${item.kind}.${item.id.replace(/^browser\./, '')}`;
      try {
        const outcome = await withTimeout(executeCase(active.page, item, timeoutMs, unmountExpression), timeoutMs, caseId);
        cases.push(outcome.issues.length === 0
          ? passed(caseId, 'browser', outcome.observed === undefined ? {} : { observed: outcome.observed })
          : failed(caseId, 'browser', outcome.issues.join(' ')));
      } catch (error) {
        cases.push(failed(caseId, 'browser', readErrorMessage(error)));
      }
    }

    if (spec.offline) {
      cases.push(active.offline === true
        ? passed('browser.offline-context', 'browser')
        : failed('browser.offline-context', 'browser', 'The driver session was not opened in an offline context.'));
      const network = active.requests.filter((url) => NETWORK_URL.test(url));
      cases.push(network.length === 0
        ? passed('browser.network', 'browser', { observed: { requests: 0 } })
        : failed('browser.network', 'browser', 'The offline document made network requests.', [
          { code: 'testing.browser-network', message: network.slice(0, 10).join(' ') },
        ]));
    }

    const expectedErrors = spec.expectedErrors ?? [];
    const unexpected = active.errors.filter((message) => !expectedErrors.some((expected) => message.includes(expected)));
    cases.push(unexpected.length === 0
      ? passed('browser.errors', 'browser')
      : failed('browser.errors', 'browser', 'Unexpected page or console errors.', [
        { code: 'testing.browser-errors', message: unexpected.slice(0, 10).join(' | ') },
      ]));
  } finally {
    try { await active.close(); } catch (error) { cases.push(failed('browser.close', 'browser', readErrorMessage(error))); }
  }

  for (const phase of spec.requiredPhases ?? PHASES) {
    if (phaseSatisfied(phase, cases)) cases.push(passed(`browser.phase.${phase}`, 'browser'));
    else if (!cases.some((item) => item.id.startsWith(`browser.${phase}.`))) {
      cases.push(skipped(`browser.phase.${phase}`, 'browser', `No ${phase} case was executed.`));
    } else {
      cases.push(failed(`browser.phase.${phase}`, 'browser', `The ${phase} cases did not prove the required behavior.`));
    }
  }

  const interactiveSatisfied = LIFECYCLE_PHASES.every((phase) => phaseSatisfied(phase, cases));
  const blocking = cases.some((item) => item.status === 'failed');
  cases.push(
    interactiveSatisfied && !blocking
      ? passed('browser.interactive', 'browser', { capabilities: ['interactive'] })
      : skipped('browser.interactive', 'browser',
        'Interactive evidence requires mount, edit, hide/show, disabled, reset, descendant error and unmount phases without failures.', ['interactive']),
    spec.offline && interactiveSatisfied && phaseSatisfied('hydration', cases) && !blocking
      ? passed('browser.offline', 'browser', { capabilities: ['offline'] })
      : skipped('browser.offline', 'browser',
        spec.offline
          ? 'Offline evidence requires hydration, the full interactive lifecycle, an offline context and no network requests or unexpected errors.'
          : 'The spec did not open the document in an offline context.', ['offline']),
  );

  return finish();
}

/* ------------------------------------------------------- Playwright adapter */

export interface LocalPlaywrightLocatorLike {
  count(): Promise<number>;
  first(): LocalPlaywrightLocatorLike;
  textContent(): Promise<string | null>;
  getAttribute(name: string): Promise<string | null>;
  isVisible(): Promise<boolean>;
  isEnabled(): Promise<boolean>;
  click(): Promise<void>;
  fill(value: string): Promise<void>;
  press(key: string): Promise<void>;
}

export interface LocalPlaywrightPageLike {
  goto(url: string, options?: { waitUntil?: 'load' | 'domcontentloaded'; timeout?: number }): Promise<unknown>;
  reload(options?: { timeout?: number }): Promise<unknown>;
  waitForSelector(selector: string, options?: { state?: 'attached' | 'visible'; timeout?: number }): Promise<unknown>;
  locator(selector: string): LocalPlaywrightLocatorLike;
  evaluate<T = unknown>(expression: string): Promise<T>;
  on(event: string, listener: (...args: any[]) => void): unknown;
  close(): Promise<void>;
}

export interface LocalPlaywrightContextLike {
  newPage(): Promise<LocalPlaywrightPageLike>;
  setOffline?(offline: boolean): Promise<void>;
}

/** Optional Playwright adapter; never imports Playwright directly. */
export function createPlaywrightBrowserDriver(context: LocalPlaywrightContextLike): LocalBrowserDriver {
  if (!context || typeof context.newPage !== 'function') {
    throw new TypeError('createPlaywrightBrowserDriver requires a browser context.');
  }
  return Object.freeze({
    name: 'playwright',
    async open(options: LocalBrowserOpenOptions): Promise<LocalBrowserSessionDriver> {
      if (options.offline) {
        if (typeof context.setOffline !== 'function') throw new TypeError('Offline compliance requires a browser context with setOffline().');
        await context.setOffline(true);
      }
      const page = await context.newPage();
      const errors: string[] = [];
      const requests: string[] = [];
      const safely = (fn: () => void) => { try { fn(); } catch { /* ignore malformed events */ } };
      page.on('pageerror', (error: unknown) => errors.push(error instanceof Error ? error.message : String(error)));
      page.on('console', (message: { type?: () => string; text?: () => string }) => safely(() => {
        if (message.type?.() === 'error') errors.push(message.text?.() ?? 'console.error');
      }));
      page.on('request', (request: { url?: () => string }) => safely(() => {
        const url = request.url?.();
        if (typeof url === 'string' && NETWORK_URL.test(url)) requests.push(url);
      }));
      try { await page.goto(options.url, { waitUntil: 'load', timeout: options.timeoutMs }); }
      catch (error) { await page.close(); throw error; }

      const first = (selector: string) => page.locator(selector).first();
      const ifPresent = async <T>(selector: string, fallback: T, read: (loc: LocalPlaywrightLocatorLike) => Promise<T>): Promise<T> => {
        const loc = page.locator(selector);
        return (await loc.count()) === 0 ? fallback : read(loc.first());
      };
      const pageDriver: LocalBrowserPageDriver = {
        goto: async (url) => { await page.goto(url, { waitUntil: 'load', timeout: options.timeoutMs }); },
        reload: async () => { await page.reload({ timeout: options.timeoutMs }); },
        waitFor: async (selector, timeoutMs) => { await page.waitForSelector(selector, { state: 'attached', timeout: timeoutMs }); },
        count: (selector) => page.locator(selector).count(),
        text: (selector) => ifPresent(selector, null, (loc) => loc.textContent()),
        attribute: (selector, name) => ifPresent(selector, null, (loc) => loc.getAttribute(name)),
        visible: (selector) => ifPresent(selector, false, (loc) => loc.isVisible()),
        enabled: (selector) => ifPresent(selector, false, (loc) => loc.isEnabled()),
        click: (selector) => first(selector).click(),
        fill: (selector, value) => first(selector).fill(value),
        press: (selector, key) => first(selector).press(key),
        evaluate: <T = unknown>(expression: string) => page.evaluate<T>(expression),
      };

      return Object.freeze({
        page: pageDriver,
        get errors(): readonly string[] { return Object.freeze([...errors]); },
        get requests(): readonly string[] { return Object.freeze([...requests]); },
        offline: options.offline,
        close: () => page.close(),
      });
    },
  });
}
