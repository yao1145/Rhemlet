import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

// Match the public-package / browser gate convention. If a packed consumer
// is selected, never silently fall back to this checkout's local build.
const consumer = process.env.RMD_V3_CONSUMER;
const directory = consumer && resolve(consumer, 'node_modules/@rhemlet/engine');
const pkg = directory && JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));

export function exported(id) {
  if (!directory) return new URL(import.meta.resolve(id));
  const entry = pkg.exports[id.replace(/^@rhemlet/engine/, '.')];
  const target = typeof entry === 'string' ? entry : entry?.import;
  if (!target?.startsWith('./') || !resolve(directory, target).startsWith(directory + sep)) {
    throw new Error('Missing or unsafe candidate export: ' + id);
  }
  return pathToFileURL(resolve(directory, target));
}

export function identify() {
  const digest = id => createHash('sha256').update(readFileSync(exported(id))).digest('hex');
  return {
    packageSource: consumer ? 'installed-consumer' : 'checkout',
    entrySha256: digest('@rhemlet/engine'),
    compilerSha256: digest('@rhemlet/engine/compiler/v3.wasm'),
  };
}
