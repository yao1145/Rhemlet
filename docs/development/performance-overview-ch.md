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
- **被测版本**：`reactive-md 0.12.2`（提交 `dc67f3d`，在 2026-12-22 基线之上加入 LCP 与 Worker/预备渲染解耦、内嵌 Base64 图片预算隔离与源码复用、PDF/打印对齐，以及能力清单与 CLI 接口）。
- **精简摘要**：[跨装配冷启动](../../benchmarks/performance-assemblies-2026-12-25.json)、[真实超长文档 V3](../../benchmarks/performance-real-long-docs-2026-12-25.json)、[10 阶段完整矩阵](../../benchmarks/performance-overview-2026-12-25.json)、[LCP 与内嵌 Base64](../../benchmarks/performance-lcp-base64-2026-12-25.json)。
- **统计口径**：Node 压力场景使用独立子进程（1 GiB 老生代上限）；通常预热 3 次、测量 15 次，浏览器 Worker 为 2 次预热、5 次测量，跨装配冷启动为 1 次预热、9 次交错新上下文，真实长文档为 1 次预热、7 次新上下文。P95 使用最近秩。默认 `compileLocal(source)` 对重复源码复用默认装配快照并返回独立普通数据副本，因此编译压力表的“首次 ms”为新进程冷编译，“稳态中位”反映重复编译路径；带 `-raised` 的场景传入显式预算，每次重新编译。RSS 为进程峰值高水位，GC 后堆为保留量。该服务器单核吞吐低于此前 Windows 开发机，不与历史 Windows 绝对毫秒数直接混比。

## 二、跨装配浏览器冷启动

库侧独立打包体积（`npm run test:lite-size`，React 外部化，Vite 压缩）：`reactive-md/lite` 为 **266.65 KiB** gzip、`reactive-md/lite/compiler` 为 **202.80 KiB** gzip、`reactive-md/react/minimal` 为 **522.64 KiB** gzip。

下表为五种完整应用级 Vite 生产构建（包含应用侧 React/ReactDOM）在全新浏览器上下文中的冷启动与首次交互中位数（60 节文章，9 轮交错采样；`lite-empty` 使用不含组件标签的纯正文表达式文档，其余四组使用同一份含 `<panel>` / `<slider>` / `<number>` / `<toggle>`、GFM 表格、KaTeX 公式与代码块的文档）：

| 装配 | 初始 JS gzip (KiB) | 初始 CSS gzip (KiB) | 路由 | 模块就绪 P50 (ms) | 编译+挂载 P50 (ms) | 首屏挂载 P50 / P95 (ms) | 双帧 P50 / P95 (ms) | LCP P50 / P95 (ms) | 首次交互 P50 (ms) |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `lite-empty` | 333.52 | 285.70 | `js` | 206.7 | 161.0 | 370.7 / 467.0 | 379.1 / 479.9 | 404.0 / 496.0 | — |
| `lite-minimal-js` | 590.72 | 285.70 | `js` | 362.5 | 315.6 | 674.5 / 725.7 | 744.1 / 804.9 | 736.0 / 776.0 | 30.3 |
| `lite-minimal-v3`（无 `html`） | 666.69 | 285.70 | `rust-blocks` | 374.6 | 343.7 | 718.5 / 766.7 | 788.8 / 826.8 | 772.0 / 820.0 | 36.3 |
| `standard-minimal` | 589.57 | 285.70 | `js` | 378.2 | 329.4 | 701.4 / 763.8 | 768.4 / 829.5 | 748.0 / 812.0 | 34.1 |
| `standard-default` | 809.46 | 292.90 | `auto` | 460.0 | 302.1 | 777.7 / 797.5 | 837.3 / 877.8 | 832.0 / 852.0 | 28.9 |

`standard-minimal` 与手装同能力的 `lite-minimal-js` 体积和端到端时长接近，相比 `standard-default` 减少 **219.9 KiB gzip** 初始 JS，冷启动双帧缩短 **68.9 ms（-8.2%）**。`lite-minimal-v3` 在不装 `html`（`parse5`）插件的前提下命中 `rust-blocks`。

## 三、真实超长文档（Compiler V3）

针对 `test_docs/` 下三份实际超长文档，固定 `backend: 'v3'`，分别在独立 Node 进程与生产 Vite 浏览器上下文（开启 `progressive` 渐进挂载）中测量 7 个样本：

| 文档 | 体积 / UTF-16 字符 | Node 冷编译 / 会话首编 (ms) | Node 稳态编辑 P50 / P95 (ms) | 路由 / 编辑路由 | Node 峰值 RSS (MiB) | 浏览器首屏 DOM P50 (ms) | 浏览器完整 DOM P50 / P95 (ms) | 浏览器双帧 P50 / P95 (ms) | 首次交互 P50 (ms) |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| `Long doc.reactive.md` | 803 KB / 273,631 | 30.2 / 18.2 | 3.0 / 4.2 | `rust-blocks` / `shared-edit` | 193.0 | 104.8 | 182.1 / 193.4 | 193.8 / 216.3 | — |
| `Long md.reactive.md` | 238 KB / 164,774 | 116.0 / 118.7 | 13.8 / 26.3 | `rust-blocks` / `presentation` | 212.2 | 112.6 | 248.9 / 267.2 | 289.0 / 306.0 | — |
| `Multi conponents.reactive.md` | 108 KB / 49,840 | 185.6 / 102.1 | 3.5 / 4.7 | `rust-blocks` / `presentation` | 195.3 | 254.6 | 505.4 / 563.1 | 642.7 / 728.6 | 24.4 |

## 四、全量编译与极限输入（45 场景）

调用公开 `compileLocal()`（默认节点预算 10,000，带 `-raised` 场景为 250,000）：

