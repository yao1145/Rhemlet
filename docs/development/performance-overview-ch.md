# 性能测试总览

**中文** · [English](performance-overview-en.md)

本文记录 ReactiveMD 当前的性能基线，重点展示 2026-12-20 在统一 Linux 服务器上测得的最新完整矩阵，包括跨装配浏览器冷启动、三份真实超长文档（Compiler V3）、45 项编译压力场景、24 种块编辑、Worker 传输、运行时更新与持续编辑内存。历史 Windows 轮次的原始摘要保留在 `benchmarks/` 目录中，文末仅保留演进脉络。

## 一、测量环境与口径

自 2026-12-20 起，性能矩阵固定在同一台独立 Linux 服务器 `rocky` 上串行运行，避免开发机后台进程造成的波动。

- **测试环境**：Rocky Linux x64，Intel Xeon Processor (Skylake, IBRS)，4 vCPU，3.6 GiB RAM，Node v22.23.5，无头 Chromium 156.0.8078.4，视口 1440×1000。
- **被测版本**：`reactive-md 0.12.0` 候选（原始摘要记录为版本号上调前的包版本 `0.11.3`），包含 Lite 引擎插件化、精简 `Standard (minimal)`、收窄后的 V3 `nativeHtml` 守卫与前置超节点预算早停。
- **精简摘要**：[跨装配冷启动](../../benchmarks/performance-assemblies-2026-12-20.json)、[真实超长文档 V3](../../benchmarks/performance-real-long-docs-2026-12-20.json)、[10 阶段完整矩阵](../../benchmarks/performance-overview-2026-12-20.json)。
- **统计口径**：Node 压力场景使用独立子进程（1 GiB 老生代上限）；通常预热 3 次、测量 15 次，浏览器 Worker 为 2 次预热、5 次测量，跨装配冷启动为 1 次预热、9 次交错新上下文，真实长文档为 1 次预热、7 次新上下文。P95 使用最近秩。默认 `compileLocal(source)` 对重复源码复用默认装配快照并返回独立普通数据副本，因此编译压力表的“首次 ms”为新进程冷编译，“稳态中位”反映重复编译路径；带 `-raised` 的场景传入显式预算，每次重新编译。RSS 为进程峰值高水位，GC 后堆为保留量。该服务器单核吞吐低于此前 Windows 开发机，不与历史 Windows 绝对毫秒数直接混比。

## 二、跨装配浏览器冷启动

库侧独立打包体积（`npm run test:lite-size`，React 外部化，Vite 压缩）：`reactive-md/lite` 为 **261.56 KiB** gzip、`reactive-md/lite/compiler` 为 **200.82 KiB** gzip、`reactive-md/react/minimal` 为 **517.14 KiB** gzip。

下表为五种完整应用级 Vite 生产构建（包含应用侧 React/ReactDOM）在全新浏览器上下文中的冷启动与首次交互中位数（60 节文章，9 轮交错采样；`lite-empty` 使用不含组件标签的纯正文表达式文档，其余四组使用同一份含 `<panel>` / `<slider>` / `<number>` / `<toggle>`、GFM 表格、KaTeX 公式与代码块的文档）：

| 装配 | 初始 JS gzip (KiB) | 初始 CSS gzip (KiB) | 路由 | 模块就绪 P50 (ms) | 编译+挂载 P50 (ms) | 首屏挂载 P50 / P95 (ms) | 双帧 P50 / P95 (ms) | 首次交互 P50 (ms) |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| `lite-empty` | 327.99 | 284.88 | `js` | 207.1 | 177.2 | 381.3 / 450.0 | 409.0 / 461.1 | — |
| `lite-minimal-js` | 583.75 | 284.88 | `js` | 382.4 | 356.5 | 735.0 / 886.4 | 798.1 / 943.0 | 60.3 |
| `lite-minimal-v3`（无 `html`） | 632.78 | 284.88 | `rust-blocks` | 389.6 | 358.1 | 731.6 / 818.3 | 795.7 / 881.8 | 57.4 |
| `standard-minimal` | 583.08 | 284.88 | `js` | 382.3 | 348.8 | 737.8 / 773.2 | 804.1 / 876.0 | 49.1 |
| `standard-default` | 776.37 | 292.00 | `auto` | 482.7 | 370.8 | 853.7 / 918.5 | 926.9 / 985.3 | 55.0 |

