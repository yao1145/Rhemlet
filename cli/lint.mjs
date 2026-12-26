import { readFile, stat } from 'node:fs/promises';
import { extractLocale, readStdin } from './args.mjs';
import { escapeControlChars } from './document.mjs';
import { CliError, EXIT, errorText } from './errors.mjs';
import { expandLintInputs } from './glob.mjs';
import { loadCore } from './package.mjs';
import { resolveCliCompileOptions, validateProjectOptions } from './project-options.mjs';

const HELP = {
  en: `Usage: rhemlet lint [--json] [--warnings-as-errors] [--locale en|zh] [options] <file... | ->

Check Rhemlet documents with the language compiler. Use - for stdin.
Directories include .rmd and legacy .reactive.md files. Use explicit paths or globs for other suffixes.
Options: --json                       Print an array of file reports
         --preset <default|minimal|none>
                                      Preset assembly (default: default)
         --project-root <dir>         Discover trusted plugin/ and theme/ entries
         --theme-dir <dir>            Custom relative theme directory under project root
         --plugin-dir <dir>           Custom relative plugin directory under project root
         --extensions <file>          Manual relative extensions entry under project root
         --document-expressions FILE  Read a negotiated numeric expression contract (JSON)
         --warnings-as-errors, --strict  Fail on warnings as well as errors
         --locale en|zh               Language for messages (default: en)
         --                           Treat remaining arguments as file paths
         --help, -h                   Show this help
Exit codes: 0 clean, 1 diagnostics, 2 usage or file-read error.
`,
  zh: `用法：rhemlet lint [--json] [--warnings-as-errors] [--locale en|zh] [选项] <文件... | ->

使用语言编译器检查 Rhemlet 文档。用 - 读取标准输入。
目录只扫描 .rmd 与旧版 .reactive.md 文件；其他后缀请传入文件路径或 glob。
选项：--json                       输出文件报告数组
      --preset <default|minimal|none>
                                   预设装配（默认：default）
      --project-root <dir>         发现受信任项目下的 plugin/ 与 theme/
      --theme-dir <dir>            项目根目录下的自定义主题相对目录
      --plugin-dir <dir>           项目根目录下的自定义插件相对目录
      --extensions <file>          项目根目录下的手动扩展入口相对路径
      --document-expressions FILE  读取协商后的数值表达式契约（JSON）
      --warnings-as-errors, --strict  警告也视为失败
      --locale en|zh               诊断消息语言（默认 en）
      --                           其后的参数都按文件路径处理
      --help, -h                   显示此帮助
退出码：0 无问题，1 有诊断，2 用法或读取失败。
`,
};

const MESSAGES = {
  unknownOption: { en: (a, h) => `Unknown option: ${a}\n${h}`, zh: (a, h) => `未知选项：${a}\n${h}` },
  supplyFiles: { en: (_v, h) => `Supply files or one stdin argument (-).\n${h}`, zh: (_v, h) => `请提供文件或一个标准输入参数（-）。\n${h}` },
  invalidLocale: { en: (v, h) => `Invalid --locale value: ${v}. Use en or zh.\n${h}`, zh: (v, h) => `--locale 的值无效：${v}。请使用 en 或 zh。\n${h}` },
  missingValue: { en: (f, h) => `Option ${f} requires a non-empty value.\n${h}`, zh: (f, h) => `选项 ${f} 需要非空值。\n${h}` },
  readFailed: { en: (d) => `Cannot read input: ${d}`, zh: (d) => `无法读取输入：${d}` },
};

const VALUE_FLAGS = {
  '--document-expressions': 'contractPath',
  '--preset': 'preset',
  '--project-root': 'projectRoot',
  '--theme-dir': 'themeDir',
  '--plugin-dir': 'pluginDir',
  '--extensions': 'extensions',
};

const msg = (kind, locale, value, help) => MESSAGES[kind][locale === 'zh' ? 'zh' : 'en'](value, help);

