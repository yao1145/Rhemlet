import { GFM, parser as lezerParser } from '@lezer/markdown';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { describe, expect, it } from 'vitest';
import {
  checkLocalUpgrade,
  compileLocal,
  createLocalRuntime,
  formatLocalDiagnostic,
  inspectLocalSourceVersion,
  migrateLocalSource,
  renameLocalBinding,
} from '../src/local';
import { parseFastMarkdown, planFastMarkdown, type FastMarkdownCache } from '../src/local/parsing/fast-markdown';
import { createHeadingAnchors } from '../src/local/parsing/heading-anchors';
import { parseMarkdownBlocks } from '../src/local/parsing/markdown-blocks';
import { ParseBudgetError, ParseWorkBudget } from '../src/local/parsing/parse-budget';
import { LocalParseSession } from '../src/local/parsing/parse-session';
import { parseLocal } from '../src/local/parsing/parser';
import { scanMarkdownStructure } from '../src/local/parsing/parser-standard';
import { parsePlainParagraphs } from '../src/local/parsing/plain-paragraphs';
import { MappedSource, SourceContext } from '../src/local/source/source-context';
import type { LocalCompileOptions, LocalDocument, LocalNode } from '../src/local/types';
import { createHeadingLookup } from '../src/react/rendering/document/heading-lookup';

const remarkGfmParser = unified().use(remarkParse).use(remarkGfm);

const flattenNodes = (nodes: LocalNode[]): LocalNode[] => nodes.flatMap((n) => [n, ...flattenNodes(n.children ?? [])]);
const nodesOfType = (nodes: LocalNode[], type: string): LocalNode[] => flattenNodes(nodes).filter((n) => n.type === type);

function comparableMdast(node: any, keys: readonly string[]): any {
  const result: any = { type: node.type };
  if (node.type !== 'root') {
    result.position = { start: { offset: node.position.start.offset }, end: { offset: node.position.end.offset } };
  }
  for (const key of keys) if (node[key] !== undefined) result[key] = node[key];
  if (node.children) result.children = node.children.map((child: any) => comparableMdast(child, keys));
  return result;
}

function ordinaryRemark(source: string): { nodes: LocalNode[]; order: LocalNode[] } {
  let serial = 0;
  const order: LocalNode[] = [];
  const transform = (raw: any): LocalNode => {
    const children = raw.children?.map(transform);
    const node: any = {
      type: raw.type,
      id: `local-${serial++}`,
      range: { start: raw.position.start.offset, end: raw.position.end.offset },
    };
    for (const key of ['value', 'depth', 'ordered', 'start', 'checked', 'url', 'title', 'alt', 'lang', 'align']) {
      if (raw[key] !== undefined) node[key] = raw[key];
    }
    if (children) node.children = children;
    order.push(node);
    return node;
  };
  return { nodes: remarkGfmParser.parse(source).children.map(transform), order };
}

function compiledOk(source: string) {
  const result = compileLocal(source);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result;
}

const FAST_MD_KEYS = ['value', 'depth', 'ordered', 'start', 'checked', 'align'] as const;
const BLOCK_MD_KEYS = ['value', 'lang', 'ordered', 'start', 'checked', 'align', 'url', 'identifier', 'label', 'referenceType'] as const;

function emitFastPlan(source: string): any[] {
  const plan = planFastMarkdown(source);
  expect(plan).toBeDefined();
  let serial = 0;
  return plan!.emit((type, start, end, extra) => {
    const node: any = { type, id: `local-${serial++}`, range: { start, end } };
    for (const key of FAST_MD_KEYS) {
      const value = extra ? (extra as any)[key] : undefined;
      if (value !== undefined) node[key] = value;
    }
    if (extra?.children !== undefined) node.children = extra.children;
    return node;
  });
}

function postOrder(nodes: any[], order: any[] = []): any[] {
  for (const node of nodes) {
    postOrder(node.children ?? [], order);
    order.push(node);
  }
  return order;
}

function planComparable(node: any): any {
  const result: any = { type: node.type };
  if (node.type !== 'root') result.position = { start: { offset: node.range.start }, end: { offset: node.range.end } };
  for (const key of FAST_MD_KEYS) if (node[key] !== undefined) result[key] = node[key];
  if (node.children) result.children = node.children.map(planComparable);
  return result;
}

describe('conservative list and table scanning', () => {
  const comparable = (node: any) => comparableMdast(node, FAST_MD_KEYS);

  it.each([
    '- one\n- two', '+ one\n+ two', '* one\n* two', '3) one\n4) two', '01. one\n02. two',
    '- Item with **formatting** and value.\n- **中文** 🙂',
    'Introduction\n\n- **one**\n- two\n\nAfter',
    '| A | B |\n| --- | :---: |\n| x | y |', '|a||\n|:-|-:|\n||🙂|',
    '| **A** | B |\n| --- | --- |\n| x **two** | 3 |',
    'Before\n\n|A|\n|-|\n| x |\n\nAfter', '|a|b|\n|-|-|',
  ])('matches the existing Markdown tree for %j', (source) => {
    for (const ending of ['\n', '\r\n', '\r']) {
      const text = source.replace(/\n/g, ending);
      const fast = parseFastMarkdown(text);
      expect(fast).toBeDefined();
      expect(comparable(fast)).toEqual(comparable(remarkGfmParser.parse(text)));
    }
  });

  it.each([
    '- one\n\n- two', '- one\n  - nested', '- one\ncontinued', '- [x] done', '- # heading',
    '- one\n+ two', 'one\n- two', '- a\\*b', '- a_underscore', '- ***nested***', '- *emphasis*',
    '| A | B |\n| --- | --- |\n| x |', '| A | B |\n| --- | --- |\n| x | y | z |',
    '| A |\n|---|\n| `a\\|b` |', '| A |\n|---|\n| [link](/path) |',
    '| A |\n|---|\n| &amp; |', '| A |\n|---|\n| {{ n }} |', 'A\n---', '- a@b.com',
    '- www.example.com', '- ** open**', '- **closed **', '- **a**b', '- a**b**',
    '- a\tvalue', '- one  \n- two', '- one\n \n- two', '\ufeff- one',
    '- 1.', '1. 2)',
  ])('delegates ambiguous syntax to remark for %j', (source) => {
    expect(parseFastMarkdown(source)).toBeUndefined();
  });

  it('matches generated mixed blocks and preserves compiler IDs and budgets', () => {
    for (let i = 1; i <= 60; i++) {
      const list = Array.from({ length: 1 + i % 10 }, (_, n) => `${i % 2 ? '-' : `${n + 1}.`} Item ${n} with **bold**.`).join('\n');
      const table = '|A|B|\n|:-|-:|\n' + Array.from({ length: i % 8 + 1 }, (_, n) => `| ${n} | **value** ${i} |`).join('\n');
      const source = `Before ${i}\n\n${list}\n\n${table}\n\nAfter ${i}`;
      expect(comparable(parseFastMarkdown(source))).toEqual(comparable(remarkGfmParser.parse(source)));
      const expected = ordinaryRemark(source);
      expect(parseLocal(source).nodes).toEqual(expected.nodes);
      for (const budget of [1, 3, 10]) {
        expect(parseLocal(source, { limits: { maxSyntaxNodes: budget } }).diagnostics[0].range).toEqual(expected.order[budget].range);
      }
    }
  });

  it('agrees with remark whenever the scanner accepts adversarial block combinations', () => {
    const blocks = ['plain', '**bold**.', '***', '- one\n- two', '1. **word**\n2. next', '- one\n\n- two',
      '---', 'title\n===', '    code', '|A|B|\n|-|-|\n|a|b|', '|A|\n|-|', '|a|b|',
      '> quote', '- # heading', 'one\ntwo', '- * * *', '- **a**--', '- **a**🙂', 'empty\n ',
      '- 中文\n- 🙂', '|**a**|\n|:-:|\n| **b** |'];
    for (const first of blocks) for (const second of blocks) for (const gap of ['\n', '\n\n']) {
      const source = first + gap + second;
      const fast = parseFastMarkdown(source);
      if (fast) expect(comparable(fast)).toEqual(comparable(remarkGfmParser.parse(source)));
    }
  });
});

describe('fast markdown plan', () => {
  const comparable = (node: any) => comparableMdast(node, FAST_MD_KEYS);

  it.each([
    'Just plain words.',
    'A **bold** phrase.',
    '# Heading\n\n### A **bold** heading\n\nText',
    'Plain **bold** text.',
    'A **中文** 🙂',
    '- one\n- two',
    '3) **one**\n4) two',
    '| A | B |\n| --- | :---: |\n| x | **y** |',
    '|a||\n|:-|-:|\n||🙂|',
    'Before\n\n- **one**\n- two\n\n|A|B|\n|-|-|\n| x | **y** |\n\nAfter',
  ])('emits the remark tree children-first for %j', (source) => {
    for (const ending of ['\n', '\r\n', '\r']) {
      const text = source.replace(/\n/g, ending);
      const nodes = emitFastPlan(text);
      expect(planComparable({ type: 'root', range: { start: 0, end: text.length }, children: nodes }))
        .toEqual(comparable(remarkGfmParser.parse(text)));
      expect(nodes).toEqual(parseLocal(text).nodes);
    }
  });

  it('constructs every node children-first without an intermediate tree', () => {
    const source = '- **one**\n- two';
    const order: string[] = [];
    const plan = planFastMarkdown(source)!;
    plan.emit((type, start, end, extra) => {
      order.push(`${type}:${start}-${end}`);
      return { type, id: `${order.length - 1}`, range: { start, end }, ...(extra ?? {}) } as any;
    });
    expect(order).toEqual([
      'text:4-7', 'strong:2-9', 'paragraph:2-9', 'listItem:0-9',
      'text:12-15', 'paragraph:12-15', 'listItem:10-15', 'list:0-15',
    ]);
  });

  it('reports exact counts and the budget overflow position', () => {
    const source = 'Before\n\n- **one**\n- two\n\n|A|B|\n|-|-|\n| x | **y** |\n\nAfter';
    const plan = planFastMarkdown(source)!;
    const emitted = emitFastPlan(source);
    const order = postOrder(emitted);
    expect(plan.nodeCount).toBe(order.length);
    expect(plan.blockCount).toBe(emitted.length);
    for (let remaining = 0; remaining < order.length; remaining++) {
      expect(plan.overflowAt(remaining)).toEqual(order[remaining].range);
    }
    expect(plan.overflowAt(order.length)).toBeUndefined();
    expect(plan.overflowAt(order.length + 5)).toBeUndefined();
    for (const budget of [1, 3, 7, 10]) {
      expect(plan.overflowAt(budget)).toEqual(parseLocal(source, { limits: { maxSyntaxNodes: budget } }).diagnostics[0].range);
    }
  });

  it('plans single-line prose the legacy scanner deliberately leaves to remark', () => {
    for (const source of ['Just plain words.', 'A **bold** phrase.']) {
      expect(parseFastMarkdown(source)).toBeUndefined();
      const plan = planFastMarkdown(source);
      expect(plan).toBeDefined();
      expect(plan!.nodeCount).toBeGreaterThan(0);
      expect(plan!.blockCount).toBe(1);
      expect(plan!.overflowAt(0)?.start).toBe(0);
      expect(plan!.overflowAt(plan!.nodeCount)).toBeUndefined();
    }
  });

  it.each([
    '- one\n\n- two', '- one\n  - nested', '- one\ncontinued', '- [x] done', '- # heading',
    'one\n- two', 'A *emphasis* line.', 'x < y', 'a | b', '{{ n }}', '$x$',
    '# heading #', '#  heading', '####### heading', 'line  ', '    code', '- a\\*b', '- a_underscore', 'a\tvalue',
    '1.', '2)', '123456789.', 'Before\n\n1.', '- 1.',
  ])('never exposes a plan for unsupported syntax %j', (source) => {
    expect(planFastMarkdown(source)).toBeUndefined();
  });
});

