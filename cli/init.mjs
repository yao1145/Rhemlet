import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { isPlainObject, parseLocale, parseOptions, requireText } from './args.mjs';
import { EXIT, errorCode, errorText, fsFailure, usageError } from './errors.mjs';
import { initHelp } from './help.mjs';

const COMPONENT_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const COMPONENT_ID = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/;
const SEMANTIC_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SCAFFOLD_PACKAGE_VERSION = '0.1.0';
// Kept in sync with package.json and src/sdk/version.ts by scripts/check-versions.mjs.
const SCAFFOLD_ENGINE_VERSION = '0.12.2';
const SCAFFOLD_SDK_VERSION = '0.7.0';
const SCAFFOLD_COMPONENT_PROTOCOL = 'reactive-md-component/v1';
const SCAFFOLD_PRESET_PROTOCOL = 'reactive-md-preset/v1';
const SCAFFOLD_REACT_PRESET_PROTOCOL = 'reactive-md-react-preset/v1';
const MAX_NAME_LENGTH = 128;
const MAX_ID_LENGTH = 160;
const MAX_PROPS = 64;
const MAX_ENUM_VALUES = 64;
const MAX_PATTERN_LENGTH = 512;
const FORMS = ['leaf', 'inline', 'container'];
const CAPABILITY_ORDER = ['interactive', 'static', 'ssr', 'offline'];
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PROP_KINDS = new Set(['string', 'number', 'boolean', 'enum']);
const PROP_KEYS = new Set([
  'kind', 'required', 'static', 'dynamic', 'default', 'nullable', 'enum', 'values',
  'pattern', 'min', 'max', 'integer', 'positive', 'color', 'coerce', 'description',
]);
const PROP_FLAGS = ['required', 'static', 'dynamic', 'nullable', 'integer', 'positive', 'color'];
const SHARED_PEERS = { 'reactive-md': `^${SCAFFOLD_ENGINE_VERSION}`, react: '^19.0.0', 'react-dom': '^19.0.0' };
const INSTALL_CMDS = `npm install reactive-md@${SCAFFOLD_ENGINE_VERSION} react@^19 react-dom@^19\nnpm install`;
const tsConfig = (extra, include) => jsonFile({
  compilerOptions: {
    target: 'ES2022', lib: ['ES2022', 'DOM', 'DOM.Iterable'], module: 'ESNext', moduleResolution: 'Bundler',
    ...(extra.jsx ? { jsx: extra.jsx } : {}),
    strict: true, skipLibCheck: true, noEmit: true,
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'jsx')),
  },
  include,
});

const INIT_SPEC = new Map([
  ...['name', 'id', 'form', 'props', 'capabilities', 'version', 'locale'].map((key) => [`--${key}`, { key }]),
  ['-y', { key: 'yes', boolean: true }], ['--yes', { key: 'yes', boolean: true }],
  ['-h', { key: 'help', boolean: true }], ['--help', { key: 'help', boolean: true }],
]);

function patternQuantifier(source, index) {
  const ch = source[index];
  if (ch === '*' || ch === '+' || ch === '?') return source[index + 1] === '?' ? 2 : 1;
  if (ch !== '{') return 0;
  const match = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(index));
  return match ? match[0].length + (source[index + match[0].length] === '?' ? 1 : 0) : 0;
}

/** Accept only the linear-time-safe regex subset allowed by the SDK. */
function isSafePattern(source) {
  const groups = [];
  let escaped = false, inClass = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\') {
      const next = source[i + 1];
      if ((next >= '1' && next <= '9') || (next === 'k' && source[i + 2] === '<')) return false;
      escaped = true;
      continue;
    }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === '(') {
      if (source[i + 1] === '?') {
        if (source[i + 2] !== ':') return false;
        i += 2;
      }
      groups.push({ quantified: false, alternation: false });
    } else if (ch === '|') {
      if (groups.length) groups.at(-1).alternation = true;
    } else if (ch === ')') {
      const group = groups.pop();
      if (!group) return false;
      const q = patternQuantifier(source, i + 1);
      if (q && (group.quantified || group.alternation)) return false;
      const parent = groups.at(-1);
      if (parent) { parent.quantified ||= group.quantified || q > 0; parent.alternation ||= group.alternation; }
      i += q;
    } else {
      const q = patternQuantifier(source, i);
      if (q) { if (groups.length) groups.at(-1).quantified = true; i += q - 1; }
    }
  }
  return groups.length === 0 && !escaped && !inClass;
}

function deriveComponentName(base) {
  const normalized = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!normalized) return null;
  const candidate = /^[a-z]/.test(normalized) ? normalized : `c-${normalized}`;
  return COMPONENT_NAME.test(candidate) ? candidate : null;
}

const pascalCase = (name) => name.split('-').map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('');
const jsonFile = (value) => `${JSON.stringify(value, null, 2)}\n`;
const jsonBlock = (value, indent) => JSON.stringify(value, null, 2).replace(/\n/g, `\n${' '.repeat(indent)}`);
const escapeAttribute = (value) => String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

