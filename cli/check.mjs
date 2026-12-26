import { readFile, stat } from 'node:fs/promises';
import { register } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isPlainObject, parseLocale, parseOptions } from './args.mjs';
import { CliError, EXIT, errorText, fsFailure, usageError } from './errors.mjs';
import { checkHelp } from './help.mjs';
import { loadSdk } from './package.mjs';

const CHECK_SPEC = new Map([
  ['--locale', { key: 'locale' }],
  ['-h', { key: 'help', boolean: true }],
  ['--help', { key: 'help', boolean: true }],
]);

const checkFailure = (message) => new CliError(message, EXIT.DOCUMENT);

async function readPackage(target) {
  const info = await stat(target).catch((error) => { throw fsFailure('Cannot inspect package path', target, error, EXIT.IO); });
  const directory = info.isDirectory() ? target : path.dirname(target);
  const file = info.isDirectory() ? path.join(target, 'package.json') : target;
  const text = await readFile(file, 'utf8').catch((error) => { throw fsFailure('Cannot read package metadata', file, error, EXIT.IO); });
  let metadata;
  try {
    metadata = JSON.parse(text);
  } catch (error) {
    throw checkFailure(`Package metadata at "${file}" is not valid JSON: ${errorText(error)}.`);
  }
  if (!isPlainObject(metadata)) throw checkFailure(`Package metadata at "${file}" must be a JSON object.`);
  if (typeof metadata.name !== 'string' || !metadata.name) throw checkFailure(`Package metadata at "${file}" does not declare a name.`);
  if (typeof metadata.version !== 'string' || !metadata.version) throw checkFailure(`Package metadata at "${file}" does not declare a version.`);
  return { directory, file, metadata };
}

function readExports(metadata) {
  if (!isPlainObject(metadata.exports)) throw checkFailure(`Package "${metadata.name}" does not declare an exports map.`);
  const entries = new Map();
  for (const [key, entry] of Object.entries(metadata.exports)) {
    if (key === './package.json') continue;
    const target = typeof entry === 'string'
      ? entry
      : isPlainObject(entry)
        ? (typeof entry.import === 'string' ? entry.import : typeof entry.default === 'string' ? entry.default : undefined)
        : undefined;
    const types = isPlainObject(entry) && typeof entry.types === 'string' ? entry.types : undefined;
    if (target !== undefined || types !== undefined) entries.set(key, { target, types });
  }
  if (!entries.has('.')) throw checkFailure(`Package "${metadata.name}" must export "." for its public entry.`);
  return entries;
}

async function assertExportFile(directory, key, field, relative) {
  if (relative === undefined) return;
  if (!relative.startsWith('./')) {
    throw checkFailure(`Export "${key}" ${field} must be a relative path starting with "./": "${relative}".`);
  }
  const file = path.resolve(directory, relative);
  const inside = path.relative(directory, file);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) {
    throw checkFailure(`Export "${key}" ${field} escapes the package directory: "${relative}".`);
  }
  const info = await stat(file).catch(() => {
    throw checkFailure(`Export "${key}" ${field} points to a missing file: "${file}".`);
  });
  if (!info.isFile()) throw checkFailure(`Export "${key}" ${field} is not a regular file: "${file}".`);
}

const importModule = (file, label) => import(pathToFileURL(file).href).catch((error) => {
  throw new CliError(`Cannot load ${label} at "${file}": ${errorText(error)}`, EXIT.DOCUMENT, { cause: error });
});

const isPreset = (v, sdk) => isPlainObject(v) && v.protocol === sdk.LOCAL_PRESET_PROTOCOL && Array.isArray(v.components);
const isReactPreset = (v, sdk) => isPlainObject(v) && v.protocol === sdk.LOCAL_REACT_PRESET_PROTOCOL && isPreset(v.preset, sdk);
const isComponentDefinition = (v, sdk) => isPlainObject(v) && v.protocol === sdk.LOCAL_COMPONENT_PROTOCOL
  && typeof v.id === 'string' && typeof v.name === 'string';
const isComponentPackage = (v, sdk) => isPlainObject(v) && isComponentDefinition(v.definition, sdk) && Array.isArray(v.components);

