export const VIRTUAL_HOST_ENTRY = 'virtual:rhemlet-host-entry';
export const VIRTUAL_HOST_MODULE = 'virtual:rhemlet-host-module';

const CONFIG_KEY = /^rhm-[0-9a-f]{16}$/;

/**
 * Generate the Vite entry. It imports the host module for the prepared React
 * implementations and uses only the public standalone mount API. The config key
 * baked into the bundle is checked again at runtime so a host cannot mount the
 * bundle after changing its extension configuration.
 */
export function createLocalStandaloneEntrySource(configKey: string): string {
  if (!CONFIG_KEY.test(configKey)) {
    throw new TypeError('A standalone build entry requires a valid LocalConfig key.');
  }
  return `import { mountAll } from "@rhemlet/engine/standalone/host";
import {
  config as __rhemletConfig,
  reactConfig as __rhemletReactConfig,
} from "${VIRTUAL_HOST_MODULE}";

const __rhemletExpectedConfigKey = ${JSON.stringify(configKey)};
const __rhemletHandles = new Set();

function __rhemletInstalledConfig() {
  const reactConfig = __rhemletReactConfig;
  const installed = reactConfig && reactConfig.config;
  const declared = __rhemletConfig;
  if (!installed || installed.key !== __rhemletExpectedConfigKey
    || !declared || declared.key !== __rhemletExpectedConfigKey) {
    throw new Error("Rhemlet standalone bundle configuration does not match its build.");
  }
  return reactConfig;
}

export function mountRhemlet(target) {
  const reactConfig = __rhemletInstalledConfig();
  const handles = mountAll(target === undefined ? document : target, { reactConfig });
  for (const handle of handles) __rhemletHandles.add(handle);
  return handles;
}

export function unmountRhemlet() {
  for (const handle of __rhemletHandles) handle.unmount();
  __rhemletHandles.clear();
}

function __rhemletRun() {
  try {
    mountRhemlet(document);
  } catch (error) {
    if (typeof console !== "undefined" && typeof console.error === "function") {
      console.error("Rhemlet: the standalone extension bundle could not start.", error);
    }
  }
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", __rhemletRun, { once: true });
  } else if (typeof queueMicrotask === "function") {
    queueMicrotask(__rhemletRun);
  } else {
    Promise.resolve().then(__rhemletRun);
  }
}
`;
}