describe('fast markdown session reuse', () => {
  function fakeCache(): { cache: FastMarkdownCache; counters: {
    planHits: number; planMisses: number; inlineHits: number; inlineMisses: number;
    blocks: number; rows: number; items: number;
  } } {
    const plans = new Map<string, { value: any }>();
    const inline = new Map<string, { value: any }>();
    const counters = {
      planHits: 0, planMisses: 0, inlineHits: 0, inlineMisses: 0, blocks: 0, rows: 0, items: 0,
    };
    const cache: FastMarkdownCache = {
      readPlan(text) {
        const entry = plans.get(text);
        if (!entry) { counters.planMisses += 1; return { hit: false }; }
        counters.planHits += 1;
        return { hit: true, value: entry.value };
      },
      writePlan(text, value) { plans.set(text, { value }); },
      readInline(text) {
        const entry = inline.get(text);
        if (!entry) { counters.inlineMisses += 1; return { hit: false }; }
        counters.inlineHits += 1;
        return { hit: true, value: entry.value };
      },
      writeInline(text, value) { inline.set(text, { value }); },
      notePlanReuse() { counters.blocks += 1; },
      noteInlineReuse(kind) { if (kind === 'row') counters.rows += 1; else counters.items += 1; },
    };
    return { cache, counters };
  }

  it('reuses a whole plan for identical block text without changing emission', () => {
    const { cache, counters } = fakeCache();
    const source = '|A|B|\n|-|-|\n|x|**y**|';
    const first = planFastMarkdown(source, cache)!;
    const second = planFastMarkdown(source, cache)!;
    expect(second).toBe(first);
    expect(counters.planHits).toBe(1);
    expect(counters.blocks).toBe(1);
    let serial = 0;
    const emitted = second.emit((type, start, end, extra) => {
      const node: any = { type, id: `local-${serial++}`, range: { start, end } };
      for (const key of ['value', 'ordered', 'start', 'checked', 'align']) {
        const value = extra ? (extra as any)[key] : undefined;
        if (value !== undefined) node[key] = value;
      }
      if (extra?.children !== undefined) node.children = extra.children;
      return node;
    });
    expect(emitted).toEqual(parseLocal(source).nodes);
  });

  it('reuses unchanged table rows when one row changes', () => {
    const { cache, counters } = fakeCache();
    planFastMarkdown('|A|B|\n|-|-|\n|one|two|\n|one|two|', cache);
    const before = counters.rows;
    planFastMarkdown('|A|B|\n|-|-|\n|one|two|\n|one|**two**|', cache);
    expect(counters.rows).toBeGreaterThan(before);
  });

  it('reuses unchanged list items when one item changes', () => {
    const { cache, counters } = fakeCache();
    planFastMarkdown('- one\n- two', cache);
    const before = counters.items;
    planFastMarkdown('- one\n- **two**', cache);
    expect(counters.items).toBeGreaterThan(before);
  });

  it('caches rejected plans instead of rescanning unsupported text', () => {
    const { cache, counters } = fakeCache();
    expect(planFastMarkdown('x < y', cache)).toBeUndefined();
    expect(planFastMarkdown('x < y', cache)).toBeUndefined();
    expect(counters.planHits).toBe(1);
    expect(counters.blocks).toBe(0);
  });
});

describe('block-local Markdown planning', () => {
  const parseGeneral = (source: string): any => remarkGfmParser.parse(source);
  const comparable = (node: any) => comparableMdast(node, BLOCK_MD_KEYS);

  function planBlocks(...args: Parameters<typeof parseMarkdownBlocks>) {
    const [source, parse, context, cache, _structure, rowPlans, fastContext] = args;
    return parseMarkdownBlocks(source, parse, context, cache, scanMarkdownStructure(source), rowPlans, fastContext);
  }

  function expand(tree: any): any[] {
    const expanded: any[] = [];
    for (const child of tree.children ?? []) {
      if (child.type !== 'rhmFastBlock') {
        expanded.push(child);
        continue;
      }
      const base = child.position.start.offset;
      const emitted: any[] = (child.plan as any).emit(
        (type: string, from: number, to: number, extra: any = {}) => ({
          type,
          position: { start: { offset: base + from }, end: { offset: base + to } },
          ...extra,
        }),
      );
      expanded.push(...emitted);
    }
    return expanded;
  }

  function fastBlocks(tree: any): any[] {
    return (tree.children ?? []).filter((child: any) => child.type === 'rhmFastBlock');
  }

  function walk(nodes: any[], visit: (node: any) => void): void {
    const stack = [...nodes];
    while (stack.length) {
      const node = stack.pop();
      visit(node);
      if (Array.isArray(node?.children)) for (const child of node.children) stack.push(child);
    }
  }

  function expectMatchesRemark(source: string): { tree: any; stats: any } {
    const result = planBlocks(source, parseGeneral);
    const expected = remarkGfmParser.parse(source).children.map(comparable);
    expect(expand(result.tree).map(comparable)).toEqual(expected);
    return result;
  }

  function covers(block: any, offset: number): boolean {
    return block.position.start.offset <= offset && offset < block.position.end.offset;
  }

  it('keeps many simple blocks fast around one inline link and one escape', () => {
    const blocks: string[] = [];
    for (let index = 0; index < 12; index++) blocks.push(`Simple paragraph ${index} with plain words.`);
    blocks.push('A [link](/path) sits here.');
    blocks.push('An escaped \\* marker sits here.');
    for (let index = 12; index < 24; index++) blocks.push(`Simple paragraph ${index} with plain words.`);
    blocks.push('- one\n- two', '| A | B |\n| - | - |\n| x | y |');
    const source = blocks.join('\n\n');

    const { tree, stats } = expectMatchesRemark(source);
    expect(fastBlocks(tree).length).toBeGreaterThan(10);
    expect(stats.fastCharacters).toBeGreaterThan(0);
    expect(stats.generalCharacters).toBeLessThan(source.length);
    for (const marker of [source.indexOf('[link]'), source.indexOf('\\*')]) {
      expect(fastBlocks(tree).some((block) => covers(block, marker))).toBe(false);
    }
  });

  it('keeps footnote lazy continuation text inside the footnote', () => {
    const source = [
      'Intro paragraph.',
      '',
      '[^note]: first line',
      'lazy continuation text.',
      '',
      'Outro paragraph.',
    ].join('\n');
    const { tree } = expectMatchesRemark(source);

    const lazy = source.indexOf('lazy continuation');
    expect(fastBlocks(tree).some((block) => covers(block, lazy))).toBe(false);
    let footnotes = 0;
    walk(expand(tree), (node) => {
      if (node.type === 'footnoteDefinition') footnotes++;
    });
    expect(footnotes).toBe(1);
  });

  it('does not detach a lazy continuation of a multi-block footnote', () => {
    const source = [
      '[^note]: first line',
      '',
      '    indented paragraph inside the note',
      'lazy continuation inside the note',
      '',
      'Simple tail.',
    ].join('\n');
    const { tree } = expectMatchesRemark(source);

    const lazy = source.indexOf('lazy continuation');
    expect(fastBlocks(tree).some((block) => covers(block, lazy))).toBe(false);
    let footnotes = 0;
    walk(expand(tree), (node) => {
      if (node.type === 'footnoteDefinition') footnotes++;
    });
    expect(footnotes).toBe(1);
  });

  it('resolves link reference definitions across fast paragraphs', () => {
    const source = [
      '[guide]: /docs/guide',
      '',
      'First simple paragraph.',
      '',
      'Second simple paragraph.',
      '',
      'Read the [guide][guide] before continuing.',
      '',
      '| A | B |',
      '| - | - |',
      '| 1 | 2 |',
      '',
      'Final simple paragraph.',
    ].join('\n');
    const { tree, stats } = expectMatchesRemark(source);

    const linkLine = source.indexOf('[guide][guide]');
    expect(fastBlocks(tree).some((block) => covers(block, linkLine))).toBe(false);
    expect(fastBlocks(tree).length).toBeGreaterThan(1);
    expect(stats.generalCharacters).toBeLessThan(source.length);
    let definitions = 0;
    walk(expand(tree), (node) => {
      if (node.type === 'definition' && node.url === '/docs/guide') definitions++;
    });
    expect(definitions).toBe(1);
  });

  it('handles CR, LF and CRLF line endings identically to remark', () => {
    const template = [
      'First simple paragraph.',
      '',
      '- one',
      '- two',
      '',
      'A [link](/path) sits here.',
      '',
      '| A | B |',
      '| - | - |',
      '| x | y |',
      '',
      'Last simple paragraph.',
    ].join('\n');
    for (const ending of ['\n', '\r\n', '\r']) {
      const source = template.replace(/\n/g, ending);
      const { tree } = expectMatchesRemark(source);
      expect(fastBlocks(tree).length).toBeGreaterThan(0);
    }
  });

  it('plans CRLF documents like their LF form', () => {
    const lf = [
      '<slider bind="n" initial="2">',
      '## Section 1\n\nA **bold** text.\n\n- Read\n- Adjust',
      '| A | B |\n| - | - |\n| x | y |',
      '<div>\nblock\n</div>',
      '```js\nconst x = 1;\n```',
      'Setext\n===',
      '***',
      '[ref]: /url',
      '-\n\n  tail',
      '    code\n\n    more',
      '> quote\nlazy',
      'Simple tail.',
    ].join('\n\n') + '\n';
    const crlf = lf.replace(/\n/g, '\r\n');
    const toLf = (offset: number): number => offset - (crlf.slice(0, offset).match(/\r/g)?.length ?? 0);
    const scanned = scanMarkdownStructure(crlf);
    const expected = scanMarkdownStructure(lf);
    expect(scanned.candidates.map((c) => ({ ...c, from: toLf(c.from), to: toLf(c.to) }))).toEqual(expected.candidates);
    expect(scanned.maxDepth).toBe(expected.maxDepth);
    expect(scanned.codeRanges.map((r) => ({ start: toLf(r.start), end: toLf(r.end) }))).toEqual(expected.codeRanges);
    const { stats } = expectMatchesRemark(crlf);
    expect(stats.fastBlocks).toBe(planBlocks(lf, parseGeneral).stats.fastBlocks);
    expect(stats.fastBlocks).toBeGreaterThan(0);
  });

  it('keeps safe blocks fast next to fences, indented code, HTML and components', () => {
    const source = [
      'Simple before.',
      '',
      '```js',
      'const value = 1;',
      '```',
      '',
      'Simple after a fence.',
      '',
      '    indented code',
      '',
      '<div>raw html</div>',
      '',
      'A {{ count }} component line.',
      '',
      '- one',
      '- two',
      '',
      'Simple tail.',
    ].join('\n');
    const { tree, stats } = expectMatchesRemark(source);

    expect(fastBlocks(tree).length).toBeGreaterThan(0);
    expect(stats.generalCharacters).toBeGreaterThan(0);
    expect(fastBlocks(tree).some((block) => block.plan.fencedCode)).toBe(true);
    for (const marker of ['indented code', '<div>', '{{ count }}']) {
      const offset = source.indexOf(marker);
      expect(fastBlocks(tree).some((block) => covers(block, offset))).toBe(false);
    }
  });

  it('keeps the heading that separates general lists while planning surrounding blocks', () => {
    const source = [
      'Intro paragraph.', '',
      '- A [link](/a)', '', '## Separator', '', '- Another [link](/b)', '',
      '```python', 'print("[literal]")', '```', '| A | B |', '| - | - |', '| `x[0]` | `a < b` |',
    ].join('\r\n');
    const { tree, stats } = expectMatchesRemark(source);
    expect(fastBlocks(tree).some((block) => covers(block, source.indexOf('## Separator')))).toBe(false);
    expect(stats.fastCharacters).toBeGreaterThan(36);
  });

  it('does not split loose lists, blockquote lazy lines or list lazy lines', () => {
    for (const source of [
      '- one\n\n- two',
      '> quote\nlazy continuation',
      '- one\nlazy continuation\n- two',
      '- one\n  - nested',
    ]) {
      const { tree } = expectMatchesRemark(source);
      expect(fastBlocks(tree)).toHaveLength(0);
    }
  });

  it('keeps the context that a masked fast block gives its neighbours', () => {
    for (const source of [
      '* q\n| a | b |\n| --- | --- |\n| 1 | 2 |',
      'Intro\n\np\n* q\n| a | b |\n| --- | --- |\n| 1 | 2 |',
      'p\n* 2) q\n- a\n  -b\n- + c',
      '* |one\n  * \np\n* q\n\np',
      'p\n* first\n2. second\n\n1. first\n2. second',
      '    code\n\np\n* q\n\n- \n  - b\n- c',
      '    code\n\n2. x',
      '+\n\ntail line\n\n    indent\n\n    code',
      '*    one\n\ntail line\n\n    code\n    ',
    ]) expectMatchesRemark(source);
  });

  it('hands the general parser only a short stand-in for each masked region', () => {
    const section = (index: number): string => `## Section ${index}\n\nPlain text ${index}.\n\n- one\n- two\n`;
    const body = Array.from({ length: 40 }, (_, index) => section(index)).join('\n');
    const seen: string[] = [];
    const recording = (text: string): any => { seen.push(text); return parseGeneral(text); };
    for (const source of [
      `<div>\nhead\n</div>\n\n${body}\n<div>\ntail\n</div>`,
      `Text[^n] and [ref].\n\n${body}\n[^n]: Footnote\n\n[ref]: /url\n`,
    ]) {
      seen.length = 0;
      const result = planBlocks(source, recording);
      expect(expand(result.tree).map(comparable)).toEqual(remarkGfmParser.parse(source).children.map(comparable));
      expect(fastBlocks(result.tree).length).toBeGreaterThan(40);
      expect(seen).toHaveLength(1);
      expect(seen[0].length).toBeLessThan(source.length / 4);
    }
    expectMatchesRemark(`- loose\n\n- list\n\n${body}\n\n    indented\n\n    code\n`);
    expectMatchesRemark(`<div>\r\nhead\r\n</div>\r\n\r\n${body.replace(/\n/g, '\r\n')}\r\n> quote\r\n`);
  });

  it('keeps general nodes off masked lines after compaction', () => {
    for (const source of [
      '-\n\nSimple one.\n\n  tail',
      '-\n\nSimple one.\n\nSimple two.\n\n  tail',
      '    code\n\nSimple one.\n\n    more',
      '    code\n\nSimple one.\nstill one.\n\n    more',
      '<div>\n\nSimple one.\n\n</div>',
      '<!--\n\nSimple one.\n\n-->',
      '> quote\n\nSimple one.\n\n> quote',
      '[^n]: note\n\nSimple one.\n\n    indented note',
      '1. item\n\n   Simple one.\n\n2. item',
    ]) expectMatchesRemark(source);
  });

  it('scans the same block structure without inline parsing', () => {
    const full = lezerParser.configure(GFM);
    const structure = (source: string) => {
      const tree = full.parse(source);
      const candidates: { from: number; to: number; type: string }[] = [];
      for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
        candidates.push({ from: node.from, to: node.to, type: node.type.name });
      }
      return candidates;
    };
    for (const source of [
      'Para with `code | pipe` and <span>html</span>\n\n| a | `b|c` |\n| - | - |\n| 1 | 2 |',
      '* item with [link](/x "t") and ![img](/y)\n  > quote with **bold\n  still** text\n\n```js\n`x`\n```',
      'Text <!-- comment\n\nstill comment? --> after\n\n<div>\nblock\n</div>\n\nhttps://example.com and ~~strike~~',
      '[ref]: /url\n[^n]: note *emph\n\n  continued*\n\nSetext\n===\n\n    code\n\n1. a\n2) b',
    ]) expect(scanMarkdownStructure(source).candidates).toEqual(structure(source));
  });

  it('allows a fast list immediately after a heading', () => {
    const source = '# Heading\n- one\n- two\n\nSimple tail.';
    const { tree } = expectMatchesRemark(source);
    expect(fastBlocks(tree).length).toBeGreaterThan(0);
  });

  it('allows adjacent fast blocks when a table interrupts a paragraph', () => {
    const source = 'Simple paragraph.\n| A | B |\n| - | - |\n| x | y |';
    const { tree } = expectMatchesRemark(source);
    expect(fastBlocks(tree).length).toBeGreaterThan(1);
  });

  it('allows a fast block after a normal link reference definition', () => {
    const source = '[guide]: /docs/guide\n- one\n- two\n\nSimple tail.';
    const { tree } = expectMatchesRemark(source);
    expect(fastBlocks(tree).length).toBeGreaterThan(0);
  });

  it('wraps a wholly fast document in one block with the exact range', () => {
    const source = '- one\n- two\n\n| A | B |\n| - | - |\n| x | y |\n\nSimple paragraph.';
    const { tree, stats } = expectMatchesRemark(source);
    expect(tree.children).toHaveLength(1);
    const child = tree.children[0];
    expect(child.type).toBe('rhmFastBlock');
    expect(child.position).toEqual({ start: { offset: 0 }, end: { offset: source.length } });
    expect(child).not.toHaveProperty('children');
    expect(stats.fastBlocks).toBe(child.plan.blockCount);
    expect(stats.generalBlocks).toBe(0);
    expect(stats.fastCharacters).toBe(source.length);
    expect(stats.generalCharacters).toBe(0);
  });

  it('reports total source lines, including CR and CRLF variants', () => {
    expect(planBlocks('a\nb\nc', parseGeneral).stats.lines).toBe(3);
    expect(planBlocks('a\r\nb\r\nc', parseGeneral).stats.lines).toBe(3);
    expect(planBlocks('a\rb\rc', parseGeneral).stats.lines).toBe(3);
  });

  it('never gives fast wrappers children', () => {
    const source = 'Simple one.\n\nA [link](/path).\n\nSimple two.';
    const { tree } = expectMatchesRemark(source);
    for (const block of fastBlocks(tree)) {
      expect(block).not.toHaveProperty('children');
      expect(block.position.start.offset).toBeGreaterThanOrEqual(0);
      expect(block.position.end.offset).toBeLessThanOrEqual(source.length);
    }
  });

  it('forwards whole-block plan lookups through a session cache', () => {
    const source = '| A | B |\n| - | - |\n| x | y |\n\nSimple tail.';
    const seen: string[] = [];
    const cache: FastMarkdownCache = {
      readPlan(text) { seen.push(text); return { hit: false }; },
      writePlan() {},
      readInline() { return { hit: false }; },
      writeInline() {},
    };
    const { tree, stats } = planBlocks(source, parseGeneral, undefined, cache);
    expect(seen).toContain(source);
    expect(stats.fastCharacters).toBeGreaterThan(0);
    expect(fastBlocks(tree).length).toBeGreaterThan(0);
  });
});

