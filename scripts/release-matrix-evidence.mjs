import assert from 'node:assert/strict';

// This list is deliberately independent of the runner: an accidentally
// skipped task cannot certify itself by emitting a shorter successful run.
export function verifyMatrixEvidence(verification, commit, compatibility) {
  const { matrix, checks } = verification;
  assert.equal(matrix.mode, 'verified', 'A staged preparation is not an acceptance run');
  assert.equal(matrix.installCommand, 'npm ci --strict-peer-deps --no-legacy-peer-deps --no-force');
  for (const name of ['Rhemlet', 'Rhemlet-Editor', 'Rhemlet-Demo']) {
    assert.match(matrix.refs[name].commit, /^[0-9a-f]{40}$/);
    assert.match(matrix.refs[name].tree, /^[0-9a-f]{40}$/);
  }
  const hasVscode = Boolean(matrix.refs['Rhemlet-VSCode']);
  if (hasVscode) {
    assert.match(matrix.refs['Rhemlet-VSCode'].commit, /^[0-9a-f]{40}$/);
    assert.match(matrix.refs['Rhemlet-VSCode'].tree, /^[0-9a-f]{40}$/);
  }
  assert.equal(matrix.refs.Rhemlet.commit, commit);
  assert.equal(compatibility.engine.version, verification.version);
  for (const { package: name, version, sha256 } of Object.values(compatibility.demo.candidates)) {
    assert.equal(matrix.digests[name], sha256, name + ': candidate is not the one pinned in source');
    if (name === '@rhemlet/engine') {
      assert.equal(version, verification.version);
      assert.equal(sha256, verification.sha256);
    }
  }
  if (compatibility.vscode?.candidates?.engine) {
    const { package: name, version, sha256 } = compatibility.vscode.candidates.engine;
    assert.equal(matrix.digests[name], sha256, name + ': vscode candidate is not the one pinned in source');
    assert.equal(version, verification.version);
    assert.equal(sha256, verification.sha256);
  }
  for (const name of ['@rhemlet/engine', '@rhemlet/editor', 'rhemlet-game-2048-package',
    'rhemlet-tetris-package', 'rhemlet-sci-fi-theme', 'rhemlet-discount-selector']) {
    assert.match(matrix.digests[name], /^[0-9a-f]{64}$/);
  }
  const required = [
    'npm', 'engine-ci', 'engine-ls', 'Rhemlet-check', 'Rhemlet-notices',
    'rhemlet-engine-dry', 'rhemlet-engine-pack', 'editor-ci', 'editor-ls', 'Rhemlet-Editor-check',
    'Rhemlet-Editor-notices', 'rhemlet-editor-dry', 'rhemlet-editor-pack',
    'fixture-sdk-lock', 'fixture-sdk-ci', 'fixture-sdk-ls',
    ...['game-2048-package', 'tetris-package', 'sci-fi-theme'].flatMap(name => [
      name + (name === 'sci-fi-theme' ? '-typecheck' : '-test'),
      'rhemlet-' + name + '-dry', 'rhemlet-' + name + '-pack',
    ]),
    'p4-discount-selector-check', 'rhemlet-discount-selector-dry', 'rhemlet-discount-selector-pack',
    'demo-ci', 'demo-ls', ...(hasVscode ? ['vscode-ci', 'vscode-ls', 'Rhemlet-VSCode-check'] : []), 'consumer-gate', 'Rhemlet-compatibility-verify',
    'p4-arithmetic', 'p4-functions-selector',
    'Rhemlet-test-streaming-browser', 'Rhemlet-test-static-embed-browser',
    'Rhemlet-test-preset-scaffold', 'production-lock', 'production-ci', 'production-ls',
    'installed-cli', 'installed-plots', 'demo-test', 'Rhemlet-Demo-build',
    'Rhemlet-Demo-test-compiler-matrix', 'Rhemlet-Demo-test-runtime-extensions',
    'Rhemlet-Demo-test-browser-smoke', 'Rhemlet-Demo-test-compiler-v3', 'Rhemlet-Demo-test-editor-v3',
    'installed-pdf', 'Rhemlet-test-compiler-v3',
    ...['chromium', 'firefox', 'webkit'].flatMap(browser => [
      'Rhemlet-test-compiler-v3-browser-' + browser, 'Rhemlet-test-offline-ir-' + browser,
      'installed-hydration-' + browser,
    ]),
  ];
  assert.ok(Array.isArray(checks));
  for (const step of required) assert.ok(checks.includes(step), 'Missing acceptance step: ' + step);
}
