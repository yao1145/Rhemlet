# Rhemlet

[![npm version](https://img.shields.io/npm/v/%40rhemlet%2Fengine?logo=npm&logoColor=white&color=cb3837)](https://www.npmjs.com/package/@rhemlet/engine)
[![MIT license](https://img.shields.io/github/license/yao1145/Rhemlet?color=168579)](LICENSE)
[![CI](https://img.shields.io/github/actions/workflow/status/yao1145/Rhemlet/ci.yml?branch=main&label=CI)](https://github.com/yao1145/Rhemlet/actions/workflows/ci.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

[English](README.md) · [在线体验](https://yaozi.raricy.com/) · [示例集](examples/local/README-ch.md) · [文档](docs/README-ch.md) · [快速开始](#快速开始)

**在读者设备上运行的交互式 Markdown 文档。**

Rhemlet为 Markdown 增加了输入控件、表达式和交互组件。作者可以在同一份文档中编写正文、定义计算规则、绘制图表和流程图，或嵌入测验。交互逻辑在读者的浏览器中运行。文档可导出为单个 HTML 文件，读者无需注册账号、部署服务或执行构建即可离线使用。

https://github.com/user-attachments/assets/d7b49def-a03e-425f-8868-b2d92a9e7bd5

**[打开在线编辑器 →](https://yaozi.raricy.com/)**　·　[观看视频（1:24，720p）](https://raw.githubusercontent.com/yao1145/Rhemlet/main/demonstration/Rhemlet-Resonance-Web.mp4)　·　[下载视频（1080p，60 fps）](https://github.com/yao1145/Rhemlet/raw/refs/heads/main/demonstration/Rhemlet-Resonance.mp4)

## 快速开始

### 在线编辑器

打开在线编辑器中的[交互式课件](https://yaozi.raricy.com/?example=classroom)，修改源码、实时预览并导出 HTML。

### 命令行

将[波形示例](#human-friendly--markdown-语法与表达式)保存为 `wave.rmd`，使用 Node.js 22.12 或更高版本运行以下命令。

```sh
npm install @rhemlet/engine
npx rhemlet build wave.rmd -o wave.html
```

命令行工具默认生成交互式 HTML 文件。添加 `--mode static` 可导出静态快照。[导出指南](docs/integration/shareable-export-ch.md)

<details>
<summary><strong>React 19 集成</strong></summary>

在 React 19 项目中安装 `@rhemlet/engine`。

```sh
npm install @rhemlet/engine
```

`LocalReactiveDocument` 通过 `source` 属性接收 Markdown 源码，负责文档的编译与渲染。

```tsx
import { LocalReactiveDocument } from '@rhemlet/engine/react'
import '@rhemlet/engine/styles.css'

export function Article({ source }: { source: string }) {
  return <LocalReactiveDocument source={source} />
}
```

[React 接入](docs/integration/local-integration-ch.md) · [源码编辑器](docs/integration/editor-ch.md) · [编译器](docs/integration/compiler-ch.md)

</details>

## Human-friendly · Markdown 语法与表达式

Rhemlet 用 HTML 风格的标签声明组件，用双花括号在正文中嵌入表达式。下面的示例用同一个频率参数计算周期数并绘制正弦曲线。

```markdown
# 波形实验室

<slider bind="f" label="频率" initial="2" min="1" max="5" step="0.5">

频率为 **{{ f }} Hz** 时，两秒内有 **{{ f * 2 }} 个周期**。

<plot min="0" max="2" label="波形" x-label="时间 (s)">
$$ y = \sin(2\pi f x) $$
</plot>
```

- **参数绑定**　`bind="f"` 将滑块的当前值绑定到参数 `f`。
- **表达式**　`{{ f }}` 显示参数值，`{{ f * 2 }}` 计算两秒内的周期数。
- **函数绘图**　`<plot>` 读取 `$$` 之间的 LaTeX 公式，在 `min` 和 `max` 指定的区间内绘制曲线。

## Reactive · 参数联动与交互视图

输入值变化时，Rhemlet 会重新计算依赖该值的表达式，并更新相关视图。例如，频率从 2 Hz 调至 3 Hz 时，正文中的周期数从 4 变为 6，曲线同步更新。

[![左边是 Markdown 源码，右边是实时预览。频率从 1 Hz 升到 5 Hz，正文和曲线显示的周期数从 2 增至 10。](demonstration/assets/wave.gif)](https://yaozi.raricy.com/)

### 交互式时间轴

`<timeline>` 将 Markdown 表格渲染为时间轴。每个任务条的位置和长度分别表示开始时间和持续时长。鼠标悬停或键盘聚焦时，时间轴会显示对应的任务备注。[时间轴示例](examples/local/zh/planning.rmd)

![依次选中四项任务，时间轴下方显示对应备注，撰写主体和整理参考资料的时段重叠。](demonstration/assets/timeline.gif)

### 交互式流程图

`<diagram>` 支持动态节点标签和节点选择。标签可以显示输入值和计算结果。选中节点后，组件会更新绑定的参数，文档可据此显示对应的说明。[流程图示例](examples/local/showcase/zh/flow.rmd)

![人数变化时三个节点同步更新，点击计算节点可查看 8 × 80 的计算过程。](demonstration/assets/diagram.gif)

## Extensive · 内置组件与扩展能力

### 交互式课件

公式、函数图像和测验可以组合在同一份课件中。傅里叶级数示例将方波与级数部分和绘制在同一坐标系中，两个滑块分别控制保留项数和求值位置。[傅里叶级数示例](examples/local/scenarios/classroom-zh.rmd)

![从 1 项增加到 8 项，橙色的傅里叶部分和逐渐逼近蓝色方波，移动观察点可读出对应的值。](demonstration/assets/fourier.gif)

### AI 输出的流式渲染

聊天应用可以在模型生成 Rhemlet 的过程中逐步预览文档。生成完成后，控件和计算逻辑在浏览器中运行。下图模拟报价单的流式生成过程，调整人数即可在本地重新计算总价，无需再次调用模型。[流式渲染示例](examples/integration/streaming/main.js) · [聊天会话集成](examples/integration/chat-session/index.mjs)

![模拟流式生成活动报价，人数从 8 调到 12，总价从 800 美元变为 1,200 美元。](demonstration/assets/quote.gif)

### 数据分析与可视化

同一份带类型声明的数据集可以为多个图表、表格和汇总指标提供数据。网站流量报告包含 12 个月、3 个来源的模拟数据。调整统计区间时，面积图、环形图和访问总量同步更新。[流量报告示例](examples/local/recipes/traffic.rmd) · [预算计算示例](examples/local/minimal-budget.rmd)

![统计区间从第一季度扩展到全年，面积图显示三种来源的月度变化，环形图显示累计占比。](demonstration/assets/report.gif)

### 自定义主题

Rhemlet 支持自定义主题，可统一设置字体、颜色、间距和组件样式。宿主应用注册主题后，作者可以在文档开头用 `<theme name="sci-fi">` 这样的声明选择主题。[主题协议](docs/reference/theme-protocol-ch.md) · [Sci-Fi 主题演示](https://yaozi.raricy.com/?example=sci-fi-theme) · [主题源码](examples/sci-fi-theme/README-ch.md)

[![轨道站控制台随乘员人数更新补给路线和费用。开启年度计费后，计费标签页显示全年节省的金额。](demonstration/assets/sci-fi.gif)](https://yaozi.raricy.com/?example=sci-fi-theme)

### 自定义组件插件

Rhemlet 支持通过组件插件定义新的 Markdown 标签。开发者在组件清单中声明属性和参数绑定，用 React 实现渲染与交互。宿主应用注册插件后，作者就能像使用内置组件一样在文档中使用这些标签。[组件插件开发指南](docs/integration/component-development-ch.md)

<a href="https://yaozi.raricy.com/?example=network-questionnaire"><img width="49%" src="demonstration/assets/bitcoin.png" alt="BTC/USDT 行情卡片，显示 24 小时最高价、最低价和成交额。"></a> <a href="https://yaozi.raricy.com/?example=games"><img width="49%" src="demonstration/assets/2048.png" alt="2048 棋盘、分数和方向按钮。"></a>

- **[比特币插件](https://yaozi.raricy.com/?example=network-questionnaire)**　`<bitcoin>` 通过宿主提供的 WebSocket 连接实时更新 BTC/USDT 行情。[插件源码](https://github.com/yao1145/Rhemlet-Demo/blob/main/plugin/bitcoin/README-ch.md)
- **[2048 插件](https://yaozi.raricy.com/?example=games)**　`<game-2048>` 管理游戏状态，支持键盘和触控操作。[插件源码](examples/game-2048-package/README-ch.md)

## Portable · 数据导入与文档导出

[在线编辑器](https://yaozi.raricy.com/)支持导入 CSV 文件和 JSON 对象数组。导入的数据以可编辑的快照保存在文档中，计算和图表可以脱离原始文件运行。

| 导出格式 | 内容与用途 |
| --- | --- |
| 交互式 HTML | 单个文件包含文档内容、样式和运行时，支持离线交互。 |
| [PDF（预览版）](docs/integration/pdf-export-ch.md) | 按选定的参数值生成静态文档，适合打印和归档。 |
| Markdown 源文档 | 可编辑的 `.md` 文件，适合协作编辑和版本管理。 |

## 性能概览

### 多组件文档的版本对比

在同一份多组件文档上，Rhemlet 的完整编译耗时中位数从 0.11.0 的 **55.37 ms** 降至 0.12.1 的 **10.39 ms**，降幅为 **81.2%**。

[![从 0.11.0 到 0.12.1，完整编译中位数从 55.37 ms 降至 10.39 ms，增量编辑从 1.55 ms 降至 1.29 ms。](demonstration/assets/performance-ch.png)](docs/development/performance-overview-ch.md#多组件版本对比)

### Markdown 全文处理

Rhemlet 编译长篇小说和课程笔记的耗时中位数分别为 **4.79 ms** 和 **20.61 ms**。图中按输出类型分组。Rhemlet 生成交互文档，remark-parse 构建 Markdown 语法树，MDX 生成 JavaScript。markdown-it 和 Marked 将 Markdown 转为 HTML 字符串，作为参考基线。

[![圆点表示小说，菱形表示课程笔记。语法树与组件编译和 HTML 输出基线分组展示。](demonstration/assets/markdown-comparison-ch.png)](docs/development/performance-overview-ch.md#全文处理)

### 连续编辑性能

在 273,631 个字符的长篇小说中间连续替换 50 次单个字符，复用编译会话使累计编译耗时从 **256.18 ms** 降至 **56.77 ms**，减少 **77.8%**。单次编译 P95 从 8.51 ms 降至 **1.47 ms**。

[![上图对比完整编译和增量编译的累计耗时。下图按输出类型展示六条路径的单次耗时分布，横轴为对数刻度，深色竖线表示 P95。](demonstration/assets/editing-ch.png)](docs/development/performance-overview-ch.md#单字符连续编辑)

**浏览器调度**　Rhemlet 支持通过 Web Worker 异步编译。在 Edge 中，单独测试 Worker 调度时，帧间隔 P95 为 16.8 ms。在包含受控文本框和预览区的 React 测试页中，帧间隔 P95 为 216.7 ms，50 次输入只产生了一次最终预览更新。[测试方法与完整结果](docs/development/performance-overview-ch.md#本机对比)

## 项目生态

| 项目 | 功能 | 使用入口 |
| --- | --- | --- |
| [Rhemlet](https://github.com/yao1145/Rhemlet) | Markdown 编译器、运行时、React 渲染器与导出工具 | [`@rhemlet/engine`](https://www.npmjs.com/package/@rhemlet/engine) |
| [Rhemlet Editor](https://github.com/yao1145/Rhemlet-Editor) | 基于 CodeMirror 6 的编辑器，提供语法高亮、补全和诊断 | [`@rhemlet/editor`](https://www.npmjs.com/package/@rhemlet/editor) |
| [Rhemlet Playground](https://github.com/yao1145/Rhemlet-Demo) | 在线编辑、示例库与实时预览 | [打开在线编辑器](https://yaozi.raricy.com/) |
| [Rhemlet for VS Code](https://github.com/yao1145/Rhemlet-VSCode) | VS Code 扩展，提供语法高亮、实时预览、诊断与离线导出 | [`rhemlet.rhemlet-vscode`](https://marketplace.visualstudio.com/items?itemName=rhemlet.rhemlet-vscode) |

## 文档

[写第一篇文档](docs/guides/local-guide-ch.md) · [语法速查](docs/reference/local-interaction-syntax-ch.md) · [性能实测](docs/development/performance-overview-ch.md) · [版本兼容性](docs/compatibility/compatibility-ch.md) · [0.12.2 发布说明](docs/releases/release-0.12.2-ch.md)

### 贡献与许可

[参与贡献](CONTRIBUTING-ch.md) · [安全策略](SECURITY-ch.md) · [更新日志](CHANGELOG-ch.md) · [MIT 许可证](LICENSE)

<h2 align="center"><a href="https://yaozi.raricy.com/">Ready to explore? Try Rhemlet!</a></h2>
