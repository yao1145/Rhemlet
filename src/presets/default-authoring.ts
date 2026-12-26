import type { LocalComponentAuthoring, LocalComponentText } from '../sdk/types';
import {
  DEFAULT_AUTHORING_GROUPS,
  MINIMAL_AUTHORING_DATA,
  authoringEntry as e,
  toManifestAuthoring,
  type DefaultAuthoringGroup,
  type DefaultAuthoringGroupId,
  type DefaultAuthoringLocale,
  type DefaultComponentAuthoring,
} from './minimal-authoring';

/** Authoring metadata for the default preset (bounded JSON data only). */

export type {
  DefaultAuthoringGroup,
  DefaultAuthoringGroupId,
  DefaultAuthoringLocale,
  DefaultComponentAuthoring,
};
export { DEFAULT_AUTHORING_GROUPS };

const M = MINIMAL_AUTHORING_DATA;

/** Default catalog order (legacy extended entries first, then core entries). */
const AUTHORING_DATA = {
  jump: M.jump,
  anchor: M.anchor,
  text: M.text,
  section: M.section,
  'multi-select': e('input', ['Multiple selection', '多选'],
    ['Choose up to two items and read their values.', '最多选择两个选项，公开选项值数组。'],
    [['multiple', 'select', 'subjects', 'checkbox'], ['多选', '选项', '主题']],
    [
      '<multi-select bind="{{bind:subjects}}" label="Subjects" max-selected="2">\n<option value="math">Math</option>\n<option value="physics">Physics</option>\n<option value="chemistry">Chemistry</option>\n</multi-select>',
      '<multi-select bind="{{bind:subjects}}" label="主题" max-selected="2">\n<option value="math">数学</option>\n<option value="physics">物理</option>\n<option value="chemistry">化学</option>\n</multi-select>',
    ],
    { extended: true }),
  'range-slider': e('input', ['Interval slider', '区间滑块'],
    ['Choose the lower and upper bounds of an interval.', '同时选择区间的起点和终点。'],
    [['range', 'interval', 'slider', 'bounds'], ['区间', '滑块', '上下限']],
    [
      '<range-slider label="Interval" bind-start="{{bind:low}}" bind-end="{{bind:high}}" initial-start="20" initial-end="80" min="0" max="100" step="1">',
      '<range-slider label="观察区间" bind-start="{{bind:low}}" bind-end="{{bind:high}}" initial-start="20" initial-end="80" min="0" max="100" step="1">',
    ],
    { extended: true }),
  coordinate: e('input', ['Coordinate point', '二维坐标'],
    ['Drag a point or change its two coordinates.', '拖动坐标点，或直接修改两个坐标。'],
    [['coordinate', 'point', 'drag', 'geometry'], ['坐标', '拖动', '几何']],
    [
      '<coordinate label="Point" bind-x="{{bind:px}}" bind-y="{{bind:py}}" initial-x="1" initial-y="2" x-min="-5" x-max="5" y-min="-5" y-max="5">',
      '<coordinate label="坐标点" bind-x="{{bind:px}}" bind-y="{{bind:py}}" initial-x="1" initial-y="2" x-min="-5" x-max="5" y-min="-5" y-max="5">',
    ],
    { extended: true }),
  quiz: e('action', ['Practice question', '练习题'],
    ['Check an answer and read a short explanation.', '检查答案并阅读简短解析。'],
    [['quiz', 'practice', 'answer', 'learn'], ['练习', '题目', '答案']],
    [
      '<quiz type="choice" label="What is 2 + 3?" answer="b" explanation="The sum is 5.">\n<option value="a">4</option>\n<option value="b">5</option>\n</quiz>',
      '<quiz type="choice" label="2 + 3 等于多少？" answer="b" explanation="相加得到 5。">\n<option value="a">4</option>\n<option value="b">5</option>\n</quiz>',
    ],
    { extended: true }),
  steps: e('layout', ['Guided steps', '分步阅读'],
    ['Read instructions one step at a time.', '按顺序阅读说明，内置上一步和下一步。'],
    [['steps', 'guide', 'previous', 'next'], ['步骤', '引导', '下一步']],
    [
      '<steps label="Learning path" bind="{{bind:lesson}}">\n<step label="Observe">\nChange a parameter.\n</step>\n<step label="Practice">\nCheck an answer.\n</step>\n</steps>',
      '<steps label="学习路线" bind="{{bind:lesson}}">\n<step label="观察">\n调整参数。\n</step>\n<step label="练习">\n检查答案。\n</step>\n</steps>',
    ],
    { extended: true }),
  slider: M.slider,
  number: M.number,
  input: M.input,
  textarea: M.textarea,
  toggle: M.toggle,
  checkbox: e('input', ['Checkbox', '复选框'],
    ['Check or uncheck a boolean option.', '勾选或取消一个布尔选项。'],
    [['checkbox', 'check', 'boolean', 'confirm', 'option'], ['复选', '勾选', '布尔', '确认', '选项']],
    ['<checkbox bind="{{bind:confirmed}}" label="Confirm option">', '<checkbox bind="{{bind:confirmed}}" label="确认选项">']),
  date: M.date,
  choices: e('input', ['Choice cards', '选项卡片'],
    ['Pick one option from a set of cards.', '从多个选项卡中选择一项。'],
    [['choices', 'options', 'cards', 'select', 'radio'], ['选项', '选择', '卡片', '单选', '方案']],
    [
      '<choices bind="{{bind:plan}}" label="Choose a plan">\n<option value="basic">Basic</option>\n<option value="pro">Pro</option>\n</choices>',
      '<choices bind="{{bind:plan}}" label="选择方案">\n<option value="basic">基础版</option>\n<option value="pro">专业版</option>\n</choices>',
    ]),
  counter: e('action', ['Counter', '计数器'],
    ['Adjust an integer with plus and minus buttons, then reset it in one click.', '通过加减按钮调整整数，并可一键重置。'],
    [['counter', 'count', 'plus', 'minus', 'integer'], ['计数', '加减', '整数', '调整', '重置']],
    ['<counter bind="{{bind:count}}" label="Count" initial="0" min="0" max="99">', '<counter bind="{{bind:count}}" label="计数" initial="0" min="0" max="99">']),
  timer: e('action', ['Countdown timer', '倒计时'],
    ['Start, pause and reset a focus timer.', '启动、暂停和重置一段专注计时。'],
    [['timer', 'countdown', 'focus', 'seconds', 'pause'], ['计时', '倒计时', '专注', '秒', '暂停']],
    ['<timer bind="{{bind:remaining}}" label="Focus timer" duration="60">', '<timer bind="{{bind:remaining}}" label="专注计时" duration="60">']),
  checklist: e('action', ['Checklist', '任务清单'],
    ['Track completion with a checkable task list.', '用可勾选的任务列表记录完成情况。'],
    [['checklist', 'tasks', 'todo', 'check', 'done'], ['清单', '任务', '勾选', '待办', '完成']],
    [
      '<checklist bind="{{bind:done}}" label="Task checklist">\n- [ ] First task\n- [ ] Second task\n- [ ] Third task\n</checklist>',
      '<checklist bind="{{bind:done}}" label="完成清单">\n- [ ] 第一项任务\n- [ ] 第二项任务\n- [ ] 第三项任务\n</checklist>',
    ]),
  progress: e('action', ['Progress bar', '进度条'],
    ['Show completion from 0 to 100.', '展示 0 到 100 之间的完成进度。'],
    [['progress', 'completion', 'bar', 'percent'], ['进度', '完成度', '进度条', '百分比']],
    ['<progress label="Progress" value="{{ 40 }}">', '<progress label="完成进度" value="{{ 40 }}">']),
  panel: M.panel,
  card: M.card,
  if: M.if,
  else: M.else,
  gallery: e('layout', ['Gallery', '横向画廊'],
    ['Browse images, cards and Markdown in a horizontal strip.', '横向浏览图片、卡片与 Markdown 内容。'],
    [['gallery', 'images', 'cards', 'scroll'], ['画廊', '图片', '卡片', '横向滚动']],
    [
      '<gallery label="Gallery" item-width="280">\n<gallery-item label="First item">\n{{selection:Sample content}}\n</gallery-item>\n<gallery-item label="Second item">\nMore content.\n</gallery-item>\n</gallery>',
      '<gallery label="横向画廊" item-width="280">\n<gallery-item label="项目一">\n{{selection:示例内容}}\n</gallery-item>\n<gallery-item label="项目二">\n更多内容。\n</gallery-item>\n</gallery>',
    ]),
  'gallery-item': e('layout', ['Gallery item', '画廊项目'],
    ['One gallery item with Markdown or nested components.', '一项画廊内容，可包含 Markdown 和子组件。'],
    [['gallery', 'item', 'slide'], ['画廊', '项目', '切片']],
    ['<gallery-item label="Item">\n{{selection:Sample content}}\n</gallery-item>', '<gallery-item label="项目">\n{{selection:示例内容}}\n</gallery-item>']),
  tabs: e('layout', ['Tabs', '标签页'],
    ['Split content across switchable tabs.', '把内容分到多个可切换的标签页中。'],
    [['tabs', 'switch', 'sections', 'groups'], ['标签页', '切换', '分组', '选项卡']],
    [
      '<tabs label="Content tabs">\n<tab label="Tab one">\n{{selection:Sample content}}\n</tab>\n\n<tab label="Tab two">\nContent for the second tab.\n</tab>\n</tabs>',
      '<tabs label="内容标签页">\n<tab label="标签一">\n{{selection:示例内容}}\n</tab>\n\n<tab label="标签二">\n第二个标签页的内容。\n</tab>\n</tabs>',
    ]),
  accordion: e('layout', ['Accordion', '折叠面板'],
    ['Put notes into items that expand and collapse.', '把说明放进可展开和收起的条目。'],
    [['accordion', 'collapse', 'expand', 'faq', 'disclosure'], ['折叠', '展开', '问答', '手风琴', '条目']],
    [
      '<accordion label="FAQ">\n<disclosure label="Question one">\n{{selection:Sample content}}\n</disclosure>\n\n<disclosure label="Question two">\nDetails for the second item.\n</disclosure>\n</accordion>',
      '<accordion label="常见问题">\n<disclosure label="问题一">\n{{selection:示例内容}}\n</disclosure>\n\n<disclosure label="问题二">\n第二个条目的说明。\n</disclosure>\n</accordion>',
    ]),
  chart: e('data', ['Bar chart', '柱状图'],
    ['Turn a Markdown table into a bar chart.', '把 Markdown 表格转换成柱状图。'],
    [['chart', 'bar', 'graph', 'table', 'data'], ['图表', '柱状图', '表格', '数据', '对比']],
    [
      '<chart kind="bar" title="Category comparison" y-label="Value">\n| Item | Value |\n| --- | ---: |\n| Item A | 20 |\n| Item B | 35 |\n</chart>',
      '<chart kind="bar" title="分类对比" y-label="数值">\n| 项目 | 数值 |\n| --- | ---: |\n| 项目甲 | 20 |\n| 项目乙 | 35 |\n</chart>',
    ]),
  table: e('data', ['Enhanced table', '增强表格'],
    ['A Markdown table with search, sorting and paging.', '带搜索、排序和分页的 Markdown 表格。'],
    [['table', 'search', 'sort', 'paging', 'data'], ['表格', '搜索', '排序', '分页', '数据']],
    [
      '<table label="Data table" page-size="5">\n| Name | Category | Value |\n| --- | --- | ---: |\n| Item A | Category one | 20 |\n| Item B | Category two | 35 |\n</table>',
      '<table label="数据表格" page-size="5">\n| 名称 | 分类 | 数值 |\n| --- | --- | ---: |\n| 项目甲 | 分类一 | 20 |\n| 项目乙 | 分类二 | 35 |\n</table>',
    ]),
  timeline: e('data', ['Timeline', '时间轴'],
    ['Show task start times and durations in a table.', '用表格展示任务的开始时间与时长。'],
    [['timeline', 'schedule', 'plan', 'duration', 'gantt'], ['时间轴', '计划', '时长', '日程', '任务']],
    [
      '<timeline title="Task timeline">\n| Task | Start | Duration | Notes |\n| --- | ---: | ---: | --- |\n| Prepare | 0 | 10 | List the materials |\n| Execute | 10 | 20 | Complete the main work |\n| Review | 30 | 5 | Check the results |\n</timeline>',
      '<timeline title="任务时间轴">\n| 事项 | 开始 | 时长 | 说明 |\n| --- | ---: | ---: | --- |\n| 准备 | 0 | 10 | 列出所需材料 |\n| 执行 | 10 | 20 | 完成主要内容 |\n| 检查 | 30 | 5 | 复核结果 |\n</timeline>',
    ]),
  diagram: e('data', ['Interactive diagram', '交互图解'],
    ['Show a flow with nodes and edges; hover or focus a node to read its notes.', '用节点和连线展示流程，悬浮或聚焦节点查看说明。'],
    [['diagram', 'flow', 'node', 'edge', 'graph'], ['图解', '流程', '节点', '连线', '关系图']],
    [
      '<diagram label="Flow overview">\n<node id="start" label="Start">\nWhere the flow begins.\n</node>\n\n<node id="process" label="Process">\nPerform the main step.\n</node>\n\n<node id="end" label="End">\nReview the result.\n</node>\n\n<edge from="start" to="process" label="Proceed">\n<edge from="process" to="end" label="Complete">\n</diagram>',
      '<diagram label="流程示意">\n<node id="start" label="开始">\n流程起点。\n</node>\n\n<node id="process" label="处理">\n执行主要步骤。\n</node>\n\n<node id="end" label="结束">\n查看结果。\n</node>\n\n<edge from="start" to="process" label="进入">\n<edge from="process" to="end" label="完成">\n</diagram>',
    ]),
  plot: e('data', ['Function plot', '函数曲线'],
    ['Plot explicit, parametric or implicit curves from LaTeX formulas.', '用 LaTeX 公式绘制显式、参数方程或隐函数曲线。'],
    [['plot', 'curve', 'function', 'parametric', 'implicit', 'formula', 'latex', 'math'], ['曲线', '函数', '参数方程', '隐函数', '公式', '数学', '绘图']],
    ['<plot min="-5" max="5" label="Function plot">\n$$ y = x^2 $$\n</plot>', '<plot min="-5" max="5" label="函数曲线">\n$$ y = x^2 $$\n</plot>']),
  alert: M.alert,
  badge: M.badge,
  tooltip: e('hint', ['Tooltip', '行内提示'],
    ['Attach a hover or focus note to a word in a sentence.', '为句中的词语附加悬停或聚焦说明。'],
    [['tooltip', 'hint', 'hover', 'focus', 'inline'], ['提示', '悬停', '说明', '行内', '气泡']],
    ['<tooltip text="Extra details appear here.">Hover to view</tooltip>', '<tooltip text="这里显示补充说明。">悬停查看</tooltip>'],
    { inline: true }),
} as const satisfies Readonly<Record<string, DefaultComponentAuthoring>>;

