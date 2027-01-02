import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { compileLocal } from '../src/local/compilation/compiler';
import { parseLocal } from '../src/local/parsing/parser';
import { createLocalRuntime } from '../src/local/runtime/runtime';
import {
  isLocalDiagnosticCode,
  localDiagnosticTemplate,
  renderLocalDiagnostic,
} from '../src/local/configuration/diagnostics';
import { compileLatex, compilePlotFormula, LatexError } from '../src/local/evaluation/math/latex';
import { sampleImplicit, sampleParametric, samplePlot } from '../src/local/evaluation/math/sample';
import {
  boundedLocalMathLiteral,
  inspectLocalMathDisplay,
  renderLocalMathDisplay,
  MAX_LOCAL_MATH_DISPLAY_CACHE_ENTRIES,
  MAX_LOCAL_MATH_DISPLAY_DEPTH,
  MAX_LOCAL_MATH_DISPLAY_FALLBACK,
  MAX_LOCAL_MATH_DISPLAY_SOURCE,
  MAX_LOCAL_MATH_DISPLAY_TOKENS,
  MATH_DISPLAY_DIAGNOSTIC_CODE,
  MATH_DISPLAY_MESSAGE_KEYS,
} from '../src/local/evaluation/math/display';
import katex from '../src/local/evaluation/math/typesetter';
import { LatexView } from '../src/react/rendering/math-view';
import { LocalDocumentView, LocalReactiveDocument } from '../src/react/rendering/document/LocalDocumentView';
import type { LocalNode } from '../src/local/types';

const near = (actual: number, expected: number, tolerance = 1e-12) => {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tolerance);
};
const flatten = (nodes: LocalNode[]): LocalNode[] => nodes.flatMap((n) => [n, ...flatten(n.children ?? [])]);
const formulas = (nodes: LocalNode[]) => flatten(nodes).filter((n) => n.type === 'math' || n.type === 'inlineMath');

function renderDisplayHtml(source: string, display = true): string {
  const result = renderLocalMathDisplay(source, display);
  expect(result.issues, source).toEqual([]);
  expect(result.html, source).not.toBeNull();
  return result.html!;
}

describe('computable LaTeX', () => {
  it('supports arithmetic, implicit multiplication and LaTeX precedence', () => {
    const env = { a: 3 };
    near(compileLatex('2x').evaluate(4, env), 8);
    near(compileLatex('a\\sin x').evaluate(Math.PI / 2, env), 3);
    near(compileLatex('(x+1)(x-1)').evaluate(3, env), 8);
    near(compileLatex('1/2x').evaluate(4, env), 2);
    near(compileLatex('-x^2').evaluate(3, env), -9);
    near(compileLatex('\\frac{x+1}{2}').evaluate(5, env), 3);
    near(compileLatex('2^{-3}').evaluate(0, env), 0.125);
    near(compileLatex('2\\cdot 3 + 4\\times 5').evaluate(0, env), 26);
  });

  it('supports functions, roots, logarithms and absolute values', () => {
    near(compileLatex('\\sqrt[3]{-8}').evaluate(0, {}), -2);
    near(compileLatex('\\sqrt{4}').evaluate(0, {}), 2);
    near(compileLatex('\\ln e').evaluate(0, {}), 1);
    near(compileLatex('\\log_{2}8').evaluate(0, {}), 3);
    near(compileLatex('\\log 100').evaluate(0, {}), 2);
    near(compileLatex('\\sin^2 x + \\cos^2 x').evaluate(0.7, {}), 1);
    near(compileLatex('\\arcsin(1)').evaluate(0, {}), Math.PI / 2);
    near(compileLatex('\\left| x \\right| + \\lvert x\\rvert').evaluate(-2, {}), 4);
  });

  it('maps greek names and mathrm parameters and reports dependencies', () => {
    const expression = compileLatex('y = \\alpha\\beta + \\mathrm{amplitude} x');
    expect(expression.dependencies).toEqual(['alpha', 'beta', 'amplitude']);
    near(expression.evaluate(2, { alpha: 2, beta: 3, amplitude: 5 }), 16);
  });

  it('evaluates the savings piecewise function from the demo', () => {
    const source = String.raw`y =
\begin{cases}
P + 12mx, & r = 0 \\
P\left(1+\frac{r}{1200}\right)^{12x}
+ m\frac{\left(1+\frac{r}{1200}\right)^{12x}-1}{r/1200}, & r \ne 0
\end{cases}`;
    const expression = compileLatex(source);
    expect(expression.dependencies).toEqual(['P', 'm', 'r']);
    near(expression.evaluate(1, { P: 10000, m: 500, r: 0 }), 16000);

    const monthly = 1 + 12 / 1200;
    const expected = 10000 * monthly ** 12 + 500 * (monthly ** 12 - 1) / (12 / 1200);
    near(expression.evaluate(1, { P: 10000, m: 500, r: 12 }), expected, 1e-8);
  });

  it('ignores comments and math spacing commands', () => {
    near(compileLatex('2\\,x + 1 % trailing comment').evaluate(3, {}), 7);
    near(compileLatex('\\left( x + 1 \\right)\\quad\\cdot 2').evaluate(2, {}), 6);
  });

  it('rejects unsupported structures and undefined points', () => {
    expect(() => compileLatex('y = \\int_0^x t^2\\,dt')).toThrow(LatexError);
    try {
      compileLatex('y = \\int_0^x t^2\\,dt');
    } catch (error) {
      expect(error).toBeInstanceOf(LatexError);
      expect((error as LatexError).code).toBe('latex-unsupported');
      expect((error as LatexError).offset).toBe(4);
    }
    expect(() => compileLatex('x = 2')).toThrow(/explicit/);
    expect(() => compileLatex('y = \\ln x').evaluate(0, {})).toThrow(LatexError);
    expect(() => compileLatex('y = 1/x').evaluate(0, {})).toThrow(LatexError);
    expect(() => compileLatex('y = \\sqrt{x}').evaluate(-1, {})).toThrow(LatexError);
    expect(() => compileLatex('y = a x').evaluate(1, {})).toThrow(LatexError);
    expect(() => compileLatex('y = a x').evaluate(1, { a: Number.POSITIVE_INFINITY })).toThrow(LatexError);
  });

  it('uses the first matching case branch and reports a miss', () => {
    const source = String.raw`\begin{cases} 1, & x < 0 \\ 2, & x \ge 0 \end{cases}`;
    near(compileLatex(source).evaluate(-1, {}), 1);
    near(compileLatex(source).evaluate(0, {}), 2);
    expect(() => compileLatex(String.raw`\begin{cases} 1, & x > 1 \end{cases}`).evaluate(0, {})).toThrow(LatexError);
  });
});

