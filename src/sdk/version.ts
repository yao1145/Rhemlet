/**
 * SDK protocol identities and package version.
 * Independent from each other and from the document syntax revision.
 */
export const LOCAL_SDK_VERSION = '0.7.0' as const;
/** Engine package release identity. Must match package.json. */
export const LOCAL_ENGINE_VERSION = '0.12.2' as const;
export const LOCAL_COMPONENT_PROTOCOL = 'rhemlet-component/v1' as const;
/** Legacy configuration protocol. Readable through the v1 compatibility profile. */
export const LOCAL_CONFIG_PROTOCOL = 'rhemlet-config/v1' as const;
/** Historical pre-rename configuration protocol from v0.7.0. */
export const LEGACY_CONFIG_PROTOCOL = 'reactive-md-config/v1' as const;
export const LEGACY_CONFIG_PROTOCOL_V2 = 'reactive-md-config/v2' as const;
/** Assembly-based configuration protocol. New configs are written in this form. */
export const LOCAL_CONFIG_PROTOCOL_V2 = 'rhemlet-config/v2' as const;
export const LOCAL_PRESET_PROTOCOL = 'rhemlet-preset/v1' as const;
export const LOCAL_REACT_PRESET_PROTOCOL = 'rhemlet-react-preset/v1' as const;
export const LOCAL_ASSEMBLY_PROTOCOL = 'rhemlet-assembly/v1' as const;
export const LOCAL_EXTENSIONS_PROTOCOL = 'rhemlet-extensions/v1' as const;

/** Bounded range syntax: exact, `^`, `~`, `=`, `>`, `>=`, `<`, `<=`. */
export const MAX_LOCAL_VERSION_RANGE_LENGTH = 128;
export const MAX_LOCAL_VERSION_COMPARATORS = 8;

interface ParsedVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (string | number)[];
}

export type LocalVersionOperator = '=' | '>' | '>=' | '<' | '<=';

export interface LocalVersionComparator {
  readonly operator: LocalVersionOperator;
  readonly version: ParsedVersion;
}

export interface LocalVersionRange {
  readonly source: string;
  readonly comparators: readonly LocalVersionComparator[];
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const cmp = (a: string | number, b: string | number) => (a === b ? 0 : a < b ? -1 : 1);
const mainVersion = (major: number, minor: number, patch: number): ParsedVersion =>
  ({ major, minor, patch, prerelease: Object.freeze([]) });

function parsePrerelease(text: string | undefined): readonly (string | number)[] | null {
  if (text === undefined) return Object.freeze([]);
  const parsed: (string | number)[] = [];
  for (const part of text.split('.')) {
    if (part.length === 0) return null;
    if (/^\d+$/.test(part)) {
      if ((part.length > 1 && part.startsWith('0')) || !Number.isSafeInteger(Number(part))) return null;
      parsed.push(Number(part));
    } else {
      parsed.push(part);
    }
  }
  return Object.freeze(parsed);
}

function parseVersion(text: string): ParsedVersion | null {
  const match = VERSION.exec(text);
  if (!match) return null;
  const [, major, minor, patch, pre] = match;
  if ([major, minor, patch].some((p) => (p.length > 1 && p.startsWith('0')) || !Number.isSafeInteger(Number(p)))) return null;
  const prerelease = parsePrerelease(pre);
  return prerelease ? { major: Number(major), minor: Number(minor), patch: Number(patch), prerelease } : null;
}

function compareVersions(left: ParsedVersion, right: ParsedVersion): number {
  const core = cmp(left.major, right.major) || cmp(left.minor, right.minor) || cmp(left.patch, right.patch);
  if (core !== 0) return core;
  if (!left.prerelease.length && !right.prerelease.length) return 0;
  if (!left.prerelease.length) return 1;
  if (!right.prerelease.length) return -1;
  const len = Math.min(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const a = left.prerelease[i];
    const b = right.prerelease[i];
    const order = typeof a === typeof b ? cmp(a, b) : typeof a === 'number' ? -1 : 1;
    if (order !== 0) return order;
  }
  return cmp(left.prerelease.length, right.prerelease.length);
}

function expandComparator(operator: LocalVersionOperator | '^' | '~', version: ParsedVersion): LocalVersionComparator[] {
  if (operator === '^') {
    const upper = version.major > 0 ? mainVersion(version.major + 1, 0, 0)
      : version.minor > 0 ? mainVersion(0, version.minor + 1, 0) : mainVersion(0, 0, version.patch + 1);
    return [{ operator: '>=', version }, { operator: '<', version: upper }];
  }
  if (operator === '~') {
    return [{ operator: '>=', version }, { operator: '<', version: mainVersion(version.major, version.minor + 1, 0) }];
  }
  return [{ operator, version }];
}

const OP_MATCH: Readonly<Record<string, (order: number) => boolean>> = {
  '=': (o) => o === 0,
  '>': (o) => o > 0,
  '>=': (o) => o >= 0,
  '<': (o) => o < 0,
  '<=': (o) => o <= 0,
};

/** Parse a bounded semver range; unsupported syntax returns null. */
export function parseLocalVersionRange(source: unknown): LocalVersionRange | null {
  if (typeof source !== 'string') return null;
  const text = source.trim();
  if (text.length === 0 || text.length > MAX_LOCAL_VERSION_RANGE_LENGTH) return null;
  const tokens = text.split(/\s+/);
  if (tokens.length === 0 || tokens.length > MAX_LOCAL_VERSION_COMPARATORS) return null;
  const comparators: LocalVersionComparator[] = [];
  for (const token of tokens) {
    const m = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(token);
    if (!m) return null;
    const version = parseVersion(m[2]);
    if (!version) return null;
    comparators.push(...expandComparator((m[1] as LocalVersionOperator | '^' | '~') ?? '=', version));
    if (comparators.length > MAX_LOCAL_VERSION_COMPARATORS * 2) return null;
  }
  return Object.freeze({ source: text, comparators: Object.freeze(comparators) });
}

/** True when `version` is a valid, complete semantic version. */
export const isLocalVersion = (value: unknown): value is string =>
  typeof value === 'string' && parseVersion(value) !== null;

/** Check one installed version against a parsed or textual range. */
export function localVersionSatisfies(version: string, range: string | LocalVersionRange): boolean {
  try {
    const installed = parseVersion(version);
    const parsed = typeof range === 'string' ? parseLocalVersionRange(range) : range;
    if (!installed || !parsed || !Array.isArray(parsed.comparators) || parsed.comparators.length === 0) return false;
    if (installed.prerelease.length && !parsed.comparators.some(({ version: c }) =>
      c.prerelease.length && c.major === installed.major && c.minor === installed.minor && c.patch === installed.patch)) {
      return false;
    }
    for (const comparator of parsed.comparators) {
      if (!comparator) return false;
      const { operator, version: target } = comparator;
      if (typeof operator !== 'string' || !Object.hasOwn(OP_MATCH, operator)) return false;
      if (!OP_MATCH[operator](compareVersions(installed, target))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export const isLocalVersionRange = (value: unknown): value is LocalVersionRange =>
  typeof value === 'object' && value !== null
  && typeof (value as LocalVersionRange).source === 'string'
  && Array.isArray((value as LocalVersionRange).comparators);