`standard-minimal` 与手装同能力的 `lite-minimal-js` 体积和端到端时长持平，相比 `standard-default` 减少 **193.3 KiB gzip** 初始 JS，冷启动双帧缩短 **122.8 ms（-13.2%）**。`lite-minimal-v3` 在不装 `html`（`parse5`）插件的前提下稳定命中 `rust-blocks`。

## 三、真实超长文档（Compiler V3）

针对 `test_docs/` 下三份实际超长文档，固定 `backend: 'v3'`，分别在独立 Node 进程与生产 Vite 浏览器上下文（开启 `progressive` 渐进挂载）中测量 7 个样本：

| 文档 | 体积 / UTF-16 字符 | Node 冷编译 / 会话首编 (ms) | Node 稳态编辑 P50 / P95 (ms) | 路由 / 编辑路由 | Node 峰值 RSS (MiB) | 浏览器首屏 DOM P50 (ms) | 浏览器完整 DOM P50 / P95 (ms) | 浏览器双帧 P50 / P95 (ms) | 首次交互 P50 (ms) |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| `Long doc.reactive.md` | 803 KB / 273,631 | 36.8 / 19.7 | 3.7 / 9.8 | `rust-blocks` / `shared-edit` | 190.3 | 94.4 | 187.1 / 219.3 | 210.8 / 238.0 | — |
| `Long md.reactive.md` | 238 KB / 164,774 | 63.7 / 150.0 | 18.5 / 31.5 | `rust-blocks` / `presentation` | 214.0 | 172.3 | 515.7 / 532.7 | 595.4 / 609.7 | — |
| `Multi conponents.reactive.md` | 108 KB / 49,840 | 190.2 / 102.9 | 4.2 / 12.9 | `rust-blocks` / `presentation` | 196.9 | 270.3 | 573.3 / 595.6 | 757.2 / 789.1 | 32.6 |

## 四、全量编译与极限输入（45 场景）

调用公开 `compileLocal()`（默认节点预算 10,000，带 `-raised` 场景为 250,000）：

