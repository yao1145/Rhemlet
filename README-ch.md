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

## Reactive · 一个滑块，整页响应

把上面的例子粘进[在线编辑器](https://yaozi.raricy.com/)，把频率从 **2 Hz** 调到 **3 Hz**。正文里的周期数从 **4** 变成 **6**。再数数图里的波峰。

[![左边是 Markdown 源码，右边是实时预览。频率从 1 Hz 升到 5 Hz，正文和曲线显示的周期数从 2 增至 10。](demonstration/assets/wave.gif)](https://yaozi.raricy.com/)

`bind="f"` 给滑块起了个名字。正文用 `{{ f * 2 }}` 计算周期数，公式用同一个 `f` 画出曲线。

## Extensive · 课堂、AI 对话与数据报告

### 课堂教学 · 八条正弦波能拼出方波吗？

让学生先猜一猜，增加谐波能不能消除跳跃点附近的尖峰。再把保留项数从 1 调到 8，移动观察点，比较曲线在平坦处和跳跃点附近的变化。最后用随堂题检验自己的判断。[打开傅里叶级数课件源码](examples/local/scenarios/classroom-zh.reactive.md)

![从 1 项增加到 8 项，橙色的傅里叶部分和逐渐逼近蓝色方波，移动观察点可读出对应的值。](demonstration/assets/fourier.gif)

### AI 输出 · 让读者直接改答案里的假设

> 每人 100 美元，帮我估算活动费用。用 ReactiveMD 写一份报价，让我能把人数从 1 调到 20。

下面的演示用模拟数据分段送入模型回复，ReactiveMD 边接收边显示。报价生成后，把人数从 8 改成 12，总价就从 800 美元变成 1,200 美元。这个过程在浏览器里完成，无需再次请求模型。[用模拟输出试流式预览](examples/integration/streaming/main.js) · [接入聊天会话](examples/integration/chat-session/index.mjs)

![模拟流式生成活动报价，人数从 8 调到 12，总价从 800 美元变为 1,200 美元。](demonstration/assets/quote.gif)

### 数据展示 · 筛选样本后，均值变了多少？

一份实验报告记录了 10、20、30 三个测量值。把筛选下限从 20 调到 10，样本 A 重新出现在表格和折线图里，均值从 25 降到 20。读者能直接看到哪些数据影响了结论。[查看样本报告源码](examples/local/structured-samples.reactive.md)

![筛选下限从 20 降至 10，样本 A 出现在表格和折线图里，均值从 25 变成 20。](demonstration/assets/report.gif)

### 更多玩法

| [活动预算怎么算？](examples/local/minimal-budget.reactive.md) | [钱都花在哪儿了？](examples/local/zh/charts.reactive.md) |
| --- | --- |
| ![活动方案、参加人数和预算滑块](demonstration/assets/budget.png) | ![环形图展示总计 620 的四项费用占比](demonstration/assets/share.png) |
| 让客户自己选方案、改人数。报价会重新计算，超出预算时还会出现提示。 | 把 Markdown 表格放进 `<chart>` 就能画图。在单元格里写表达式，还能让读者比较团队扩招后各方案的费用。 |

- **让读者自己走一遍流程。** 点击流程图中的节点，查看这一步发生了什么。[查看交互流程图](examples/local/zh/diagram.reactive.md)。
- **给 Markdown 加一个自己的标签。** 把 React 组件接入文档变量，再放进编辑器的插入菜单。[编写组件](docs/integration/component-development-ch.md)。

## Portable · 一个文件，离线也能玩

从在线编辑器导出交互式 HTML，发给学生。即使教室里没有网络，每个人都能用浏览器打开文件，拖动滑块，观察波形。下次备课时，继续编辑原来的 `.reactive.md` 文件。

习惯用命令行的话，把上面的示例保存为 `wave.reactive.md`，用 Node.js 22.12 或更高版本运行下面两条命令。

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