| 场景 ID | 字符 | 结果 / 节点数 | 首次 ms | 稳态中位 / P95 ms | 首次峰值 RSS MiB |
| --- | ---: | --- | ---: | ---: | ---: |
| plain-10000 | 10000 | ok / 2 | 13.79 | 0.01 / 0.06 | 75.59 |
| plain-100000 | 100000 | ok / 2 | 16.83 | 0.02 / 0.08 | 74.21 |
| plain-500000 | 500000 | ok / 2 | 40.38 | 0.03 / 0.07 | 79.25 |
| plain-1000000 | 1000000 | ok / 2 | 37.93 | 0.02 / 0.05 | 81.10 |
| plain-1000001 | 1000001 | local.budget.document | 14.01 | 2.43 / 3.37 | 76.96 |
| article-10 | 1598 | ok / 161 | 40.48 | 0.48 / 0.92 | 75.91 |
| article-100 | 15550 | ok / 1601 | 80.67 | 2.48 / 9.88 | 75.88 |
| article-600 | 94050 | ok / 9601 | 164.65 | 14.89 / 19.04 | 95.08 |
| article-2000 | 315852 | local.budget.nodes | 265.69 | 90.32 / 112.86 | 113.70 |
| article-2000-raised | 315852 | ok / 32001 | 383.37 | 144.82 / 194.49 | 119.37 |
| controls-1000 | 68779 | ok / 1000 | 67.26 | 6.13 / 10.02 | 79.54 |
| controls-5000 | 352779 | ok / 5000 | 579.16 | 41.17 / 67.14 | 128.21 |
| controls-10000 | 707779 | ok / 10000 | 1109.00 | 110.05 / 143.04 | 154.05 |
| controls-10001 | 707852 | local.budget.nodes | 156.87 | 71.06 / 96.92 | 94.81 |
| controls-12000 | 853779 | local.budget.nodes | 152.29 | 89.91 / 129.61 | 94.85 |
| controls-10000-raised | 707779 | ok / 10000 | 973.15 | 614.35 / 737.22 | 145.30 |
| controls-12000-raised | 853779 | ok / 12000 | 1193.61 | 796.09 / 885.81 | 160.60 |
| shared-controls-5000 | 270000 | ok / 5000 | 489.99 | 16.94 / 21.31 | 121.86 |
| conflicting-controls-5000 | 329999 | local.initial.duplicate-peers | 385.44 | 151.74 / 190.55 | 116.48 |
| expressions-1000 | 21960 | ok / 4001 | 51.65 | 5.59 / 12.95 | 81.70 |
| expressions-5000 | 113960 | local.budget.nodes | 146.55 | 43.60 / 61.09 | 94.48 |
| expressions-5000-raised | 113960 | ok / 20001 | 303.91 | 137.50 / 173.19 | 110.62 |
| paragraphs-1000 | 6000 | ok / 2000 | 36.63 | 2.74 / 4.62 | 79.79 |
| paragraphs-5000 | 30000 | ok / 10000 | 68.99 | 13.90 / 19.86 | 81.94 |
| paragraphs-10000 | 60000 | local.budget.nodes | 73.15 | 20.59 / 39.77 | 90.08 |
| paragraphs-20000 | 120000 | local.budget.nodes | 90.77 | 25.82 / 45.58 | 88.40 |
| paragraphs-100000 | 600000 | local.budget.nodes | 89.01 | 32.00 / 48.91 | 90.43 |
| paragraphs-100000-raised | 600000 | ok / 200000 | 1113.15 | 882.91 / 1140.61 | 239.70 |
| formatted-paragraphs-5000 | 285000 | local.budget.nodes | 175.06 | 73.18 / 93.67 | 103.47 |
| formatted-paragraphs-5000-raised | 285000 | ok / 40000 | 196.16 | 108.19 / 129.88 | 107.87 |
| containers-50 | 956 | ok / 52 | 34.72 | 0.34 / 0.45 | 75.96 |
| containers-100 | 1906 | ok / 102 | 47.06 | 0.51 / 0.69 | 76.73 |
| containers-101 | 1925 | local.budget.nesting | 135.20 | 31.20 / 43.71 | 83.09 |
| containers-1000 | 19006 | local.budget.nesting | 490.38 | 268.65 / 330.11 | 114.14 |
| unclosed-1000 | 9004 | local.budget.nesting | 307.14 | 152.69 / 191.10 | 92.34 |
| markdown-depth-100 | 204 | ok / 102 | 47.00 | 0.25 / 0.33 | 76.84 |
| markdown-depth-500 | 1004 | ok / 502 | 85.42 | 0.95 / 2.20 | 84.23 |
| markdown-depth-1000 | 2004 | ok / 1002 | 153.82 | 1.01 / 1.81 | 89.38 |
| markdown-depth-1500 | 3004 | local.budget.markdown-depth | 58.32 | 11.45 / 15.91 | 80.46 |
| markdown-depth-2000 | 4004 | local.budget.markdown-depth | 102.81 | 14.03 / 31.98 | 82.87 |
| markdown-depth-5000 | 10004 | local.budget.markdown-depth | 138.27 | 28.49 / 36.72 | 93.75 |
| math-1000 | 16000 | ok / 2000 | 61.26 | 2.96 / 10.35 | 80.60 |
| table-1000 | 28910 | ok / 5008 | 156.63 | 7.03 / 12.12 | 88.15 |
| computed-chain-1000 | 45839 | ok / 3 | 178.69 | 2.98 / 4.37 | 89.71 |
| computed-chain-5000 | 237839 | ok / 3 | 486.19 | 12.23 / 16.32 | 122.42 |

## 五、长文增量编辑与解析管线

### 不同块类型的长文编辑（24 场景）

目标块置于 1,000 个普通段落中部，独立进程、完整与会话交替测量（含公开独立快照构造）：

