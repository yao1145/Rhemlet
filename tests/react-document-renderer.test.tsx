import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { countLocalCodePoints, formatLocalDiagnostic } from '../src/local';
import { compileLocal } from '../src/local/compilation/compiler';
import { collectNodeDependencies } from '../src/local/compilation/dependencies';
import { createLocalRuntime, updateLocalRuntime } from '../src/local/runtime/runtime';
import {
  completeLocalSource,
  formatLocalSource,
  renameLocalBinding,
} from '../src/local/source/authoring';
import { walkLocalNodes } from '../src/local/source/source-context';
import type { LocalDocument, LocalNode, LocalRuntime, LocalValue } from '../src/local/types';
import { createCompilerV2CompileSession } from '../src/compiler/frontends/javascript/compile-session';
import { MAX_INLINE_IMAGE_BYTES, MAX_LOCAL_DOCUMENT_LENGTH } from '../src/contracts/limits';
import { LocalLocaleProvider, type LocalLocale } from '../src/react/localization';
import { createReactHost } from '../src/react/package';
import {
  createPreparedWorkerHost,
  PreparedDocumentView,
  prepareWorkerDocument,
} from '../src/react/prepared';
import { CodeBlockView, MAX_HIGHLIGHT_CHARS } from '../src/react/rendering/code/code-block';
import { CodeBlockCore } from '../src/react/rendering/code/code-block-core';
import {
  acceptLocalCodeHighlights,
  prepareLocalCodeHighlights,
} from '../src/react/rendering/code/code-preparation';
import {
  highlightCode,
  MAX_HIGHLIGHT_CACHE_ENTRIES,
  peekHighlightCode,
  readTokens,
} from '../src/react/rendering/code/highlight';
import {
  LocalDocumentView,
  LocalReactiveDocument,
  textProblem,
  type LocalUrlPolicy,
} from '../src/react/rendering/document/LocalDocumentView';
import {
  blockInputsEqual,
  dependencyIndexEqual,
  projectAnchors,
  projectFootnotes,
  sameAnchorProjection,
  sameFootnoteProjection,
  validationProjectionKey,
} from '../src/react/rendering/document/view-revision';
import { ZoomableImage } from '../src/react/rendering/image/image-view';
import { renderLocalStaticDocument, renderLocalStaticMarkup } from '../src/react/server';
import { ALL, HIGHLIGHT, HTML, MATH, standardViewDemand } from '../src/standard-view-demand';

function compileDocument(source: string): LocalDocument {
  const result = compileLocal(source);
  if (!result.ok) {
    throw new Error(
      result.diagnostics.map((item) => `${item.code}: ${item.message}`).join('; '),
    );
  }
  return result.document;
}

function compileWithRuntime(source: string): {
  document: LocalDocument;
  runtime: LocalRuntime;
} {
  const document = compileDocument(source);
  return { document, runtime: createLocalRuntime(document) };
}

function renderDocument(
  document: LocalDocument,
  runtime: LocalRuntime,
  options: {
    locale?: LocalLocale;
    mode?: 'static' | 'interactive';
    urlPolicy?: LocalUrlPolicy;
  } = {},
): string {
  return renderToStaticMarkup(
    <LocalDocumentView
      document={document}
      runtime={runtime}
      locale={options.locale}
      mode={options.mode}
      urlPolicy={options.urlPolicy}
    />,
  );
}

function plainText(html: string): string {
  return html
    .replace(/<!--.*?-->/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function mountSource(
  source: string,
  options: { locale?: LocalLocale; urlPolicy?: LocalUrlPolicy } = {},
): { html: string; text: string } {
  const { document, runtime } = compileWithRuntime(source);
  try {
    const html = renderDocument(document, runtime, options);
    return { html, text: plainText(html) };
  } finally {
    runtime.dispose();
  }
}

function flattenNodes(nodes: readonly LocalNode[]): LocalNode[] {
  return nodes.flatMap((node) => [node, ...flattenNodes(node.children ?? [])]);
}

function findComponent(document: LocalDocument, name: string, index = 0): LocalNode {
  const found = flattenNodes(document.nodes).filter(
    (node) => node.type === 'component' && node.name === name,
  );
  const node = found[index];
  if (!node) throw new Error(`Missing component ${name}`);
  return node;
}

function allIds(html: string): string[] {
  return [...html.matchAll(/\bid="([^"]*)"/g)].map((match) => match[1]);
}

function allHrefs(html: string): string[] {
  return [...html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)].map((match) => match[1]);
}

/* ------------------------------------------- core document rendering */

describe('core document rendering', () => {
  it('keeps required component semantics without native form-validation attributes', () => {
    const { html } = mountSource(
      [
        '<input bind="name" label="组织者" placeholder="你的名字" max-length="30" required="true">',
        '<input bind="email" type="email" label="Email" required="true">',
        '<textarea bind="notes" label="Notes" required="true">',
        '<date bind="day" label="Day" required="true">',
        '<input label="Optional" required="false">',
      ].join('\n'),
    );
    expect(html.match(/aria-required="true"/g)).toHaveLength(4);
    expect(html).not.toMatch(/\srequired(?:=|\s|>)/);
  });

  it('renders Markdown, interpolated text and controls with accessible names', () => {
    const { html, text } = mountSource(
      '# 费用估算\n\n' +
        '<slider bind="people" label="人数" initial="2" min="1" max="20">\n\n' +
        '<toggle bind="annual" label="年度付款">\n\n' +
        '每月费用：**{{ people * (annual ? 80 : 100) }} 元**。\n',
    );
    expect(html).toContain('<h1');
    expect(html).toContain('type="range"');
    expect(html).toContain('人数');
    expect(html).toContain('年度付款');
    expect(text).toContain('每月费用');
    expect(text).toContain('200');
  });

  it('renders unbound controls that keep their own state', () => {
    const { html } = mountSource('<counter label="参与人数" initial="2" min="1" max="20">');
    expect(html).toContain('参与人数');
    expect(html).toContain('Reset');
    expect(html).toContain('aria-label="参与人数 increase"');
  });

  it('shows a local error instead of a stale value when an expression fails', () => {
    const { text } = mountSource(
      '<number bind="n" label="分母" initial="0">\n\n结果：{{ 1 / n }}。\n',
    );
    expect(text).toContain('Cannot compute');
  });

  it('keeps hidden conditional content mounted and hides it from the reader', () => {
    const { html } = mountSource(
      '<toggle bind="show" label="显示">\n\n' +
        '<if when="{{ show }}">\n<timer label="专注计时" duration="60">\n</if>\n',
    );
    expect(html).toContain('专注计时');
    expect(html).toContain('role="timer"');
    expect(html).toContain('hidden');
    expect(html).toContain('aria-hidden="true"');
  });

  it('renders inline math through the math view and marks it inline', () => {
    const { html } = mountSource('行内 $x^2$ 公式。\n');
    expect(html).toContain('local-math-inline');
  });

  it('reports an unevaluable condition locally and keeps the hidden subtree mounted', () => {
    const { html, text } = mountSource(
      '<number bind="n" label="分母" initial="0">\n\n' +
        '<if when="{{ 1 / n > 1 }}">\n<timer label="条件计时" duration="60">\n</if>\n',
    );
    expect(text).toContain('Cannot compute');
    expect(html).toContain('条件计时');
    expect(html).toContain('hidden');
  });

  it('fails closed and reports an unevaluable disabled expression', () => {
    const { html, text } = mountSource(
      '<number bind="n" label="分母" initial="0">\n\n' +
        '<input bind="name" label="称呼" disabled="{{ 1 / n > 0 }}">\n',
    );
    expect(text).toContain('Cannot compute');
    expect(html).toMatch(/<input[^>]*disabled=""/);
  });
});

/* ------------------------------------------- v2 component rendering */

function anchorIds(html: string): string[] {
  return [...html.matchAll(/<span class="local-anchor" id="([^"]+)"/g)].map((match) => match[1]);
}

function jumpTags(html: string): string[] {
  return [...html.matchAll(/<a\b[^>]*class="local-jump[^"]*"[^>]*>/g)].map((match) => match[0]);
}

function hrefOf(tag: string): string {
  const match = /\bhref="([^"]*)"/.exec(tag);
  if (!match) throw new Error(`No href in ${tag}`);
  return match[1];
}

function inputTagByLabel(html: string, label: string): string {
  const tag = [...html.matchAll(/<input\b[^>]*>/g)]
    .map((match) => match[0])
    .find((candidate) => candidate.includes(`aria-label="${label}"`));
  if (!tag) throw new Error(`No input labelled ${label}`);
  return tag;
}

describe('jump and explicit anchors', () => {
  it('renders a native link jump to an explicit anchor and inline Markdown children', () => {
    const { html, text } = mountSource(
      '<anchor id="result">\n\n' +
        '# Findings\n\n' +
        'Open <jump to="result" appearance="button" color="#2563eb">**the result**</jump> now.\n\n' +
        '[Markdown link](#result)\n',
    );
    const ids = anchorIds(html);
    expect(ids).toHaveLength(1);
    const tags = jumpTags(html);
    expect(tags).toHaveLength(1);
    expect(tags[0]).toContain('local-jump-button');
    expect(hrefOf(tags[0])).toBe(`#${ids[0]}`);
    expect(tags[0]).toContain('--local-accent:#2563eb');
    expect(html).toMatch(/<strong>(?:<span>)?the result(?:<\/span>)?<\/strong>/);
    expect(text).toContain('Open');
    expect(text).toContain('now.');
    const links = [...html.matchAll(/<a\b[^>]*href="([^"]*)"/g)].map((match) => match[1]);
    expect(links.filter((href) => href === `#${ids[0]}`)).toHaveLength(2);
  });

  it('defaults to link appearance and resolves heading slugs', () => {
    const { html } = mountSource('# Hello World\n\n<jump to="hello-world">Go</jump>');
    const headingId = /<h1[^>]*\bid="([^"]+)"/.exec(html)?.[1];
    expect(headingId).toBeTruthy();
    const tags = jumpTags(html);
    expect(tags).toHaveLength(1);
    expect(tags[0]).toContain('local-jump-link');
    expect(tags[0]).not.toContain('role="button"');
    expect(hrefOf(tags[0])).toBe(`#${headingId}`);
  });

  it('keeps heading and anchor namespaces per render instance', () => {
    const { document, runtime } = compileWithRuntime(
      '<anchor id="target">\n\n<jump to="target">Go</jump>',
    );
    try {
      const html = renderToStaticMarkup(
        <>
          <LocalDocumentView document={document} runtime={runtime} />
          <LocalDocumentView document={document} runtime={runtime} />
        </>,
      );
      const ids = anchorIds(html);
      const hrefs = jumpTags(html).map(hrefOf);
      expect(ids).toHaveLength(2);
      expect(ids[0]).not.toBe(ids[1]);
      expect(hrefs).toEqual(ids.map((id) => `#${id}`));
    } finally {
      runtime.dispose();
    }
  });

  it('marks a forged missing target instead of looking outside the article', () => {
    const { document, runtime } = compileWithRuntime(
      '<anchor id="target">\n\n<jump to="target">Go</jump>',
    );
    try {
      findComponent(document, 'jump').attrs!.to = 'missing';
      const html = renderDocument(document, runtime);
      const tags = jumpTags(html);
      expect(tags).toHaveLength(1);
      expect(tags[0]).toContain('data-local-target-missing="true"');
      expect(hrefOf(tags[0])).toBe('#');
    } finally {
      runtime.dispose();
    }
  });

  it('respects a host link policy that rejects internal fragments', () => {
    const { document, runtime } = compileWithRuntime(
      '<anchor id="target">\n\n<jump to="target">Go</jump>',
    );
    try {
      const html = renderDocument(document, runtime, { urlPolicy: () => false });
      const tags = jumpTags(html);
      expect(tags).toHaveLength(1);
      expect(tags[0]).toContain('data-local-jump-blocked="true"');
      expect(hrefOf(tags[0])).toBe('#');
    } finally {
      runtime.dispose();
    }
  });
});