function validatePackageName(value, kind) {
  if (value.length > MAX_NAME_LENGTH || !COMPONENT_NAME.test(value)) {
    throw usageError(`Invalid ${kind} name "${value}". Use lowercase kebab-case, for example "my-${kind === 'preset' ? 'preset' : 'widget'}".`);
  }
  return value;
}

function validateId(value) {
  if (value.length > MAX_ID_LENGTH || !COMPONENT_ID.test(value)) {
    throw usageError(`Invalid component id "${value}". Use a lowercase namespaced id such as "example/my-widget".`);
  }
  return value;
}

function validateForm(value) {
  const normalized = String(value).trim().toLowerCase();
  if (!FORMS.includes(normalized)) throw usageError(`Invalid value for "--form": "${value}". Expected leaf, inline or container.`);
  return normalized;
}

function validatePresetVersion(value) {
  const text = requireText(value, '--version').trim();
  if (!SEMANTIC_VERSION.test(text)) throw usageError(`Invalid preset version "${text}". Use a semantic version such as "0.1.0".`);
  return text;
}

function validatePropDeclaration(propName, value) {
  const fail = (detail) => { throw usageError(`Invalid props.${propName}${detail}`); };
  if (!isPlainObject(value)) fail(': must be an object.');
  for (const key of Object.keys(value)) if (!PROP_KEYS.has(key)) fail(`: unknown field "${key}".`);
  const { kind } = value;
  if (typeof kind !== 'string' || !PROP_KINDS.has(kind)) fail('.kind: expected "string", "number", "boolean" or "enum".');
  for (const flag of PROP_FLAGS) {
    if (value[flag] !== undefined && typeof value[flag] !== 'boolean') fail(`.${flag}: expected a boolean.`);
  }
  if (value.static === true && value.dynamic === true) fail(': it cannot be both static and dynamic.');
  if (value.coerce !== undefined) {
    if (value.coerce !== 'text') fail('.coerce: expected "text".');
    if (kind !== 'string') fail('.coerce: only string props accept coerce.');
  }
  const enumValues = value.enum !== undefined ? value.enum : value.values;
  if (value.enum !== undefined && value.values !== undefined) fail(': use "enum" or "values", not both.');
  if (kind === 'enum') {
    if (!Array.isArray(enumValues) || !enumValues.length) fail('.enum: expected a non-empty string array.');
    if (enumValues.length > MAX_ENUM_VALUES) fail(`.enum: accepts at most ${MAX_ENUM_VALUES} values.`);
    const seen = new Set();
    for (const item of enumValues) {
      if (typeof item !== 'string' || !item || item.length > MAX_NAME_LENGTH) fail('.enum: values must be non-empty strings.');
      if (seen.has(item)) fail(`.enum: "${item}" is repeated.`);
      seen.add(item);
    }
  } else if (enumValues !== undefined) fail('.enum: only enum props declare allowed values.');

  if (value.pattern !== undefined) {
    if (kind !== 'string' || typeof value.pattern !== 'string') fail('.pattern: only string props accept a pattern.');
    if (value.pattern.length > MAX_PATTERN_LENGTH) fail(`.pattern: exceeds the ${MAX_PATTERN_LENGTH}-character limit.`);
    try { new RegExp(value.pattern); } catch { fail('.pattern: not a valid regular expression.'); }
    if (!isSafePattern(value.pattern)) fail('.pattern: nested quantifiers, quantified alternation, backreferences and lookarounds are rejected.');
  }
  if (value.min !== undefined || value.max !== undefined) {
    if (kind !== 'number') fail(': min and max apply to number props.');
    for (const key of ['min', 'max']) {
      if (value[key] !== undefined && (typeof value[key] !== 'number' || !Number.isFinite(value[key]))) fail(`.${key}: expected a finite number.`);
    }
    if (value.min !== undefined && value.max !== undefined && value.min > value.max) fail(': min cannot exceed max.');
  }
  if (kind !== 'number' && (value.integer === true || value.positive === true)) fail(': integer and positive apply to number props.');
  if (kind !== 'string' && value.color === true) fail('.color: only string props accept a color flag.');
  if (value.description !== undefined && (
    !isPlainObject(value.description)
    || Object.values(value.description).some((entry) => typeof entry !== 'string' || entry.length > 256)
    || Object.keys(value.description).some((key) => DANGEROUS_KEYS.has(key) || !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(key))
  )) fail('.description: expected locale-keyed strings such as {"en": "..."}.');

  if (value.default !== undefined) {
    const fallback = value.default;
    if (fallback === null) { if (value.nullable !== true) fail('.default: null requires nullable.'); }
    else if (kind === 'string') { if (typeof fallback !== 'string') fail('.default: expected a string.'); }
    else if (kind === 'number') {
      if (typeof fallback !== 'number' || !Number.isFinite(fallback)) fail('.default: expected a finite number.');
      if (value.integer === true && !Number.isInteger(fallback)) fail('.default: expected an integer.');
      if (value.positive === true && fallback <= 0) fail('.default: expected a number greater than zero.');
      if (value.min !== undefined && fallback < value.min) fail('.default: below the declared minimum.');
      if (value.max !== undefined && fallback > value.max) fail('.default: above the declared maximum.');
    } else if (kind === 'boolean') { if (typeof fallback !== 'boolean') fail('.default: expected a boolean.'); }
    else if (!Array.isArray(enumValues) || !enumValues.includes(fallback)) fail('.default: must be one of the enum values.');
    if (typeof fallback === 'string' && typeof value.pattern === 'string' && !new RegExp(value.pattern).test(fallback)) {
      fail('.default: does not match the declared pattern.');
    }
  }
}