| 目标块 | 单块完整 ms | 长文完整 ms | 会话中位 / P95 ms | 最终模式 | 复用块 |
| --- | ---: | ---: | ---: | --- | ---: |
| 普通段落，约 512 字符 | 0.42 | 6.21 | 3.42 / 6.78 | incremental | 1998 |
| 普通段落，约 8 Ki 字符 | 0.52 | 6.28 | 3.42 / 4.74 | incremental | 1998 |
| 格式段落，约 512 字符 | 1.02 | 8.97 | 11.24 / 22.78 | incremental | 1998 |
| 二级标题，约 80 字符 | 0.37 | 6.40 | 3.41 / 12.54 | incremental | 2000 |
| 无序列表，20 项 | 1.31 | 7.47 | 4.18 / 9.79 | incremental | 1998 |
| 无序列表，100 项 | 3.29 | 8.80 | 7.28 / 14.85 | incremental | 1998 |
| 有序列表，20 项 | 1.22 | 7.34 | 5.09 / 13.65 | incremental | 1998 |
| Markdown 表格，20×4 | 1.64 | 7.62 | 10.45 / 38.48 | incremental | 2000 |
| Markdown 表格，100×4 | 5.43 | 10.08 | 9.75 / 32.42 | incremental | 2000 |
| Markdown 表格，200×4 | 6.08 | 12.45 | 14.27 / 21.73 | incremental | 2000 |
| 块引用，10 段 | 6.80 | 8.83 | 8.46 / 25.40 | incremental | 1000 |
| 围栏代码，60 行 | 0.50 | 6.93 | 3.42 / 9.55 | incremental | 1998 |
| 围栏代码，300 行 | 0.50 | 6.98 | 3.83 / 4.99 | incremental | 1998 |
| 缩进代码，60 行 | 0.41 | 7.57 | 12.02 / 29.46 | full | 0 |
| 显示公式，20 项 | 7.98 | 8.78 | 9.60 / 22.23 | incremental | 1998 |
| 显示公式，80 项 | 20.78 | 9.30 | 9.99 / 27.34 | incremental | 1998 |
| 表达式段落，20 个插值 | 1.66 | 10.73 | 10.92 / 23.04 | incremental | 2000 |
| 滑块初值修改 | 0.44 | 8.13 | 11.96 / 23.79 | incremental | 1998 |
| Panel 内部，50 段 | 2.24 | 10.05 | 3.56 / 14.34 | incremental | 2000 |
| ReactiveMD 表格，20×4 | 2.15 | 11.10 | 3.64 / 4.35 | incremental | 2000 |
| 柱状图数据，20 行 | 2.52 | 10.66 | 9.97 / 17.75 | incremental | 2000 |
| Plot 公式，1 条曲线 | 2.30 | 9.48 | 9.66 / 16.66 | incremental | 2000 |
| Diagram 节点正文，20 节点 | 1.42 | 8.16 | 11.87 / 20.85 | incremental | 1998 |
| 围栏定界符修改，60 行代码 | 0.38 | 6.13 | 3.97 / 8.66 | incremental | 1998 |

### 完整编译与会话编辑对照

| 文档 | 完整中位 ms | 会话中位 ms | 首次会话 ms | 编译 / 复用块 | 路由 |
| --- | ---: | ---: | ---: | ---: | --- |
| paragraphs-5000 | 22.48 | 14.78 | 149.85 | 1 / 9998 | `presentation` |
| formatted-paragraphs-1000 | 26.73 | 12.06 | 62.03 | 3 / 1996 | `shared-edit` |
| article-600 | 48.75 | 47.99 | 196.92 | 3 / 3598 | `shared-edit` |
| article-2000 | 166.11 | 143.08 | 256.22 | 3 / 11998 | `shared-edit` |

### 混合解析、纯块规模与上下文恢复

| 混合解析场景 | 中位 / P95 ms | 峰值 RSS MiB | 纯块场景 | 中位 / P95 ms | 峰值 RSS MiB |
| --- | ---: | ---: | --- | ---: | ---: |
| ordinary-1000 | 5.22 / 11.13 | 90.68 | bullet-100 | 3.50 / 10.67 | 85.57 |
| mixed-80 | 7.98 / 13.84 | 103.63 | bullet-500 | 10.20 / 30.52 | 112.75 |
| table-1000 | 14.73 / 44.53 | 127.48 | bullet-1500 | 35.25 / 86.93 | 140.99 |
| component-table-500 | 6.37 / 10.46 | 94.47 | table-100 | 4.20 / 19.45 | 90.54 |
| component-dynamic-table-500 | 3.79 / 10.95 | 90.99 | table-500 | 14.60 / 39.17 | 125.77 |
| controls-5000 | 40.87 / 57.92 | 145.36 | table-1000 | 23.81 / 49.01 | 134.81 |
| indented-line-16000 | 0.03 / 0.03 | 76.64 | component-table-100 | 6.42 / 20.42 | 90.63 |
| indented-line-64000 | 0.07 / 0.10 | 78.32 | component-table-500 | 19.27 / 32.61 | 123.27 |
| indented-line-256000 | 0.03 / 0.03 | 79.59 | — | — | — |
| over-budget-list-50000 | 22.78 / 37.60 | 103.60 | — | — | — |

连续 200 次修改组件上下文后再编辑正文：上下文编辑中位 / P95 为 **7.31 / 15.14 ms**（最大重编译 1 块），恢复正文 **6.16 ms**（重编译 1 块、复用 2,002 块）。

## 六、Worker 传输、行级补丁与运行时阶段

### 行级复用与补丁成本（Node Worker handler）