describe('ordinary paragraph parsing', () => {
  function factory() {
    let serial = 0;
    return (type: string, start: number, end: number, extra: Partial<LocalNode> = {}): LocalNode =>
      ({ type, id: `local-${serial++}`, range: { start, end }, ...extra });
  }

  function ordinaryMarkdown(source: string): LocalNode[] {
    const node = factory();
    const transform = (raw: any): LocalNode => {
      const children = raw.children?.map(transform);
      return node(raw.type, raw.position.start.offset, raw.position.end.offset, {
        ...(children ? { children } : {}), ...(raw.value === undefined ? {} : { value: raw.value }),
      });
    };
    return remarkGfmParser.parse(source).children.map(transform);
  }

  it.each([
    '', '\n\n', 'Hello, world.', '中文段落。\n\n第二段，带 emoji 🙂。',
    'first\nsecond\n\nthird\n', '\n\nfirst\n\nsecond\n\n',
    'first\r\nsecond\r\n\r\nthird\r\n', 'first\rsecond\r\rthird\r',
    'It is 25.5 degrees, day-to-day work: normal prose (plain).',
    '1234567890. This is ordinary text, with a ten digit prefix.',
    'one\n\ntwo   ', 'one\n\nword\n\n'.repeat(50),
  ])('matches remark nodes, IDs and UTF-16 ranges for %j', (source) => {
    expect(parsePlainParagraphs(source, false, factory())).toEqual(ordinaryMarkdown(source));
  });

  it('preserves CRLF break ranges and node creation order', () => {
    expect(parsePlainParagraphs('first\r\nsecond\r\n\r\nlast ', true, factory())).toEqual([
      { type: 'paragraph', id: 'local-3', range: { start: 0, end: 13 }, children: [
        { type: 'text', id: 'local-0', range: { start: 0, end: 5 }, value: 'first' },
        { type: 'break', id: 'local-1', range: { start: 5, end: 7 } },
        { type: 'text', id: 'local-2', range: { start: 7, end: 13 }, value: 'second' },
      ] },
      { type: 'paragraph', id: 'local-5', range: { start: 17, end: 22 }, children: [
        { type: 'text', id: 'local-4', range: { start: 17, end: 21 }, value: 'last' },
      ] },
    ]);
  });

  it('matches remark across generated prose, blank lines and line ending styles', () => {
    const words = ['ordinary', '中文', '🙂', '25.5', 'day-to-day', '(text)', 'value:', 'end.'];
    const endings = ['\n', '\r\n', '\r'];
    let seed = 7;
    const next = (max: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % max; };
    for (let i = 0; i < 100; i++) {
      const ending = endings[next(endings.length)];
      const paragraphs = Array.from({ length: 1 + next(6) }, () =>
        Array.from({ length: 1 + next(3) }, () =>
          Array.from({ length: 1 + next(5) }, () => words[next(words.length)]).join(' ')).join(ending));
      const source = ending.repeat(next(3)) + paragraphs.join(ending + ending) + ' '.repeat(next(3));
      expect(parsePlainParagraphs(source, false, factory())).toEqual(ordinaryMarkdown(source));
    }
  });

  it('keeps a long trailing space run in the paragraph range and trims the text', () => {
    const source = 'word' + ' '.repeat(100_000);
    expect(parsePlainParagraphs(source, false, factory())).toEqual([
      { type: 'paragraph', id: 'local-1', range: { start: 0, end: source.length }, children: [
        { type: 'text', id: 'local-0', range: { start: 0, end: 4 }, value: 'word' },
      ] },
    ]);
  });

  it.each([
    '# heading', 'title\n===', 'title\n---', '- list', '+ list', '1. list', '1) list',
    '> quote', '  indented', '\tcode', 'a\tb', 'a  \nb', 'a \nb',
    '**bold**', 'under_score', '~~delete~~', '`code`', '```\ncode\n```',
    '[label][ref]\n\n[ref]: https://example.com', '[^note]: text', '&amp;', '\\*escaped',
    '<panel>text</panel>', '<!-- rhemlet: local-draft-2 -->', '{{ n }}', '$x$',
    'contact@example.com', 'https://example.com', 'www.example.com', 'WWW.example.com',
    '| a | b |\n| - | - |', 'zero\0byte', '\ufeffhello',
  ])('leaves syntax and normalization to the existing parser for %j', (source) => {
    expect(parsePlainParagraphs(source, false, factory())).toBeUndefined();
  });

  it('checks the whole document before choosing the ordinary text path', () => {
    const source = 'word\n\n'.repeat(5_100) + '[link][target]\n\n[target]: /destination';
    expect(parsePlainParagraphs(source, false, factory())).toBeUndefined();
  });

  it('keeps exact budget diagnostics, including the first rejected source range', () => {
    const result = parseLocal('word\n\n'.repeat(5_001));
    expect(result.nodes).toEqual([]);
    expect(result.diagnostics).toEqual([expect.objectContaining({
      code: 'local.budget', messageKey: 'local.budget.nodes',
      range: { start: 30_000, end: 30_004 }, line: 10_001, column: 1,
    })]);
    expect(parseLocal('first\nsecond', { markdownBreaks: true, limits: { maxSyntaxNodes: 3 } }).diagnostics)
      .toContainEqual(expect.objectContaining({ code: 'local.budget', range: { start: 0, end: 12 } }));
  });
});

describe('footnote definitions in Markdown containers', () => {
  it('resolves references across containers in both directions', () => {
    const source = [
      '<card>',
      '卡片内引用[^outer]，另一定义[^inner]。',
      '',
      '[^inner]: 卡片内定义。',
      '</card>',
      '',
      '正文引用[^inner]。',
      '',
      '[^outer]: 外层定义。',
    ].join('\n');
    const { document, diagnostics } = compiledOk(source);
    expect(diagnostics).toEqual([]);
    const references = nodesOfType(document.nodes, 'footnoteReference');
    expect(references.map((node) => node.identifier)).toEqual(['outer', 'inner', 'inner']);
    const definitions = nodesOfType(document.nodes, 'footnoteDefinition');
    expect(definitions.map((node) => node.identifier).sort()).toEqual(['inner', 'outer']);
    const card = flattenNodes(document.nodes).find((node) => node.name === 'card')!;
    expect(flattenNodes(card.children ?? []).some((node) => node.type === 'footnoteDefinition')).toBe(true);
    expect(Object.keys(document.bindings)).toEqual([]);
  });

  it('keeps malformed controls inside a container definition inert', () => {
    const source = '<card>\n  正文[^note]\n\n  [^note]: {{ broken <slider onClick="bad">\n</card>\n\n后文';
    const { document, diagnostics } = compiledOk(source);
    expect(diagnostics).toEqual([]);
    expect(Object.keys(document.bindings)).toEqual([]);
    expect(nodesOfType(document.nodes, 'footnoteReference')).toHaveLength(1);
    expect(nodesOfType(document.nodes, 'footnoteDefinition')).toHaveLength(1);
  });

  it('keeps every duplicate definition node and lets the first one win', () => {
    const source = '[^a]: 第一个\n\n[^a]: 第二个\n\n正文[^a]';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const definitions = nodesOfType(parsed.nodes, 'footnoteDefinition');
    expect(definitions).toHaveLength(2);
    expect(definitions.every((node) => node.identifier === 'a')).toBe(true);
    expect(source.slice(definitions[0].range.start, definitions[0].range.end)).toBe('[^a]: 第一个');
    expect(nodesOfType(parsed.nodes, 'footnoteReference')).toHaveLength(1);
  });

  it('accepts rich definition bodies: links, code, nested lists and basic HTML', () => {
    const source = [
      '前文[^rich]。',
      '',
      '[^rich]: **加粗**与[链接](https://example.com)及<i>斜体</i>。',
      '',
      '    ```md',
      '    <b>代码里的标签</b>',
      '    ```',
      '',
      '    - 外层',
      '      - 内层',
    ].join('\n');
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const definition = nodesOfType(parsed.nodes, 'footnoteDefinition')[0];
    const children = flattenNodes(definition.children ?? []);
    expect(children.some((node) => node.type === 'strong')).toBe(true);
    expect(children.some((node) => node.type === 'link')).toBe(true);
    expect(children.some((node) => node.type === 'emphasis')).toBe(true);
    expect(children.some((node) => node.type === 'code')).toBe(true);
    expect(children.some((node) => node.type === 'list')).toBe(true);
    expect(nodesOfType(parsed.nodes, 'component')).toEqual([]);
  });

  it('supports a definition that references another footnote without cycling', () => {
    const source = '[^a]: 引用[^b] 与自引[^a]\n\n[^b]: 乙\n\n正文[^a]';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const references = nodesOfType(parsed.nodes, 'footnoteReference');
    expect(references.map((node) => node.identifier).sort()).toEqual(['a', 'a', 'b']);
    expect(nodesOfType(parsed.nodes, 'footnoteDefinition')).toHaveLength(2);
  });

  it('never emits the old unsupported-footnote warning', () => {
    const parsed = parseLocal('正文[^x]\n\n[^x]: 定义');
    expect(parsed.diagnostics.map((diagnostic) => diagnostic.code)).not.toContain('local.footnote.unsupported');
  });
});