describe('plot sampling and formula kinds', () => {
  it('samples endpoints and breaks at a discontinuity between samples', () => {
    const expression = compileLatex('y = 1/x');
    const sample = samplePlot(expression, {}, -1, 1, 200);
    expect(sample.endpoint).toBe(1);
    expect(sample.points).toHaveLength(200);
    expect(sample.points.some((point) => point.y === null)).toBe(true);
    expect(sample.points.filter((point) => point.y !== null).length).toBeGreaterThan(0);
  });

  it('finds off-grid asymptotes even with sparse sampling and a constant offset', () => {
    for (const source of ['y = 1/(x - 0.09)', 'y = 1/(x - 0.09) + 1000']) {
      const sample = samplePlot(compileLatex(source), {}, -1, 1, 10);
      expect(sample.points).toHaveLength(10);
      expect(sample.points.some((point) => point.y === null)).toBe(true);
    }
  });

  it('keeps the smooth savings and sine demo curves connected', () => {
    const sine = samplePlot(compileLatex('y = \\sin x'), {}, -5, 5, 10);
    expect(sine.points.every((point) => point.y !== null)).toBe(true);

    const savingsSource = String.raw`y =
\begin{cases}
P + 12mx, & r = 0 \\
P\left(1+\frac{r}{1200}\right)^{12x}
+ m\frac{\left(1+\frac{r}{1200}\right)^{12x}-1}{r/1200}, & r \ne 0
\end{cases}`;
    const savings = samplePlot(compileLatex(savingsSource), { P: 10000, m: 500, r: 5 }, 0, 20, 200);
    expect(savings.points.every((point) => point.y !== null)).toBe(true);
  });

  it('aborts the whole plot when the shared evaluation budget is exhausted', () => {
    const source = 'y = ' + Array.from({ length: 600 }, () => 'x').join(' + ');
    const heavy = compileLatex(source);
    let error: unknown = null;
    try {
      samplePlot(heavy, {}, 0, 1, 2000);
    } catch (cause) {
      error = cause;
    }
    expect(error).toBeInstanceOf(LatexError);
    expect((error as LatexError).code).toBe('latex-budget');
  });

  it('keeps a continuous curve connected and reports an undefined endpoint', () => {
    const smooth = samplePlot(compileLatex('y = x^2'), {}, -2, 2, 50);
    expect(smooth.points.every((point) => point.y !== null)).toBe(true);
    expect(smooth.points[0].y).toBe(4);
    expect(smooth.points.at(-1)?.y).toBe(4);
    expect(smooth.endpoint).toBe(4);

    const undefinedEnd = samplePlot(compileLatex('y = \\ln x'), {}, -1, 0, 20);
    expect(undefinedEnd.endpoint).toBeNull();
    expect(undefinedEnd.points.some((point) => point.y === null)).toBe(true);
  });

  it('rejects invalid ranges and sample counts', () => {
    const expression = compileLatex('y = x');
    expect(() => samplePlot(expression, {}, 1, 0)).toThrow(LatexError);
    expect(() => samplePlot(expression, {}, 0, 1, 1)).toThrow(LatexError);
    expect(() => samplePlot(expression, {}, 0, 1, 2001)).toThrow(LatexError);
  });

  it('classifies explicit, parametric and implicit formulas', () => {
    expect(compilePlotFormula('y = x^2').kind).toBe('explicit');
    const parametric = compilePlotFormula(String.raw`\begin{cases} x = t - \sin t \\ y = 1 - \cos t \end{cases}`);
    expect(parametric.kind).toBe('parametric');
    expect(parametric.yExpression).not.toBeNull();
    expect(parametric.dependencies).toEqual([]);
    const implicit = compilePlotFormula('(x^2 + y^2)^2 = 2a^2(x^2 - y^2)');
    expect(implicit.kind).toBe('implicit');
    expect(implicit.dependencies).toEqual(['a']);
  });

  it('samples a cycloid parametrically', () => {
    const formula = compilePlotFormula(String.raw`\begin{cases} x = t - \sin t \\ y = 1 - \cos t \end{cases}`);
    const sample = sampleParametric(formula.expression, formula.yExpression!, {}, 0, 2 * Math.PI, 101);
    expect(sample.points).toHaveLength(101);
    near(sample.points[0].x, 0);
    near(sample.points[0].y!, 0);
    const middle = sample.points[50];
    near(middle.x, Math.PI);
    near(middle.y!, 2);
    expect(sample.points.every((point) => point.y !== null)).toBe(true);
    near(sample.endpoint!, 0);
  });

  it('traces a lemniscate implicitly', () => {
    const formula = compilePlotFormula('(x^2 + y^2)^2 = 2a^2(x^2 - y^2)');
    const segments = sampleImplicit(formula.expression, { a: 1 }, -1.6, 1.6, -1.6, 1.6, 100);
    const points = segments.flat();
    expect(segments.length).toBeGreaterThan(0);
    expect(points.length).toBeGreaterThan(100);
    const maxX = Math.max(...points.map((point) => Math.abs(point.x)));
    expect(maxX).toBeGreaterThan(1.3);
    expect(maxX).toBeLessThan(1.5);
    const maxY = Math.max(...points.map((point) => Math.abs(point.y)));
    expect(maxY).toBeGreaterThan(0.3);
    expect(maxY).toBeLessThan(0.6);
  });

  it('keeps implicit and parametric sampling inside a shared budget', () => {
    const parametric = compilePlotFormula(String.raw`\begin{cases} x = \sin t \\ y = \cos t \end{cases}`);
    const shared = { steps: 0, limit: 2_000_000 };
    const sample = sampleParametric(parametric.expression, parametric.yExpression!, {}, 0, 1, 50, shared);
    expect(sample.points).toHaveLength(50);
    expect(shared.steps).toBeGreaterThan(0);

    const implicit = compilePlotFormula('x^2 + y^2 = 1');
    const exhausted = { steps: 2_000_000, limit: 2_000_000 };
    expect(() => sampleImplicit(implicit.expression, {}, -1, 1, -1, 1, 20, exhausted)).toThrow(LatexError);
  });
});