| 场景 | Worker 中位 ms | 编译 ms | 编码 ms | 克隆 ms | 补丁应用 ms | 响应 B | 共享节点 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| list-equal | 21.21 | 9.00 | 12.00 | 0.10 | 2.33 | 906 | 6001 |
| list-shift | 14.93 | 9.00 | 5.00 | 0.83 | 3.10 | 24184 | 3005 |
| table-equal | 12.86 | 6.00 | 7.00 | 0.10 | 1.22 | 890 | 3508 |
| table-shift | 8.77 | 5.00 | 4.00 | 0.44 | 1.34 | 12693 | 1761 |
| dynamic-list-equal | 46.88 | 29.00 | 14.00 | 0.11 | 2.45 | 957 | 8002 |
| dynamic-list-shift | 48.42 | 34.00 | 11.00 | 0.80 | 3.95 | 24283 | 4007 |
| dynamic-table-equal | 16.12 | 8.00 | 6.00 | 0.10 | 1.09 | 950 | 3509 |
| dynamic-table-shift | 14.65 | 10.00 | 5.00 | 0.46 | 1.29 | 12758 | 1762 |
| paragraphs-equal | 0.64 | 0.00 | 0.00 | 0.06 | 0.54 | 887 | 1602 |
| paragraphs-shift | 2.20 | 1.00 | 1.00 | 0.65 | 0.93 | 19269 | 802 |
| list-rewrite | 53.51 | 9.00 | 41.00 | 6.60 | 10.80 | 203342 | 3004 |

### 真实浏览器模块 Worker

| 场景 | Worker 中位 / P95 ms | 往返中位 / P95 ms | 结果 |
| --- | ---: | ---: | --- |
| article-100 | — | — | 成功 |
| article-600 | — | — | 成功 |
| controls-1000 | — | — | 成功 |
| controls-5000 | — | — | 成功 |
| controls-10000 | — | — | 成功 |
| paragraphs-5000 | — | — | 成功 |
| plain-1000000 | — | — | 成功 |
| markdown-depth-500 | — | — | 成功 |
| markdown-depth-1000 | — | — | `RangeError`（原生 `postMessage` 调用栈上限） |
| markdown-depth-2000 | — | — | `local.budget.markdown-depth` |

协议恢复检查（`protocol`）全部通过，覆盖旧 Worker、乱序响应、失效基线、损坏补丁、选项切换、取消准备与并发提交。

### 运行时、公式与可视化更新（Chromium Vite 夹具）

| 阶段 | 中位 ms | P95 ms |
| --- | ---: | ---: |
| `compile:interactive-article` | 1.7000 | 3.3000 |
| `update:runtime-set` | 0.0007 | 0.0020 |
| `plot:3-curves-200-samples` | 0.8750 | 1.3350 |
| `render:final` | 12.5000 | 18.9000 |
| `interaction:update-plot-render` | 27.9000 | 37.2000 |
| `render:footnote-list` | 4.3000 | 8.9000 |
| `locality:100-sections` | 11.6000 | 23.9000 |
| `locality:1-section` | 5.4000 | 8.0000 |
| `locality:unreferenced` | 5.1000 | 9.6000 |
| `visuals:10-tables` | 34.7000 | 44.9000 |
| `visuals:1-table` | 7.5000 | 14.1000 |
| `visuals:unreferenced` | 4.0000 | 6.1000 |
| `charts:4-charts` | 26.5000 | 37.1000 |
| `charts:1-chart` | 9.3000 | 15.2000 |
| `charts:unreferenced` | 2.9000 | 5.3000 |

## 七、持续编辑内存与当前边界

### 持续编辑内存（Node 显式 GC）

| 场景 | 次数 / 规模 | GC 后保留堆 MiB | 释放会话后 MiB | 稳态堆增长 MiB | 墙钟 s |
| --- | --- | ---: | ---: | ---: | ---: |
| longEdit | 500 次 | 16.452 | 13.828 | -0.977 | 12.05 |
| longRows | 500 次 | 14.571 | 12.374 | -1.080 | 5.59 |
| cacheEviction | 260 次 | 23.000 | 13.656 | — | 4.68 |
| rapidDocumentReset | 120 次 | 15.624 | 14.497 | — | 1.35 |
| longText | 1,000,000 字符 | 14.744 | 14.710 | — | 0.33 |
| manyComponents | 5,000 控件 / 352,779 字符 | 30.284 | 14.159 | — | 0.95 |
| deepContainers | 1,000 / 1,001 层 | — | 13.813 | — | 0.41 |

### 当前边界

- **冷启动主导项**：浏览器首屏端到端耗时由模块加载与 React/Layout 主导；`standard-minimal` 相比 `standard-default` 减少 219.9 KiB gzip 初始 JS，冷启动双帧缩短 68.9 ms。
- **超预算拒绝**：前置节点预算早停后，`paragraphs-100000`, `formatted-paragraphs-5000`, `article-2000`, `over-budget-list-50000` 等大输入拒绝的首次冷编译耗时为 89–266 ms；容器嵌套超限（`containers-1000`）仍需线性扫描标签栈（冷编译 490.38 ms）。
- **超大文章增量窗口**：`article-2000`（316K 字符）的 3 块 `shared-edit` 增量编辑（143.08 ms）与完整编译（166.11 ms）对照见上表；普通段落追加走 1 块 `presentation` 路由（`paragraphs-5000` 14.78 ms vs 22.48 ms）。
- **深层 Worker 传输**：500 层 Markdown 在 Chromium 156 原生 `postMessage` 下可直接传输，1000 层触及调用栈上限；公开调度器通过协商 `flat-v1` 扁平编码绕过此限制。
- **跨仓阶段**：`render` 与 `cm6` 基准随 Demo 与 Editor 拆分移出本仓库，未包含在引擎矩阵中。

## 八、LCP 与内嵌 Base64 图片预算