describe('basic HTML in Markdown contexts', () => {
  it('formats inline HTML inside lists and tables', () => {
    const source = [
      '- 列表 <mark>高亮</mark>',
      '',
      '| 名称 | 值 |',
      '| --- | --- |',
      '| 粗体 | <b>值</b> |',
    ].join('\n');
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    expect(nodesOfType(parsed.nodes, 'mark')).toHaveLength(1);
    expect(nodesOfType(parsed.nodes, 'strong')).toHaveLength(1);
  });

  it('keeps HTML inside footnote definitions safe and formatted', () => {
    const source = '正文[^x]\n\n[^x]: <b>粗</b>与<br>换行';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const definition = nodesOfType(parsed.nodes, 'footnoteDefinition')[0];
    const children = flattenNodes(definition.children ?? []);
    expect(children.some((node) => node.type === 'strong')).toBe(true);
    expect(children.some((node) => node.type === 'break')).toBe(true);
  });

  it('does not execute script-like fallbacks and never opens attributes', () => {
    const parsed = parseLocal('<script>alert(1)</script> 与 <u style="x">下划线</u>');
    const codes = parsed.diagnostics.map((diagnostic) => diagnostic.code);
    expect(codes.length).toBeGreaterThan(0);
    expect(codes.every((code) => code === 'local.html.fallback')).toBe(true);
    expect(parsed.diagnostics.every((diagnostic) => diagnostic.severity === 'warning')).toBe(true);
    expect(nodesOfType(parsed.nodes, 'underline')).toEqual([]);
    expect(nodesOfType(parsed.nodes, 'fallback').length).toBeGreaterThan(0);
  });
});

describe('markdown compatibility boundaries stay intact', () => {
  it('does not let currency swallow a later formula', () => {
    const source = '价格 $5、$10，函数 $x^2$，常数 $5$。';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    expect(nodesOfType(parsed.nodes, 'inlineMath').map((node) => node.value)).toEqual(['x^2', '5']);
  });

  it('keeps escaped and code-shielded markup literal', () => {
    const parsed = parseLocal('\\<b>不粗\\</b> 与 `<i>代码</i>` 与 \\$5');
    expect(parsed.diagnostics).toEqual([]);
    expect(nodesOfType(parsed.nodes, 'strong')).toEqual([]);
    expect(nodesOfType(parsed.nodes, 'emphasis')).toEqual([]);
    expect(nodesOfType(parsed.nodes, 'inlineMath')).toEqual([]);
  });

  it('does not treat a backtick line whose info string contains a backtick as a fence', () => {
    const result = compileLocal('```js `x`\n**粗** {{ missing }}\n');
    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain('local.binding.unknown');
    expect(nodesOfType(parseLocal('```js `x`\n**粗**\n').nodes, 'code')).toEqual([]);

    const container = compileLocal('<card>\n  ```js `x`\n  **粗** {{ missing }}\n</card>');
    expect(container.diagnostics.map((diagnostic) => diagnostic.code)).toContain('local.binding.unknown');

    const tilde = parseLocal('~~~js `x`\n{{ missing }}\n~~~\n');
    expect(tilde.diagnostics).toEqual([]);
    expect(nodesOfType(tilde.nodes, 'code').map((node) => node.value)).toEqual(['{{ missing }}']);
  });

  it('still diagnoses misspelled known components and unknown line-leading tags', () => {
    const cases = compileLocal('<Card/>');
    expect(cases.ok).toBe(false);
    expect(cases.diagnostics.map((diagnostic) => diagnostic.code)).toContain('local.tag.name');

    const unclosed = compileLocal('<mystery>\n<counter bind="x" label="X">');
    expect(unclosed.ok).toBe(false);
    expect(unclosed.diagnostics.map((diagnostic) => diagnostic.code)).toContain('local.tag.unclosed');
  });

  it('keeps soft breaks unchanged and only accepts literal <br> for hard HTML breaks', () => {
    const parsed = parseLocal('软换行\n下一行与<br>硬换行');
    const breaks = nodesOfType(parsed.nodes, 'break');
    expect(breaks).toHaveLength(1);
    expect(breaks[0].range).toEqual({ start: '软换行\n下一行与'.length, end: '软换行\n下一行与<br>'.length });
  });
});

describe('emphasis around interpolations', () => {
  it.each([
    ['当前按**{{ annual ? \'年\' : \'月\' }}**计费。', 'strong'],
    ['今天你有**{{amount}}**元。', 'strong'],
    ['**{{ amount }}**元', 'strong'],
    ['金额**{{ amount }}**', 'strong'],
    ['金额**{{ amount }}元**整', 'strong'],
    ['金额**人民币{{ amount }}**整', 'strong'],
    ['金额**{{ amount }}{{ amount }}**整', 'strong'],
    ['今天你有*{{ amount }}*元。', 'emphasis'],
    ['今天你有***{{ amount }}***元。', 'strong'],
    ['[今天你有**{{ amount }}**元。](/safe)', 'strong'],
    ['<card>\n    今天你有**{{ amount }}**元。\n</card>', 'strong'],
    ['| 金额 |\n| --- |\n| 今天你有**{{ amount }}**元。 |', 'strong'],
  ])('keeps interpolation inside %s', (source, type) => {
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const all = flattenNodes(parsed.nodes);
    const emphasis = all.find((node) => node.type === type);
    expect(emphasis).toBeDefined();
    expect(source.slice(emphasis!.range.start, emphasis!.range.end)).toMatch(/^\*.*\*$/);
    const interpolation = flattenNodes(emphasis?.children ?? []).find((node) => node.type === 'interpolation');
    expect(interpolation).toBeDefined();
    expect(source.slice(interpolation!.range.start, interpolation!.range.end)).toMatch(/^\{\{.*\}\}$/);
    expect(all.filter((node) => node.type === 'text').map((node) => node.value).join('')).not.toMatch(/[\uE000-\uE002*]/);
  });

  it('keeps ordinary brace text under CommonMark delimiter rules', () => {
    const parsed = parseLocal('今天你有**{}**元。');
    expect(flattenNodes(parsed.nodes).some((node) => node.type === 'strong')).toBe(false);
    expect(flattenNodes(parsed.nodes).find((node) => node.type === 'text')?.value).toBe('今天你有**{}**元。');
  });

  it('removes only generated guards and preserves literal guards and decoded entities', () => {
    const source = '\uE002&#57346;&amp;金额**{{ amount }}**元&#57346;\uE002';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const texts = flattenNodes(parsed.nodes).filter((node) => node.type === 'text');
    expect(texts.map((node) => node.value)).toEqual(['\uE002\uE002&金额', '元\uE002\uE002']);
    expect(texts.map((node) => source.slice(node.range.start, node.range.end))).toEqual([
      '\uE002&#57346;&amp;金额', '元&#57346;\uE002',
    ]);
  });
});

describe('local parser core syntax', () => {
  it('parses nested containers, Markdown, inline tags and quoted greater-than characters', () => {
    const source = '<panel\n title="a > b">\n# 标题\n\n**当前** {{ people }} <badge>状态</badge>\n\n<slider bind="people" label="人数">\n</panel>';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const all = flattenNodes(parsed.nodes);
    expect(all.find((n) => n.name === 'panel')?.attrs?.title).toBe('a > b');
    expect(all.some((n) => n.type === 'heading')).toBe(true);
    expect(all.find((n) => n.type === 'interpolation')?.value).toBe('people');
    expect(all.find((n) => n.name === 'slider')?.range.start).toBe(source.indexOf('<slider'));
  });

  it('shields fenced and inline code, comments, escaped interpolation and LaTeX', () => {
    const parsed = parseLocal('`<counter label="code"> {{ absent }}`\n\n<!-- {{ absent }} -->\n\n\\{{ absent }}\n\n```md\n<input bind="code" label="code">\n{{ absent }}\n```\n\n$$ y = x^2 $$');
    expect(parsed.diagnostics).toEqual([]);
    const all = flattenNodes(parsed.nodes);
    expect(all.filter((n) => n.type === 'interpolation')).toEqual([]);
    expect(all.filter((n) => n.type === 'component')).toEqual([]);
    expect(all.find((n) => n.type === 'math')?.value?.trim()).toBe('y = x^2');
  });

  it('reports tag mismatch and duplicate attributes with source positions', () => {
    const parsed = parseLocal('<card title="one" title="two">\n</panel>');
    expect(parsed.diagnostics.map((d) => d.code)).toContain('local.attribute.duplicate');
    expect(parsed.diagnostics.map((d) => d.code)).toContain('local.tag.mismatch');
    expect(parsed.diagnostics.every((d) => d.line > 0 && d.column > 0)).toBe(true);
  });

  it('dedents container content while keeping source offsets', () => {
    const source = '<card>\n    ## 标题\n\n    正文 **{{ a }}**\n\n    <slider bind="a" label="A">\n</card>';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const card = parsed.nodes[0];
    expect(card.name).toBe('card');
    const all = flattenNodes(card.children ?? []);
    expect(all.find((n) => n.type === 'heading')?.depth).toBe(2);
    expect(all.find((n) => n.type === 'strong')).toBeTruthy();
    const interpolation = all.find((n) => n.type === 'interpolation');
    expect(interpolation?.value).toBe('a');
    expect(all.find((n) => n.name === 'slider')?.range.start).toBe(source.indexOf('<slider'));
  });

  it('shields fenced code inside indented containers', () => {
    const source = '<card>\n    ```md\n    <slider bind="a" label="A">\n    {{ a }}\n    ```\n</card>';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const all = flattenNodes(parsed.nodes);
    expect(all.find((n) => n.type === 'code')?.lang).toBe('md');
    expect(all.filter((n) => n.type === 'component').map((n) => n.name)).toEqual(['card']);
    expect(all.some((n) => n.type === 'interpolation')).toBe(false);
  });

  it('parses nested containers with independent dedenting', () => {
    const source = '<panel>\n  <card title="x">\n    正文 {{ a }}\n  </card>\n</panel>';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const panel = parsed.nodes[0];
    expect(panel.name).toBe('panel');
    const card = panel.children?.[0];
    expect(card?.name).toBe('card');
    expect(card?.attrs?.title).toBe('x');
    expect(card?.range.start).toBe(source.indexOf('<card'));
    const body = card?.children?.[0];
    expect(body?.type).toBe('paragraph');
    expect(flattenNodes(card?.children ?? []).find((n) => n.type === 'interpolation')?.value).toBe('a');
  });

  it('recognizes inline badges and tooltips with decoded attributes', () => {
    const source = '点击 <badge tone="success">已 **完成**</badge>，按住 <tooltip text="说明 &quot;引号&quot; 与 > 符号">提示</tooltip>。';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const all = flattenNodes(parsed.nodes);
    const badge = all.find((n) => n.name === 'badge');
    expect(badge?.attrs?.tone).toBe('success');
    expect(badge?.children?.some((n) => n.type === 'strong')).toBe(true);
    expect(all.find((n) => n.name === 'tooltip')?.attrs?.text).toBe('说明 "引号" 与 > 符号');
  });

  it('keeps Markdown escapes literal for tags and interpolation', () => {
    const parsed = parseLocal('示例 \\<slider> 与 \\{{ x }}');
    expect(parsed.diagnostics).toEqual([]);
    const all = flattenNodes(parsed.nodes);
    expect(all.some((n) => n.type === 'component')).toBe(false);
    expect(all.some((n) => n.type === 'interpolation')).toBe(false);
    const text = all.filter((n) => n.type === 'text').map((n) => n.value).join('');
    expect(text).toContain('<slider>');
    expect(text).toContain('{{ x }}');

    const money = parseLocal('价格 \\$5');
    expect(money.diagnostics).toEqual([]);
    expect(flattenNodes(money.nodes).some((n) => n.type === 'inlineMath')).toBe(false);
  });

  it('decodes escaped table pipes before expressions reach the evaluator', () => {
    const source = '| 条件 | 结果 |\n| --- | --- |\n| 或 | {{ a \\|\\| b }} |\n| 文本 | a \\| b |';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const table = flattenNodes(parsed.nodes).find((n) => n.type === 'table');
    expect(table).toBeTruthy();
    const cells = flattenNodes(table?.children ?? []).filter((n) => n.type === 'tableCell');
    expect(cells).toHaveLength(6);
    expect(flattenNodes(table?.children ?? []).find((n) => n.type === 'interpolation')?.value).toBe('a || b');
    const text = flattenNodes(table?.children ?? []).filter((n) => n.type === 'text').map((n) => n.value).join('');
    expect(text).toContain('a | b');
  });

  it('decodes escaped table pipes on the fast Markdown path too', () => {
    const source = '| 条件 | 结果 |\n| --- | --- |\n| 或 | {{ a \\|\\| b }} |';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const table = flattenNodes(parsed.nodes).find((n) => n.type === 'table');
    expect(flattenNodes(table?.children ?? []).find((n) => n.type === 'interpolation')?.value).toBe('a || b');
    const compiled = compileLocal(`<toggle bind="a" label="a">\n<toggle bind="b" label="b">\n\n${source}`);
    expect(compiled.diagnostics).toEqual([]);
    expect(compiled.ok).toBe(true);
  });

  it('parses display and inline math without touching interpolations', () => {
    const parsed = parseLocal('值 $x^2$，以及 $$y = {a \\over b}$$');
    expect(parsed.diagnostics).toEqual([]);
    const all = flattenNodes(parsed.nodes);
    expect(all.find((n) => n.type === 'inlineMath')?.value).toBe('x^2');
    expect(all.find((n) => n.type === 'math')?.value).toBe('y = {a \\over b}');
    expect(all.some((n) => n.type === 'interpolation')).toBe(false);
  });

  it('reports malformed names, closing attributes and unclosed containers', () => {
    const parsed = parseLocal('<panel title="ok">\n  <card>\n  </panel>\n<Card>');
    const codes = parsed.diagnostics.map((d) => d.code);
    expect(codes).toContain('local.tag.mismatch');
    expect(codes).toContain('local.tag.unclosed');
    expect(codes).toContain('local.tag.name');
    const card = parsed.diagnostics.find((d) => d.code === 'local.tag.unclosed' && d.message.includes('card'));
    expect(card?.line).toBe(2);
    expect(card?.column).toBe(3);

    const closing = parseLocal('<card>\n</card foo>');
    expect(closing.diagnostics.map((d) => d.code)).toContain('local.tag.closing');

    const attribute = parseLocal('<slider onClick="x">');
    expect(attribute.diagnostics.map((d) => d.code)).toContain('local.attribute.name');
  });

  it('assigns deterministic unique identifiers', () => {
    const source = '<panel><badge>a</badge><slider bind="a" label="A"></panel>';
    const first = flattenNodes(parseLocal(source).nodes).map((n) => n.id);
    const second = flattenNodes(parseLocal(source).nodes).map((n) => n.id);
    expect(first).toEqual(second);
    expect(new Set(first).size).toBe(first.length);
  });
});