describe('space-padded dollar math and backslash LaTeX delimiters', () => {
  it.each(['$ x $', '$x $', '$ x$', '$\tx + y\t$', '$ \\frac{a}{b} $', '$2 sin x$', '$2 sin x $'])(
    'parses and renders inline math while preserving source whitespace: %s',
    (source) => {
      const result = compileLocal(source);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.diagnostics).toEqual([]);
      const [math] = formulas(result.document.nodes);
      expect(math).toMatchObject({ type: 'inlineMath', value: source.slice(1, -1), range: { start: 0, end: source.length } });
      const runtime = createLocalRuntime(result.document);
      try {
        const html = renderToStaticMarkup(<LocalDocumentView document={result.document} runtime={runtime} />);
        expect(html).toContain('katex-html');
        expect(html).not.toContain('katex-display');
        expect(html).toContain('application/x-tex');
      } finally { runtime.dispose(); }
    },
  );

  it('retains diagnostic offsets after leading whitespace and emoji', () => {
    const source = '😀 $  x+\\unknown  $';
    const issue = compileLocal(source).diagnostics.find((d) => d.code === 'local.math.display');
    expect(issue).toBeDefined();
    expect(source.slice(issue!.range.start, issue!.range.end)).toBe('\\unknown');
  });

  it.each(['$ $', '$\t $', '$ x\ny $', '$ x\r\ny $', '价格 $5 and $10', '价格 $5 $10'])(
    'keeps empty, multiline and currency text literal: %s',
    (source) => {
      const result = parseLocal(source);
      expect(result.diagnostics).toEqual([]);
      expect(formulas(result.nodes)).toEqual([]);
    },
  );

  it('supports adjacent padded formulas inside formatting and leaves code literal', () => {
    const result = parseLocal('**$ x $** and $ y $ and `$ z $`');
    expect(result.diagnostics).toEqual([]);
    expect(formulas(result.nodes).map((n) => n.value)).toEqual([' x ', ' y ']);
  });

  it.each(['价格 $5、$10，函数 $ x^2 $', 'Costs $5 and $10, then $ x^2 $'])(
    'keeps prices separate from later padded math: %s',
    (source) => {
      const result = parseLocal(source);
      expect(result.diagnostics).toEqual([]);
      expect(formulas(result.nodes).map((n) => n.value)).toEqual([' x^2 ']);
    },
  );

  it.each([
    String.raw`\[ I=\int P(x)\sin^n x\,dx \quad\text{或}\quad I=\int P(x)\cos^n x\,dx \]`,
    String.raw`\\[ I=\int P(x)\sin^n x\\,dx \quad\text{或}\quad I=\int P(x)\cos^n x\\,dx \\]`,
    '\\\\[\r\nI=\\int P(x)\\sin^n x\\,dx\r\n\\\\]',
  ])('renders pasted integral display wrappers: %s', (source) => {
    const result = compileLocal(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics).toEqual([]);
    const math = formulas(result.document.nodes);
    expect(math).toHaveLength(1);
    expect(math[0]).toMatchObject({ type: 'math', range: { start: 0, end: source.length } });
    const runtime = createLocalRuntime(result.document);
    try {
      const html = renderToStaticMarkup(<LocalDocumentView document={result.document} runtime={runtime} />);
      expect(html).toContain('katex-display');
      expect(html).toContain('∫');
    } finally { runtime.dispose(); }
  });

  it('retains diagnostic offsets and shields pasted wrappers in code and links', () => {
    const source = String.raw`😀 \\[ a+\unknown \\]`;
    const issue = compileLocal(source).diagnostics.find((d) => d.code === 'local.math.display')!;
    expect(source.slice(issue.range.start, issue.range.end)).toBe(String.raw`\unknown`);
    const literal = parseLocal('`\\\\[ x \\\\]`\n\n```tex\n\\\\[ x \\\\]\n```\n\n[Link](docs/\\\\[part)');
    expect(literal.diagnostics).toEqual([]);
    expect(formulas(literal.nodes)).toEqual([]);
  });

  it('parses inline and display delimiters without rewriting original source ranges', () => {
    const source = String.raw`前文 \(\frac{a}{b}\) 后文。

\[
x^2 + y^2
\]`;
    const result = compileLocal(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics).toEqual([]);
    const math = formulas(result.document.nodes);
    expect(math.map((n) => n.type)).toEqual(['inlineMath', 'math']);
    expect(math.map((n) => n.value?.trim())).toEqual([String.raw`\frac{a}{b}`, 'x^2 + y^2']);
    expect(source.slice(math[0].range.start, math[0].range.end)).toBe(String.raw`\(\frac{a}{b}\)`);
    expect(source.slice(math[1].range.start, math[1].range.end)).toBe('\\[\nx^2 + y^2\n\\]');
    const runtime = createLocalRuntime(result.document);
    try {
      const markup = renderToStaticMarkup(<LocalDocumentView document={result.document} runtime={runtime} />);
      expect(markup.match(/<math\b/g) ?? []).toHaveLength(2);
      expect(markup).toContain('<mfrac>');
      expect(markup).toContain('local-math-inline');
      expect(markup).toContain('katex-html');
      expect(markup).toContain('display="block"');
    } finally { runtime.dispose(); }
  });

  it('works inside Markdown, HTML and Rhemlet containers alongside dollar math', () => {
    const source = String.raw`<card>
**Inline \(a+b\)** and $c$.

<div align="center">\[d^2\]</div>

$$e^2$$
</card>`;
    const result = compileLocal(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics).toEqual([]);
    expect(formulas(result.document.nodes).map((n) => n.value)).toEqual(['a+b', 'c', 'd^2', 'e^2']);
  });

  it('shields code, escaped delimiters, comments and literal HTML code', () => {
    const source = [
      String.raw`\\(literal\\)`,
      '`\\(code\\)`',
      '```tex\n\\[fenced\\]\n```',
      '<!-- \\(comment\\) -->',
      '<pre>\\[pre\\]</pre>',
      String.raw`\\[escaped\\]`,
    ].join('\n\n');
    const result = parseLocal(source);
    expect(result.diagnostics).toEqual([]);
    expect(formulas(result.nodes)).toEqual([]);
  });

  it('keeps escaped closing markers inside the formula body', () => {
    const source = String.raw`\(a \\) + b\)`;
    const result = parseLocal(source);
    expect(result.diagnostics).toEqual([]);
    expect(formulas(result.nodes).map((n) => n.value)).toEqual([String.raw`a \\) + b`]);
  });

  it('keeps escaped brackets in Markdown destinations literal', () => {
    const source = String.raw`[Link](https://example.com/\(part\))

![Image](images/\[photo.png)

<card>
[Nested](docs/\(intro\))
</card>

<div>
[HTML nested](docs/\(html\))
</div>`;
    const result = parseLocal(source);
    expect(result.diagnostics).toEqual([]);
    expect(formulas(result.nodes)).toEqual([]);
    expect(flatten(result.nodes).filter((n) => n.type === 'link' || n.type === 'image').map((n) => n.url))
      .toEqual(['https://example.com/(part)', 'images/[photo.png', 'docs/(intro)', 'docs/(html)']);
  });

  it.each([String.raw`\(unclosed`, String.raw`\[unclosed`])('reports an unclosed opener: %s', (source) => {
    expect(compileLocal(source).diagnostics.some((d) => d.code === 'local.math.unclosed')).toBe(true);
  });

  it.each([['\\(', '\\)'], ['\\[', '\\]']])('locates display diagnostics after %s', (open, close) => {
    const source = `😀 before ${open}a+\\unknown{x}${close}`;
    const issue = compileLocal(source).diagnostics.find((d) => d.code === 'local.math.display');
    expect(issue).toBeDefined();
    expect(source.slice(issue!.range.start, issue!.range.end)).toBe('\\unknown');
  });

  it('preserves the display source-length budget', () => {
    const result = compileLocal('\\[' + 'x'.repeat(50_001) + '\\]');
    expect(result.diagnostics.some((d) => d.code === 'local.budget.math')).toBe(true);
  });

  it('keeps plot restricted to dollar display blocks', () => {
    expect(compileLocal('<plot min="0" max="1">\\[y=x\\]</plot>').ok).toBe(false);
    expect(compileLocal('<plot min="0" max="1">$$y=x$$</plot>').ok).toBe(true);
  });

  it('supports inline formulas in link labels and retains CRLF offsets', () => {
    const source = '[Math \\(x^2\\)](https://example.com)\r\n\r\n\\[\r\na+\\unknown\r\n\\]';
    const result = compileLocal(source);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(formulas(result.document.nodes).map((n) => n.type)).toEqual(['inlineMath', 'math']);
    const issue = result.diagnostics.find((d) => d.code === 'local.math.display')!;
    expect(source.slice(issue.range.start, issue.range.end)).toBe('\\unknown');
    expect(issue.line).toBe(4);
  });

  it('keeps LaTeX active with author CSS enabled', () => {
    const source = '<p>\\(x\\)</p>\n\n\\[y\\]';
    const result = compileLocal(source, { enableCss: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.document.html).toBeUndefined();
    expect(formulas(result.document.nodes).map((node) => node.type)).toEqual(['inlineMath', 'math']);
  });
});