本节在 `rocky` 上使用捆绑 Chromium（不设置 `PLAYWRIGHT_CHANNEL`），对经本地 HTTP 提供的 Vite 生产构建在 1440×1000 视口下测量：每个有效组合 1 次预热、9 轮交错全新上下文采样，P95 取最近秩。预算常量取自 `src/contracts/limits.ts`：`MAX_LOCAL_DOCUMENT_LENGTH` 为 1,000,000 个 UTF-16 码元（按替换后正文计，每张内嵌光栅图片目标地址替换为 `rmd-image:<i>`），`MAX_INLINE_IMAGE_BYTES` 为单张解码后 16 MiB（含边界），`MAX_INLINE_TOTAL_BYTES` 为合计 128 MiB。代码围栏与普通链接仍计入正文长度。Blob 预览（`inlineImageBlobs: true`）只在 `InlineImagePreview` 中、且 data URL 长度达到 65,536 个 UTF-16 码元并经 `IntersectionObserver`（`rootMargin: 400px`）判定临近视口时启用；低于该长度的图片继续使用 data URL。

### 场景与预算参数

| 场景 | 源码字符数 | 替换后正文码元数 | 图片数 / 解码字节 | `inlineImageBlobs` | 预期编译结果 |
| --- | ---: | ---: | --- | --- | --- |
| `baseline-prose` | 9,168 | 9,168 | 0 / 0.00 MiB | `false` | `ok` |
| `prose-120k-no-images` | 115,316 | 115,316 | 0 / 0.00 MiB | `false` | `ok` |
| `single-32kib-blobs` | 52,906 | 9,203 | 1 / 0.03 MiB | `true` | `ok` |
| `single-256kib-blobs` | 358,742 | 9,203 | 1 / 0.25 MiB | `true` | `ok` |
| `single-256kib-data-url` | 358,742 | 9,203 | 1 / 0.25 MiB | `false` | `ok` |
| `single-1mib-blobs` | 1,407,318 | 9,203 | 1 / 1 MiB | `true` | `ok` |
| `single-1mib-data-url` | 1,407,318 | 9,203 | 1 / 1 MiB | `false` | `ok` |
| `four-256kib-viewport-blobs` | 1,407,444 | 9,288 | 4 / 1 MiB | `true` | `ok` |
| `four-256kib-viewport-data-url` | 1,407,444 | 9,288 | 4 / 1 MiB | `false` | `ok` |
| `hero-1mib-below-fold-data-url` | 2,805,611 | 9,340 | 5 / 2 MiB | `false` | `ok` |
| `hero-1mib-below-fold-blobs` | 2,805,611 | 9,340 | 5 / 2 MiB | `true` | `ok` |
| `over-budget-16mib-guard` | 22,384,296 | 9,201 | 1 / 16.00 MiB | `false` | `local.budget.inlineImage` |

所有源码（包括约 22.4 MB Base64 的超限守卫样本）都低于触发内嵌图片扫描的源码上限，因此替换后的正文长度约为 1.2 万个 UTF-16 码元（远低于 1,000,000）。守卫样本的拒绝由单图字节预算触发，而非文档字符上限。

### 浏览器 LCP、挂载与图片解码（31 个有效组合）

主指标 `lcpMs` 在任何合成输入之前读取：待必需图片满足 `complete && naturalWidth > 0`（及视口最低数量）且最后一条 LCP 记录连续三个绘制帧不变后取值（`PerformanceObserver` 在文档脚本前以 `buffered: true` 注册）。`compileAndMountMs` 按各管线公开的挂载边界计量；`local-reactive` 通过主线程 `LocalReactiveDocument`（`progressive: false`）编译且不暴露 `inlineImageBlobs`，因此只运行 `inlineImageBlobs: false` 场景（省略的组合及原因记录在 JSON 的 `skippedRendererScenarioPairs`）。计数列取中位数。