describe('ordinary Markdown compatibility', () => {
  it.each(['Array<T>', 'Array<t>', 'Map<string, number>', '比较 x<y 成立', '价格 $5', '价格 $5、$10', '价格 $5 and $10'])(
    'keeps prose literal without diagnostics: %s',
    (source) => {
      const parsed = parseLocal(source);
      expect(parsed.diagnostics).toEqual([]);
      const all = flattenNodes(parsed.nodes);
      expect(all.some((n) => n.type === 'inlineMath' || n.type === 'component' || n.type === 'fallback')).toBe(false);
      expect(all.filter((n) => n.type === 'text').map((n) => n.value ?? '').join('')).toBe(source);
    },
  );

  it('shields indented code inside a container exactly like at the root', () => {
    for (const body of ['{{ zz }}', '<toggle bind="q" label="q">']) {
      const root = parseLocal(`text\n\n    ${body}\n`);
      const container = parseLocal(`<card title="t">\ntext\n\n    ${body}\n\n</card>`);
      const indented = parseLocal(`<card title="t">\n  text\n\n      ${body}\n\n</card>`);
      for (const parsed of [root, container, indented]) {
        expect(parsed.diagnostics).toEqual([]);
        const all = flattenNodes(parsed.nodes);
        expect(all.filter((n) => n.type === 'code').map((n) => n.value)).toEqual([body]);
        expect(all.some((n) => n.type === 'interpolation' || n.name === 'toggle')).toBe(false);
      }
    }
    const quoted = parseLocal('<card>\n> ```\n> {{ zz }}\n> ```\n</card>');
    expect(flattenNodes(quoted.nodes).filter((n) => n.type === 'code').map((n) => n.value)).toEqual(['{{ zz }}']);
  });

  it('keeps image alt text free of internal placeholder markers', () => {
    const alts = (source: string) => flattenNodes(parseLocal(source).nodes)
      .filter((n) => n.type === 'image' || n.type === 'imageReference').map((n) => n.alt);
    expect(alts('![alt {{ zz }}](https://e.com/a.png)')).toEqual(['alt {{ zz }}']);
    expect(alts('![$x$ and `c`](u.png)')).toEqual(['$x$ and c']);
    expect(alts('![*a* and `c`](u.png)')).toEqual(['a and c']);
    expect(alts('![**{{ zz }}**](u.png)')).toEqual(['{{ zz }}']);
    expect(alts('![ref {{ zz }}][r]\n\n[r]: u.png')).toEqual(['ref {{ zz }}']);
    expect(alts('<card>\n![in {{ zz }}](u.png)\n</card>')).toEqual(['in {{ zz }}']);
    for (const alt of [
      ...alts('![alt {{ zz }}](u.png)'), ...alts('![$x$](u.png)'), ...alts('![**{{ zz }}**](u.png)'),
    ]) expect(alt).not.toMatch(/[\uE000-\uE002]/);
  });

  it('keeps valid inline and display math working', () => {
    const parsed = parseLocal('$5$ 与 $x^2$，以及 $$ y = x $$');
    expect(parsed.diagnostics).toEqual([]);
    const all = flattenNodes(parsed.nodes);
    expect(all.filter((n) => n.type === 'inlineMath').map((n) => n.value)).toEqual(['5', 'x^2']);
    expect(all.find((n) => n.type === 'math')?.value?.trim()).toBe('y = x');
  });
});

describe('basic inline HTML', () => {
  it('maps the six accepted names to ordinary nodes and keeps nesting', () => {
    const source = '<b>粗体 <i>斜体</i></b> <u>下划线</u> <s>删除线</s> <mark>高亮</mark><br>第二行';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const all = flattenNodes(parsed.nodes);
    const strong = all.find((n) => n.type === 'strong')!;
    expect(strong).toBeTruthy();
    expect(flattenNodes(strong.children ?? []).some((n) => n.type === 'emphasis')).toBe(true);
    expect(all.some((n) => n.type === 'underline')).toBe(true);
    expect(all.some((n) => n.type === 'delete')).toBe(true);
    expect(all.some((n) => n.type === 'mark')).toBe(true);
    expect(all.filter((n) => n.type === 'break')).toHaveLength(1);

    const upper = flattenNodes(parseLocal('<B>大写</B>').nodes);
    expect(upper.some((n) => n.type === 'strong')).toBe(true);
  });

  it('accepts every br spelling and works inside containers, lists and tables', () => {
    const parsed = parseLocal('a<br>b<br/>c<br />d');
    expect(parsed.diagnostics).toEqual([]);
    expect(flattenNodes(parsed.nodes).filter((n) => n.type === 'break')).toHaveLength(3);

    const card = parseLocal('<card>\n**粗**与<b>斜</b>\n\n| 列 |\n| --- |\n| <u>值</u> |\n</card>');
    expect(card.diagnostics).toEqual([]);
    const cardNodes = flattenNodes(card.nodes);
    expect(cardNodes.find((n) => n.name === 'card')?.children).toBeTruthy();
    expect(cardNodes.some((n) => n.type === 'strong')).toBe(true);
    expect(cardNodes.some((n) => n.type === 'underline')).toBe(true);
  });

  it('never turns attributes or unknown raw HTML into executable elements', () => {
    const attributed = parseLocal('<b class="x">粗</b>');
    expect(attributed.diagnostics.map((d) => d.code)).toContain('local.html.fallback');
    expect(attributed.diagnostics.every((d) => d.severity === 'warning')).toBe(true);
    expect(flattenNodes(attributed.nodes).some((n) => n.type === 'strong')).toBe(false);

    const raw = parseLocal('<div onclick="alert(1)">x</div>');
    expect(flattenNodes(raw.nodes).some((n) => n.type === 'fallback')).toBe(true);
    expect(flattenNodes(raw.nodes).some((n) => n.type === 'component')).toBe(false);
  });
});

describe('footnote AST', () => {
  it('stores normalized identifiers, original labels and definition children', () => {
    const source = '正文[^Note]后文\n\n[^note]: **加粗**与<i>斜体</i>\n\n    第二段[^second]\n\n    - 列表项\n\n[^second]: 另一个';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const all = flattenNodes(parsed.nodes);
    const references = all.filter((n) => n.type === 'footnoteReference');
    expect(references.map((n) => n.identifier)).toEqual(['note', 'second']);
    expect(references[0].label).toBe('Note');
    expect(references[0].children).toBeUndefined();
    expect(references[0].range.start).toBe(source.indexOf('[^Note]'));

    const definitions = all.filter((n) => n.type === 'footnoteDefinition');
    expect(definitions.map((n) => n.identifier)).toEqual(['note', 'second']);
    expect(definitions[0].label).toBe('note');
    expect(source.slice(definitions[0].range.start, definitions[0].range.end)).toBe('[^note]: **加粗**与<i>斜体</i>\n\n    第二段[^second]\n\n    - 列表项');
    const noteChildren = flattenNodes(definitions[0].children ?? []);
    expect(noteChildren.some((n) => n.type === 'strong')).toBe(true);
    expect(noteChildren.some((n) => n.type === 'emphasis')).toBe(true);
    expect(noteChildren.some((n) => n.type === 'list')).toBe(true);
    expect(JSON.stringify(JSON.parse(JSON.stringify(parsed.nodes)))).toBe(JSON.stringify(parsed.nodes));
  });

  it('keeps undefined references as text and merges case-insensitively', () => {
    const missing = parseLocal('这里[^missing]没有定义');
    expect(missing.diagnostics).toEqual([]);
    expect(flattenNodes(missing.nodes).some((n) => n.type === 'footnoteReference')).toBe(false);
    expect(flattenNodes(missing.nodes).filter((n) => n.type === 'text').map((n) => n.value).join('')).toContain('[^missing]');

    const defined = parseLocal('[^A] 与 [^a]\n\n[^a]: 定义');
    expect(defined.diagnostics).toEqual([]);
    expect(flattenNodes(defined.nodes).filter((n) => n.type === 'footnoteReference')).toHaveLength(2);
  });

  it('keeps controls and interpolation inside definitions inert', () => {
    const parsed = parseLocal('[^bad]: <slider onClick="x"> 与 {{ 1 + }} <b>安全</b>');
    expect(parsed.diagnostics).toEqual([]);
    const all = flattenNodes(parsed.nodes);
    const definition = all.find((n) => n.type === 'footnoteDefinition')!;
    expect(all.some((n) => n.type === 'component' || n.type === 'interpolation')).toBe(false);
    expect(flattenNodes(definition.children ?? []).some((n) => n.type === 'strong')).toBe(true);
  });

  it('charges definition content to the syntax-node budget', () => {
    const parsed = parseLocal('[^a]: **一** **二** **三**', { limits: { maxSyntaxNodes: 3 } });
    expect(parsed.nodes).toEqual([]);
    expect(parsed.diagnostics.some((d) => d.code === 'local.budget')).toBe(true);
  });

  it('does not treat footnote syntax inside code as references or definitions', () => {
    const parsed = parseLocal('`[^a]`\n\n```md\n[^a]\n[^a]: 代码\n```');
    expect(parsed.diagnostics).toEqual([]);
    expect(flattenNodes(parsed.nodes).some((n) => n.type === 'footnoteReference' || n.type === 'footnoteDefinition')).toBe(false);
  });
});

describe('quotes inside attribute interpolations', () => {
  it('parses expressions that reuse the attribute quote style', () => {
    const source = '<const name="a" value="{{["yaozi"]}}">';
    expect(compileLocal(source).diagnostics).toEqual([]);
    const parsed = parseLocal(source);
    const declaration = flattenNodes(parsed.nodes).find((n) => n.type === 'component' && n.name === 'const')!;
    expect(declaration.attrs).toMatchObject({ name: 'a', value: '{{["yaozi"]}}' });
  });

  it('keeps following attributes after an interpolated value with quotes', () => {
    const source = '<number label="{{ "cost" }}" min="1" max="9">';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const number = flattenNodes(parsed.nodes).find((n) => n.type === 'component' && n.name === 'number')!;
    expect(number.attrs).toMatchObject({ label: '{{ "cost" }}', min: '1', max: '9' });
  });

  it('skips interpolations in mixed text and odd quote counts', () => {
    const source = `<number label="say {{ '"' }} and {{ "cost" }}" min="1">`;
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    const number = flattenNodes(parsed.nodes).find((n) => n.type === 'component' && n.name === 'number')!;
    expect(number.attrs).toMatchObject({ label: `say {{ '"' }} and {{ "cost" }}`, min: '1' });
  });

  it('accepts the other quote style and entities without diagnostics', () => {
    for (const value of ["{{ ['hello', 'now'] }}", '{{ [&quot;hello&quot;, &quot;now&quot;] }}']) {
      expect(compileLocal(`<computed name="costs" value="${value}">`).diagnostics).toEqual([]);
    }
    expect(compileLocal('{{ ["hello", "now"][0] }}').diagnostics).toEqual([]);
  });
});