function parseProps(value) {
  let parsed;
  try { parsed = JSON.parse(requireText(value, '--props')); }
  catch (error) {
    if (error.name === 'CliError') throw error;
    throw usageError(`Option "--props" is not valid JSON: ${errorText(error)}.`);
  }
  if (!isPlainObject(parsed)) throw usageError('Option "--props" must be a JSON object mapping prop names to declarations.');
  const names = Object.keys(parsed);
  if (names.length > MAX_PROPS) throw usageError(`Option "--props" declares more than ${MAX_PROPS} properties.`);
  for (const name of names) {
    if (DANGEROUS_KEYS.has(name)) throw usageError(`Invalid prop name "${name}".`);
    if (name.length > MAX_NAME_LENGTH || !COMPONENT_NAME.test(name)) throw usageError(`Invalid prop name "${name}". Use lowercase kebab-case.`);
    validatePropDeclaration(name, parsed[name]);
  }
  return parsed;
}

function parseCapabilities(value) {
  const tokens = requireText(value, '--capabilities').split(',').map((t) => t.trim());
  if (tokens.includes('')) throw usageError('Option "--capabilities" must not contain empty entries.');
  const selected = new Set();
  for (const token of tokens) {
    const normalized = token.toLowerCase();
    if (!CAPABILITY_ORDER.includes(normalized)) {
      throw usageError(`Invalid capability "${token}". Expected a comma-separated subset of interactive, static, ssr, offline.`);
    }
    if (selected.has(normalized)) throw usageError(`Capability "${normalized}" is listed more than once.`);
    selected.add(normalized);
  }
  if (!selected.has('interactive') && !selected.has('static')) {
    throw usageError('At least one of "interactive" or "static" is required for the preview.');
  }
  return CAPABILITY_ORDER.filter((c) => selected.has(c));
}

function sampleValue(prop) {
  if (prop.kind === 'number') {
    let value = typeof prop.min === 'number' ? Math.ceil(prop.min) : 1;
    if (prop.positive === true && value <= 0) value = 1;
    if (typeof prop.max === 'number' && value > prop.max) value = prop.max;
    return String(prop.integer === true ? Math.trunc(value) : value);
  }
  if (prop.kind === 'boolean') return 'true';
  if (prop.kind === 'enum') return (prop.enum ?? prop.values ?? [])[0] ?? '';
  const fallback = prop.color === true ? '#000000' : 'example';
  if (typeof prop.pattern !== 'string') return fallback;
  const candidates = prop.color === true
    ? ['#000000', 'black', 'red', 'example']
    : ['example', 'Example', 'x', 'sample', 'value', 'abc', 'a1', 'test'];
  try { const re = new RegExp(prop.pattern); return candidates.find((c) => re.test(c)) ?? fallback; }
  catch { return fallback; }
}

function sampleTag({ name, form, props }) {
  const attrs = Object.entries(props)
    .filter(([, p]) => p.required === true && p.default === undefined)
    .map(([key, p]) => `${key}="${escapeAttribute(sampleValue(p))}"`);
  const suffix = attrs.length ? ` ${attrs.join(' ')}` : '';
  if (form === 'leaf') return `<${name}${suffix}>`;
  if (form === 'inline') return `<${name}${suffix}>inline content</${name}>`;
  return `<${name}${suffix}>\n\n**Markdown** children render here.\n\n</${name}>`;
}

const previewSource = (plan) => (plan.form === 'inline' ? `Preview text before ${sampleTag(plan)} and after.` : sampleTag(plan));
const declSource = (typeName, name, from) => `import type { ${typeName} } from '${from}';\n\nexport declare const ${name}: ${typeName};\nexport default ${name};\n`;

const scaffoldPackageJson = ({ name, version, description, files, exports, scripts, devDependencies }) => jsonFile({
  name, version, private: true, type: 'module', description, license: 'MIT',
  files, exports, scripts, peerDependencies: SHARED_PEERS, devDependencies,
});

