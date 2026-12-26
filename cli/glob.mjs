import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { compareText } from './document.mjs';
import { CliError, EXIT, fsFailure } from './errors.mjs';

const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git', 'dist', 'dist-library']);
const GLOB_MAGIC = /[*?]/;
const normalizePattern = (pattern) => pattern.replace(/\\/g, '/');
// Preserve the old suffix; do not claim unrelated README.md or R Markdown's .Rmd.
const isReactiveDocument = (file) => {
  const name = path.basename(file);
  return name.endsWith('.rmd') || name.toLowerCase().endsWith('.reactive.md');
};

/** @param {string} input */
export const hasGlobMagic = (input) => GLOB_MAGIC.test(input);

/** Convert a simple glob (`*`, `?`, `**`) to a forward-slash RegExp. */
export function globToRegExp(pattern) {
  const normalized = normalizePattern(pattern);
  let source = '^';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        i += 1;
        source += normalized[i + 1] === '/' ? (i += 1, '(?:.*/)?') : '.*';
      } else {
        source += '[^/]*';
      }
    } else {
      source += ch === '?' ? '[^/]' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`${source}$`);
}

function splitGlob(pattern) {
  const normalized = normalizePattern(pattern);
  const segments = normalized.split('/');
  const firstMagic = segments.findIndex((seg) => GLOB_MAGIC.test(seg));
  const index = firstMagic < 0 ? segments.length : firstMagic;
  let baseText = segments.slice(0, index).join('/');
  if (baseText === '') baseText = normalized.startsWith('/') ? '/' : '.';
  if (/^[A-Za-z]:$/.test(baseText)) baseText += '/';
  return { base: path.resolve(baseText), tail: segments.slice(index).join('/') };
}

/** Walk a directory tree, skipping VCS/package/build dirs and symlinked dirs. */
export async function walkFiles(base, options = {}) {
  const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
  const filter = options.filter ?? (() => true);
  const topLevel = options.topLevel !== false;
  const files = [];

  async function visit(directory, depth) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (depth === 0 && topLevel) throw fsFailure('Cannot read directory', directory, error, EXIT.IO);
      return;
    }
    entries.sort((a, b) => compareText(a.name, b.name));
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name) && depth + 1 < maxDepth) await visit(full, depth + 1);
      } else if (entry.isFile()) {
        if (filter(full)) files.push(full);
      } else if (entry.isSymbolicLink()) {
        const info = await stat(full).catch(() => null);
        if (info?.isFile() && filter(full)) files.push(full);
      }
    }
  }
  await visit(base, 0);
  return files;
}

/** Expand lint inputs into a deduplicated, sorted list of absolute paths. */
export async function expandLintInputs(inputs) {
  const files = new Map();
  const add = (file) => {
    const absolute = path.resolve(file);
    const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
    if (!files.has(key)) files.set(key, absolute);
  };

  for (const input of inputs) {
    if (hasGlobMagic(input)) {
      const { base, tail } = splitGlob(input);
      const info = await stat(base).catch((error) => { throw fsFailure('Glob base does not exist', base, error, EXIT.IO); });
      if (!info.isDirectory()) continue;
      const matcher = globToRegExp(tail);
      const maxDepth = tail.includes('**') ? Number.POSITIVE_INFINITY : Math.max(1, tail.split('/').length);
      const matches = await walkFiles(base, {
        maxDepth,
        filter: (file) => matcher.test(path.relative(base, file).split(path.sep).join('/')),
        topLevel: true,
      });
      for (const file of matches) add(file);
      continue;
    }
    const absolute = path.resolve(input);
    const info = await stat(absolute).catch((error) => {
      throw new CliError(`No such file or directory: "${input}".`, EXIT.IO, { cause: error });
    });
    if (info.isDirectory()) {
      for (const file of await walkFiles(absolute, { filter: isReactiveDocument, topLevel: true })) add(file);
    } else if (info.isFile()) {
      add(absolute);
    } else {
      throw new CliError(`Lint input is not a regular file or directory: "${input}".`, EXIT.IO);
    }
  }
  return [...files.values()].sort(compareText);
}
