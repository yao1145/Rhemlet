import { usageError } from './errors.mjs';

/** @param {unknown} value */
export const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A local path may be a Windows drive path; it must never be a URL. */
export function isUrlLike(value) {
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(value);
  return Boolean(match) && !(match[1].length === 1 && /^[a-z]:[\\/]/i.test(value));
}

/**
 * Shared option parser for CLI commands. Supports `--`, `-`, `--opt=value`,
 * boolean flags, and required values.
 * @param {string[]} argv
 * @param {Map<string, {key: string, boolean?: boolean}>} spec
 * @param {string} [helpHint]
 * @returns {{positionals: string[], options: Record<string, string | boolean>}}
 */
export function parseOptions(argv, spec, helpHint = 'Run "rhemlet build --help" or "rhemlet lint --help" for usage.') {
  const positionals = [];
  const options = {};
  let literal = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (literal || token === '-' || !token.startsWith('-')) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      literal = true;
      continue;
    }
    const equals = token.startsWith('--') ? token.indexOf('=') : -1;
    const name = equals > 2 ? token.slice(0, equals) : token;
    const inlineValue = equals > 2 ? token.slice(equals + 1) : undefined;
    const entry = spec.get(name);
    if (!entry) throw usageError(`Unknown option "${name}". ${helpHint}`);
    if (entry.boolean) {
      if (inlineValue !== undefined) throw usageError(`Option "${name}" does not take a value.`);
      options[entry.key] = true;
      continue;
    }
    if (inlineValue === undefined && index + 1 >= argv.length) {
      throw usageError(`Option "${name}" requires a value.`);
    }
    options[entry.key] = inlineValue === undefined ? argv[++index] : inlineValue;
  }
  return { positionals, options };
}

/** @param {unknown} value @param {string} option */
export function requireText(value, option) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw usageError(`Option "${option}" requires a non-empty value.`);
  }
  return value;
}

/** @param {unknown} value @param {string} option @param {readonly string[]} choices */
export function choice(value, option, choices) {
  const normalized = String(value).toLowerCase();
  if (!choices.includes(normalized)) {
    throw usageError(`Invalid value for "${option}": "${value}". Expected ${choices.join(' or ')}.`);
  }
  return normalized;
}

/** @param {unknown} value */
export function parseLocale(value) {
  if (value === undefined) return 'en';
  const normalized = String(value).trim().toLowerCase();
  if (normalized !== 'en' && normalized !== 'zh') {
    throw usageError(`Invalid value for "--locale": "${value}". Expected en or zh.`);
  }
  return normalized;
}

/** Extract --locale before validation so usage errors use the requested language. */
export function extractLocale(args) {
  let locale = 'en';
  let invalid;
  const rest = [];
  let pathsOnly = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!pathsOnly && arg === '--') {
      pathsOnly = true;
      rest.push(arg);
      continue;
    }
    if (!pathsOnly && (arg === '--locale' || arg.startsWith('--locale='))) {
      const value = arg === '--locale' ? args[++i] : arg.slice('--locale='.length);
      if (value !== 'en' && value !== 'zh') {
        invalid = value ?? '';
        break;
      }
      locale = value;
      continue;
    }
    rest.push(arg);
  }
  return { locale, invalid, args: rest };
}

export async function readStdin() {
  process.stdin.setEncoding('utf8');
  let source = '';
  for await (const chunk of process.stdin) source += chunk;
  return source;
}

/** Playwright paper names are case-sensitive, so accept any case and spell them canonically. */
const PDF_PAPER_SIZES = Object.freeze([
  'Letter', 'Legal', 'Tabloid', 'Ledger', 'A0', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6',
]);

function paperSize(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw usageError('Option "--pdf-paper" requires a paper size such as "A4" or "Letter".');
  }
  const normalized = value.trim().toLowerCase();
  const match = PDF_PAPER_SIZES.find((size) => size.toLowerCase() === normalized);
  if (!match) {
    throw usageError(`Invalid value for "--pdf-paper": "${value}". Expected ${PDF_PAPER_SIZES.join(', ')}.`);
  }
  return match;
}

const BUILD_SPEC = new Map([
  ['-o', { key: 'output' }], ['--output', { key: 'output' }],
  ['--mode', { key: 'mode' }], ['--format', { key: 'format' }],
  ['--profile', { key: 'profile' }],
  ['--runtime-encoding', { key: 'runtimeEncoding' }],
  ['--project-root', { key: 'projectRoot' }],
  ['--pdf-paper', { key: 'pdfPaper' }],
  ['--pdf-landscape', { key: 'pdfLandscape', boolean: true }],
  ['--pdf-margin', { key: 'pdfMargin' }],
  ['--pdf-background', { key: 'pdfBackground' }],
  ['--state-file', { key: 'stateFile' }],
  ['--document-expressions', { key: 'expressionFile' }],
  ['--component-state-file', { key: 'componentStateFile' }],
  ['--document-id', { key: 'documentId' }],
  ['--random-seed', { key: 'randomSeed' }],
  ['--assets', { key: 'assets' }], ['--asset-root', { key: 'assetRoot' }],
  ['--locale', { key: 'locale' }], ['--color-scheme', { key: 'colorScheme' }],
  ['--title', { key: 'title' }], ['--strict', { key: 'strict', boolean: true }],
  ['-h', { key: 'help', boolean: true }], ['--help', { key: 'help', boolean: true }],
]);

const LINT_SPEC = new Map([
  ['--json', { key: 'json', boolean: true }],
  ['--strict', { key: 'strict', boolean: true }],
  ['-h', { key: 'help', boolean: true }], ['--help', { key: 'help', boolean: true }],
]);

