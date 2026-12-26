import { parseBuildArgs } from './args.mjs';
import { runBuild } from './build.mjs';
import { runCapabilities } from './capabilities.mjs';
import { runCheck } from './check.mjs';
import { EXIT, usageError } from './errors.mjs';
import { buildHelp, mainHelp } from './help.mjs';
import { runInit } from './init.mjs';
import { runLint } from './lint.mjs';
import { runMcp } from './mcp.mjs';
import { runMigrate } from './migrate.mjs';
import { readPackageInfo } from './package.mjs';

const COMMANDS = {
  build: async (rest, context) => {
    const options = parseBuildArgs(rest);
    if (options.help) {
      context.stdout.write(buildHelp());
      return EXIT.OK;
    }
    return runBuild(options, context);
  },
  capabilities: runCapabilities,
  mcp: runMcp,
  migrate: runMigrate,
  check: runCheck,
  init: runInit,
};

/** Entry point shared by bin/reactive-md.mjs. */
export async function runCli(argv, context) {
  const [command, ...rest] = argv;
  if (command === '--version' || command === '-v' || command === '-V') {
    context.stdout.write(`${(await readPackageInfo(context.packageRoot)).version}\n`);
    return EXIT.OK;
  }
  if (command === '--help' || command === '-h' || command === undefined) {
    const stream = command === undefined ? context.stderr : context.stdout;
    stream.write(mainHelp((await readPackageInfo(context.packageRoot)).version));
    return command === undefined ? EXIT.USAGE : EXIT.OK;
  }
  if (command === 'lint') return runLint(argv, context);
  const handler = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : null;
  if (!handler) throw usageError(`Unknown command "${command}". Run "reactive-md --help" for usage.`);
  return handler(rest, context);
}