function readmeSource(plan) {
  const tag = sampleTag(plan);
  return `# ${pascalCase(plan.name)} Reactive MD component

A minimal component package scaffolded by \`reactive-md init component\`.

## Edit these files

- \`src/manifest.ts\` - pure data: id, tag name, form, props and capabilities.
- \`src/${plan.name}.tsx\` - the React view passed to \`defineReactComponentPackage\`.
- \`src/${plan.name}.css\` - component styles, scoped under \`.local-document\`.

The preview discovers the component through \`main/plugin/${plan.name}/index.ts\`.

The remaining files are build plumbing: \`extensions.ts\`, \`vite.config.ts\`,
\`main/\`, \`scripts/\`, \`tsconfig.json\` and \`package.json\`. Change them when the
package layout or preview entry needs to move.

## Buttons

Buttons inside the document use the theme controls by default. A plain native
button renders as the secondary variant:

\`\`\`html
<button type="button">Action</button>
\`\`\`

Add a semantic class to choose another variant. \`md-button-primary\`,
\`md-button-secondary\` and \`md-button-quiet\` work on their own; the older
\`md-button\` class stays compatible and can sit beside a variant:

\`\`\`html
<button type="button" class="md-button-primary">Primary</button>
\`\`\`

Component CSS overrides the properties it declares. Other properties keep the
theme, regardless of stylesheet order:

\`\`\`css
.local-document .${plan.name}-action {
  min-width: 8rem;
}
\`\`\`

Set \`data-rmd-appearance="custom"\` to opt one element out of the shared button
skin. Its component then owns all interaction states. The element keeps theme
variables such as \`--accent\`, \`--surface\` and \`--ink\`:

\`\`\`html
<button type="button" data-rmd-appearance="custom">Custom</button>
\`\`\`

Native buttons outside \`.md-document\` are not styled.

## Native controls

Native fields inside \`.md-document\` use the theme without extra classes:

\`\`\`html
<span class="md-field">
  <label class="md-label" for="email">Email</label>
  <input id="email" type="email" placeholder="you@example.com" />
  <span class="md-hint">Used for receipts.</span>
</span>
\`\`\`

\`textarea\`, single and multiple \`select\`, checkbox, radio, range, progress and
meter use the same skin. A native checkbox shows switch appearance with
\`class="md-switch"\` or \`role="switch"\`. Native date and time pickers, number
spinners and select arrows stay available. Use native \`disabled\` and
\`readonly\` on fields; read-only fields stay focusable and disabled fields keep
the disabled appearance.

Cards, badges and other public UI share the theme too:

\`\`\`html
<div class="md-card">
  <h3 class="md-card-title">Build status</h3>
  <div class="md-card-body">
    <p>The latest export succeeded.</p>
    <span class="md-badge md-badge-success">Passing</span>
  </div>
</div>
\`\`\`

Shared classes provide appearance. Behavior, ARIA, focus order and positioning
stay with your component or page. \`data-rmd-appearance="custom"\` opts one
element out of the shared skin and keeps the theme variables available. Set
\`data-rmd-density="compact"\` or \`"comfortable"\` on the document root or a
subtree to resize controls and table cells.

### Inline components

An inline component renders inside a paragraph. Keep its markup to phrasing
content: spans, labels, inputs and inline elements. Do not emit \`div\`, \`p\` or
block containers; the field classes work on spans.

## Install

Reactive MD ${SCAFFOLD_ENGINE_VERSION} includes the extension SDK. Install the published package
together with the React peers, then install the remaining development
dependencies:

\`\`\`sh
${INSTALL_CMDS}
\`\`\`

## Develop

\`\`\`sh
npm run dev       # preview served from main/index.html
npm test          # build, then run manifest and React/SSR compliance
npm run build     # dist/node entries and dist/types declarations
npm run check     # verify exports, config round-trip, registry and resources
npm run export    # preview build exported through the public Vite API
npm run typecheck
\`\`\`

The preview imports \`host\` from \`virtual:reactive-md/host\` and passes
\`host.reactConfig\` to \`LocalReactiveDocument\`. The Vite plugin bundles the
component, its CSS and its dependencies.

## Use in a document

\`\`\`md
${tag}
\`\`\`

## Package exports

- \`.\` - the pure-data manifest.
- \`./react\` - the \`defineReactComponentPackage\` result with \`definition\`,
  \`components\` and \`resources\`.
- \`./host\` - the \`createReactHost\` result.
- \`./styles.css\` - the source stylesheet.

Declared capabilities: ${plan.capabilities.join(', ')}.

\`npm test\` proves static and SSR rendering in Node. Interactive and offline
evidence needs a browser run; connect \`reactive-md/testing/browser\` in CI for
that.
`;
}