const optionalText = (value, option) => (value === undefined ? undefined : requireText(value, option));

/** @param {string[]} argv */
export function parseBuildArgs(argv) {
  const { positionals, options } = parseOptions(argv, BUILD_SPEC);
  if (options.help) return { help: true };
  if (positionals.length === 0) {
    throw usageError('Missing input document. Usage: rhemlet build <doc.rmd> -o <doc.html>.');
  }
  if (positionals.length > 1) {
    throw usageError(`Expected one input document, received ${positionals.length}: ${positionals.join(', ')}.`);
  }
  const input = requireText(positionals[0], 'input');
  if (options.output === undefined) {
    throw usageError('Missing required option "--output" (-o). Usage: rhemlet build <doc.rmd> -o <doc.html>.');
  }
  const output = requireText(options.output, '--output');
  const format = options.format === undefined ? 'html' : choice(options.format, '--format', ['html', 'pdf']);
  const mode = options.mode === undefined
    ? (format === 'pdf' ? 'static' : 'interactive')
    : choice(options.mode, '--mode', ['interactive', 'static']);
  if (format === 'pdf' && options.profile === 'simplify') throw usageError('Simplify is an HTML profile. Use the offline full profile for PDF.');
  if (format === 'pdf' && mode !== 'static') throw usageError('PDF output requires static mode.');
  if (format !== 'pdf' && ['pdfPaper', 'pdfLandscape', 'pdfMargin', 'pdfBackground'].some((key) => options[key] !== undefined)) {
    throw usageError('PDF layout options require "--format pdf".');
  }
  const projectRoot = optionalText(options.projectRoot, '--project-root');
  if (projectRoot !== undefined && isUrlLike(projectRoot)) {
    throw usageError('Option "--project-root" must be a local directory path.');
  }
  const pdfMargin = optionalText(options.pdfMargin, '--pdf-margin');
  if (pdfMargin !== undefined && !/^(?:\d+(?:\.\d+)?)(?:px|in|cm|mm)?$/i.test(pdfMargin)) {
    throw usageError('Option "--pdf-margin" requires a non-negative length such as "12mm".');
  }
  const pdf = format === 'pdf' ? {
    format: options.pdfPaper === undefined ? 'A4' : paperSize(options.pdfPaper),
    landscape: options.pdfLandscape === true,
    margin: pdfMargin === undefined ? undefined : { top: pdfMargin, right: pdfMargin, bottom: pdfMargin, left: pdfMargin },
    printBackground: options.pdfBackground === undefined
      ? true
      : choice(options.pdfBackground, '--pdf-background', ['on', 'off']) === 'on',
  } : undefined;

  const stateFile = optionalText(options.stateFile, '--state-file');
  const componentStateFile = optionalText(options.componentStateFile, '--component-state-file');
  if (componentStateFile !== undefined && mode !== 'interactive') {
    throw usageError('Option "--component-state-file" requires "--mode interactive"; static output has no runtime.');
  }
  const documentId = optionalText(options.documentId, '--document-id');
  if (documentId !== undefined && !/^[^\u0000-\u001f\u007f]{1,256}$/.test(documentId)) {
    throw usageError('Option "--document-id" must be 1-256 characters without control characters.');
  }
  let randomSeed;
  if (options.randomSeed !== undefined) {
    const text = requireText(options.randomSeed, '--random-seed');
    randomSeed = /^\d{1,10}$/.test(text) ? Number(text) : NaN;
    if (!Number.isSafeInteger(randomSeed) || randomSeed > 0xffffffff) {
      throw usageError('Option "--random-seed" must be a 32-bit unsigned integer.');
    }
  }
  const assetRoot = optionalText(options.assetRoot, '--asset-root');
  if (assetRoot !== undefined && isUrlLike(assetRoot)) {
    throw usageError('Option "--asset-root" must be a local directory path; URLs are not supported.');
  }

  return {
    help: false, input, output, mode, format, projectRoot, pdf,
    ...(options.profile === undefined ? {} : { profile: choice(options.profile, '--profile', ['full', 'simplify']) }),
    ...(options.runtimeEncoding === undefined ? {} : { runtimeEncoding: choice(options.runtimeEncoding, '--runtime-encoding', ['gzip', 'plain']) }),
    ...(options.expressionFile === undefined ? {} : { expressionFile: requireText(options.expressionFile, '--document-expressions') }),
    stateFile, componentStateFile, documentId, randomSeed,
    assets: options.assets === undefined ? 'inline' : choice(options.assets, '--assets', ['inline', 'omit']),
    assetRoot,
    locale: options.locale === undefined ? 'en' : choice(options.locale, '--locale', ['en', 'zh']),
    colorScheme: options.colorScheme === undefined ? 'auto' : choice(options.colorScheme, '--color-scheme', ['auto', 'light', 'dark']),
    title: typeof options.title === 'string' ? options.title : undefined,
    strict: options.strict === true,
  };
}

/** @param {string[]} argv */
export function parseLintArgs(argv) {
  const { positionals, options } = parseOptions(argv, LINT_SPEC);
  if (options.help) return { help: true };
  if (positionals.length === 0) {
    throw usageError('Missing lint inputs. Usage: rhemlet lint <files-or-dirs-or-globs...>.');
  }
  if (positionals.some((input) => input.trim() === '')) {
    throw usageError('Lint input paths must not be empty.');
  }
  return { help: false, inputs: positionals, json: options.json === true, strict: options.strict === true };
}