| 场景 ID | 字符 | 结果 / 节点数 | 首次 ms | 稳态中位 / P95 ms | 首次峰值 RSS MiB |
| --- | ---: | --- | ---: | ---: | ---: |
| plain-10000 | 10000 | 成功 / 2 | 12.14 | 0.02 / 0.05 | 75.00 |
| plain-100000 | 100000 | 成功 / 2 | 16.45 | 0.02 / 0.06 | 73.55 |
| plain-500000 | 500000 | 成功 / 2 | 31.50 | 0.03 / 0.07 | 79.21 |
| plain-1000000 | 1000000 | 成功 / 2 | 36.35 | 0.02 / 0.16 | 79.82 |
| plain-1000001 | 1000001 | local.budget.document | 10.95 | 0.35 / 0.95 | 74.49 |
| article-10 | 1598 | 成功 / 161 | 54.57 | 0.62 / 0.71 | 75.09 |
| article-100 | 15550 | 成功 / 1601 | 60.46 | 3.24 / 5.03 | 76.85 |
| article-600 | 94050 | 成功 / 9601 | 225.62 | 21.46 / 34.14 | 93.33 |
| article-2000 | 315852 | local.budget.nodes | 235.56 | 95.07 / 141.04 | 115.84 |
| article-2000-raised | 315852 | 成功 / 32001 | 364.88 | 160.16 / 228.91 | 118.18 |
| controls-1000 | 68779 | 成功 / 1000 | 54.00 | 7.52 / 9.08 | 80.34 |
| controls-5000 | 352779 | 成功 / 5000 | 713.44 | 57.86 / 80.81 | 130.36 |
| controls-10000 | 707779 | 成功 / 10000 | 1297.08 | 122.24 / 159.83 | 158.32 |
| controls-10001 | 707852 | local.budget.nodes | 145.75 | 77.88 / 100.62 | 95.02 |
| controls-12000 | 853779 | local.budget.nodes | 202.67 | 89.64 / 118.87 | 94.38 |
| controls-10000-raised | 707779 | 成功 / 10000 | 1071.74 | 668.72 / 765.05 | 147.74 |
| controls-12000-raised | 853779 | 成功 / 12000 | 1354.99 | 873.75 / 946.92 | 160.72 |
| shared-controls-5000 | 270000 | 成功 / 5000 | 418.79 | 19.52 / 25.14 | 118.21 |
| conflicting-controls-5000 | 329999 | local.initial.duplicate-peers | 425.06 | 165.82 / 197.88 | 119.58 |
| expressions-1000 | 21960 | 成功 / 4001 | 56.96 | 8.37 / 18.00 | 79.87 |
| expressions-5000 | 113960 | local.budget.nodes | 148.99 | 38.30 / 64.39 | 98.34 |
| expressions-5000-raised | 113960 | 成功 / 20001 | 329.34 | 134.34 / 176.01 | 117.02 |
| paragraphs-1000 | 6000 | 成功 / 2000 | 26.43 | 3.48 / 5.11 | 79.46 |
| paragraphs-5000 | 30000 | 成功 / 10000 | 91.65 | 20.32 / 31.77 | 85.82 |
| paragraphs-10000 | 60000 | local.budget.nodes | 78.52 | 17.58 / 35.45 | 89.06 |
| paragraphs-20000 | 120000 | local.budget.nodes | 125.66 | 30.03 / 45.80 | 85.50 |
| paragraphs-100000 | 600000 | local.budget.nodes | 104.06 | 35.09 / 50.84 | 87.49 |
| paragraphs-100000-raised | 600000 | 成功 / 200000 | 1285.48 | 929.30 / 1237.80 | 242.86 |
| formatted-paragraphs-5000 | 285000 | local.budget.nodes | 166.65 | 87.28 / 110.86 | 102.67 |
| formatted-paragraphs-5000-raised | 285000 | 成功 / 40000 | 251.09 | 102.17 / 150.35 | 107.58 |
| containers-50 | 956 | 成功 / 52 | 34.13 | 0.44 / 0.91 | 73.24 |
| containers-100 | 1906 | 成功 / 102 | 42.96 | 1.43 / 1.91 | 76.78 |
| containers-101 | 1925 | local.budget.nesting | 134.08 | 35.52 / 61.54 | 84.38 |
| containers-1000 | 19006 | local.budget.nesting | 648.98 | 272.93 / 332.82 | 113.70 |
| unclosed-1000 | 9004 | local.budget.nesting | 363.13 | 168.15 / 197.53 | 92.04 |
| markdown-depth-100 | 204 | 成功 / 102 | 65.56 | 0.70 / 0.88 | 76.66 |
| markdown-depth-500 | 1004 | 成功 / 502 | 94.69 | 1.06 / 1.84 | 81.97 |
| markdown-depth-1000 | 2004 | 成功 / 1002 | 164.68 | 1.58 / 3.97 | 87.54 |
| markdown-depth-1500 | 3004 | local.budget.markdown-depth | 74.30 | 12.06 / 16.09 | 83.35 |
| markdown-depth-2000 | 4004 | local.budget.markdown-depth | 102.85 | 17.98 / 36.36 | 84.48 |
| markdown-depth-5000 | 10004 | local.budget.markdown-depth | 171.55 | 27.23 / 40.71 | 95.54 |
| math-1000 | 16000 | 成功 / 2000 | 70.44 | 4.04 / 10.42 | 79.25 |
| table-1000 | 28910 | 成功 / 5008 | 118.00 | 11.15 / 14.59 | 90.79 |
| computed-chain-1000 | 45839 | 成功 / 3 | 167.89 | 3.62 / 4.74 | 88.00 |
| computed-chain-5000 | 237839 | 成功 / 3 | 555.80 | 15.20 / 20.47 | 123.73 |

