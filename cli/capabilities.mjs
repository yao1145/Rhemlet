import path from 'node:path';
import { CliError, EXIT, errorText } from './errors.mjs';
import { atomicWriteFile } from './fs-utils.mjs';
import { loadAuthoring } from './package.mjs';
import { resolveCliCompileOptions, validateProjectOptions } from './project-options.mjs';

const HELP = {
  en: `Usage: reactive-md capabilities [options]

Emit a deterministic JSON capability manifest (reactive-md-capabilities/v1)
describing the active preset, themes, fonts, syntax rules, components,
expression functions, diagnostics and verified examples.

Options:
      --preset <default|minimal|none>
                                   Preset assembly (default: default)
      --project-root <dir>         Discover trusted plugin/ and theme/ entries
      --theme-dir <dir>            Custom relative theme directory under project root
      --plugin-dir <dir>           Custom relative plugin directory under project root
      --extensions <file>          Manual relative extensions entry under project root
      --document-expressions FILE  Negotiated numeric expression contract (JSON)
      --locale <en|zh>             Output text language (default: en)
      --theme <name>               Active theme name for font alias resolution
      --no-examples                Omit compiled example snippets
      --no-diagnostics             Omit diagnostic code catalog
  -o, --output <file>              Write JSON to a file instead of stdout
  -h, --help                       Show this help

Exit codes: 0 success, 2 usage error, 3 project load/config error, 4 I/O error.
`,
  zh: `用法：reactive-md capabilities [选项]

输出确定性的 JSON 能力清单（reactive-md-capabilities/v1），描述当前预设、主题、
字体、语法规则、组件、表达式函数、诊断码与示例。

选项：
      --preset <default|minimal|none>
                                   预设装配（默认：default）
      --project-root <dir>         发现受信任项目下的 plugin/ 与 theme/
      --theme-dir <dir>            项目根目录下的自定义主题相对目录
      --plugin-dir <dir>           项目根目录下的自定义插件相对目录
      --extensions <file>          项目根目录下的手动扩展入口相对路径
      --document-expressions FILE  协商后的数值表达式契约（JSON）
      --locale <en|zh>             文案语言（默认：en）
      --theme <name>               用于解析字体别名的当前主题名称
      --no-examples                省略示例片段
      --no-diagnostics             省略诊断码目录
  -o, --output <file>              将 JSON 写入文件而非标准输出
  -h, --help                       显示此帮助

退出码：0 成功，2 用法错误，3 项目加载或配置错误，4 I/O 错误。
`,
};

function readFlagValue(args, index, flag, inlineValue) {
  if (inlineValue !== undefined) return { value: inlineValue, nextIndex: index };
  const value = args[index + 1];
  if (value === undefined || value.startsWith('-')) {
    throw new CliError(`Option ${flag} requires a value.`, EXIT.USAGE);
  }
  return { value, nextIndex: index + 1 };
}

function parseCapabilitiesArgs(args) {
  const options = {
    locale: 'en',
    includeExamples: true,
    includeDiagnostics: true,
    help: false,
  };
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i];
    if (raw === '--help' || raw === '-h') {
      options.help = true;
      continue;
    }
    if (raw === '--no-examples') {
      options.includeExamples = false;
      continue;
    }
    if (raw === '--no-diagnostics') {
      options.includeDiagnostics = false;
      continue;
    }
    const eq = raw.indexOf('=');
    const flag = eq >= 0 && raw.startsWith('--') ? raw.slice(0, eq) : raw;
    const inlineValue = eq >= 0 && raw.startsWith('--') ? raw.slice(eq + 1) : undefined;

    if (flag === '--preset') {
      const next = readFlagValue(args, i, flag, inlineValue);
      options.preset = next.value;
      i = next.nextIndex;
      continue;
    }
    if (flag === '--project-root') {
      const next = readFlagValue(args, i, flag, inlineValue);
      options.projectRoot = next.value;
      i = next.nextIndex;
      continue;
    }
    if (flag === '--theme-dir') {
      const next = readFlagValue(args, i, flag, inlineValue);
      options.themeDir = next.value;
      i = next.nextIndex;
      continue;
    }
    if (flag === '--plugin-dir') {
      const next = readFlagValue(args, i, flag, inlineValue);
      options.pluginDir = next.value;
      i = next.nextIndex;
      continue;
    }
    if (flag === '--extensions') {
      const next = readFlagValue(args, i, flag, inlineValue);
      options.extensions = next.value;
      i = next.nextIndex;
      continue;
    }
    if (flag === '--document-expressions') {
      const next = readFlagValue(args, i, flag, inlineValue);
      options.contractPath = next.value;
      i = next.nextIndex;
      continue;
    }
    if (flag === '--locale') {
      const next = readFlagValue(args, i, flag, inlineValue);
      if (next.value !== 'en' && next.value !== 'zh') {
        throw new CliError(`Invalid --locale value: "${next.value}". Use en or zh.`, EXIT.USAGE);
      }
      options.locale = next.value;
      i = next.nextIndex;
      continue;
    }
    if (flag === '--theme') {
      const next = readFlagValue(args, i, flag, inlineValue);
      options.theme = next.value;
      i = next.nextIndex;
      continue;
    }
    if (flag === '-o' || flag === '--output') {
      const next = readFlagValue(args, i, flag, inlineValue);
      options.output = next.value;
      i = next.nextIndex;
      continue;
    }
    throw new CliError(`Unknown option: ${raw}`, EXIT.USAGE);
  }
  const projectError = validateProjectOptions(options);
  if (projectError) throw new CliError(projectError, EXIT.USAGE);
  return options;
}

/**
 * `reactive-md capabilities`
 * @param {string[]} args
 * @param {{packageRoot: string, stdout: NodeJS.WritableStream, stderr: NodeJS.WritableStream}} context
 */
export async function runCapabilities(args, context) {
  const { packageRoot, stdout, stderr } = context;
  const options = parseCapabilitiesArgs(args);
  if (options.help) {
    stdout.write(HELP[options.locale]);
    return EXIT.OK;
  }

  let resolved;
  try {
    resolved = await resolveCliCompileOptions(packageRoot, options);
  } catch (error) {
    if (options.contractPath && !options.projectRoot && error?.code === 'ENOENT') {
      throw new CliError(`Cannot read document expression contract: ${errorText(error)}`, EXIT.IO, { cause: error });
    }
    if (error instanceof CliError) throw error;
    throw new CliError(`Cannot load project or preset configuration: ${errorText(error)}`, EXIT.DOCUMENT, { cause: error });
  }

  const { createLocalCapabilityManifest } = await loadAuthoring(packageRoot, ['createLocalCapabilityManifest']);
  let manifest;
  try {
    manifest = createLocalCapabilityManifest({
      ...(resolved.compileOptions ? { compileOptions: resolved.compileOptions } : {}),
      locale: options.locale,
      ...(options.theme ? { theme: options.theme } : {}),
      ...(resolved.preset ? { preset: resolved.preset } : {}),
      includeExamples: options.includeExamples,
      includeDiagnostics: options.includeDiagnostics,
    });
  } catch (error) {
    stderr.write(`${errorText(error)}\n`);
    return EXIT.DOCUMENT;
  }

  const json = `${JSON.stringify(manifest, null, 2)}\n`;
  if (options.output) {
    await atomicWriteFile(path.resolve(options.output), json);
  } else {
    stdout.write(json);
  }
  return EXIT.OK;
}