function renderPresetFiles(plan) {
  const { name, id, version } = plan;
  return [
    ['.gitignore', 'node_modules/\ndist/\n*.tgz\n'],
    ['package.json', scaffoldPackageJson({
      name: `reactive-md-${name}-preset`,
      version,
      description: `A Reactive MD preset package for ${name}.`,
      files: ['src', 'dist', 'README.md'],
      exports: {
        '.': { types: './src/preset.d.ts', import: './src/preset.js' },
        './react': { types: './src/react.d.ts', import: './src/react.js' },
        './package.json': './package.json',
      },
      scripts: { typecheck: 'tsc --noEmit', check: 'reactive-md check .', export: 'node scripts/build-export.mjs' },
      devDependencies: { typescript: '^7.0.0' },
    })],
    ['README.md', `# ${pascalCase(name)} Reactive MD preset

A minimal preset package scaffolded by \`reactive-md init preset\`.

## Edit these files

- \`src/preset.js\` - the semantic preset built with \`defineLocalPreset\`.
  Add \`defineLocalComponent\` manifests to \`components\`.
- \`src/react.js\` - the React pairing built with \`defineReactPreset\`.
  Add one implementation per semantic component.
- \`src/*.d.ts\` - declarations for both public entries.

Keep the semantic entry free of React and CSS imports so Node consumers can
read the preset without a bundler.

## Commands

\`\`\`sh
npm run typecheck
npm run check     # exports, config round-trip, registry and resources
npm run export    # dist/export.json through the public host APIs
\`\`\`

\`npm run check\` loads the semantic entry and the React pairing, rebuilds the
configuration, round-trips it through structuredClone and JSON, and verifies
that every declared implementation and style resource is present. Browser
evidence for interactive or offline capabilities still needs a separate run.

## Install

\`\`\`sh
${INSTALL_CMDS}
\`\`\`

## Use in a host

\`\`\`ts
import { createReactHost } from 'reactive-md/react';
import { reactPreset } from './src/react.js';

export const host = createReactHost({ presets: [reactPreset] });
\`\`\`

Preset id: \`${id}\`. Version: \`${version}\`.
`],
    ['tsconfig.json', tsConfig({ allowJs: true, checkJs: true }, ['src'])],
    ['src/preset.js', `import { defineLocalPreset } from 'reactive-md/sdk';

/**
 * Pure semantic preset. Component declarations are ordinary manifests created
 * with defineLocalComponent; keep this entry free of React and CSS imports.
 */
/** @type {import('reactive-md/sdk').LocalPresetPackage} */
export const preset = defineLocalPreset({
  protocol: '${SCAFFOLD_PRESET_PROTOCOL}',
  id: ${JSON.stringify(id)},
  version: ${JSON.stringify(version)},
  components: [],
});

export default preset;
`],
    ['src/preset.d.ts', declSource('LocalPresetPackage', 'preset', 'reactive-md/sdk')],
    ['src/react.js', `import { defineReactPreset } from 'reactive-md/react';
import preset from './preset.js';

/**
 * React implementations paired with the semantic preset by manifest identity.
 * Add one defineReactComponent result per preset component.
 */
export const reactPreset = defineReactPreset({
  protocol: '${SCAFFOLD_REACT_PRESET_PROTOCOL}',
  preset,
  components: [],
});

export default reactPreset;
`],
    ['src/react.d.ts', declSource('LocalReactPresetPackage', 'reactPreset', 'reactive-md/react')],
    ['scripts/build-export.mjs', `import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLocalConfig } from 'reactive-md/sdk';
import { createReactHost } from 'reactive-md/react';
import reactPreset from '../src/react.js';

// Compose the public host APIs and write the export identity the package
// advertises. No repository aliases or sibling source trees are used.
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const packageInfo = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const host = createReactHost({ presets: [reactPreset] });
const config = readLocalConfig(host.config);
const report = {
  package: packageInfo.name,
  version: packageInfo.version,
  configKey: config.key,
  presets: config.presets.map(({ id, version }) => ({ id, version })),
  components: config.registry.map(({ id, name, version }) => ({ id, name, version })),
  resources: host.resources.map(({ id }) => id),
};

await mkdir(path.join(root, 'dist'), { recursive: true });
await writeFile(path.join(root, 'dist', 'export.json'), \`\${JSON.stringify(report, null, 2)}\\n\`);
console.log(\`Wrote dist/export.json (\${report.components.length} components, \${report.resources.length} resources).\`);
`],
  ];
}

