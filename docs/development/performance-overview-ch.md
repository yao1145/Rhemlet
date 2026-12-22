# 性能测试总览

**中文** · [English](performance-overview-en.md)

本文记录 ReactiveMD 当前的性能基线，重点展示 2026-12-22 在统一 Linux 服务器上测得的最新完整矩阵，包括跨装配浏览器冷启动、三份真实超长文档（Compiler V3）、45 项编译压力场景、24 种块编辑、Worker 传输、运行时更新与持续编辑内存。历史 Windows 轮次的原始摘要保留在 `benchmarks/` 目录中，文末仅保留演进脉络。

## 本机对比

README 中的结果来自 2026-12-22 在 Windows x64、Intel Core Ultra 5 125H、Node.js 22.19.0 环境中对 npm 发行包的实测。后文的 Linux 基准采用独立的测试环境和方法。

### 全文处理

Node.js 在模块加载和初始化完成后，使用各工具的默认配置同步调用。下表列出 50 次测量的 P50 / P95，单位为毫秒。各工具处理相同输入，输出结构不同。计时不含 DOM 渲染。

| AST 与组件编译 | 输出 | 长篇小说 | 课程笔记 |
| --- | --- | ---: | ---: |
| ReactiveMD 0.12.1 · `compileLocal` | 交互文档 | 4.79 / 8.32 | 20.61 / 30.73 |
| remark-parse 11.0.0 · unified 11.0.5 `parse` | mdast 语法树 | 80.41 / 108.03 | 124.90 / 168.16 |
| @mdx-js/mdx 3.1.1 · `compileSync` | JavaScript 模块源码 | 88.36 / 122.85 | 语法不兼容 |

MDX 在课程笔记首个测试版本的第 3684 行、第 158 列报语法错误，测试保留了原始输入。MDX 计时包含将编译结果转换为字符串的耗时，未执行生成的模块。

| Markdown 转 HTML 参考基线 | 输出 | 长篇小说 | 课程笔记 |
| --- | --- | ---: | ---: |
| markdown-it 15.2.0 · `render` | HTML 字符串 | 5.15 / 11.02 | 14.29 / 18.93 |
| Marked 18.4.4 · `parse` | HTML 字符串 | 8.77 / 13.53 | 22.16 / 29.61 |

### 单字符连续编辑

在长度为 273,631 个 UTF-16 代码单元的小说中，每次替换偏移量 136815 处的一个字符。增量路径复用已有编译会话，其他路径逐次处理全文。总耗时是每种工具在 Node.js 中 50 次调用的耗时之和，不含构造输入和等待时间。

| AST 与组件编译 | 总计（ms） | 单次 P50（ms） | 单次 P95（ms） |
| --- | ---: | ---: | ---: |
| ReactiveMD · 增量编译 | 56.77 | 1.08 | 1.47 |
| ReactiveMD · 完整编译 | 256.18 | 4.71 | 8.51 |
| remark-parse | 4,551.42 | 89.79 | 118.58 |
| @mdx-js/mdx | 4,927.42 | 94.10 | 126.85 |

| HTML 字符串输出基线 | 总计（ms） | 单次 P50（ms） | 单次 P95（ms） |
| --- | ---: | ---: | ---: |
| markdown-it | 351.84 | 6.98 | 10.83 |
| Marked | 487.60 | 9.30 | 13.52 |

### 浏览器帧间隔

同机无头 Edge 135，每条路径预热 10 次后测量 50 次编辑。独立调度测试在 requestAnimationFrame 回调中发起一次编辑，等结果和下一帧都到达后再继续。帧间隔使用相邻两次回调的时间戳之差，结果延迟使用从调用到返回的实际耗时，Worker 路径包含消息传输。此组测试不含编辑器控件和预览渲染。

| 执行路径 | 结果延迟 P95（ms） | 帧间隔 P95（ms） |
| --- | ---: | ---: |
| ReactiveMD · 主线程增量编译 | 1.3 | 16.8 |
| ReactiveMD · LocalCompileScheduler，Worker，零调度延时 | 3.3 | 16.8 |
| ReactiveMD · 主线程完整编译 | 5.5 | 16.8 |
| remark-parse · 主线程 | 38.0 | 33.4 |
| HTML 基线 · markdown-it 主线程 | 5.1 | 16.8 |
| HTML 基线 · Marked 主线程 | 8.7 | 16.8 |