describe('foreground colors and checklist state', () => {
  it('applies validated colors to inline and block foregrounds', () => {
    const { html } = mountSource(
      "<text color='#0f0'>**hot** {{ 1 + 2 }}</text>\n\n" +
        "<section color='red'>\n\n## Inside\n\n<slider bind='s' label='S' color='red'>\n\n</section>\n",
    );
    expect(html).toContain('<span class="local-text" style="color:#0f0">');
    expect(html).toMatch(/<strong>(?:<span>)?hot(?:<\/span>)?<\/strong>/);
    expect(html).toContain('local-interpolation');
    expect(html).toContain('<div class="local-section" style="color:red">');
    expect(html).toContain('<h2');
  });

  it('renders inline typography independently of foreground color', () => {
    const { html } = mountSource(
      '<text size="lg" font="serif">**Note** {{ 1 + 2 }}</text>\n\n<text font="mono">REF-24</text>\n\n<text size="20.5">Pixels</text>',
    );
    expect(html).toContain('<span class="local-text" data-text-size="lg" data-text-font="serif">');
    expect(html).toContain('<span class="local-text" data-text-font="mono">');
    expect(html).toContain(
      '<span class="local-text" style="font-size:20.5px"><span>Pixels</span></span>',
    );
    expect(html).toMatch(/<strong>(?:<span>)?Note(?:<\/span>)?<\/strong>/);
    expect(html).toContain('local-interpolation');
  });

  it('revalidates colors defensively and never emits an invalid CSS value', () => {
    const { document, runtime } = compileWithRuntime(
      "<slider bind='s' label='S' color='#2563eb'>\n\n<text color='red'>Safe</text>\n\n<section color='blue'>Body</section>",
    );
    try {
      findComponent(document, 'slider').attrs!.color = 'url(https://evil.test/x)';
      findComponent(document, 'text').attrs!.color = 'var(--danger)';
      findComponent(document, 'section').attrs!.color = 'expression; color: red';
      const html = renderDocument(document, runtime);
      expect(html).not.toContain('evil.test');
      expect(html).not.toContain('--local-accent');
      expect(html).not.toContain('var(--danger)');
      expect(html).not.toContain('expression');
      expect(html).toContain('Safe');
    } finally {
      runtime.dispose();
    }
  });

  it('maps accents onto controls, progress fill and badge foreground', () => {
    const { html } = mountSource(
      "<slider bind='s' label='S' color='#2563eb'>\n\n" +
        "<toggle bind='t' label='T' color='tomato'>\n\n" +
        "<checkbox bind='c' label='C' color='#0f0'>\n\n" +
        "<select bind='sel' label='Sel' color='#123'>\n<option value='a'>A</option>\n</select>\n\n" +
        "<choices bind='ch' label='Ch' color='#123'>\n<option value='a'>A</option>\n</choices>\n\n" +
        "<radio-group bind='rg' label='RG' color='#123'>\n<option value='a'>A</option>\n</radio-group>\n\n" +
        "<progress label='P' value='2' color='#123456'>\n\n" +
        "<badge color='#abc'>New</badge>",
    );
    expect(html).toMatch(
      /class="md-control md-slider local-slider" style="[^"]*--local-accent:#2563eb/,
    );
    expect(html).toMatch(
      /class="md-control md-toggle local-toggle" style="[^"]*--local-accent:tomato/,
    );
    expect(html).toMatch(
      /class="md-control local-checkbox" style="[^"]*--local-accent:#0f0/,
    );
    expect(html).toMatch(
      /class="md-control md-select local-select" style="[^"]*--local-accent:#123/,
    );
    expect(html).toMatch(
      /class="md-control local-choices" style="[^"]*--local-accent:#123/,
    );
    expect(html).toMatch(
      /class="md-control local-radio-group" style="[^"]*--local-accent:#123/,
    );
    expect(html).toContain('--local-progress-color:#123456');
    expect(html).toContain('style="color:#abc"');
    expect(html).toContain('New');
  });

  it('strikes through checked checklist labels and restores unchecked ones', () => {
    const { html } = mountSource(
      "<checklist bind='done' label='Todo'>\n- [x] Done item\n- [ ] Open item\n</checklist>",
    );
    expect(html.match(/local-checklist-text is-checked/g)).toHaveLength(1);
    expect(html).toMatch(/class="local-checklist-text is-checked"[^>]*>[\s\S]*?Done item/);
    expect(html).toMatch(/class="local-checklist-text"[^>]*>[\s\S]*?Open item/);
  });
});

