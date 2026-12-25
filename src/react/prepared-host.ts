import defaultPreset from '../presets/default';
import { LOCAL_KERNEL_DECLARATIONS } from '../contracts/schema-core';
import { localComponentDigest } from '../sdk/manifest';
import type { LocalComponentDefinition } from '../sdk/types';
import { loadDefaultComponentView, stockViewServices } from '../components/default-lazy-views';
import { ALL, MATH, HTML, HIGHLIGHT } from '../standard-view-demand';
import { markStockView } from './stock-view';
import { defineReactComponent, type LocalReactComponent, type LocalComponentRender } from './component-api';
import { createReactHostWithBase, type LocalReactHostInput, type LocalReactHost } from './package-core';

const available = new Map<string, LocalComponentRender>();
const kernel = () => null;
for (const declaration of LOCAL_KERNEL_DECLARATIONS) available.set(declaration.name, kernel);
const definitions = new Map(defaultPreset.components.map(def => [def.name, def]));
const installed = new WeakMap<LocalComponentDefinition, LocalReactComponent>();
const pending = new Map<string, Promise<void>>();
interface PreparedHostPolicy { registry: Map<string, LocalComponentDefinition>; opaque: Set<string>; input: LocalReactHostInput }
const preparedHosts = new WeakMap<LocalReactHost, PreparedHostPolicy>();
const checkedDefinitions = new WeakMap<LocalComponentDefinition, boolean>();

function isStock(def: LocalComponentDefinition) {
  const cached = checkedDefinitions.get(def);
  if (cached !== undefined) return cached;
  const stock = definitions.get(def.name);
  const ok = stock === def || (stock !== undefined && stock.id === def.id && stock.version === def.version && localComponentDigest(stock) === localComponentDigest(def));
  checkedDefinitions.set(def, ok);
  return ok;
}
function sync(def: LocalComponentDefinition) {
  const previous = installed.get(def);
  if (previous) return previous;
  const render = available.get(def.name);
  if (!render || !isStock(def)) return null;
  const component = markStockView(defineReactComponent(def, { render }));
  installed.set(def, component);
  return component;
}
function requestStock(name: string) {
  if (available.has(name)) return undefined;
  let wait = pending.get(name);
  if (!wait) {
    // The complete map is also a conservative fallback for future releases
    // adding a manifest before a dedicated deferred module has been provided.
    const module = loadDefaultComponentView(name) ??
      import('../components/default-preset').then(({ DEFAULT_COMPONENT_VIEWS }) => DEFAULT_COMPONENT_VIEWS[name]);
    wait = module.then(render => {
      if (!render) throw new Error('Missing Standard view: ' + name);
      available.set(name, render);
    }).finally(() => pending.delete(name));
    pending.set(name, wait);
  }
  return wait;
}

/** Same preset/config/resources/identity as the eager Standard host; implementations are preloaded with actual IR. */
export function createPreparedWorkerHost(input: LocalReactHostInput = {}): LocalReactHost {
  const opaque = new Set<string>();
  const remember = (list: readonly LocalReactComponent[]) => { for (const component of list) opaque.add(component.definition.name); };
  remember(input.components ?? []);
  for (const pack of input.packages ?? []) remember(pack.components);
  for (const preset of input.presets ?? []) if (preset !== 'default') remember(preset.components);
  const host = createReactHostWithBase(input, { preset: defaultPreset, components: [] }, {
    resolveSync: ({ definition }) => sync(definition),
    resolver: async ({ definition }) => {
      if (!isStock(definition)) return null;
      await requestStock(definition.name);
      return sync(definition);
    },
  });
  preparedHosts.set(host, { registry: new Map(host.config.registry.map(def => [def.name, def])), opaque, input });
  return host;
}
let defaultHost: LocalReactHost | undefined;
export const getPreparedWorkerHost = () => defaultHost ??= createPreparedWorkerHost();

function usesStock(policy: PreparedHostPolicy | undefined, name: string) {
  const def = policy?.registry.get(name);
  return Boolean(policy && def && !policy.opaque.has(name) && isStock(def));
}
export function componentViewDemand(host: LocalReactHost, name: string): number {
  const policy = preparedHosts.get(host);
  // An external host can replace even a stock manifest with opaque React code.
  // Keep every service in that case; stock service declarations live with the view modules.
  if (!usesStock(policy, name)) return ALL;
  if (available.get(name) === kernel) return 0;
  const declared = stockViewServices(name);
  return declared ? declared.reduce((mask, key) => mask | ({ math: MATH, html: HTML, highlight: HIGHLIGHT }[key]), 0) : ALL;
}
export function loadDocumentComponents(host: LocalReactHost, names: Set<string>, all: boolean) {
  const policy = preparedHosts.get(host);
  if (!policy) return [];
  const waits: Promise<void>[] = [];
  for (const name of all ? policy.registry.keys() : names) {
    if (!usesStock(policy, name)) continue;
    const wait = requestStock(name);
    if (wait) waits.push(wait);
  }
  return waits;
}

const eagerHosts = new WeakMap<LocalReactHost, LocalReactHost | Promise<LocalReactHost>>();
/** Old Worker/IR snapshots need the eager index when they omit per-component contracts. */
export function hostForCarriedContracts(host: LocalReactHost, names: Set<string>, carried: readonly LocalComponentDefinition[] | undefined) {
  const policy = preparedHosts.get(host);
  if (!policy || names.size === 0) return host;
  const declared = new Set(carried?.map(def => def.name));
  if (![...names].some(name => usesStock(policy, name) && available.get(name) !== kernel && !declared.has(name))) return host;
  let fallback = eagerHosts.get(host);
  if (!fallback) {
    fallback = import('./package').then(({ createReactHost }) => {
      const eager = createReactHost(policy.input);
      eagerHosts.set(host, eager);
      return eager;
    }).catch((error: unknown) => { eagerHosts.delete(host); throw error; });
    eagerHosts.set(host, fallback);
  }
  return fallback;
}
