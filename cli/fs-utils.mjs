import { randomUUID } from 'node:crypto';
import { open, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CliError, EXIT, errorCode, fsFailure, usageError } from './errors.mjs';

const MAX_CONTRACT_BYTES = 65536;

/** Both lint and build accept the same bounded, data-only negotiated contract. */
export async function readDocumentExpressionContract(filePath) {
  const file = await open(filePath, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_CONTRACT_BYTES) throw new TypeError('Invalid contract file');
    const buffer = Buffer.alloc(MAX_CONTRACT_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > MAX_CONTRACT_BYTES) throw new TypeError('Invalid contract size');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size)));
  } finally {
    await file.close();
  }
}

/** @param {string} filePath @param {{label: string, exitCode?: number}} options */
export async function readTextFile(filePath, { label, exitCode = EXIT.IO }) {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    throw fsFailure(label, filePath, error, exitCode);
  }
}

const pathKey = (candidate) => {
  const resolved = path.resolve(candidate);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};
const samePath = (a, b) => pathKey(a) === pathKey(b);
const realpathOrNull = (filePath) => realpath(filePath).catch(() => null);

/** Refuse to overwrite the input document, including through symlinks. */
export async function assertDistinctPaths(inputPath, outputPath) {
  const resolvedInput = path.resolve(inputPath);
  const resolvedOutput = path.resolve(outputPath);
  if (samePath(resolvedInput, resolvedOutput)) {
    throw usageError(`Output path must differ from the input document: "${resolvedInput}".`);
  }
  const inputReal = await realpathOrNull(resolvedInput);
  if (!inputReal) return;
  const outputReal = await realpathOrNull(resolvedOutput);
  if (outputReal && samePath(inputReal, outputReal)) {
    throw usageError(`Output path resolves to the input document: "${resolvedOutput}".`);
  }
  const parentReal = await realpathOrNull(path.dirname(resolvedOutput));
  if (parentReal && samePath(inputReal, path.join(parentReal, path.basename(resolvedOutput)))) {
    throw usageError(`Output path resolves to the input document: "${resolvedOutput}".`);
  }
}

/** Require the output directory to already exist and not be a directory target. */
export async function assertOutputDirectory(outputPath) {
  const absolute = path.resolve(outputPath);
  const directory = path.dirname(absolute);
  const info = await stat(directory).catch((error) => {
    throw new CliError(`Output directory does not exist: "${directory}". Create it before running build.`, EXIT.IO, { cause: error });
  });
  if (!info.isDirectory()) {
    throw new CliError(`Output parent is not a directory: "${directory}".`, EXIT.IO);
  }
  try {
    if ((await stat(absolute)).isDirectory()) {
      throw new CliError(`Output path is a directory: "${absolute}".`, EXIT.IO);
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (errorCode(error) !== 'ENOENT') throw fsFailure('Cannot inspect output path', absolute, error, EXIT.IO);
  }
}

/** Write through a unique temp file in the destination directory and rename into place. */
export async function atomicWriteFile(outputPath, content) {
  const absolute = path.resolve(outputPath);
  await assertOutputDirectory(absolute);
  const temporary = path.join(path.dirname(absolute), `.${path.basename(absolute)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { encoding: 'utf8', flag: 'wx' });
    await rename(temporary, absolute);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw fsFailure('Cannot write output file', absolute, error, EXIT.IO);
  }
}