describe('multi-select, range-slider, coordinate, quiz and steps', () => {
  const multiSelectSource =
    "<multi-select bind='picked' label='Pick' initial='b,a' max-selected='2' color='#2563eb'>\n" +
    "<option value='a'>Alpha</option>\n" +
    "<option value='b'>**Beta**</option>\n" +
    "<option value='c'>Gamma</option>\n" +
    '</multi-select>';

  it('renders multi-select search, clear and source-order selections with a maximum', () => {
    const { html } = mountSource(multiSelectSource);
    expect(html).toContain('placeholder="Search options"');
    expect(html).toContain('>Clear<');
    expect(html).toContain('aria-label="Search Pick"');
    expect(html.match(/local-multi-option is-selected/g)).toHaveLength(2);
    expect(html.match(/checked=""/g)).toHaveLength(2);
    expect(html).toContain('disabled=""');
    expect(html).toMatch(/<strong>(?:<span>)?Beta(?:<\/span>)?<\/strong>/);
    expect(html).toContain('2 of 2 selected');
    expect(html).toContain('--local-accent:#2563eb');
  });

  it('localizes multi-select search, clear and count text', () => {
    const { html } = mountSource(multiSelectSource, { locale: 'zh' });
    expect(html).toContain('placeholder="搜索选项"');
    expect(html).toContain('>清除<');
    expect(html).toContain('已选 2/2');
  });

  it('renders range-slider with two accessible thumbs, initial slots and color', () => {
    const { html } = mountSource(
      "<range-slider bind-start='lo' bind-end='hi' label='Band' min='0' max='10' step='2' " +
        "initial-start='2' initial-end='8' color='#2563eb'>",
    );
    expect(html.match(/type="range"/g)).toHaveLength(2);
    expect(inputTagByLabel(html, 'Band Start')).toContain('value="2"');
    expect(inputTagByLabel(html, 'Band End')).toContain('value="8"');
    expect(html).toContain('--local-accent:#2563eb');
    expect(html).toContain('local-slider-arc');
    expect(html).toContain('aria-valuenow="2"');
    expect(html).toContain('aria-valuenow="8"');
    expect(html).toContain('2 – 8');
    expect(html).toContain('--at:20');
    expect(html).toContain('--at:80');
    expect(html).toContain('--local-range-start:20');
    expect(html).toContain('--local-range-end:80');
  });

  it('defaults range-slider start to min and end to the largest legal step', () => {
    const { html } = mountSource("<range-slider label='Band' min='3' max='10' step='2'>");
    expect(inputTagByLabel(html, 'Band Start')).toContain('value="3"');
    expect(inputTagByLabel(html, 'Band End')).toContain('value="9"');
  });

  it('localizes range-slider thumb labels', () => {
    const { html } = mountSource("<range-slider label='Band' min='0' max='10'>", { locale: 'zh' });
    expect(html).toContain('aria-label="Band 起点"');
    expect(html).toContain('aria-label="Band 终点"');
  });

  it('renders coordinate keyboard pad, pointer position and numeric alternatives', () => {
    const { html } = mountSource(
      "<coordinate bind-x='px' bind-y='py' label='Point' x-min='-2' x-max='2' " +
        "y-min='-1' y-max='1' step='0.5' initial-x='1' initial-y='-0.5' color='#2563eb'>",
    );
    expect(html).toContain('aria-label="Point drag area"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('local-coordinate-dot');
    expect(html).toMatch(/class="local-coordinate-dot" cx="280" cy="280"/);
    expect(html).toContain('local-coordinate-grid');
    expect(html).toContain('local-coordinate-projection');
    expect(html).toContain('(1, -0.5)');
    expect(html).not.toContain('local-coordinate-caption');
    expect(html).not.toContain('md-hint local-hint');
    expect(html).toMatch(/<label[^>]*for="[^"]*coordinate-x"[^>]*>Point X<\/label>/);
    expect(html).toMatch(/<label[^>]*for="[^"]*coordinate-y"[^>]*>Point Y<\/label>/);
    expect(html).toMatch(/id="[^"]*coordinate-x"[^>]*value="1"/);
    expect(html).toMatch(/id="[^"]*coordinate-y"[^>]*value="-0.5"/);
    expect(html).toContain('--local-accent:#2563eb');
  });

  it('localizes coordinate pad label and keyboard help', () => {
    const { html } = mountSource("<coordinate label='Point' initial-x='0' initial-y='0'>", {
      locale: 'zh',
    });
    expect(html).toContain('aria-label="Point 拖拽区"');
    expect(html).toContain('aria-description="方向键调整坐标');
  });

  it('renders quiz choice radios with check and try-again controls and a live region', () => {
    const { html } = mountSource(
      "<quiz label='Capital' answer='b'>\n" +
        "<option value='a'>Paris</option>\n" +
        "<option value='b'>Berlin</option>\n" +
        '</quiz>',
    );
    expect(html.match(/type="radio"/g)).toHaveLength(2);
    expect(html).toContain('Check answer');
    expect(html).toContain('Try again');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('local-quiz-feedback');
    expect(html).not.toContain('local-quiz-explanation');
  });

  it('renders a numeric quiz without revealing the explanation before checking', () => {
    const { html } = mountSource(
      "<quiz type='number' label='Sum' answer='3' tolerance='0.1' explanation='Because {{ 1 + 2 }}.'>\n</quiz>",
    );
    expect(html).toMatch(/inputmode="decimal"/i);
    expect(html).toContain('aria-label="Sum"');
    expect(html).not.toContain('Because');
  });

  it('localizes quiz actions', () => {
    const { html } = mountSource(
      "<quiz label='Capital' answer='b'>\n<option value='b'>Berlin</option>\n</quiz>",
      { locale: 'zh' },
    );
    expect(html).toContain('>检查答案<');
    expect(html).toContain('>再试一次<');
  });

  it('renders anonymous step changes made through the registered runtime', () => {
    const { document, runtime } = compileWithRuntime(
      '<steps label="Path">\n<step label="One" value="one">First</step>\n<step label="Two" value="two">Second</step>\n</steps>',
    );
    try {
      expect(runtime.set(findComponent(document, 'steps'), 'two')).toEqual([]);
      expect(renderDocument(document, runtime)).toContain('Step 2 of 2');
    } finally {
      runtime.dispose();
    }
  });

  const stepsSource =
    "<steps label='Flow' initial='two'>\n" +
    "<step label='One' value='one'>\n" +
    'First body.\n\n' +
    "<timer label='First timer' duration='60'>\n" +
    '</step>\n' +
    "<step label='Two' value='two'>\n" +
    'Second body.\n' +
    '</step>\n' +
    '</steps>';

  it('shows only the active step, keeps hidden content mounted and reports progress', () => {
    const { html, text } = mountSource(stepsSource);
    expect(html).toContain('>Previous<');
    expect(html).toContain('>Next<');
    expect(text).toContain('Step 2 of 2');
    expect(text).toContain('Second body.');
    expect(html).toContain('First timer');
    expect(html).toContain('local-timer');
    expect(html).toMatch(
      /class="local-steps-panel" role="group" aria-label="One"[^>]*hidden=""/,
    );
    expect(html).toMatch(
      /class="local-steps-panel" role="group" aria-label="Two"(?![^>]*hidden)/,
    );
    expect(html).toMatch(/class="[^"]*local-steps-next"[^>]*disabled=""/);
  });

  it('localizes steps navigation and progress text', () => {
    const { html, text } = mountSource(stepsSource, { locale: 'zh' });
    expect(html).toContain('>上一步<');
    expect(html).toContain('>下一步<');
    expect(text).toContain('第 2 步，共 2 步');
  });
});

/* ------------------------------------ footnotes & markdown compatibility */

type FootnoteFields = { identifier?: string; label?: string };

function astNode(
  type: string,
  id: string,
  extra: Omit<Partial<LocalNode>, 'type' | 'id'> & FootnoteFields = {},
): LocalNode {
  return { type, id, range: { start: 0, end: 0 }, ...extra } as LocalNode;
}

const astText = (id: string, value: string): LocalNode => astNode('text', id, { value });
const astParagraph = (id: string, ...children: LocalNode[]): LocalNode =>
  astNode('paragraph', id, { children });
const astRef = (id: string, identifier: string, label?: string): LocalNode =>
  astNode('footnoteReference', id, label ? { identifier, label } : { identifier });
const astDef = (id: string, identifier: string, ...children: LocalNode[]): LocalNode =>
  astNode('footnoteDefinition', id, { identifier, children });

function makeAstDocument(nodes: LocalNode[]): LocalDocument {
  return { syntax: 'local', source: '', nodes, initialState: {}, bindings: {} };
}

function renderAstDocument(
  document: LocalDocument,
  mode: 'static' | 'interactive' = 'interactive',
): string {
  const runtime = createLocalRuntime(document);
  try {
    return renderDocument(document, runtime, { mode });
  } finally {
    runtime.dispose();
  }
}

function hashFragments(html: string): string[] {
  return [...html.matchAll(/\bhref="#([^"]*)"/g)].map((match) => match[1]);
}

function endnoteNumbers(html: string): string[] {
  return [...html.matchAll(/<li[^>]*\bdata-local-footnote-number="(\d+)"/g)].map(
    (match) => match[1],
  );
}

function referenceNumbers(html: string): string[] {
  return [...html.matchAll(/\bdata-local-footnote-number="(\d+)"/g)].map((match) => match[1]);
}

function expectResolvedFragments(html: string): void {
  const available = allIds(html);
  for (const fragment of hashFragments(html)) expect(available).toContain(fragment);
}

describe('footnote rendering', () => {
  it('renders a numbered superscript reference and one endnote section', () => {
    const html = renderAstDocument(
      makeAstDocument([
        astParagraph('p-1', astText('t-1', '正文'), astRef('r-1', 'alpha'), astText('t-2', '。')),
        astDef('d-1', 'alpha', astParagraph('dp-1', astText('dt-1', '脚注内容'))),
      ]),
    );

    expect(html).toContain('<sup');
    expect(html).toContain('role="doc-noteref"');
    expect(html).toContain('role="doc-endnotes"');
    expect(html).toContain('role="doc-backlink"');
    expect(html).toContain('<ol');
    expect(html).toContain('<li');
    expect(html).toContain('aria-labelledby');
    expect(html).toContain('>Footnotes<');
    expect(html).toContain('aria-label="Footnote 1"');
    expect(endnoteNumbers(html)).toEqual(['1']);
    expect(plainText(html)).toContain('脚注内容');
    expect((html.match(/脚注内容/g) ?? []).length).toBe(1);
    expectResolvedFragments(html);
    expect(new Set(allIds(html)).size).toBe(allIds(html).length);
  });

  it('numbers by first reference, not by definition order', () => {
    const html = renderAstDocument(
      makeAstDocument([
        astDef('d-second', 'second', astParagraph('ds', astText('ts', '第二条'))),
        astDef('d-first', 'first', astParagraph('df', astText('tf', '第一条'))),
        astParagraph('p-1', astRef('r-1', 'first')),
        astParagraph('p-2', astRef('r-2', 'second')),
      ]),
    );

    expect(endnoteNumbers(html)).toEqual(['1', '2']);
    const firstBody = html.indexOf('第一条');
    const secondBody = html.indexOf('第二条');
    expect(firstBody).toBeGreaterThan(-1);
    expect(secondBody).toBeGreaterThan(firstBody);
  });

  it('shares one number across repeats and returns to every reference', () => {
    const html = renderAstDocument(
      makeAstDocument([
        astParagraph(
          'p-1',
          astText('t-1', '甲'),
          astRef('r-1', 'alpha'),
          astText('t-2', '乙'),
          astRef('r-2', 'alpha'),
          astText('t-3', '丙'),
        ),
        astDef('d-1', 'alpha', astParagraph('dp-1', astText('dt-1', '重复脚注'))),
      ]),
    );

    expect(endnoteNumbers(html)).toEqual(['1']);
    expect(referenceNumbers(html).filter((number) => number === '1').length).toBe(3);
    const backlinks = html.match(/<a\b[^>]*role="doc-backlink"[^>]*>/g) ?? [];
    expect(backlinks.length).toBe(2);
    const refIds = allIds(html).filter((id) => id.includes('-fnref-'));
    expect(refIds.length).toBe(2);
    expect(new Set(refIds).size).toBe(2);
    for (const backlink of backlinks) {
      expect(refIds.some((id) => backlink.includes(`href="#${id}"`))).toBe(true);
    }
    expectResolvedFragments(html);
  });

  it('keeps an undefined reference as its original source text', () => {
    const html = renderAstDocument(
      makeAstDocument([
        astParagraph(
          'p-1',
          astText('t-1', '前文'),
          astRef('r-1', 'missing', 'Missing Note'),
          astText('t-2', '后文'),
        ),
      ]),
    );

    expect(html).toContain('local-footnote-missing');
    expect(html).toContain('[^Missing Note]');
    expect(html).not.toContain('role="doc-endnotes"');
    expect(html).not.toContain('role="doc-noteref"');
    expect(plainText(html)).toContain('前文 [^Missing Note] 后文');
  });

  it('omits definitions that no reference reaches', () => {
    const html = renderAstDocument(
      makeAstDocument([
        astParagraph('p-1', astRef('r-1', 'used')),
        astDef('d-used', 'used', astParagraph('du', astText('tu', '被引用'))),
        astDef('d-orphan', 'orphan', astParagraph('do', astText('to', '孤立脚注'))),
      ]),
    );

    expect(endnoteNumbers(html)).toEqual(['1']);
    expect(plainText(html)).toContain('被引用');
    expect(plainText(html)).not.toContain('孤立脚注');
  });

  it('keeps the first of duplicate definitions and renders it once', () => {
    const html = renderAstDocument(
      makeAstDocument([
        astParagraph('p-1', astRef('r-1', 'dup'), astText('t-1', '与'), astRef('r-2', 'dup')),
        astDef('d-1', 'dup', astParagraph('dp-1', astText('dt-1', '第一条定义'))),
        astDef('d-2', 'dup', astParagraph('dp-2', astText('dt-2', '第二条定义'))),
      ]),
    );

    expect(endnoteNumbers(html)).toEqual(['1']);
    expect(plainText(html)).toContain('第一条定义');
    expect(plainText(html)).not.toContain('第二条定义');
    expect((html.match(/第一条定义/g) ?? []).length).toBe(1);
  });

  it('collects references and definitions inside layout containers', () => {
    const html = renderAstDocument(
      makeAstDocument([
        astNode('component', 'card-1', {
          name: 'card',
          children: [astParagraph('cp-1', astText('ct-1', '卡片'), astRef('cr-1', 'inside'))],
        }),
        astNode('blockquote', 'quote-1', {
          children: [astParagraph('bp-1', astText('bt-1', '引用'), astRef('br-1', 'inside'))],
        }),
        astNode('component', 'card-2', {
          name: 'card',
          children: [astDef('nested-def', 'inside', astParagraph('np-1', astText('nt-1', '容器内定义')))],
        }),
      ]),
    );

    expect(html).toContain('md-card');
    expect(html).toContain('<blockquote>');
    expect((html.match(/role="doc-noteref"/g) ?? []).length).toBe(2);
    expect(endnoteNumbers(html)).toEqual(['1']);
    expect(plainText(html)).toContain('容器内定义');
    expect((html.match(/容器内定义/g) ?? []).length).toBe(1);
    expectResolvedFragments(html);
  });

  it('renders multi-block and formatted definition content', () => {
    const html = renderAstDocument(
      makeAstDocument([
        astParagraph('p-1', astRef('r-1', 'rich')),
        astDef(
          'd-1',
          'rich',
          astParagraph(
            'dp-1',
            astText('dpt-1', '首段'),
            astNode('strong', 'strong-1', { children: [astText('st-1', '加粗')] }),
            astNode('underline', 'u-1', { children: [astText('ut-1', '下划线')] }),
            astNode('link', 'l-1', {
              url: 'https://example.com/docs',
              children: [astText('lt-1', '链接')],
            }),
          ),
          astParagraph('dp-2', astText('dpt-2', '第二段')),
          astNode('list', 'list-1', {
            ordered: false,
            children: [
              astNode('listItem', 'li-1', {
                children: [astParagraph('lp-1', astText('lt-2', '列表项'))],
              }),
            ],
          }),
        ),
      ]),
    );

    expect(html).toContain('<strong><span>加粗</span></strong>');
    expect(html).toContain('<u><span>下划线</span></u>');
    expect(html).toContain('href="https://example.com/docs"');
    expect(plainText(html)).toContain('第二段');
    expect(html).toContain('<ul');
    expect(plainText(html)).toContain('列表项');
    expectResolvedFragments(html);
  });

  it('gives two documents on one page distinct ids and resolved links', () => {
    const document = makeAstDocument([
      astParagraph('p-1', astRef('r-1', 'shared')),
      astDef('d-1', 'shared', astParagraph('dp-1', astText('dt-1', '共享定义'))),
    ]);
    const first = createLocalRuntime(document);
    const second = createLocalRuntime(document);
    try {
      const html = renderToStaticMarkup(
        <div>
          <LocalDocumentView document={document} runtime={first} />
          <LocalDocumentView document={document} runtime={second} />
        </div>,
      );
      const ids = allIds(html);
      expect(new Set(ids).size).toBe(ids.length);
      expect((html.match(/role="doc-noteref"/g) ?? []).length).toBe(2);
      expectResolvedFragments(html);
    } finally {
      first.dispose();
      second.dispose();
    }
  });

  it('never turns a hostile label into markup or a DOM id', () => {
    const hostile = 'x"><img src=x onerror="alert(1)">';
    const html = renderAstDocument(
      makeAstDocument([
        astParagraph(
          'p-1',
          astRef('r-1', hostile, hostile),
          astRef('r-2', 'absent', '坏<script>alert(2)</script>'),
        ),
        astDef('d-1', hostile, astParagraph('dp-1', astText('dt-1', '安全正文'))),
      ]),
    );

    expect(html).not.toMatch(/<img/i);
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain('onerror=');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('安全正文');
    for (const id of allIds(html)) {
      expect(id).not.toMatch(/[<>"'`\s]/);
      expect(id.toLowerCase()).not.toContain('script');
      expect(id.toLowerCase()).not.toContain('img');
    }
    expectResolvedFragments(html);
  });

  it('renders the same footnote structure in static mode', () => {
    const document = makeAstDocument([
      astParagraph('p-1', astRef('r-1', 'alpha')),
      astDef('d-1', 'alpha', astParagraph('dp-1', astText('dt-1', '静态脚注'))),
    ]);
    const staticHtml = renderAstDocument(document, 'static');
    const interactiveHtml = renderAstDocument(document, 'interactive');

    for (const html of [staticHtml, interactiveHtml]) {
      expect(html).toContain('role="doc-noteref"');
      expect(html).toContain('role="doc-endnotes"');
      expect(html).toContain('role="doc-backlink"');
      expect(plainText(html)).toContain('静态脚注');
      expectResolvedFragments(html);
    }
    expect(staticHtml).toContain('data-render-mode="static"');
  });

  it('survives mutually recursive definitions without recursing forever', () => {
    const html = renderAstDocument(
      makeAstDocument([
        astParagraph('p-1', astRef('r-top', 'a')),
        astDef(
          'd-a',
          'a',
          astParagraph('ap-1', astRef('r-a-self', 'a'), astRef('r-a-b', 'b')),
        ),
        astDef('d-b', 'b', astParagraph('bp-1', astRef('r-b-a', 'a'))),
      ]),
    );

    expect(endnoteNumbers(html)).toEqual(['1', '2']);
    expect((html.match(/role="doc-endnotes"/g) ?? []).length).toBe(1);
    expect((html.match(/role="doc-backlink"/g) ?? []).length).toBe(4);
    expectResolvedFragments(html);
  });

  it('renders basic HTML formatting as plain React tags without attributes', () => {
    const html = renderAstDocument(
      makeAstDocument([
        astParagraph(
          'p-1',
          astNode('underline', 'u-1', {
            attrs: { onclick: 'alert(1)', style: 'color:red' },
            children: [astText('ut-1', '下划线')],
          }),
          astNode('mark', 'm-1', {
            attrs: { onmouseover: 'alert(1)' },
            children: [astText('mt-1', '高亮')],
          }),
        ),
      ]),
    );

    expect(html).toContain('<u><span>下划线</span></u>');
    expect(html).toContain('<mark><span>高亮</span></mark>');
    expect(html).not.toContain('onclick');
    expect(html).not.toContain('onmouseover');
    expect(html).not.toContain('color:red');
    expect(html).not.toContain('local-fallback');
  });
});

describe('ordinary Markdown compatibility', () => {
  function compileAndRender(source: string) {
    const result = compileLocal(source);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    if (!result.ok) throw new Error('Compilation failed');
    const runtime = createLocalRuntime(result.document);
    try {
      return { result, html: renderDocument(result.document, runtime) };
    } finally {
      runtime.dispose();
    }
  }

  it('renders bold interpolations against Chinese prose after state changes', () => {
    const source =
      '<toggle bind="annual" label="启用选项">\n\n<slider bind="amount" label="数量" initial="10">\n\n当前按**{{ annual ? \'年\' : \'月\' }}**计费。今天你有**{{amount}}**元。';
    const { document, runtime } = compileWithRuntime(source);
    const markup = () => renderDocument(document, runtime);
    try {
      expect(markup()).toMatch(/<strong><span class="local-interpolation">月<\/span><\/strong>/);
      expect(markup()).toMatch(/<strong><span class="local-interpolation">10<\/span><\/strong>/);
      expect(runtime.setParameter('annual', true)).toEqual([]);
      expect(runtime.setParameter('amount', 25)).toEqual([]);
      expect(markup()).toMatch(/<strong><span class="local-interpolation">年<\/span><\/strong>/);
      expect(markup()).toMatch(/<strong><span class="local-interpolation">25<\/span><\/strong>/);
      expect(markup()).not.toContain('**');
    } finally {
      runtime.dispose();
    }
  });

  it.each([
    'Array<T>',
    'Array<T extends U>',
    'Map<string, number>',
    '比较 x<y 成立',
    '价格 $5、$10',
    '价格 $5 and $10',
    '售价 $5',
  ])('preserves prose: %s', (source) => {
    const { result } = compileAndRender(source);
    expect(result.diagnostics).toEqual([]);
    expect(
      flattenNodes(result.document.nodes).some(
        (node) => node.type === 'inlineMath' || node.type === 'component',
      ),
    ).toBe(false);
    expect(
      flattenNodes(result.document.nodes)
        .filter((node) => node.type === 'text')
        .map((node) => node.value)
        .join(''),
    ).toBe(source);
  });

  it('renders the requested HTML formatting and break alongside Markdown', () => {
    const { html } = compileAndRender(
      '<b>粗体 <i>斜体</i></b> <u>下划线</u> <s>删除线</s> <mark>高亮</mark><br>第二行',
    );
    expect(html).toMatch(/<(?:b|strong)>/);
    expect(html).toMatch(/<(?:i|em)>/);
    expect(html).toContain('<u>');
    expect(html).toMatch(/<(?:s|del)>/);
    expect(html).toContain('<mark>');
    expect(html).toContain('<br/>');
    expect(html).not.toContain('local-fallback');
  });

  it('keeps valid numeric math and existing hard/soft line-break semantics', () => {
    const { result } = compileAndRender('$5$ 与 $x^2$\n软换行  \n硬换行');
    const nodes = flattenNodes(result.document.nodes);
    expect(nodes.filter((node) => node.type === 'inlineMath').map((node) => node.value)).toEqual([
      '5',
      'x^2',
    ]);
    expect(nodes.filter((node) => node.type === 'break')).toHaveLength(1);
  });

  it('does not consume a later formula while looking for a currency delimiter', () => {
    const { result } = compileAndRender('价格 $5、$10，函数 $x^2$，常数 $5$。');
    const nodes = flattenNodes(result.document.nodes);
    expect(nodes.filter((node) => node.type === 'inlineMath').map((node) => node.value)).toEqual([
      'x^2',
      '5',
    ]);
    expect(
      nodes
        .filter((node) => node.type === 'text')
        .map((node) => node.value)
        .join(''),
    ).toContain('价格 $5、$10，函数 ');
  });

  it('keeps authoring operations out of literal controls and interpolations in footnotes', () => {
    const source =
      '<number bind="count" label="Count">\n\n{{ count }}[^n]\n\n[^n]: <number  bind="count" label="Literal"> {{ count }}';
    expect(formatLocalSource(source)).toBe(source);
    expect(renameLocalBinding(source, 'count', 'total').source).toContain(
      '[^n]: <number  bind="count" label="Literal"> {{ count }}',
    );
    const incomplete = '正文[^n]\n\n[^n]: <sli';
    expect(completeLocalSource(incomplete, incomplete.length)).toEqual([]);
  });

  it('renders repeated footnotes with rich definitions and working return links', () => {
    const { html, result } = compileAndRender(
      '第一处[^n]，第二处[^n]。\n\n[^n]: **加粗**与<i>斜体</i>。\n\n    第二段。\n\n    - 列表项',
    );
    expect(result.diagnostics).toEqual([]);
    expect(html).toContain('<sup');
    expect(html).toContain('<ol');
    expect(html).toContain('<strong>');
    expect(html).toMatch(/<(?:i|em)>/);
    expect(html).toContain('第二段');
    expect(html).toContain('<ul');
    expect(html).not.toContain('[^n]');
    const ids = allIds(html);
    expect(new Set(ids).size).toBe(ids.length);
    const frags = hashFragments(html);
    expect(frags.length).toBeGreaterThanOrEqual(4);
    for (const fragment of frags) expect(ids).toContain(fragment);
  });

  it.each([
    '正文[^a\\]b]\n\n[^a\\]b]: 转义标签',
    '正文[^Straße]\n\n[^STRASSE]: Unicode 标签',
  ])('resolves GFM footnote identifiers: %s', (source) => {
    const { result, html } = compileAndRender(source);
    expect(result.diagnostics).toEqual([]);
    expect(
      flattenNodes(result.document.nodes).filter((node) => node.type === 'footnoteReference'),
    ).toHaveLength(1);
    expect(html).toContain('role="doc-endnotes"');
  });

  it('preserves continuation paragraphs inside blockquoted footnote definitions', () => {
    const { result } = compileAndRender('> 正文[^n]\n>\n> [^n]: 第一段\n>\n>     第二段');
    const definition = flattenNodes(result.document.nodes).find(
      (node) => node.type === 'footnoteDefinition',
    )!;
    expect(definition.children?.map((node) => node.type)).toEqual(['paragraph', 'paragraph']);
    expect(
      flattenNodes(definition.children ?? [])
        .filter((node) => node.type === 'text')
        .map((node) => node.value),
    ).toEqual(['第一段', '第二段']);
  });
});

/* ------------------------------------------- code blocks & preparation */

function renderCodeBlock(
  value: string,
  language?: string,
  mode: 'interactive' | 'static' = 'interactive',
  locale: LocalLocale = 'en',
): string {
  return renderToStaticMarkup(
    <LocalLocaleProvider locale={locale}>
      <CodeBlockView value={value} language={language} mode={mode} />
    </LocalLocaleProvider>,
  );
}

function decodeHtmlText(value: string): string {
  return value
    .replace(/<!--.*?-->/g, '')
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function codeMarkup(html: string): string {
  const match = /<pre class="md-code">\s*<code[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/.exec(html);
  if (match === null) throw new Error('Rendered markup has no code block');
  return match[1];
}

function codeText(html: string): string {
  return decodeHtmlText(codeMarkup(html));
}

describe('CodeBlockView highlighting, safety, modes and stylesheet', () => {
  it('highlights JavaScript and preserves every whitespace character', () => {
    const value =
      'function greet(name) {\n\tconst message = `Hello, ${name}!`;\n\treturn message;\n}\n';
    const html = renderCodeBlock(value, 'js');

    expect(html).toContain('hljs-keyword');
    expect(html).toContain('class="hljs language-js"');
    expect(codeText(html)).toBe(value);
  });

  it('renders only text and span nodes inside the code element', () => {
    const html = renderCodeBlock('<div class="x">hi</div>', 'html');
    const tags = [...codeMarkup(html).matchAll(/<([a-zA-Z][\w-]*)/g)].map((match) => match[1]);
    expect(new Set(tags)).toEqual(new Set(['span']));
  });

  it.each([
    ['js', 'const x = 1;'],
    ['javascript', 'const x = 1;'],
    ['jsx', 'const x = 1;'],
    ['language-js', 'const x = 1;'],
    ['ts', 'interface A { x: number }'],
    ['typescript', 'interface A { x: number }'],
    ['py', 'def f():\n    return 1'],
    ['python', 'def f():\n    return 1'],
    ['json', '{"a": 1}'],
    ['jsonc', '{"a": 1}'],
    ['bash', 'if true; then echo ok; fi'],
    ['sh', 'if true; then echo ok; fi'],
    ['shell', 'if true; then echo ok; fi'],
    ['html', '<div>hi</div>'],
    ['xml', '<div>hi</div>'],
    ['css', 'body { color: red; }'],
    ['latex', String.raw`\begin{aligned}x&=\frac{a}{b}\end{aligned}`],
    ['tex', String.raw`\frac{a}{b} % comment`],
    ['cattca', '</let hp = 100; if hp > 0 -> goto start;/>'],
    ['mermaid', 'flowchart TD\n  A[Start] --> B[End]\n%% comment'],
    ['jinja', '{% for user in users %}{{ user.name }}{% endfor %}'],
    ['jinja2', '{% if user %}{{ user.name }}{% endif %}'],
    ['dockerfile', 'FROM node:22\nWORKDIR /app\nRUN npm ci'],
    ['docker', 'FROM node:22\nRUN npm ci'],
    [
      'vue',
      '<template><p>{{ count + 1 }}</p></template>\n<script setup lang="ts">const count: number = 1;</script>',
    ],
  ])('highlights the %s alias', (language, value) => {
    const html = renderCodeBlock(value, language);
    expect(html).toContain('hljs-');
    expect(codeText(html)).toBe(value);
  });

  it('keeps an unknown language as plain text', () => {
    const value = 'not quite a language';
    const html = renderCodeBlock(value, 'brainfuck');

    expect(html).not.toContain('hljs-');
    expect(codeText(html)).toBe(value);
  });

  it('keeps code without a language as plain text and labels it', () => {
    const value = '  keep\n    this exactly\n';
    const html = renderCodeBlock(value);

    expect(html).not.toContain('hljs-');
    expect(html).toContain('>Text</span>');
    expect(codeText(html)).toBe(value);
  });

  it.each([undefined, '', '  '])('detects unlabeled code with language=%s', (language) => {
    const value = 'function greet(name) {\n  const result = `Hello ${name}`;\n  return result;\n}\n';
    const html = renderCodeBlock(value, language);
    expect(html).toContain('hljs-keyword');
    expect(html).toContain('language-');
    expect(codeText(html)).toBe(value);
  });

  it.each(['text', 'txt', 'plaintext', 'plain', 'nohighlight'])(
    'keeps explicit %s blocks plain',
    (language) => {
      const value = 'function greet() { return true; }';
      const html = renderCodeBlock(value, language);
      expect(html).not.toContain('hljs-keyword');
      expect(codeText(html)).toBe(value);
    },
  );

  it('highlights Vue script, styles, directives and interpolations', () => {
    const value =
      '<template><button v-if="ready" @click="count++">{{ count + 1 }}</button></template>\n<script setup lang="ts">interface State { count: number }\nconst ready = true;</script>\n<style scoped>.button { color: red; }</style>';
    const html = renderCodeBlock(value, 'vue');
    expect(html).toContain('hljs-tag');
    expect(html).toContain('hljs-keyword');
    expect(html).toContain('hljs-number');
    expect(html).toContain('hljs-attribute');
    expect(codeText(html)).toBe(value);
  });

  it('highlights Cattca commands inside blocks and Markdown outside them', () => {
    const value =
      '# Story\nYou say let and goto.\n</let hp = 100; /* test */ input case: "Go" -> goto start;/>\n**Continue**';
    const html = renderCodeBlock(value, 'cattca');
    expect(html).toContain('hljs-section');
    expect(html).toContain('hljs-keyword');
    expect(html).toContain('hljs-string');
    expect(html).toContain('hljs-comment');
    expect(html).toContain('You say let and goto.');
    expect(codeText(html)).toBe(value);
  });

  it('leaves oversized sources unhighlighted', () => {
    const value = 'const x = 1;\n'.repeat(Math.ceil((MAX_HIGHLIGHT_CHARS + 1) / 13));
    expect(value.length).toBeGreaterThan(MAX_HIGHLIGHT_CHARS);

    const html = renderCodeBlock(value, 'js');
    expect(html).not.toContain('hljs-');
    expect(codeText(html)).toBe(value);
    expect(renderCodeBlock(value)).not.toContain('hljs-keyword');
  });

  it('renders empty code without failing', () => {
    const html = renderCodeBlock('', 'js');
    expect(html).not.toContain('hljs-');
    expect(codeText(html)).toBe('');
  });

  it('never emits source HTML or attributes', () => {
    const value = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
    const html = renderCodeBlock(value, 'html');

    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
    expect(codeText(html)).toBe(value);
    const detected = renderCodeBlock(value);
    expect(detected).not.toContain('<img');
    expect(detected).not.toContain('<script');
    expect(codeText(detected)).toBe(value);
  });

  it('does not put an unsafe language string into a class', () => {
    const html = renderCodeBlock('const x = 1;', '"><script>alert(1)</script>');

    expect(html).not.toContain('<script');
    expect(html).not.toContain('language-');
  });

  it('renders copy controls in interactive mode', () => {
    const html = renderCodeBlock('const x = 1;', 'js', 'interactive');

    expect(html).toContain('<button');
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-label="Copy code"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('>Copy</button>');
    expect(html).toContain('hljs-keyword');
  });

  it('keeps highlighting but drops copy controls in static mode', () => {
    const html = renderCodeBlock('const x = 1;', 'js', 'static');

    expect(html).not.toContain('<button');
    expect(html).not.toContain('aria-live');
    expect(html).not.toContain('role="status"');
    expect(html).toContain('hljs-keyword');
    expect(codeText(html)).toBe('const x = 1;');
  });

  it('localizes the label and copy control for Chinese', () => {
    const html = renderCodeBlock('ordinary prose', undefined, 'interactive', 'zh');

    expect(html).toContain('>文本</span>');
    expect(html).toContain('aria-label="复制代码"');
    expect(html).toContain('>复制</button>');
  });

  const css = readFileSync(
    new URL('../src/react/rendering/code/code-block.css', import.meta.url),
    'utf8',
  ).replace(/\/\*[\s\S]*?\*\//g, '');

  it('scopes every code block selector to .md-document', () => {
    const selectors = [...css.matchAll(/([^{}]+)\{/g)]
      .map((match) => match[1].trim())
      .filter((selector) => selector !== '' && !selector.startsWith('@'))
      .flatMap((selector) => selector.split(',').map((part) => part.trim()));

    expect(selectors.length).toBeGreaterThan(0);
    for (const selector of selectors) {
      expect(selector.startsWith('.md-document ')).toBe(true);
    }
  });

  it('gives the copy button a 44px hit area, hides copy controls, and preserves syntax highlighting in print', () => {
    expect(css).toContain('min-width: 44px');
    expect(css).toContain('min-height: 44px');

    const printBlock = /@media print\s*\{([\s\S]*)\}\s*\}\s*$/.exec(css)?.[1] ?? '';
    expect(printBlock).toBeTruthy();
    expect(printBlock).toMatch(
      /\.md-document\s+\.md-code-block-copy,\s*\.md-document\s+\.md-code-block-feedback\s*\{[^}]*display:\s*none\s*!important;/,
    );
    expect(printBlock).toMatch(
      /\.md-document\s+\.md-code-block-toolbar\s*\{[^}]*print-color-adjust:\s*exact;/,
    );
    expect(printBlock).not.toMatch(
      /\.md-document\s+\.md-code-block-toolbar\s*\{[^}]*display:\s*none/,
    );
    expect(printBlock).toMatch(
      /\.md-document\s+\.md-code-block\s+\.hljs[\s\S]*print-color-adjust:\s*exact;/,
    );
    expect(printBlock).not.toContain('color: var(--code-ink) !important');
    expect(printBlock).toContain('border-radius: var(--radius-card)');
  });
});

describe('CodeBlockCore highlight cache, SSR safety and preparation', () => {
  it('exposes peekHighlightCode on highlightCode and shares cache across aliases', () => {
    const value = 'const cacheAliasCheck = 42;';
    expect(highlightCode.peek).toBe(peekHighlightCode);
    expect(peekHighlightCode(value, 'js')).toBeUndefined();

    const first = highlightCode(value, 'js');
    expect(first.markup?.__html).toContain('hljs-keyword');
    expect(peekHighlightCode(value, 'js')).toBe(first);
    expect(peekHighlightCode(value, 'javascript')).toBe(first);

    expect(peekHighlightCode('', 'js')).toBeDefined();
    expect(peekHighlightCode('const a = 1;', 'plaintext')).toBeDefined();
    expect(peekHighlightCode('const a = 1;', 'unknown-lang-xyz')).toBeDefined();
    expect(peekHighlightCode('x'.repeat(MAX_HIGHLIGHT_CHARS + 1), 'js')).toBeDefined();
    expect(peekHighlightCode('a\0b', 'js')).toBeDefined();
  });

  it('evicts the least-recently-used highlight entry past MAX_HIGHLIGHT_CACHE_ENTRIES', () => {
    const codeFor = (i: number) => `const lruCodeBlock_${i} = ${i};`;
    for (let i = 0; i < MAX_HIGHLIGHT_CACHE_ENTRIES; i += 1) {
      highlightCode(codeFor(i), 'js');
    }
    expect(peekHighlightCode(codeFor(0), 'js')).toBeDefined();

    highlightCode(codeFor(MAX_HIGHLIGHT_CACHE_ENTRIES), 'js');
    expect(peekHighlightCode(codeFor(0), 'js')).toBeDefined();
    expect(peekHighlightCode(codeFor(1), 'js')).toBeUndefined();
  });

  it('highlights synchronously during SSR even when IntersectionObserver exists', () => {
    const originalWindow = globalThis.window;
    const originalIO = globalThis.IntersectionObserver;
    const observe = vi.fn();
    class MockIO {
      observe = observe;
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
    Object.defineProperty(globalThis, 'IntersectionObserver', {
      configurable: true,
      value: MockIO,
    });
    try {
      const highlighter = vi.fn((value: string) => ({
        markup: { __html: `<span class="hljs-keyword">${value}</span>` },
        language: 'js',
      }));
      const html = renderToString(
        <LocalLocaleProvider locale="en">
          <CodeBlockCore
            value="const ssr = 1;"
            language="js"
            mode="interactive"
            highlighter={highlighter}
          />
        </LocalLocaleProvider>,
      );
      expect(highlighter).toHaveBeenCalledTimes(1);
      expect(observe).not.toHaveBeenCalled();
      expect(html).toContain('hljs-keyword');
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow });
      Object.defineProperty(globalThis, 'IntersectionObserver', {
        configurable: true,
        value: originalIO,
      });
    }
  });

  it('highlights synchronously in static mode even when IntersectionObserver exists', () => {
    const originalWindow = globalThis.window;
    const originalIO = globalThis.IntersectionObserver;
    class MockIO {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
    Object.defineProperty(globalThis, 'IntersectionObserver', {
      configurable: true,
      value: MockIO,
    });
    try {
      const value = 'const staticModeCheck = 7;';
      const html = renderCodeBlock(value, 'js', 'static');
      expect(html).toContain('hljs-keyword');
      expect(codeText(html)).toBe(value);
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow });
      Object.defineProperty(globalThis, 'IntersectionObserver', {
        configurable: true,
        value: originalIO,
      });
    }
  });

  const prepSample = 'print("<tag>")\n# comments & spaces';

  it('only suggests bounded explicit code blocks and transfers no source or markup', () => {
    const document = compileDocument(
      [
        '# Heading',
        '~~~py\n' + prepSample + '\n~~~',
        '~~~\nhello\n~~~',
        '~~~ts\n' + 'x'.repeat(20001) + '\n~~~',
      ]
        .join('\n\n')
        .replace(/\n/g, '\r\n'),
    );
    const { nodes } = document;
    const [payload] = prepareLocalCodeHighlights(nodes);
    const hints = structuredClone(payload, { transfer: [payload.tape.buffer] });
    expect(payload.tape.byteLength).toBe(0);
    expect(hints.tape[0]).toBe(1);
    expect(hints.tape[1]).toBe(hints.tape.length - 2);
    expect(hints.scopes.join('')).not.toMatch(/comments|<|>/);
    acceptLocalCodeHighlights(nodes, hints);
    expect(highlightCode(nodes[1].value!, 'py').markup?.__html).toContain('&lt;tag&gt;');
    const chunks = [...prepareLocalCodeHighlights(Array(300).fill(nodes[1]))];
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.reduce((size, packet) => size + packet.tape.length, 0)).toBe(
      hints.tape.length * 256,
    );
    let index = 0;
    for (const packet of chunks) {
      expect(packet.tape.length).toBeLessThanOrEqual(hints.tape.length * 32);
      for (let i = 0; i < packet.tape.length; i += 2 + packet.tape[i + 1]) {
        expect(packet.tape[i]).toBe(index++);
      }
    }
    expect(index).toBe(256);
  });

  it.each([
    ['python', prepSample],
    ['ts', 'const y = "<svg>"'],
    ['html', '<div class="item">hello</div>'],
  ])('reconstructs the exact escaped spans for %s', (language, value) => {
    const document = compileDocument('~~~' + language + '\n' + value + '\n~~~');
    const [{ tape, scopes }] = prepareLocalCodeHighlights(document.nodes);
    expect(tape.length).toBeGreaterThan(2);
    expect(readTokens(value, tape.subarray(2), scopes)).toBe(
      highlightCode(value, language).markup?.__html,
    );
  });

  it('does not accept injected HTML or mismatched or unbalanced intervals', () => {
    for (const bad of [
      [-1, 2, 0],
      [-2, 2],
      [2, 0],
      [99],
      [1],
      [2, 1],
      [-3, 1, 0],
    ]) {
      expect(
        readTokens('<>', Int32Array.from(bad), ['"><script>', 'hljs-comment']),
      ).toBeUndefined();
    }
  });
});

/* ------------------------------------------------------- <else> branches */

const IF_ELSE_PAIR = [
  '<toggle bind="show" label="Show">',
  '',
  '<if when="{{ show }}">',
  'Then branch.',
  '</if>',
  '<else>',
  'Else branch.',
  '</else>',
].join('\n');

function mountWithParams(
  source: string,
  parameters: Record<string, LocalValue> = {},
): { html: string; runtime: LocalRuntime } {
  const { document, runtime } = compileWithRuntime(source);
  for (const [name, value] of Object.entries(parameters)) runtime.setParameter(name, value);
  return { html: renderDocument(document, runtime), runtime };
}

function branchTag(html: string, kind: 'if' | 'else'): string {
  const pattern =
    kind === 'else'
      ? /<div[^>]*class="local-if md-if local-else"[^>]*>/
      : /<div[^>]*class="local-if md-if"[^>]*>/;
  return pattern.exec(html)?.[0] ?? '';
}

function isHiddenTag(tag: string): boolean {
  return tag.includes(' hidden=""') && tag.includes('aria-hidden="true"');
}

describe('<else> branches', () => {
  it.each(['', 'panel'])('short-circuits skipped conditions in SSR inside %s', (container) => {
    const branches = [
      '<number bind="mode" label="Mode" initial="0">',
      '<if when="{{ mode == 0 }}">First.</if>',
      '<else when="{{ 1 / mode > 0 }}">Second.</else>',
      '<else>Fallback.</else>',
    ].join('\n');
    const document = compileDocument(container ? `<${container}>\n${branches}\n</${container}>` : branches);
    const runtime = createLocalRuntime(document);
    const evaluate = vi.spyOn(runtime, 'evaluate');
    try {
      expect(renderLocalStaticDocument({ document, runtime })).toMatchObject({
        ok: true,
        diagnostics: [],
      });
      expect(evaluate.mock.calls.filter(([expression]) => expression === 'mode == 0')).toHaveLength(
        1,
      );
      expect(evaluate).not.toHaveBeenCalledWith('1 / mode > 0');
    } finally {
      runtime.dispose();
    }
  });

  it('reports a reached condition failure during SSR', () => {
    const document = compileDocument(
      [
        '<if when="{{ false }}">First.</if>',
        '<else when="{{ 1 / 0 > 0 }}">Second.</else>',
        '<else>Fallback.</else>',
      ].join('\n'),
    );
    const runtime = createLocalRuntime(document);
    try {
      expect(renderLocalStaticDocument({ document, runtime })).toMatchObject({
        ok: false,
        diagnostics: [expect.objectContaining({ code: 'local.component.prop' })],
      });
    } finally {
      runtime.dispose();
    }
  });

  it('selects only the first matching branch and stops at a reached condition error', () => {
    const source = [
      '<number bind="mode" label="Mode" initial="0">',
      '<if when="{{ mode == 0 }}">First.</if>',
      '<!-- Between branches -->',
      '<else when="{{ 1 / (mode - 2) > 0 }}">Second.</else>',
      '<else when="{{ mode == 3 }}">Third.</else>',
      '<else>Fallback.</else>',
    ].join('\n');
    const { document, runtime } = compileWithRuntime(source);
    try {
      const visibility = (mode: number) => {
        runtime.setParameter('mode', mode);
        const html = renderDocument(document, runtime);
        const branches = [
          ...html.matchAll(/<div[^>]*class="local-if md-if(?: local-else)?"[^>]*>/g),
        ];
        return { html, visible: branches.map(([tag]) => !isHiddenTag(tag)) };
      };
      expect(visibility(0).visible).toEqual([true, false, false, false]);
      expect(visibility(3).visible).toEqual([false, true, false, false]);
      expect(visibility(1).visible).toEqual([false, false, false, true]);
      const error = visibility(2);
      expect(error.visible).toEqual([false, false, false, false]);
      expect(error.html).toContain('Cannot compute');
    } finally {
      runtime.dispose();
    }
  });

  it('compiles a direct if/else pair and keeps hidden branch bindings initialized', () => {
    const source = [
      '<toggle bind="show" label="Show">',
      '',
      '<if when="{{ show }}">',
      'Then branch.',
      '</if>',
      '<else>',
      '<number bind="n" label="Hidden count" initial="4">',
      '</else>',
      '',
      'Hidden count: {{ n }}',
    ].join('\n');
    const result = compileLocal(source);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    if (!result.ok) return;
    expect(result.document.initialState).toMatchObject({ show: false, n: 4 });
    const runtime = createLocalRuntime(result.document);
    try {
      const html = renderDocument(result.document, runtime);
      expect(html).toContain('Hidden count:');
      expect(html).toContain('4');
    } finally {
      runtime.dispose();
    }
  });

  it('shows the alternative branch when the condition is false and flips when it becomes true', () => {
    const { html, runtime } = mountWithParams(IF_ELSE_PAIR);
    try {
      expect(html).toContain('Then branch.');
      expect(html).toContain('Else branch.');
      expect(isHiddenTag(branchTag(html, 'if'))).toBe(true);
      expect(isHiddenTag(branchTag(html, 'else'))).toBe(false);

      runtime.setParameter('show', true);
      const next = renderDocument(runtime.document, runtime);
      expect(isHiddenTag(branchTag(next, 'if'))).toBe(false);
      expect(isHiddenTag(branchTag(next, 'else'))).toBe(true);
      expect(next).toContain('Then branch.');
      expect(next).toContain('Else branch.');
    } finally {
      runtime.dispose();
    }
  });

  it('nests if/else pairs without leaking the outer branch selection', () => {
    const source = [
      '<toggle bind="a" label="A">',
      '<toggle bind="b" label="B">',
      '',
      '<if when="{{ a }}">',
      'A branch.',
      '</if>',
      '<else>',
      '<if when="{{ b }}">',
      'B branch.',
      '</if>',
      '<else>',
      'C branch.',
      '</else>',
      '</else>',
    ].join('\n');
    const { html, runtime } = mountWithParams(source);
    const tags = (value: string) =>
      [...value.matchAll(/<div[^>]*class="local-if md-if(?: local-else)?"[^>]*>/g)].map(
        (match) => match[0],
      );
    try {
      expect(tags(html).map(isHiddenTag)).toEqual([true, false, true, false]);
      runtime.setParameter('b', true);
      const next = renderDocument(runtime.document, runtime);
      expect(tags(next).map(isHiddenTag)).toEqual([true, false, false, true]);
      expect(next).toContain('B branch.');
      expect(next).toContain('C branch.');
    } finally {
      runtime.dispose();
    }
  });

  it('hides an orphan else whose inner if was replaced by a fallback node', () => {
    const source = [
      '<toggle bind="show" label="Show">',
      '',
      '<if when="{{ show }}">',
      'Outer then.',
      '</if>',
      '<else>',
      'Outer else.',
      '<if when="{{ show }}">',
      'Inner then.',
      '</if>',
      '<else>',
      'Inner else.',
      '</else>',
      '</else>',
    ].join('\n');
    const { document, runtime } = compileWithRuntime(source);
    const elseTags = (value: string) =>
      [...value.matchAll(/<div[^>]*class="local-if md-if local-else"[^>]*>/g)].map(
        (match) => match[0],
      );
    try {
      const before = renderDocument(document, runtime);
      expect(elseTags(before).map(isHiddenTag)).toEqual([false, false]);

      const replaceInnerIf = (nodes: LocalNode[]): LocalNode[] =>
        nodes.map((node) => {
          if (node.type !== 'component' || node.name !== 'else') return node;
          return {
            ...node,
            children: (node.children ?? []).map((child) =>
              child.type === 'component' && child.name === 'if'
                ? { ...child, type: 'fallback', value: '<if when="{{ show }}">' }
                : child,
            ),
          };
        });
      const mutated: LocalDocument = { ...document, nodes: replaceInnerIf(document.nodes) };
      const mutatedRuntime = createLocalRuntime(mutated);
      try {
        mutatedRuntime.setParameter('show', false);
        let html = '';
        expect(() => {
          html = renderDocument(mutated, mutatedRuntime);
        }).not.toThrow();

        const tags = elseTags(html);
        expect(tags).toHaveLength(2);
        expect(isHiddenTag(tags[0])).toBe(false);
        expect(isHiddenTag(tags[1])).toBe(true);
        expect(html).toContain('Outer else.');
        expect(html).not.toContain('Inner then.');
        expect(html).toContain('local-fallback');
      } finally {
        mutatedRuntime.dispose();
      }
    } finally {
      runtime.dispose();
    }
  });

  it('hides both branches when the condition cannot be evaluated', () => {
    const { html, runtime } = mountWithParams(
      [
        '<number bind="n" label="Divisor" initial="0">',
        '',
        '<if when="{{ 1 / n > 1 }}">',
        'Then branch.',
        '</if>',
        '<else>',
        'Else branch.',
        '</else>',
      ].join('\n'),
    );
    try {
      expect(html).toContain('Cannot compute');
      expect(isHiddenTag(branchTag(html, 'if'))).toBe(true);
      expect(isHiddenTag(branchTag(html, 'else'))).toBe(true);
    } finally {
      runtime.dispose();
    }
  });

  it('renders a literal if/else pair without a runtime', () => {
    const options = {
      embedding: {
        expressions: 'literal' as const,
        allowInteractive: false,
        onUnsupported: 'fallback' as const,
      },
    };
    const shown = compileLocal('<if when="true">\nShown.\n</if>\n<else>\nHidden.\n</else>', options);
    expect(shown.ok, JSON.stringify(shown.diagnostics)).toBe(true);
    if (!shown.ok) return;
    expect(shown.document.requiresRuntime).toBe(false);
    const first = renderLocalStaticMarkup({ document: shown.document });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.markup).toContain('Shown.');
    expect(first.markup).not.toContain('Hidden.');

    const fallback = compileLocal(
      '<if when="false">\nHidden.\n</if>\n<else>\nShown.\n</else>',
      options,
    );
    expect(fallback.ok, JSON.stringify(fallback.diagnostics)).toBe(true);
    if (!fallback.ok) return;
    expect(fallback.document.requiresRuntime).toBe(false);
    const second = renderLocalStaticMarkup({ document: fallback.document });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.markup).toContain('Shown.');
    expect(second.markup).not.toContain('Hidden.');
  });

  it('falls back an if/else pair together in a restricted embedding profile', () => {
    const result = compileLocal('<if when="{{ true }}">\nThen.\n</if>\n<else>\nElse.\n</else>', {
      embedding: { expressions: 'literal', allowInteractive: false, onUnsupported: 'fallback' },
    });
    expect(result.ok).toBe(true);
    expect(result.diagnostics.map((item) => item.code)).toContain('local.embedding.interactive');
    expect(result.diagnostics.some((item) => item.code === 'local.else')).toBe(false);
  });

  it('reports an else without a directly preceding if', () => {
    const orphan = compileLocal('<else>\nOrphan.\n</else>');
    expect(orphan.ok).toBe(false);
    expect(orphan.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'local.else', messageKey: 'local.else.without-if' }),
      ]),
    );

    const separated = compileLocal(
      [
        '<toggle bind="show" label="Show">',
        '',
        '<if when="{{ show }}">Then.</if>',
        '',
        'Interruption.',
        '',
        '<else>Else.</else>',
      ].join('\n'),
    );
    expect(separated.ok).toBe(false);
    expect(separated.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'local.else', messageKey: 'local.else.without-if' }),
      ]),
    );
  });

  it('reports a second else after the same if', () => {
    const result = compileLocal(
      [
        '<toggle bind="show" label="Show">',
        '',
        '<if when="{{ show }}">Then.</if>',
        '<else>Else.</else>',
        '<else>Again.</else>',
      ].join('\n'),
    );
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'local.else', messageKey: 'local.else.duplicate' }),
      ]),
    );
  });
});

