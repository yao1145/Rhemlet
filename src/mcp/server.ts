import { LOCAL_ENGINE_VERSION } from '../sdk/version';
import { errorMessage, isPlainObject } from './shared';
import { createLocalAgentToolkit } from './tools';
import {
  LOCAL_MCP_PROTOCOL_VERSIONS,
  LOCAL_MCP_SERVER_FORMAT,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type LocalAgentApplyEditsInput,
  type LocalAgentCapabilitiesInput,
  type LocalAgentCheckInput,
  type LocalAgentEvaluateInput,
  type LocalAgentImportDatasetInput,
  type LocalAgentPreflightExportInput,
  type LocalMcpResourceDefinition,
  type LocalMcpServer,
  type LocalMcpServerOptions,
  type LocalMcpStdioServer,
  type LocalMcpStdioServerOptions,
  type LocalMcpToolDefinition,
} from './types';

const CAPABILITIES_RESOURCE_URI = 'reactivemd://capabilities/manifest';

const JSON_RPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

const PROJECT_SCHEMA_PROPERTIES = {
  preset: { type: 'string', enum: ['default', 'minimal', 'none'] },
  projectRoot: { type: 'string' },
  themeDir: { type: 'string' },
  pluginDir: { type: 'string' },
  extensions: { type: 'string' },
  documentExpressions: {
    oneOf: [{ type: 'string' }, { type: 'object' }],
  },
  locale: { type: 'string', enum: ['en', 'zh'] },
  theme: { type: 'string' },
};

