# PDF 导出（预览）

**中文** · [English](pdf-export-en.md)

**预览。** PDF 导出目前是预览功能。版式、分页与打印诊断仍有缺陷，行为可能随版本调整。

静态 PDF（`--format pdf`）使用 Chromium 将静态 HTML 排版为分页文档。它与 HTML 导出共用 React 渲染，使用所选状态计算条件内容、插值、表格、公式和图表。

## 环境要求

PDF 导出按需加载 `reactive-md/pdf`。在执行构建的项目中安装可选打印引擎：

```sh
npm install playwright
npx playwright install chromium
```

HTML 构建、`lint` 和 `migrate` 不需要 Playwright。

## CLI

```sh
reactive-md build doc.reactive.md -o doc.pdf --format pdf
reactive-md build doc.reactive.md -o doc.pdf --format pdf --pdf-margin 12mm
reactive-md build doc.reactive.md -o doc.pdf --format pdf --pdf-paper Letter --pdf-landscape --pdf-background off
```

PDF 构建使用静态模式。`--pdf-paper`、`--pdf-landscape`、`--pdf-margin` 和 `--pdf-background` 控制页面。`--state-file`、`--assets`、`--asset-root`、`--locale`、`--color-scheme`、`--title`、`--strict` 和 `--project-root` 与 HTML 构建一致。公共选项与退出码见[分享与静态导出](shareable-export-ch.md)。

`--pdf-margin` 覆盖打印样式表中的页边距。Chromium 无法解码图片时，CLI 会发出警告；加上 `--strict` 会终止导出。警告代码为 `local.pdf.image-decode`。

## Node API

`reactive-md/pdf` 的 `renderLocalPdf(html, options)` 接收准备好的静态 HTML，返回 PDF 字节。选项包括 `format`、`landscape`、`margin`、`printBackground`、`strict` 和 `onDiagnostic`。入口见[公开接口参考](../reference/public-api-ch.md#reactive-mdpdf)。

HTML 由 `renderLocalStaticDocument` 与 `createShareableHtml` 生成，流程见[分享与静态导出](shareable-export-ch.md)。

## 打印版式与视觉一致性

`renderLocalPdf` 在打印前关闭 Chromium 默认页眉页脚（`displayHeaderFooter: false`），清空 `document.title`，并移除 `reactive-md-*` 与 `generator` 元信息标签。`reactive-md/print.css` 在保留 `18mm 16mm` 页边距的同时将全部 `@page` 页边盒设为 `content: ""`，使浏览器打印对话框同样输出无页眉页脚、无 RMD 标记的干净页面。

静态 HTML 与 PDF 导出在各组件上与默认浅色主题渲染保持一致：

- **表单控件与折叠面板**：滑块、区间滑块、文本/数字/日期输入框、开关、复选框、下拉选择、分段与胶囊选择器、单选组、多选列表、核对清单、计数器、计时器、二维坐标、测验、`<disclosure>`/`<details>` 与 Markdown 任务列表均以只读视觉形态呈现，不包含 `<input>`、`<select>`、`<textarea>` 或 `<button>` 交互标签。
- **数学公式与代码高亮**：KaTeX 行内与块级公式完整保留 SVG 几何形态（根号、上下括号、长箭头、化学反应箭头），超长块级公式按页宽自动换行；围栏代码块保留语法高亮配色与语言顶栏，仅隐藏复制按钮。
- **卡片底色、可视化与分页**：`<card>`、`<alert>`、徽章、图表、函数图像、时间轴与图例色块按默认浅色主题色板精确打印（`print-color-adjust: exact`）；分页规则保持控件标签与输入框、可视化标题与主体在同一页内。
- **干净正文输出**：`prepareLocalPrintHtml` 与 `reactive-md/print.css` 会移除引擎配置/扩展告警横幅、编译或初始化错误面板、未知或不可用组件占位、组件加载提示、字段/校验错误以及行内错误回退源码（`data-local-fallback`）。承载作者内容本身的源码回退——HTML 文档源码回退（`data-html-fallback="document"`）与扩展 HTML 片段源码块（`data-extended-html="fallback"`）——予以保留；作者的 `<alert>`/`.md-alert` 提示框以及正文中提到的诊断标识符也照常输出。

## 预览范围

- 版式与分页遵循 Chromium 打印引擎，包括其 CSS 打印限制。
- 打印诊断目前覆盖图片解码（`local.pdf.image-decode`）。版式问题不会产生诊断，直接输出。
- PDF 使用静态渲染。文档脚本不执行；未通过静态能力检查的扩展会被拒绝。
