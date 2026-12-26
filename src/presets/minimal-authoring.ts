import type { LocalComponentAuthoring, LocalComponentText } from '../sdk/types';

export type DefaultAuthoringGroupId = 'input' | 'action' | 'layout' | 'data' | 'hint';
export type DefaultAuthoringLocale = 'en' | 'zh';

export interface DefaultAuthoringGroup {
  readonly id: DefaultAuthoringGroupId;
  readonly title: LocalComponentText;
}

/** One default component's localized authoring data. */
export interface DefaultComponentAuthoring {
  readonly title: LocalComponentText;
  readonly description: LocalComponentText;
  readonly category: DefaultAuthoringGroupId;
  /** Locale-keyed insertion templates; `<default>` is not used. */
  readonly insertText: LocalComponentText;
  readonly keywords: Readonly<Record<DefaultAuthoringLocale, readonly string[]>>;
  /** Inline components are inserted without block padding. */
  readonly inline?: boolean;
  /** Part of the legacy extended catalog retained for compatibility. */
  readonly extended?: boolean;
}

export const DEFAULT_AUTHORING_GROUPS: readonly DefaultAuthoringGroup[] = Object.freeze([
  { id: 'input', title: { en: 'Input controls', zh: '输入控件' } },
  { id: 'action', title: { en: 'Interactive tools', zh: '交互工具' } },
  { id: 'layout', title: { en: 'Content layout', zh: '内容组织' } },
  { id: 'data', title: { en: 'Data visualization', zh: '数据可视化' } },
  { id: 'hint', title: { en: 'Feedback', zh: '提示反馈' } },
] as const satisfies readonly DefaultAuthoringGroup[]);

export const AUTHORING_GROUP_IDS = new Set<string>(DEFAULT_AUTHORING_GROUPS.map((group) => group.id));

/** Compact localized authoring entry builder shared with `default-authoring.ts`. */
export const authoringEntry = (
  category: DefaultAuthoringGroupId,
  title: readonly [string, string],
  description: readonly [string, string],
  keywords: readonly [readonly string[], readonly string[]],
  insertText: readonly [string, string],
  flags: { readonly inline?: boolean; readonly extended?: boolean } = {},
): DefaultComponentAuthoring => ({
  title: { en: title[0], zh: title[1] },
  description: { en: description[0], zh: description[1] },
  category,
  keywords: { en: keywords[0], zh: keywords[1] },
  insertText: { en: insertText[0], zh: insertText[1] },
  ...flags,
});

const e = authoringEntry;

