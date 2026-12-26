# Agent tools and MCP server

**English** · [中文](mcp-agent-tools-ch.md)

`reactive-md/mcp` provides a Node-only agent toolkit and a zero-dependency MCP JSON-RPC 2.0 server over stdio. Node tooling lives in the separate Node build config, so browser, core, and lite bundles exclude it.

## Programmatic toolkit

Call `createLocalAgentToolkit(defaults?)` to access six deterministic tools from Node hosts, extensions, or automated scripts. Every result uses format `reactive-md-agent-tools/v1` and returns JSON-safe data.

| Method | Purpose |
| --- | --- |
| `capabilities(input?)` | Wraps `createLocalCapabilityManifest` with optional `componentName`, `functionName`, `category`, and `summaryOnly` filters. |
| `checkDocument(input)` | Checks a `source` string or `filePath` in `final` (strict default) or `streaming` phase, with optional `quickFix` and `symbols`. |
| `evaluateDocument(input)` | Compiles strictly, runs one state or cumulative `steps` on a disposed `LocalRuntime`, and serializes tables and records with full schemas. |
| `preflightExport(input)` | Runs `createLocalExportPlan` for `static`, `offline`, or `ssr`, validates state baselines, checks relative raster images for `filePath`, and optionally probes PDF support. |
| `importDataset(input)` | Converts CSV or JSON via `importLocalDataset` and compiles the generated document strictly. |
| `applyEdits(input)` | Applies non-overlapping text edits or a diagnostic quick fix guarded by `expectedSourceDigest`, then re-checks strictly. |

```ts
import { createLocalAgentToolkit } from 'reactive-md/mcp';

const toolkit = createLocalAgentToolkit({ preset: 'default', locale: 'en' });
const evalResult = await toolkit.evaluateDocument({
  filePath: 'examples/local/structured-samples.reactive.md',
  steps: [
    { label: 't20', parameters: { threshold: 20 }, expressions: ['kept', 'average(values)'] },
    { label: 't31', parameters: { threshold: 31 }, expressions: ['kept', 'average(values)'] },
  ],
});
```

Filtered `LocalTable` values serialize as `{ kind: 'table', columns, rows }` and preserve column names and types even when `rows` is empty. `LocalRecord` values serialize as `{ kind: 'record', fields }` with ordered `{ name, type, value }` entries.

## Digest-guarded edits

`applyEdits` requires `expectedSourceDigest`. When the current source digest differs, it returns `{ ok: false, reason: 'stale-revision', expectedSourceDigest, actualSourceDigest }`. File inputs stay read-only unless `write: true` is set and the digest matches.

## MCP server

`createLocalMcpServer(options?)` handles `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`, `resources/list`, and `resources/read` with format `reactive-md-mcp/v1`. Supported protocol revisions are `2025-03-26` and `2024-11-05`. The server exposes six tools mapped to the toolkit and one resource: `reactivemd://capabilities/manifest`.

| MCP tool | Toolkit method |
| --- | --- |
| `reactivemd_capabilities` | `capabilities` |
| `reactivemd_check_document` | `checkDocument` |
| `reactivemd_evaluate_document` | `evaluateDocument` |
| `reactivemd_preflight_export` | `preflightExport` |
| `reactivemd_import_dataset` | `importDataset` |
| `reactivemd_apply_edits` | `applyEdits` |

`startLocalMcpStdioServer(options?)` accepts both newline-delimited JSON-RPC and `Content-Length` framed messages on stdin and writes newline-delimited JSON-RPC responses on stdout.

## CLI command

```sh
reactive-md mcp --preset default --locale en
```

The CLI supports `--preset`, `--project-root`, `--theme-dir`, `--plugin-dir`, `--extensions`, `--document-expressions`, `--locale`, `--theme`, and `--help`. It reserves the original stdout stream for JSON-RPC responses and redirects incidental `process.stdout.write` output to stderr.

## Related documents

- [Public API reference](../reference/public-api-en.md)
- [Author tools](author-tools-en.md)
- [Sharing and static export](shareable-export-en.md)