const TOOL_DEFINITIONS: readonly LocalMcpToolDefinition[] = Object.freeze([
  {
    name: 'reactivemd_capabilities',
    description: 'Return the active ReactiveMD capability manifest, optionally filtered by component name, function name, category, or summaryOnly.',
    inputSchema: {
      type: 'object',
      properties: {
        ...PROJECT_SCHEMA_PROPERTIES,
        includeExamples: { type: 'boolean' },
        includeDiagnostics: { type: 'boolean' },
        componentName: { type: 'string' },
        functionName: { type: 'string' },
        category: { type: 'string' },
        summaryOnly: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'reactivemd_check_document',
    description: 'Compile and validate a .reactive.md document (source or filePath), returning diagnostics with optional quick fixes and symbols.',
    inputSchema: {
      type: 'object',
      properties: {
        ...PROJECT_SCHEMA_PROPERTIES,
        source: { type: 'string' },
        filePath: { type: 'string' },
        sourcePhase: { type: 'string', enum: ['streaming', 'final'] },
        strict: { type: 'boolean' },
        revision: { oneOf: [{ type: 'string' }, { type: 'number' }] },
        includeQuickFixes: { type: 'boolean' },
        includeSymbols: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'reactivemd_evaluate_document',
    description: 'Strictly compile a .reactive.md document and evaluate expressions/templates across a single state or ordered multi-step parameter sequence.',
    inputSchema: {
      type: 'object',
      properties: {
        ...PROJECT_SCHEMA_PROPERTIES,
        source: { type: 'string' },
        filePath: { type: 'string' },
        revision: { oneOf: [{ type: 'string' }, { type: 'number' }] },
        parameters: { type: 'object' },
        externalValues: { type: 'object' },
        expressions: { type: 'array', items: { type: 'string' } },
        templates: { type: 'array', items: { type: 'string' } },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              parameters: { type: 'object' },
              externalValues: { type: 'object' },
              expressions: { type: 'array', items: { type: 'string' } },
              templates: { type: 'array', items: { type: 'string' } },
            },
            required: ['expressions'],
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'reactivemd_preflight_export',
    description: 'Preflight a document for static, offline, or SSR export, optionally checking state baselines, relative raster images, and PDF support.',
    inputSchema: {
      type: 'object',
      properties: {
        ...PROJECT_SCHEMA_PROPERTIES,
        source: { type: 'string' },
        filePath: { type: 'string' },
        target: { type: 'string', enum: ['static', 'offline', 'ssr'] },
        revision: { oneOf: [{ type: 'string' }, { type: 'number' }] },
        parameters: { type: 'object' },
        stateFile: { oneOf: [{ type: 'string' }, { type: 'object' }] },
        checkPdfSupport: { type: 'boolean' },
        assetRoot: { type: 'string' },
        requiredResources: { type: 'array', items: { type: 'string' } },
      },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'reactivemd_import_dataset',
    description: 'Convert bounded CSV or JSON data into editable ReactiveMD dataset and data-table source, then compile it strictly.',
    inputSchema: {
      type: 'object',
      properties: {
        ...PROJECT_SCHEMA_PROPERTIES,
        content: { type: 'string' },
        filePath: { type: 'string' },
        format: { type: 'string', enum: ['csv', 'json'] },
        name: { type: 'string' },
        key: { type: 'string' },
        types: { type: 'array', items: { type: 'string', enum: ['string', 'number', 'boolean'] } },
      },
      required: ['format'],
      additionalProperties: false,
    },
  },
  {
    name: 'reactivemd_apply_edits',
    description: 'Apply explicit non-overlapping text edits or a diagnostic quick fix guarded by expectedSourceDigest, and re-check strictly.',
    inputSchema: {
      type: 'object',
      properties: {
        ...PROJECT_SCHEMA_PROPERTIES,
        source: { type: 'string' },
        filePath: { type: 'string' },
        write: { type: 'boolean' },
        expectedSourceDigest: { type: 'string' },
        expectedRevision: { oneOf: [{ type: 'string' }, { type: 'number' }] },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              start: { type: 'integer', minimum: 0 },
              end: { type: 'integer', minimum: 0 },
              text: { type: 'string' },
            },
            required: ['start', 'end', 'text'],
            additionalProperties: false,
          },
        },
        applyQuickFix: {
          type: 'object',
          properties: {
            diagnosticIndex: { type: 'integer', minimum: 0 },
            diagnosticCode: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
      required: ['expectedSourceDigest'],
      additionalProperties: false,
    },
  },
]);

const RESOURCE_DEFINITIONS: readonly LocalMcpResourceDefinition[] = Object.freeze([
  {
    uri: CAPABILITIES_RESOURCE_URI,
    name: 'capability-manifest',
    description: 'Active ReactiveMD capability manifest (reactive-md-capabilities/v1).',
    mimeType: 'application/json',
  },
]);

function jsonRpcResult(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested === 'string' && (LOCAL_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
    return requested;
  }
  return LOCAL_MCP_PROTOCOL_VERSIONS[0];
}

function toolResultPayload(data: unknown, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * Create an in-process MCP JSON-RPC 2.0 server backed by `createLocalAgentToolkit`.
 */
export function createLocalMcpServer(options: LocalMcpServerOptions = {}): LocalMcpServer {
  const serverName = options.name ?? 'reactive-md';
  const serverVersion = options.version ?? LOCAL_ENGINE_VERSION;
  const toolkit = createLocalAgentToolkit(options);

  const invokeTool = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    switch (name) {
      case 'reactivemd_capabilities':
        return toolkit.capabilities(args as unknown as LocalAgentCapabilitiesInput);
      case 'reactivemd_check_document':
        return toolkit.checkDocument(args as unknown as LocalAgentCheckInput);
      case 'reactivemd_evaluate_document':
        return toolkit.evaluateDocument(args as unknown as LocalAgentEvaluateInput);
      case 'reactivemd_preflight_export':
        return toolkit.preflightExport(args as unknown as LocalAgentPreflightExportInput);
      case 'reactivemd_import_dataset':
        return toolkit.importDataset(args as unknown as LocalAgentImportDatasetInput);
      case 'reactivemd_apply_edits':
        return toolkit.applyEdits(args as unknown as LocalAgentApplyEditsInput);
      default:
        return undefined;
    }
  };

  const handleMessage = async (rawMessage: string | JsonRpcRequest): Promise<JsonRpcResponse | null> => {
    let parsed: unknown = rawMessage;
    if (typeof rawMessage === 'string') {
      try {
        parsed = JSON.parse(rawMessage);
      } catch (error) {
        return jsonRpcError(null, JSON_RPC_ERRORS.PARSE_ERROR, `Invalid JSON: ${errorMessage(error)}`);
      }
    }

    if (!isPlainObject(parsed) || parsed.jsonrpc !== '2.0' || typeof parsed.method !== 'string') {
      const id = isPlainObject(parsed) && (typeof parsed.id === 'string' || typeof parsed.id === 'number' || parsed.id === null)
        ? parsed.id
        : null;
      return jsonRpcError(id, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid JSON-RPC 2.0 request.');
    }

    const hasId = Object.hasOwn(parsed, 'id') && parsed.id !== undefined;
    const id = hasId && (typeof parsed.id === 'string' || typeof parsed.id === 'number' || parsed.id === null)
      ? parsed.id
      : null;
    const method = parsed.method;
    const params = parsed.params === undefined ? {} : parsed.params;

    // Notifications produce no response.
    if (!hasId) {
      return null;
    }

    if (!isPlainObject(params)) {
      return jsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'JSON-RPC params must be an object.');
    }

    try {
      switch (method) {
        case 'initialize':
          return jsonRpcResult(id, {
            protocolVersion: negotiateProtocolVersion(params.protocolVersion),
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: {
              name: serverName,
              version: serverVersion,
            },
          });

        case 'ping':
          return jsonRpcResult(id, {});

        case 'tools/list':
          return jsonRpcResult(id, { tools: TOOL_DEFINITIONS });

        case 'tools/call': {
          const toolName = params.name;
          if (typeof toolName !== 'string' || !toolName) {
            return jsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'tools/call requires a non-empty tool "name".');
          }
          if (!TOOL_DEFINITIONS.some((tool) => tool.name === toolName)) {
            return jsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown tool "${toolName}".`);
          }
          const toolArgs = params.arguments === undefined ? {} : params.arguments;
          if (!isPlainObject(toolArgs)) {
            return jsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'Tool "arguments" must be an object.');
          }
          try {
            const output = await invokeTool(toolName, toolArgs);
            return jsonRpcResult(id, toolResultPayload(output, false));
          } catch (error) {
            return jsonRpcResult(id, toolResultPayload({ ok: false, error: errorMessage(error) }, true));
          }
        }

        case 'resources/list':
          return jsonRpcResult(id, { resources: RESOURCE_DEFINITIONS });

        case 'resources/read': {
          const uri = params.uri;
          if (uri !== CAPABILITIES_RESOURCE_URI) {
            return jsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown resource URI "${String(uri)}".`);
          }
          const result = await toolkit.capabilities({});
          return jsonRpcResult(id, {
            contents: [{
              uri: CAPABILITIES_RESOURCE_URI,
              mimeType: 'application/json',
              text: JSON.stringify(result.manifest ?? result, null, 2),
            }],
          });
        }

        default:
          return jsonRpcError(id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: "${method}".`);
      }
    } catch (error) {
      return jsonRpcError(id, JSON_RPC_ERRORS.INTERNAL_ERROR, errorMessage(error));
    }
  };

  return {
    format: LOCAL_MCP_SERVER_FORMAT,
    toolkit,
    tools: TOOL_DEFINITIONS,
    resources: RESOURCE_DEFINITIONS,
    handleMessage,
  };
}

/**
 * Start an MCP JSON-RPC 2.0 server over stdio supporting both
 * newline-delimited JSON and `Content-Length` framed messages.
 */
export function startLocalMcpStdioServer(options: LocalMcpStdioServerOptions = {}): LocalMcpStdioServer {
  const stdin: NodeJS.ReadableStream = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const server = createLocalMcpServer(options);

  let buffer: Buffer = Buffer.alloc(0);
  let closedFlag = false;
  let inputEnded = false;
  let pending: Promise<void> = Promise.resolve();
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const sendResponse = (response: JsonRpcResponse) => {
    if (closedFlag) return;
    stdout.write(`${JSON.stringify(response)}\n`);
  };

  const enqueue = (raw: string) => {
    pending = pending
      .then(async () => {
        const response = await server.handleMessage(raw);
        if (response !== null) sendResponse(response);
      })
      .catch((error) => {
        options.stderr?.write(`reactive-md mcp error: ${errorMessage(error)}\n`);
      });
  };

  const drainBuffer = () => {
    while (buffer.length > 0) {
      // Skip leading CR/LF whitespace between newline-delimited frames.
      let start = 0;
      while (start < buffer.length && (buffer[start] === 0x0d || buffer[start] === 0x0a)) {
        start += 1;
      }
      if (start > 0) buffer = buffer.subarray(start);
      if (buffer.length === 0) return;

      const headerText = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii');
      if (/^content-length:/i.test(headerText)) {
        const sepIndex = buffer.indexOf('\r\n\r\n');
        const sepLen = sepIndex >= 0 ? 4 : 2;
        const headerEnd = sepIndex >= 0 ? sepIndex : buffer.indexOf('\n\n');
        if (headerEnd < 0) return;
        const headers = buffer.subarray(0, headerEnd).toString('ascii');
        const match = /content-length:\s*(\d+)/i.exec(headers);
        if (!match) {
          buffer = buffer.subarray(headerEnd + sepLen);
          sendResponse(jsonRpcError(null, JSON_RPC_ERRORS.PARSE_ERROR, 'Invalid Content-Length header.'));
          continue;
        }
        const length = Number.parseInt(match[1], 10);
        const messageStart = headerEnd + sepLen;
        if (buffer.length < messageStart + length) return;
        const body = buffer.subarray(messageStart, messageStart + length).toString('utf8');
        buffer = buffer.subarray(messageStart + length);
        enqueue(body);
        continue;
      }

      const newlineIndex = buffer.indexOf(0x0a);
      if (newlineIndex < 0) return;
      const line = buffer.subarray(0, newlineIndex).toString('utf8').replace(/\r$/, '');
      buffer = buffer.subarray(newlineIndex + 1);
      if (line.trim().length > 0) enqueue(line);
    }
  };

  const detachInput = () => {
    if (inputEnded) return;
    inputEnded = true;
    stdin.off('data', onData);
    stdin.off('end', onEnd);
    stdin.off('error', onError);
  };

  const finish = (forceClose = false) => {
    detachInput();
    if (forceClose) closedFlag = true;
    void pending.finally(() => {
      closedFlag = true;
      resolveClosed();
    });
  };

  const onData = (chunk: Buffer | string) => {
    const incoming = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    buffer = buffer.length === 0 ? incoming : Buffer.concat([buffer, incoming]);
    drainBuffer();
  };

  const onEnd = () => {
    // Process any trailing newline-less JSON line before closing.
    const trailing = buffer.toString('utf8').trim();
    buffer = Buffer.alloc(0);
    if (trailing.length > 0) enqueue(trailing);
    finish(false);
  };

  const onError = (error: unknown) => {
    options.stderr?.write(`reactive-md mcp stdin error: ${errorMessage(error)}\n`);
    finish(true);
  };

  stdin.on('data', onData);
  stdin.on('end', onEnd);
  stdin.on('error', onError);
  if (typeof (stdin as NodeJS.ReadableStream & { resume?: () => void }).resume === 'function') {
    (stdin as NodeJS.ReadableStream & { resume?: () => void }).resume?.();
  }

  return {
    server,
    closed,
    close: () => finish(true),
  };
}
