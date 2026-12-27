import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CliError, EXIT, errorText } from './errors.mjs';

/** Artifact locations are always relative to the installed package root (bin/..). */
export const ARTIFACTS = Object.freeze({
  core: { relative: 'dist-library/rhemlet.js', label: 'core build' },
  react: { relative: 'dist-library/rhemlet-react.js', label: 'React renderer build' },
  css: { relative: 'dist-library/rhemlet.css', label: 'stylesheet build' },
  minimalCss: { relative: 'dist-library/rhemlet-minimal.css', label: 'minimal stylesheet build' },
  printCss: { relative: 'dist-library/rhemlet-print.css', label: 'print stylesheet build' },
  adaptiveNotices: { relative: 'dist-standalone/rhemlet-adaptive-notices.json', label: 'adaptive usage notices' },
  offlineMathCss: { relative: 'dist-standalone/rhemlet-offline-math.css', label: 'offline math stylesheet' },
  coreCss: { relative: 'dist-library/rhemlet-core.css', label: 'core stylesheet build' },
  simplifyRuntime: { relative: 'dist-standalone/rhemlet-standalone-simplify.js', label: 'Simplify standalone runtime' },
  standalone: { relative: 'dist-standalone/rhemlet-standalone.js', label: 'standalone runtime build' },
  authoring: { relative: 'dist-library/rhemlet-authoring.js', label: 'authoring build' },
  build: { relative: 'dist-library/rhemlet-build.js', label: 'build adapter build' },
  mcp: { relative: 'dist-library/rhemlet-mcp.js', label: 'MCP server build' },
  sdk: { relative: 'dist-library/rhemlet-sdk.js', label: 'SDK build' },
  defaultPreset: { relative: 'dist-library/rhemlet-default-preset.js', label: 'default preset build' },
  minimalPreset: { relative: 'dist-library/rhemlet-minimal-preset.js', label: 'minimal preset build' },
});

const BUILD_HINT = 'Run "npm run build" from a source checkout before building documents.';
const REACT_HINT = 'Install "react@^19" and "react-dom@^19" in the project that installs rhemlet.';

/** @param {string} packageRoot @param {keyof typeof ARTIFACTS} key */
export const artifactPath = (packageRoot, key) => path.join(packageRoot, ARTIFACTS[key].relative);

/** @param {string} packageRoot */
export async function readPackageInfo(packageRoot) {
  const file = path.join(packageRoot, 'package.json');
  const text = await readFile(file, 'utf8').catch((error) => {
    throw new CliError(`Cannot read package metadata at "${file}": ${errorText(error)}. Reinstall rhemlet.`, EXIT.DOCUMENT, { cause: error });
  });
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CliError(`Package metadata at "${file}" is not valid JSON: ${errorText(error)}. Reinstall rhemlet.`, EXIT.DOCUMENT, { cause: error });
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.version !== 'string' || parsed.version === '') {
    throw new CliError(`Package metadata at "${file}" does not declare a version. Reinstall rhemlet.`, EXIT.DOCUMENT);
  }
  return { name: typeof parsed.name === 'string' ? parsed.name : '@rhemlet/engine', version: parsed.version };
}

/** @param {string} packageRoot @param {keyof typeof ARTIFACTS} key */
export async function assertArtifact(packageRoot, key) {
  const entry = ARTIFACTS[key];
  const file = artifactPath(packageRoot, key);
  const info = await stat(file).catch((error) => {
    throw new CliError(`Missing ${entry.label}: "${file}". ${BUILD_HINT}`, EXIT.DOCUMENT, { cause: error });
  });
  if (!info.isFile()) {
    throw new CliError(`Missing ${entry.label}: "${file}" is not a regular file. ${BUILD_HINT}`, EXIT.DOCUMENT);
  }
}