describe('hybrid Markdown pipeline', () => {
  it('projects separated block controls directly with their original ranges and work budget', () => {
    const first = '<slider bind="n" label="N">';
    const second = '<toggle bind="enabled" label="Enabled">';
    const source = `${first}\r\n \t\r\n${second}`;
    const parsed = parseLocal(source);

    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.work?.markdownCalls).toBe(1);
    expect(parsed.nodes.map(({ id, name, range }) => ({ id, name, range }))).toEqual([
      { id: 'local-0', name: 'slider', range: { start: 0, end: first.length } },
      { id: 'local-1', name: 'toggle', range: { start: source.indexOf(second), end: source.length } },
    ]);
    const maxParseWork = parsed.work!.parseWork!;
    expect(parseLocal(source, { limits: { maxParseWork } }).nodes).toEqual(parsed.nodes);
    expect(parseLocal(source, { limits: { maxParseWork: maxParseWork - 1 } }).diagnostics[0]?.messageKey)
      .toBe('local.budget.parse-work');
  });

  it('keeps most blocks fast when only one independent block contains a link', () => {
    const blocks = Array.from({ length: 80 }, (_, i) => i % 2 ? `- Item ${i} with **bold**.\n- next` : `|A|B|\n|-|-|\n|${i}|value|`);
    blocks.splice(40, 0, 'A [link](/path) with \\*escaped\\* text.');
    const source = blocks.join('\n\n');
    const parsed = parseLocal(source);
    expect(parsed.nodes).toEqual(ordinaryRemark(source).nodes);
    expect(parsed.work!.fastBlocks).toBeGreaterThanOrEqual(80);
    expect(parsed.work!.generalBlocks).toBe(1);
    expect(parsed.work!.generalCharacters).toBeLessThan(source.length / 10);
  });

  it('reports exact preflight budget ranges without building a generic tree', () => {
    const source = Array.from({ length: 100 }, (_, i) => `- Item ${i} with **bold**.`).join('\n');
    const expected = ordinaryRemark(source);
    for (const budget of [1, 2, 3, 5, 99, 300]) {
      const parsed = parseLocal(source, { limits: { maxSyntaxNodes: budget } });
      expect(parsed.nodes).toEqual([]);
      expect(parsed.diagnostics).toContainEqual(expect.objectContaining({ code: 'local.budget', range: expected.order[budget].range }));
      expect(parsed.work!.generalBlocks).toBe(0);
    }
  });

  it('keeps mapping storage proportional to fragments in an indented container', () => {
    const source = '<panel>\n    ' + 'plain words '.repeat(5000) + '\n</panel>';
    const parsed = parseLocal(source);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.nodes[0].name).toBe('panel');
    expect(parsed.work!.mappingSegments).toBeLessThan(15);
    const texts = nodesOfType(parsed.nodes, 'text');
    expect(texts[0].range.start).toBe(source.indexOf('plain'));
    expect(texts[0].value).toBe('plain words '.repeat(5000).trimEnd());
  });

  it('preserves budgets after lexical tokens have already consumed nodes', () => {
    const source = '<slider bind="n" label="N">\n\n- One\n- Two\n\nValue {{ n }}';
    for (let budget = 1; budget < 16; budget++) {
      const parsed = parseLocal(source, { limits: { maxSyntaxNodes: budget } });
      if (parsed.diagnostics.length) expect(parsed.nodes).toEqual([]);
      else expect(parsed.syntaxNodes).toBeLessThanOrEqual(budget);
    }
  });
});

describe('deterministic parse budgets', () => {
  it('resolves deep-looking HTML and quoted code before rejecting depth', () => {
    for (const source of [
      '<!--\n' + '> '.repeat(30) + 'inert\n-->\n\nText',
      '> ```\n> ' + '> '.repeat(30) + 'inert\n> ```\n\nText',
      '```\n' + '> '.repeat(30) + 'inert\n```\n\nText',
    ]) expect(parseLocal(source, { limits: { maxMarkdownDepth: 1 } }).diagnostics).toEqual([]);
    expect(parseLocal('- '.repeat(4) + 'Text', { limits: { maxMarkdownDepth: 3 } }).diagnostics)
      .toContainEqual(expect.objectContaining({ code: 'local.budget', messageKey: 'local.budget.markdown-depth' }));
  });

  it('accepts work equal to the limit and rejects the next unit', () => {
    const budget = new ParseWorkBudget({ maxParseWork: 10, maxMarkdownDepth: 10 });
    budget.charge(10, 4, 9);
    expect(budget.parseWork).toBe(10);
    let failure: unknown;
    try {
      budget.charge(1, 4, 9);
    } catch (cause) {
      failure = cause;
    }
    expect(failure).toBeInstanceOf(ParseBudgetError);
    expect((failure as ParseBudgetError).kind).toBe('parse-work');
    expect((failure as ParseBudgetError).limit).toBe(10);
    expect((failure as ParseBudgetError).start).toBe(4);
  });

  it('accepts depth equal to the limit and rejects deeper nesting', () => {
    const budget = new ParseWorkBudget({ maxParseWork: 100, maxMarkdownDepth: 2 });
    budget.observeDepth(1, 0, 4);
    budget.observeDepth(2, 0, 4);
    expect(budget.maxDepth).toBe(2);
    expect(() => budget.observeDepth(3, 0, 4)).toThrowError(ParseBudgetError);
    expect(() => new ParseWorkBudget({ maxParseWork: 100, maxMarkdownDepth: 2 }).observeDepth(3, 0, 4))
      .toThrowError(/2-level/);
  });

  it('ignores non-positive work so an empty source never charges', () => {
    const budget = new ParseWorkBudget({ maxParseWork: 1, maxMarkdownDepth: 1 });
    budget.charge(0, 0, 0);
    budget.charge(-5, 0, 0);
    expect(budget.parseWork).toBe(0);
    expect(() => budget.charge(2, 0, 1)).toThrowError(ParseBudgetError);
  });

  it('rejects deep Markdown nesting before parsing, with an inclusive limit', () => {
    const atLimit = '> '.repeat(1000) + 'text';
    const accepted = parseLocal(atLimit);
    expect(accepted.diagnostics).toEqual([]);
    expect(accepted.work!.maxMarkdownDepth).toBe(1000);

    const deep = '> '.repeat(1001) + 'text';
    const rejected = parseLocal(deep);
    expect(rejected.nodes).toEqual([]);
    expect(rejected.diagnostics).toContainEqual(expect.objectContaining({
      code: 'local.budget',
      messageKey: 'local.budget.markdown-depth',
      params: { limit: 1000 },
    }));
    expect(parseLocal(deep, { limits: { maxMarkdownDepth: 2000 } }).diagnostics).toEqual([]);
  });

  it('never mistakes fenced, indented or inline code for Markdown containers', () => {
    const source = [
      '```',
      '> '.repeat(1200) + 'quoted looking code',
      '- '.repeat(1200) + 'list looking code',
      '```',
      '',
      '    > indented code',
      '    - indented code',
      '',
      '`> ' + ' > '.repeat(1200) + '`',
    ].join('\n');
    expect(parseLocal(source).diagnostics).toEqual([]);
  });

  it('enforces a configurable parse-work budget and allows raising it', () => {
    const source = 'hello world';
    const rejected = parseLocal(source, { limits: { maxParseWork: 1 } });
    expect(rejected.nodes).toEqual([]);
    expect(rejected.diagnostics).toContainEqual(expect.objectContaining({
      code: 'local.budget',
      messageKey: 'local.budget.parse-work',
      params: { limit: 1 },
    }));
    expect(parseLocal(source, { limits: { maxParseWork: 1_000_000 } }).nodes).toEqual(parseLocal(source).nodes);
  });

  it('validates the new limit values and rejects unknown limit keys', () => {
    for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '5', null, true]) {
      const parsed = parseLocal('hello', { limits: { maxParseWork: value } } as unknown as LocalCompileOptions);
      expect(parsed.nodes).toEqual([]);
      expect(parsed.diagnostics[0]).toEqual(expect.objectContaining({ code: 'local.options.invalid' }));
      expect(parsed.diagnostics[0].message).toContain('maxParseWork');
      const depth = parseLocal('hello', { limits: { maxMarkdownDepth: value } } as unknown as LocalCompileOptions);
      expect(depth.diagnostics[0]).toEqual(expect.objectContaining({ code: 'local.options.invalid' }));
      expect(depth.diagnostics[0].message).toContain('maxMarkdownDepth');
    }
    expect(parseLocal('hello', { limits: { maxParseWork: 10, maxMarkdownDepth: 10 } }).diagnostics).toEqual([]);
    const unknown = parseLocal('hello', { limits: { maxParseWork: 10, bogus: 1 } } as unknown as LocalCompileOptions);
    expect(unknown.nodes).toEqual([]);
    expect(unknown.diagnostics[0]).toEqual(expect.objectContaining({
      code: 'local.options.invalid',
      messageKey: 'local.options.invalid.limits-unknown',
      params: { detail: 'bogus' },
    }));
  });
});

describe('session-scoped parse reuse', () => {
  const table = '|A|B|\n|-|-|\n|same|same|\n|same|same|';

  it('produces exactly the same nodes and diagnostics as an independent parse', () => {
    const source = `${table}\n\n- alpha\n- beta\n\nSimple paragraph with **bold** text.`;
    const session = new LocalParseSession();
    const first = session.parse(source);
    const independent = parseLocal(source);
    expect(first.nodes).toEqual(independent.nodes);
    expect(first.diagnostics).toEqual(independent.diagnostics);
    const second = session.parse(source);
    expect(second.nodes).toEqual(independent.nodes);
    expect(second.work?.reusedBlocks ?? 0).toBeGreaterThan(0);
  });

  it('reuses whole plans for identical block text', () => {
    const session = new LocalParseSession();
    session.parse(table);
    const before = session.stats.reusedBlocks;
    session.parse(table);
    expect(session.stats.reusedBlocks).toBeGreaterThan(before);
    expect(session.stats.hits).toBeGreaterThan(0);
    expect(session.stats.entries).toBeGreaterThan(0);
  });

  it('reuses unchanged table rows and list items when one row/item changes', () => {
    const session = new LocalParseSession();
    session.parse(table);
    const edited = '|A|B|\n|-|-|\n|same|same|\n|same|**same**|';
    const parsed = session.parse(edited);
    expect(parsed.nodes).toEqual(parseLocal(edited).nodes);
    expect(parsed.work?.reusedRows ?? 0).toBeGreaterThan(0);
    expect(session.stats.reusedRows).toBeGreaterThan(0);

    const listSession = new LocalParseSession();
    listSession.parse('- one\n- two');
    const listEdited = '- one\n- **two**';
    expect(listSession.parse(listEdited).nodes).toEqual(parseLocal(listEdited).nodes);
    expect(listSession.stats.reusedItems).toBeGreaterThan(0);
  });

  it('clears entries on an option change, clear() and dispose()', () => {
    const session = new LocalParseSession();
    session.parse(table);
    expect(session.stats.entries).toBeGreaterThan(0);

    session.parse('', { markdownBreaks: true });
    expect(session.stats.entries).toBe(0);

    session.parse(table);
    expect(session.stats.entries).toBeGreaterThan(0);
    session.clear();
    expect(session.stats.entries).toBe(0);
    expect(session.stats.hits).toBe(0);
    expect(session.stats.misses).toBe(0);

    session.dispose();
    expect(() => session.parse('x')).toThrowError(/disposed/);
  });

  it('reports additive parser work fields without exposing a document', () => {
    const session = new LocalParseSession();
    const parsed = session.parse(table);
    expect(parsed.work?.parseWork ?? 0).toBeGreaterThan(0);
    expect(parsed.work?.maxMarkdownDepth).toBe(0);
    expect(parsed.work?.timings).toBeDefined();
    expect(parsed.work?.cacheMisses ?? 0).toBeGreaterThan(0);
  });
});

