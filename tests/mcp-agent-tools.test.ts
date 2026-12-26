import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createLocalAgentToolkit,
  createLocalMcpServer,
  LOCAL_AGENT_TOOLS_FORMAT,
  LOCAL_MCP_PROTOCOL_VERSIONS,
  LOCAL_MCP_SERVER_FORMAT,
} from '../src/mcp';
import { localSourceDigest } from '../src/local';
import {
  LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL_V2,
  LOCAL_SDK_VERSION,
  negotiateLocalDocumentExpressions,
} from '../src/sdk';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const structuredSamplesPath = path.join(repoRoot, 'examples', 'local', 'structured-samples.rmd');
const cliBinPath = path.join(repoRoot, 'bin', 'rhemlet.mjs');
const mcpArtifactPath = path.join(repoRoot, 'dist-library', 'rhemlet-mcp.js');

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeDiscountContract() {
  return negotiateLocalDocumentExpressions({
    target: 'document',
    protocols: [LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL_V2],
    sdkRange: `^${LOCAL_SDK_VERSION}`,
    functions: [{
      name: 'discount',
      version: '1.0.0',
      parameters: [
        { name: 'price', kind: 'number' },
        { name: 'rate', kind: 'number' },
      ],
      dependencies: [],
      result: 'number',
      body: 'price * (1 - rate / 100)',
    }],
  });
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('createLocalAgentToolkit', () => {
  it('returns default, minimal, filtered, summaryOnly, and document-expression capabilities', async () => {
    const toolkit = createLocalAgentToolkit();

    const full = await toolkit.capabilities({ preset: 'default', includeExamples: false });
    expect(full.format).toBe(LOCAL_AGENT_TOOLS_FORMAT);
    expect(full.ok).toBe(true);
    expect(full.filtered).toBe(false);
    expect(full.manifest?.config.preset).toBe('default');
    expect(full.manifest?.components.length).toBeGreaterThan(20);

    const minimal = await toolkit.capabilities({ preset: 'minimal', includeExamples: false, includeDiagnostics: false });
    expect(minimal.manifest?.config.preset).toBe('minimal');
    expect(minimal.manifest?.components.filter((item) => item.kind === 'component').length).toBe(19);
    expect(minimal.manifest?.diagnostics).toBeUndefined();

    const summary = await toolkit.capabilities({ summaryOnly: true });
    expect(summary.summaryOnly).toBe(true);
    expect(summary.manifest).toBeUndefined();
    expect(summary.summary?.componentNames).toContain('slider');
    expect(summary.summary?.builtinFunctionNames).toContain('average');

    const byComponent = await toolkit.capabilities({ componentName: 'slider' });
    expect(byComponent.filtered).toBe(true);
    expect(byComponent.components?.map((item) => item.name)).toEqual(['slider']);
    expect(byComponent.functions?.builtin).toEqual([]);

    const byFunction = await toolkit.capabilities({ functionName: 'summarize' });
    expect(byFunction.filtered).toBe(true);
    expect(byFunction.components).toEqual([]);
    expect(byFunction.functions?.builtin.map((item) => item.name)).toEqual(['summarize']);

    const contract = makeDiscountContract();
    const withHostFn = await toolkit.capabilities({
      documentExpressions: contract,
      functionName: 'discount',
    });
    expect(withHostFn.functions?.host.map((item) => item.name)).toEqual(['discount']);
    expect(withHostFn.functions?.host[0].protocol).toBe(LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL_V2);
  });

  it('loads capabilities from a projectRoot and contract file path', async () => {
    const dir = await makeTempDir('rhm-mcp-contract-');
    const contractPath = path.join(dir, 'expressions.json');
    await writeFile(contractPath, JSON.stringify(makeDiscountContract()), 'utf8');

    const toolkit = createLocalAgentToolkit();
    const result = await toolkit.capabilities({
      preset: 'minimal',
      documentExpressions: contractPath,
      functionName: 'discount',
    });
    expect(result.ok).toBe(true);
    expect(result.functions?.host[0].name).toBe('discount');
  });

  it('checks documents in final/strict, streaming, quick-fix, and symbol modes', async () => {
    const toolkit = createLocalAgentToolkit();

    const source = [
      '# Budget',
      '',
      '<number bind="count" label="Count" initial="2">',
      '',
      'Total: {{ count * 3 }}',
    ].join('\n');

    const checked = await toolkit.checkDocument({
      source,
      revision: 'rev-7',
      includeSymbols: true,
    });
    expect(checked.format).toBe(LOCAL_AGENT_TOOLS_FORMAT);
    expect(checked.ok).toBe(true);
    expect(checked.revision).toBe('rev-7');
    expect(checked.sourceDigest).toBe(localSourceDigest(source));
    expect(checked.sourcePhase).toBe('final');
    expect(checked.strict).toBe(true);
    expect(checked.requiresRuntime).toBe(true);
    expect(checked.usedComponents).toContain('number');
    expect(checked.symbols?.some((sym) => sym.kind === 'heading' && sym.name === 'Budget')).toBe(true);
    expect(checked.symbols?.some((sym) => sym.kind === 'binding' && sym.name === 'count')).toBe(true);
    expect(checked.bindings?.some((b) => b.name === 'count')).toBe(true);

    const streaming = await toolkit.checkDocument({
      source: '<number bind="count" label="Count" initial="1">\n\nTotal: {{ count',
      sourcePhase: 'streaming',
    });
    expect(streaming.sourcePhase).toBe('streaming');
    expect(streaming.strict).toBe(false);
    expect(streaming.status).toBe('partial');

    const typo = await toolkit.checkDocument({
      source: '<slider bind="gain" label="Gain" inital="2" min="0" max="10">',
      includeQuickFixes: true,
    });
    expect(typo.ok).toBe(false);
    const withFix = typo.diagnostics.find((diag) => diag.quickFix !== undefined);
    expect(withFix?.quickFix).toMatchObject({
      kind: 'rename-attribute',
      text: 'initial',
    });
  });

  it('evaluates structured-samples.rmd across threshold 20 -> 30 -> 31 -> 20 (§3 acceptance)', async () => {
    const source = await readFile(structuredSamplesPath, 'utf8');
    const toolkit = createLocalAgentToolkit();

    const result = await toolkit.evaluateDocument({
      source,
      revision: 1,
      steps: [
        { label: 't20', parameters: { threshold: 20 }, expressions: ['kept', 'values', 'average(values)'] },
        { label: 't30', parameters: { threshold: 30 }, expressions: ['kept', 'values', 'average(values)'] },
        { label: 't31', parameters: { threshold: 31 }, expressions: ['kept', 'values', 'average(values)'] },
        { label: 't20-again', parameters: { threshold: 20 }, expressions: ['kept', 'values', 'average(values)'] },
      ],
    });

    expect(result.ok).toBe(true);
    expect(result.revision).toBe(1);
    expect(result.diagnostics).toEqual([]);
    expect(result.initialParameters.threshold).toBe(20);
    expect(result.steps).toHaveLength(4);

    const expectedColumns = [
      { name: 'id', type: 'string' },
      { name: '数值', type: 'number' },
    ];

    expect(result.steps[0].values.kept).toEqual({
      ok: true,
      value: {
        kind: 'table',
        columns: expectedColumns,
        rows: [['B', 20], ['C', 30]],
      },
    });
    expect(result.steps[0].values.values).toEqual({ ok: true, value: [20, 30] });
    expect(result.steps[0].values['average(values)']).toEqual({ ok: true, value: 25 });

    expect(result.steps[1].values.kept).toEqual({
      ok: true,
      value: {
        kind: 'table',
        columns: expectedColumns,
        rows: [['C', 30]],
      },
    });
    expect(result.steps[1].values.values).toEqual({ ok: true, value: [30] });
    expect(result.steps[1].values['average(values)']).toEqual({ ok: true, value: 30 });

    // Empty filtered table preserves its column schema and average(values) reports empty/null.
    expect(result.steps[2].values.kept).toEqual({
      ok: true,
      value: {
        kind: 'table',
        columns: expectedColumns,
        rows: [],
      },
    });
    expect(result.steps[2].values.values).toEqual({ ok: true, value: [] });
    expect(result.steps[2].values['average(values)']).toEqual({ ok: true, value: null });

    expect(result.steps[3].values.kept).toEqual({
      ok: true,
      value: {
        kind: 'table',
        columns: expectedColumns,
        rows: [['B', 20], ['C', 30]],
      },
    });
    expect(result.steps[3].values.values).toEqual({ ok: true, value: [20, 30] });
    expect(result.steps[3].values['average(values)']).toEqual({ ok: true, value: 25 });
  });

  it.each([
    ['v1', 'subtotal(5)', 15],
    ['v2', 'subtotal(5,2)', 21],
  ] as const)('reads pre-rename %s contracts for MCP evaluation and template rendering', async (version, expression, expected) => {
    const contractPath = path.join(repoRoot, 'tests', 'fixtures', `pre-rename-expression-${version}.json`);
    const toolkit = createLocalAgentToolkit({ documentExpressions: contractPath });
    const template = `Original: {{ ${expression} }}`;
    const result = await toolkit.evaluateDocument({
      source: '<!-- reactive-md: local-draft-4 -->\n\n<number bind="rate" label="Rate" initial="3">\n\n' + template,
      steps: [{ label: 'initial', expressions: [expression], templates: [template] }],
    });
    expect(result.ok).toBe(true);
    expect(result.steps[0].values[expression]).toEqual({ ok: true, value: expected });
    expect(result.steps[0].templates?.[template]).toBe(`Original: ${expected}`);
  });

  it('evaluates host document function v2 discount(price, rate)', async () => {
    const contract = makeDiscountContract();
    const toolkit = createLocalAgentToolkit({ documentExpressions: contract });
    const source = [
      '<number bind="price" label="Price" initial="200">',
      '<number bind="rate" label="Rate" initial="15">',
      '',
      'Final: {{ discount(price, rate) }}',
    ].join('\n');

    const result = await toolkit.evaluateDocument({
      source,
      steps: [
        { label: 'initial', expressions: ['discount(price, rate)'], templates: ['Final: {{ discount(price, rate) }}'] },
        { label: 'rate20', parameters: { rate: 20 }, expressions: ['discount(price, rate)'] },
      ],
    });

    expect(result.ok).toBe(true);
    expect(result.steps[0].values['discount(price, rate)']).toEqual({ ok: true, value: 170 });
    expect(result.steps[0].templates?.['Final: {{ discount(price, rate) }}']).toBe('Final: 170');
    expect(result.steps[1].values['discount(price, rate)']).toEqual({ ok: true, value: 160 });
  });

  it('preflights static, offline, and ssr export targets with assets and PDF support', async () => {
    const dir = await makeTempDir('rhm-mcp-preflight-');
    const docPath = path.join(dir, 'report.rmd');
    const imagePath = path.join(dir, 'dot.png');
    await writeFile(imagePath, PNG_1X1);
    await writeFile(docPath, '# Report\n\n![Dot](dot.png)\n\n<number bind="n" label="N" initial="3">\n', 'utf8');

    const toolkit = createLocalAgentToolkit();
    for (const target of ['static', 'offline', 'ssr'] as const) {
      const result = await toolkit.preflightExport({
        filePath: docPath,
        target,
        parameters: { n: 5 },
        checkPdfSupport: target === 'static',
      });
      expect(result.format).toBe(LOCAL_AGENT_TOOLS_FORMAT);
      expect(result.target).toBe(target);
      expect(result.assets).toEqual([{ url: 'dot.png', ok: true, mime: 'image/png', bytes: PNG_1X1.length }]);
      if (target === 'offline') {
        expect(result.ok).toBe(false);
        expect(result.diagnostics.some((diag) => diag.code === 'local.extension.bundle-missing')).toBe(true);
      } else {
        expect(result.ok, `${target}: ${JSON.stringify(result.diagnostics)}`).toBe(true);
      }
      if (target === 'static') {
        expect(typeof result.pdfSupport?.available).toBe('boolean');
      }
    }

    const missingImgDoc = path.join(dir, 'missing.rmd');
    await writeFile(missingImgDoc, '# Broken\n\n![Gone](absent.png)\n', 'utf8');
    const failed = await toolkit.preflightExport({ filePath: missingImgDoc, target: 'static' });
    expect(failed.ok).toBe(false);
    expect(failed.assets?.[0].ok).toBe(false);
  });

  it('imports CSV and JSON datasets and compiles generated source strictly', async () => {
    const toolkit = createLocalAgentToolkit();

    const csv = await toolkit.importDataset({
      format: 'csv',
      name: 'metrics',
      content: 'id,score\nA,10\nB,25\n',
    });
    expect(csv.format).toBe(LOCAL_AGENT_TOOLS_FORMAT);
    expect(csv.ok).toBe(true);
    expect(csv.diagnostics).toEqual([]);
    expect(csv.source).toContain('<dataset name="metrics"');

    const json = await toolkit.importDataset({
      format: 'json',
      name: 'items',
      content: JSON.stringify([{ id: 'x', ok: true, value: 42 }]),
    });
    expect(json.ok).toBe(true);
    expect(json.source).toContain('<dataset name="items"');
  });

  it('guards applyEdits with expectedSourceDigest and applies quick fixes cleanly', async () => {
    const toolkit = createLocalAgentToolkit();
    const source = '<slider bind="gain" label="Gain" inital="2" min="0" max="10">';
    const digest = localSourceDigest(source);

    const stale = await toolkit.applyEdits({
      source,
      expectedSourceDigest: 'fnv1a32:00000000',
      expectedRevision: 3,
      applyQuickFix: { diagnosticCode: 'local.attribute.unknown' },
    });
    expect(stale.ok).toBe(false);
    expect('reason' in stale && stale.reason).toBe('stale-revision');
    if ('reason' in stale && stale.reason === 'stale-revision') {
      expect(stale.actualSourceDigest).toBe(digest);
      expect(stale.expectedRevision).toBe(3);
    }

    const fixed = await toolkit.applyEdits({
      source,
      expectedSourceDigest: digest,
      applyQuickFix: { diagnosticCode: 'local.attribute.unknown' },
    });
    expect(fixed.ok).toBe(true);
    if (fixed.ok) {
      expect(fixed.source).toContain('initial="2"');
      expect(fixed.source).not.toContain('inital="2"');
      expect(fixed.diagnostics).toEqual([]);
      expect(fixed.previousSourceDigest).toBe(digest);
      expect(fixed.sourceDigest).toBe(localSourceDigest(fixed.source));
    }

    const dir = await makeTempDir('rhm-mcp-edit-');
    const filePath = path.join(dir, 'doc.rmd');
    await writeFile(filePath, source, 'utf8');

    const dryRun = await toolkit.applyEdits({
      filePath,
      expectedSourceDigest: digest,
      applyQuickFix: { diagnosticIndex: 0 },
    });
    expect(dryRun.ok).toBe(true);
    if (dryRun.ok) expect(dryRun.wrote).toBe(false);
    expect(await readFile(filePath, 'utf8')).toBe(source);

    const written = await toolkit.applyEdits({
      filePath,
      write: true,
      expectedSourceDigest: digest,
      applyQuickFix: { diagnosticIndex: 0 },
    });
    expect(written.ok).toBe(true);
    if (written.ok) expect(written.wrote).toBe(true);
    expect(await readFile(filePath, 'utf8')).toContain('initial="2"');
  });
});

describe('createLocalMcpServer', () => {
  it('handles JSON-RPC initialize, ping, tools/list, tools/call, resources, and error codes', async () => {
    const server = createLocalMcpServer();
    expect(server.format).toBe(LOCAL_MCP_SERVER_FORMAT);

    const init = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    expect(init?.result).toMatchObject({
      protocolVersion: LOCAL_MCP_PROTOCOL_VERSIONS[0],
      serverInfo: { name: '@rhemlet/engine' },
    });

    const notified = await server.handleMessage({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(notified).toBeNull();

    const ping = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' });
    expect(ping?.result).toEqual({});

    const list = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const toolNames = (list?.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
    expect(toolNames).toEqual([
      'rhemlet_capabilities',
      'rhemlet_check_document',
      'rhemlet_evaluate_document',
      'rhemlet_preflight_export',
      'rhemlet_import_dataset',
      'rhemlet_apply_edits',
    ]);

    const call = await server.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'rhemlet_capabilities',
        arguments: { componentName: 'card' },
      },
    });
    const payload = call?.result as { content: { text: string }[]; structuredContent: { components: { name: string }[] } };
    expect(payload.structuredContent.components.map((item) => item.name)).toEqual(['card']);
    expect(JSON.parse(payload.content[0].text).components[0].name).toBe('card');

    const resources = await server.handleMessage({ jsonrpc: '2.0', id: 5, method: 'resources/list' });
    expect((resources?.result as { resources: { uri: string }[] }).resources[0].uri).toBe('rhemlet://capabilities/manifest');

    const read = await server.handleMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'resources/read',
      params: { uri: 'rhemlet://capabilities/manifest' },
    });
    const manifestText = (read?.result as { contents: { text: string }[] }).contents[0].text;
    expect(JSON.parse(manifestText).format).toBe('rhemlet-capabilities/v1');

    const unknownMethod = await server.handleMessage({ jsonrpc: '2.0', id: 7, method: 'no/such' });
    expect(unknownMethod?.error?.code).toBe(-32601);

    const unknownTool = await server.handleMessage({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'rhemlet_unknown', arguments: {} },
    });
    expect(unknownTool?.error?.code).toBe(-32602);

    const parseError = await server.handleMessage('{not json');
    expect(parseError?.error?.code).toBe(-32700);
  });

  it('serves end-to-end JSON-RPC over spawned CLI stdio pipes', async () => {
    expect(existsSync(mcpArtifactPath), 'Run npm run build before running CLI MCP stdio test.').toBe(true);

    const source = await readFile(structuredSamplesPath, 'utf8');
    const child = spawn(process.execPath, [cliBinPath, 'mcp'], {
      cwd: repoRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutLines: string[] = [];
    let stdoutBuffer = '';
    let stderrText = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      let idx = stdoutBuffer.indexOf('\n');
      while (idx >= 0) {
        const line = stdoutBuffer.slice(0, idx).replace(/\r$/, '');
        stdoutBuffer = stdoutBuffer.slice(idx + 1);
        if (line.length > 0) stdoutLines.push(line);
        idx = stdoutBuffer.indexOf('\n');
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrText += chunk;
    });

    const send = (msg: object) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'rhemlet_capabilities',
        arguments: { summaryOnly: true },
      },
    });
    send({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'rhemlet_evaluate_document',
        arguments: {
          source,
          steps: [
            { label: 't20', parameters: { threshold: 20 }, expressions: ['values', 'average(values)'] },
            { label: 't31', parameters: { threshold: 31 }, expressions: ['kept', 'average(values)'] },
          ],
        },
      },
    });
    child.stdin.end();

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });

    expect(exitCode, stderrText).toBe(0);
    expect(stdoutBuffer).toBe('');
    expect(stdoutLines).toHaveLength(4);

    const parsed = stdoutLines.map((line) => JSON.parse(line) as { id: number; result: Record<string, unknown> });
    expect(parsed.map((item) => item.id)).toEqual([1, 2, 3, 4]);
    expect((parsed[1].result.tools as { name: string }[])).toHaveLength(6);

    const cap = parsed[2].result.structuredContent as { summary: { componentNames: string[] } };
    expect(cap.summary.componentNames).toContain('data-table');

    const evalResult = parsed[3].result.structuredContent as {
      ok: boolean;
      steps: { values: Record<string, { ok: boolean; value: unknown }> }[];
    };
    expect(evalResult.ok).toBe(true);
    expect(evalResult.steps[0].values['average(values)']).toEqual({ ok: true, value: 25 });
    expect(evalResult.steps[1].values.kept).toEqual({
      ok: true,
      value: {
        kind: 'table',
        columns: [
          { name: 'id', type: 'string' },
          { name: '数值', type: 'number' },
        ],
        rows: [],
      },
    });
  });
});
