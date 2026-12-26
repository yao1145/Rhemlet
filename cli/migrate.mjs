import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { extractLocale, readStdin } from './args.mjs';
import { displayPath, formatDiagnostic } from './document.mjs';
import { CliError, EXIT, errorCode, errorText, fsFailure, usageError } from './errors.mjs';
import { assertDistinctPaths } from './fs-utils.mjs';
import { migrateHelp } from './help.mjs';
import { loadCore } from './package.mjs';

const FROM_VERSIONS = ['local-draft-1', 'local-draft-2', 'local-draft-3', 'local-draft-4'];

const MESSAGES = {
  missingInput: { en: (_v, h) => `Supply one input document or - for stdin.\n${h}`, zh: (_v, h) => `请提供一个输入文档，或用 - 读取标准输入。\n${h}` },
  multipleInputs: { en: (v, h) => `Expected one input document, received ${v}.\n${h}`, zh: (v, h) => `只能提供一个输入文档，实际收到 ${v} 个。\n${h}` },
  emptyInput: { en: (_v, h) => `The input path must not be empty.\n${h}`, zh: (_v, h) => `输入路径不能为空。\n${h}` },
  unknownOption: { en: (v, h) => `Unknown option: ${v}\n${h}`, zh: (v, h) => `未知选项：${v}\n${h}` },
  missingValue: { en: (v, h) => `Option "${v}" requires a value.\n${h}`, zh: (v, h) => `选项 "${v}" 需要一个值。\n${h}` },
  emptyValue: { en: (v, h) => `Option "${v}" requires a non-empty value.\n${h}`, zh: (v, h) => `选项 "${v}" 的值不能为空。\n${h}` },
  invalidFrom: { en: (v, h) => `Invalid --from value: ${v}. Use ${FROM_VERSIONS.join(' or ')}.\n${h}`, zh: (v, h) => `--from 的值无效：${v}。请使用 ${FROM_VERSIONS.join(' 或 ')}。\n${h}` },
  invalidLocale: { en: (v, h) => `Invalid --locale value: ${v}. Use en or zh.\n${h}`, zh: (v, h) => `--locale 的值无效：${v}。请使用 en 或 zh。\n${h}` },
  checkWithOutput: { en: (_v, h) => `--check never writes output; remove --output.\n${h}`, zh: (_v, h) => `--check 不写入文件；请去掉 --output。\n${h}` },
  readFailed: { en: (v) => `Cannot read input: ${v}`, zh: (v) => `无法读取输入：${v}` },
  blocked: { en: (v) => `Migration blocked by ${v} diagnostic(s).`, zh: (v) => `迁移被 ${v} 条诊断阻止。` },
  notApplied: { en: (v) => `Migration was not applied: ${v}.`, zh: (v) => `未执行迁移：${v}。` },
  needed: { en: (v) => `Migration needed: ${v}.`, zh: (v) => `需要迁移：${v}。` },
  current: { en: (v) => `Already current: ${v}.`, zh: (v) => `已是最新版本：${v}。` },
};

const BOOL_FLAGS = { '--help': 'help', '-h': 'help', '--check': 'check', '--json': 'json', '--accept-semantic-changes': 'acceptSemanticChanges' };
const message = (kind, locale, value, help) => MESSAGES[kind][locale === 'zh' ? 'zh' : 'en'](value, help);

function parseArgs(args, help, locale) {
  const positionals = [];
  const options = { check: false, json: false, acceptSemanticChanges: false, help: false };
  let literal = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (literal || token === '-' || !token.startsWith('-')) { positionals.push(token); continue; }
    if (token === '--') { literal = true; continue; }
    if (Object.hasOwn(BOOL_FLAGS, token)) { options[BOOL_FLAGS[token]] = true; continue; }
    const eq = token.startsWith('--') ? token.indexOf('=') : -1;
    const name = eq > 2 ? token.slice(0, eq) : token;
    if (name !== '-o' && name !== '--output' && name !== '--from') throw usageError(message('unknownOption', locale, name, help));
    const inlineValue = eq > 2 ? token.slice(eq + 1) : undefined;
    if (inlineValue === undefined && i + 1 >= args.length) throw usageError(message('missingValue', locale, name, help));
    const value = inlineValue === undefined ? args[++i] : inlineValue;
    if (typeof value !== 'string' || value.trim() === '') throw usageError(message('emptyValue', locale, name, help));
    if (name === '--from') {
      if (!FROM_VERSIONS.includes(value)) throw usageError(message('invalidFrom', locale, value, help));
      options.from = value;
    } else {
      options.output = value;
    }
  }
  return { positionals, options };
}