/* ------------------------------------------- fallback source rendering */

function fallbackMarkup(html: string): string[] {
  return [...html.matchAll(/<span[^>]*class="local-fallback[^"]*"[^>]*>([\s\S]*?)<\/span>/g)].map(
    (match) => match[1],
  );
}

function expectInert(pieces: string[]): void {
  for (const piece of pieces) {
    expect(piece).not.toMatch(/<(?:input|button|select|textarea|option|a|script|img|iframe)\b/i);
  }
}

describe('fallback source rendering', () => {
  it('keeps surrounding text and controls around an unknown tag region', () => {
    const { html, text } = mountSource(
      '开头段落。\n\n' +
        '<unknown-widget mode="demo">\n内部 **粗体** {{ 1 + 1 }}\n</unknown-widget>\n\n' +
        '结尾段落。\n\n' +
        '<slider bind="people" label="人数" min="1" max="20">\n',
    );

    expect(text).toContain('开头段落');
    expect(text).toContain('结尾段落');
    expect(html).toContain('type="range"');
    expect(html).toContain('人数');

    const pieces = fallbackMarkup(html);
    expect(pieces.length).toBeGreaterThan(0);
    const source = pieces.join('\n');
    expect(source).toContain('&lt;unknown-widget');
    expect(source).toContain('mode=');
    expect(source).toContain('demo');
    expect(source).toContain('内部 **粗体** {{ 1 + 1 }}');
    expect(source).toContain('&lt;/unknown-widget&gt;');
    expect(source).not.toContain('<strong');
    expectInert(pieces);
  });

  it('escapes scripts and event attributes instead of executing them', () => {
    const { html } = mountSource(
      '<mystery-box>\n' +
        '<script>alert("boom")</script>\n' +
        '<img src=x onerror="alert(1)">\n' +
        '</mystery-box>\n\n' +
        '后文。\n',
    );

    const pieces = fallbackMarkup(html);
    expect(pieces.length).toBeGreaterThan(0);
    const source = pieces.join('\n');
    expect(source).toContain('&lt;script&gt;');
    expect(source).toContain('alert(&quot;boom&quot;)');
    expect(source).toContain('&lt;img');
    expect(source).toContain('onerror=');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(plainText(html)).toContain('后文');
    expectInert(pieces);
  });

  it('renders footnotes in the endnotes section and keeps only unknown tags as source', () => {
    const { html, text } = mountSource(
      '前文[^note] 后文。\n\n' +
        '[^note]: 脚注定义 {{ 1 + 1 }} <b>原样</b>\n\n' +
        '<toggle label="开关">\n\n' +
        '<mystery-widget data-x="1">\n内部源码\n</mystery-widget>\n',
    );

    expect(text).toContain('前文');
    expect(text).toContain('后文');
    expect(html).toContain('md-toggle');
    expect(html).toContain('开关');

    expect(html).toContain('role="doc-noteref"');
    expect(html).toContain('role="doc-endnotes"');
    expect(html).toContain('role="doc-backlink"');
    expect(html).toMatch(/<sup[^>]*class="local-footnote-ref"/);
    expect((html.match(/class="local-footnote"/g) ?? []).length).toBe(1);
    expect(plainText(html)).toContain('脚注定义');
    expect(plainText(html)).toContain('{{ 1 + 1 }}');
    expect(plainText(html)).toContain('原样');
    expect(html).not.toContain('[^note]');

    const pieces = fallbackMarkup(html);
    expect(pieces.length).toBeGreaterThan(0);
    const source = pieces.join('\n');
    expect(source).toContain('mystery-widget');
    expect(source).toContain('data-x=');
    expect(source).toContain('内部源码');
    expect(source).toContain('&lt;/mystery-widget&gt;');
    expectInert(pieces);
  });

  it('renders a fallback nested in a card without losing the card or its controls', () => {
    const { html, text } = mountSource(
      '<card title="示例卡片">\n\n' +
        '卡片正文。\n\n' +
        '<vendor-widget data-x="1">\n内部源码\n</vendor-widget>\n\n' +
        '<counter label="计数" initial="1" min="0" max="5">\n\n' +
        '</card>\n',
    );

    expect(html).toContain('md-card');
    expect(html).toContain('示例卡片');
    expect(text).toContain('卡片正文');
    expect(html).toContain('计数');
    expect(html).toContain('aria-label="计数 increase"');

    const pieces = fallbackMarkup(html);
    expect(pieces.length).toBeGreaterThan(0);
    const source = pieces.join('\n');
    expect(source).toContain('vendor-widget');
    expect(source).toContain('data-x=');
    expect(source).toContain('内部源码');
    expectInert(pieces);
  });

  it('renders a bare fallback node as inert block text and preserves newlines', () => {
    const value = '<script>alert(1)</script>\n第二行 {{ 1 + 1 }}';
    const document: LocalDocument = {
      syntax: 'local',
      source: value,
      nodes: [
        { type: 'fallback', id: 'fallback-1', range: { start: 0, end: value.length }, value },
      ],
      initialState: {},
      bindings: {},
    };
    const html = renderAstDocument(document);
    expect(html).toContain('local-fallback-block');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;\n第二行 {{ 1 + 1 }}');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<pre');
    expect(html).not.toContain('<div class="local-fallback');
    expect(fallbackMarkup(html).every((piece) => !/<[a-z]/i.test(piece))).toBe(true);
  });

  it('still supports an inline fallback inside a paragraph', () => {
    const document: LocalDocument = {
      syntax: 'local',
      source: 'x',
      nodes: [
        {
          type: 'paragraph',
          id: 'p-1',
          range: { start: 0, end: 1 },
          children: [
            { type: 'text', id: 't-1', range: { start: 0, end: 0 }, value: '前' },
            { type: 'fallback', id: 'f-1', range: { start: 0, end: 0 }, value: '[^x]' },
            { type: 'text', id: 't-2', range: { start: 1, end: 1 }, value: '后' },
          ],
        },
      ],
      initialState: {},
      bindings: {},
    };
    const html = renderAstDocument(document);
    expect(html).toContain('<p>');
    expect(html).toContain('local-fallback-inline');
    expect(html).not.toContain('local-fallback-block');
    expect(fallbackMarkup(html)).toEqual(['[^x]']);
    expect(plainText(html)).toBe('前 [^x] 后');
    expect(html).not.toContain('<pre');
  });
});