describe('heading target reuse across document revisions', () => {
  function index(source: string, namespace = 'test') {
    const result = compileLocal(source);
    if (!result.ok) throw Error(result.diagnostics.map((d) => d.message).join('; '));
    return createHeadingAnchors(result.document, namespace);
  }

  it('keeps the lookup across renumbering and level changes, retaining older render trees', () => {
    const lookup = createHeadingLookup();
    const before = index('# Title\n\n## 说明\n\n# Title');
    const view = lookup(before);
    const after = index('Prelude\n\n### **Title**\n\n# 说明\n\n## Title');
    expect(lookup(after)).toBe(view);
    for (const [node, id] of [...before.ids, ...after.ids]) expect(view.ids.get(node)).toBe(id);
    expect(view.resolve('#%E8%AF%B4%E6%98%8E')).toBe('#test-说明');
    expect(view.targetId('title-1')).toBe('test-title-1');
    expect(view.referenceId('title')).toBe('test-title');
  });

  it('invalidates when a retained duplicate is assigned a different slug, including undo', () => {
    const lookup = createHeadingLookup();
    const first = index('# A\n\n## A');
    const [one, two] = [...first.ids.keys()];
    const prior = lookup(first);
    const reversed = { ...first, ids: new Map([[two, 'test-a'], [one, 'test-a-1']]) };
    const next = lookup(reversed);
    expect(next).not.toBe(prior);
    expect(prior.ids.get(one)).toBe('test-a');
    expect(next.ids.get(one)).toBe('test-a-1');
    expect(lookup(first)).not.toBe(next);
    expect(next.ids.get(two)).toBe('test-a');
  });

  it('resets on insert, delete, order, namespace, explicit anchors or changed initial values', () => {
    const lookup = createHeadingLookup();
    const cases = [
      index('# A'), index('# A\n\n# B'), index('# B\n\n# A'), index('# A'), index('# A', 'other'),
      index('# A\n\n<anchor id="extra">'), index('# A\n\n<anchor id="replacement">'),
      index('<number bind="n" label="N" initial="2">\n\n# Value {{ n }}'),
      index('<number bind="n" label="N" initial="3">\n\n# Value {{ n }}'),
    ];
    expect(cases[5].anchorIds.size).toBe(1);
    for (let i = 1; i < cases.length; i++) {
      const previous = lookup(cases[i - 1]);
      const next = lookup(cases[i]);
      expect(next).not.toBe(previous);
      for (const [node, id] of cases[i].ids) expect(next.ids.get(node)).toBe(id);
    }
  });

  it('never aliases explicit HTML id maps or anchors during a rapid edit stream', () => {
    const lookup = createHeadingLookup();
    const plain = index('# A');
    const node = [...plain.ids.keys()][0];
    const html = { ...plain, htmlIds: new Map([[node, 'test-extra']]) };
    expect(lookup(html)).toBe(html);
    const original = lookup(plain);
    for (let i = 0; i < 50; i++) {
      const input = index('Edit ' + i + '\n\n# A');
      expect(lookup(input)).toBe(original);
      expect(original.ids.get([...input.ids.keys()][0])).toBe('test-a');
    }
    expect(original.ids.get(node)).toBe('test-a');
  });
});

describe('source indexing and segmented mappings', () => {
  it('keeps LF diagnostic coordinates and seeks non-monotonically', () => {
    const context = new SourceContext('one\r\ntwo\rthree\nlast');
    expect(context.lineStarts).toEqual([0, 5, 15]);
    expect(context.logicalLineCount).toBe(4);
    expect([18, 0, 6, 14, 15].map((n) => context.lineStartAt(n))).toEqual([15, 0, 5, 5, 15]);
  });

  it('matches dense mappings at source/generation/deletion boundaries and EOF', () => {
    const source = '\ufeffone\n    two\n  three';
    const context = new SourceContext(source);
    const mapped = new MappedSource(context);
    mapped.original(0, 5, 0, false, true);
    mapped.generated('MARK', 5);
    mapped.original(5, source.length, 4);
    mapped.finish(source.length);
    expect(mapped.text()).toBe('one\nMARKtwo\nthree');
    const dense = [1, 2, 3, 4, 5, 5, 5, 5, 9, 10, 11, 12, 15, 16, 17, 18, 19, 20];
    expect(Array.from({ length: mapped.length + 1 }, (_, n) => mapped.at(n, -1))).toEqual(dense);
    expect(mapped.at(-1, -99)).toBe(-99);
    expect(mapped.at(999, -99)).toBe(-99);
    expect(mapped.segmentCount).toBeLessThan(6);
  });

  it('matches the old per-character dedent mapping across generated ranges', () => {
    let seed = 51;
    const next = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
    for (let trial = 0; trial < 150; trial++) {
      const source = '\ufeff' + Array.from({ length: 20 }, () => ' '.repeat(next(7)) + 'abc🙂'.repeat(next(5)) + ['\n', '\r\n', '\r'][next(3)]).join('');
      const mapped = new MappedSource(new SourceContext(source));
      const dense: number[] = [];
      let text = '';
      let from = 0;
      while (from < source.length) {
        const to = Math.min(source.length, from + 1 + next(20));
        const indent = next(5);
        mapped.original(from, to, indent, false, true);
        for (let i = from; i < to; i++) {
          if (i === 0 && source.charCodeAt(i) === 0xfeff) continue;
          const line = source.lastIndexOf('\n', i - 1) + 1;
          let skip = 0;
          while (skip < indent && (source[line + skip] === ' ' || source[line + skip] === '\t')) skip++;
          if (indent && i < line + skip) continue;
          text += source[i];
          dense.push(i);
        }
        if (next(3) === 0) { mapped.generated('!!', from); text += '!!'; dense.push(from, from); }
        from = to;
      }
      mapped.finish(source.length);
      dense.push(source.length);
      expect(mapped.text()).toBe(text);
      for (let i = dense.length - 1; i >= 0; i--) expect(mapped.at(i, -1)).toBe(dense[i]);
    }
  });

  it('maps an indented 200k character line with a constant number of segments', () => {
    const source = '    ' + 'x'.repeat(200_000);
    const mapped = new MappedSource(new SourceContext(source));
    mapped.original(0, source.length, 4);
    mapped.finish(source.length);
    expect(mapped.text()).toBe('x'.repeat(200_000));
    expect(mapped.segmentCount).toBe(1);
  });

  it('uses complete physical quote prefixes even when append ranges split them', () => {
    const source = '> >     text\r\n> >     next';
    const mapped = new MappedSource(new SourceContext(source));
    for (let i = 0; i < source.length; i++) mapped.original(i, i + 1, 4, true);
    mapped.finish(source.length);
    expect(mapped.text()).toBe('text\r\nnext');
    expect(mapped.at(6, -1)).toBe(source.indexOf('next'));
  });
});

describe('shared source facts', () => {
  it('counts physical lines and blockquote/list depth for LF, CRLF and CR', () => {
    for (const ending of ['\n', '\r\n', '\r']) {
      const source = ['# Heading', '', '> one', '> > two', '- item', '| a | b |', '| - | - |', '| 1 | 2 |'].join(ending);
      const facts = new SourceContext(source).facts;
      expect(facts.lines.length).toBe(8);
      expect(facts.lines.every((line) => line.text.indexOf('\r') < 0 && line.text.indexOf('\n') < 0)).toBe(true);
      expect(facts.maxMarkdownDepth).toBe(2);
    }
  });

  it('tracks nested list levels by marker column, not by raw indentation', () => {
    const facts = new SourceContext('- a\n  - b\n    - c\n      - d').facts;
    expect(facts.maxMarkdownDepth).toBe(4);
    const single = new SourceContext(' '.repeat(4000) + '- x').facts;
    expect(single.maxMarkdownDepth).toBe(0);
  });

  it('never counts > or - inside fenced, indented or inline code as containers', () => {
    const source = [
      '```',
      '> '.repeat(1200) + 'quoted looking code',
      '- '.repeat(1200) + 'list looking code',
      '```',
      '',
      '    > indented code',
      '    - indented code',
      '',
      '`> ' + '> '.repeat(1200) + '`',
    ].join('\n');
    const facts = new SourceContext(source).facts;
    expect(facts.maxMarkdownDepth).toBe(0);
    expect(facts.fenceSpans.length).toBe(1);
    expect(facts.fenceSpans[0].from).toBe(0);
  });

  it('closes a list when a blank line is followed by text at or left of the marker', () => {
    expect(new SourceContext('- item\n\npara').facts.lines.map((line) => line.depth)).toEqual([1, 0, 0]);
    expect(new SourceContext('1. item\n\n## heading').facts.lines[2].depth).toBe(0);
    expect(new SourceContext('- a\n  - b\n\n  para').facts.lines[3].depth).toBe(1);
    expect(new SourceContext('- item\n\n  more').facts.lines[2].depth).toBe(1);
    expect(new SourceContext('- item\nlazy').facts.lines[1].depth).toBe(1);
    expect(new SourceContext('- a\n\npara\n  - b').facts.lines[3].depth).toBe(1);
  });

  it('does not open a fence on a backtick line whose info string contains a backtick', () => {
    const facts = new SourceContext('```js `x`\n> quoted\n').facts;
    expect(facts.fenceSpans).toEqual([]);
    expect(facts.lines[0].fenced).toBe(false);
    expect(facts.lines[1].quoteDepth).toBe(1);
    expect(new SourceContext('~~~js `x`\n> code\n~~~').facts.fenceSpans.length).toBe(1);
  });

  it('ignores a leading BOM when reading the first line', () => {
    const facts = new SourceContext('\ufeff> > quoted').facts;
    expect(facts.maxMarkdownDepth).toBe(2);
    expect(facts.lines[0].quoteDepth).toBe(2);
  });
});

describe('source syntax revision gate', () => {
  const header = '<!-- rhemlet: v1 -->';

  it('rejects an unsupported explicit version before evaluating declarations', () => {
    const result = compileLocal('<!-- rhemlet: local-draft-99 -->\n<const name="bad" value="{{ 1 / 0 }}">');
    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((item) => item.code)).toEqual(['local.version.unsupported']);
    expect(formatLocalDiagnostic(result.diagnostics[0], 'zh')).toContain('local-draft-99');
  });

  it('requires migration for explicitly historical revisions', () => {
    for (const revision of ['local-draft-1', 'local-draft-2', 'local-draft-3', 'v2']) {
      expect(compileLocal(`<!-- rhemlet: ${revision} -->\n# Old`).diagnostics)
        .toEqual([expect.objectContaining({ code: 'local.version.unsupported', severity: 'error' })]);
    }
  });

  it('accepts an explicit revision, BOM, comments and a theme without shifting positions', () => {
    const source = `\uFEFF<!-- note -->\r\n${header}\r\n<theme name="default">\r\n<number bind="n" label="Count" initial="2">\r\n\r\n{{ n * 3 }}`;
    const result = compileLocal(source);
    expect(result.diagnostics).toEqual([]);
    if (!result.ok) throw new Error('Expected a valid document');
    expect(result.document.syntaxVersion).toBe('v1');
    expect(result.document.versionDeclaration).toEqual({
      version: 'v1', range: { start: source.indexOf(header), end: source.indexOf(header) + header.length },
    });
    expect(result.document.nodes.find((node) => node.name === 'number')?.range.start).toBe(source.indexOf('<number'));
    const runtime = createLocalRuntime(result.document);
    try { expect(runtime.evaluate('n * 3')).toBe(6); } finally { runtime.dispose(); }
  });

  it('keeps unversioned sources compatible without a new warning', () => {
    const result = compileLocal('<number bind="n" label="Count">');
    expect(result.diagnostics).toEqual([]);
    if (!result.ok) throw new Error('Expected a valid document');
    expect(result.document.syntaxVersion).toBe('v1');
    expect(result.document.versionDeclaration).toBeUndefined();
  });

  it.each([
    [`${header}\n${header}\n# Body`, 'local.version.duplicate'],
    ['<!-- rhemlet: something -->\n# Body', 'local.version.malformed'],
    ['<!-- rhemlet local-draft-99 -->\n# Body', 'local.version.malformed'],
    ['<!-- rhemlet: v1\n# Body', 'local.version.malformed'],
    [`# Body\n${header}`, 'local.version.placement'],
    [`<theme name="default">\n${header}\n# Body`, 'local.version.placement'],
    [`<panel>\n${header}\n</panel>`, 'local.version.placement'],
  ])('rejects invalid declaration placement/shape: %s', (source, code) => {
    const result = compileLocal(source);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((item) => item.code)).toContain(code);
  });

  it('ignores directive examples inside code, math and unknown fallback regions', () => {
    const source = `\`${header}\`\n\n\`\`\`markdown\n<!-- rhemlet: local-draft-99 -->\n\`\`\`\n\n$$\n${header}\n$$\n\n<future>\n${header}\n</future>`;
    expect(compileLocal(source).diagnostics.filter((item) => item.code.startsWith('local.version.'))).toEqual([]);
  });
});