export async function runLint(rawArgs, context) {
  const { stdout, stderr } = context;
  const { locale, invalid, args } = extractLocale(rawArgs);
  const help = HELP[locale === 'zh' ? 'zh' : 'en'];
  if (invalid !== undefined) { stderr.write(msg('invalidLocale', locale, invalid, help)); return 2; }
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { stdout.write(help); return 0; }
  if (args.shift() !== 'lint') { stderr.write(help); return 2; }

  let json = false;
  let strict = false;
  let pathsOnly = false;
  const projectOpts = {};
  const files = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!pathsOnly && arg === '--') { pathsOnly = true; continue; }
    if (!pathsOnly && arg === '--json') { json = true; continue; }
    if (!pathsOnly && (arg === '--warnings-as-errors' || arg === '--strict')) { strict = true; continue; }
    if (!pathsOnly && (arg === '--help' || arg === '-h')) { stdout.write(help); return 0; }

    if (!pathsOnly && arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const flag = eq >= 0 ? arg.slice(0, eq) : arg;
      const key = Object.hasOwn(VALUE_FLAGS, flag) ? VALUE_FLAGS[flag] : null;
      if (key) {
        const value = eq >= 0 ? arg.slice(eq + 1) : args[++i];
        if (!value || value.startsWith('-')) { stderr.write(msg('missingValue', locale, flag, help)); return 2; }
        if (projectOpts[key] !== undefined) { stderr.write(help); return 2; }
        projectOpts[key] = value;
        continue;
      }
    }
    if (!pathsOnly && arg.startsWith('-') && arg !== '-') {
      stderr.write(msg('unknownOption', locale, arg, help));
      return 2;
    }
    files.push(arg);
  }
  const projectError = validateProjectOptions(projectOpts);
  if (projectError) { stderr.write(`${projectError}\n${help}`); return 2; }
  if (!files.length || files.filter((file) => file === '-').length > 1) {
    stderr.write(msg('supplyFiles', locale, '', help));
    return 2;
  }

  let compileOptions;
  try {
    compileOptions = (await resolveCliCompileOptions(context.packageRoot, projectOpts)).compileOptions;
  } catch (error) {
    if ((error instanceof CliError && error.exitCode === EXIT.IO) || (projectOpts.contractPath && !projectOpts.projectRoot)) {
      stderr.write(locale === 'zh'
        ? '无法读取文档表达式契约（最多 64 KiB 的 UTF-8 JSON 文件）。\n'
        : 'Cannot read document expression contract (expected a UTF-8 JSON file up to 64 KiB).\n');
    } else {
      stderr.write(locale === 'zh'
        ? `无法加载项目或预设配置：${errorText(error)}\n`
        : `Cannot load project or preset configuration: ${errorText(error)}\n`);
    }
    return 2;
  }

  const { compileLocal, formatLocalDiagnostic } = await loadCore(context.packageRoot, ['compileLocal', 'formatLocalDiagnostic']);
  const expanded = [];
  for (const file of files) {
    if (file !== '-' && (/[*?]/.test(file) || (await stat(file).catch(() => null))?.isDirectory())) {
      expanded.push(...await expandLintInputs([file]));
    } else {
      expanded.push(file);
    }
  }
  const reports = [];
  let exitCode = 0;
  for (const file of expanded) {
    const name = file === '-' ? '<stdin>' : file;
    try {
      const source = file === '-' ? await readStdin() : await readFile(file, 'utf8');
      const result = compileLocal(source, compileOptions);
      const ok = result.ok && (!strict || !result.diagnostics.length);
      reports.push({ file: name, ok, diagnostics: result.diagnostics.map((d) => ({ ...d, message: formatLocalDiagnostic(d, locale) })) });
      if (!ok) exitCode = Math.max(exitCode, 1);
    } catch (error) {
      exitCode = 2;
      const detail = locale === 'zh' ? (typeof error?.code === 'string' ? error.code : '读取失败') : errorText(error);
      reports.push({ file: name, ok: false, diagnostics: [{
        code: 'cli.io', message: msg('readFailed', locale, detail), severity: 'error', range: { start: 0, end: 0 }, line: 1, column: 1,
      }] });
    }
  }
  if (json) {
    stdout.write(`${JSON.stringify(reports, null, 2)}\n`);
  } else {
    for (const report of reports) {
      for (const item of report.diagnostics) {
        stdout.write(`${escapeControlChars(report.file)}:${item.line}:${item.column}: ${item.severity} ${escapeControlChars(item.code)} ${escapeControlChars(item.message)}\n`);
      }
      if (!report.diagnostics.length) stdout.write(`${JSON.stringify(report.file)}: OK\n`);
    }
  }
  return exitCode;
}