/* ------------------------------------------- Markdown heading anchors */

function headingIds(html: string): string[] {
  return [...html.matchAll(/<h[1-6]\b[^>]*\bid="([^"]+)"/g)].map((match) => match[1]);
}

describe('Markdown heading anchors', () => {
  it('renders SSR targets for Chinese and formatted English headings and resolves encoded fragments', () => {
    const { html } = mountSource(
      '[中文](#说明) [English](#hello-world-code) [编码](#%E8%AF%B4%E6%98%8E)\n\n' +
        '# 说明\n\n## **Hello** *World* `code`!\n',
    );
    const ids = headingIds(html);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toMatch(/-说明$/);
    expect(ids[1]).toMatch(/-hello-world-code$/);
    expect(allHrefs(html)).toEqual([`#${ids[0]}`, `#${ids[1]}`, `#${ids[0]}`]);
  });

  it('disambiguates repeated headings and collisions with explicit numeric suffixes in source order', () => {
    const { html } = mountSource(
      '[a](#foo) [b](#foo-1) [c](#foo-1-1) [d](#foo-2)\n\n' +
        '# Foo\n\n## Foo\n\n### Foo-1\n\n#### Foo\n',
    );
    const ids = headingIds(html);
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(4);
    expect(ids.map((id) => id.replace(/^.*?-foo/, 'foo'))).toEqual([
      'foo',
      'foo-1',
      'foo-1-1',
      'foo-2',
    ]);
    expect(allHrefs(html)).toEqual(ids.map((id) => `#${id}`));
  });

  it('keeps identical documents and nested component headings in separate instance namespaces', () => {
    const { document, runtime } = compileWithRuntime(
      '[说明](#说明)\n\n<panel title="面板">\n\n## 说明\n\n</panel>',
    );
    try {
      const html = renderToStaticMarkup(
        <>
          <LocalDocumentView document={document} runtime={runtime} />
          <LocalDocumentView document={document} runtime={runtime} />
        </>,
      );
      const ids = headingIds(html);
      expect(ids).toHaveLength(2);
      expect(ids[0]).not.toBe(ids[1]);
      expect(allHrefs(html)).toEqual(ids.map((id) => `#${id}`));
    } finally {
      runtime.dispose();
    }
  });

  it('derives interpolated slugs from source initial values even when the runtime already changed', () => {
    const { document, runtime } = compileWithRuntime(
      '<number bind="n" label="参数" initial="2">\n\n[结果](#结果-2)\n\n# 结果 {{ n }}',
    );
    try {
      const control = document.nodes.find((node) => node.name === 'number')!;
      expect(runtime.set(control, 3)).toEqual([]);
      const html = renderDocument(document, runtime);
      const ids = headingIds(html);
      expect(ids).toHaveLength(1);
      expect(ids[0]).toMatch(/-结果-2$/);
      expect(html).toContain('class="local-interpolation">3</span>');
      expect(allHrefs(html)).toEqual([`#${ids[0]}`]);
    } finally {
      runtime.dispose();
    }
  });

  it('resolves links rendered inside inline local components', () => {
    const { html } = mountSource('<badge>[跳转](#说明)</badge>\n\n# 说明');
    const ids = headingIds(html);
    expect(ids).toHaveLength(1);
    expect(allHrefs(html)).toEqual([`#${ids[0]}`]);
  });

  it('validates original URLs with host policy before rewriting matching fragments', () => {
    const calls: string[] = [];
    const { html } = mountSource('[跳转](#说明) [外部](/other#说明) [缺失](#missing)\n\n# 说明', {
      urlPolicy: (url, kind) => {
        expect(kind).toBe('link');
        calls.push(url);
        return true;
      },
    });
    expect(calls).toEqual(['#说明', '/other#说明', '#missing']);
    expect(allHrefs(html)).toEqual([`#${headingIds(html)[0]}`, '/other#说明', '#missing']);
    expect(allHrefs(mountSource('[拒绝](#说明)\n\n# 说明', { urlPolicy: () => false }).html)).toEqual(
      [],
    );
    expect(
      allHrefs(
        mountSource('[拒绝](#说明)\n\n# 说明', {
          urlPolicy: () => {
            throw new Error('denied');
          },
        }).html,
      ),
    ).toEqual([]);
    expect(
      allHrefs(mountSource('[危险](javascript:alert(1))\n\n# 说明', { urlPolicy: () => true }).html),
    ).toEqual([]);
  });
});