## 五、长文增量编辑与解析管线

### 不同块类型的长文编辑（24 场景）

目标块置于 1,000 个普通段落中部，独立进程、完整与会话交替测量（含公开独立快照构造）：

| 目标块 | 单块完整 ms | 长文完整 ms | 会话中位 / P95 ms | 最终模式 | 复用块 |
| --- | ---: | ---: | ---: | --- | ---: |
| 普通段落，约 512 字符 | 0.66 | 7.33 | 4.73 / 11.88 | incremental | 1998 |
| 普通段落，约 8 Ki 字符 | 0.67 | 6.24 | 4.22 / 7.58 | incremental | 1998 |
| 格式段落，约 512 字符 | 1.52 | 8.50 | 12.78 / 31.57 | incremental | 1998 |
| 二级标题，约 80 字符 | 0.37 | 7.89 | 4.29 / 9.79 | incremental | 2000 |
| 无序列表，20 项 | 1.45 | 9.19 | 6.17 / 11.19 | incremental | 1998 |
| 无序列表，100 项 | 3.29 | 12.20 | 9.90 / 30.86 | incremental | 1998 |
| 有序列表，20 项 | 2.60 | 9.87 | 5.63 / 9.67 | incremental | 1998 |
| Markdown 表格，20×4 | 1.38 | 10.97 | 13.49 / 37.28 | incremental | 2000 |
| Markdown 表格，100×4 | 4.28 | 10.70 | 13.11 / 29.99 | incremental | 2000 |
| Markdown 表格，200×4 | 7.34 | 14.04 | 15.54 / 19.88 | incremental | 2000 |
| 块引用，10 段 | 6.59 | 11.09 | 11.17 / 22.55 | incremental | 1000 |
| 围栏代码，60 行 | 0.41 | 6.96 | 4.40 / 11.91 | incremental | 1998 |
| 围栏代码，300 行 | 0.94 | 8.33 | 5.22 / 21.28 | incremental | 1998 |
| 缩进代码，60 行 | 0.38 | 8.30 | 15.94 / 46.84 | full | 0 |
| 显示公式，20 项 | 7.17 | 13.14 | 14.83 / 25.24 | incremental | 1998 |
| 显示公式，80 项 | 22.89 | 20.97 | 22.44 / 32.90 | incremental | 1998 |
| 表达式段落，20 个插值 | 1.92 | 11.87 | 9.41 / 26.04 | incremental | 2000 |
| 滑块初值修改 | 0.82 | 9.67 | 10.31 / 30.30 | incremental | 1998 |
| Panel 内部，50 段 | 2.51 | 12.10 | 4.86 / 12.28 | incremental | 2000 |
| ReactiveMD 表格，20×4 | 2.92 | 12.28 | 4.50 / 6.75 | incremental | 2000 |
| 柱状图数据，20 行 | 4.61 | 15.16 | 15.38 / 29.15 | incremental | 2000 |
| Plot 公式，1 条曲线 | 2.45 | 11.76 | 11.88 / 27.21 | incremental | 2000 |
| Diagram 节点正文，20 节点 | 1.66 | 9.56 | 14.99 / 21.58 | incremental | 1998 |
| 围栏定界符修改，60 行代码 | 0.34 | 8.27 | 4.98 / 13.72 | incremental | 1998 |

### 完整编译与会话编辑对照

| 文档 | 完整中位 ms | 会话中位 ms | 首次会话 ms | 编译 / 复用块 | 路由 |
| --- | ---: | ---: | ---: | ---: | --- |
| paragraphs-5000 | 29.87 | 20.04 | 129.60 | 1 / 9998 | `presentation` |
| formatted-paragraphs-1000 | 35.13 | 15.68 | 76.90 | 3 / 1996 | `shared-edit` |
| article-600 | 61.08 | 49.92 | 183.06 | 3 / 3598 | `shared-edit` |
| article-2000 | 148.96 | 182.61 | 293.24 | 3 / 11998 | `shared-edit` |