function renderFiles(plan) {
  const { name, id, form, props, capabilities } = plan;
  const title = pascalCase(name);
  const preview = previewSource(plan);
  const tag = sampleTag(plan);
  const isInline = form === 'inline';
  const el = isInline ? 'span' : 'div';
  const titleEl = isInline ? 'span' : 'strong';
  const bodyEl = isInline ? 'span' : 'p';
  const structure = form === 'leaf'
    ? ''
    : isInline ? "  structure: { rule: 'inline' },\n" : "  structure: { rule: 'any', label: 'optional' },\n";
  const capFlags = CAPABILITY_ORDER.map((c) => `${c}: ${capabilities.includes(c)}`).join(', ');
  const childrenJsx = form === 'leaf'
    ? ''
    : `      {ctx.content.form !== 'leaf' ? <${el} className="${name}-children">{ctx.children.render()}</${el}> : null}\n`;
  const mode = capabilities.includes('interactive') ? 'interactive' : 'static';

  return [
    ['.gitignore', 'node_modules/\ndist/\n.reactive-md/\n*.tgz\n'],
    ['package.json', scaffoldPackageJson({
      name: `reactive-md-${name}-component`,
      version: SCAFFOLD_PACKAGE_VERSION,
      description: `A <${name}> component package for Reactive MD.`,
      files: ['dist', `src/${name}.css`, 'README.md'],
      exports: {
        '.': { types: './dist/types/src/manifest.d.ts', import: './dist/node/manifest.js' },
        './react': { types: `./dist/types/src/${name}.d.ts`, import: './dist/node/react.js' },
        './host': { types: './dist/types/extensions.d.ts', import: './dist/node/host.js' },
        './styles.css': `./src/${name}.css`,
      },
      scripts: {
        dev: 'vite', build: 'node scripts/build.mjs', 'build:preview': 'vite build', preview: 'vite preview',
        typecheck: 'tsc --noEmit', test: 'node scripts/build.mjs && node scripts/verify.mjs',
        check: 'reactive-md check .', export: 'node scripts/build-export.mjs',
      },
      devDependencies: {
        '@types/node': '^22.0.0', '@types/react': '^19.0.0', '@types/react-dom': '^19.0.0',
        typescript: '^7.0.0', vite: '^8.0.0',
      },
    })],
    ['README.md', readmeSource(plan)],
    ['tsconfig.json', tsConfig({ jsx: 'react-jsx', types: ['vite/client', 'node'] }, ['src', 'main', 'extensions.ts', 'vite.config.ts'])],
    ['tsconfig.build.json', jsonFile({
      extends: './tsconfig.json',
      compilerOptions: { noEmit: false, declaration: true, emitDeclarationOnly: true, outDir: 'dist/types', rootDir: '.' },
      include: ['src', 'extensions.ts'],
    })],
    ['vite.config.ts', `import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { reactiveMd } from 'reactive-md/vite';

const root = fileURLToPath(new URL('./main', import.meta.url));

export default defineConfig({
  root,
  plugins: [reactiveMd()],
});
`],
    ['extensions.ts', `import { createReactHost } from 'reactive-md/react';
import { componentPackage } from './src/${name}.js';

export const host = createReactHost({ packages: [componentPackage] });

export default host;
`],
    [`main/plugin/${name}/index.ts`, `export { componentPackage as default } from '../../../src/${name}.js';\n`],
    ['main/index.html', `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title} preview</title>
  </head>
  <body>
    <main id="reactive-md-document"></main>
    <script type="module" src="./main.tsx"></script>
  </body>
</html>
`],
    ['main/main.tsx', `import { createRoot } from 'react-dom/client';
import { LocalReactiveDocument } from 'reactive-md/react';
import 'reactive-md/styles.css';
import { host } from 'virtual:reactive-md/host';
import sample from './sample.reactive.md?raw';

const target = document.getElementById('reactive-md-document');
if (!target) throw new Error('Missing #reactive-md-document.');

const mode: 'interactive' | 'static' = '${mode}';

createRoot(target).render(
  <LocalReactiveDocument source={sample} reactConfig={host.reactConfig} mode={mode} />,
);
`],
    ['main/sample.reactive.md', `# ${title} preview

This preview serves \`main/sample.reactive.md\` through the Vite plugin.
The component below is discovered in \`main/plugin/${name}/index.ts\`.

${preview}
`],
    ['src/manifest.ts', `import { defineLocalComponent } from 'reactive-md/sdk';

/**
 * Pure-data manifest. It has no React or CSS imports, so Node consumers can
 * read the definition without a bundler.
 */
const id = ${JSON.stringify(id)};
export const manifest = defineLocalComponent({
  id,
  name: ${JSON.stringify(name)},
  version: '${SCAFFOLD_PACKAGE_VERSION}',
  protocol: '${SCAFFOLD_COMPONENT_PROTOCOL}',
  form: ${JSON.stringify(form)},
  props: ${jsonBlock(props, 2)},
  styles: [id + '.css'],
${structure}  capabilities: { ${capFlags} },
  authoring: {
    title: { en: ${JSON.stringify(title)} },
    description: { en: ${JSON.stringify(`A <${name}> component.`)} },
    insertText: ${JSON.stringify(tag)},
  },
});

export default manifest;
`],
    [`src/${name}.tsx`, `import {
  defineReactComponentPackage,
  type LocalComponentContext,
  type LocalComponentValue,
} from 'reactive-md/react';
import { manifest } from './manifest.js';
import css from './${name}.css?inline';

function text(value: LocalComponentValue | undefined): string {
  if (value === undefined || value === null) return '';
  return String(value);
}

export function ${title}View(ctx: LocalComponentContext) {
  return (
    <${el} className="${name}" data-${name} role="group">
      <${titleEl} className="${name}-title">{text(ctx.props.label) || ${JSON.stringify(title)}}</${titleEl}>
      <${bodyEl} className="${name}-body">
        Edit <code>src/${name}.tsx</code> and <code>src/${name}.css</code> to build this component.
      </${bodyEl}>
      <button type="button" className="${name}-action" data-${name}-action disabled={ctx.mode !== 'interactive' || ctx.disabled} onClick={() => ctx.runtime.reset(ctx.content)}>
        Reset example
      </button>
${childrenJsx}    </${el}>
  );
}

export const componentPackage = defineReactComponentPackage({
  ...manifest,
  css,
  render: ${title}View,
});

export const { definition, components, resources } = componentPackage;

export default componentPackage;
`],
    [`src/${name}.css`, `.local-document .${name} {
  display: grid;
  gap: var(--space-2, 8px);
  padding: var(--space-3, 12px);
  color: var(--ink);
  background: var(--surface);
  border: 1px solid var(--accent);
  border-radius: var(--radius-card, 8px);
}

.local-document .${name}-title {
  font-size: 1rem;
}

.local-document .${name}-body {
  margin: 0;
  color: var(--ink-muted, inherit);
}

.local-document .${name}-children {
  display: grid;
  gap: var(--space-2, 8px);
}

.local-document .${name}-action {
  justify-self: start;
  min-width: 6rem;
  min-height: 2.25rem;
}
`],
    ['src/env.d.ts', '/// <reference types="vite/client" />\n/// <reference types="reactive-md/vite/client" />\n'],
    ['scripts/build.mjs', `import { spawnSync } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const dist = path.join(root, 'dist');
const external = [/^reactive-md(?:\\/|$)/, /^react(?:\\/|$)/, /^react-dom(?:\\/|$)/];

if (!path.isAbsolute(dist) || path.relative(root, dist) !== 'dist') throw new Error('Invalid build output directory.');
await rm(dist, { recursive: true, force: true });
await build({
  root,
  configFile: false,
  logLevel: 'warn',
  oxc: { jsx: { development: false } },
  build: {
    outDir: path.join(dist, 'node'),
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    lib: {
      entry: {
        manifest: path.join(root, 'src', 'manifest.ts'),
        react: path.join(root, 'src', '${name}.tsx'),
        host: path.join(root, 'extensions.ts'),
      },
      formats: ['es'],
      fileName: (_format, entryName) => \`\${entryName}.js\`,
    },
    rollupOptions: { external },
  },
});

const typescriptUrl = import.meta.resolve('typescript/package.json');
const typescript = JSON.parse(await readFile(fileURLToPath(typescriptUrl), 'utf8'));
const tsc = spawnSync(process.execPath, [
  fileURLToPath(new URL(typescript.bin.tsc, typescriptUrl)),
  '--project',
  path.join(root, 'tsconfig.build.json'),
], { cwd: root, stdio: 'inherit', windowsHide: true });
if (tsc.status !== 0) {
  throw new Error('TypeScript declaration generation failed.');
}
console.log('Built dist/node and dist/types.');
`],
    ['scripts/verify.mjs', `import { createLocalComplianceReport, runLocalManifestCompliance } from 'reactive-md/testing';
import { runLocalReactCompliance } from 'reactive-md/testing/react';
import { manifest } from '../dist/node/manifest.js';
import { host } from '../dist/node/host.js';

const component = ${JSON.stringify(name)};
const source = ${JSON.stringify(preview)};

const manifestSuite = runLocalManifestCompliance(manifest);
const reactSuite = runLocalReactCompliance({
  config: host.config,
  reactConfig: host.reactConfig,
  resources: host.resources,
  component,
  spec: {
    protocol: 'reactive-md-react-spec/v1',
    source,
    staticMarkupIncludes: [${JSON.stringify(`data-${name}`)}],
    ssrMarkupIncludes: [${JSON.stringify(`data-${name}`)}],
  },
});

const declared = host.config.components[0]?.capabilities ?? {};
const nodeCapabilities = ['static', 'ssr'].filter((name) => declared[name] === true);
const report = createLocalComplianceReport({
  config: host.config,
  component,
  suites: [manifestSuite, reactSuite],
  capabilities: nodeCapabilities,
});

console.log(\`\${component}: passed=\${report.summary.passed} failed=\${report.summary.failed} skipped=\${report.summary.skipped} unsupported=\${report.summary.unsupported}\`);
for (const diagnostic of report.diagnostics) {
  console.error(\`[\${diagnostic.code}] \${diagnostic.message}\`);
}
if (!report.ok) process.exit(1);
if (nodeCapabilities.length === 0) {
  console.log('No static or SSR capability is declared. Interactive and offline evidence needs a browser run.');
} else {
  console.log(\`Node and SSR compliance passed for: \${nodeCapabilities.join(', ')}.\`);
}
`],
    ['scripts/build-export.mjs', `import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { reactiveMd } from 'reactive-md/vite';

// The preview build is the package export: the Vite plugin writes
// main/dist/reactive-md-export.json together with the standalone runtime.
const root = path.resolve(fileURLToPath(new URL('../main', import.meta.url)));

await build({ root, configFile: false, plugins: [reactiveMd()] });
console.log('Exported ${name} preview assets through the public Vite API.');
`],
  ];
}

