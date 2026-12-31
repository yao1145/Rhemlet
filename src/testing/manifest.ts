import type { LocalRuntime } from '../local/types';
import {
  defineLocalComponent,
  localComponentDigest,
  readLocalComponentManifest,
} from '../sdk/manifest';
import { resolveLocalComponentProp, resolveLocalComponentProps } from '../sdk/props';
import type { LocalComponentDefinition, LocalComponentProp } from '../sdk/types';
import { failed, passed } from './cases';
import type { LocalComplianceCaseResult, LocalComplianceSuiteResult } from './types';
import {
  componentRefOf,
  readComplianceValue,
  readErrorMessage,
  sameComplianceValue,
  suiteResult,
} from './values';

const STUB_RUNTIME = {
  evaluate(): never {
    throw new Error('Expression evaluation is not available in manifest compliance.');
  },
  text: (raw: string): string => raw,
} as Pick<LocalRuntime, 'evaluate' | 'text'>;

const INVALID_RAW: Readonly<Record<string, string>> = {
  number: 'not-a-number',
  boolean: 'maybe',
  enum: '__invalid__',
  table: 'not-a-table',
};
const INVALID_DEFAULT: Readonly<Record<string, unknown>> = {
  number: 'not-a-number',
  boolean: 'yes',
  enum: '__invalid__',
  string: 42,
  table: 'not-a-table',
};

function rejectCase(id: string, run: () => unknown, expected?: string): LocalComplianceCaseResult {
  try {
    run();
  } catch (error) {
    const message = readErrorMessage(error);
    return expected !== undefined && !message.includes(expected)
      ? failed(id, 'manifest', `Rejected with an unexpected message: ${message}`)
      : passed(id, 'manifest');
  }
  return failed(id, 'manifest', 'Invalid manifest input was accepted.');
}

function acceptedCase(id: string, run: () => unknown): LocalComplianceCaseResult {
  try {
    run();
    return passed(id, 'manifest');
  } catch (error) {
    return failed(id, 'manifest', `Expected acceptance, got: ${readErrorMessage(error)}`);
  }
}

/** Candidate that must not satisfy a string pattern, or null when none exists. */
function invalidPatternValue(pattern: string): string | null {
  try {
    const expression = new RegExp(pattern);
    return ['', 'x', '!', '\u0000'].find((candidate) => !expression.test(candidate)) ?? null;
  } catch {
    return null;
  }
}

function invalidRawFor(prop: LocalComponentProp): string | undefined {
  if (prop.kind !== 'string') return INVALID_RAW[prop.kind];
  if (prop.color === true) return '#zzz';
  return prop.pattern !== undefined ? invalidPatternValue(prop.pattern) ?? undefined : undefined;
}

const plainClone = (value: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(value));
const safePropName = (name: string): string => name.replace(/[^A-Za-z0-9._-]/g, '_');

/**
 * Execute manifest-level compliance for one component definition.
 */
export function runLocalManifestCompliance(input: unknown): LocalComplianceSuiteResult {
  let definition: LocalComponentDefinition;
  try {
    definition = readLocalComponentManifest(input);
  } catch (error) {
    const message = readErrorMessage(error);
    return suiteResult('manifest', 'invalid', null, [
      failed('manifest.normalize', 'manifest', message, [{ code: 'testing.manifest', message }]),
    ]);
  }

  const cases: LocalComplianceCaseResult[] = [];
  const plain = plainClone(definition);
  const digest = localComponentDigest(definition);
  const checkDigest = (id: string, candidate: unknown, errorMessage: string) => acceptedCase(id, () => {
    if (localComponentDigest(candidate as LocalComponentDefinition) !== digest) throw new Error(errorMessage);
  });

  cases.push(checkDigest('manifest.normalize', readLocalComponentManifest(plain),
    'A plain JSON round trip changed the semantic digest.'));

  const shuffled = plainClone(definition);
  if (shuffled.props && typeof shuffled.props === 'object' && !Array.isArray(shuffled.props)) {
    const props = shuffled.props as Record<string, unknown>;
    shuffled.props = Object.fromEntries(Object.keys(props).reverse().map((key) => [key, props[key]]));
  }
  cases.push(checkDigest('manifest.key-order', readLocalComponentManifest(shuffled),
    'Reordering props changed the semantic digest.'));

  const propNames = Object.keys(definition.props).sort();
  for (const name of propNames) {
    const prop = definition.props[name];
    const safeName = safePropName(name);
    if (prop.default !== undefined) {
      cases.push((() => {
        try {
          const value = resolveLocalComponentProp(definition, name, undefined, STUB_RUNTIME);
          const expected = readComplianceValue(prop.default, `props.${name}.default`);
          return sameComplianceValue(value, expected)
            ? passed(`manifest.default.${safeName}`, 'manifest')
            : failed(`manifest.default.${safeName}`, 'manifest',
              `Declared default ${JSON.stringify(expected)} resolved as ${JSON.stringify(value)}.`);
        } catch (error) {
          return failed(`manifest.default.${safeName}`, 'manifest', readErrorMessage(error));
        }
      })());

      const invalid = invalidRawFor(prop);
      if (invalid !== undefined) {
        cases.push(rejectCase(`manifest.invalid-value.${safeName}`,
          () => resolveLocalComponentProp(definition, name, invalid, STUB_RUNTIME)));
      }
    }
    if (prop.required === true && prop.default === undefined) {
      cases.push(rejectCase(`manifest.required.${safeName}`,
        () => resolveLocalComponentProp(definition, name, undefined, STUB_RUNTIME)));
    }
  }

  cases.push(
    rejectCase('manifest.unknown-attribute',
      () => resolveLocalComponentProps(definition, { __undeclared: 'x' }, STUB_RUNTIME)),
    rejectCase('manifest.unknown-field', () => {
      readLocalComponentManifest({ ...plainClone(definition), __undeclared: true });
    }, 'unknown field'),
    rejectCase('manifest.dangerous-key', () => {
      const mutated = plainClone(definition);
      Object.defineProperty(mutated, '__proto__', { value: 1, enumerable: true, configurable: true, writable: true });
      readLocalComponentManifest(mutated);
    }, 'not allowed'),
  );

  const identityMutations: ReadonlyArray<readonly [string, string, string]> = [
    ['id', 'id', 'Bad/Id'],
    ['name', 'name', 'Bad Name'],
    ['version', 'version', '1'],
    ['protocol', 'protocol', 'rhemlet-component/v2'],
    ['form', 'form', 'box'],
  ];
  for (const [suffix, field, badValue] of identityMutations) {
    cases.push(rejectCase(`manifest.invalid-identity.${suffix}`, () => {
      readLocalComponentManifest({ ...plainClone(definition), [field]: badValue });
    }));
  }

  for (const name of propNames) {
    const prop = definition.props[name];
    if (prop.default === undefined) continue;
    cases.push(rejectCase(`manifest.invalid-default.${safePropName(name)}`, () => {
      const mutated = plainClone(definition);
      const table = mutated.props as Record<string, Record<string, unknown>>;
      table[name] = { ...table[name], default: INVALID_DEFAULT[prop.kind] ?? 42 };
      readLocalComponentManifest(mutated);
    }));
  }

  cases.push(checkDigest('manifest.define-round-trip',
    defineLocalComponent(plain as unknown as LocalComponentDefinition),
    'defineLocalComponent changed the semantic digest.'));

  return suiteResult('manifest', digest, componentRefOf(definition), cases);
}