### 混合解析、纯块规模与上下文恢复

| 混合解析场景 | 中位 / P95 ms | 峰值 RSS MiB | 纯块场景 | 中位 / P95 ms | 峰值 RSS MiB |
| --- | ---: | ---: | --- | ---: | ---: |
| ordinary-1000 | 3.95 / 4.52 | 91.18 | bullet-100 | 5.71 / 8.88 | 85.22 |
| mixed-80 | 9.46 / 16.52 | 105.85 | bullet-500 | 11.98 / 27.06 | 113.78 |
| table-1000 | 18.95 / 34.28 | 122.02 | bullet-1500 | 37.66 / 73.21 | 138.26 |
| component-table-500 | 9.99 / 15.03 | 92.74 | table-100 | 4.69 / 12.51 | 88.99 |
| component-dynamic-table-500 | 6.04 / 14.62 | 92.65 | table-500 | 14.29 / 28.16 | 123.06 |
| controls-5000 | 54.35 / 98.05 | 144.32 | table-1000 | 31.89 / 57.14 | 135.61 |
| indented-line-16000 | 0.04 / 0.06 | 76.20 | component-table-100 | 7.98 / 22.05 | 91.11 |
| indented-line-64000 | 0.04 / 0.06 | 78.94 | component-table-500 | 19.85 / 40.77 | 125.34 |
| indented-line-256000 | 0.04 / 0.06 | 80.07 | — | — | — |
| over-budget-list-50000 | 25.99 / 29.88 | 106.90 | — | — | — |

连续 200 次修改组件上下文后再编辑正文：上下文编辑中位 / P95 为 **8.55 / 17.93 ms**（最大重编译 1 块），恢复正文 **12.34 ms**（重编译 1 块、复用 2,002 块）。

## 六、Worker 传输、行级补丁与运行时阶段

### 行级复用与补丁成本（Node Worker handler）

| 场景 | Worker 中位 ms | 编译 ms | 编码 ms | 克隆 ms | 补丁应用 ms | 响应 B | 共享节点 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| list-equal | 29.67 | 20.00 | 8.00 | 0.09 | 2.57 | 907 | 6001 |
| list-shift | 14.71 | 10.00 | 5.00 | 0.75 | 3.08 | 24184 | 3005 |
| table-equal | 12.77 | 6.00 | 6.00 | 0.09 | 0.97 | 890 | 3508 |
| table-shift | 10.74 | 6.00 | 4.00 | 0.47 | 1.47 | 12693 | 1761 |
| dynamic-list-equal | 46.28 | 30.00 | 17.00 | 0.14 | 3.17 | 957 | 8002 |
| dynamic-list-shift | 51.58 | 37.00 | 14.00 | 0.88 | 4.93 | 24283 | 4007 |
| dynamic-table-equal | 14.97 | 9.00 | 5.00 | 0.10 | 1.03 | 950 | 3509 |
| dynamic-table-shift | 16.63 | 9.00 | 5.00 | 0.45 | 1.53 | 12759 | 1762 |
| paragraphs-equal | 0.63 | 0.00 | 0.00 | 0.06 | 0.54 | 887 | 1602 |
| paragraphs-shift | 2.04 | 1.00 | 1.00 | 0.62 | 0.86 | 19269 | 802 |
| list-rewrite | 53.86 | 9.00 | 45.00 | 6.42 | 10.65 | 203342 | 3004 |

### 真实浏览器模块 Worker