| 渲染管线 | 场景 | 编译+挂载 P50 / P95 ms | 双帧 P50 / P95 ms | LCP P50 / P95 ms | 已解码 / DOM 图片数 | Blob / data URL 图片数 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `worker-prepared` | `baseline-prose` | 340.6 / 383.7 | 581.3 / 643.9 | 604.0 / 664.0 | 0 / 0 | 0 / 0 |
| `worker-prepared` | `prose-120k-no-images` | 442.7 / 459.1 | 702.2 / 743.5 | 720.0 / 768.0 | 0 / 0 | 0 / 0 |
| `worker-prepared` | `single-32kib-blobs` | 375.3 / 414.2 | 648.8 / 684.2 | 680.0 / 728.0 | 1 / 1 | 0 / 1 |
| `worker-prepared` | `single-256kib-blobs` | 411.3 / 473.6 | 679.3 / 752.5 | 720.0 / 804.0 | 1 / 1 | 1 / 0 |
| `worker-prepared` | `single-256kib-data-url` | 407.0 / 465.1 | 651.6 / 735.4 | 684.0 / 764.0 | 1 / 1 | 0 / 1 |
| `worker-prepared` | `single-1mib-blobs` | 409.2 / 443.1 | 699.3 / 748.3 | 752.0 / 800.0 | 1 / 1 | 1 / 0 |
| `worker-prepared` | `single-1mib-data-url` | 411.6 / 458.6 | 726.7 / 761.9 | 780.0 / 812.0 | 1 / 1 | 0 / 1 |
| `worker-prepared` | `four-256kib-viewport-blobs` | 404.3 / 453.4 | 683.7 / 779.4 | 732.0 / 824.0 | 4 / 4 | 4 / 0 |
| `worker-prepared` | `four-256kib-viewport-data-url` | 429.9 / 472.3 | 733.8 / 764.9 | 772.0 / 816.0 | 4 / 4 | 0 / 4 |
| `worker-prepared` | `hero-1mib-below-fold-data-url` | 446.3 / 454.3 | 795.4 / 844.2 | 840.0 / 888.0 | 1 / 5 | 0 / 5 |
| `worker-prepared` | `hero-1mib-below-fold-blobs` | 428.2 / 469.2 | 745.0 / 775.0 | 804.0 / 860.0 | 1 / 1 | 1 / 0 |
| `worker-prepared` | `over-budget-16mib-guard` | 408.6 / 460.1 | 879.0 / 889.7 | 888.0 / 900.0 | 0 / 0 | 0 / 0 |
| `worker-render` | `baseline-prose` | 338.7 / 359.6 | 798.5 / 862.1 | 824.0 / 884.0 | 0 / 0 | 0 / 0 |
| `worker-render` | `prose-120k-no-images` | 451.3 / 504.0 | 921.9 / 1013.7 | 940.0 / 1036.0 | 0 / 0 | 0 / 0 |
| `worker-render` | `single-32kib-blobs` | 383.5 / 460.8 | 835.9 / 922.3 | 864.0 / 952.0 | 1 / 1 | 0 / 1 |
| `worker-render` | `single-256kib-blobs` | 388.5 / 427.9 | 887.5 / 937.2 | 944.0 / 980.0 | 1 / 1 | 1 / 0 |
| `worker-render` | `single-256kib-data-url` | 403.4 / 417.5 | 857.7 / 920.6 | 884.0 / 952.0 | 1 / 1 | 0 / 1 |
| `worker-render` | `single-1mib-blobs` | 399.5 / 458.6 | 872.4 / 963.4 | 924.0 / 1020.0 | 1 / 1 | 1 / 0 |
| `worker-render` | `single-1mib-data-url` | 415.1 / 464.4 | 916.0 / 993.6 | 964.0 / 1040.0 | 1 / 1 | 0 / 1 |
| `worker-render` | `four-256kib-viewport-blobs` | 410.3 / 435.3 | 906.0 / 982.4 | 956.0 / 1052.0 | 4 / 4 | 4 / 0 |
| `worker-render` | `four-256kib-viewport-data-url` | 437.7 / 521.8 | 940.6 / 1091.9 | 988.0 / 1140.0 | 4 / 4 | 0 / 4 |
| `worker-render` | `hero-1mib-below-fold-data-url` | 462.0 / 474.9 | 975.6 / 1063.5 | 1024.0 / 1116.0 | 1 / 5 | 0 / 5 |
| `worker-render` | `hero-1mib-below-fold-blobs` | 447.6 / 500.3 | 943.3 / 1041.7 | 996.0 / 1096.0 | 1 / 1 | 1 / 0 |
| `worker-render` | `over-budget-16mib-guard` | 416.0 / 488.7 | 1047.8 / 1160.5 | 1060.0 / 1164.0 | 0 / 0 | 0 / 0 |
| `local-reactive` | `baseline-prose` | 114.5 / 132.1 | 689.9 / 740.7 | 716.0 / 768.0 | 0 / 0 | 0 / 0 |
| `local-reactive` | `prose-120k-no-images` | 148.3 / 175.2 | 714.9 / 816.0 | 736.0 / 836.0 | 0 / 0 | 0 / 0 |
| `local-reactive` | `single-256kib-data-url` | 201.3 / 229.8 | 743.2 / 807.7 | 776.0 / 856.0 | 1 / 1 | 0 / 1 |
| `local-reactive` | `single-1mib-data-url` | 215.0 / 255.1 | 804.6 / 852.3 | 856.0 / 912.0 | 1 / 1 | 0 / 1 |
| `local-reactive` | `four-256kib-viewport-data-url` | 231.3 / 261.3 | 840.8 / 929.9 | 884.0 / 980.0 | 4 / 4 | 0 / 4 |
| `local-reactive` | `hero-1mib-below-fold-data-url` | 254.2 / 283.8 | 844.4 / 966.8 | 896.0 / 1016.0 | 1 / 5 | 0 / 5 |
| `local-reactive` | `over-budget-16mib-guard` | 176.8 / 211.4 | 893.1 / 975.1 | 908.0 / 988.0 | 0 / 0 | 0 / 0 |

### 暖态正文编辑、Worker 传输与图片保留

暖态编辑在远离图片的段落边界插入固定文本。Worker 消息体积为计时结束后统计的 UTF-8 `JSON.stringify` 字节估计（不在计时窗口内序列化）。表格最后四列依次为：暖态编辑请求 JSON KiB（中位）、初始响应 JSON KiB（中位）、暖态编辑线上发送的源码 UTF-16 字符数（请求 / 响应文档源码）、编辑位置之前同时保留 DOM 节点与 `src` 的图片数（保留数 / 编辑前数量）。