/* ------------------------------------------- images & inline base64 */

const ZOOM_IMAGE = {
  src: 'https://images.example.com/chart.png',
  alt: 'Revenue chart',
  title: 'Quarterly revenue',
};
const nullRootRef = { current: null as HTMLElement | null };

function renderZoomImage(
  mode: 'interactive' | 'static',
  props: Partial<typeof ZOOM_IMAGE> = {},
  ref: typeof nullRootRef = nullRootRef,
): string {
  return renderToStaticMarkup(
    <ZoomableImage
      src={props.src ?? ZOOM_IMAGE.src}
      alt={props.alt ?? ZOOM_IMAGE.alt}
      title={props.title ?? ZOOM_IMAGE.title}
      mode={mode}
      rootRef={ref}
    />,
  );
}

describe('ZoomableImage and inline base64 images', () => {
  it('renders exactly the plain Markdown image in static mode', () => {
    const html = renderZoomImage('static');
    expect(html.startsWith('<img ')).toBe(true);
    expect(html).toContain('class="md-image"');
    expect(html).toContain(`src="${ZOOM_IMAGE.src}"`);
    expect(html).toContain(`alt="${ZOOM_IMAGE.alt}"`);
    expect(html).toContain(`title="${ZOOM_IMAGE.title}"`);
    expect(html).toContain('loading="lazy"');
    expect(html).toMatch(/referrerpolicy="no-referrer"/i);
    expect(html).not.toContain('role="button"');
    expect(html).not.toContain('data-zoomable');
    expect(html).not.toContain('aria-haspopup');
    expect(html).not.toContain('<dialog');
    expect(html).not.toContain('<button');
  });

  it('keeps server markup identical in interactive mode, before any client effect', () => {
    expect(renderZoomImage('interactive')).toBe(renderZoomImage('static'));
  });

  it('emits no portal, dialog or buttons while no preview is open', () => {
    const html = renderZoomImage('interactive');
    expect(html).not.toContain('<dialog');
    expect(html).not.toContain('<button');
    expect(html.match(/<img\b/g)).toHaveLength(1);
  });

  it('does not read the document root during rendering or server rendering', () => {
    const hostileRootRef = {
      get current(): HTMLElement | null {
        throw new Error('the document root was accessed before the preview opened');
      },
    };
    expect(() => renderZoomImage('interactive', {}, hostileRootRef)).not.toThrow();
  });

  it('keeps an image inside a Markdown link as plain anchor content', () => {
    const html = renderToStaticMarkup(
      <a href="https://example.com/page">
        <ZoomableImage
          src={ZOOM_IMAGE.src}
          alt={ZOOM_IMAGE.alt}
          title={ZOOM_IMAGE.title}
          mode="interactive"
          rootRef={nullRootRef}
        />
      </a>,
    );
    expect(html).toContain('<a href="https://example.com/page"><img ');
    expect(html.match(/<img\b/g)).toHaveLength(1);
    expect(html).not.toContain('<button');
    expect(html).not.toContain('role="button"');
  });

  it('preserves an empty alt and omits an absent title', () => {
    const html = renderToStaticMarkup(
      <ZoomableImage src={ZOOM_IMAGE.src} alt="" mode="static" rootRef={nullRootRef} />,
    );
    expect(html).toContain('alt=""');
    expect(html).not.toContain('title=');
    expect(html).not.toContain('aria-label');
  });

  it('escapes author-provided alt text instead of emitting markup', () => {
    const html = renderZoomImage('static', { alt: '"><button>x</button>' });
    expect(html).toContain('&lt;button&gt;');
    expect(html).not.toContain('<button');
  });

  const png =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const inlineImg = '![E28336 Accepted](' + png + ')';
  const largeImg = inlineImg.replace('CYII=', 'CYII' + 'A'.repeat(1_000_000) + '=');

  it('keeps actual source offsets and a compact image node across edits', () => {
    const session = createCompilerV2CompileSession();
    try {
      for (const prefix of ['', '头部\n\n']) {
        const source = prefix + largeImg + '\n\n' + inlineImg + '\n\n# After';
        const result = session.compile(source);
        if (!result.ok) throw Error(result.diagnostics[0].message);
        expect(result.document.source === source).toBe(true);
        const nodes = [...walkLocalNodes(result.document.nodes)];
        const images = nodes.filter((node) => node.type === 'image');
        expect(images).toHaveLength(2);
        expect(JSON.stringify(images).length).toBeLessThan(600);
        expect(images[0].range).toEqual({
          start: prefix.length,
          end: prefix.length + largeImg.length,
        });
        expect(images[1].inlineImageRange?.start).toBe(source.lastIndexOf('data:'));
        expect(nodes.find((node) => node.type === 'heading')?.range.start).toBe(
          source.indexOf('#'),
        );
      }
    } finally {
      session.dispose();
    }
  });

  it('points diagnostics after an inline image at the original expression', () => {
    const source = largeImg + ' {{missingValue}}';
    const result = compileLocal(source);
    const start = source.indexOf('missingValue');
    expect(result.diagnostics[0]).toMatchObject({
      code: 'local.binding.unknown',
      line: 1,
      column: start + 1,
      range: { start },
    });
  });

  it('renders an inline raster, respects host denial and preserves literal Markdown', () => {
    const render = (source: string, deny = false) =>
      renderToStaticMarkup(
        createElement(LocalReactiveDocument, {
          source,
          urlPolicy: deny ? () => false : undefined,
        }),
      );
    expect(render(inlineImg)).toContain('src="' + png + '"');
    expect(render(inlineImg, true)).not.toContain('<img');
    const literal = compileLocal('~~~\n' + inlineImg + '\n~~~\n\n' + inlineImg);
    expect(literal.ok && literal.document.nodes[0].value).toBe(inlineImg);
    expect(compileLocal('~~~\n' + largeImg + '\n~~~').ok).toBe(false);
    expect(compileLocal(largeImg.slice(1)).ok).toBe(false);
    expect(compileLocal('x'.repeat(MAX_LOCAL_DOCUMENT_LENGTH + 1)).ok).toBe(false);
  });

  it('uses decoded inline image size and accepts exactly 16 MiB', () => {
    const payload = 'A'.repeat(Math.ceil(MAX_INLINE_IMAGE_BYTES / 3) * 4 - 2);
    const build = (end: string) =>
      compileLocal('![x](data:image/png;base64,' + payload + end + ')');
    expect(build('==').ok).toBe(true);
    expect(build('A=').diagnostics[0]?.message).toContain('16 MiB');
  });
});