| 场景 | Worker 中位 / P95 ms | 往返中位 / P95 ms | 结果 |
| --- | ---: | ---: | --- |
| article-100 | 2.10 / 3.60 | 9.80 / 16.70 | 成功 |
| article-600 | 19.20 / 24.70 | 75.50 / 77.00 | 成功 |
| controls-1000 | 6.10 / 7.90 | 17.80 / 22.20 | 成功 |
| controls-5000 | 42.70 / 50.10 | 132.10 / 143.00 | 成功 |
| controls-10000 | 79.70 / 104.10 | 233.10 / 268.60 | 成功 |
| paragraphs-5000 | 21.00 / 23.50 | 57.80 / 65.50 | 成功 |
| plain-1000000 | 0.60 / 1.10 | 40.00 / 44.90 | 成功 |
| markdown-depth-500 | 1.60 / 2.40 | 4.70 / 6.70 | 成功 |
| markdown-depth-1000 | — | — | `RangeError`（原生 `postMessage` 调用栈上限） |
| markdown-depth-2000 | 14.40 / 17.00 | 14.60 / 17.20 | `local.budget.markdown-depth` |

协议恢复检查（`protocol`）全部通过，覆盖旧 Worker、乱序响应、失效基线、损坏补丁、选项切换、取消准备与并发提交。

### 运行时、公式与可视化更新（Chromium Vite 夹具）

| 阶段 | 中位 ms | P95 ms |
| --- | ---: | ---: |
| compile:interactive-article | 2.1000 | 3.3000 |
| update:runtime-set | 0.0006 | 0.0016 |
| plot:3-curves-200-samples | 0.8450 | 1.5600 |
| render:final | 14.1000 | 24.8000 |
| interaction:update-plot-render | 29.3000 | 36.3000 |
| render:footnote-list | 4.2000 | 5.9000 |
| locality:100-sections | 12.6000 | 15.3000 |
| locality:1-section | 5.4000 | 10.4000 |
| locality:unreferenced | 5.1000 | 7.7000 |
| visuals:10-tables | 36.1000 | 64.5000 |
| visuals:1-table | 7.7000 | 14.5000 |
| visuals:unreferenced | 4.4000 | 8.5000 |
| charts:4-charts | 27.8000 | 39.4000 |
| charts:1-chart | 8.9000 | 15.2000 |
| charts:unreferenced | 3.0000 | 3.9000 |

## 七、持续编辑内存与当前边界

### 持续编辑内存（Node 显式 GC）

| 场景 | 次数 / 规模 | GC 后保留堆 MiB | 释放会话后 MiB | 稳态堆增长 MiB | 墙钟 s |
| --- | --- | ---: | ---: | ---: | ---: |
| longEdit | 500 次 | 16.304 | 13.685 | -0.923 | 11.63 |
| longRows | 500 次 | 14.446 | 12.252 | -1.013 | 5.52 |
| cacheEviction | 260 次 | 22.862 | 13.521 | — | 4.49 |
| rapidDocumentReset | 120 次 | 15.403 | 14.299 | — | 1.15 |
| longText | 1,000,000 字符 | 14.548 | 14.522 | — | 0.29 |
| manyComponents | 5,000 控件 / 352,779 字符 | 30.095 | 13.974 | — | 0.97 |
| deepContainers | 1,000 / 1,001 层 | — | 13.692 | — | 0.42 |

### 当前边界

- **冷启动主导项**：浏览器首屏端到端耗时由模块加载与 React/Layout 主导；`standard-minimal` 相比 `standard-default` 减少 193.3 KiB gzip 初始 JS，冷启动双帧缩短 122.8 ms。
- **超预算拒绝**：前置节点预算早停后，`paragraphs-100000`、`formatted-paragraphs-5000`、`article-2000`、`over-budget-list-50000` 等大输入拒绝均已收敛到 18–95 ms；容器嵌套超限（`containers-1000`）仍需线性扫描完整标签栈。
- **超大文章增量窗口**：`article-2000`（315K 字符）的 3 块 `shared-edit` 增量编辑（182.61 ms）略慢于 fresh 完整编译（148.96 ms）；普通段落追加走 1 块 `presentation` 路由（`paragraphs-5000` 20.04 ms vs 29.87 ms）。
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