| 渲染管线 | 场景 | 编辑到 DOM P50 / P95 ms | 编辑 Worker 往返 P50 ms | 编辑请求 KiB | 初始响应 KiB | 编辑线上字符（请求 / 响应） | 编辑前 DOM+src 保留 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `worker-prepared` | `baseline-prose` | 67.3 / 81.8 | 37.7 | 0.3 | 49.3 | 0 / 0 | 0 / 0 |
| `worker-prepared` | `prose-120k-no-images` | 192.2 / 219.6 | 118.5 | 0.3 | 492.4 | 0 / 0 | 0 / 0 |
| `worker-prepared` | `single-32kib-blobs` | 65.8 / 71.0 | 47.8 | 0.3 | 92.9 | 0 / 0 | 1 / 1 |
| `worker-prepared` | `single-256kib-blobs` | 77.1 / 83.3 | 60.1 | 0.3 | 41.7 | 0 / 0 | 1 / 1 |
| `worker-prepared` | `single-256kib-data-url` | 71.3 / 86.3 | 54.2 | 0.3 | 41.7 | 0 / 0 | 1 / 1 |
| `worker-prepared` | `single-1mib-blobs` | 81.2 / 105.9 | 65.4 | 0.3 | 42.3 | 0 / 0 | 1 / 1 |
| `worker-prepared` | `single-1mib-data-url` | 78.3 / 100.9 | 58.5 | 0.3 | 42.3 | 0 / 0 | 1 / 1 |
| `worker-prepared` | `four-256kib-viewport-blobs` | 73.6 / 92.7 | 59.0 | 0.3 | 43.1 | 0 / 0 | 4 / 4 |
| `worker-prepared` | `four-256kib-viewport-data-url` | 82.3 / 91.2 | 62.4 | 0.3 | 43.1 | 0 / 0 | 4 / 4 |
| `worker-prepared` | `hero-1mib-below-fold-data-url` | 100.6 / 110.5 | 72.3 | 0.3 | 43.5 | 0 / 0 | 1 / 1 |
| `worker-prepared` | `hero-1mib-below-fold-blobs` | 108.6 / 119.7 | 83.3 | 0.3 | 43.5 | 0 / 0 | 1 / 1 |
| `worker-render` | `baseline-prose` | 63.8 / 74.3 | 36.5 | 0.3 | 49.3 | 0 / 0 | 0 / 0 |
| `worker-render` | `prose-120k-no-images` | 193.7 / 219.6 | 116.2 | 0.3 | 492.4 | 0 / 0 | 0 / 0 |
| `worker-render` | `single-32kib-blobs` | 70.9 / 78.9 | 47.0 | 0.3 | 92.9 | 0 / 0 | 1 / 1 |
| `worker-render` | `single-256kib-blobs` | 71.0 / 85.9 | 55.4 | 0.3 | 41.7 | 0 / 0 | 1 / 1 |
| `worker-render` | `single-256kib-data-url` | 76.9 / 84.1 | 60.6 | 0.3 | 41.7 | 0 / 0 | 1 / 1 |
| `worker-render` | `single-1mib-blobs` | 78.1 / 89.3 | 62.8 | 0.3 | 42.3 | 0 / 0 | 1 / 1 |
| `worker-render` | `single-1mib-data-url` | 76.0 / 88.9 | 61.2 | 0.3 | 42.3 | 0 / 0 | 1 / 1 |
| `worker-render` | `four-256kib-viewport-blobs` | 74.7 / 84.5 | 61.4 | 0.3 | 43.1 | 0 / 0 | 4 / 4 |
| `worker-render` | `four-256kib-viewport-data-url` | 76.1 / 106.4 | 60.9 | 0.3 | 43.1 | 0 / 0 | 4 / 4 |
| `worker-render` | `hero-1mib-below-fold-data-url` | 110.9 / 120.7 | 79.9 | 0.3 | 43.5 | 0 / 0 | 1 / 1 |
| `worker-render` | `hero-1mib-below-fold-blobs` | 108.0 / 113.5 | 82.2 | 0.3 | 43.5 | 0 / 0 | 1 / 1 |
| `local-reactive` | `baseline-prose` | 37.9 / 56.0 | — | 0.0 | 0.0 | 0 / 0 | 0 / 0 |
| `local-reactive` | `prose-120k-no-images` | 49.7 / 56.4 | — | 0.0 | 0.0 | 0 / 0 | 0 / 0 |
| `local-reactive` | `single-256kib-data-url` | 70.2 / 80.9 | — | 0.0 | 0.0 | 0 / 0 | 1 / 1 |
| `local-reactive` | `single-1mib-data-url` | 56.3 / 65.8 | — | 0.0 | 0.0 | 0 / 0 | 1 / 1 |
| `local-reactive` | `four-256kib-viewport-data-url` | 63.6 / 72.3 | — | 0.0 | 0.0 | 0 / 0 | 4 / 4 |
| `local-reactive` | `hero-1mib-below-fold-data-url` | 79.9 / 89.1 | — | 0.0 | 0.0 | 0 / 0 | 1 / 1 |

暖态编辑协商 `patch-v1`：请求只携带 `{from, to, insert}` 编辑、线上源码字符数为 0，响应携带源码补丁而非 Base64 载荷。源码超过 100,000 字符的初始完整编译会协商 `reuseSource`，响应省略 `document.source`（`sourceOmitted`）。位于编辑位置之前的图片保持 `node.id`、原 DOM `<img>` 节点与 `src`；位于编辑位置之后的图片在退回全量编译的图片会话中可能拿到顺延的新 `node.id`（各组合的逐图保留情况记录于 JSON 的 `perImageRetention` 与 `allAltsNodeAndSrcRetainedCount`）。

### 各场景 Node 编译与 IR 体积（`v3` 后端）

| 场景 | 冷编译 ms | 会话首编 ms | 暖态编辑中位 / P95 ms | 编辑路由 | IR 节点 JSON KiB | 峰值 RSS MiB |
| --- | ---: | ---: | ---: | --- | ---: | ---: |
| `baseline-prose` | 43.73 | 9.78 | 1.24 / 1.63 | `presentation` | 33.24 | 355.78 |
| `prose-120k-no-images` | 62.01 | 57.67 | 6.52 / 23.89 | `presentation` | 429.23 | 354.55 |
| `single-32kib-blobs` | 119.30 | 33.81 | 0.96 / 1.21 | `presentation` | 34.12 | 324.38 |
| `single-256kib-blobs` | 116.42 | 38.65 | 16.20 / 21.53 | `rust-index` | 34.72 | 353.70 |
| `single-256kib-data-url` | 114.06 | 52.68 | 17.96 / 25.24 | `rust-index` | 34.72 | 331.57 |
| `single-1mib-blobs` | 111.43 | 60.56 | 19.44 / 28.66 | `js` | 35.33 | 331.41 |
| `single-1mib-data-url` | 129.14 | 69.59 | 16.53 / 24.83 | `js` | 35.33 | 331.86 |
| `four-256kib-viewport-blobs` | 125.97 | 65.42 | 16.48 / 33.10 | `js` | 36.04 | 304.26 |
| `four-256kib-viewport-data-url` | 126.03 | 60.52 | 20.33 / 27.05 | `js` | 36.04 | 352.07 |
| `hero-1mib-below-fold-data-url` | 127.72 | 49.52 | 19.28 / 35.72 | `js` | 36.37 | 326.17 |
| `hero-1mib-below-fold-blobs` | 130.02 | 74.85 | 19.30 / 28.82 | `js` | 36.37 | 316.01 |
| `over-budget-16mib-guard` | 196.64 | 128.38 | 71.30 / 109.23 | `js` | 0.00 | 446.68 |

