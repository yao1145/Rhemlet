#!/usr/bin/env node
/*
 * reactive-md command-line interface.
 *
 * Exit codes:
 *   0  success
 *   2  usage or argument error
 *   3  document compile, render, React or build-artifact error
 *   4  input or output file I/O error
 *   5  asset or security policy error
 *
 * Build artifacts and the package metadata are located relative to this file's
 * installed package root (bin/..), never the current working directory.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError, EXIT } from '../cli/errors.mjs';
import { runCli } from '../cli/main.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const context = {
  packageRoot,
  stdout: process.stdout,
  stderr: process.stderr,
};

// Project callbacks can log even after runCli resolves. Reserve the original
// writer for CLI output for the lifetime of this standalone process.
if (argv[0] === 'capabilities' || argv[0] === 'lint' || argv[0] === 'mcp') {
  context.stdout = { write: process.stdout.write.bind(process.stdout) };
  process.stdout.write = process.stderr.write.bind(process.stderr);
}

try {
  process.exitCode = await runCli(argv, context);
} catch (error) {
  if (error instanceof CliError) {
    if (!error.reported) {
      context.stderr.write(`reactive-md: ${error.message}\n`);
    }
    process.exitCode = error.exitCode;
  } else {
    const message = error instanceof Error ? error.message : String(error);
    context.stderr.write(`reactive-md: unexpected error: ${message}\n`);
    process.exitCode = EXIT.DOCUMENT;
  }
}