describe('source upgrade and migration APIs', () => {
  const header = '<!-- rhemlet: v1 -->';
  const number = '<number bind="count" label="Count" initial="2" min="0" max="10">\n\n{{ count * 3 }}';

  it.each(['rhemlet', 'reactive-md'])('accepts both spellings under %s without migrating source', prefix => {
    for (const version of ['v1', 'local-draft-4']) {
      const source = '<!-- ' + prefix + ': ' + version + ' -->\r\n' + number;
      const compiled = compileLocal(source);
      expect(compiled.diagnostics).toEqual([]);
      if (!compiled.ok) throw new Error('Expected a valid document');
      expect(compiled.document).toMatchObject({ source, syntaxVersion: 'v1', versionDeclaration: { version } });
      expect(inspectLocalSourceVersion(source)).toMatchObject({
        declaredVersion: version, effectiveVersion: 'v1', supported: true, diagnostics: [],
      });
      for (const fromVersion of [undefined, 'local-draft-4', 'v1']) {
        expect(migrateLocalSource(source, { fromVersion })).toMatchObject({
          ok: true, toVersion: 'v1', needsMigration: false, changed: false, source, edits: [], diagnostics: [],
        });
      }
    }
  });

  it('validates historical source declarations without rewriting valid source or losing offsets', () => {
    const legacy = (version: string) => `<!-- reactive-md: ${version} -->`;
    const header = legacy('local-draft-4 + macros');
    const current = `\uFEFF${header}\r\n\r\nText`;
    expect(inspectLocalSourceVersion(current)).toMatchObject({
      declaredVersion: 'local-draft-4', effectiveVersion: 'v1', features: ['macros'], supported: true,
      range: { start: 1, end: 1 + header.length },
    });
    const compiled = compileLocal(current);
    expect(compiled.ok && compiled.document.versionDeclaration?.features).toEqual(['macros']);
    expect(migrateLocalSource(current)).toMatchObject({ ok: true, changed: false, source: current });
    const draft3 = `${legacy('local-draft-3')}\r\n\r\nBody`;
    const migrated = migrateLocalSource(draft3);
    expect(migrated).toMatchObject({ ok: true, changed: true, source: '<!-- rhemlet: v1 -->\r\n\r\nBody' });
    expect(migrateLocalSource(migrated.source).changed).toBe(false);
    for (const [source, code] of [
      [legacy('local-draft-9'), 'local.version.unsupported'],
      [legacy('not-a-version'), 'local.version.malformed'],
      [legacy('local-draft-4') + '\n<!-- rhemlet: v1 -->', 'local.version.duplicate'],
    ]) {
      expect(inspectLocalSourceVersion(source).diagnostics.map(d => d.code)).toContain(code);
      const result = compileLocal(source);
      expect(result.ok).toBe(false);
      expect(result.diagnostics.map(d => d.code)).toContain(code);
      expect(migrateLocalSource(source)).toMatchObject({ ok: false, changed: false, source });
    }
    expect(inspectLocalSourceVersion('<!-- reactive-md-not-a-header -->')).toMatchObject({ declaredVersion: null, diagnostics: [] });
  });

  it('inspects versions without evaluating declarations', () => {
    expect(inspectLocalSourceVersion(`${header}\n<const name="bad" value="{{ 1 / 0 }}">`))
      .toMatchObject({ declaredVersion: 'v1', effectiveVersion: 'v1', supported: true, diagnostics: [] });
    expect(inspectLocalSourceVersion('<!-- rhemlet: local-draft-9 -->'))
      .toMatchObject({ declaredVersion: 'local-draft-9', supported: false });
    expect(inspectLocalSourceVersion('<!-- rhemlet: local-draft-3 -->'))
      .toMatchObject({ declaredVersion: 'local-draft-3', supported: false });
    expect(inspectLocalSourceVersion(number)).toMatchObject({ declaredVersion: null, effectiveVersion: 'v1', supported: true });
  });

  it('pins unversioned source and preserves BOM, CRLF, code and body bytes', () => {
    const source = '\uFEFF<!-- author -->\r\n' + number.replaceAll('\n', '\r\n') + '\r\n\r\n```text\r\n{{ unchanged }}\r\n```\r\n';
    const result = migrateLocalSource(source, { fromVersion: 'local-draft-1' });
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.source).toBe(`\uFEFF${header}\r\n\r\n${source.slice(1)}`);
    expect(result.edits).toEqual([{ range: { start: 1, end: 1 }, text: `${header}\r\n\r\n` }]);
    expect(compileLocal(result.source).ok).toBe(true);
    expect(migrateLocalSource(result.source)).toMatchObject({ ok: true, changed: false, edits: [], source: result.source });
  });

  it('replaces an old declaration and keeps all remaining bytes', () => {
    const old = '<!-- rhemlet: local-draft-1 -->';
    const source = `<!-- author -->\n${old}\n\n${number}`;
    const result = migrateLocalSource(source);
    expect(result).toMatchObject({ ok: true, fromVersion: 'local-draft-1', needsMigration: true, changed: true });
    expect(result.source).toBe(source.replace(old, header));
    expect(checkLocalUpgrade(result.source)).toMatchObject({ ok: true, needsMigration: false });
  });

  it.each([
    ['<number bind="sum" label="Cost">\n\n{{ sum }}', 'local.upgrade.reserved-binding'],
    ['<text color="red">Previously inert</text>', 'local.upgrade.tag'],
    ['<else>Previously inert</else>', 'local.upgrade.tag'],
    ['<computed name="total" value="{{ 1 }}">', 'local.upgrade.tag'],
    ['<input bind="name" label="Name" max-length="10">', 'local.upgrade.text-length'],
    ['{{ sum([1, 2]) }}', 'local.upgrade.expression'],
    ['{{ missing }}', 'local.binding.unknown'],
    ['<!-- rhemlet: local-draft-99 -->\n# Future', 'local.upgrade.from-version'],
    ['# Late\n<!-- rhemlet: local-draft-1 -->', 'local.version.placement'],
  ])('refuses unsafe old-source upgrades and returns unchanged source: %s', (source, code) => {
    const result = migrateLocalSource(source, { fromVersion: 'local-draft-1' });
    expect(result.ok).toBe(false);
    expect(result.source).toBe(source);
    expect(result.changed).toBe(false);
    expect(result.edits).toEqual([]);
    expect(result.diagnostics.map((item) => item.code)).toContain(code);
  });

  it('allows only an explicitly accepted counting change and keeps its warning', () => {
    const source = '<input bind="name" label="Name" initial="😀" max-length="1">';
    const result = migrateLocalSource(source, { fromVersion: 'local-draft-1', allowSemanticChanges: true });
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'local.upgrade.text-length', severity: 'warning' }));
    expect(migrateLocalSource('<text color="red">Literal</text>', { fromVersion: 'local-draft-1', allowSemanticChanges: true }).ok).toBe(false);
  });

  it('does not mistake strings, code or fallback content for new active expressions', () => {
    const source = '{{ "sum([1, 2])" }}\n\n`<text color="red">literal</text>`\n\n<future>\n<computed name="n" value="{{ 2 }}">\n</future>';
    expect(migrateLocalSource(source, { fromVersion: 'local-draft-1' }).ok).toBe(true);
  });

  it('migrates local-draft-2 source and blocks newly active external and else tags', () => {
    const draft2 = '<!-- rhemlet: local-draft-2 -->\n\n# Draft two\n';
    const migrated = migrateLocalSource(draft2);
    expect(migrated).toMatchObject({ ok: true, fromVersion: 'local-draft-2', changed: true });
    expect(migrated.source).toContain('<!-- rhemlet: v1 -->');

    const withExternal = '<!-- rhemlet: local-draft-2 -->\n\n<external name="rate" type="number">\n';
    const blocked = migrateLocalSource(withExternal);
    expect(blocked.ok).toBe(false);
    expect(blocked.source).toBe(withExternal);
    expect(blocked.diagnostics.map((item) => item.code)).toContain('local.upgrade.tag');

    const withElse = '<!-- rhemlet: local-draft-2 -->\n\n<else>Previously inert</else>\n';
    const blockedElse = migrateLocalSource(withElse);
    expect(blockedElse.ok).toBe(false);
    expect(blockedElse.source).toBe(withElse);
    expect(blockedElse.diagnostics.map((item) => item.code)).toContain('local.upgrade.tag');
  });

  it('migrates local-draft-3 source and blocks every activating else with a source position', () => {
    const draft3 = '<!-- rhemlet: local-draft-3 -->\n\n# Draft three\n';
    const migrated = migrateLocalSource(draft3);
    expect(migrated).toMatchObject({ ok: true, fromVersion: 'local-draft-3', changed: true });
    expect(migrated.source).toContain('<!-- rhemlet: v1 -->');
    expect(compileLocal(migrated.source).ok).toBe(true);

    const orphan = '<!-- rhemlet: local-draft-3 -->\n\n<else>Old literal</else>\n';
    const blockedOrphan = migrateLocalSource(orphan);
    expect(blockedOrphan.ok).toBe(false);
    expect(blockedOrphan.source).toBe(orphan);
    expect(blockedOrphan.diagnostics).toContainEqual(expect.objectContaining({
      code: 'local.upgrade.tag',
      range: expect.objectContaining({ start: orphan.indexOf('<else>') }),
    }));

    const paired = '<!-- rhemlet: local-draft-3 -->\n\n<if when="{{ true }}">Then</if>\n<else>Else</else>\n';
    const blockedPaired = migrateLocalSource(paired);
    expect(blockedPaired.ok).toBe(false);
    expect(blockedPaired.diagnostics).toContainEqual(expect.objectContaining({
      code: 'local.upgrade.tag',
      range: expect.objectContaining({ start: paired.indexOf('<else>') }),
    }));

    const examples = [
      '<!-- rhemlet: local-draft-3 -->',
      '',
      'Inline `<else>` example.',
      '',
      '```markdown',
      '<else>Example</else>',
      '```',
      '',
      '<!-- <else> comment -->',
    ].join('\n');
    expect(migrateLocalSource(examples).ok).toBe(true);

    const unversioned = migrateLocalSource(number, { fromVersion: 'local-draft-3' });
    expect(unversioned.ok).toBe(true);
    expect(unversioned.source).toContain('<!-- rhemlet: v1 -->');

    const unversionedElse = migrateLocalSource(`${number}\n<else>Old literal</else>\n`, { fromVersion: 'local-draft-3' });
    expect(unversionedElse.ok).toBe(false);
    expect(unversionedElse.diagnostics.map((item) => item.code)).toContain('local.upgrade.tag');
  });

  it('rejects an explicit source-version override conflict and invalid options', () => {
    expect(checkLocalUpgrade(`${header}\n${number}`, { fromVersion: 'local-draft-1' }).ok).toBe(false);
    expect(checkLocalUpgrade(number, null as never).ok).toBe(false);
    expect(checkLocalUpgrade(number, { allowSemanticChanges: 'yes' } as never).ok).toBe(false);
  });

  it('keeps unversioned current capabilities when no historical version is requested', () => {
    expect(migrateLocalSource('<const name="rate" value="{{ 3 }}">\n\n{{ rate }}').ok).toBe(true);
  });

  it('rejects hand-built documents explicitly marked for a different runtime revision', () => {
    const result = compileLocal(number);
    if (!result.ok) throw new Error('Expected valid fixture');
    expect(() => createLocalRuntime({ ...result.document, syntaxVersion: 'local-draft-99' } as unknown as LocalDocument)).toThrow(/migrate/i);
  });

  it('does not let author rename edit an unsupported revision', () => {
    expect(() => renameLocalBinding(`<!-- rhemlet: local-draft-99 -->\n${number}`, 'count', 'people')).toThrow(/safely/);
  });
});

describe('deep component container nesting', () => {
  const nested = (depth: number) => '<panel>\n'.repeat(depth) + 'x' + '\n</panel>'.repeat(depth);

  it('accepts depths 50 and 100 and rejects 101, 1000, and unclosed 1000 with exact ranges', () => {
    expect(parseLocal(nested(50)).diagnostics).toEqual([]);
    expect(parseLocal(nested(100)).diagnostics).toEqual([]);

    for (const source of [nested(101), nested(1000), '<panel>\n'.repeat(1000)]) {
      const parsed = parseLocal(source);
      expect(parsed.nodes).toEqual([]);
      expect(parsed.diagnostics).toContainEqual(expect.objectContaining({
        code: 'local.budget',
        messageKey: 'local.budget.nesting',
        line: 101,
        column: 1,
        range: { start: 800, end: 807 },
        params: { limit: 100 },
      }));
    }
  });

  it('preserves container parsing for indented, mismatched, and mid-line nested containers', () => {
    const indented = '  <panel>\n    <panel>\n      - item\n    </panel>\n  </panel>';
    expect(parseLocal(indented).diagnostics).toEqual([]);

    const midLine = '<panel>\nhello<panel>- item</panel>\n</panel>';
    const midParsed = parseLocal(midLine);
    expect(midParsed.diagnostics).toEqual([]);
    const inner = midParsed.nodes[0]?.children?.find(c => c.type === 'component' && c.name === 'panel')
      ?? midParsed.nodes[0]?.children?.[0]?.children?.find(c => c.type === 'component' && c.name === 'panel');
    expect(inner?.children?.[0]?.type).toBe('list');

    const mismatch = parseLocal('<panel><card></panel>');
    expect(mismatch.diagnostics.some(d => d.code === 'local.tag.mismatch')).toBe(true);
    expect(mismatch.diagnostics.some(d => d.code === 'local.tag.unclosed')).toBe(true);
  });

  it('still runs ensureDepth when an inner container ends with a list marker right before its closing tag', () => {
    const parsed = parseLocal('<panel>\n<panel>\n-</panel>\n</panel>', { limits: { maxMarkdownDepth: 1 } });
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.work?.maxMarkdownDepth).toBe(1);
  });

  it('shields fenced lines inside bounded HTML regions without scanning past the region end', () => {
    const flatten = (nodes: readonly LocalNode[]): LocalNode[] =>
      nodes.flatMap(n => [n, ...flatten(n.children ?? [])]);
    for (const src of ['<div>\n~~~<slider /></div>', '<div>\n```<slider /></div>']) {
      const parsed = parseLocal(src);
      expect(flatten(parsed.nodes).some(n => n.type === 'component' && n.name === 'slider')).toBe(false);
    }
  });
});