紧凑 IR 不包含 Base64 图片内容（`inlineImageRange` 从原始源码切片定位），因此即使原始源码包含数 MB 的 Base64 字符，IR JSON 体积依然很小。

### 渲染管线包体积

| 渲染管线 | 初始 JS gzip KiB | 初始 CSS gzip KiB | 非初始 JS gzip KiB | Worker JS gzip KiB |
| --- | ---: | ---: | ---: | ---: |
| `worker-prepared` | 247.44 | 292.90 | 1854.10 | — |
| `worker-render` | 592.75 | 292.90 | 1486.12 | — |
| `local-reactive` | 812.03 | 292.90 | 1254.20 | — |

### 预算边界校验

- `budgetChecks` 中的全部预算校验通过（`perImageExact16MiB`、`base64DestinationVsCodeFence`、`perImage16MiBPlusOneByte`）：恰好 16,777,216 解码字节（16 MiB）编译 `ok`；超出 1 字节即返回 `local.budget.inlineImage`。
- 作为图片目标地址的 Base64 即使原始源码超过 1,000,000 字符仍编译 `ok`；相同字节放进代码围栏则返回 `local.budget.document`。
- 超限守卫场景在预算拒绝后不渲染任何 `<img>` 元素，同时从诊断/回退文本记录到正的 LCP。


## 九、复现命令与演进脉络

### 复现命令（Linux / Rocky）

```bash
npm run build
node scripts/benchmark-assemblies-browser.mjs --samples 9 --sections 60 --output artifacts/rocky/assemblies-browser.json
node scripts/benchmark-real-long-docs.mjs --docs-dir ../test_docs --samples 7 --output artifacts/rocky/real-long-docs.json
node scripts/benchmark-performance-overview.mjs --skip=render,cm6 --output=artifacts/rocky/overview
PLAYWRIGHT_CHANNEL='' node scripts/benchmark-lcp-base64.mjs --samples 9 --output artifacts/rocky/lcp-base64.json
```

### 关键优化里程碑

| 阶段 | 核心方向 | 精简历史摘要 |
| --- | --- | --- |
| 2026-10-29（0.9 / `4a8f1ea`） | 块级增量会话、行级复用补丁、CM6 视口编辑、显式栈深层遍历与 `flat-v1` 传输 | [overview-10-29](../../benchmarks/performance-overview-2026-10-29.json)、[dynamic-depth](../../benchmarks/dynamic-depth-2026-10-29.json) |
| 2026-11-20 / 2026-12-06（0.10 / `e50fb09`） | 默认同源快照缓存、孤立正文快速路径、单绑定写入验证与惰性冻结快照、控件标签增量编辑 | [overview-11-20](../../benchmarks/performance-overview-2026-11-20.json)、[overview-12-06](../../benchmarks/performance-overview-2026-12-06.json)、[cold-runtime](../../benchmarks/performance-cold-runtime-2026-12-06.json)、[control-edits](../../benchmarks/performance-control-edits-2026-12-06.json) |
| 2026-12-13 / 2026-12-17（0.11.0–0.11.2 / `5fb5cbd`） | Checkpoint 编译器与 Rust/Wasm Compiler V3 成为默认（见[编译器 V3](compiler-v3-ch.md)）、Worker 翻译子树保留、图表延迟布局 | [overview-12-17](../../benchmarks/performance-overview-2026-12-17.json) |
| 2026-12-20（0.12.0 候选 / Rocky 统一基线） | Lite 能力插件化、精简 `Standard (minimal)`、收窄 V3 `nativeHtml` 守卫、前置超节点预算早停、统一迁移至 Rocky Linux 基准 | [assemblies-12-20](../../benchmarks/performance-assemblies-2026-12-20.json)、[real-long-docs-12-20](../../benchmarks/performance-real-long-docs-2026-12-20.json)、[overview-12-20](../../benchmarks/performance-overview-2026-12-20.json) |
| 2026-12-22（0.12.0 / `624f716` / Rocky 基线） | Compiler V3 HTML Islands 生成与 React 渲染、代码与公式高亮延迟、初始样式与渐进渲染精简、Worker 传输优化 | [assemblies-12-22](../../benchmarks/performance-assemblies-2026-12-22.json)、[real-long-docs-12-22](../../benchmarks/performance-real-long-docs-2026-12-22.json)、[overview-12-22](../../benchmarks/performance-overview-2026-12-22.json) |
| 2026-12-25（`0.12.2` / `dc67f3d` / Rocky 基线） | 内嵌 Base64 图片预算隔离与源码复用、LCP 测量与 IR 预备 Worker 渲染、PDF/打印对齐、能力清单与 CLI | [assemblies-12-25](../../benchmarks/performance-assemblies-2026-12-25.json)、[real-long-docs-12-25](../../benchmarks/performance-real-long-docs-2026-12-25.json)、[overview-12-25](../../benchmarks/performance-overview-2026-12-25.json)、[lcp-base64-12-25](../../benchmarks/performance-lcp-base64-2026-12-25.json) |