/** Import an artifact module and verify the exports this command needs. */
async function loadArtifactModule(packageRoot, key, requiredExports, requireFunctions = false) {
  await assertArtifact(packageRoot, key);
  const file = artifactPath(packageRoot, key);
  const module = await import(pathToFileURL(file).href).catch((error) => {
    throw new CliError(`Cannot load the ${ARTIFACTS[key].label} at "${file}": ${errorText(error)}. ${BUILD_HINT}`, EXIT.DOCUMENT, { cause: error });
  });
  for (const name of requiredExports) {
    if (requireFunctions ? typeof module?.[name] !== 'function' : module?.[name] === undefined) {
      throw new CliError(`The ${ARTIFACTS[key].label} at "${file}" is missing the "${name}" export. ${BUILD_HINT}`, EXIT.DOCUMENT);
    }
  }
  return module;
}

export const loadCore = (packageRoot, requiredExports = ['compileLocal']) =>
  loadArtifactModule(packageRoot, 'core', requiredExports, true);
export const loadAuthoring = (packageRoot, requiredExports = ['createLocalCapabilityManifest']) =>
  loadArtifactModule(packageRoot, 'authoring', requiredExports);
export const loadBuild = (packageRoot, requiredExports = ['buildLocalProjectHost']) =>
  loadArtifactModule(packageRoot, 'build', requiredExports);
export const loadMcp = (packageRoot, requiredExports = ['startLocalMcpStdioServer']) =>
  loadArtifactModule(packageRoot, 'mcp', requiredExports);
export const loadSdk = (packageRoot, requiredExports = ['createLocalConfig']) =>
  loadArtifactModule(packageRoot, 'sdk', requiredExports);
export const loadReactRenderer = async (packageRoot) => ({
  LocalDocumentView: (await loadArtifactModule(packageRoot, 'react', ['LocalDocumentView'], true)).LocalDocumentView,
});

/** @param {string} packageRoot @param {'default' | 'minimal'} name */
export async function loadPreset(packageRoot, name) {
  const exportName = name === 'minimal' ? 'minimalPreset' : 'defaultPreset';
  return (await loadArtifactModule(packageRoot, exportName, [exportName]))[exportName];
}

/** @param {string} packageRoot @param {keyof typeof ARTIFACTS} key */
export async function readArtifactText(packageRoot, key) {
  await assertArtifact(packageRoot, key);
  const file = artifactPath(packageRoot, key);
  const text = await readFile(file, 'utf8').catch((error) => {
    throw new CliError(`Cannot read the ${ARTIFACTS[key].label} at "${file}": ${errorText(error)}. ${BUILD_HINT}`, EXIT.DOCUMENT, { cause: error });
  });
  if (text.trim() === '') {
    throw new CliError(`The ${ARTIFACTS[key].label} at "${file}" is empty. ${BUILD_HINT}`, EXIT.DOCUMENT);
  }
  return text;
}

/** Read packaged notices when present; source checkouts omit the section. */
export const readNotices = (packageRoot) => readFile(path.join(packageRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8').catch(() => '');

const reactFailure = (packageName, error) => new CliError(
  `HTML builds need React 19 installed. Cannot load "${packageName}"${error === undefined ? '' : ` (${errorText(error)})`}. ${REACT_HINT}`,
  EXIT.DOCUMENT,
  error === undefined ? undefined : { cause: error },
);

/** Dynamically load React 19 as an optional peer for SSR HTML builds. */
export async function loadReact() {
  const reactModule = await import('react').catch((error) => { throw reactFailure('react', error); });
  const React = reactModule?.default ?? reactModule;
  const createElement = reactModule?.createElement ?? React?.createElement;
  const version = reactModule?.version ?? React?.version;
  if (typeof createElement !== 'function') throw reactFailure('react', new Error('the createElement export is missing'));
  if (typeof version !== 'string' || !version.startsWith('19.')) {
    throw new CliError(`HTML builds need React 19 installed; found React ${version ?? 'unknown'}. ${REACT_HINT}`, EXIT.DOCUMENT);
  }
  const serverModule = await import('react-dom/server').catch((error) => { throw reactFailure('react-dom/server', error); });
  const renderToString = serverModule?.renderToString ?? serverModule?.default?.renderToString;
  if (typeof renderToString !== 'function') {
    throw reactFailure('react-dom/server', new Error('the renderToString export is missing'));
  }
  return { createElement, renderToString, version };
}