export const DEFAULT_COMPONENT_AUTHORING: Readonly<Record<string, DefaultComponentAuthoring>> = Object.freeze(AUTHORING_DATA);

/** Catalog order derived from the data record's insertion order. */
export const DEFAULT_AUTHORING_ORDER: readonly string[] = Object.freeze(Object.keys(DEFAULT_COMPONENT_AUTHORING));

export const defaultComponentAuthoring = (name: string): DefaultComponentAuthoring | undefined =>
  Object.hasOwn(DEFAULT_COMPONENT_AUTHORING, name) ? DEFAULT_COMPONENT_AUTHORING[name] : undefined;

/** Fallback order: requested locale, English, Chinese, then first declared value. */
export function pickDefaultAuthoringText(value: LocalComponentText | undefined, locale: string, fallback = ''): string {
  if (value === undefined) return fallback;
  for (const key of [locale, 'en', 'zh']) {
    const candidate = value[key];
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate;
  }
  return Object.values(value).find((candidate) => typeof candidate === 'string' && candidate.trim() !== '') ?? fallback;
}

export function defaultAuthoringGroupLabel(category: string, locale: string): string {
  const group = DEFAULT_AUTHORING_GROUPS.find((item) => item.id === category);
  return group ? pickDefaultAuthoringText(group.title, locale, group.id) : category;
}

/** Search terms from both languages, deduplicated case-insensitively. */
export function defaultAuthoringKeywords(name: string): readonly string[] | undefined {
  const data = defaultComponentAuthoring(name);
  if (!data) return undefined;
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const keyword of [...data.keywords.en, ...data.keywords.zh]) {
    const lower = keyword.toLowerCase();
    if (!seen.has(lower)) { seen.add(lower); merged.push(keyword); }
  }
  return Object.freeze(merged);
}

/** Canonical English manifest authoring carried by `defaultPreset.components`. */
export const defaultManifestAuthoring = (name: string): LocalComponentAuthoring | undefined =>
  toManifestAuthoring(defaultComponentAuthoring(name));
