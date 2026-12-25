import { normalizePath } from 'vite';

// From leaf services to assemblies. Each seed also captures imports not
// assigned to a higher-priority group. Keep the embedded binary separate
// from the JS backend and host-Wasm entry, and the optional HTML/math stack
// out of the minimal compiler. Every module still has one ESM identity.
const domains: Record<string, readonly string[]> = {
  base: ['contracts/base64', 'contracts/limits', 'sdk/version', 'local/types', 'local/observability-core', 'local/source/source-change', 'runtime-services/identity'],
  backend: ['local/compilation/backend'],
  contracts: [
    'contracts/component-kernel', 'contracts/data-equal', 'contracts/dependency-index',
    'contracts/html-names', 'contracts/color-values',
    'contracts/expression-vocabulary', 'contracts/schema-core',
  ],
  manifest: ['sdk/manifest', 'sdk/preset-core', 'sdk/default-identity'],
  schema: ['sdk/assembly', 'sdk/document-expressions', 'sdk/config-validation', 'sdk/registry-core', 'sdk/props'],
  minimal: [
    'presets/definition-helpers',
    'presets/minimal-semantics',
    'presets/minimal-authoring',
    'presets/minimal-components',
    'presets/minimal',
  ],
  defaults: ['presets/default'],
  diagnostics: [
    'compiler/core/diagnostics/compile-status',
    'local/source/source-context', 'local/observability-messages', 'local/configuration/diagnostic-messages',
    'themes/document-theme', 'local/evaluation/choice-values', 'local/evaluation/expression/internal-names',
    'local/parsing/conditional-branches', 'runtime-services/component-identity',
  ],
  configuration: ['assemblies/config-core'],
  // Common source projections/options are data, not the Standard config validator:
  // keep theme/CSS protocol out of one-shot compile and default presets out of Lite/GFM.
  publication: [
    'assemblies/session-assembly', 'local/configuration/option-wire-flags',
    'compiler/core/incremental/coordinates', 'compiler/core/incremental/control-label-edit',
    'local/source/author-functions', 'compiler/core/syntax/authored-syntax',
    'local/parsing/lexical', 'local/html/html-policy', 'local/compilation/range-identity',
    'compiler/core/publication/compiled-data', 'local/compilation/dependencies', 'local/compilation/runtime-requirement',
    'local/compilation/control-revision', 'local/compilation/presentation-revision', 'local/compilation/static-block-identity',
    'local/css/author-css', 'local/configuration/capability-policy', 'local/html/html-table-names', 'local/html/html-details',
    'local/parsing/footnotes', 'local/parsing/heading-anchors', 'local/evaluation/expression/compile',
    'local/evaluation/math/latex', 'local/evaluation/computations', 'local/evaluation/validation',
  ],
  assembly: ['assemblies/default-config', 'assemblies/default-registry', 'assemblies/standard-option-keys'],
  // The protocol depends on data-only leaves above, never a compiler or Worker analyzer.
  'wire-protocol': [
    'compiler/transport/worker-job-core', 'compiler/transport/compile-patch',
    'compiler/transport/author-translation', 'compiler/transport/flat-compiled-data', 'compiler/transport/worker-patch-guard',
  ],
  html: ['plugins/html', 'local/html/html', 'local/html/extended-fragment', 'local/parsing/parser-html'],
  math: ['plugins/math', 'local/evaluation/math/display', 'local/evaluation/math/plot-service'],
  planner: ['plugins/planner', 'local/parsing/parser-planner'],
  commonmark: ['compiler/core/semantics/compiler-core'],
  gfm: ['plugins/gfm'],
  planning: ['assemblies/standard-services'],
  tracking: ['assemblies/create-session-assembly', 'assemblies/single-pass', 'compiler/core/semantics/tracked', 'local/parsing/parse-cache'],
  parser: ['local/parsing/parser', 'compiler/core/semantics/document-compile'],
  wasm: ['compiler/frontends/wasm/wasm'],
  incremental: ['compiler/frontends/javascript/frontend'],
  session: ['compiler/frontends/javascript/compile-session'],
  projection: ['compiler/dispatch/session'],
  frontend: ['compiler/dispatch/wasm-session'],
  dispatch: ['local/compilation/dispatch', 'assemblies/compile-cache-key'],
  host: ['runtime-services/runtime', 'runtime-services/network'],
  runtime: ['local/runtime/runtime-core', 'local/evaluation/math/sample'],
  // Share the data-only validators between SSR, the Worker and offline restoration.
  validation: ['export/resources', 'export/contract-check'],
  restoration: [
    'local/runtime/state-baseline', 'local/runtime/state-core', 'local/configuration/portable-options-core',
    'export/restoration-core', 'export/document-expressions',
  ],
  'code-language': ['react/rendering/code/language-name'],
  highlight: ['plugins/highlight'],
  // Same Standard registry/runtime imports. Sharing the wrappers avoids a 188-byte
  // root ESM request and brings no new dependency to the old create-runtime path.
  'standard-runtime': ['local/runtime/runtime', 'local/runtime/retention'],
  // The scanner owns the neutral analyzer; the Worker-only job wrapper belongs
  // to its host. The latter must not become a dependency of the public /scan.
  'author-analysis': ['local/source/authoring-analysis'],
  'worker-analysis': ['compiler/transport/worker-handler-core', 'compiler/transport/worker-result-analysis'],
};

const componentDomains: Record<string, readonly string[]> = {
  'control-draft': ['react/use-draft-field', 'react/field-validation'],
  'control-number': ['components/controls/number'],
  'control-fields': ['components/controls/text-fields'],
  'control-boolean': ['components/controls/boolean-views'],
  'control-date': ['components/controls/date'],
  'control-select': ['components/controls/select'],
  'layout-panel': ['components/layout/panel'],
};

const allDomains = [...Object.entries(domains), ...Object.entries(componentDomains)];

export const sdkChunkGroups = allDomains.map(([name, modules], i) => {
  const isComponent = Object.hasOwn(componentDomains, name);
  const seeds = new Set(isComponent
    ? modules.flatMap(module => [module + '.ts', module + '.tsx'])
    : modules.map(module => module + '.ts'));
  return {
    name: 'rmd-' + name,
    priority: allDomains.length - i,
    test(id: string) {
      const path = normalizePath(id);
      // Both HTML and Markdown depend on this small utility. Assign it before
      // the larger parsers so a utility import cannot pull in the whole parser.
      if (path.includes('/node_modules/')) return name === 'publication' && path.includes('/node_modules/devlop/');
      const at = path.lastIndexOf('/src/');
      return at >= 0 && seeds.has(path.slice(at + 5));
    },
  };
});