function verifyRoundtrip(config, sdk) {
  let structured;
  let json;
  try { structured = sdk.readLocalConfig(structuredClone(config)); }
  catch (error) { throw checkFailure(`structuredClone round-trip failed: ${errorText(error)}`); }
  try { json = sdk.readLocalConfig(JSON.parse(JSON.stringify(config))); }
  catch (error) { throw checkFailure(`JSON round-trip failed: ${errorText(error)}`); }
  if (structured.key !== config.key || json.key !== config.key) {
    throw checkFailure('The configuration key changed after a structuredClone or JSON round-trip.');
  }
  const registry = sdk.getLocalComponentRegistry(structured);
  const expected = config.registry.map((component) => component.id);
  const rebuilt = registry.map((component) => component.id);
  if (expected.length !== rebuilt.length || expected.some((id, index) => id !== rebuilt[index])) {
    throw checkFailure('The active registry changed after the configuration round-trip.');
  }
  return { structured, json, registry };
}

function verifyImplementations(definitions, implementations, resources, sdk, label) {
  const semantic = new Map(definitions.map((definition) => [definition.id, definition]));
  const seen = new Set();
  for (const implementation of implementations) {
    const definition = implementation?.definition;
    if (!definition || typeof definition.id !== 'string' || !semantic.has(definition.id)) {
      throw checkFailure(`local.config.implementation-mismatch: ${label} has an implementation without a matching semantic component.`);
    }
    if (seen.has(definition.id)) {
      throw checkFailure(`local.config.implementation-duplicate: ${label} implements "${definition.id}" more than once.`);
    }
    if (implementation.digest !== sdk.localComponentDigest(definition)) {
      throw checkFailure(`local.config.implementation-mismatch: implementation digest for "${definition.id}" does not match its manifest.`);
    }
    seen.add(definition.id);
  }
  const missing = definitions.filter((definition) => !seen.has(definition.id)).map((definition) => definition.id);
  if (missing.length > 0) {
    throw checkFailure(`local.config.implementation-missing: ${label} is missing implementations for: ${missing.join(', ')}.`);
  }
  const available = new Set(resources.map((resource) => resource.id));
  const required = new Set();
  for (const definition of definitions) {
    for (const id of definition.styles ?? []) {
      required.add(id);
      if (!available.has(id)) throw checkFailure(`local.config.resource-missing: ${label} does not provide style resource "${id}".`);
    }
  }
  return { implementations: seen.size, requiredResources: required.size };
}