[React 编辑测试页](https://github.com/yao1145/ReactiveMD/blob/a75a02899a56e9b5f8fb6c367233fc86675e6547/scripts/fixtures/editing-pipeline/browser.tsx)包含受控文本框、20 ms 调度延时、Worker、React 预览、性能分析与消息采集。视口为 1440 × 1000。每次用 `setRangeText` 替换一个字符并派发输入事件，派发后等待 100 ms。首末两次输入的开始时间相隔 9.52 秒。91 个连续帧间隔的 P95 为 **216.7 ms**，从输入处理函数到下一次帧回调的 P95 为 **198.2 ms**。调度器只交付了一次最终结果，内容与最后一次输入一致。一次更新无法估算逐次预览延迟 P95。该结果覆盖整个测试页，无法据此确定各组件的耗时，也不能推断 CodeMirror 编辑器的帧率。

### 多组件版本对比

**多组件文档**　三个版本使用同一份长度为 49,840 个 UTF-16 代码单元的原文，并加入修订标记。完整编译每次将新源码传给 `compileLocal`。增量编辑为每个版本单独创建一个 `createLocalCompileSession()` 会话，先编译原文，随后只修改修订标记中的编号。

| 版本 | 完整编译 P50 / P95（ms） | 增量编辑 P50 / P95（ms） |
| --- | ---: | ---: |
| 0.11.0 | 55.37 / 77.85 | 1.55 / 3.31 |
| 0.11.3 | 12.06 / 20.60 | 1.54 / 6.32 |
| 0.12.1 | 10.39 / 19.08 | 1.29 / 2.92 |

**Node.js 采样方法**　原文与[基准文件中的 SHA-256](../../benchmarks/performance-real-long-docs-2026-12-22.json) 一致。全文测试在长篇小说、课程笔记和多组件文档的 UTF-16 偏移量 136906、84018、24972 处分别插入 `\n\nRevision NN.`，编号从 00 递增至 59。单字符测试依次替换为 U+4E00 至 U+4E3B。各工具串行运行，每轮轮换起始工具，每完成一轮完整轮换后反转顺序。多组件版本对比在独立进程中预热 12 次后测量 48 次。其他 Node.js 测试预热 10 次后测量 50 次，MDX 还对两份全文输入各做一次兼容性检查。分位数采用最近秩法。测试检查输出非空，并核对 RMD 编译结果中的源码与当前输入一致且无诊断。

## 一、测量环境与口径

自 2026-12-20 起，性能矩阵固定在同一台独立 Linux 服务器 `rocky` 上串行运行，避免开发机后台进程造成的波动。

- **测试环境**：Rocky Linux x64，Intel Xeon Processor (Skylake, IBRS)，4 vCPU，3.6 GiB RAM，Node v22.23.5，无头 Chromium 156.0.8078.4，视口 1440×1000。
- **被测版本**：`reactive-md 0.12.0`（提交 `624f716`），在 2026-12-20 基线之上加入 Compiler V3 HTML Islands 生成与 React 渲染、代码与公式高亮延迟、初始样式与渐进渲染精简以及 Worker 传输优化。
- **精简摘要**：[跨装配冷启动](../../benchmarks/performance-assemblies-2026-12-22.json)、[真实超长文档 V3](../../benchmarks/performance-real-long-docs-2026-12-22.json)、[10 阶段完整矩阵](../../benchmarks/performance-overview-2026-12-22.json)。
- **统计口径**：Node 压力场景使用独立子进程（1 GiB 老生代上限）；通常预热 3 次、测量 15 次，浏览器 Worker 为 2 次预热、5 次测量，跨装配冷启动为 1 次预热、9 次交错新上下文，真实长文档为 1 次预热、7 次新上下文。P95 使用最近秩。默认 `compileLocal(source)` 对重复源码复用默认装配快照并返回独立普通数据副本，因此编译压力表的“首次 ms”为新进程冷编译，“稳态中位”反映重复编译路径；带 `-raised` 的场景传入显式预算，每次重新编译。RSS 为进程峰值高水位，GC 后堆为保留量。该服务器单核吞吐低于此前 Windows 开发机，不与历史 Windows 绝对毫秒数直接混比。

## 二、跨装配浏览器冷启动

库侧独立打包体积（`npm run test:lite-size`，React 外部化，Vite 压缩）：`reactive-md/lite` 为 **264.44 KiB** gzip、`reactive-md/lite/compiler` 为 **201.04 KiB** gzip、`reactive-md/react/minimal` 为 **520.29 KiB** gzip。

下表为五种完整应用级 Vite 生产构建（包含应用侧 React/ReactDOM）在全新浏览器上下文中的冷启动与首次交互中位数（60 节文章，9 轮交错采样；`lite-empty` 使用不含组件标签的纯正文表达式文档，其余四组使用同一份含 `<panel>` / `<slider>` / `<number>` / `<toggle>`、GFM 表格、KaTeX 公式与代码块的文档）：

| 装配 | 初始 JS gzip (KiB) | 初始 CSS gzip (KiB) | 路由 | 模块就绪 P50 (ms) | 编译+挂载 P50 (ms) | 首屏挂载 P50 / P95 (ms) | 双帧 P50 / P95 (ms) | 首次交互 P50 (ms) |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| `lite-empty` | 330.90 | 285.05 | `js` | 220.8 | 175.6 | 394.3 / 439.9 | 402.8 / 453.5 | — |
| `lite-minimal-js` | 587.83 | 285.05 | `js` | 396.6 | 327.4 | 711.9 / 781.4 | 788.5 / 856.6 | 37.2 |
| `lite-minimal-v3`（无 `html`） | 664.22 | 285.05 | `rust-blocks` | 395.5 | 364.8 | 764.6 / 911.0 | 828.8 / 998.9 | 35.8 |
| `standard-minimal` | 586.58 | 285.05 | `js` | 393.4 | 347.2 | 733.8 / 817.6 | 796.5 / 903.5 | 41.2 |
| `standard-default` | 807.18 | 292.17 | `auto` | 488.0 | 343.2 | 837.1 / 965.7 | 914.0 / 1063.8 | 35.9 |

`standard-minimal` 与手装同能力的 `lite-minimal-js` 体积和端到端时长持平，相比 `standard-default` 减少 **220.6 KiB gzip** 初始 JS，冷启动双帧缩短 **117.5 ms（-12.9%）**。`lite-minimal-v3` 在不装 `html`（`parse5`）插件的前提下稳定命中 `rust-blocks`。

## 三、真实超长文档（Compiler V3）

针对 `test_docs/` 下三份实际超长文档，固定 `backend: 'v3'`，分别在独立 Node 进程与生产 Vite 浏览器上下文（开启 `progressive` 渐进挂载）中测量 7 个样本：

| 文档 | 体积 / UTF-16 字符 | Node 冷编译 / 会话首编 (ms) | Node 稳态编辑 P50 / P95 (ms) | 路由 / 编辑路由 | Node 峰值 RSS (MiB) | 浏览器首屏 DOM P50 (ms) | 浏览器完整 DOM P50 / P95 (ms) | 浏览器双帧 P50 / P95 (ms) | 首次交互 P50 (ms) |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| `Long doc.reactive.md` | 803 KB / 273,631 | 35.2 / 25.8 | 3.3 / 3.9 | `rust-blocks` / `shared-edit` | 189.7 | 114.0 | 186.7 / 205.1 | 198.8 / 218.3 | — |
| `Long md.reactive.md` | 238 KB / 164,774 | 100.6 / 191.6 | 24.3 / 42.0 | `rust-blocks` / `presentation` | 214.5 | 125.1 | 269.3 / 290.8 | 304.2 / 334.1 | — |
| `Multi conponents.reactive.md` | 108 KB / 49,840 | 186.0 / 89.8 | 3.5 / 6.1 | `rust-blocks` / `presentation` | 193.0 | 280.3 | 543.8 / 646.2 | 705.1 / 826.3 | 31.1 |

## 四、全量编译与极限输入（45 场景）

调用公开 `compileLocal()`（默认节点预算 10,000，带 `-raised` 场景为 250,000）：

| 场景 ID | 字符 | 结果 / 节点数 | 首次 ms | 稳态中位 / P95 ms | 首次峰值 RSS MiB |
| --- | ---: | --- | ---: | ---: | ---: |
| plain-10000 | 10000 | 成功 / 2 | 14.82 | 0.02 / 0.07 | 76.28 |
| plain-100000 | 100000 | 成功 / 2 | 16.49 | 0.02 / 0.05 | 73.45 |
| plain-500000 | 500000 | 成功 / 2 | 40.55 | 0.06 / 0.27 | 81.44 |
| plain-1000000 | 1000000 | 成功 / 2 | 36.52 | 0.03 / 0.07 | 81.43 |
| plain-1000001 | 1000001 | local.budget.document | 11.10 | 0.34 / 0.93 | 74.74 |
| article-10 | 1598 | 成功 / 161 | 40.34 | 0.55 / 0.79 | 75.76 |
| article-100 | 15550 | 成功 / 1601 | 72.09 | 2.24 / 4.10 | 76.90 |
| article-600 | 94050 | 成功 / 9601 | 177.34 | 17.79 / 23.33 | 97.68 |
| article-2000 | 315852 | local.budget.nodes | 262.48 | 106.04 / 137.47 | 116.09 |
| article-2000-raised | 315852 | 成功 / 32001 | 408.59 | 166.21 / 216.70 | 120.32 |
| controls-1000 | 68779 | 成功 / 1000 | 47.69 | 6.49 / 10.88 | 83.46 |
| controls-5000 | 352779 | 成功 / 5000 | 698.10 | 42.77 / 94.58 | 127.42 |
| controls-10000 | 707779 | 成功 / 10000 | 1111.71 | 100.11 / 135.40 | 159.35 |
| controls-10001 | 707852 | local.budget.nodes | 165.86 | 88.11 / 106.17 | 95.45 |
| controls-12000 | 853779 | local.budget.nodes | 189.37 | 90.64 / 105.45 | 97.92 |
| controls-10000-raised | 707779 | 成功 / 10000 | 1050.40 | 682.55 / 853.38 | 145.96 |
| controls-12000-raised | 853779 | 成功 / 12000 | 1211.06 | 872.93 / 964.71 | 163.13 |
| shared-controls-5000 | 270000 | 成功 / 5000 | 479.01 | 16.63 / 25.32 | 118.84 |
| conflicting-controls-5000 | 329999 | local.initial.duplicate-peers | 356.54 | 175.69 / 211.71 | 116.89 |
| expressions-1000 | 21960 | 成功 / 4001 | 46.64 | 5.48 / 13.34 | 79.05 |
| expressions-5000 | 113960 | local.budget.nodes | 136.01 | 36.29 / 50.79 | 95.03 |
| expressions-5000-raised | 113960 | 成功 / 20001 | 333.52 | 145.88 / 197.23 | 115.67 |
| paragraphs-1000 | 6000 | 成功 / 2000 | 27.22 | 2.58 / 4.55 | 78.20 |
| paragraphs-5000 | 30000 | 成功 / 10000 | 83.44 | 14.82 / 28.48 | 84.23 |
| paragraphs-10000 | 60000 | local.budget.nodes | 69.68 | 17.88 / 37.85 | 89.64 |
| paragraphs-20000 | 120000 | local.budget.nodes | 98.30 | 24.30 / 40.95 | 89.23 |
| paragraphs-100000 | 600000 | local.budget.nodes | 105.94 | 26.26 / 45.61 | 89.90 |
| paragraphs-100000-raised | 600000 | 成功 / 200000 | 1224.77 | 901.73 / 1083.88 | 240.34 |
| formatted-paragraphs-5000 | 285000 | local.budget.nodes | 174.99 | 67.68 / 96.50 | 104.31 |
| formatted-paragraphs-5000-raised | 285000 | 成功 / 40000 | 201.15 | 117.60 / 153.25 | 109.71 |
| containers-50 | 956 | 成功 / 52 | 32.47 | 0.32 / 0.35 | 74.23 |
| containers-100 | 1906 | 成功 / 102 | 42.62 | 0.52 / 0.74 | 75.14 |
| containers-101 | 1925 | local.budget.nesting | 137.58 | 35.12 / 48.53 | 83.40 |
| containers-1000 | 19006 | local.budget.nesting | 594.70 | 334.27 / 397.26 | 112.25 |
| unclosed-1000 | 9004 | local.budget.nesting | 320.01 | 187.42 / 218.38 | 91.09 |
| markdown-depth-100 | 204 | 成功 / 102 | 58.77 | 0.30 / 0.54 | 76.40 |
| markdown-depth-500 | 1004 | 成功 / 502 | 96.33 | 1.13 / 1.47 | 84.30 |
| markdown-depth-1000 | 2004 | 成功 / 1002 | 152.12 | 1.70 / 10.04 | 87.43 |
| markdown-depth-1500 | 3004 | local.budget.markdown-depth | 96.63 | 13.16 / 20.45 | 83.86 |
| markdown-depth-2000 | 4004 | local.budget.markdown-depth | 95.62 | 16.78 / 25.63 | 85.21 |
| markdown-depth-5000 | 10004 | local.budget.markdown-depth | 183.60 | 31.32 / 51.03 | 96.20 |
| math-1000 | 16000 | 成功 / 2000 | 76.19 | 2.76 / 12.40 | 81.65 |
| table-1000 | 28910 | 成功 / 5008 | 137.70 | 7.05 / 15.22 | 88.55 |
| computed-chain-1000 | 45839 | 成功 / 3 | 194.79 | 2.85 / 4.63 | 89.11 |
| computed-chain-5000 | 237839 | 成功 / 3 | 602.49 | 12.02 / 16.91 | 121.71 |

## 五、长文增量编辑与解析管线

### 不同块类型的长文编辑（24 场景）

目标块置于 1,000 个普通段落中部，独立进程、完整与会话交替测量（含公开独立快照构造）：

| 目标块 | 单块完整 ms | 长文完整 ms | 会话中位 / P95 ms | 最终模式 | 复用块 |
| --- | ---: | ---: | ---: | --- | ---: |
| 普通段落，约 512 字符 | 0.46 | 6.48 | 3.92 / 5.22 | incremental | 1998 |
| 普通段落，约 8 Ki 字符 | 0.68 | 5.67 | 4.03 / 9.79 | incremental | 1998 |
| 格式段落，约 512 字符 | 2.79 | 7.77 | 12.18 / 21.59 | incremental | 1998 |
| 二级标题，约 80 字符 | 0.70 | 6.68 | 3.53 / 13.55 | incremental | 2000 |
| 无序列表，20 项 | 1.46 | 7.85 | 4.42 / 16.37 | incremental | 1998 |
| 无序列表，100 项 | 3.55 | 10.83 | 12.18 / 24.98 | incremental | 1998 |
| 有序列表，20 项 | 1.47 | 9.01 | 5.06 / 12.34 | incremental | 1998 |
| Markdown 表格，20×4 | 1.65 | 9.84 | 13.56 / 34.67 | incremental | 2000 |
| Markdown 表格，100×4 | 5.74 | 9.07 | 13.19 / 47.13 | incremental | 2000 |
| Markdown 表格，200×4 | 5.93 | 11.29 | 17.03 / 34.01 | incremental | 2000 |
| 块引用，10 段 | 6.29 | 11.88 | 10.85 / 20.22 | incremental | 1000 |
| 围栏代码，60 行 | 0.65 | 8.59 | 5.08 / 18.40 | incremental | 1998 |
| 围栏代码，300 行 | 0.65 | 7.98 | 4.85 / 16.70 | incremental | 1998 |
| 缩进代码，60 行 | 0.47 | 8.01 | 17.84 / 30.79 | full | 0 |
| 显示公式，20 项 | 6.97 | 10.08 | 9.69 / 23.00 | incremental | 1998 |
| 显示公式，80 项 | 19.16 | 9.00 | 10.22 / 40.82 | incremental | 1998 |
| 表达式段落，20 个插值 | 2.69 | 10.70 | 13.00 / 21.17 | incremental | 2000 |
| 滑块初值修改 | 0.74 | 8.47 | 10.49 / 22.67 | incremental | 1998 |
| Panel 内部，50 段 | 2.31 | 11.43 | 3.63 / 12.13 | incremental | 2000 |
| ReactiveMD 表格，20×4 | 3.17 | 14.51 | 4.72 / 6.58 | incremental | 2000 |
| 柱状图数据，20 行 | 2.45 | 11.48 | 10.76 / 23.98 | incremental | 2000 |
| Plot 公式，1 条曲线 | 2.41 | 11.24 | 11.76 / 37.06 | incremental | 2000 |
| Diagram 节点正文，20 节点 | 1.73 | 8.09 | 13.39 / 24.77 | incremental | 1998 |
| 围栏定界符修改，60 行代码 | 0.41 | 8.02 | 5.15 / 11.42 | incremental | 1998 |

### 完整编译与会话编辑对照

| 文档 | 完整中位 ms | 会话中位 ms | 首次会话 ms | 编译 / 复用块 | 路由 |
| --- | ---: | ---: | ---: | ---: | --- |
| paragraphs-5000 | 25.73 | 16.24 | 149.80 | 1 / 9998 | `presentation` |
| formatted-paragraphs-1000 | 35.29 | 12.37 | 90.20 | 3 / 1996 | `shared-edit` |
| article-600 | 66.56 | 52.54 | 189.92 | 3 / 3598 | `shared-edit` |
| article-2000 | 160.56 | 186.84 | 336.55 | 3 / 11998 | `shared-edit` |

### 混合解析、纯块规模与上下文恢复

| 混合解析场景 | 中位 / P95 ms | 峰值 RSS MiB | 纯块场景 | 中位 / P95 ms | 峰值 RSS MiB |
| --- | ---: | ---: | --- | ---: | ---: |
| ordinary-1000 | 2.62 / 8.01 | 87.50 | bullet-100 | 4.30 / 16.06 | 86.34 |
| mixed-80 | 7.78 / 14.89 | 103.69 | bullet-500 | 10.76 / 25.32 | 112.75 |
| table-1000 | 20.44 / 35.84 | 119.64 | bullet-1500 | 33.76 / 75.01 | 141.55 |
| component-table-500 | 7.27 / 11.36 | 93.18 | table-100 | 4.70 / 13.88 | 87.27 |
| component-dynamic-table-500 | 3.97 / 10.59 | 92.84 | table-500 | 14.34 / 36.96 | 125.44 |
| controls-5000 | 50.11 / 67.42 | 147.04 | table-1000 | 36.65 / 62.67 | 136.36 |
| indented-line-16000 | 0.03 / 0.03 | 78.29 | component-table-100 | 5.86 / 15.16 | 88.52 |
| indented-line-64000 | 0.03 / 0.08 | 77.22 | component-table-500 | 20.38 / 27.88 | 127.33 |
| indented-line-256000 | 0.03 / 0.04 | 81.55 | — | — | — |
| over-budget-list-50000 | 21.68 / 39.99 | 104.58 | — | — | — |

连续 200 次修改组件上下文后再编辑正文：上下文编辑中位 / P95 为 **9.03 / 21.38 ms**（最大重编译 1 块），恢复正文 **6.01 ms**（重编译 1 块、复用 2,002 块）。

## 六、Worker 传输、行级补丁与运行时阶段

### 行级复用与补丁成本（Node Worker handler）

| 场景 | Worker 中位 ms | 编译 ms | 编码 ms | 克隆 ms | 补丁应用 ms | 响应 B | 共享节点 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| list-equal | 28.13 | 17.00 | 10.00 | 0.14 | 3.46 | 907 | 6001 |
| list-shift | 18.98 | 12.00 | 6.00 | 0.89 | 4.26 | 24184 | 3005 |
| table-equal | 13.42 | 6.00 | 6.00 | 0.10 | 1.19 | 890 | 3508 |
| table-shift | 10.59 | 6.00 | 4.00 | 0.45 | 1.56 | 12693 | 1761 |
| dynamic-list-equal | 50.21 | 29.00 | 18.00 | 0.13 | 3.18 | 957 | 8002 |
| dynamic-list-shift | 46.23 | 32.00 | 12.00 | 0.80 | 3.96 | 24283 | 4007 |
| dynamic-table-equal | 18.87 | 10.00 | 6.00 | 0.13 | 1.23 | 951 | 3509 |
| dynamic-table-shift | 19.84 | 13.00 | 5.00 | 0.48 | 1.76 | 12760 | 1762 |
| paragraphs-equal | 0.79 | 0.00 | 0.00 | 0.08 | 0.56 | 887 | 1602 |
| paragraphs-shift | 2.47 | 1.00 | 1.00 | 0.71 | 0.99 | 19269 | 802 |
| list-rewrite | 60.91 | 13.00 | 47.00 | 7.20 | 12.01 | 203342 | 3004 |

### 真实浏览器模块 Worker

| 场景 | Worker 中位 / P95 ms | 往返中位 / P95 ms | 结果 |
| --- | ---: | ---: | --- |
| article-100 | 2.50 / 6.30 | 10.10 / 18.00 | 成功 |
| article-600 | 16.00 / 21.70 | 67.70 / 82.40 | 成功 |
| controls-1000 | 5.00 / 8.70 | 19.00 / 23.40 | 成功 |
| controls-5000 | 40.60 / 59.30 | 127.30 / 137.10 | 成功 |
| controls-10000 | 76.70 / 93.50 | 247.00 / 293.20 | 成功 |
| paragraphs-5000 | 13.60 / 16.20 | 51.70 / 57.00 | 成功 |
| plain-1000000 | 0.70 / 0.80 | 22.50 / 31.90 | 成功 |
| markdown-depth-500 | 0.50 / 0.50 | 2.40 / 3.30 | 成功 |
| markdown-depth-1000 | — | — | `RangeError`（原生 `postMessage` 调用栈上限） |
| markdown-depth-2000 | 9.70 / 12.00 | 10.90 / 12.20 | `local.budget.markdown-depth` |

协议恢复检查（`protocol`）全部通过，覆盖旧 Worker、乱序响应、失效基线、损坏补丁、选项切换、取消准备与并发提交。

### 运行时、公式与可视化更新（Chromium Vite 夹具）

| 阶段 | 中位 ms | P95 ms |
| --- | ---: | ---: |
| compile:interactive-article | 1.9000 | 6.6000 |
| update:runtime-set | 0.0006 | 0.0013 |
| plot:3-curves-200-samples | 0.8750 | 1.2250 |
| render:final | 12.9000 | 22.5000 |
| interaction:update-plot-render | 31.4000 | 49.0000 |
| render:footnote-list | 4.3000 | 6.4000 |
| locality:100-sections | 12.1000 | 19.6000 |
| locality:1-section | 5.2000 | 8.1000 |
| locality:unreferenced | 5.0000 | 10.2000 |
| visuals:10-tables | 37.9000 | 42.7000 |
| visuals:1-table | 7.8000 | 9.4000 |
| visuals:unreferenced | 4.6000 | 8.7000 |
| charts:4-charts | 27.3000 | 33.5000 |
| charts:1-chart | 10.4000 | 15.9000 |
| charts:unreferenced | 3.0000 | 5.1000 |

## 七、持续编辑内存与当前边界

### 持续编辑内存（Node 显式 GC）

| 场景 | 次数 / 规模 | GC 后保留堆 MiB | 释放会话后 MiB | 稳态堆增长 MiB | 墙钟 s |
| --- | --- | ---: | ---: | ---: | ---: |
| longEdit | 500 次 | 16.404 | 13.781 | -0.987 | 13.81 |
| longRows | 500 次 | 14.529 | 12.332 | -1.085 | 6.09 |
| cacheEviction | 260 次 | 22.995 | 13.651 | — | 5.13 |
| rapidDocumentReset | 120 次 | 15.589 | 14.461 | — | 1.30 |
| longText | 1,000,000 字符 | 14.706 | 14.677 | — | 0.39 |
| manyComponents | 5,000 控件 / 352,779 字符 | 32.265 | 14.126 | — | 1.09 |
| deepContainers | 1,000 / 1,001 层 | — | 13.848 | — | 0.47 |

### 当前边界

- **冷启动主导项**：浏览器首屏端到端耗时由模块加载与 React/Layout 主导；`standard-minimal` 相比 `standard-default` 减少 220.6 KiB gzip 初始 JS，冷启动双帧缩短 117.5 ms。
- **超预算拒绝**：前置节点预算早停后，`paragraphs-100000`、`formatted-paragraphs-5000`、`article-2000`、`over-budget-list-50000` 等大输入拒绝均已收敛到 22–106 ms；容器嵌套超限（`containers-1000`）仍需线性扫描完整标签栈。
- **超大文章增量窗口**：`article-2000`（315K 字符）的 3 块 `shared-edit` 增量编辑（186.84 ms）略慢于 fresh 完整编译（160.56 ms）；普通段落追加走 1 块 `presentation` 路由（`paragraphs-5000` 16.24 ms vs 25.73 ms）。
- **深层 Worker 传输**：500 层 Markdown 在当前 Chromium 156 原生 `postMessage` 可直接传输，1,000 层仍触及调用栈上限；公开调度器通过协商 `flat-v1` 扁平编码绕过此限制。
- **跨仓阶段**：`render` 与 `cm6` 基准随 Demo 与 Editor 拆分移出本仓库，未包含在引擎矩阵中。

## 八、复现命令与演进脉络

### 复现命令（Linux / Rocky）

```bash
npm run build
node scripts/benchmark-assemblies-browser.mjs --samples 9 --sections 60 --output artifacts/rocky/assemblies-browser.json
node scripts/benchmark-real-long-docs.mjs --docs-dir ../test_docs --samples 7 --output artifacts/rocky/real-long-docs.json
node scripts/benchmark-performance-overview.mjs --skip=render,cm6 --output=artifacts/rocky/overview
```

### 关键优化里程碑

| 阶段 | 核心方向 | 精简历史摘要 |
| --- | --- | --- |
| 2026-10-29（0.9 / `4a8f1ea`） | 块级增量会话、行级复用补丁、CM6 视口编辑、显式栈深层遍历与 `flat-v1` 传输 | [overview-10-29](../../benchmarks/performance-overview-2026-10-29.json)、[dynamic-depth](../../benchmarks/dynamic-depth-2026-10-29.json) |
| 2026-11-20 / 2026-12-06（0.10 / `e50fb09`） | 默认同源快照缓存、孤立正文快速路径、单绑定写入验证与惰性冻结快照、控件标签增量编辑 | [overview-11-20](../../benchmarks/performance-overview-2026-11-20.json)、[overview-12-06](../../benchmarks/performance-overview-2026-12-06.json)、[cold-runtime](../../benchmarks/performance-cold-runtime-2026-12-06.json)、[control-edits](../../benchmarks/performance-control-edits-2026-12-06.json) |
| 2026-12-13 / 2026-12-17（0.11.0–0.11.2 / `5fb5cbd`） | Checkpoint 编译器与 Rust/Wasm Compiler V3 成为默认（见[编译器 V3](compiler-v3-ch.md)）、Worker 翻译子树保留、图表延迟布局 | [overview-12-17](../../benchmarks/performance-overview-2026-12-17.json) |
| 2026-12-20（0.12.0 候选 / Rocky 统一基线） | Lite 能力插件化、精简 `Standard (minimal)`、收窄 V3 `nativeHtml` 守卫、前置超节点预算早停、统一迁移至 Rocky Linux 基准 | [assemblies-12-20](../../benchmarks/performance-assemblies-2026-12-20.json)、[real-long-docs-12-20](../../benchmarks/performance-real-long-docs-2026-12-20.json)、[overview-12-20](../../benchmarks/performance-overview-2026-12-20.json) |
| 2026-12-22（0.12.0 / `624f716` / Rocky 基线） | Compiler V3 HTML Islands 生成与 React 渲染、代码与公式高亮延迟、初始样式与渐进渲染精简、Worker 传输优化 | [assemblies-12-22](../../benchmarks/performance-assemblies-2026-12-22.json)、[real-long-docs-12-22](../../benchmarks/performance-real-long-docs-2026-12-22.json)、[overview-12-22](../../benchmarks/performance-overview-2026-12-22.json) |
