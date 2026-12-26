import { CliError, EXIT, errorText } from './errors.mjs';
import { loadMcp } from './package.mjs';
import { validateProjectOptions } from './project-options.mjs';

const HELP = {
  en: `Usage: reactive-md mcp [options]

Start the ReactiveMD MCP JSON-RPC 2.0 server over stdio. Accepts
newline-delimited and Content-Length framed messages on stdin and writes
newline-delimited JSON-RPC responses on stdout.

Options:
      --preset <default|minimal|none>
                                   Preset assembly (default: default)
      --project-root <dir>         Discover trusted plugin/ and theme/ entries
      --theme-dir <dir>            Custom relative theme directory under project root
      --plugin-dir <dir>           Custom relative plugin directory under project root
      --extensions <file>          Manual relative extensions entry under project root
      --document-expressions FILE  Negotiated numeric expression contract (JSON)
      --locale <en|zh>             Output message language (default: en)
      --theme <name>               Active theme name for font alias resolution
  -h, --help                       Show this help

Exit codes: 0 success, 2 usage error, 3 server or project load error.
`,
  zh: `用法：reactive-md mcp [选项]

通过 stdio 启动 ReactiveMD MCP JSON-RPC 2.0 服务。标准输入支持按行分隔和
Content-Length 分帧消息，标准输出写入按行分隔的 JSON-RPC 响应。

选项：
      --preset <default|minimal|none>
                                   预设装配（默认：default）
      --project-root <dir>         发现受信任项目下的 plugin/ 与 theme/
      --theme-dir <dir>            项目根目录下的自定义主题相对目录
      --plugin-dir <dir>           项目根目录下的自定义插件相对目录
      --extensions <file>          项目根目录下的手动扩展入口相对路径
      --document-expressions FILE  协商后的数值表达式契约（JSON）
      --locale <en|zh>             输出消息语言（默认：en）
      --theme <name>               用于解析字体别名的当前主题名称
  -h, --help                       显示此帮助

退出码：0 成功，2 用法错误，3 服务或项目加载错误。
`,
};

const VALUE_FLAGS = {
  '--preset': 'preset',
  '--project-root': 'projectRoot',
  '--theme-dir': 'themeDir',
  '--plugin-dir': 'pluginDir',
  '--extensions': 'extensions',
  '--document-expressions': 'contractPath',
  '--locale': 'locale',
  '--theme': 'theme',
};

function peekLocale(args) {
  let locale = 'en';
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i];
    if (raw === '--locale' || raw.startsWith('--locale=')) {
      const value = raw === '--locale' ? args[++i] : raw.slice('--locale='.length);
      if (value === 'en' || value === 'zh') locale = value;
    }
  }
  return locale;
}

function parseMcpArgs(args) {
  const options = { locale: peekLocale(args), help: false };
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i];
    if (raw === '--help' || raw === '-h') {
      options.help = true;
      continue;
    }
    const eq = raw.indexOf('=');
    const hasInline = eq >= 0 && raw.startsWith('--');
    const flag = hasInline ? raw.slice(0, eq) : raw;
    const key = Object.hasOwn(VALUE_FLAGS, flag) ? VALUE_FLAGS[flag] : null;
    if (!key) {
      throw new CliError(
        options.locale === 'zh' ? `未知选项：${raw}` : `Unknown option: ${raw}`,
        EXIT.USAGE,
      );
    }
    const value = hasInline ? raw.slice(eq + 1) : args[++i];
    if (value === undefined || value === '' || (!hasInline && value.startsWith('-'))) {
      throw new CliError(
        options.locale === 'zh' ? `选项 ${flag} 需要非空值。` : `Option ${flag} requires a non-empty value.`,
        EXIT.USAGE,
      );
    }
    if (key === 'locale' && value !== 'en' && value !== 'zh') {
      throw new CliError(`Invalid --locale value: "${value}". Use en or zh.`, EXIT.USAGE);
    }
    options[key] = value;
  }
  const projectError = validateProjectOptions(options);
  if (projectError) throw new CliError(projectError, EXIT.USAGE);
  return options;
}

/** `reactive-md mcp` */
export async function runMcp(args, { packageRoot, stdout, stderr }) {
  const options = parseMcpArgs(args);
  if (options.help) {
    stdout.write(HELP[options.locale]);
    return EXIT.OK;
  }

  let mcp;
  try {
    mcp = await loadMcp(packageRoot, ['startLocalMcpStdioServer']);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(`Cannot load MCP server: ${errorText(error)}`, EXIT.DOCUMENT, { cause: error });
  }

  const stdioServer = mcp.startLocalMcpStdioServer({
    ...(options.preset !== undefined ? { preset: options.preset } : {}),
    ...(options.projectRoot !== undefined ? { projectRoot: options.projectRoot } : {}),
    ...(options.themeDir !== undefined ? { themeDir: options.themeDir } : {}),
    ...(options.pluginDir !== undefined ? { pluginDir: options.pluginDir } : {}),
    ...(options.extensions !== undefined ? { extensions: options.extensions } : {}),
    ...(options.contractPath !== undefined ? { documentExpressions: options.contractPath } : {}),
    ...(options.locale !== undefined ? { locale: options.locale } : {}),
    ...(options.theme !== undefined ? { theme: options.theme } : {}),
    stdout,
    stderr,
  });

  await stdioServer.closed;
  return EXIT.OK;
}