/** Authoring entries for the minimal preset components, spliced into `AUTHORING_DATA`. */
export const MINIMAL_AUTHORING_DATA = {
  jump: e('action', ['Jump and anchor', '跳转与锚点'],
    ['Link to a named position in this document.', '跳到当前文档中的指定位置。'],
    [['jump', 'anchor', 'navigation'], ['跳转', '锚点', '导航']],
    [
      '<jump to="{{bind:destination}}" appearance="button" color="#2563eb">View results</jump>\n\n<anchor id="{{bind:destination}}">\n\n{{selection:Results appear here.}}',
      '<jump to="{{bind:destination}}" appearance="button" color="#2563eb">查看结果</jump>\n\n<anchor id="{{bind:destination}}">\n\n{{selection:结果显示在这里。}}',
    ],
    { extended: true }),
  anchor: e('layout', ['Anchor', '锚点'],
    ['Name a destination for document links.', '为文档内的跳转指定目标位置。'],
    [['anchor', 'target', 'destination'], ['锚点', '目标', '位置']],
    ['<anchor id="{{bind:destination}}">', '<anchor id="{{bind:destination}}">'],
    { extended: true }),
  text: e('hint', ['Inline text style', '行内文字样式'],
    ['Set at least one of color, size or font. Omitted styles are inherited.', '至少填写 color、size、font 中的一项。省略的样式由上下文继承。'],
    [['text', 'color', 'foreground', 'size', 'font'], ['文字', '颜色', '前景', '字号', '字体']],
    ['<text color="#a2273a">{{selection:Important reminder}}</text>', '<text color="#a2273a">{{selection:重要提醒}}</text>'],
    { inline: true, extended: true }),
  section: e('layout', ['Colored section', '正文颜色'],
    ['Apply a shared text color to several paragraphs.', '为一段或多段正文指定统一颜色。'],
    [['section', 'color', 'paragraph'], ['正文', '段落', '颜色']],
    ['<section color="#45536f">\n\n{{selection:Your paragraphs go here.}}\n\n</section>', '<section color="#45536f">\n\n{{selection:在这里填写正文。}}\n\n</section>'],
    { extended: true }),
  slider: e('input', ['Slider', '滑块'],
    ['Drag the slider to choose a number within a range.', '拖动滑块在指定范围内选择一个数值。'],
    [['slider', 'range', 'number', 'drag', 'value'], ['滑块', '范围', '数值', '拖动', '滑动']],
    ['<slider bind="{{bind:amount}}" label="Amount" initial="10" min="0" max="100" step="1">', '<slider bind="{{bind:amount}}" label="数量" initial="10" min="0" max="100" step="1">']),
  number: e('input', ['Number input', '数字输入'],
    ['Enter an exact number with an optional range and step.', '输入精确数字，可限制范围和步长。'],
    [['number', 'numeric', 'input', 'step', 'quantity'], ['数字', '数值', '输入', '步长', '数量']],
    ['<number bind="{{bind:quantity}}" label="Quantity" initial="1" min="0" max="100" step="1">', '<number bind="{{bind:quantity}}" label="数量" initial="1" min="0" max="100" step="1">']),
  input: e('input', ['Single-line text', '单行文本'],
    ['Enter a name, title or other single-line text.', '输入姓名、标题等单行文本。'],
    [['input', 'text', 'single-line', 'field', 'name'], ['文本', '单行', '输入框', '名称', '输入']],
    ['<input bind="{{bind:name}}" label="Name" placeholder="Enter a name">', '<input bind="{{bind:name}}" label="名称" placeholder="请输入名称">']),
  textarea: e('input', ['Multi-line text', '多行文本'],
    ['Enter notes, descriptions or other multi-line text.', '输入说明、备注等多行文字。'],
    [['textarea', 'text area', 'multi-line', 'notes', 'description'], ['文本域', '多行', '说明', '备注', '详细']],
    ['<textarea bind="{{bind:message}}" label="Details" placeholder="Enter details" rows="4">', '<textarea bind="{{bind:message}}" label="详细说明" placeholder="请输入详细说明" rows="4">']),
  toggle: e('input', ['Toggle', '开关'],
    ['Switch a boolean option on or off.', '在开启与关闭之间切换一个布尔选项。'],
    [['toggle', 'switch', 'boolean', 'enable', 'on'], ['开关', '布尔', '启用', '切换', '选项']],
    ['<toggle bind="{{bind:enabled}}" label="Enable option">', '<toggle bind="{{bind:enabled}}" label="启用选项">']),
  date: e('input', ['Date picker', '日期选择'],
    ['Pick a date; the value stays empty until one is chosen.', '选择一个日期，未选择时为空字符串。'],
    [['date', 'calendar', 'picker', 'day'], ['日期', '日历', '时间', '选择']],
    ['<date bind="{{bind:date}}" label="Pick a date">', '<date bind="{{bind:date}}" label="选择日期">']),
  panel: e('layout', ['Parameter panel', '参数面板'],
    ['Group controls in a panel with a restore-defaults button.', '把一组控件包进面板，并附带恢复默认按钮。'],
    [['panel', 'parameters', 'reset', 'form', 'group'], ['面板', '参数', '重置', '表单', '控件']],
    ['<panel title="Parameters">\n{{selection:Sample content}}\n</panel>', '<panel title="参数面板">\n{{selection:示例内容}}\n</panel>']),
  card: e('layout', ['Content card', '内容卡片'],
    ['Organize a self-contained piece of content in a card.', '用卡片组织一段独立内容。'],
    [['card', 'container', 'content', 'section'], ['卡片', '容器', '内容', '区块']],
    ['<card title="Content card">\n{{selection:Sample content}}\n</card>', '<card title="内容卡片">\n{{selection:示例内容}}\n</card>']),
  if: e('layout', ['Conditional section', '条件区域'],
    ['Show the contents only when a condition is true.', '只有条件为真时才显示其中内容。'],
    [['if', 'condition', 'when', 'show', 'visible'], ['条件', '判断', '显示', '当']],
    ['<if when="{{ {{select:true}} }}">\n{{selection:Sample content}}\n</if>', '<if when="{{ {{select:true}} }}">\n{{selection:示例内容}}\n</if>']),
  else: e('layout', ['If/else pair', '条件与否则'],
    ['Insert a complete if/else pair; the else branch shows when the condition is false.', '一次插入完整的 if/else 配对；条件不成立时显示否则分支。'],
    [['else', 'if', 'otherwise', 'fallback', 'condition', 'branch'], ['否则', '如果', '其他', '分支', '条件', '配对']],
    [
      '<if when="{{ {{select:true}} }}">\n{{selection:Sample content}}\n</if>\n<else>\n{{selection:Alternative content}}\n</else>',
      '<if when="{{ {{select:true}} }}">\n{{selection:示例内容}}\n</if>\n<else>\n{{selection:否则内容}}\n</else>',
    ]),
  alert: e('hint', ['Alert', '提示框'],
    ['Highlight info, success, warning or error messages with different tones.', '用不同语气突出普通、成功、警告或错误信息。'],
    [['alert', 'notice', 'warning', 'error', 'info', 'message'], ['提示', '警告', '错误', '通知', '信息', '消息']],
    ['<alert tone="info" title="Notice">\n{{selection:Sample content}}\n</alert>', '<alert tone="info" title="提示">\n{{selection:示例内容}}\n</alert>']),
  badge: e('hint', ['Badge', '徽标'],
    ['Show a short status marker inside a sentence.', '在句子里显示一个简短状态标记。'],
    [['badge', 'label', 'status', 'inline', 'tag'], ['徽标', '标签', '状态', '行内', '标记']],
    ['<badge tone="success">Badge</badge>', '<badge tone="success">标签</badge>'],
    { inline: true }),
} as const satisfies Readonly<Record<string, DefaultComponentAuthoring>>;

export function toManifestAuthoring(data: DefaultComponentAuthoring | undefined): LocalComponentAuthoring | undefined {
  if (!data) return undefined;
  const insertText = data.insertText.en;
  if (typeof insertText !== 'string' || insertText.trim() === '') return undefined;
  return {
    title: data.title,
    description: data.description,
    category: AUTHORING_GROUP_IDS.has(data.category) ? data.category : undefined,
    insertText,
  } as LocalComponentAuthoring;
}

export const minimalManifestAuthoring = (name: string): LocalComponentAuthoring | undefined =>
  Object.hasOwn(MINIMAL_AUTHORING_DATA, name)
    ? toManifestAuthoring(MINIMAL_AUTHORING_DATA[name as keyof typeof MINIMAL_AUTHORING_DATA])
    : undefined;
