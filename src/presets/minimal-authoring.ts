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

/**
 * Authoring entries for the minimal preset components. The default preset
 * splices these into `AUTHORING_DATA` in its canonical order.
 */
export const MINIMAL_AUTHORING_DATA = {
  jump: {
    title: { en: 'Jump and anchor', zh: '跳转与锚点' },
    description: {
      en: 'Link to a named position in this document.',
      zh: '跳到当前文档中的指定位置。',
    },
    category: 'action',
    keywords: { en: ['jump', 'anchor', 'navigation'], zh: ['跳转', '锚点', '导航'] },
    insertText: {
      en: '<jump to="{{bind:destination}}" appearance="button" color="#2563eb">View results</jump>\n\n<anchor id="{{bind:destination}}">\n\n{{selection:Results appear here.}}',
      zh: '<jump to="{{bind:destination}}" appearance="button" color="#2563eb">查看结果</jump>\n\n<anchor id="{{bind:destination}}">\n\n{{selection:结果显示在这里。}}',
    },
    extended: true,
  },
  anchor: {
    title: { en: 'Anchor', zh: '锚点' },
    description: {
      en: 'Name a destination for document links.',
      zh: '为文档内的跳转指定目标位置。',
    },
    category: 'layout',
    keywords: { en: ['anchor', 'target', 'destination'], zh: ['锚点', '目标', '位置'] },
    insertText: {
      en: '<anchor id="{{bind:destination}}">',
      zh: '<anchor id="{{bind:destination}}">',
    },
    extended: true,
  },
  text: {
    title: { en: 'Inline text style', zh: '行内文字样式' },
    description: {
      en: 'Set at least one of color, size or font. Omitted styles are inherited.',
      zh: '至少填写 color、size、font 中的一项。省略的样式由上下文继承。',
    },
    category: 'hint',
    keywords: { en: ['text', 'color', 'foreground', 'size', 'font'], zh: ['文字', '颜色', '前景', '字号', '字体'] },
    inline: true,
    insertText: {
      en: '<text color="#a2273a">{{selection:Important reminder}}</text>',
      zh: '<text color="#a2273a">{{selection:重要提醒}}</text>',
    },
    extended: true,
  },
  section: {
    title: { en: 'Colored section', zh: '正文颜色' },
    description: {
      en: 'Apply a shared text color to several paragraphs.',
      zh: '为一段或多段正文指定统一颜色。',
    },
    category: 'layout',
    keywords: { en: ['section', 'color', 'paragraph'], zh: ['正文', '段落', '颜色'] },
    insertText: {
      en: '<section color="#45536f">\n\n{{selection:Your paragraphs go here.}}\n\n</section>',
      zh: '<section color="#45536f">\n\n{{selection:在这里填写正文。}}\n\n</section>',
    },
    extended: true,
  },
  slider: {
    title: { en: 'Slider', zh: '滑块' },
    description: {
      en: 'Drag the slider to choose a number within a range.',
      zh: '拖动滑块在指定范围内选择一个数值。',
    },
    category: 'input',
    keywords: { en: ['slider', 'range', 'number', 'drag', 'value'], zh: ['滑块', '范围', '数值', '拖动', '滑动'] },
    insertText: {
      en: '<slider bind="{{bind:amount}}" label="Amount" initial="10" min="0" max="100" step="1">',
      zh: '<slider bind="{{bind:amount}}" label="数量" initial="10" min="0" max="100" step="1">',
    },
  },
  number: {
    title: { en: 'Number input', zh: '数字输入' },
    description: {
      en: 'Enter an exact number with an optional range and step.',
      zh: '输入精确数字，可限制范围和步长。',
    },
    category: 'input',
    keywords: { en: ['number', 'numeric', 'input', 'step', 'quantity'], zh: ['数字', '数值', '输入', '步长', '数量'] },
    insertText: {
      en: '<number bind="{{bind:quantity}}" label="Quantity" initial="1" min="0" max="100" step="1">',
      zh: '<number bind="{{bind:quantity}}" label="数量" initial="1" min="0" max="100" step="1">',
    },
  },
  input: {
    title: { en: 'Single-line text', zh: '单行文本' },
    description: {
      en: 'Enter a name, title or other single-line text.',
      zh: '输入姓名、标题等单行文本。',
    },
    category: 'input',
    keywords: { en: ['input', 'text', 'single-line', 'field', 'name'], zh: ['文本', '单行', '输入框', '名称', '输入'] },
    insertText: {
      en: '<input bind="{{bind:name}}" label="Name" placeholder="Enter a name">',
      zh: '<input bind="{{bind:name}}" label="名称" placeholder="请输入名称">',
    },
  },
  textarea: {
    title: { en: 'Multi-line text', zh: '多行文本' },
    description: {
      en: 'Enter notes, descriptions or other multi-line text.',
      zh: '输入说明、备注等多行文字。',
    },
    category: 'input',
    keywords: { en: ['textarea', 'text area', 'multi-line', 'notes', 'description'], zh: ['文本域', '多行', '说明', '备注', '详细'] },
    insertText: {
      en: '<textarea bind="{{bind:message}}" label="Details" placeholder="Enter details" rows="4">',
      zh: '<textarea bind="{{bind:message}}" label="详细说明" placeholder="请输入详细说明" rows="4">',
    },
  },
  toggle: {
    title: { en: 'Toggle', zh: '开关' },
    description: {
      en: 'Switch a boolean option on or off.',
      zh: '在开启与关闭之间切换一个布尔选项。',
    },
    category: 'input',
    keywords: { en: ['toggle', 'switch', 'boolean', 'enable', 'on'], zh: ['开关', '布尔', '启用', '切换', '选项'] },
    insertText: {
      en: '<toggle bind="{{bind:enabled}}" label="Enable option">',
      zh: '<toggle bind="{{bind:enabled}}" label="启用选项">',
    },
  },
  date: {
    title: { en: 'Date picker', zh: '日期选择' },
    description: {
      en: 'Pick a date; the value stays empty until one is chosen.',
      zh: '选择一个日期，未选择时为空字符串。',
    },
    category: 'input',
    keywords: { en: ['date', 'calendar', 'picker', 'day'], zh: ['日期', '日历', '时间', '选择'] },
    insertText: {
      en: '<date bind="{{bind:date}}" label="Pick a date">',
      zh: '<date bind="{{bind:date}}" label="选择日期">',
    },
  },
  panel: {
    title: { en: 'Parameter panel', zh: '参数面板' },
    description: {
      en: 'Group controls in a panel with a restore-defaults button.',
      zh: '把一组控件包进面板，并附带恢复默认按钮。',
    },
    category: 'layout',
    keywords: { en: ['panel', 'parameters', 'reset', 'form', 'group'], zh: ['面板', '参数', '重置', '表单', '控件'] },
    insertText: {
      en: '<panel title="Parameters">\n{{selection:Sample content}}\n</panel>',
      zh: '<panel title="参数面板">\n{{selection:示例内容}}\n</panel>',
    },
  },
  card: {
    title: { en: 'Content card', zh: '内容卡片' },
    description: {
      en: 'Organize a self-contained piece of content in a card.',
      zh: '用卡片组织一段独立内容。',
    },
    category: 'layout',
    keywords: { en: ['card', 'container', 'content', 'section'], zh: ['卡片', '容器', '内容', '区块'] },
    insertText: {
      en: '<card title="Content card">\n{{selection:Sample content}}\n</card>',
      zh: '<card title="内容卡片">\n{{selection:示例内容}}\n</card>',
    },
  },
  if: {
    title: { en: 'Conditional section', zh: '条件区域' },
    description: {
      en: 'Show the contents only when a condition is true.',
      zh: '只有条件为真时才显示其中内容。',
    },
    category: 'layout',
    keywords: { en: ['if', 'condition', 'when', 'show', 'visible'], zh: ['条件', '判断', '显示', '当'] },
    insertText: {
      en: '<if when="{{ {{select:true}} }}">\n{{selection:Sample content}}\n</if>',
      zh: '<if when="{{ {{select:true}} }}">\n{{selection:示例内容}}\n</if>',
    },
  },
  else: {
    title: { en: 'If/else pair', zh: '条件与否则' },
    description: {
      en: 'Insert a complete if/else pair; the else branch shows when the condition is false.',
      zh: '一次插入完整的 if/else 配对；条件不成立时显示否则分支。',
    },
    category: 'layout',
    keywords: {
      en: ['else', 'if', 'otherwise', 'fallback', 'condition', 'branch'],
      zh: ['否则', '如果', '其他', '分支', '条件', '配对'],
    },
    // The catalog cannot see the editor caret, so the entry inserts the
    // whole pair: a lone <else> would be an orphan branch and fail with
    // local.else. The `if` entry stays a standalone conditional section.
    insertText: {
      en: '<if when="{{ {{select:true}} }}">\n{{selection:Sample content}}\n</if>\n<else>\n{{selection:Alternative content}}\n</else>',
      zh: '<if when="{{ {{select:true}} }}">\n{{selection:示例内容}}\n</if>\n<else>\n{{selection:否则内容}}\n</else>',
    },
  },
  alert: {
    title: { en: 'Alert', zh: '提示框' },
    description: {
      en: 'Highlight info, success, warning or error messages with different tones.',
      zh: '用不同语气突出普通、成功、警告或错误信息。',
    },
    category: 'hint',
    keywords: { en: ['alert', 'notice', 'warning', 'error', 'info', 'message'], zh: ['提示', '警告', '错误', '通知', '信息', '消息'] },
    insertText: {
      en: '<alert tone="info" title="Notice">\n{{selection:Sample content}}\n</alert>',
      zh: '<alert tone="info" title="提示">\n{{selection:示例内容}}\n</alert>',
    },
  },
  badge: {
    title: { en: 'Badge', zh: '徽标' },
    description: {
      en: 'Show a short status marker inside a sentence.',
      zh: '在句子里显示一个简短状态标记。',
    },
    category: 'hint',
    keywords: { en: ['badge', 'label', 'status', 'inline', 'tag'], zh: ['徽标', '标签', '状态', '行内', '标记'] },
    inline: true,
    insertText: {
      en: '<badge tone="success">Badge</badge>',
      zh: '<badge tone="success">标签</badge>',
    },
  },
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

export function minimalManifestAuthoring(name: string): LocalComponentAuthoring | undefined {
  return Object.hasOwn(MINIMAL_AUTHORING_DATA, name)
    ? toManifestAuthoring(MINIMAL_AUTHORING_DATA[name as keyof typeof MINIMAL_AUTHORING_DATA])
    : undefined;
}