/** Exclusive creation: never overwrite an existing file, including the input. */
async function writeNewFile(inputPath, outputPath, content) {
  const absolute = path.resolve(outputPath);
  if (inputPath !== '-') await assertDistinctPaths(inputPath, absolute);
  try {
    await writeFile(absolute, content, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if (errorCode(error) === 'EEXIST') {
      throw new CliError(`Output file already exists: "${absolute}". Migration never overwrites files.`, EXIT.USAGE, { cause: error });
    }
    throw fsFailure('Cannot write output file', absolute, error, EXIT.USAGE);
  }
}

/** `reactive-md migrate <file|->` */
export async function runMigrate(args, { packageRoot, stdout, stderr }) {
  const { locale, invalid, args: rest } = extractLocale(args);
  const help = migrateHelp(locale);
  if (invalid !== undefined) { stderr.write(message('invalidLocale', locale, invalid, help)); return EXIT.USAGE; }

  let parsed;
  try {
    parsed = parseArgs(rest, help, locale);
  } catch (error) {
    if (error instanceof CliError) { stderr.write(`${error.message}\n`); return error.exitCode; }
    throw error;
  }
  const { positionals, options } = parsed;
  if (options.help) { stdout.write(help); return EXIT.OK; }
  if (positionals.length === 0) { stderr.write(message('missingInput', locale, '', help)); return EXIT.USAGE; }
  if (positionals.length > 1) { stderr.write(message('multipleInputs', locale, positionals.length, help)); return EXIT.USAGE; }
  const input = positionals[0];
  if (input.trim() === '') { stderr.write(message('emptyInput', locale, '', help)); return EXIT.USAGE; }
  if (options.check && options.output !== undefined) { stderr.write(message('checkWithOutput', locale, '', help)); return EXIT.USAGE; }

  let source;
  if (input === '-') {
    source = await readStdin();
  } else {
    try {
      source = await readFile(input, 'utf8');
    } catch (error) {
      const detail = locale === 'zh' ? (typeof error?.code === 'string' ? error.code : '读取失败') : errorText(error);
      stderr.write(`${message('readFailed', locale, detail)}\n`);
      return EXIT.USAGE;
    }
  }

  const core = await loadCore(packageRoot, [options.check ? 'checkLocalUpgrade' : 'migrateLocalSource', 'formatLocalDiagnostic']);
  const coreOptions = {
    ...(options.from !== undefined ? { fromVersion: options.from } : {}),
    ...(options.acceptSemanticChanges ? { allowSemanticChanges: true } : {}),
  };
  const result = options.check ? core.checkLocalUpgrade(source, coreOptions) : core.migrateLocalSource(source, coreOptions);
  if (!result || typeof result !== 'object' || !Array.isArray(result.diagnostics)) {
    throw new CliError('The core build returned an invalid migration result. Run "npm run build" again.', EXIT.DOCUMENT);
  }
  if (!options.check && typeof result.source !== 'string') {
    throw new CliError('The core build returned a migration result without source. Run "npm run build" again.', EXIT.DOCUMENT);
  }

  const label = input === '-' ? '<stdin>' : displayPath(input);
  const diagnostics = result.diagnostics.map((d) => ({ ...d, message: core.formatLocalDiagnostic(d, locale) }));
  const ok = result.ok === true;

  if (options.json) {
    const report = {
      file: label, mode: options.check ? 'check' : 'migrate', ok,
      fromVersion: result.fromVersion, toVersion: result.toVersion,
      needsMigration: result.needsMigration === true, diagnostics,
    };
    if (options.check) {
      stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return !ok || result.needsMigration === true ? 1 : 0;
    }
    report.changed = result.changed === true;
    report.edits = Array.isArray(result.edits) ? result.edits : [];
    if (!ok) { stdout.write(`${JSON.stringify(report, null, 2)}\n`); return 1; }
    if (options.output !== undefined) {
      report.output = path.resolve(options.output);
      await writeNewFile(input, options.output, result.source);
    } else {
      report.source = result.source;
    }
    stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return EXIT.OK;
  }

  if (options.check) {
    for (const d of diagnostics) stdout.write(`${formatDiagnostic(label, d)}\n`);
    if (!ok) {
      stdout.write(`${diagnostics.length === 0
        ? message('notApplied', locale, label)
        : message('blocked', locale, diagnostics.filter((item) => item.severity === 'error').length || diagnostics.length)}\n`);
      return 1;
    }
    if (result.needsMigration === true) {
      stdout.write(`${message('needed', locale, `${result.fromVersion} -> ${result.toVersion}`)}\n`);
      return 1;
    }
    stdout.write(`${message('current', locale, result.toVersion)}\n`);
    return EXIT.OK;
  }

  if (!ok) {
    for (const d of diagnostics) stderr.write(`${formatDiagnostic(label, d)}\n`);
    if (diagnostics.length === 0) stderr.write(`reactive-md: ${message('notApplied', locale, label)}\n`);
    return 1;
  }
  for (const d of diagnostics) {
    if (d.severity === 'warning') stderr.write(`${formatDiagnostic(label, d)}\n`);
  }
  if (options.output !== undefined) await writeNewFile(input, options.output, result.source);
  else stdout.write(result.source);
  return EXIT.OK;
}
