# ReactiveMD

[English](README.md) · [在线体验](https://yaozi.raricy.com/) · [示例集](examples/local/README-ch.md) · [文档](docs/README-ch.md) · [npm](https://www.npmjs.com/package/reactive-md)

**在读者设备上运行的交互式 Markdown 文档。**

ReactiveMD（RMD）让一篇普通的 Markdown 文档变成一个小应用。作者在文中用标签和表达式为输入控件命名，把它们接到实时计算、图表、表格、流程图、测验和函数曲线上。读者打开文档就能交互，无需注册账号、搭建服务器或运行构建命令。写完后，导出一个 HTML 文件，离线也能用。

https://github.com/user-attachments/assets/4c66e777-670a-467e-9e00-bf6b8dd79209

**[打开在线编辑器 →](https://yaozi.raricy.com/)**　·　[下载原版（1080p，60 fps）](https://github.com/yao1145/ReactiveMD/raw/refs/heads/main/demonstration/ReactiveMD-Resonance.mp4)

## Human-friendly · 像写 Markdown 一样写交互

“两秒钟能装下几个波？”写下这个问题，给频率加一个滑块，再把答案写进正文。标题、粗体和 LaTeX 公式都沿用熟悉的写法。

```markdown
# 波形实验室

<slider bind="f" label="频率" initial="2" min="1" max="5" step="0.5">

频率为 **{{ f }} Hz** 时，两秒内有 **{{ f * 2 }} 个周期**。

<plot min="0" max="2" label="波形" x-label="时间 (s)">
$$ y = \sin(2\pi f x) $$
</plot>
```

读懂这三处语法，就能改写上面的例子。

- `<slider bind="f" …>` 放入一个滑块，用 `f` 表示它的当前值。
- `{{ f }}` 把当前值写进正文。双花括号里也能写算式，比如用 `{{ f * 2 }}` 计算两秒内的周期数。
- `<plot>…</plot>` 把 `$$` 包住的 LaTeX 公式画成曲线。公式里的 `f` 和正文里的 `f` 取自同一个滑块。

## Reactive · 拖动、悬停、点选

把上面的例子粘进[在线编辑器](https://yaozi.raricy.com/)，把频率从 **2 Hz** 调到 **3 Hz**。正文里的周期数从 **4** 变成 **6**。再数数图里的波峰。

[![左边是 Markdown 源码，右边是实时预览。频率从 1 Hz 升到 5 Hz，正文和曲线显示的周期数从 2 增至 10。](demonstration/assets/wave.gif)](https://yaozi.raricy.com/)

### Timeline · 哪些任务可以同时做？

把鼠标移到任务条上，或按 Tab 键逐项查看备注。整理参考资料要用 15 分钟，刚好可以穿插在撰写主体的 25 分钟里。[查看 45 分钟工作计划](examples/local/zh/planning.reactive.md)

![依次选中四项任务，时间轴下方显示对应备注，撰写主体和整理参考资料的时段重叠。](demonstration/assets/timeline.gif)

### Diagram · 报价是怎么算出来的？

把人数从 4 调到 8，再依次点选「输入」「计算」「显示」。沿着箭头就能看到人数如何乘上单价 80，得到总价 640。[查看交互流程图源码](examples/local/showcase/zh/flow.reactive.md)

![人数变化时三个节点同步更新，点击计算节点可查看 8 × 80 的计算过程。](demonstration/assets/diagram.gif)

## Extensive · 课堂、AI 对话与数据报告

### 课堂教学 · 八条正弦波能拼出方波吗？

让学生先猜一猜，增加谐波能不能消除跳跃点附近的尖峰。再把保留项数从 1 调到 8，移动观察点，比较曲线在平坦处和跳跃点附近的变化。最后用随堂题检验自己的判断。[打开傅里叶级数课件源码](examples/local/scenarios/classroom-zh.reactive.md)

![从 1 项增加到 8 项，橙色的傅里叶部分和逐渐逼近蓝色方波，移动观察点可读出对应的值。](demonstration/assets/fourier.gif)

### AI 输出 · 让读者直接改答案里的假设

> 每人 100 美元，帮我估算活动费用。用 ReactiveMD 写一份报价，让我能把人数从 1 调到 20。

下面的演示用模拟数据分段送入模型回复，ReactiveMD 边接收边显示。报价生成后，把人数从 8 改成 12，总价就从 800 美元变成 1,200 美元。这个过程在浏览器里完成，无需再次请求模型。[用模拟输出试流式预览](examples/integration/streaming/main.js) · [接入聊天会话](examples/integration/chat-session/index.mjs)

![模拟流式生成活动报价，人数从 8 调到 12，总价从 800 美元变为 1,200 美元。](demonstration/assets/quote.gif)

### 数据报告 · 社交媒体带来的访问量什么时候超过了搜索？

把滑块从 3 月拖到 12 月。看左侧面积图，7 月的社交媒体访问量超过了搜索。再看右侧环形图，截至 7 月，累计访问量也反超了吗？两张图共用同一份模拟数据，覆盖 12 个月、3 个流量来源。[查看网站流量报告源码](examples/local/recipes/traffic.reactive.md)

![统计区间从第一季度扩展到全年，面积图显示三种来源的月度变化，环形图显示累计占比。](demonstration/assets/report.gif)

### 更多玩法

**[Sci-Fi 科幻主题](https://yaozi.raricy.com/?example=sci-fi-theme)** · 在轨道站控制台上调整乘员人数，观察每月开支和负载等级的变化。[查看主题源码](examples/sci-fi-theme/README-ch.md)

[![科幻主题的轨道站控制台，包含乘员人数滑块和年度计费开关。](demonstration/assets/sci-fi.png)](https://yaozi.raricy.com/?example=sci-fi-theme)

| [比特币插件](https://yaozi.raricy.com/?example=network-questionnaire) | [2048 插件](https://yaozi.raricy.com/?example=games) |
| --- | --- |
| ![BTC/USDT 行情卡片，显示 24 小时最高价、最低价和成交额。](demonstration/assets/bitcoin.png) | ![2048 棋盘、分数和方向按钮。](demonstration/assets/2048.png) |
| `<bitcoin>` 通过宿主提供的 WebSocket 连接实时更新 BTC/USDT 行情。[插件源码](https://github.com/yao1145/ReactiveMD-Demo/blob/main/plugin/bitcoin/README-ch.md) | 点击 `<game-2048>` 棋盘，用方向键或滑动手势合并相同数字。[插件源码](examples/game-2048-package/README-ch.md) |

[试算活动预算](examples/local/minimal-budget.reactive.md) · [编写自己的组件](docs/integration/component-development-ch.md)

## Portable · 从导入数据到分享文档

在[在线编辑器](https://yaozi.raricy.com/)中导入 **CSV 文件**或由对象数组组成的 **JSON 文件**，数据会以可编辑的快照写入文档。加上图表、选好统计区间，就可以按用途导出。

| 导出格式 | 适合这样用 |
| --- | --- |
| 交互式 HTML | 把一个文件发给读者，离线打开也能拖动滑块，探索数据。 |
| [PDF（预览版）](docs/integration/pdf-export-ch.md) | 把选定参数下的数值和图表固定下来，方便打印或归档。 |
| Markdown 源文档 | 下载可编辑的 `.md` 文件，交给同事修改公式，或用 Git 管理版本。 |

习惯用命令行的话，把开头的波形示例保存为 `wave.reactive.md`，用 Node.js 22.12 或更高版本运行下面两条命令。

```sh
npm install reactive-md@0.12.1
npx reactive-md build wave.reactive.md -o wave.html
```

用浏览器打开 `wave.html` 就能试。需要固定画面时，在构建命令末尾加上 `--mode static`。[导出指南](docs/integration/shareable-export-ch.md)

<details>
<summary><strong>在 React 19 中嵌入同一篇文档</strong></summary>

把 Markdown 字符串传给 `source`。

```tsx
import { LocalReactiveDocument } from 'reactive-md/react'
import 'reactive-md/styles.css'

export function Article({ source }: { source: string }) {
  return <LocalReactiveDocument source={source} />
}
```

[React 接入](docs/integration/local-integration-ch.md) · [源码编辑器](docs/integration/editor-ch.md) · [编译器](docs/integration/compiler-ch.md)

</details>

---

[写第一篇文档](docs/guides/local-guide-ch.md) · [语法速查](docs/reference/local-interaction-syntax-ch.md) · [性能实测](docs/development/performance-overview-ch.md) · [版本兼容性](docs/compatibility/compatibility-ch.md) · [0.12.1 发布说明](docs/releases/release-0.12.1-ch.md)

本仓库维护语言引擎。[编辑器](https://github.com/yao1145/ReactiveMD-Editor)和[在线演示站](https://github.com/yao1145/ReactiveMD-Demo)各有独立仓库。

[参与贡献](CONTRIBUTING-ch.md) · [安全策略](SECURITY-ch.md) · [更新日志](CHANGELOG-ch.md) · [MIT 许可证](LICENSE)

<h2 align="center"><a href="https://yaozi.raricy.com/">Ready to explore? Try ReactiveMD!</a></h2>