export async function runCheck(argv, context) {
  const { positionals, options } = parseOptions(argv, CHECK_SPEC, 'Run "reactive-md check --help" for usage.');
  const locale = parseLocale(options.locale);
  if (options.help) { context.stdout.write(checkHelp(locale)); return EXIT.OK; }
  if (positionals.length === 0) throw usageError('Missing package path. Usage: reactive-md check <package>.');
  if (positionals.length > 1) throw usageError(`Expected one package path, received ${positionals.length}.`);

  const sdk = await loadSdk(context.packageRoot, [
    'LOCAL_PRESET_PROTOCOL', 'LOCAL_REACT_PRESET_PROTOCOL', 'LOCAL_COMPONENT_PROTOCOL',
    'readLocalConfig', 'getLocalComponentRegistry', 'localComponentDigest',
    'createLocalConfig', 'defineLocalPreset',
  ]);
  register(new URL('./package-loader.mjs', import.meta.url), {
    parentURL: import.meta.url,
    data: { packageRoot: context.packageRoot },
  });

  const { directory, metadata } = await readPackage(path.resolve(positionals[0]));
  const exports = readExports(metadata);
  for (const [key, entry] of exports) {
    await assertExportFile(directory, key, 'import', entry.target);
    await assertExportFile(directory, key, 'types', entry.types);
  }
  const mainExport = exports.get('.');
  if (typeof mainExport.target !== 'string') {
    throw checkFailure(`Package "${metadata.name}" must declare an import target for ".".`);
  }
  const mainEntry = path.resolve(directory, mainExport.target);
  const main = await importModule(mainEntry, 'package entry');

  let kind, preset, reactPreset, componentPackage, definition;
  const mainValues = [main.reactPreset, main.preset, main.default, main.componentPackage, main.manifest];
  const found = mainValues.find((v) => isReactPreset(v, sdk))
    ?? mainValues.find((v) => isPreset(v, sdk))
    ?? mainValues.find((v) => isComponentPackage(v, sdk))
    ?? mainValues.find((v) => isComponentDefinition(v, sdk));
  if (isReactPreset(found, sdk)) { kind = 'react-preset'; reactPreset = found; preset = found.preset; }
  else if (isPreset(found, sdk)) { kind = 'preset'; preset = found; }
  else if (isComponentPackage(found, sdk)) { kind = 'component'; componentPackage = found; definition = found.definition; }
  else if (isComponentDefinition(found, sdk)) { kind = 'component'; definition = found; }
  else throw checkFailure(`Package entry "${mainEntry}" does not export a preset or component package.`);

  const notes = [];
  if (exports.has('./react')) {
    const reactEntry = path.resolve(directory, exports.get('./react').target);
    const reactModule = await importModule(reactEntry, 'React package entry');
    const value = reactModule.componentPackage ?? reactModule.reactPreset ?? reactModule.default;
    if (kind === 'component') {
      if (isComponentPackage(value, sdk)) { componentPackage = value; definition = value.definition; }
      else if (isComponentDefinition(value, sdk)) definition = value;
      else throw checkFailure(`Export "./react" must load a component package, but "${reactEntry}" does not.`);
    } else if (isReactPreset(value, sdk)) {
      reactPreset ??= value;
    } else {
      throw checkFailure(`Export "./react" must load a React preset package, but "${reactEntry}" does not.`);
    }
  } else if (kind !== 'react-preset') {
    notes.push('No "./react" export was declared; implementation coverage was not checked.');
  }

  let config;
  let stats = { implementations: 0, requiredResources: 0 };
  if (kind === 'component') {
    if (!definition) throw checkFailure('The component package does not declare a manifest definition.');
    try { config = sdk.createLocalConfig({ presets: [], components: [definition] }); }
    catch (error) { throw checkFailure(`Invalid component configuration: ${errorText(error)}`); }
    if (componentPackage) {
      stats = verifyImplementations([componentPackage.definition ?? definition], componentPackage.components, componentPackage.resources ?? [], sdk, `component "${definition.id}"`);
    } else {
      notes.push('The package does not provide a React component package; implementation and resource coverage was not checked.');
    }
  } else {
    try { preset = sdk.defineLocalPreset(preset); config = sdk.createLocalConfig({ presets: [preset] }); }
    catch (error) { throw checkFailure(`Invalid preset configuration: ${errorText(error)}`); }
    if (reactPreset) {
      if (reactPreset.preset.id !== preset.id || reactPreset.preset.version !== preset.version) {
        throw checkFailure(
          `local.config.implementation-mismatch: React pairing declares "${reactPreset.preset.id}@${reactPreset.preset.version}", `
          + `but the semantic preset is "${preset.id}@${preset.version}".`,
        );
      }
      stats = verifyImplementations(preset.components, reactPreset.components, reactPreset.resources ?? [], sdk, `preset "${preset.id}"`);
    } else if (kind === 'preset') {
      notes.push('No React pairing was declared; implementation and resource coverage was not checked.');
    }
  }

  const roundtrip = verifyRoundtrip(config, sdk);
  context.stdout.write(`Checked ${kind === 'component' ? 'component' : 'preset'} package "${metadata.name}@${metadata.version}" at "${directory}".\n`);
  context.stdout.write(`  exports: ${[...exports.keys()].join(', ')}\n`);
  context.stdout.write(`  config: key=${config.key}, presets=${config.presets.length}, registry=${roundtrip.registry.length}\n`);
  context.stdout.write('  roundtrip: structuredClone ok, JSON ok, registry rebuilt\n');
  if (kind !== 'component' && reactPreset) context.stdout.write(`  implementations: ${stats.implementations}/${preset.components.length}\n`);
  else if (kind === 'component' && componentPackage) context.stdout.write(`  implementations: ${stats.implementations}\n`);
  context.stdout.write(`  resources: ${stats.requiredResources} required, 0 missing\n`);
  for (const note of notes) context.stdout.write(`  note: ${note}\n`);
  return EXIT.OK;
}
