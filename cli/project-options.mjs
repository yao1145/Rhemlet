import { stat } from 'node:fs/promises';
import path from 'node:path';
import { format } from 'node:util';
import { readDocumentExpressionContract } from './fs-utils.mjs';
import { loadBuild, loadPreset, loadSdk } from './package.mjs';

export const PRESET_VALUES = new Set(['default', 'minimal', 'none']);

/**
 * Temporarily redirect `process.stdout.write` and `console.log`/`info`/`debug`
 * to `stderr` while executing `fn`, restoring originals unconditionally in `finally`.
 * @template T
 * @param {NodeJS.WritableStream | undefined} stderr
 * @param {() => Promise<T> | T} fn
 * @returns {Promise<T>}
 */
export async function withRedirectedStdoutToStderr(stderr, fn) {
  const target = stderr ?? process.stderr;
  const originalStdoutWrite = process.stdout.write;
  const originalLog = console.log;
  const originalInfo = console.info;
  const originalDebug = console.debug;
  const writeLine = (...args) => {
    target.write(`${format(...args)}\n`);
  };
  process.stdout.write = (...args) => target.write(...args);
  console.log = writeLine;
  console.info = writeLine;
  console.debug = writeLine;
  try {
    return await fn();
  } finally {
    process.stdout.write = originalStdoutWrite;
    console.log = originalLog;
    console.info = originalInfo;
    console.debug = originalDebug;
  }
}

/**
 * Validate combinations of --project-root, --preset, --theme-dir, --plugin-dir and --extensions.
 * @param {{preset?: string, projectRoot?: string, themeDir?: string, pluginDir?: string, extensions?: string, contractPath?: string}} options
 * @returns {string | undefined} Error message when invalid, or undefined when valid.
 */
export function validateProjectOptions(options) {
  for (const [flag, value] of [
    ['--preset', options.preset],
    ['--project-root', options.projectRoot],
    ['--theme-dir', options.themeDir],
    ['--plugin-dir', options.pluginDir],
    ['--extensions', options.extensions],
    ['--document-expressions', options.contractPath],
  ]) {
    if (value !== undefined && String(value).length === 0) {
      return `Option ${flag} requires a non-empty value.`;
    }
  }
  if (options.preset !== undefined && !PRESET_VALUES.has(options.preset)) {
    return `Invalid --preset value: "${options.preset}". Use default, minimal, or none.`;
  }
  if (!options.projectRoot && (options.themeDir || options.pluginDir || options.extensions)) {
    return '--theme-dir, --plugin-dir and --extensions require --project-root.';
  }
  if (options.extensions && (options.themeDir || options.pluginDir || options.preset !== undefined)) {
    return '--extensions cannot be combined with --theme-dir, --plugin-dir or --preset.';
  }
  return undefined;
}

/**
 * Attach a negotiated document expression contract into the matching compileOptions slot.
 * @param {string} contractPath
 */
export async function readExpressionCompileOptions(contractPath) {
  const contract = await readDocumentExpressionContract(contractPath);
  if (contract && typeof contract === 'object' && contract.protocol === 'reactive-md-document-expressions/v2') {
    return { documentExpressionsV2: contract };
  }
  return { documentExpressions: contract };
}

/**
 * Resolve `compileOptions` and effective preset label from CLI project/preset flags.
 * @param {string} packageRoot
 * @param {{preset?: 'default'|'minimal'|'none', projectRoot?: string, themeDir?: string, pluginDir?: string, extensions?: string, contractPath?: string}} options
 * @param {NodeJS.WritableStream} [stderr]
 * @returns {Promise<{compileOptions?: Record<string, unknown>, preset?: 'default'|'minimal'|'none'|'custom'}>}
 */
export async function resolveCliCompileOptions(packageRoot, options, stderr) {
  let compileOptions;
  let presetLabel;

  if (options.projectRoot) {
    const projectRoot = path.resolve(options.projectRoot);
    const info = await stat(projectRoot).catch(() => null);
    if (!info || !info.isDirectory()) {
      throw new Error(`Project root directory does not exist: "${projectRoot}".`);
    }
    const { buildLocalProjectHost } = await loadBuild(packageRoot, ['buildLocalProjectHost']);
    const buildOptions = options.extensions
      ? {
          projectRoot,
          extensions: options.extensions,
          includeWebviewBundle: false,
          includeStandaloneBundle: false,
        }
      : {
          projectRoot,
          ...(options.themeDir ? { themeDir: options.themeDir } : {}),
          ...(options.pluginDir ? { pluginDir: options.pluginDir } : {}),
          defaultPreset: options.preset === 'minimal'
            ? 'minimal'
            : options.preset === 'none'
              ? false
              : true,
          includeWebviewBundle: false,
          includeStandaloneBundle: false,
        };
    const project = await withRedirectedStdoutToStderr(
      stderr,
      () => buildLocalProjectHost(buildOptions),
    );
    compileOptions = { ...(project.host.compileOptions ?? { config: project.host.config }) };
  } else if (options.preset === 'minimal' || options.preset === 'none') {
    const { createLocalConfig } = await loadSdk(packageRoot, ['createLocalConfig']);
    const presets = options.preset === 'minimal' ? [await loadPreset(packageRoot, 'minimal')] : [];
    const config = createLocalConfig({ presets });
    compileOptions = { config };
    presetLabel = options.preset;
  } else if (options.preset === 'default') {
    presetLabel = 'default';
  }

  if (options.contractPath) {
    const expressions = await readExpressionCompileOptions(options.contractPath);
    compileOptions = { ...(compileOptions ?? {}), ...expressions };
  }

  return { compileOptions, preset: presetLabel };
}