async function prepareScaffoldTarget(directories, kind) {
  if (!directories.length) throw usageError(`Missing ${kind} directory. Usage: reactive-md init ${kind} <directory>.`);
  if (directories.length > 1) throw usageError(`Expected one ${kind} directory, received ${directories.length}.`);
  const targetPath = path.resolve(requireText(directories[0], 'directory'));
  try {
    await stat(targetPath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return targetPath;
    throw fsFailure('Cannot inspect target path', targetPath, error, EXIT.IO);
  }
  throw usageError(`Refusing to overwrite existing path: "${targetPath}".`);
}

function createPrompter(options, context) {
  const input = context.stdin ?? process.stdin;
  const interactive = options.yes !== true && Boolean(input?.isTTY && context.stdout?.isTTY);
  const reader = interactive ? createInterface({ input, output: context.stdout }) : null;
  return {
    interactive,
    async ask(label, fallback) {
      if (!reader) return fallback;
      const answer = (await reader.question(`${label}${fallback ? ` [${fallback}]` : ''}: `)).trim();
      return answer === '' ? fallback : answer;
    },
    close: () => reader?.close(),
  };
}

async function promptIdentity(kind, targetPath, options, prompter) {
  const derived = deriveComponentName(path.basename(targetPath));
  const isPreset = kind === 'preset';
  const name = options.name !== undefined
    ? requireText(options.name, '--name').trim()
    : prompter.interactive
      ? await prompter.ask(isPreset ? 'Preset name' : 'Component tag name', derived ?? '')
      : derived;
  if (!name) throw usageError(`Cannot derive a ${kind} name from the directory. Pass "--name <${isPreset ? 'name' : 'tag'}>".`);
  validatePackageName(name, kind);
  const id = options.id !== undefined
    ? requireText(options.id, '--id').trim()
    : prompter.interactive ? await prompter.ask(isPreset ? 'Preset id' : 'Component id', `local/${name}`) : `local/${name}`;
  validateId(id);
  return { name, id };
}

async function writeScaffoldFiles(targetPath, files, packageRoot) {
  files.push(['LICENSE', await readFile(path.join(packageRoot, 'LICENSE'), 'utf8')]);
  try {
    await mkdir(path.dirname(targetPath), { recursive: true });
    await mkdir(targetPath);
  } catch (error) {
    throw fsFailure('Cannot create scaffold directory', targetPath, error, EXIT.IO);
  }
  for (const [relative, content] of files) {
    const file = path.join(targetPath, ...relative.split('/'));
    try {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content, { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      throw fsFailure('Cannot write scaffold file', file, error, EXIT.IO);
    }
  }
}

const loadInitSdk = () => import(new URL('../dist-library/reactive-md-sdk.js', import.meta.url).href);

async function runScaffold(kind, directories, options, context, collect, validate, buildFiles, nextCmd) {
  const targetPath = await prepareScaffoldTarget(directories, kind);
  const prompter = createPrompter(options, context);
  let plan;
  try {
    const identity = await promptIdentity(kind, targetPath, options, prompter);
    plan = { directory: targetPath, ...identity, ...(await collect(prompter)) };
  } finally {
    prompter.close();
  }
  const sdk = await loadInitSdk();
  try { validate(sdk, plan); }
  catch (error) { throw usageError(`Invalid ${kind}: ${errorText(error)}`); }
  await writeScaffoldFiles(targetPath, buildFiles(plan), context.packageRoot);
  context.stdout.write(`Created ${kind} scaffold "${plan.name}" in "${targetPath}".\n`);
  context.stdout.write(`Next: install the Reactive MD tarball, then run "${nextCmd}".\n`);
  return EXIT.OK;
}

export async function runInit(argv, context) {
  const { positionals, options } = parseOptions(argv, INIT_SPEC, 'Run "reactive-md init --help" for usage.');
  if (options.help) { context.stdout.write(initHelp(parseLocale(options.locale))); return EXIT.OK; }
  if (!positionals.length) throw usageError('Missing init target. Usage: reactive-md init <component|preset> <directory>.');
  const [target, ...directories] = positionals;

  if (target === 'preset') {
    for (const key of ['form', 'props', 'capabilities']) {
      if (options[key] !== undefined) throw usageError(`Option "--${key}" is only supported by "reactive-md init component".`);
    }
    return runScaffold(
      'preset', directories, options, context,
      async (prompter) => ({
        version: validatePresetVersion(options.version ?? await prompter.ask('Preset version', SCAFFOLD_PACKAGE_VERSION)),
      }),
      ({ defineLocalPreset, createLocalConfig }, { id, version }) =>
        createLocalConfig({ presets: [defineLocalPreset({ protocol: SCAFFOLD_PRESET_PROTOCOL, id, version, components: [] })] }),
      renderPresetFiles,
      'npm run check',
    );
  }
  if (target !== 'component') throw usageError(`Unknown init target "${target}". Usage: reactive-md init <component|preset> <directory>.`);
  if (options.version !== undefined) throw usageError('Option "--version" is only supported by "reactive-md init preset".');

  return runScaffold(
    'component', directories, options, context,
    async (prompter) => {
      const form = options.form !== undefined
        ? validateForm(options.form)
        : prompter.interactive ? validateForm(await prompter.ask('Component form (leaf, inline, container)', 'leaf')) : 'leaf';
      const propsInput = options.props ?? (prompter.interactive ? await prompter.ask('Props JSON', '{}') : '{}');
      const capsInput = options.capabilities ?? (prompter.interactive ? await prompter.ask('Capabilities (comma separated)', CAPABILITY_ORDER.join(',')) : CAPABILITY_ORDER.join(','));
      return { form, props: parseProps(propsInput), capabilities: parseCapabilities(capsInput) };
    },
    ({ defineLocalComponent, createLocalConfig }, { id, name, form, props, capabilities }) => createLocalConfig({
      components: [defineLocalComponent({
        id, name, version: SCAFFOLD_PACKAGE_VERSION, protocol: SCAFFOLD_COMPONENT_PROTOCOL,
        form, props, capabilities: Object.fromEntries(CAPABILITY_ORDER.map((k) => [k, capabilities.includes(k)])),
      })],
    }),
    renderFiles,
    'npm run dev',
  );
}