/* ------------------------------------------------ localization & locale */

const controlsSourceEn =
  '<panel>\n' +
  '<counter bind="count" label="Participants" initial="2" min="1" max="20">\n' +
  '</panel>\n\n' +
  '<checklist bind="done" label="Steps">\n- [ ] First step\n</checklist>\n\n' +
  '<timer label="Focus timer" duration="60">\n\n' +
  '<table label="Prices">\n' +
  '| Name | Price |\n| --- | ---: |\n| Alpha | 10 |\n| Beta | 20 |\n' +
  '</table>\n';

const controlsSourceZh =
  '<panel>\n' +
  '<counter bind="count" label="参与人数" initial="2" min="1" max="20">\n' +
  '</panel>\n\n' +
  '<checklist bind="done" label="任务">\n- [ ] 第一项\n</checklist>\n\n' +
  '<timer label="专注计时" duration="60">\n\n' +
  '<table>\n' +
  '| 名称 | 价格 |\n| --- | ---: |\n| 甲 | 10 |\n| 乙 | 20 |\n' +
  '</table>\n';

const zhTimeline =
  '<timeline title="计划">\n' +
  '| 事项 | 开始 | 时长 | 说明 |\n' +
  '| --- | ---: | ---: | --- |\n' +
  '| 准备 | 0 | 10 | 先列出材料 |\n' +
  '| 执行 | 10 | 20 | 完成主体 |\n' +
  '| 检查 | 30 | 5 | 复核结果 |\n' +
  '</timeline>\n';

const enTimeline =
  '<timeline title="Work plan">\n' +
  '| Task | Start | Duration | Notes |\n' +
  '| --- | ---: | ---: | --- |\n' +
  '| Prepare | 0 | 10 | List materials first |\n' +
  '| Draft | 10 | 20 | Write the core content |\n' +
  '| Review | 30 | 5 | Check the result |\n' +
  '</timeline>\n';

describe('library locale defaults and LocalReactiveDocument locale', () => {
  it('keeps the English UI when locale is omitted', () => {
    const { html, text } = mountSource(controlsSourceEn);
    expect(html).toContain('aria-label="Interactive document"');
    expect(html).toContain('aria-label="Participants increase"');
    expect(html).toContain('aria-label="Participants decrease"');
    expect(html).toContain('>Reset<');
    expect(text).toContain('Steps');
    expect(html).toContain('aria-label="60 seconds remaining"');
    expect(html).toContain('>Start<');
    expect(html).toContain('>Pause<');
    expect(html).toContain('aria-label="Search Prices"');
    expect(html).toContain('placeholder="Search all columns"');
    expect(text).toContain('Paused');

    const unlabeled = mountSource('<table>\n| Name |\n| --- |\n| Alpha |\n</table>');
    expect(unlabeled.html).toContain('aria-label="Search Table"');
    expect(unlabeled.html).toContain('>Table<');
  });

  it('keeps the English UI for explicit locale="en"', () => {
    const { html } = mountSource(controlsSourceEn, { locale: 'en' });
    expect(html).toContain('aria-label="Interactive document"');
    expect(html).toContain('aria-label="Participants increase"');
    expect(html).toContain('>Reset<');
    expect(html).toContain('aria-label="Search Prices"');
  });

  it('localizes counter, panel, checklist, timer and table labels for locale="zh"', () => {
    const { html, text } = mountSource(controlsSourceZh, { locale: 'zh' });
    expect(html).toContain('aria-label="交互文档"');
    expect(html).toContain('aria-label="参与人数 增加"');
    expect(html).toContain('aria-label="参与人数 减少"');
    expect(html).toContain('>恢复初值<');
    expect(html).toContain('aria-label="参数面板"');
    expect(html).toContain('aria-label="恢复默认"');
    expect(text).toContain('恢复默认');
    expect(html).toContain('任务');
    expect(html).toContain('aria-label="专注计时"');
    expect(html).toContain('aria-label="剩余 60 秒"');
    expect(html).toContain('>开始<');
    expect(html).toContain('>暂停<');
    expect(html).toContain('>重置<');
    expect(text).toContain('已暂停');
    expect(html).toContain('aria-label="搜索表格"');
    expect(html).toContain('placeholder="搜索所有列"');
    expect(html).toContain('>表格<');
    expect(text).toContain('表格');

    const checklistProblem = mountSource(
      '<number bind="n" label="分母" initial="0">\n\n' +
        '<checklist bind="done" label="任务" disabled="{{ 1 / n > 0 }}">\n- [ ] 第一项\n</checklist>\n',
      { locale: 'zh' },
    );
    expect(checklistProblem.text).toContain('无法计算');
  });

  it('deactivates preview and defaults the syntax-error notice to English', () => {
    const html = renderToStaticMarkup(
      <LocalReactiveDocument
        source={'<number bind="n" label="Value">\n\nTotal: {{ missing + 1 }}\n'}
      />,
    );
    expect(html).toContain('local-inactive');
    expect(html).toContain('The document contains syntax errors; interactive preview is disabled.');
    expect(html).toContain('(line ');
  });

  it('shows the Chinese syntax-error notice for locale="zh"', () => {
    const html = renderToStaticMarkup(
      <LocalReactiveDocument
        source={'<number bind="n" label="数字">\n\n合计：{{ missing + 1 }}\n'}
        locale="zh"
      />,
    );
    expect(html).toContain('local-inactive');
    expect(html).toContain('文档包含语法错误，交互预览已停用。');
    expect(html).toContain('（第 ');
    expect(html).toContain(' 行，第 ');
  });
});

describe('diagnostic localization, code-point lengths and timeline headers', () => {
  it('formats the same diagnostic in both languages without changing its structure', () => {
    const result = compileLocal('{{ absent }}');
    expect(result.ok).toBe(false);
    const diagnostic = result.diagnostics[0];
    const en = formatLocalDiagnostic(diagnostic, 'en');
    const zh = formatLocalDiagnostic(diagnostic, 'zh');
    expect(en).toContain('undeclared parameter');
    expect(zh).toContain('未声明');
    expect(zh).not.toBe(en);
    expect(diagnostic.code).toBe('local.binding.unknown');
    expect(diagnostic.severity).toBe('error');
    expect(diagnostic.range.start).toBeGreaterThanOrEqual(2);
  });

  it('keeps the default English message for unknown host diagnostics', () => {
    const hostDiagnostic = {
      code: 'host.custom',
      message: 'Host-owned message',
      severity: 'warning' as const,
      range: { start: 0, end: 0 },
      line: 1,
      column: 1,
    };
    expect(formatLocalDiagnostic(hostDiagnostic)).toBe('Host-owned message');
    expect(formatLocalDiagnostic(hostDiagnostic, 'zh')).toBe('Host-owned message');
  });

  it('localizes the compile-error list of LocalReactiveDocument', () => {
    const source = '{{ absent }}';
    const enHtml = renderToStaticMarkup(<LocalReactiveDocument source={source} />);
    const zhHtml = renderToStaticMarkup(<LocalReactiveDocument source={source} locale="zh" />);
    expect(enHtml).toContain('undeclared parameter');
    expect(zhHtml).toContain('未声明');
    expect(zhHtml).toContain('（第 ');
  });

  it('uses code points for text-control min/max lengths', () => {
    expect(countLocalCodePoints('😀')).toBe(1);
    expect(countLocalCodePoints('中文')).toBe(2);
    expect(countLocalCodePoints('é')).toBe(2);
    expect(countLocalCodePoints('👩‍💻')).toBe(3);
    expect(countLocalCodePoints('\ud800')).toBe(1);

    expect(textProblem('😀', { required: false, maxLength: 1, minLength: 1 })).toBeNull();
    expect(textProblem('😀', { required: false, maxLength: 1 }, (_en, zh) => zh)).toBeNull();
    expect(textProblem('😀😀', { required: false, maxLength: 1 })).toContain('At most 1');
    expect(textProblem('中文', { required: false, maxLength: 2, minLength: 2 })).toBeNull();
    expect(textProblem('é', { required: false, maxLength: 1 })).toContain('At most 1');
    expect(textProblem('a'.repeat(100_001), { required: false })).toContain('100000');
  });

  it('accepts an astral initial value at max-length="1"', () => {
    const { html } = mountSource('<input bind="name" label="Name" max-length="1" initial="😀">');
    expect(html).toContain('value="😀"');
    expect(html).not.toContain('field-error');
  });

  it('compiles and renders Chinese timeline headers with Chinese labels', () => {
    const { html } = mountSource(zhTimeline, { locale: 'zh' });
    expect(html).toContain('local-visual-timeline');
    expect(html).toContain('计划');
    expect(html).toContain('准备');
    expect(html).toContain('执行');
    expect(html).toContain('检查');
    expect(html).toContain(
      'aria-label="准备，开始 0 分钟，结束 10 分钟，时长 10 分钟，有说明"',
    );
    expect(html).toContain('开始');
    expect(html).toContain('结束');
    expect(html).toContain('时长');
    expect(html).not.toContain('Started');
    expect(html).not.toContain('Ended');
  });

  it('keeps English timeline headers working and renders English labels by default', () => {
    const { html } = mountSource(enTimeline);
    expect(html).toContain('local-visual-timeline');
    expect(html).toContain('Work plan');
    expect(html).toContain('Prepare');
    expect(html).toContain(
      'aria-label="Prepare, started 0 minutes, ended 10 minutes, duration 10 minutes, with notes"',
    );
    expect(html).toContain('Started');
    expect(html).toContain('Ended');
  });

  it('accepts English timeline headers under the Chinese locale and localizes only the labels', () => {
    const { html } = mountSource(enTimeline, { locale: 'zh' });
    expect(html).toContain('local-visual-timeline');
    expect(html).toContain('Prepare');
    expect(html).toContain('开始');
    expect(html).toContain('结束');
    expect(html).toContain('时长');
    expect(html).not.toContain('Started');
  });

  it('accepts Chinese timeline headers under the English locale', () => {
    const { html } = mountSource(zhTimeline);
    expect(html).toContain('local-visual-timeline');
    expect(html).toContain('准备');
    expect(html).toContain('Started');
    expect(html).toContain('Ended');
    expect(html).toContain('Duration');
  });
});

