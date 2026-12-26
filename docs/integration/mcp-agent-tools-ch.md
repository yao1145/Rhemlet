# Agent 工具与 MCP 服务

**中文** · [English](mcp-agent-tools-en.md)

`reactive-md/mcp` 提供仅限 Node 使用的 Agent 工具集和零运行时依赖的 stdio MCP JSON-RPC 2.0 服务。Node 工具构建在独立的 Node 构建配置中，浏览器、核心与 lite 产物均不包含该模块。

## 编程工具集

调用 `createLocalAgentToolkit(defaults?)` 可在 Node 宿主、扩展或脚本中使用六个确定性工具。所有返回值均使用格式 `reactive-md-agent-tools/v1` 并保持 JSON 安全。

| 方法 | 用途 |
| --- | --- |
| `capabilities(input?)` | 封装 `createLocalCapabilityManifest`，支持 `componentName`、`functionName`、`category` 与 `summaryOnly` 过滤。 |
| `checkDocument(input)` | 在 `final`（默认严格模式）或 `streaming` 阶段检查 `source` 或 `filePath`，可选附带 `quickFix` 与 `symbols`。 |
| `evaluateDocument(input)` | 严格编译文档，在自动销毁的 `LocalRuntime` 上执行单步或累积 `steps`，并完整序列化表格与记录的 schema。 |
| `preflightExport(input)` | 对 `static`、`offline` 或 `ssr` 运行 `createLocalExportPlan`，校验状态基线、相对路径位图资源，并按需探测 PDF 支持。 |
| `importDataset(input)` | 通过 `importLocalDataset` 转换 CSV 或 JSON，并对生成的源码执行严格编译。 |
| `applyEdits(input)` | 在 `expectedSourceDigest` 校验通过后应用不重叠文本编辑或诊断快速修复，并重新严格检查。 |

```ts
import { createLocalAgentToolkit } from 'reactive-md/mcp';

const toolkit = createLocalAgentToolkit({ preset: 'default', locale: 'zh' });
const evalResult = await toolkit.evaluateDocument({
  filePath: 'examples/local/structured-samples.reactive.md',
  steps: [
    { label: 't20', parameters: { threshold: 20 }, expressions: ['kept', 'average(values)'] },
    { label: 't31', parameters: { threshold: 31 }, expressions: ['kept', 'average(values)'] },
  ],
});
```

过滤后的 `LocalTable` 序列化为 `{ kind: 'table', columns, rows }`，即使 `rows` 为空也保留列名和列类型。`LocalRecord` 序列化为 `{ kind: 'record', fields }`，保留有序的 `{ name, type, value }` 条目。

## 摘要保护编辑

`applyEdits` 要求传入 `expectedSourceDigest`。当前源码摘要不一致时，返回 `{ ok: false, reason: 'stale-revision', expectedSourceDigest, actualSourceDigest }`。文件输入默认只读，仅在显式设置 `write: true` 且摘要匹配时写入磁盘。

## MCP 服务

`createLocalMcpServer(options?)` 处理 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`、`resources/list` 与 `resources/read`，格式为 `reactive-md-mcp/v1`。支持的协议版本为 `2025-03-26` 与 `2024-11-05`。服务暴露对应工具集的六个工具，以及一个资源 `reactivemd://capabilities/manifest`。

| MCP 工具 | 工具集方法 |
| --- | --- |
| `reactivemd_capabilities` | `capabilities` |
| `reactivemd_check_document` | `checkDocument` |
| `reactivemd_evaluate_document` | `evaluateDocument` |
| `reactivemd_preflight_export` | `preflightExport` |
| `reactivemd_import_dataset` | `importDataset` |
| `reactivemd_apply_edits` | `applyEdits` |

`startLocalMcpStdioServer(options?)` 在标准输入上同时支持按行分隔的 JSON-RPC 与 `Content-Length` 分帧消息，并在标准输出上写入按行分隔的 JSON-RPC 响应。

## CLI 命令

```sh
reactive-md mcp --preset default --locale zh
```

CLI 支持 `--preset`、`--project-root`、`--theme-dir`、`--plugin-dir`、`--extensions`、`--document-expressions`、`--locale`、`--theme` 与 `--help`。命令保留原始 stdout 专门输出 JSON-RPC 响应，并将其他 `process.stdout.write` 输出重定向至 stderr。

## 相关文档

- [公开接口参考](../reference/public-api-ch.md)
- [作者工具](author-tools-ch.md)
- [分享与静态导出](shareable-export-ch.md)
