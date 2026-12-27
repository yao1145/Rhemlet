import { readFile, readdir, writeFile, access } from 'node:fs/promises';
import { createLicenseCatalog, verifyRenderedLicenseCatalog } from './license-catalog.mjs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
// Markdown is bundled by core; renderer code highlighting bundles lowlight.
// The standalone IIFE also bundles React/DOM.
const roots = ['remark-gfm', 'remark-parse', 'unified', '@lezer/markdown', '@lezer/common', 'parse5', 'lowlight', 'elkjs', 'katex', 'mafs', 'react', 'react-dom', 'motion', 'lucide-react', '@radix-ui/react-select', 'quickjs-emscripten-core', '@jitl/quickjs-singlefile-browser-release-sync', 'fflate'];
const visited = new Map();
async function findPackage(name, from) {
  let current = from;
  while (true) {
    const candidate = join(current, 'node_modules', name, 'package.json');
    try { await access(candidate); return dirname(candidate); } catch {}
    const parent = dirname(current);
    if (parent === current) throw new Error(`Cannot resolve installed dependency ${name}`);
    current = parent;
  }
}
async function collect(name, from) {
  const directory = await findPackage(name, from);
  if (visited.has(directory)) return;
  const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  const licenseFiles = (await readdir(directory)).filter(file => /^(?:licen[cs]e|copying|ofl)(?:\.|$)/i.test(file)).sort();
  // react-remove-scroll-bar@2.3.8 declares MIT but omits LICENSE from its npm
  // tarball. Preserve the text from its owning repository explicitly.
  const fallback = pkg.name === 'react-remove-scroll-bar' && pkg.version === '2.3.8'
    ? join(root, 'scripts/licenses/react-remove-scroll-bar-MIT.txt') : null;
  if (!licenseFiles.length && !fallback) throw new Error(`No license text found for ${pkg.name}@${pkg.version}`);
  const texts = licenseFiles.length
    ? await Promise.all(licenseFiles.map(file => readFile(join(directory, file), 'utf8')))
    : [await readFile(fallback, 'utf8')];
  visited.set(directory, { name: pkg.name, version: pkg.version, license: pkg.license, texts });
  for (const dependency of Object.keys(pkg.dependencies ?? {}).sort()) await collect(dependency, directory);
}
for (const name of roots) await collect(name, root);
// KaTeX's mhchem extension preserves upstream Apache-2.0 code and attribution.
const chemistry = await readFile(join(await findPackage('katex', root), 'dist/contrib/mhchem.mjs'), 'utf8');
const chemistryAttribution = chemistry.slice(chemistry.indexOf('/* eslint-disable */'), chemistry.indexOf('//\n// Coding Style')).replace(/[\t ]+$/gm, '');
if (!chemistryAttribution.includes('Copyright (c) 2015-2018 Martin Hensel')) throw new Error('KaTeX mhchem attribution changed; review its bundled license.');
const packages = [...visited.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`, 'en'));
const catalog = createLicenseCatalog(packages.flatMap(p => p.texts.map(text => ({ license: p.license, text }))));
const notice = [
  '# Third-party notices',
  '',
  'Rhemlet bundles its Markdown, HTML parsing, syntax-highlighting, diagram-layout and KaTeX math typesetting dependencies, including KaTeX fonts and the mhchem extension. The author script worker bundles QuickJS and the Emscripten bindings. The standalone HTML runtime also bundles React, React DOM and scheduler; compressed HTML exports embed the fflate inflater. This file preserves license texts for those installed dependency trees, including supporting type packages. The library React entry uses host-provided React and React DOM peers.',
  '',
  'Regenerate after dependency updates with `node scripts/generate-notices.mjs`.',
  '',
  '## Arc UI adapted source',
  '',
  'Default-theme controls adapt free components from https://github.com/kuratlielia/arc-library and https://uiarc.dev. The original copyright and MIT license follow.',
  '',
  '```text', (await readFile(join(root, 'src/components/uiarc/LICENSE.txt'), 'utf8')).trim(), '```', '',
  ...packages.flatMap(pkg => [
    `## ${pkg.name}@${pkg.version}`,
    '',
    `Declared license: ${typeof pkg.license === 'string' ? pkg.license : JSON.stringify(pkg.license)}`,
    '',
    ...(pkg.name === 'elkjs' ? ['ELK source is available under the Eclipse Public License 2.0 at https://github.com/kieler/elkjs and https://github.com/eclipse-elk/elk.', ''] : []),
    ...pkg.texts.flatMap(license => catalog.lines(license, `${pkg.name}@${pkg.version}`, pkg.license)),
  ]),
  ...catalog.sharedLines(),
  '## KaTeX font attributions and SIL Open Font License 1.1', '',
  'Source: https://openfontlicense.org/open-font-license-official-text/', '',
  (await readFile(join(root, 'scripts/licenses/katex-font-attributions.txt'), 'utf8')).trim(), '',
  (await readFile(join(root, 'scripts/licenses/OFL-1.1.txt'), 'utf8')).trim(), '',
  '## KaTeX mhchem extension: upstream attribution',
  '',
  'The bundled mhchem extension includes code adapted from MathJax mhchem, licensed under Apache-2.0. Its upstream notice and license follow.',
  '',
  '```text', chemistryAttribution.trim(), '```', '',
  '```text', (await readFile(join(root, 'scripts/licenses/Apache-2.0.txt'), 'utf8')).trim(), '```', '',
].join('\n');
const audit = verifyRenderedLicenseCatalog(notice, packages.map(p => ({ owner: p.name + '@' + p.version, texts:p.texts })));
console.log(`Reconstructed all ${audit.originals} original installed notices from the printed package/body references.`);
await writeFile(resolve(root, 'THIRD_PARTY_NOTICES.md'), notice.replace(/\r\n?/g, '\n'));
console.log(`Preserved third-party license texts for ${packages.length} packages; ${catalog.bodies.size} distinct MIT grant/warranty block(s) shared by different attributions.`);