/* ------------------------------------------- IR-prepared presentation */

describe('IR-prepared Standard presentation', () => {
  const demandNode = (type: string, more: Partial<LocalNode> = {}): LocalNode => ({
    type,
    id: type,
    range: { start: 0, end: 1 },
    ...more,
  });
  const stubDoc = (...nodes: LocalNode[]): LocalDocument => ({
    source: '',
    syntax: 'local',
    nodes,
    initialState: {},
    bindings: {},
  });
  const clonedDoc = (source: string) => structuredClone(compileDocument(source));

  it('does not treat literal source spellings as instructions to load features', () => {
    const doc = stubDoc(
      demandNode('paragraph', {
        children: [
          demandNode('text', { value: '$42 and <script> and ```' }),
          demandNode('inlineCode'),
        ],
      }),
    );
    expect(standardViewDemand(doc, () => ALL)).toMatchObject({ services: 0, allStock: false });
    const host = createPreparedWorkerHost();
    expect(host.config.key).toBe(createReactHost().config.key);
    expect(host.css).toBe(createReactHost().css);
    const plain = prepareWorkerDocument(doc, host);
    expect(plain).not.toBeInstanceOf(Promise);
    if (plain instanceof Promise) throw new Error('synchronous prose required');
    expect(plain.views).toEqual({});
  });

  it('sees required services in inactive branches before their first interaction and bails safe on unknown IR', () => {
    const doc = stubDoc(
      demandNode('component', {
        name: 'if',
        children: [
          demandNode('inlineMath'),
          demandNode('extendedHtml'),
          demandNode('htmlIsland', {
            islandMeta: { blockCount: 1, estimatedHeight: 24, hasCodeBlocks: true },
          }),
        ],
      }),
    );
    expect(standardViewDemand(doc, () => 0).services).toBe(MATH | HTML | HIGHLIGHT);
    expect(
      standardViewDemand(
        stubDoc(demandNode('hostComponent', { name: 'acme', hostForm: 'leaf' })),
        (name) => (name === 'acme' ? ALL : 0),
      ),
    ).toMatchObject({ services: ALL, allStock: true });
    expect(
      standardViewDemand(stubDoc(demandNode('future-extension')), () => 0),
    ).toMatchObject({ services: ALL, allStock: true });
    expect(
      standardViewDemand(
        stubDoc(demandNode('htmlIsland'), demandNode('html', { value: '<b>raw text</b>' })),
        () => ALL,
      ).services,
    ).toBe(0);
    expect(
      standardViewDemand(
        stubDoc(
          demandNode('htmlIsland', {
            islandMeta: { blockCount: 1, estimatedHeight: 16, hasCodeBlocks: false },
          }),
        ),
        () => ALL,
      ).services,
    ).toBe(0);
  });

  it.each([
    [
      'prose',
      '# Meaningful heading\n\nA **strong** paragraph, [a link](https://example.com) and inline `code`.',
    ],
    ['math & fences', '# Chemistry\n\n$\\ce{H2O}$\n\n```js\nconst q = 2;\n```'],
    [
      'heterogeneous controls',
      '<slider bind="n" label="Speed" min="0" max="8" initial="2" />\n\n<date bind="day" label="Day" />\n\nValue: {{ n }}',
    ],
  ])(
    'renders the same complete first markup as eager Standard for %s, and is synchronous on repeat',
    async (_label, source) => {
      const doc = clonedDoc(source);
      const host = createPreparedWorkerHost();
      const completed = await prepareWorkerDocument(doc, host);
      const r1 = createLocalRuntime(doc);
      const r2 = createLocalRuntime(doc);
      try {
        const expected = renderToStaticMarkup(<LocalDocumentView document={doc} runtime={r1} />);
        const actual = renderToStaticMarkup(
          <PreparedDocumentView prepared={completed} runtime={r2} />,
        );
        expect(actual).toBe(expected);
        expect(actual).not.toMatch(/rhm-deferred-(?:pending|loading)/);
      } finally {
        r1.dispose();
        r2.dispose();
      }
      const again = prepareWorkerDocument(structuredClone(doc), host);
      expect(again).not.toBeInstanceOf(Promise);
    },
  );

  it('retains the Standard compatibility path for old IR without per-component definitions', async () => {
    const doc = clonedDoc('<slider bind="minutes" label="Minutes" min="0" max="60" initial="30">');
    delete doc.componentDefinitions;
    const completed = await prepareWorkerDocument(doc);
    const r1 = createLocalRuntime(doc);
    const r2 = createLocalRuntime(doc);
    try {
      expect(
        renderToStaticMarkup(<PreparedDocumentView prepared={completed} runtime={r1} />),
      ).toBe(renderToStaticMarkup(<LocalDocumentView document={doc} runtime={r2} />));
    } finally {
      r1.dispose();
      r2.dispose();
    }
  });

  it('preserves the eager diagnostic path even with an incompatible transported config', async () => {
    const doc = clonedDoc('# Valid prose');
    doc.componentConfigKey = 'unmatched-published-host';
    const host = createPreparedWorkerHost();
    const eager = createReactHost();
    const prepared = await prepareWorkerDocument(doc, host);
    const r1 = createLocalRuntime(doc);
    const r2 = createLocalRuntime(doc);
    try {
      expect(
        renderToStaticMarkup(<PreparedDocumentView prepared={prepared} runtime={r1} />),
      ).toBe(
        renderToStaticMarkup(
          <LocalDocumentView document={doc} reactConfig={eager.reactConfig} runtime={r2} />,
        ),
      );
    } finally {
      r1.dispose();
      r2.dispose();
    }
  });

  it('conservatively installs all services for opaque externally assembled hosts', async () => {
    const doc = clonedDoc('<slider bind="n" label="n" min="0" max="2" />');
    const prepared = await prepareWorkerDocument(doc, createReactHost());
    expect(Object.keys(prepared.views).sort()).toEqual(['highlight', 'html', 'math']);
  });
});

/* ------------------------------------------- document view updates */

function replaceTopLevelParagraph(document: LocalDocument, text: string): LocalDocument {
  return {
    ...document,
    source: text,
    nodes: document.nodes.map((node) => (node.type === 'paragraph' ? { ...node, value: text } : node)),
  };
}

describe('document view projections and updates', () => {
  it('reuses anchors and footnotes for a prose-only edit', () => {
    const first = compileDocument('# Title\n\nBody with a note [^a].\n\n[^a]: Note body.');
    const next = replaceTopLevelParagraph(first, 'Changed prose');

    expect(sameAnchorProjection(projectAnchors(first), projectAnchors(next))).toBe(true);
    expect(sameFootnoteProjection(projectFootnotes(first), projectFootnotes(next))).toBe(true);

    const headingChanged: LocalDocument = {
      ...first,
      nodes: first.nodes.map((node) =>
        node.type === 'heading'
          ? { ...node, children: [{ ...node.children![0], value: 'Renamed' }] as LocalNode[] }
          : node,
      ),
    };
    expect(sameAnchorProjection(projectAnchors(first), projectAnchors(headingChanged))).toBe(false);

    const noteChanged: LocalDocument = {
      ...first,
      nodes: first.nodes.map((node) => (node.type === 'footnoteDefinition' ? { ...node } : node)),
    };
    expect(sameFootnoteProjection(projectFootnotes(first), projectFootnotes(noteChanged))).toBe(
      false,
    );
  });

  it('keeps the validation projection stable across unrelated text', () => {
    const first = compileDocument(
      [
        '<number bind="n" label="N" initial="1" min="0" max="10">',
        '<validation when="{{ n > 0 }}" message="Positive" fields="n">',
        '',
        'Some prose.',
      ].join('\n'),
    );
    const next = replaceTopLevelParagraph(first, 'Different prose');
    expect(validationProjectionKey(first)).toBe(validationProjectionKey(next));

    const shifted: LocalDocument = {
      ...first,
      validations: [
        {
          ...first.validations![0],
          range: {
            start: first.validations![0].range.start + 10,
            end: first.validations![0].range.end + 10,
          },
        },
      ],
    };
    expect(validationProjectionKey(first)).toBe(validationProjectionKey(shifted));

    const changedRule: LocalDocument = {
      ...first,
      validations: [{ ...first.validations![0], message: 'Changed' }],
    };
    expect(validationProjectionKey(first)).not.toBe(validationProjectionKey(changedRule));
  });

  it('compares dependency indexes by content', () => {
    const left = new Map<string, readonly string[] | null>([
      ['a', ['x', 'y']],
      ['b', null],
    ]);
    const right = new Map<string, readonly string[] | null>([
      ['a', ['x', 'y']],
      ['b', null],
    ]);
    expect(dependencyIndexEqual(left, right)).toBe(true);
    const shorter = new Map<string, readonly string[] | null>([
      ['a', ['x']],
      ['b', null],
    ]);
    const different = new Map<string, readonly string[] | null>([
      ['a', ['x', 'y']],
      ['b', ['z']],
    ]);
    const missing = new Map<string, readonly string[] | null>([['a', ['x', 'y']]]);
    expect(dependencyIndexEqual(left, shorter)).toBe(false);
    expect(dependencyIndexEqual(left, different)).toBe(false);
    expect(dependencyIndexEqual(left, missing)).toBe(false);

    const document = compileDocument('<number bind="n" label="N" initial="1">');
    const cloned = { ...document };
    expect(
      dependencyIndexEqual(collectNodeDependencies(document), collectNodeDependencies(cloned)),
    ).toBe(true);
  });

  it('memoizes an unchanged block across a document update', () => {
    const document = compileDocument('<number bind="n" label="N" initial="1">\n\nStatic');
    const env = {};
    const node = flattenNodes(document.nodes).find((candidate) => candidate.attrs?.bind === 'n')!;
    const base = { node, visible: true, resetToken: 0, env, depValues: [1] as const };

    expect(blockInputsEqual(base, { ...base, depValues: [1] })).toBe(true);
    expect(blockInputsEqual(base, { ...base, depValues: [2] })).toBe(false);
    expect(blockInputsEqual(base, { ...base, env: {} })).toBe(false);
    expect(blockInputsEqual(base, { ...base, node: { ...node } })).toBe(false);
    expect(blockInputsEqual({ ...base, depValues: null }, { ...base, depValues: null })).toBe(
      false,
    );
    expect(blockInputsEqual(base, { ...base, resetToken: 1 })).toBe(false);
    expect(blockInputsEqual(base, { ...base, visible: false })).toBe(false);
  });

  it('bails out every unchanged block, and only re-renders the edited prose block', () => {
    const amount = '<number label="Amount" bind="amount" initial="2" min="0" max="20">';
    const first = compileDocument(`${amount}\n\nFirst paragraph\n\nSecond paragraph`);
    const paragraph = first.nodes.find(
      (node) =>
        node.type === 'paragraph' &&
        flattenNodes([node]).some((child) => child.value === 'Second paragraph'),
    );
    if (!paragraph) throw new Error('Missing edited paragraph');

    const next: LocalDocument = {
      ...first,
      source: first.source.replace('Second paragraph', 'Edited paragraph'),
      nodes: first.nodes.map((node) => (node === paragraph ? { ...node } : node)),
    };

    const controlFirst = flattenNodes(first.nodes).find(
      (node) => node.attrs?.bind === 'amount',
    )!;
    const controlNext = flattenNodes(next.nodes).find((node) => node.attrs?.bind === 'amount')!;
    expect(controlNext).toBe(controlFirst);

    const state = first.initialState;
    const depsFirst = collectNodeDependencies(first).get(controlFirst.id) ?? [];
    const depsNext = collectNodeDependencies(next).get(controlNext.id) ?? [];
    const valuesFirst = depsFirst.map((key) => state[key]);
    const valuesNext = depsNext.map((key) => state[key]);
    const env = {};

    expect(sameAnchorProjection(projectAnchors(first), projectAnchors(next))).toBe(true);
    expect(sameFootnoteProjection(projectFootnotes(first), projectFootnotes(next))).toBe(true);
    expect(
      blockInputsEqual(
        { node: controlFirst, visible: true, resetToken: 0, env, depValues: valuesFirst },
        { node: controlNext, visible: true, resetToken: 0, env, depValues: valuesNext },
      ),
    ).toBe(true);

    const sharedParagraphs = first.nodes.filter((node) => node.type === 'paragraph');
    const edited = next.nodes.find(
      (node) => node.type === 'paragraph' && !sharedParagraphs.includes(node),
    );
    if (!edited) throw new Error('Missing rebuilt paragraph');
    expect(
      blockInputsEqual(
        { node: paragraph, visible: true, resetToken: 0, env, depValues: null },
        { node: edited, visible: true, resetToken: 0, env, depValues: null },
      ),
    ).toBe(false);
  });

  it('renders the adopted document with retained control state', () => {
    const amount = '<number label="Amount" bind="amount" initial="2" min="0" max="20">';
    const first = compileDocument(`${amount}\n\nOriginal prose`);
    const next = compileDocument(`${amount}\n\nReplacement prose`);
    const runtime = createLocalRuntime(first);
    try {
      expect(runtime.setParameter('amount', 11)).toEqual([]);

      const before = renderDocument(first, runtime);
      expect(before).toContain('Original prose');
      expect(before).toContain('value="11"');

      const report = updateLocalRuntime(runtime, next, { notify: false });
      expect(report.ok).toBe(true);
      expect(report.retained).toEqual(['amount']);

      const after = renderDocument(next, runtime);
      expect(after).toContain('Replacement prose');
      expect(after).not.toContain('Original prose');
      expect(after).toContain('value="11"');
      expect(runtime.snapshot().revision).toBe(report.revision);
    } finally {
      runtime.dispose();
    }
  });
});