describe('math display inspection and safety', () => {
  it('accepts display math that KaTeX supports but cannot compute', () => {
    for (const source of [
      String.raw`y = \int_0^x t^2\,dt`,
      String.raw`\Gamma=\oint_{\partial S}\mathbf{v}\times d\mathbf{l}=\iint_S\omega\,dA`,
      String.raw`\sum_{i=1}^{n} i`,
      String.raw`\frac{a}{b} + \sqrt[3]{x}`,
      String.raw`\begin{cases} 1, & x < 0 \\ 0, & \text{otherwise} \end{cases}`,
      String.raw`\begin{matrix} 1 & 2 \\ 3 & 4 \end{matrix}`,
      String.raw`\overset{!}{=}\quad\displaystyle\sum\limits_{n=1}^N n`,
      String.raw`\overset{!}{=}\quad\underset{x}{y}`,
      String.raw`\operatorname{E}[X]`,
      String.raw`\left( x + 1 \right)\quad\cdot 2`,
    ]) {
      expect(inspectLocalMathDisplay(source), source).toEqual([]);
    }
  });

  it('typesets with KaTeX HTML, hidden MathML and a source annotation', () => {
    const result = renderLocalMathDisplay(String.raw`\frac{a}{b}`, true);
    expect(result.issues).toEqual([]);
    expect(result.html).toContain('katex-html');
    expect(result.html).toContain('katex-mathml');
    expect(result.html).toContain('display="block"');
    expect(result.html).toContain('<mfrac>');
    expect(result.html).toContain('encoding="application/x-tex"');
    expect(result.html).toContain('application/x-tex');
  });

  it('selects inline or display mode for the renderer', () => {
    const inline = renderLocalMathDisplay('x', false);
    const block = renderLocalMathDisplay('x', true);
    expect(inline.html).not.toContain('katex-display');
    expect(block.html).toContain('katex-display');
  });

  it('reports unsupported commands with a source range into the formula body', () => {
    const source = String.raw`a\href{https://example.com}{x}`;
    const [issue, ...rest] = inspectLocalMathDisplay(source);
    expect(rest).toEqual([]);
    expect(issue).toMatchObject({
      reason: 'unsupported-command',
      start: 1,
      end: 6,
      code: MATH_DISPLAY_DIAGNOSTIC_CODE,
      messageKey: MATH_DISPLAY_MESSAGE_KEYS['unsupported-command'],
      params: { name: 'href' },
    });
    expect(source.slice(issue.start, issue.end)).toBe(String.raw`\href`);
    expect(issue.message).toContain(String.raw`\href`);
    expect(renderLocalMathDisplay(source, true).html).toBeNull();
  });

  it('rejects author macro definitions and global state', () => {
    const cases: Array<[string, string]> = [
      [String.raw`\def\x{1}\x`, 'def'],
      [String.raw`\newcommand{\x}{1}`, 'newcommand'],
      [String.raw`\renewcommand{\x}{1}`, 'renewcommand'],
      [String.raw`\futurelet\x\y`, 'futurelet'],
      [String.raw`\let\x\y`, 'let'],
    ];
    for (const [source, name] of cases) {
      const issues = inspectLocalMathDisplay(source);
      expect(issues[0], source).toMatchObject({
        reason: 'unsupported-command',
        messageKey: MATH_DISPLAY_MESSAGE_KEYS['unsupported-command'],
        params: { name },
      });
      expect(renderLocalMathDisplay(source, true).html, source).toBeNull();
    }
    const global = inspectLocalMathDisplay(String.raw`\global\def\x{1}`);
    expect(global.map((issue) => issue.params?.name)).toContain('global');
  });

  it.each([
    [String.raw`\url{https://example.com}`, 'url'],
    [String.raw`\includegraphics{file.png}`, 'includegraphics'],
    [String.raw`\htmlClass{klass}{x}`, 'htmlClass'],
    [String.raw`\input{file.tex}`, 'input'],
  ])('falls back for forbidden display command %s', (source, name) => {
    const result = renderLocalMathDisplay(source, true);
    expect(result.html).toBeNull();
    expect(result.issues[0]).toMatchObject({ reason: 'unsupported-command', params: { name } });
  });

  it('reports forbidden commands inside text groups too', () => {
    const [issue] = inspectLocalMathDisplay(String.raw`\text{\href{x}{y}}`);
    expect(issue).toMatchObject({ reason: 'unsupported-command', params: { name: 'href' } });
    expect(inspectLocalMathDisplay(String.raw`\text{\textbf{bold}}`)).toEqual([]);
  });

  it('reports unknown commands at the command itself', () => {
    const source = String.raw`x+\notARealMathCommand{y}`;
    const [issue] = inspectLocalMathDisplay(source);
    expect(issue).toMatchObject({
      reason: 'unsupported-command',
      params: { name: 'notARealMathCommand' },
    });
    expect(source.slice(issue.start, issue.end)).toBe(String.raw`\notARealMathCommand`);
    expect(renderLocalMathDisplay(source, true).html).toBeNull();
  });

  it('accepts KaTeX environments and reports unknown environments', () => {
    expect(inspectLocalMathDisplay(String.raw`\begin{matrix}1&2\\3&4\end{matrix}`)).toEqual([]);

    const source = String.raw`\begin{nosuchenv}x\end{nosuchenv}`;
    const [issue] = inspectLocalMathDisplay(source);
    expect(issue).toMatchObject({
      reason: 'unsupported-environment',
      messageKey: MATH_DISPLAY_MESSAGE_KEYS['unsupported-environment'],
      params: { name: 'nosuchenv' },
    });
    expect(source.slice(issue.start, issue.end)).toBe(String.raw`\begin{nosuchenv}`);
  });

  it('reports malformed environments and stray end commands as syntax issues', () => {
    const unclosed = inspectLocalMathDisplay(String.raw`\begin{cases 1 & x`);
    expect(unclosed[0]).toMatchObject({
      reason: 'syntax',
      messageKey: MATH_DISPLAY_MESSAGE_KEYS['environment-unclosed'],
      params: { name: 'cases 1 & x' },
    });
    expect(unclosed[0].start).toBe(0);

    const missing = inspectLocalMathDisplay(String.raw`\begin x`);
    expect(missing[0]).toMatchObject({
      reason: 'syntax',
      messageKey: MATH_DISPLAY_MESSAGE_KEYS['environment-missing-name'],
    });

    const stray = inspectLocalMathDisplay(String.raw`x \end{y}`);
    expect(stray).toHaveLength(1);
    expect(stray[0]).toMatchObject({
      reason: 'syntax',
      messageKey: MATH_DISPLAY_MESSAGE_KEYS['stray-end'],
    });
    expect(String.raw`x \end{y}`.slice(stray[0].start, stray[0].end)).toBe(String.raw`\end{y}`);

    const mismatch = inspectLocalMathDisplay(String.raw`\begin{bmatrix}1\end{pmatrix}`);
    expect(mismatch[0]?.reason).toBe('syntax');
  });

  it('reports budget fallbacks for source length, token count and nesting depth', () => {
    const tooLong = inspectLocalMathDisplay('x'.repeat(MAX_LOCAL_MATH_DISPLAY_SOURCE + 1));
    expect(tooLong).toHaveLength(1);
    expect(tooLong[0]).toMatchObject({
      reason: 'budget',
      params: { limit: MAX_LOCAL_MATH_DISPLAY_SOURCE, kind: 'source' },
    });
    expect(tooLong[0].start).toBe(0);

    const tooManyTokens = inspectLocalMathDisplay('1 '.repeat(MAX_LOCAL_MATH_DISPLAY_TOKENS + 1));
    expect(tooManyTokens).toHaveLength(1);
    expect(tooManyTokens[0]).toMatchObject({
      reason: 'budget',
      params: { limit: MAX_LOCAL_MATH_DISPLAY_TOKENS, kind: 'tokens' },
    });

    const braces = '\\sqrt{'.repeat(MAX_LOCAL_MATH_DISPLAY_DEPTH + 50);
    const tooDeep = inspectLocalMathDisplay(`${braces}x${'}'.repeat(MAX_LOCAL_MATH_DISPLAY_DEPTH + 50)}`);
    expect(tooDeep).toHaveLength(1);
    expect(tooDeep[0]).toMatchObject({
      reason: 'budget',
      params: { limit: MAX_LOCAL_MATH_DISPLAY_DEPTH, kind: 'depth' },
    });

    const prefix = String.raw`\sqrt`.repeat(MAX_LOCAL_MATH_DISPLAY_DEPTH + 20);
    const tooManyPrefixCommands = inspectLocalMathDisplay(`${prefix}x`);
    expect(tooManyPrefixCommands).toHaveLength(1);
    expect(tooManyPrefixCommands[0]).toMatchObject({
      reason: 'budget',
      params: { limit: MAX_LOCAL_MATH_DISPLAY_DEPTH, kind: 'depth' },
    });
  });

  it('does not count escaped braces or comments toward the nesting budget', () => {
    const comment = `% ${'{'.repeat(MAX_LOCAL_MATH_DISPLAY_DEPTH + 10)}\nx`;
    expect(inspectLocalMathDisplay(comment)).toEqual([]);
    const escaped = `${String.raw`\{`.repeat(MAX_LOCAL_MATH_DISPLAY_DEPTH + 10)}x`;
    expect(inspectLocalMathDisplay(escaped)).toEqual([]);
  });

  it('bounds nested environments and left/right groups before typesetting', () => {
    const depth = MAX_LOCAL_MATH_DISPLAY_DEPTH + 1;
    for (const source of [
      `${String.raw`\begin{matrix}`.repeat(depth)}x${String.raw`\end{matrix}`.repeat(depth)}`,
      `${String.raw`\left(`.repeat(depth)}x${String.raw`\right)`.repeat(depth)}`,
    ]) {
      const result = renderLocalMathDisplay(source, true);
      expect(result.html).toBeNull();
      expect(result.issues[0]).toMatchObject({ reason: 'budget', params: { kind: 'depth' } });
    }
  });

  it('bounds literal fallback text and rendered view output', () => {
    const long = 'x'.repeat(MAX_LOCAL_MATH_DISPLAY_FALLBACK + 1);
    expect(boundedLocalMathLiteral(long)).toBe(`${'x'.repeat(MAX_LOCAL_MATH_DISPLAY_FALLBACK)}…`);
    expect(boundedLocalMathLiteral('x')).toBe('x');

    const html = renderToStaticMarkup(createElement(LatexView, { source: 'x'.repeat(50_001) }));
    expect(html).toContain('local-math-fallback');
    expect(html.length).toBeLessThan(50_000);
  });

  it('uses the actual display mode for tags', () => {
    expect(inspectLocalMathDisplay(String.raw`x\tag{A}`)).toEqual([]);
    const inline = inspectLocalMathDisplay(String.raw`x\tag{A}`, false);
    expect(inline).toHaveLength(1);
    expect(inline[0].reason).toBe('syntax');
  });

  it('never throws when rendering fails', () => {
    for (const source of [
      String.raw`\begin{cases}`,
      String.raw`\begin{nosuchenv}`,
      String.raw`\notARealMathCommand`,
      String.raw`\href{x}{y}`,
      'x'.repeat(MAX_LOCAL_MATH_DISPLAY_SOURCE + 1),
      `${String.raw`\sqrt`.repeat(MAX_LOCAL_MATH_DISPLAY_DEPTH + 20)}x`,
    ]) {
      expect(() => renderLocalMathDisplay(source, true), source).not.toThrow();
      const result = renderLocalMathDisplay(source, true);
      expect(result.html, source).toBeNull();
      expect(result.issues.length, source).toBeGreaterThan(0);
    }
  });

  it('renders KaTeX HTML in the React view and keeps fallback text inert', () => {
    const rendered = renderToStaticMarkup(createElement(LatexView, { source: String.raw`\frac{a}{b}`, display: true }));
    expect(rendered).toContain('local-math-block');
    expect(rendered).toContain('katex-html');
    expect(rendered).toContain('katex-mathml');
    expect(rendered).not.toContain('local-math-fallback');

    const unsafe = String.raw`a\href{https://example.com}{<script>alert(1)</script>}`;
    const fallback = renderToStaticMarkup(createElement(LatexView, { source: unsafe, display: true }));
    expect(fallback).toContain('local-math-fallback');
    expect(fallback).toContain(String.raw`\href`);
    expect(fallback).not.toContain('href=');
    expect(fallback).not.toContain('<script>');
  });
});

describe('expanded display LaTeX and mhchem', () => {
  it('typesets the circulation formula with integrals and bold vectors', () => {
    const source = String.raw`\Gamma=\oint_{\partial S}\mathbf{v}\times d\mathbf{l}=\iint_S\omega\,dA`;
    const html = renderDisplayHtml(source);
    expect(html).toContain('katex-html');
    expect(html).toContain('katex-mathml');
    expect(html).toContain('∮');
    expect(html).toContain('∬');
    expect(html).toContain(source);
  });

  it('uses MathML structures for fractions, roots and text', () => {
    expect(renderDisplayHtml(String.raw`\frac{a}{b}`)).toContain('<mfrac>');
    expect(renderDisplayHtml(String.raw`\sqrt[3]{x}`)).toContain('<mroot>');
    expect(renderDisplayHtml(String.raw`\text{otherwise}`)).toContain('otherwise');
  });

  it('keeps double-struck, script and fraktur font variants in MathML', () => {
    const html = renderDisplayHtml(String.raw`\mathbb{R}\mathcal{F}\mathfrak{g}`);
    expect(html).toContain('mathvariant="double-struck"');
    expect(html).toContain('mathvariant="script"');
    expect(html).toContain('mathvariant="fraktur"');
  });

  it.each([
    String.raw`\begin{matrix}1&2\\3&4\end{matrix}`,
    String.raw`\begin{pmatrix}1&2\\3&4\end{pmatrix}`,
    String.raw`\begin{bmatrix}1&2\\3&4\end{bmatrix}`,
    String.raw`\begin{cases}1,&x<0\\0,&\text{otherwise}\end{cases}`,
    String.raw`\begin{aligned}a&=b\\c&=d\end{aligned}`,
    String.raw`\begin{align}a&=b\\c&=d\end{align}`,
  ])('renders %s as a KaTeX table', (source) => {
    expect(renderDisplayHtml(source)).toContain('<mtable');
  });

  it('keeps nested environments inside their own cells', () => {
    const html = renderDisplayHtml(String.raw`\begin{aligned}A&=\begin{pmatrix}1&2\\3&4\end{pmatrix}\\B&=0\end{aligned}`);
    expect(html.match(/<mtable/g)?.length).toBe(2);
  });

  it('renders displayed equation numbers', () => {
    const html = renderDisplayHtml(String.raw`x\tag{1}`);
    expect(html).toContain('katex-display');
    expect(html).toContain('katex-tag');
    expect(html).toContain('<mtable');
    expect(inspectLocalMathDisplay(String.raw`x\tag{1}`, false)[0]?.reason).toBe('syntax');
  });

  it('compiles expanded formulas without display warnings', () => {
    const result = compileLocal(
      String.raw`$$\begin{aligned}\mathbb{R}&\implies\boxed{x}\\a&=\binom{n}{k}\end{aligned}$$`,
    );
    expect(result.diagnostics.filter((diagnostic) => diagnostic.code === 'local.math.display')).toEqual([]);
  });

  it.each([
    'H2O', '2 H2 + O2 -> 2 H2O', 'SO4^2-', 'NH4+',
    '^{14}_{6}C', 'Ca(OH)2', 'CuSO4 * 5 H2O', 'H2O(l)',
    'A <=> B', 'A ->[heat] B', 'A <=>[above][below] B',
    'H-C#C-H', 'Na+ + Cl- -> NaCl',
  ])('typesets chemical notation: %s', (formula) => {
    expect(renderDisplayHtml(`\\ce{${formula}}`)).toContain('katex-html');
  });

  it('renders subscripts, superscripts and reaction arrows', () => {
    const html = renderDisplayHtml(String.raw`\ce{2 H2 + O2 -> 2 H2O + SO4^2-}`);
    expect(html).toContain('<msub>');
    expect(html).toContain('→');
  });

  it('renders isotope numbers as scripts', () => {
    const html = renderDisplayHtml(String.raw`\ce{^{14}_{6}C}`);
    expect(html).toContain('14');
    expect(html).toContain('6');
    expect(html).toContain('C');
  });

  it('escapes chemical text and never injects HTML', () => {
    const source = String.raw`\ce{\text{<img src=x onerror=alert(1)>}}`;
    const html = renderDisplayHtml(source);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;img');
  });

  it('reports unsafe commands inside chemistry as unsupported', () => {
    const [issue] = inspectLocalMathDisplay(String.raw`\ce{\href{https://example.com}{x}}`);
    expect(issue).toMatchObject({ reason: 'unsupported-command', params: { name: 'href' } });
    expect(renderLocalMathDisplay(String.raw`\ce{\href{https://example.com}{x}}`, true).html).toBeNull();
  });

  it('bounds nested and malformed chemical input without throwing', () => {
    for (const source of [
      String.raw`\ce{H2O`,
      `\\ce{${'\\ce{'.repeat(150)}H${'}'.repeat(150)}}`,
    ]) {
      expect(() => renderLocalMathDisplay(source, true), source).not.toThrow();
      const result = renderLocalMathDisplay(source, true);
      expect(result.html, source).toBeNull();
      expect(result.issues.length, source).toBeGreaterThan(0);
    }
  });
});

describe('KaTeX view and document integration', () => {
  it('renders visual HTML and accessible MathML with a source annotation', () => {
    const html = renderToStaticMarkup(createElement(LatexView, { source: '\\frac{a}{b}', display: true }));
    expect(html).toContain('<math');
    expect(html).toContain('katex-html');
    expect(html).toContain('katex-mathml');
    expect(html).toContain('display="block"');
    expect(html).toContain('<mfrac>');
    expect(html).toContain('annotation');
    expect(html).toContain('application/x-tex');
  });

  it('renders cases and unknown commands without executing HTML', () => {
    const cases = renderToStaticMarkup(createElement(LatexView, {
      source: '\\begin{cases} 1, & x < 0 \\\\ 0, & \\text{otherwise} \\end{cases}',
      display: true,
    }));
    expect(cases).toContain('katex-display');
    expect(cases).toContain('<mtable');
    expect(cases).toContain('otherwise');
    expect(cases).not.toContain('local-math-fallback');

    const unsafe = renderToStaticMarkup(createElement(LatexView, {
      source: '\\href{javascript:alert(1)}{x}<script>alert(1)</script>',
    }));
    expect(unsafe).toContain('\\href');
    expect(unsafe).not.toContain('href=');
    expect(unsafe).not.toContain('<script>');
  });

  it('typesets the circulation formula with visible HTML and accessible source MathML', () => {
    const formula = String.raw`\Gamma=\oint_{\partial S}\mathbf{v}\times d\mathbf{l}=\iint_S\omega\,dA`;
    const source = `$$${formula}$$`;
    expect(compileLocal(source).diagnostics).toEqual([]);
    const html = renderToStaticMarkup(createElement(LocalReactiveDocument, { source }));
    expect(html).toContain('katex-html');
    expect(html).toContain('katex-mathml');
    expect(html).toContain('encoding="application/x-tex"');
    expect(html).toContain(formula);
  });

  it('accepts KaTeX environments and style commands during compilation', () => {
    const source = String.raw`$$\begin{matrix}1&2\\3&4\end{matrix}\quad\displaystyle\sum\limits_{n=1}^N n$$`;
    expect(compileLocal(source).diagnostics).toEqual([]);
    expect(renderToStaticMarkup(createElement(LocalReactiveDocument, { source }))).toContain('katex-html');
  });

  it('uses the actual display mode when diagnosing tags and rendering fallback', () => {
    const formula = String.raw`x\tag{A}`;
    const inline = `$${formula}$`;
    const display = `$$${formula}$$`;
    expect(compileLocal(inline).diagnostics).toContainEqual(expect.objectContaining({ code: 'local.math.display' }));
    expect(compileLocal(display).diagnostics).toEqual([]);
    expect(renderToStaticMarkup(createElement(LocalReactiveDocument, { source: inline }))).toContain('local-math-fallback');
    expect(renderToStaticMarkup(createElement(LocalReactiveDocument, { source: display }))).toContain('katex-display');
  });

  it('keeps formula warnings at the original command after emoji and whitespace', () => {
    const source = String.raw`😀 Formula \(  x+\notARealMathCommand{y}\)`;
    const [issue] = compileLocal(source).diagnostics;
    expect(issue.code).toBe('local.math.display');
    expect(source.slice(issue.range.start, issue.range.end)).toBe(String.raw`\notARealMathCommand`);
  });

  it('keeps plotting evaluation independent of typesetting', () => {
    const plot = compileLocal(String.raw`<slider bind="a" label="A" initial="2" min="1" max="4">

<plot min="-1" max="1">$$y=a\sin x+\frac{x^2}{10}$$</plot>`);
    expect(plot.ok).toBe(true);
    expect(plot.diagnostics).toEqual([]);
    const equation = compileLatex(String.raw`y=a\sin x+\frac{x^2}{10}`);
    expect(equation.evaluate(1, { a: 2 })).toBeCloseTo(2 * Math.sin(1) + 0.1);
    expect(equation.evaluate(1, { a: 3 })).toBeCloseTo(3 * Math.sin(1) + 0.1);
  });
});

describe('math display diagnostics contract and shared LRU cache', () => {
  it('registers the code and every message key in English and Chinese', () => {
    expect(isLocalDiagnosticCode(MATH_DISPLAY_DIAGNOSTIC_CODE)).toBe(true);
    for (const key of Object.values(MATH_DISPLAY_MESSAGE_KEYS)) {
      const en = localDiagnosticTemplate(key, 'en');
      const zh = localDiagnosticTemplate(key, 'zh');
      expect(en, key).toBeTypeOf('string');
      expect(zh, key).toBeTypeOf('string');
      expect(en!.length).toBeGreaterThan(0);
      expect(zh).toMatch(/[㐀-鿿]/);
    }
  });

  it('keeps the backslash visible when rendering the command name', () => {
    const [issue] = inspectLocalMathDisplay(String.raw`\href{x}{y}`);
    expect(renderLocalDiagnostic(issue.messageKey, 'en', issue.params)).toContain(String.raw`\href`);
    expect(renderLocalDiagnostic(issue.messageKey, 'zh', issue.params)).toContain('href');
  });

  it('shares cached results between inspectLocalMathDisplay, renderLocalMathDisplay and LatexView', () => {
    const spy = vi.spyOn(katex, 'renderToString');
    try {
      const source = String.raw`\text{cache-share}_{1} = \frac{a}{b}`;
      expect(inspectLocalMathDisplay(source, true)).toEqual([]);
      expect(spy).toHaveBeenCalledTimes(1);

      const rendered = renderLocalMathDisplay(source, true);
      expect(rendered.issues).toEqual([]);
      expect(rendered.html).toContain('katex-display');
      expect(spy).toHaveBeenCalledTimes(1);

      const ssr = renderToStaticMarkup(createElement(LatexView, { source, display: true }));
      expect(ssr).toContain('katex-html');
      expect(spy).toHaveBeenCalledTimes(1);

      const inline = renderLocalMathDisplay(source, false);
      expect(inline.html).not.toContain('katex-display');
      expect(spy).toHaveBeenCalledTimes(2);

      expect(renderLocalMathDisplay(source, false).html).toBe(inline.html);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('warms the cache during compileLocal so rendering does not re-run KaTeX', () => {
    const spy = vi.spyOn(katex, 'renderToString');
    try {
      const blockSource = String.raw`\text{compile-warm}_{b} = \sqrt{2}`;
      const inlineSource = String.raw`\text{compile-warm}_{i} = x^2`;
      const result = compileLocal(`$${inlineSource}$\n\n$$${blockSource}$$`);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('Expected compileLocal to succeed');
      const callsAfterCompile = spy.mock.calls.length;
      expect(callsAfterCompile).toBe(2);

      const inlineNode = result.document.nodes.flatMap((node) => node.children ?? [node]).find((node) => node.type === 'inlineMath');
      const blockNode = result.document.nodes.find((node) => node.type === 'math');
      expect(inlineNode?.value).toBe(inlineSource);
      expect(blockNode?.value).toBe(blockSource);

      expect(renderToStaticMarkup(createElement(LatexView, { source: inlineNode!.value ?? '', display: false }))).toContain('katex-html');
      expect(renderToStaticMarkup(createElement(LatexView, { source: blockNode!.value ?? '', display: true }))).toContain('katex-display');
      expect(spy).toHaveBeenCalledTimes(callsAfterCompile);
    } finally {
      spy.mockRestore();
    }
  });

  it('isolates cached entries from caller mutations on both miss and hit', () => {
    const spy = vi.spyOn(katex, 'renderToString');
    try {
      const invalid = String.raw`\notARealCacheMutationCommand{z}`;
      const first = renderLocalMathDisplay(invalid, true);
      expect(first.html).toBeNull();
      expect(first.issues).toHaveLength(1);
      const originalMessage = first.issues[0].message;
      const originalName = first.issues[0].params?.name;

      first.html = 'corrupted';
      first.issues[0].message = 'mutated';
      if (first.issues[0].params) (first.issues[0].params as Record<string, unknown>).name = 'mutated-name';
      first.issues.push({ ...first.issues[0] });

      const second = renderLocalMathDisplay(invalid, true);
      expect(second.html).toBeNull();
      expect(second.issues).toHaveLength(1);
      expect(second.issues[0].message).toBe(originalMessage);
      expect(second.issues[0].params?.name).toBe(originalName);

      second.issues[0].message = 'mutated-again';
      const third = inspectLocalMathDisplay(invalid, true);
      expect(third).toHaveLength(1);
      expect(third[0].message).toBe(originalMessage);
      expect(third[0].params?.name).toBe(originalName);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('evicts the least-recently-used entry once the entry cap is exceeded', () => {
    const spy = vi.spyOn(katex, 'renderToString');
    try {
      const prefix = String.raw`\text{lru}_`;
      for (let i = 0; i < MAX_LOCAL_MATH_DISPLAY_CACHE_ENTRIES; i += 1) {
        renderLocalMathDisplay(`${prefix}${i}`, false);
      }
      const afterFill = spy.mock.calls.length;
      expect(afterFill).toBe(MAX_LOCAL_MATH_DISPLAY_CACHE_ENTRIES);

      renderLocalMathDisplay(`${prefix}0`, false);
      expect(spy).toHaveBeenCalledTimes(afterFill);

      renderLocalMathDisplay(`${prefix}new`, false);
      expect(spy).toHaveBeenCalledTimes(afterFill + 1);

      renderLocalMathDisplay(`${prefix}0`, false);
      expect(spy).toHaveBeenCalledTimes(afterFill + 1);

      renderLocalMathDisplay(`${prefix}1`, false);
      expect(spy).toHaveBeenCalledTimes(afterFill + 2);
    } finally {
      spy.mockRestore();
    }
  });

  it('freezes compiled LaTeX dependencies and evicts least-recently-used entries', () => {
    const expr = compileLatex('y = a x + b');
    expect(Object.isFrozen(expr)).toBe(true);
    expect(Object.isFrozen(expr.dependencies)).toBe(true);
    expect(() => { expr.dependencies.push('injected'); }).toThrow(TypeError);

    const first = compileLatex('y = x + 10000');
    const second = compileLatex('y = x + 10001');
    for (let i = 2; i < 512; i += 1) {
      compileLatex(`y = x + ${10000 + i}`);
    }
    // Touch first so second becomes least-recently-used.
    expect(compileLatex('y = x + 10000')).toBe(first);
    compileLatex('y = x + 20000');
    expect(compileLatex('y = x + 10000')).toBe(first);
    expect(compileLatex('y = x + 10001')).not.toBe(second);
  });
});
