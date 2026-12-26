import { describe, expect, it, vi } from 'vitest';
import {
  analyzeLocalSource,
  compileLocal,
  createLocalRuntime,
  exportLocalState,
  formatLocalDiagnostic,
  isLocalDiagnosticCode,
  renameLocalBinding,
  type LocalDocument,
  type LocalNode,
  type LocalRuntime,
  type LocalValue,
} from '../src/local';
import { notifyLocalRuntime, updateLocalRuntime } from '../src/local/runtime/runtime';
import {
  LOCAL_STATE_FORMAT,
  applyLocalState,
  createLocalStateFile,
  importLocalState,
  localSourceDigest,
  parseLocalState,
  resolveLocalState,
  serializeLocalState,
  type LocalStateFile,
} from '../src/local/runtime/state';
import {
  applyLocalStateRetention,
  planLocalStateRetention,
  type LocalStateRetentionDrop,
} from '../src/local/runtime/retention';
import { LOCAL_SYNTAX_VERSION } from '../src/local/types';
import { isLocalColor } from '../src/contracts/color-values';
import { LocalExpressionError, compileExpression } from '../src/local/evaluation/expression/compile';
import { boundLocalDiagnosticMessage } from '../src/local/evaluation/validation';
import { localDiagnosticDetails } from '../src/local/configuration/diagnostics';
import { localCodeUnitPrefix } from '../src/local/source/source-context';
import { createLocalCompileSession } from '../src/compiler/frontends/javascript/compile-session';
import { createLocalBlockSubscriptions } from '../src/react/rendering/document/view-subscriptions';

function compile(source: string): LocalDocument {
  const result = compileLocal(source);
  if (!result.ok) {
    throw new Error(result.diagnostics.map((diagnostic) => `${diagnostic.code}: ${diagnostic.message}`).join('\n'));
  }
  return result.document;
}

function codes(source: string): string[] {
  return compileLocal(source).diagnostics.map((diagnostic) => diagnostic.code);
}

function all(nodes: LocalNode[]): LocalNode[] {
  return nodes.flatMap((node) => [node, ...all(node.children ?? [])]);
}

function find(document: LocalDocument, name: string, index = 0): LocalNode {
  const matches = all(document.nodes).filter((node) => node.type === 'component' && node.name === name);
  if (!matches[index]) throw new Error(`Missing <${name}> #${index}`);
  return matches[index];
}

function control(document: LocalDocument, bind: string): LocalNode {
  const node = all(document.nodes).find((candidate) => candidate.attrs?.bind === bind);
  if (!node) throw new Error(`Missing control bound to ${bind}`);
  return node;
}

function keyOf(node: LocalNode): string {
  return node.attrs?.bind ?? `@${node.id}`;
}

function withRuntime(document: LocalDocument, run: (runtime: LocalRuntime) => void): void {
  const runtime = createLocalRuntime(document);
  try {
    run(runtime);
  } finally {
    runtime.dispose();
  }
}

interface StateJson {
  parameters: Record<string, LocalValue>;
  [key: string]: unknown;
}

function jsonClone(file: LocalStateFile): StateJson {
  return JSON.parse(serializeLocalState(file)) as StateJson;
}

/* ------------------------------------------------------------------ */
/* Local compiler bindings, diagnostics & core runtime                */
/* ------------------------------------------------------------------ */

describe('local compiler bindings', () => {
  it('initializes named, anonymous and shared controls before expressions', () => {
    const document = compile(
      '正文先读取：**{{ people }}**。\n\n<slider bind="people" label="人数" initial="2" min="1" max="20">\n<number bind="people" label="再次输入" min="1" max="20">\n<counter label="内部计数" initial="3">',
    );
    expect(document.initialState.people).toBe(2);
    expect(document.bindings.people.nodeIds).toHaveLength(2);
    expect(document.bindings.people.min).toBe(1);
    expect(document.bindings.people.max).toBe(20);
    const counter = find(document, 'counter');
    expect(document.initialState[`@${counter.id}`]).toBe(3);
    expect(document.bindings[`@${counter.id}`]).toBeDefined();
  });

  it('keeps anonymous controls independent and lets shared inputs synchronize', () => {
    const document = compile(
      '<slider bind="n" label="A" initial="1" min="0" max="10">\n<slider bind="n" label="B" min="0" max="10">\n<counter label="C" initial="4">',
    );
    withRuntime(document, (runtime) => {
      const first = find(document, 'slider', 0);
      const second = find(document, 'slider', 1);
      const counter = find(document, 'counter');
      expect(runtime.set(first, 7)).toEqual([]);
      expect(runtime.get(second)).toBe(7);
      expect(runtime.get(counter)).toBe(4);
      expect(runtime.set(counter, 9)).toEqual([]);
      expect(runtime.get(counter)).toBe(9);
      expect(runtime.get(first)).toBe(7);
    });
  });

  it('resolves forward references and initializes hidden branches', () => {
    const document = compile(
      '<if when="{{ flag }}">\n<slider bind="secret" label="隐藏参数" initial="4" min="0" max="10">\n</if>\n<toggle bind="flag" label="显示">',
    );
    expect(document.initialState.flag).toBe(false);
    expect(document.initialState.secret).toBe(4);
    expect(document.bindings.secret.nodeIds).toHaveLength(1);
  });

  it('keeps an explicit initial only once and reports both locations', () => {
    const result = compileLocal(
      '<slider bind="a" label="A" initial="1" min="0" max="10">\n<slider bind="a" label="B" initial="2" min="0" max="10">',
    );
    expect(result.ok).toBe(false);
    const duplicates = result.diagnostics.filter((diagnostic) => diagnostic.code === 'local.initial.duplicate');
    expect(duplicates).toHaveLength(2);
    expect(duplicates.every((diagnostic) => diagnostic.line > 0 && diagnostic.column > 0)).toBe(true);
  });

  it('rejects incompatible shared constraints and exclusive owners', () => {
    expect(codes('<slider bind="n" label="A" min="0" max="10">\n<slider bind="n" label="B" min="0" max="20">'))
      .toContain('local.binding.constraint');
    expect(codes('<timer bind="t" label="A" duration="60">\n<timer bind="t" label="B" duration="60">'))
      .toContain('local.binding.exclusive');
    expect(codes('<toggle bind="v" label="A">\n<slider bind="v" label="B">'))
      .toContain('local.binding.type');
  });
});

describe('local compiler diagnostics', () => {
  it('reports unknown bindings, components, attributes and types', () => {
    expect(codes('<slider bind="seats" label="人数">\n\n当前：{{ seat }}')).toContain('local.binding.unknown');
    expect(codes('<slidr label="拼错" />')).toContain('local.component.unknown');
    expect(codes('<counter label="计数" on-click="increment">')).toContain('local.attribute.unknown');
    expect(codes('<toggle bind="flag" label="开关">\n<if when="{{ flag }}">条件</if>')).not.toContain('local.type');
    expect(codes('<slider bind="seats" label="人数">\n<if when="{{ seats }}">条件</if>')).toContain('local.type');
  });

  it('validates initial ranges and numeric constraints', () => {
    expect(codes('<slider bind="ratio" label="比例" initial="12" min="0" max="10">')).toContain('local.initial.range');
    expect(codes('<slider bind="ratio" label="比例" initial="1.5" min="0" max="10" step="1">')).toContain('local.initial.step');
    expect(codes('<number bind="n" label="数值" min="10" max="1">')).toContain('local.constraint');
  });

  it('requires a complete boolean interpolation for if.when', () => {
    expect(codes('<if when="true">条件</if>')).toContain('local.attribute.interpolation');
    expect(codes('<if when="{{ 1 + 1 }}">条件</if>')).toContain('local.type');
  });

  it('rejects arrays in text and unknown table values', () => {
    expect(codes('<checklist bind="done" label="清单">\n- [ ] 一\n</checklist>\n\n{{ done }}')).toContain('local.type');
    expect(codes('<chart title="费用">\n| 项目 | 费用 |\n| --- | ---: |\n| 内容 | 20 元 |\n</chart>'))
      .toContain('local.chart.numeric');
  });
});

describe('local compiler tables, diagrams and plots', () => {
  it('accepts typed numeric table cells and minimal diagram wiring', () => {
    const document = compile([
      '<chart kind="bar" title="费用">',
      '| 方案 | 费用 |',
      '| --- | ---: |',
      '| 基础 | {{ people * 20 }} |',
      '</chart>',
      '',
      '<diagram bind="selected" initial="input" label="流程">',
      '<node id="input" label="输入">',
      '说明。',
      '</node>',
      '<edge from="input" to="input" label="自环">',
      '</diagram>',
      '<slider bind="people" label="人数" initial="2" min="1" max="20">',
    ].join('\n'));
    expect(document.initialState.selected).toBe('input');
    expect(document.bindings.selected.options).toEqual(['input']);
  });

  it('reports missing diagram endpoints, duplicate tabs and unsupported plot math', () => {
    expect(codes('<diagram label="错误">\n<node id="input" label="输入">\n</node>\n<edge from="input" to="missing">\n</diagram>'))
      .toContain('local.diagram.edge');
    expect(codes('<tabs>\n<tab label="一" value="x">A</tab>\n<tab label="二" value="x">B</tab>\n</tabs>'))
      .toContain('local.tab.value');
    const integral = compileLocal('<plot label="积分">\n$$ y = \\int_0^x t^2\\,dt $$\n</plot>');
    expect(integral.ok).toBe(false);
    expect(integral.diagnostics.some((diagnostic) => diagnostic.code === 'local.math')).toBe(true);
  });

  it('accepts supported plot math and validates its numeric dependencies', () => {
    const document = compile(
      '<slider bind="a" label="振幅" initial="1" min="0" max="5">\n<plot min="-10" max="10">\n$$ y = a \\sin x $$\n</plot>',
    );
    expect(document.initialState.a).toBe(1);
    expect(codes('<toggle bind="a" label="开关">\n<plot>\n$$ y = a \\sin x $$\n</plot>'))
      .toContain('local.math.binding');
  });
});

describe('local runtime', () => {
  it('validates set values and rejects use after dispose', () => {
    const document = compile('<slider bind="n" label="数值" initial="2" min="0" max="10" step="1">');
    const runtime = createLocalRuntime(document);
    const slider = find(document, 'slider');
    expect(runtime.set(slider, 11)[0]?.code).toBe('local.runtime.value');
    expect(runtime.get(slider)).toBe(2);
    expect(runtime.set(slider, 1.5)[0]?.code).toBe('local.runtime.value');
    expect(runtime.set(slider, 6)).toEqual([]);
    expect(runtime.get(slider)).toBe(6);
    runtime.dispose();
    expect(() => runtime.snapshot()).toThrow();
    expect(() => runtime.set(slider, 1)).toThrow();
  });

  it('evaluates expressions and renders scalar text', () => {
    const document = compile('<slider bind="n" label="数值" initial="3" min="0" max="10">');
    withRuntime(document, (runtime) => {
      expect(runtime.evaluate('n * 4')).toBe(12);
      expect(runtime.text('当前 {{ n }} 人')).toBe('当前 3 人');
    });
  });

  it('resets a panel subtree atomically and bumps descendant tokens once', () => {
    const document = compile([
      '<panel title="面板">',
      '<slider bind="a" label="A" initial="2" min="0" max="10">',
      '<toggle bind="b" label="B">',
      '<tabs>',
      '<tab label="一" value="one">A</tab>',
      '<tab label="二" value="two">B</tab>',
      '</tabs>',
      '</panel>',
    ].join('\n'));
    withRuntime(document, (runtime) => {
      const panel = find(document, 'panel');
      const slider = find(document, 'slider');
      const toggle = find(document, 'toggle');
      const tabs = find(document, 'tabs');
      runtime.set(slider, 8);
      runtime.set(toggle, true);
      runtime.set(tabs, 'two');
      const beforeRevision = runtime.snapshot().revision;
      const tabsToken = runtime.resetToken(tabs);
      runtime.reset(panel);
      expect(runtime.snapshot().revision).toBe(beforeRevision + 1);
      expect(runtime.get(slider)).toBe(2);
      expect(runtime.get(toggle)).toBe(false);
      expect(runtime.get(tabs)).toBe('one');
      expect(runtime.resetToken(tabs)).toBe(tabsToken + 1);
      expect(runtime.resetToken(panel)).toBe(1);
    });
  });

  it('provides a stable snapshot between changes', () => {
    const document = compile('<slider bind="n" label="数值" initial="2" min="0" max="10">');
    withRuntime(document, (runtime) => {
      const slider = find(document, 'slider');
      const first = runtime.snapshot();
      expect(runtime.snapshot()).toBe(first);
      let calls = 0;
      const unsubscribe = runtime.subscribe(() => calls++);
      runtime.set(slider, 3);
      const second = runtime.snapshot();
      expect(second).not.toBe(first);
      expect(calls).toBe(1);
      expect(Object.isFrozen(second.state)).toBe(true);
      unsubscribe();
    });
  });

  it('validates checklist membership and date values', () => {
    const checklist = compile('<checklist bind="done" label="清单">\n- [x] 一\n- [ ] 二\n</checklist>');
    expect(checklist.initialState.done).toEqual(['item-1']);
    withRuntime(checklist, (runtime) => {
      const node = find(checklist, 'checklist');
      expect(runtime.set(node, ['item-1', 'item-2'])).toEqual([]);
      expect(runtime.set(node, ['item-9'])[0]?.code).toBe('local.runtime.value');
    });
    expect(codes('<date bind="day" label="日期" initial="2026-13-40">')).toContain('local.initial.date');
  });

  it('uses first tab and first diagram node as defaults', () => {
    const document = compile(
      '<tabs>\n<tab label="一">A</tab>\n<tab label="二">B</tab>\n</tabs>\n<diagram>\n<node id="first" label="一">\n</node>\n<node id="second" label="二">\n</node>\n</diagram>',
    );
    const tabs = find(document, 'tabs');
    const diagram = find(document, 'diagram');
    expect(document.initialState[keyOf(tabs)]).toBe('tab-1');
    expect(document.initialState[keyOf(diagram)]).toBe('first');
    withRuntime(document, (runtime) => {
      expect(runtime.set(diagram, 'second')).toEqual([]);
      expect(runtime.get(diagram)).toBe('second');
      expect(runtime.set(diagram, 'absent')[0]?.code).toBe('local.runtime.value');
    });
  });
});

/* ------------------------------------------------------------------ */
/* State files & runtime export/import                                */
/* ------------------------------------------------------------------ */

const STATE_FILE_SOURCE = [
  '<slider bind="count" label="Count" initial="2" min="0" max="10" step="1">',
  '<toggle bind="flag" label="Flag">',
  '<input bind="name" label="Name" max-length="20">',
  '<multi-select bind="tags" label="Tags">',
  '<option value="a">A</option>',
  '<option value="b">B</option>',
  '</multi-select>',
  '<range-slider label="Range" bind-start="start" bind-end="end" min="0" max="100" initial-start="10" initial-end="90">',
  '<counter label="Anonymous" initial="3">',
].join('\n');

const STATE_FILE_PUBLIC_KEYS = ['count', 'end', 'flag', 'name', 'start', 'tags'];

describe('local state file round trip', () => {
  it('exports writable parameters from snapshots containing computed collections', () => {
    const document = compile([
      '<computed name="double" value="{{ count * 2 }}">',
      '<const name="values" value="{{ [1, 2, 3] }}">',
      '<counter bind="count" label="Count" initial="2">',
    ].join('\n'));
    withRuntime(document, (runtime) => {
      expect(runtime.snapshot().state).toMatchObject({ double: 4, values: [1, 2, 3] });
      const file = createLocalStateFile(document, runtime.snapshot().state);
      expect(file.parameters).toEqual({ count: 2 });
      expect(resolveLocalState(document, file).ok).toBe(true);
    });
  });

  it.each([
    '<input bind="value" label="Name" required="true">',
    '<input bind="value" label="Name" required="{{ true }}">',
    '<textarea bind="value" label="Notes" required="true">',
    '<date bind="value" label="Date" required="true">',
  ])('preserves an empty required author default: %s', (source) => {
    const document = compile(`${source}\n<counter bind="count" label="Count">`);
    const file = createLocalStateFile(document, { ...document.initialState, count: 2 });
    const resolved = resolveLocalState(document, file);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.state).toEqual({ count: 2, value: '' });

    withRuntime(document, (runtime) => {
      expect(applyLocalState(runtime, file)).toEqual([]);
      expect(runtime.getParameters()).toEqual({ count: 2, value: '' });
      const value = find(document, source.startsWith('<date') ? 'date'
        : source.startsWith('<textarea') ? 'textarea' : 'input');
      const filled = source.startsWith('<date') ? '2026-10-24' : 'Ada';
      expect(runtime.set(value, filled)).toEqual([]);
      expect(applyLocalState(runtime, file).length).toBeGreaterThan(0);
      expect(runtime.get(value)).toBe(filled);
    });
  });

  it('exports public bindings only and round trips initial and mutated state', () => {
    const document = compile(STATE_FILE_SOURCE);
    const initialFile = createLocalStateFile(document, document.initialState);

    expect(initialFile.format).toBe(LOCAL_STATE_FORMAT);
    expect(initialFile.syntax).toBe(LOCAL_SYNTAX_VERSION);
    expect(initialFile.sourceDigest).toBe(localSourceDigest(STATE_FILE_SOURCE));
    expect(Object.keys(initialFile.parameters)).toEqual(STATE_FILE_PUBLIC_KEYS);
    expect(initialFile.parameters).toEqual({ count: 2, end: 90, flag: false, name: '', start: 10, tags: [] });
    expect(Object.keys(initialFile.parameters).some((key) => key.startsWith('@'))).toBe(false);

    const initialParsed = parseLocalState(serializeLocalState(initialFile));
    expect(initialParsed.ok).toBe(true);
    if (!initialParsed.ok) return;
    expect(initialParsed.file).toEqual(initialFile);
    const initialResolved = resolveLocalState(document, initialParsed.file);
    expect(initialResolved.ok).toBe(true);
    if (initialResolved.ok) expect(initialResolved.state).toEqual(initialFile.parameters);

    withRuntime(document, (runtime) => {
      expect(runtime.set(find(document, 'slider'), 7)).toEqual([]);
      expect(runtime.set(find(document, 'toggle'), true)).toEqual([]);
      expect(runtime.set(find(document, 'input'), 'Ada')).toEqual([]);
      expect(runtime.set(find(document, 'multi-select'), ['b', 'a'])).toEqual([]);
      expect(runtime.set(find(document, 'range-slider'), 20, 'start')).toEqual([]);
      expect(runtime.set(find(document, 'range-slider'), 80, 'end')).toEqual([]);
      expect(runtime.set(find(document, 'counter'), 5)).toEqual([]);

      const file = createLocalStateFile(document, runtime.snapshot().state, {
        name: 'rhemlet-test', version: '1.0.0',
      });
      expect(file.generator).toEqual({ name: 'rhemlet-test', version: '1.0.0' });
      expect(Object.keys(file.parameters)).toEqual(STATE_FILE_PUBLIC_KEYS);
      expect(file.parameters).toEqual({ count: 7, end: 80, flag: true, name: 'Ada', start: 20, tags: ['a', 'b'] });

      const serialized = serializeLocalState(file);
      const parsed = parseLocalState(serialized);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.file).toEqual(file);

      const resolved = resolveLocalState(document, serialized);
      expect(resolved.ok).toBe(true);
      if (resolved.ok) expect(resolved.state).toEqual(file.parameters);

      withRuntime(document, (fresh) => {
        expect(applyLocalState(fresh, parsed.file)).toEqual([]);
        expect(fresh.get(find(document, 'slider'))).toBe(7);
        expect(fresh.get(find(document, 'toggle'))).toBe(true);
        expect(fresh.get(find(document, 'input'))).toBe('Ada');
        expect(fresh.get(find(document, 'multi-select'))).toEqual(['a', 'b']);
        expect(fresh.get(find(document, 'range-slider'), 'start')).toBe(20);
        expect(fresh.get(find(document, 'range-slider'), 'end')).toBe(80);
        expect(fresh.get(find(document, 'counter'))).toBe(3);
      });
    });
  });
});

describe('local state file validation', () => {
  it('rejects a wrong source digest, syntax and digest format', () => {
    const document = compile(STATE_FILE_SOURCE);
    const base = jsonClone(createLocalStateFile(document, document.initialState));

    const wrongDigest = { ...base, sourceDigest: 'fnv1a32:00000000' };
    expect(parseLocalState(wrongDigest).ok).toBe(true);
    const resolvedWrongDigest = resolveLocalState(document, wrongDigest);
    expect(resolvedWrongDigest.ok).toBe(false);
    if (!resolvedWrongDigest.ok) {
      expect(resolvedWrongDigest.diagnostics.map((d) => d.code)).toContain('local.state.source');
    }

    for (const syntax of ['local-draft-1', 'local-draft-3']) {
      const wrongSyntax = parseLocalState({ ...base, syntax });
      expect(wrongSyntax.ok).toBe(false);
      if (!wrongSyntax.ok) expect(wrongSyntax.diagnostics.map((d) => d.code)).toContain('local.state.syntax');
    }

    const malformedDigest = parseLocalState({ ...base, sourceDigest: 'md5:1234' });
    expect(malformedDigest.ok).toBe(false);
    if (!malformedDigest.ok) expect(malformedDigest.diagnostics.map((d) => d.code)).toContain('local.state.digest');

    const wrongFormat = parseLocalState({ ...base, format: 'rhemlet-state/v2' });
    expect(wrongFormat.ok).toBe(false);
    if (!wrongFormat.ok) expect(wrongFormat.diagnostics.map((d) => d.code)).toContain('local.state.format');
  });

  it('restores a 0.12.2 macro snapshot only for the original compilation options', () => {
    const source = [
      '<!-- reactive-md: local-draft-4 + macros -->', '<macro name="counter">', '<panel>',
      '<number bind="count" label="Count" initial="1">', '</panel>', '</macro>', '<use macro="counter">',
    ].join('\n');
    const file = { format: 'reactive-md-state/v1', syntax: 'local-draft-4', sourceDigest: 'fnv1a32:8b5ca7f1', parameters: {} };
    const macroState = {
      format: 'reactive-md-macro-state/v1',
      sourceDigest: 'sha256:10fa82ecdc967f0cd9e65a5ea343e08537a3b0d6dffef53648388395b5293337',
      configKey: 'sha256:46498bdf4f0195449658d37c12dc3db99b561c30847ed07e8f32e9c626976a34',
      state: { '@macro:m1:count': 5 },
    };
    const document = compile(source);
    expect(resolveLocalState(document, file, { macroState })).toMatchObject({ ok: true, state: macroState.state });
    const changed = compileLocal(source, { markdownBreaks: true });
    if (!changed.ok) throw new Error(JSON.stringify(changed.diagnostics));
    expect(resolveLocalState(changed.document, file, { macroState })).toMatchObject({
      ok: false, diagnostics: [{ code: 'local.state.macro.config' }],
    });
  });

  it('reads historical pre-rename state and macro state formats and normalizes them', async () => {
    const { LOCAL_MACRO_STATE_FORMAT, parseLocalMacroState } = await import('../src/local/runtime/state-core');
    const document = compile(STATE_FILE_SOURCE);
    const base = jsonClone(createLocalStateFile(document, document.initialState));
    const legacyState = parseLocalState({ ...base, format: 'reactive-md-state/v1' });
    expect(legacyState.ok).toBe(true);
    if (legacyState.ok) {
      expect(legacyState.file.format).toBe(LOCAL_STATE_FORMAT);
      expect(legacyState.file.parameters).toEqual(base.parameters);
    }
    const digest = `sha256:${'0'.repeat(64)}`;
    const legacyMacro = parseLocalMacroState({
      format: 'reactive-md-macro-state/v1',
      sourceDigest: digest,
      configKey: digest,
      state: { '@macro:0': 1 },
    });
    expect(legacyMacro.ok).toBe(true);
    if (legacyMacro.ok) {
      expect(legacyMacro.file.format).toBe(LOCAL_MACRO_STATE_FORMAT);
      expect(legacyMacro.file.state).toEqual({ '@macro:0': 1 });
    }
  });

  it('rejects missing, unknown and internal parameter keys', () => {
    const document = compile(STATE_FILE_SOURCE);
    const base = jsonClone(createLocalStateFile(document, document.initialState));

    const missing = { ...base, parameters: { ...base.parameters } };
    delete missing.parameters.name;
    const missingResult = resolveLocalState(document, missing);
    expect(missingResult.ok).toBe(false);
    if (!missingResult.ok) {
      expect(missingResult.diagnostics.some(
        (d) => d.code === 'local.state.parameter.missing' && d.message.includes('"name"'),
      )).toBe(true);
    }

    const unknownResult = resolveLocalState(document, { ...base, parameters: { ...base.parameters, extra: 1 } });
    expect(unknownResult.ok).toBe(false);
    if (!unknownResult.ok) {
      expect(unknownResult.diagnostics.some(
        (d) => d.code === 'local.state.parameter.unknown' && d.message.includes('"extra"'),
      )).toBe(true);
    }

    const internal = parseLocalState({ ...base, parameters: { ...base.parameters, '@node:start': 1 } });
    expect(internal.ok).toBe(false);
    if (!internal.ok) expect(internal.diagnostics.map((d) => d.code)).toContain('local.state.parameter.internal');
  });

  it('rejects missing, unknown and non-serializable values when creating a file', () => {
    const document = compile(STATE_FILE_SOURCE);
    const missing = { ...document.initialState };
    delete missing.count;
    expect(() => createLocalStateFile(document, missing)).toThrow(/count/);
    expect(() => createLocalStateFile(document, { ...document.initialState, extra: 1 })).toThrow(/extra/);
    expect(() => createLocalStateFile(document, { ...document.initialState, '@missing': 1 })).toThrow(/@missing/);
    expect(() => createLocalStateFile(document, { ...document.initialState, count: Number.NaN })).toThrow(/count/);
    expect(() => createLocalStateFile(document, { ...document.initialState, tags: ['a', 1] as unknown as LocalValue })).toThrow(/tags/);
  });

  it('rejects invalid constrained values without changing a live runtime', () => {
    const document = compile(STATE_FILE_SOURCE);
    withRuntime(document, (live) => {
      const slider = find(document, 'slider');
      expect(live.set(slider, 6)).toEqual([]);
      const before = live.snapshot();

      const constrainedFile = createLocalStateFile(document, { ...before.state, count: 99 });
      const constrainedResolution = resolveLocalState(document, constrainedFile);
      expect(constrainedResolution.ok).toBe(false);
      if (!constrainedResolution.ok) {
        expect(constrainedResolution.diagnostics.some((d) => d.code === 'local.runtime.value')).toBe(true);
      }

      const constrainedDiagnostics = applyLocalState(live, constrainedFile);
      expect(constrainedDiagnostics.length).toBeGreaterThan(0);
      expect(constrainedDiagnostics.some((d) => d.message.includes('"count"'))).toBe(true);
      expect(live.snapshot()).toBe(before);
      expect(live.get(slider)).toBe(6);

      const range = find(document, 'range-slider');
      const reversedDiagnostics = applyLocalState(live, createLocalStateFile(document, { ...before.state, start: 90, end: 20 }));
      expect(reversedDiagnostics.length).toBeGreaterThan(0);
      expect(reversedDiagnostics.some((d) => /range start/i.test(d.message))).toBe(true);
      expect(live.snapshot()).toBe(before);
      expect(live.get(range, 'start')).toBe(10);
      expect(live.get(range, 'end')).toBe(90);
    });
  });

  it('rejects prototype pollution, oversized payloads, malformed JSON and malformed UTF', () => {
    const polluted = '{"format":"rhemlet-state/v1","syntax":"local-draft-4","sourceDigest":"fnv1a32:00000000","parameters":{"__proto__":{"polluted":true}}}';
    const pollutedResult = parseLocalState(polluted);
    expect(pollutedResult.ok).toBe(false);
    if (!pollutedResult.ok) expect(pollutedResult.diagnostics.map((d) => d.code)).toContain('local.state.parameter.prototype');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const nested = '{"format":"rhemlet-state/v1","syntax":"local-draft-4","sourceDigest":"fnv1a32:00000000","parameters":{"constructor":{"prototype":{"polluted":true}}}}';
    const nestedResult = parseLocalState(nested);
    expect(nestedResult.ok).toBe(false);
    if (!nestedResult.ok) expect(nestedResult.diagnostics.some((d) => d.code === 'local.state.parameter.value')).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const oversizedResult = parseLocalState('x'.repeat(1024 * 1024 + 1));
    expect(oversizedResult.ok).toBe(false);
    if (!oversizedResult.ok) expect(oversizedResult.diagnostics.map((d) => d.code)).toContain('local.state.size');

    const customLimit = parseLocalState('{"format":"rhemlet-state/v1"}', { maxLength: 8 });
    expect(customLimit.ok).toBe(false);
    if (!customLimit.ok) expect(customLimit.diagnostics.map((d) => d.code)).toContain('local.state.size');
    expect(() => parseLocalState('{}', { maxLength: 0 })).toThrow(RangeError);
    expect(() => parseLocalState('{}', { maxLength: 1.5 })).toThrow(RangeError);
    expect(() => parseLocalState('{}', { maxLength: Number.POSITIVE_INFINITY })).toThrow(RangeError);

    const malformedJson = parseLocalState('{');
    expect(malformedJson.ok).toBe(false);
    if (!malformedJson.ok) expect(malformedJson.diagnostics.map((d) => d.code)).toContain('local.state.json');

    const malformedUtf = parseLocalState('\ud800');
    expect(malformedUtf.ok).toBe(false);
    if (!malformedUtf.ok) expect(malformedUtf.diagnostics.map((d) => d.code)).toContain('local.state.utf');
  });
});

describe('local state deterministic output', () => {
  it('produces deterministic digests and canonical serialization without mutating callers', () => {
    const document = compile(STATE_FILE_SOURCE);
    const digest = localSourceDigest(STATE_FILE_SOURCE);
    expect(digest).toMatch(/^fnv1a32:[0-9a-f]{8}$/);
    expect(localSourceDigest(STATE_FILE_SOURCE)).toBe(digest);
    expect(localSourceDigest(`${STATE_FILE_SOURCE}\n`)).not.toBe(digest);

    const tags = ['b', 'a'];
    const state: Record<string, LocalValue> = { count: 1, end: 80, flag: true, name: 'x', start: 20, tags };
    const first = createLocalStateFile(document, state, { name: 'gen', version: '1' });
    const second = createLocalStateFile(document, state, { name: 'gen', version: '1' });
    expect(first.sourceDigest).toBe(digest);
    expect(serializeLocalState(first)).toBe(serializeLocalState(second));

    const serialized = serializeLocalState(first);
    expect(Object.isFrozen(tags)).toBe(false);
    expect(state.tags).toEqual(['b', 'a']);
    tags.push('c');
    expect(first.parameters.tags).toEqual(['b', 'a']);
    expect(serializeLocalState(first)).toBe(serialized);

    const reordered: LocalStateFile = {
      generator: { version: '1', name: 'gen' },
      parameters: { tags: ['b', 'a'], start: 20, name: 'x', flag: true, end: 80, count: 1 },
      sourceDigest: first.sourceDigest,
      syntax: LOCAL_SYNTAX_VERSION,
      format: LOCAL_STATE_FORMAT,
    };
    expect(serializeLocalState(reordered)).toBe(serialized);
    expect(serialized.indexOf('"format"')).toBeLessThan(serialized.indexOf('"parameters"'));
    expect(serialized.indexOf('"parameters"')).toBeLessThan(serialized.indexOf('"generator"'));
    expect(serialized).toContain('"parameters":{"count":1,"end":80,"flag":true,"name":"x","start":20,"tags":["b","a"]}');
  });
});

describe('local state application', () => {
  it.each([false, true])('restores a choice and its option-producing range slot atomically (adapted runtime: %s)', (adapted) => {
    const document = compile([
      '<range-slider label="Range" bind-start="low" bind-end="high" min="0" max="100">',
      '<select bind="choice" label="Choice" options="{{ low < 50 ? [\'A\', \'B\'] : [\'C\', \'D\'] }}"></select>',
    ].join('\n'));
    const file = createLocalStateFile(document, { low: 75, high: 100, choice: 'D' });
    withRuntime(document, (runtime) => {
      const target = adapted ? { ...runtime } : runtime;
      const updates: Readonly<Record<string, LocalValue>>[] = [];
      runtime.subscribe(() => updates.push(runtime.getParameters()));
      const before = runtime.snapshot();
      const invalid = createLocalStateFile(document, { ...file.parameters, choice: 'A' });
      expect(applyLocalState(target, invalid)).not.toEqual([]);
      expect(runtime.snapshot()).toBe(before);
      expect(updates).toEqual([]);

      expect(resolveLocalState(document, file)).toMatchObject({ ok: true, state: file.parameters });
      expect(applyLocalState(target, file)).toEqual([]);
      expect(updates).toEqual([file.parameters]);
    });
  });

  it('normalizes arrays and slot values and leaves anonymous controls untouched', () => {
    const document = compile(STATE_FILE_SOURCE);
    withRuntime(document, (live) => {
      const counter = find(document, 'counter');
      expect(live.set(counter, 5)).toEqual([]);

      const file = createLocalStateFile(document, { ...live.snapshot().state, tags: ['b', 'a'], start: 25, end: 75 });
      expect(file.parameters.tags).toEqual(['b', 'a']);

      const parsed = parseLocalState(serializeLocalState(file));
      if (!parsed.ok) throw new Error('Serialized state did not parse.');
      expect(applyLocalState(live, parsed.file)).toEqual([]);

      expect(live.get(find(document, 'multi-select'))).toEqual(['a', 'b']);
      const range = find(document, 'range-slider');
      expect(live.get(range, 'start')).toBe(25);
      expect(live.get(range, 'end')).toBe(75);
      expect(live.get(counter)).toBe(5);
      expect(live.snapshot().state.tags).toEqual(['a', 'b']);
      expect(live.snapshot().state.start).toBe(25);
    });
  });

  it('checks a public slot against the live value of its anonymous counterpart', () => {
    const document = compile('<range-slider label="Range" bind-start="low" min="0" max="100">');
    withRuntime(document, (runtime) => {
      const range = find(document, 'range-slider');
      expect(runtime.set(range, 20, 'end')).toEqual([]);
      const before = runtime.snapshot();

      const file = createLocalStateFile(document, { ...before.state, low: 50 });
      const diagnostics = applyLocalState(runtime, file);
      expect(diagnostics.length).toBeGreaterThan(0);
      expect(diagnostics.some((d) => /range start/i.test(d.message))).toBe(true);
      expect(runtime.snapshot()).toBe(before);
      expect(runtime.get(range, 'start')).toBe(0);
      expect(runtime.get(range, 'end')).toBe(20);
    });
  });
});

describe('state files with dynamic constraints', () => {
  const source = [
    '<number bind="b" label="B" initial="1" min="0" max="{{ a }}">',
    '<slider bind="a" label="A" initial="5" min="0" max="10">',
  ].join('\n');

  it('validates imported values against the complete incoming set', () => {
    const document = compile(source);
    withRuntime(document, (runtime) => {
      expect(runtime.setParameter('a', 10)).toEqual([]);
      expect(runtime.setParameter('b', 9)).toEqual([]);
      const text = serializeLocalState(createLocalStateFile(document, runtime.getParameters()));
      expect(resolveLocalState(document, text)).toMatchObject({ ok: true, state: { a: 10, b: 9 } });
      expect(applyLocalState(runtime, JSON.parse(text))).toEqual([]);

      withRuntime(document, (fresh) => {
        expect(applyLocalState(fresh, JSON.parse(text))).toEqual([]);
        expect(fresh.getParameters()).toEqual({ a: 10, b: 9 });
      });
    });
  });

  it('still rejects a value that breaks the imported constraint', () => {
    const document = compile(source);
    expect(resolveLocalState(document, createLocalStateFile(document, { a: 4, b: 9 })).ok).toBe(false);
  });
});

const RUNTIME_STATE_SOURCE = [
  '<slider bind="count" label="Count" initial="2" min="0" max="10" step="1">',
  '<toggle bind="flag" label="Flag">',
  '<multi-select bind="tags" label="Tags">',
  '<option value="a">A</option>',
  '<option value="b">B</option>',
  '<option value="c">C</option>',
  '</multi-select>',
  '<range-slider label="Range" bind-start="start" bind-end="end" min="0" max="100" initial-start="10" initial-end="90">',
  '<counter label="Anonymous" initial="3">',
].join('\n');

describe('runtime state export', () => {
  it('captures public parameters only with format metadata and generator', () => {
    const document = compile(RUNTIME_STATE_SOURCE);
    const runtime = createLocalRuntime(document);
    expect(runtime.set(find(document, 'counter'), 9)).toEqual([]);

    const file = exportLocalState(runtime, { name: 'rhemlet-test', version: '1.0.0' });
    expect(file.format).toBe(LOCAL_STATE_FORMAT);
    expect(file.syntax).toBe(LOCAL_SYNTAX_VERSION);
    expect(file.sourceDigest).toBe(localSourceDigest(RUNTIME_STATE_SOURCE));
    expect(file.generator).toEqual({ name: 'rhemlet-test', version: '1.0.0' });
    expect(Object.keys(file.parameters)).toEqual(['count', 'end', 'flag', 'start', 'tags']);
    expect(file.parameters).toEqual({ count: 2, end: 90, flag: false, start: 10, tags: [] });

    const internalKey = Object.keys(document.bindings).find((key) => key.startsWith('@'));
    if (!internalKey) throw new Error('Expected the document to contain an internal binding.');
    expect(runtime.snapshot().state[internalKey]).toBe(9);
    expect(Object.keys(file.parameters).some((key) => key.startsWith('@'))).toBe(false);
    expect(serializeLocalState(file)).not.toContain(internalKey);
    expect(exportLocalState(runtime).generator).toBeUndefined();

    runtime.dispose();
    expect(() => exportLocalState(runtime)).toThrow(/disposed/i);
  });

  it('round trips mutated values through strings and parsed objects', () => {
    const document = compile(RUNTIME_STATE_SOURCE);
    withRuntime(document, (live) => {
      const slider = find(document, 'slider');
      const toggle = find(document, 'toggle');
      const multiSelect = find(document, 'multi-select');
      const range = find(document, 'range-slider');
      const counter = find(document, 'counter');

      expect(live.set(slider, 7)).toEqual([]);
      expect(live.set(toggle, true)).toEqual([]);
      expect(live.set(multiSelect, ['c', 'a'])).toEqual([]);
      expect(live.set(range, 20, 'start')).toEqual([]);
      expect(live.set(range, 80, 'end')).toEqual([]);
      expect(live.set(counter, 5)).toEqual([]);

      const file = exportLocalState(live);
      expect(file.parameters).toEqual({ count: 7, end: 80, flag: true, start: 20, tags: ['a', 'c'] });

      const serialized = serializeLocalState(file);
      const parsed = parseLocalState(serialized);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;

      for (const input of [serialized, parsed.file] as const) {
        withRuntime(document, (runtime) => {
          expect(importLocalState(runtime, input)).toEqual([]);
          expect(runtime.get(slider)).toBe(7);
          expect(runtime.get(toggle)).toBe(true);
          expect(runtime.get(multiSelect)).toEqual(['a', 'c']);
          expect(runtime.get(range, 'start')).toBe(20);
          expect(runtime.get(range, 'end')).toBe(80);
          expect(runtime.get(counter)).toBe(3);
          expect(runtime.snapshot().state).toMatchObject({ count: 7, end: 80, flag: true, start: 20, tags: ['a', 'c'] });
        });
      }
    });
  });

  it('resolves the exported file against the document', () => {
    const document = compile(RUNTIME_STATE_SOURCE);
    withRuntime(document, (runtime) => {
      expect(runtime.set(find(document, 'slider'), 4)).toEqual([]);
      const file = exportLocalState(runtime);
      const resolution = resolveLocalState(document, serializeLocalState(file));
      expect(resolution.ok).toBe(true);
      if (!resolution.ok) return;
      expect(resolution.state).toEqual(file.parameters);
      expect(resolution.state).toEqual({ count: 4, end: 90, flag: false, start: 10, tags: [] });
    });
  });
});

describe('runtime state import', () => {
  function without(parameters: Record<string, LocalValue>, key: string): Record<string, LocalValue> {
    const clone = { ...parameters };
    delete clone[key];
    return clone;
  }

  it('leaves the runtime untouched when import fails', () => {
    const document = compile(RUNTIME_STATE_SOURCE);
    withRuntime(document, (runtime) => {
      const slider = find(document, 'slider');
      expect(runtime.set(slider, 6)).toEqual([]);
      const base = jsonClone(exportLocalState(runtime));
      const before = runtime.snapshot();
      const cases: { input: string | unknown; code: string }[] = [
        { input: '{', code: 'local.state.json' },
        { input: { ...base, sourceDigest: 'fnv1a32:00000000' }, code: 'local.state.source' },
        { input: { ...base, parameters: { ...base.parameters, extra: 1 } }, code: 'local.state.parameter.unknown' },
        { input: { ...base, parameters: without(base.parameters, 'flag') }, code: 'local.state.parameter.missing' },
        { input: { ...base, parameters: { ...base.parameters, count: 99 } }, code: 'local.runtime.value' },
      ];
      for (const testCase of cases) {
        expect(importLocalState(runtime, testCase.input).map((d) => d.code)).toContain(testCase.code);
        expect(runtime.snapshot()).toBe(before);
        expect(runtime.snapshot().revision).toBe(before.revision);
        expect(runtime.get(slider)).toBe(6);
      }
    });
  });

  it('honors maxLength and still throws for invalid limits', () => {
    const document = compile(RUNTIME_STATE_SOURCE);
    withRuntime(document, (runtime) => {
      const serialized = serializeLocalState(exportLocalState(runtime));
      const before = runtime.snapshot();

      expect(importLocalState(runtime, serialized, { maxLength: 16 }).map((d) => d.code)).toContain('local.state.size');
      const parsed = parseLocalState(serialized);
      if (!parsed.ok) throw new Error('Exported state did not parse.');
      expect(importLocalState(runtime, parsed.file, { maxLength: 16 }).map((d) => d.code)).toContain('local.state.size');
      expect(runtime.snapshot()).toBe(before);
      expect(() => importLocalState(runtime, serialized, { maxLength: 0 })).toThrow(RangeError);
      expect(() => importLocalState(runtime, serialized, { maxLength: 1.5 })).toThrow(RangeError);
      expect(() => importLocalState(runtime, serialized, { maxLength: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    });
  });
});

/* ------------------------------------------------------------------ */
/* State retention & in-place document updates                        */
/* ------------------------------------------------------------------ */

const AMOUNT_CONTROL = '<number label="Amount" bind="amount" initial="2" min="0" max="20">';
const NAME_CONTROL = '<input label="Name" bind="name" initial="Ann">';

function planFrom(previous: LocalDocument, runtime: LocalRuntime, next: LocalDocument) {
  return planLocalStateRetention({ previous, state: runtime.snapshot().state, next });
}

describe('local state retention planning', () => {
  it('retains values across prose and formula edits without mutating inputs', () => {
    const first = compile(`${AMOUNT_CONTROL}\n\nTotal: {{ amount * 2 }}`);
    withRuntime(first, (runtime) => {
      expect(runtime.setParameter('amount', 11)).toEqual([]);
      const documentBefore = JSON.stringify(first);
      const stateBefore = JSON.stringify(runtime.snapshot().state);

      const next = compile(`# Revised prose\n\n${AMOUNT_CONTROL}\n\nResult: {{ amount * 3 }}`);
      const plan = planFrom(first, runtime, next);
      expect(plan.retained).toEqual(['amount']);
      expect(plan.values).toEqual({ amount: 11 });
      expect(plan.dropped).toEqual([]);
      expect(Object.isFrozen(plan)).toBe(true);
      expect(Object.isFrozen(plan.values)).toBe(true);
      expect(Object.isFrozen(plan.retained)).toBe(true);
      expect(Object.isFrozen(plan.dropped)).toBe(true);
      expect(JSON.stringify(first)).toBe(documentBefore);
      expect(JSON.stringify(runtime.snapshot().state)).toBe(stateBefore);

      withRuntime(next, (updated) => {
        expect(applyLocalStateRetention(updated, plan)).toEqual({ retained: ['amount'], dropped: [], diagnostics: [] });
        expect(updated.getParameter('amount')).toBe(11);
        expect(updated.setParameter('amount', 7)).toEqual([]);

        const repeated = planFrom(next, updated, compile(`${AMOUNT_CONTROL}\n\nAnother edit`));
        expect(repeated.retained).toEqual(['amount']);
        expect(repeated.values).toEqual({ amount: 7 });
      });
    });
  });

  it('resets changed initial definitions, removed bindings, renames and types', () => {
    const replacements: { source: string; reason: LocalStateRetentionDrop['reason'] }[] = [
      { source: AMOUNT_CONTROL.replace('initial="2"', 'initial="4"'), reason: 'initial' },
      { source: AMOUNT_CONTROL.replace('initial="2"', ''), reason: 'initial' },
      { source: 'Removed control', reason: 'unknown' },
      { source: AMOUNT_CONTROL.replace('amount', 'renamed'), reason: 'unknown' },
      { source: '<input label="Name" bind="amount" initial="text">', reason: 'type' },
    ];
    for (const replacement of replacements) {
      const first = compile(AMOUNT_CONTROL);
      const next = compile(replacement.source);
      withRuntime(first, (runtime) => {
        expect(runtime.setParameter('amount', 13)).toEqual([]);
        const plan = planFrom(first, runtime, next);
        expect(plan.values).toEqual({});
        expect(plan.retained).toEqual([]);
        expect(plan.dropped).toEqual([{ name: 'amount', reason: replacement.reason }]);

        withRuntime(next, (updated) => {
          expect(applyLocalStateRetention(updated, plan).diagnostics).toEqual([]);
          expect(updated.snapshot().state).toEqual(next.initialState);
        });
      });
    }
  });

  it('treats an added explicit initial as an author reset', () => {
    const first = compile('<number label="Amount" bind="amount" min="0">');
    withRuntime(first, (runtime) => {
      expect(runtime.setParameter('amount', 8)).toEqual([]);
      const next = compile('<number label="Amount" bind="amount" min="0" initial="0">');
      const plan = planFrom(first, runtime, next);
      expect(plan.values).toEqual({});
      expect(plan.dropped).toEqual([{ name: 'amount', reason: 'initial' }]);

      withRuntime(next, (updated) => {
        applyLocalStateRetention(updated, plan);
        expect(updated.getParameter('amount')).toBe(0);
      });
    });
  });

  it('revalidates retained values against changed bounds and shared string controls', () => {
    const first = compile(`${AMOUNT_CONTROL}\n\n${NAME_CONTROL}`);
    withRuntime(first, (runtime) => {
      expect(runtime.setParameter('amount', 15)).toEqual([]);
      expect(runtime.setParameter('name', 'Long name')).toEqual([]);

      const next = compile(
        `${AMOUNT_CONTROL.replace('max="20"', 'max="10"')}\n\n${NAME_CONTROL}\n\n<textarea label="Name again" bind="name" max-length="4">`,
      );
      const plan = planFrom(first, runtime, next);
      expect(plan.retained).toEqual(['amount', 'name']);
      expect(plan.dropped).toEqual([]);

      withRuntime(next, (updated) => {
        const result = applyLocalStateRetention(updated, plan);
        expect(result.retained).toEqual([]);
        expect(result.dropped).toEqual([{ name: 'amount', reason: 'invalid' }, { name: 'name', reason: 'invalid' }]);
        expect(result.diagnostics.map((entry) => entry.code)).toEqual(['local.runtime.value', 'local.runtime.value']);
        expect(updated.getParameter('amount')).toBe(2);
        expect(updated.getParameter('name')).toBe('Ann');
      });
    });
  });

  it('rechecks step, email and date constraints while keeping other values', () => {
    const firstSource = `${AMOUNT_CONTROL}\n\n<number label="Step" bind="stepAmount" initial="2" step="1">\n\n<input label="Email" bind="email">\n\n<date label="Day" bind="day" initial="2026-10-22">\n\n<toggle label="Enabled" bind="enabled">`;
    const first = compile(firstSource);
    withRuntime(first, (runtime) => {
      expect(runtime.setParameter('amount', 8)).toEqual([]);
      expect(runtime.setParameter('stepAmount', 3)).toEqual([]);
      expect(runtime.setParameter('email', 'not-an-email')).toEqual([]);
      expect(runtime.setParameter('day', '2026-11-01')).toEqual([]);
      expect(runtime.setParameter('enabled', true)).toEqual([]);

      const next = compile(firstSource
        .replace('max="20"', 'max="10"')
        .replace('step="1"', 'step="2"')
        .replace('label="Email"', 'label="Email" type="email"')
        .replace('label="Day"', 'label="Day" max="2026-10-31"'));
      const plan = planFrom(first, runtime, next);
      expect(plan.retained).toEqual(['amount', 'day', 'email', 'enabled', 'stepAmount']);

      withRuntime(next, (updated) => {
        const result = applyLocalStateRetention(updated, plan);
        expect(result.retained).toEqual(['amount', 'enabled']);
        expect(result.dropped).toEqual([
          { name: 'day', reason: 'invalid' },
          { name: 'email', reason: 'invalid' },
          { name: 'stepAmount', reason: 'invalid' },
        ]);
        expect(updated.snapshot().state).toMatchObject({
          amount: 8, stepAmount: 2, email: '', day: '2026-10-22', enabled: true,
        });
      });
    });
  });

  it('keeps select labels but rejects choices removed from the new document', () => {
    const firstSource = '<select bind="flavour" initial="a" label="Before"><option value="a">A</option><option value="b">B</option></select>';
    const first = compile(firstSource);
    withRuntime(first, (runtime) => {
      expect(runtime.setParameter('flavour', 'b')).toEqual([]);

      const renamed = compile(firstSource.replace('Before', 'After').replace('>B<', '>Better<'));
      const renamedPlan = planFrom(first, runtime, renamed);
      expect(renamedPlan.retained).toEqual(['flavour']);
      withRuntime(renamed, (renamedRuntime) => {
        expect(applyLocalStateRetention(renamedRuntime, renamedPlan).diagnostics).toEqual([]);
        expect(renamedRuntime.getParameter('flavour')).toBe('b');
      });

      const removed = compile(firstSource.replace('<option value="b">B</option>', ''));
      const removedPlan = planFrom(first, runtime, removed);
      expect(removedPlan.retained).toEqual(['flavour']);
      withRuntime(removed, (removedRuntime) => {
        const result = applyLocalStateRetention(removedRuntime, removedPlan);
        expect(result.retained).toEqual([]);
        expect(result.dropped).toEqual([{ name: 'flavour', reason: 'invalid' }]);
        expect(removedRuntime.getParameter('flavour')).toBe('a');
      });
    });
  });

  it('never retains anonymous controls, timers or positional checklist items', () => {
    const source = `${AMOUNT_CONTROL}\n\n<number label="Anonymous" initial="3">\n\n<timer label="Timer" bind="seconds" duration="60">\n\n<checklist label="Checklist" bind="done">\n- [ ] First\n- [ ] Second\n</checklist>`;
    const first = compile(source);
    withRuntime(first, (runtime) => {
      const anonymous = all(first.nodes).find((node) => node.name === 'number' && !node.attrs?.bind)!;
      expect(runtime.setParameter('amount', 9)).toEqual([]);
      expect(runtime.set(anonymous, 7)).toEqual([]);
      expect(runtime.setParameter('seconds', 27)).toEqual([]);
      expect(runtime.setParameter('done', ['item-2'])).toEqual([]);

      const next = compile(`# New heading\n\n${source}`);
      const plan = planFrom(first, runtime, next);
      expect(plan.retained).toEqual(['amount']);
      expect(plan.values).toEqual({ amount: 9 });
      expect(plan.dropped.map((entry) => entry.reason)).toEqual(['internal', 'unretainable', 'unretainable']);
      expect(plan.dropped.find((entry) => entry.name === 'seconds')?.reason).toBe('unretainable');
      expect(plan.dropped.find((entry) => entry.name === 'done')?.reason).toBe('unretainable');
      expect(plan.dropped.every((entry) => Object.isFrozen(entry))).toBe(true);

      withRuntime(next, (updated) => {
        expect(applyLocalStateRetention(updated, plan).diagnostics).toEqual([]);
        expect(updated.getParameter('amount')).toBe(9);
        const nextAnonymous = all(next.nodes).find((node) => node.name === 'number' && !node.attrs?.bind)!;
        expect(updated.get(nextAnonymous)).toBe(3);
        expect(updated.getParameter('seconds')).toBe(60);
        expect(updated.getParameter('done')).toEqual([]);
      });
    });
  });

  it('retains and applies public slot bindings atomically', () => {
    const source = '<range-slider label="Range" bind-start="lo" bind-end="hi" initial-start="20" initial-end="60" min="0" max="100" step="1">';
    const first = compile(source);
    withRuntime(first, (runtime) => {
      expect(runtime.setParameters({ lo: 30, hi: 70 })).toEqual([]);
      const next = compile(`# Updated\n\n${source}`);
      const plan = planFrom(first, runtime, next);
      expect(plan.retained).toEqual(['hi', 'lo']);
      expect(plan.values).toEqual({ hi: 70, lo: 30 });

      withRuntime(next, (updated) => {
        let calls = 0;
        updated.subscribe(() => { calls += 1; });
        expect(applyLocalStateRetention(updated, plan)).toEqual({ retained: ['hi', 'lo'], dropped: [], diagnostics: [] });
        expect(calls).toBe(1);
        expect(updated.snapshot().revision).toBe(1);
        expect(updated.getParameter('lo')).toBe(30);
        expect(updated.getParameter('hi')).toBe(70);
      });

      const narrowed = compile(source.replace('max="100"', 'max="60"'));
      const narrowedPlan = planFrom(first, runtime, narrowed);
      expect(narrowedPlan.retained).toEqual(['hi', 'lo']);
      withRuntime(narrowed, (narrowedRuntime) => {
        const result = applyLocalStateRetention(narrowedRuntime, narrowedPlan);
        expect(result.retained).toEqual(['lo']);
        expect(result.dropped).toEqual([{ name: 'hi', reason: 'invalid' }]);
        expect(narrowedRuntime.getParameter('lo')).toBe(30);
        expect(narrowedRuntime.getParameter('hi')).toBe(60);
      });
    });
  });
});

describe('document updates with dynamically narrowed values', () => {
  const NARROWED = [
    '<slider bind="a" label="A" initial="5" min="0" max="10">',
    '<number bind="b" label="B" initial="1" min="0" max="{{ a }}">',
    'para',
  ].join('\n');

  function narrowedRuntime(): LocalRuntime {
    const runtime = createLocalRuntime(compile(NARROWED));
    expect(runtime.setParameter('a', 10)).toEqual([]);
    expect(runtime.setParameter('b', 9)).toEqual([]);
    expect(runtime.setParameter('a', 5)).toEqual([]);
    expect(runtime.getParameter('b')).toBe(9);
    return runtime;
  }

  it('keeps a value narrowed by a dependency across a prose-only edit', () => {
    const runtime = narrowedRuntime();
    try {
      const report = updateLocalRuntime(runtime, compile(`${NARROWED}\n\nmore prose`), { notify: false });
      expect(report).toMatchObject({ ok: true, dropped: [], retained: ['a', 'b'] });
      expect(runtime.getParameters()).toMatchObject({ a: 5, b: 9 });
    } finally {
      runtime.dispose();
    }
  });

  it('keeps a narrowed value when prose is inserted before the controls', () => {
    const runtime = narrowedRuntime();
    try {
      const report = updateLocalRuntime(runtime, compile(`# Title\n\nIntro **text** {{ a }}\n\n${NARROWED}`), { notify: false });
      expect(report).toMatchObject({ ok: true, dropped: [] });
      expect(runtime.getParameters()).toMatchObject({ a: 5, b: 9 });
    } finally {
      runtime.dispose();
    }
  });

  it('still resets values when the constraint definition itself changes', () => {
    const runtime = narrowedRuntime();
    try {
      const report = updateLocalRuntime(runtime, compile(NARROWED.replace('max="{{ a }}"', 'max="5"')), { notify: false });
      expect(report).toMatchObject({ ok: true, dropped: [{ name: 'b', reason: 'invalid' }] });
      expect(runtime.getParameters()).toMatchObject({ a: 5, b: 1 });
    } finally {
      runtime.dispose();
    }

    withRuntime(compile(NARROWED), (literal) => {
      expect(literal.setParameter('a', 9)).toEqual([]);
      const report = updateLocalRuntime(literal, compile(NARROWED.replace('max="10"', 'max="5"')), { notify: false });
      expect(report).toMatchObject({ ok: true, dropped: [{ name: 'a', reason: 'invalid' }] });
      expect(literal.getParameters()).toMatchObject({ a: 5, b: 1 });
    });
  });
});

describe('retention fallback with dependent values', () => {
  const source = (option: string) => [
    '<number bind="b" label="B" initial="1" min="0" max="{{ z }}">',
    '<slider bind="z" label="Z" initial="5" min="0" max="10">',
    '<select bind="c" label="C">',
    '<option value="x">X</option>',
    `<option value="${option}">O</option>`,
    '</select>',
  ].join('\n');

  it('keeps a value whose constraint depends on another retained value', () => {
    const first = compile(source('y'));
    const next = compile(source('w'));
    withRuntime(first, (before) => {
      withRuntime(next, (after) => {
        expect(before.setParameter('z', 10)).toEqual([]);
        expect(before.setParameter('b', 9)).toEqual([]);
        expect(before.setParameter('c', 'y')).toEqual([]);
        const result = applyLocalStateRetention(after, planFrom(first, before, next));
        expect(result.retained).toEqual(['b', 'z']);
        expect(result.dropped).toEqual([{ name: 'c', reason: 'invalid' }]);
        expect(after.getParameters()).toEqual({ b: 9, c: 'x', z: 10 });
      });
    });
  });
});

describe('in-place runtime document updates', () => {
  it('patches standalone numeric control labels and retains state and canonical source ranges', () => {
    const session = createLocalCompileSession();
    const source = `${AMOUNT_CONTROL}\n<slider bind="other" label="Other" initial="3">`;
    const first = session.compileShared(source);
    if (!first.ok) throw new Error('Invalid control fixture');
    try {
      withRuntime(first.document, (runtime) => {
        const from = first.document.nodes[0];
        expect(runtime.set(from, 7)).toEqual([]);
        const initial = runtime.snapshot();
        for (const label of ['Number', 'A longer number', '数值']) {
          const nextSource = source.replace('Amount', label);
          const next = session.compileShared(nextSource);
          expect(next).toEqual(compileLocal(nextSource));
          if (!next.ok) throw new Error('Invalid label fixture');
          expect(session.stats.compiledBlocks).toBe(1);
          expect(next.document.bindings).toBe(first.document.bindings);
          expect(updateLocalRuntime(runtime, next.document).retained).toEqual(['amount', 'other']);
          expect(runtime.get(from)).toBe(7);
          expect(runtime.snapshot().state).toBe(initial.state);
          expect(runtime.set(first.document.nodes[1], 10_000)[0].range.start).toBe(next.document.nodes[1].range.start);
        }
        const changedInitial = source.replace('initial="2"', 'initial="6"');
        const next = session.compileShared(changedInitial);
        expect(next).toEqual(compileLocal(changedInitial));
        if (!next.ok) throw new Error('Invalid initial fixture');
        expect(updateLocalRuntime(runtime, next.document).ok).toBe(true);
        expect(runtime.get(from)).toBe(6);
        const invalid = source.replace('Amount', '');
        expect(session.compileShared(invalid)).toEqual(compileLocal(invalid));
      });
    } finally {
      session.dispose();
    }
  });

  it('keeps snapshots immutable across unread writes, resets and document adoption', () => {
    const first = compile(AMOUNT_CONTROL);
    withRuntime(first, (runtime) => {
      const node = control(first, 'amount');
      const initial = runtime.snapshot();
      let notifications = 0;
      runtime.subscribe(() => { notifications++; });
      expect(runtime.set(node, 4)).toEqual([]);
      expect(runtime.set(node, 7)).toEqual([]);
      expect(runtime.evaluate('amount * 2')).toBe(14);
      expect(runtime.set(node, 7)).toEqual([]);
      expect(runtime.set(node, 99)).toHaveLength(1);
      const changed = runtime.snapshot();
      expect(changed).toBe(runtime.snapshot());
      expect(changed).toEqual({ revision: initial.revision + 2, state: { amount: 7 } });
      expect(initial.state.amount).toBe(2);
      expect(Object.isFrozen(changed.state)).toBe(true);
      expect(notifications).toBe(2);

      runtime.reset(node);
      expect(runtime.snapshot().state.amount).toBe(2);
      expect(changed.state.amount).toBe(7);

      const next = compile(`${AMOUNT_CONTROL}\n\n<computed name="double" value="{{ amount * 2 }}">`);
      expect(updateLocalRuntime(runtime, next).ok).toBe(true);
      expect(runtime.set(control(next, 'amount'), 9)).toEqual([]);
      expect(runtime.snapshot().state.double).toBe(18);
    });
  });

  it('keeps runtime identity, subscriptions and values across a prose edit', () => {
    const first = compile(`${AMOUNT_CONTROL}\n\nTotal: {{ amount * 2 }}`);
    withRuntime(first, (runtime) => {
      let calls = 0;
      runtime.subscribe(() => { calls += 1; });
      expect(runtime.setParameter('amount', 11)).toEqual([]);
      expect(calls).toBe(1);
      const revisionBefore = runtime.snapshot().revision;
      const publicSnapshot = runtime.snapshot();

      const next = compile(`# Revised prose\n\n${AMOUNT_CONTROL}\n\nTotal: {{ amount * 2 }}`);
      const report = updateLocalRuntime(runtime, next, { notify: false });
      expect(report).toMatchObject({
        ok: true, changed: true, retained: ['amount'], dropped: [], diagnostics: [], revision: revisionBefore + 1,
      });
      expect(runtime.document).toBe(next);
      expect(runtime.document).not.toBe(first);
      expect(runtime.get(control(next, 'amount'))).toBe(11);
      expect(runtime.evaluate('amount * 2')).toBe(22);
      expect(calls).toBe(1);
      expect(publicSnapshot.state.amount).toBe(11);
      expect(Object.isFrozen(publicSnapshot.state)).toBe(true);
      expect(runtime.snapshot()).not.toBe(publicSnapshot);

      notifyLocalRuntime(runtime);
      expect(calls).toBe(2);
    });
  });

  it('notifies subscribers by default', () => {
    withRuntime(compile(AMOUNT_CONTROL), (runtime) => {
      let calls = 0;
      runtime.subscribe(() => { calls += 1; });
      expect(updateLocalRuntime(runtime, compile(`Preamble\n\n${AMOUNT_CONTROL}`)).ok).toBe(true);
      expect(calls).toBe(1);
    });
  });

  it('resets removed, renamed, retyped and re-initialised bindings only', () => {
    withRuntime(compile(`${AMOUNT_CONTROL}\n\n${NAME_CONTROL}`), (runtime) => {
      expect(runtime.setParameter('amount', 13)).toEqual([]);
      expect(runtime.setParameter('name', 'Bea')).toEqual([]);

      const reinitialised = compile(`${AMOUNT_CONTROL.replace('initial="2"', 'initial="4"')}\n\n${NAME_CONTROL}`);
      const report = updateLocalRuntime(runtime, reinitialised, { notify: false });
      expect(report).toMatchObject({ ok: true, retained: ['name'], dropped: [{ name: 'amount', reason: 'initial' }] });
      expect(runtime.getParameter('amount')).toBe(4);
      expect(runtime.getParameter('name')).toBe('Bea');

      const retyped = compile(`${AMOUNT_CONTROL.replace('initial="2"', 'initial="4"')}\n\n<slider label="Name" bind="name" initial="0">`);
      expect(updateLocalRuntime(runtime, retyped, { notify: false }).dropped).toEqual([{ name: 'name', reason: 'type' }]);
      expect(runtime.getParameter('name')).toBe(0);

      expect(updateLocalRuntime(runtime, compile('Removed control'), { notify: false }).dropped).toEqual([
        { name: 'amount', reason: 'unknown' },
        { name: 'name', reason: 'unknown' },
      ]);
      expect(runtime.parameterNames()).toEqual([]);
      expect(runtime.snapshot().state).toEqual({});
    });
  });

  it('falls back to the new initial when the new constraints reject a value', () => {
    withRuntime(compile(`${AMOUNT_CONTROL}\n\n${NAME_CONTROL}`), (runtime) => {
      expect(runtime.setParameter('amount', 15)).toEqual([]);
      expect(runtime.setParameter('name', 'A rather long name')).toEqual([]);

      const narrowed = compile(
        `${AMOUNT_CONTROL.replace('max="20"', 'max="10"')}\n\n<input label="Name" bind="name" initial="Ann" max-length="4">`,
      );
      const report = updateLocalRuntime(runtime, narrowed, { notify: false });
      expect(report.ok).toBe(true);
      expect(report.retained).toEqual([]);
      expect(report.dropped).toEqual([{ name: 'amount', reason: 'invalid' }, { name: 'name', reason: 'invalid' }]);
      expect(report.diagnostics.map((entry) => entry.code)).toEqual(['local.runtime.value', 'local.runtime.value']);
      expect(runtime.getParameter('amount')).toBe(2);
      expect(runtime.getParameter('name')).toBe('Ann');
    });
  });

  it('keeps multi-slot ranges globally ordered while retaining what still fits', () => {
    const slider = '<range-slider label="Range" bind-start="lo" bind-end="hi" initial-start="20" initial-end="60" min="0" max="100" step="1">';
    withRuntime(compile(slider), (runtime) => {
      expect(runtime.setParameters({ lo: 30, hi: 70 })).toEqual([]);
      expect(updateLocalRuntime(runtime, compile(`Updated prose\n\n${slider}`), { notify: false }).retained)
        .toEqual(['hi', 'lo']);
      expect(runtime.getParameter('lo')).toBe(30);
      expect(runtime.getParameter('hi')).toBe(70);

      const report = updateLocalRuntime(runtime, compile(slider.replace('initial-end="60"', 'initial-end="20"')), { notify: false });
      expect(report).toMatchObject({ ok: true, dropped: [{ name: 'hi', reason: 'initial' }, { name: 'lo', reason: 'invalid' }] });
      expect(runtime.getParameter('lo')).toBe(20);
      expect(runtime.getParameter('hi')).toBe(20);
    });
  });

  it('recomputes constants, computed values and validation ranges for the new document', () => {
    const rule = '<validation when="{{ n > 0 }}" message="N must be positive" fields="n">';
    const first = compile([
      '<const name="step" value="{{ 10 }}">',
      '<computed name="triple" value="{{ n * 3 }}">',
      '<number bind="n" label="N" initial="1" min="0" max="100">',
      rule,
    ].join('\n'));
    withRuntime(first, (runtime) => {
      expect(runtime.setParameter('n', 0)).toEqual([]);
      const failing = runtime.validate();
      expect(failing).toHaveLength(1);
      expect(failing[0].range).toEqual(first.validations![0].range);

      const next = compile([
        'Leading prose that moves every range.',
        '',
        '<const name="step" value="{{ 20 }}">',
        '<computed name="triple" value="{{ n * 4 }}">',
        '<number bind="n" label="N" initial="1" min="0" max="100">',
        rule,
      ].join('\n'));
      expect(updateLocalRuntime(runtime, next, { notify: false })).toMatchObject({ ok: true, retained: ['n'] });
      expect(runtime.evaluate('step')).toBe(20);
      expect(runtime.evaluate('triple')).toBe(0);
      expect(runtime.getParameter('n')).toBe(0);

      const moved = runtime.validate();
      expect(moved).toHaveLength(1);
      expect(moved[0].range).toEqual(next.validations![0].range);
      expect(moved[0].range.start).not.toBe(failing[0].range.start);
    });
  });

  it('isolates a failing computation introduced by the new document', () => {
    withRuntime(compile('<computed name="ratio" value="{{ 100 / n }}">\n<number bind="n" label="N" initial="2">\n\n{{ n + 1 }}'), (runtime) => {
      expect(runtime.evaluate('ratio')).toBe(50);
      const next = compile('<computed name="ratio" value="{{ 100 / (n - 2) }}">\n<number bind="n" label="N" initial="2">\n\n{{ 1 + 1 }}');
      expect(updateLocalRuntime(runtime, next, { notify: false }).ok).toBe(true);
      expect(() => runtime.evaluate('ratio')).toThrow();
      expect(runtime.evaluate('1 + 1')).toBe(2);
    });
  });

  it('behaves conservatively for removed, anonymous and stateful controls', () => {
    const first = compile(`${AMOUNT_CONTROL}\n\n<number label="Anonymous" initial="3">\n\n<timer label="Timer" bind="seconds" duration="60">\n\n<checklist label="Checklist" bind="done">\n- [ ] First\n</checklist>`);
    withRuntime(first, (runtime) => {
      const anonymous = all(first.nodes).find((node) => node.name === 'number' && !node.attrs?.bind)!;
      expect(runtime.setParameter('amount', 9)).toEqual([]);
      expect(runtime.set(anonymous, 7)).toEqual([]);
      expect(runtime.setParameter('seconds', 27)).toEqual([]);
      expect(runtime.setParameter('done', ['item-1'])).toEqual([]);

      const next = compile(`# New heading\n\n${first.source}`);
      const report = updateLocalRuntime(runtime, next, { notify: false });
      expect(report.retained).toEqual(['amount']);
      expect(report.dropped.find((entry) => entry.name === 'seconds')?.reason).toBe('unretainable');
      expect(report.dropped.find((entry) => entry.name === 'done')?.reason).toBe('unretainable');
      const nextAnonymous = all(next.nodes).find((node) => node.name === 'number' && !node.attrs?.bind)!;
      expect(runtime.get(nextAnonymous)).toBe(3);
      expect(runtime.getParameter('seconds')).toBe(60);
      expect(runtime.getParameter('done')).toEqual([]);
    });
  });

  it('rejects unusable documents, foreign runtimes and disposed runtimes', () => {
    const document = compile(AMOUNT_CONTROL);
    const runtime = createLocalRuntime(document);
    try {
      const invalid = { ...document, syntax: 'remote' } as unknown as LocalDocument;
      expect(updateLocalRuntime(runtime, invalid, { notify: false })).toMatchObject({ ok: false, changed: false });
      expect(runtime.document).toBe(document);
      expect(() => updateLocalRuntime({} as LocalRuntime, document)).toThrow(TypeError);
    } finally {
      runtime.dispose();
    }
    expect(() => updateLocalRuntime(runtime, document)).toThrow(/disposed/);
  });

  it('can drive repeated edits from one compile session', () => {
    const session = createLocalCompileSession();
    try {
      withRuntime(compile(AMOUNT_CONTROL), (runtime) => {
        let source = `${AMOUNT_CONTROL}\n\nOne`;
        for (let index = 0; index < 6; index += 1) {
          source += `\n\nParagraph ${index}`;
          const result = session.compile(source);
          if (!result.ok) throw new Error('Expected a successful compile');
          expect(updateLocalRuntime(runtime, result.document, { notify: false }).ok).toBe(true);
        }
        expect(runtime.getParameter('amount')).toBe(2);
        expect(runtime.document.source).toBe(source);
      });
    } finally {
      session.dispose();
    }
  });
});

/* ------------------------------------------------------------------ */
/* External read-only data & dynamic input constraints                */
/* ------------------------------------------------------------------ */

describe('external read-only data', () => {
  const PRICE_SOURCE = [
    '<external name="exchangeRate" type="number">',
    '<computed name="priceCny" value="{{ priceUsd * exchangeRate }}">',
    '<number bind="priceUsd" label="USD" initial="129" min="0" max="1000">',
    '',
    'Price: {{ priceCny }} CNY',
    '',
    'USD: {{ priceUsd }}',
  ].join('\n');

  it('compiles declarations and evaluates computations against host values', () => {
    const document = compile(PRICE_SOURCE);
    expect(document.externals).toMatchObject({ exchangeRate: { name: 'exchangeRate', type: 'number' } });
    expect(Object.keys(document.bindings)).toEqual(['priceUsd']);
    expect(all(document.nodes).some((node) => node.name === 'external')).toBe(false);

    const runtime = createLocalRuntime(document, { externalValues: { exchangeRate: 7.2 } });
    try {
      expect(runtime.evaluate('priceCny')).toBeCloseTo(928.8, 10);
      expect(runtime.text('Price: {{ priceCny }} CNY')).toMatch(/Price: 928\.8/);
      expect(runtime.getParameters()).toEqual({ priceUsd: 129 });
      expect(runtime.getExternalValues()).toEqual({ exchangeRate: 7.2 });
      expect(runtime.snapshot().state.priceUsd).toBe(129);
      expect(runtime.snapshot().state.exchangeRate).toBe(7.2);
      expect(runtime.snapshot().state.priceCny).toBeCloseTo(928.8, 10);
      const file = exportLocalState(runtime);
      expect(file.parameters).toEqual({ priceUsd: 129 });
      expect(file.syntax).toBe('local-draft-4');
    } finally {
      runtime.dispose();
    }
  });

  it('updates externals atomically without touching reader parameters', () => {
    const document = compile(PRICE_SOURCE);
    const runtime = createLocalRuntime(document, { externalValues: { exchangeRate: 7.2 } });
    try {
      const before = runtime.snapshot().revision;
      expect(runtime.setExternalValues({ exchangeRate: 7.3 })).toEqual([]);
      expect(runtime.snapshot().revision).toBe(before + 1);
      expect(runtime.evaluate('priceCny')).toBeCloseTo(941.7, 10);
      expect(runtime.getParameters()).toEqual({ priceUsd: 129 });

      const current = runtime.snapshot().revision;
      expect(runtime.setExternalValues({ exchangeRate: 7.3 })).toEqual([]);
      expect(runtime.snapshot().revision).toBe(current);

      expect(runtime.setExternalValues({ exchangeRate: '7.4' as unknown as number })[0]?.code)
        .toBe('local.runtime.external');
      expect(runtime.snapshot().revision).toBe(current);
      expect(runtime.getExternalValues()).toEqual({ exchangeRate: 7.3 });

      expect(runtime.setExternalValues({ unknown: 1 })[0]?.code).toBe('local.runtime.external');
      expect(runtime.snapshot().revision).toBe(current);
    } finally {
      runtime.dispose();
    }
  });

  it('keeps missing values local and recovers when data arrives', () => {
    withRuntime(compile(PRICE_SOURCE), (runtime) => {
      expect(runtime.evaluate('priceUsd')).toBe(129);
      expect(() => runtime.evaluate('priceCny')).toThrow();
      expect(runtime.snapshot().state).not.toHaveProperty('priceCny');
      expect(runtime.getExternal('exchangeRate')).toBeUndefined();

      expect(runtime.setExternalValues({ exchangeRate: 7.2 })).toEqual([]);
      expect(runtime.evaluate('priceCny')).toBeCloseTo(928.8, 10);
    });
  });

  it('rejects writes to external names through the parameter API', () => {
    const runtime = createLocalRuntime(compile(PRICE_SOURCE), { externalValues: { exchangeRate: 7.2 } });
    try {
      expect(runtime.parameterNames()).toEqual(['priceUsd']);
      expect(runtime.getParameter('exchangeRate')).toBeUndefined();
      expect(runtime.setParameter('exchangeRate', 8)[0]?.code).toBe('local.runtime.parameter');
    } finally {
      runtime.dispose();
    }
  });

  it('defensively copies array externals', () => {
    const document = compile([
      '<external name="inventory" type="number-array">',
      '<computed name="total" value="{{ sum(inventory) }}">',
      '{{ total }}',
    ].join('\n'));
    const values = { inventory: [1, 2, 3] };
    const runtime = createLocalRuntime(document, { externalValues: values });
    try {
      values.inventory.push(99);
      expect(runtime.getExternalValues().inventory).toEqual([1, 2, 3]);
      (runtime.getExternal('inventory') as number[]).push(99);
      expect(runtime.getExternalValues().inventory).toEqual([1, 2, 3]);
      expect(runtime.evaluate('total')).toBe(6);
      expect(runtime.setExternalValues({ inventory: [4, 5] })).toEqual([]);
      expect(runtime.evaluate('total')).toBe(9);
    } finally {
      runtime.dispose();
    }
  });

  it('reports declaration errors', () => {
    expect(codes('<external name="rate" type="number">\n<number bind="rate" label="R">')).toContain('local.external.duplicate');
    expect(codes('<external name="rate" type="number">\n<external name="rate" type="number">')).toContain('local.external.duplicate');
    expect(codes('<external name="rate" type="text">')).toContain('local.external.type');
    expect(codes('<external name="pi" type="number">')).toContain('local.external.reserved');
    expect(codes('<external name="1bad" type="number">')).toContain('local.external.name');
    expect(codes('<panel><external name="rate" type="number"></panel>')).toContain('local.external.placement');
    expect(codes('<external name="rate" type="number">\n<computed name="rate" value="{{ 1 }}">')).toContain('local.computation.duplicate');
    expect(codes('<external name="rate" type="number">\n<const name="fixed" value="{{ rate }}">')).toContain('local.computation.const');
  });

  it('treats externals as read-only declarations for state files', () => {
    const document = compile(PRICE_SOURCE);
    expect(document.bindings).not.toHaveProperty('exchangeRate');
    expect(document.initialState).not.toHaveProperty('exchangeRate');
    expect(find(document, 'number').attrs?.bind).toBe('priceUsd');
  });
});

describe('dynamic input constraints', () => {
  const ROOMS = [
    '<number bind="rooms" label="Rooms" initial="2" min="1" max="5">',
    '<number bind="guests" label="Guests" initial="6" min="1" max="{{ rooms * 4 }}">',
  ].join('\n');

  it('recomputes transitive computed bounds against an atomic prospective batch', () => {
    const document = compile([
      '<number bind="rooms" label="Rooms" initial="2" min="1" max="5">',
      '<computed name="capacity" value="{{ rooms * 4 }}">',
      '<computed name="limit" value="{{ capacity }}">',
      '<number bind="guests" label="Guests" initial="6" min="1" max="{{ limit }}">',
    ].join('\n'));
    withRuntime(document, (runtime) => {
      const before = runtime.snapshot();
      expect(runtime.setParameters({ rooms: 1, guests: 6 })).not.toEqual([]);
      expect(runtime.snapshot()).toBe(before);
      expect(runtime.setParameters({ rooms: 3, guests: 10 })).toEqual([]);
      expect(runtime.snapshot().state).toMatchObject({ rooms: 3, guests: 10, limit: 12 });
    });
  });

  it('rejects prospective computed failures without retaining their old values', () => {
    const document = compile([
      '<number bind="divisor" label="Divisor" initial="2">',
      '<computed name="limit" value="{{ 10 / divisor }}">',
      '<number bind="n" label="N" initial="1" max="{{ limit }}">',
    ].join('\n'));
    withRuntime(document, (runtime) => {
      const before = runtime.snapshot();
      expect(runtime.setParameters({ divisor: 0, n: 2 })).not.toEqual([]);
      expect(runtime.snapshot()).toBe(before);
    });
  });

  it.each(['number', 'slider'])('uses the dynamic min as the %s step base', (component) => {
    const document = compile([
      '<external name="offset" type="number">',
      `<${component} bind="n" label="N" initial="1" min="{{ offset }}" max="10" step="1">`,
    ].join('\n'));
    const runtime = createLocalRuntime(document, { externalValues: { offset: 0.5 } });
    try {
      expect(runtime.setParameter('n', 1.5)).toEqual([]);
      const before = runtime.snapshot();
      expect(runtime.setParameter('n', 2)).not.toEqual([]);
      expect(runtime.snapshot()).toBe(before);
      expect(runtime.set(find(document, component), 2.5)).toEqual([]);
      expect(runtime.setExternalValues({ offset: 0.25 })).toEqual([]);
      expect(runtime.setParameter('n', 2.25)).toEqual([]);
    } finally {
      runtime.dispose();
    }
  });

  it('defers initial step alignment until a dynamic min is available', () => {
    const document = compile('<external name="offset" type="number">\n<number bind="n" label="N" initial="1.5" min="{{ offset }}" step="1">');
    const runtime = createLocalRuntime(document, { externalValues: { offset: 0.5 } });
    try {
      expect(runtime.getParameter('n')).toBe(1.5);
      expect(runtime.setParameter('n', 1.5)).toEqual([]);
    } finally {
      runtime.dispose();
    }
  });

  it('records dynamic bounds without freezing them into the binding', () => {
    const document = compile(ROOMS);
    expect(document.bindings.guests.min).toBe(1);
    expect(document.bindings.guests.max).toBeUndefined();
    expect(document.dynamicConstraints?.[find(document, 'number', 1).id]).toMatchObject({ max: { source: 'rooms * 4' } });
    expect(document.dependencies?.[find(document, 'number', 1).id]).toContain('rooms');
  });

  it('keeps an existing value when a dependency narrows the range', () => {
    const document = compile(ROOMS);
    withRuntime(document, (runtime) => {
      const [rooms, guests] = [find(document, 'number'), find(document, 'number', 1)];
      expect(runtime.set(rooms, 1)).toEqual([]);
      expect(runtime.get(guests)).toBe(6);
      expect(runtime.set(guests, 6).map((item) => item.code)).toEqual(['local.runtime.value']);
      expect(runtime.get(guests)).toBe(6);
      expect(runtime.set(guests, 4)).toEqual([]);
      expect(runtime.get(guests)).toBe(4);
      expect(runtime.set(rooms, 2)).toEqual([]);
      expect(runtime.get(guests)).toBe(4);
    });
  });

  it('validates new writes against prospective values in one atomic batch', () => {
    withRuntime(compile(ROOMS), (runtime) => {
      expect(runtime.setParameters({ rooms: 1, guests: 6 }).map((item) => item.code)).toEqual(['local.runtime.value']);
      expect(runtime.getParameters()).toMatchObject({ rooms: 2, guests: 6 });
      expect(runtime.setParameters({ rooms: 1, guests: 4 })).toEqual([]);
      expect(runtime.getParameters()).toMatchObject({ rooms: 1, guests: 4 });
    });
  });

  it('applies dynamic date bounds and required', () => {
    const document = compile([
      '<toggle bind="business" label="Business" initial="true">',
      '<date bind="departure" label="Departure" initial="2026-11-10">',
      '<date bind="return" label="Return" initial="2026-11-12" min="{{ departure }}" required="{{ business }}">',
      '<input bind="company" label="Company" required="{{ business }}">',
    ].join('\n'));
    withRuntime(document, (runtime) => {
      const [business, departure, back, company] = [
        find(document, 'toggle'), find(document, 'date'), find(document, 'date', 1), find(document, 'input'),
      ];
      expect(runtime.set(back, '2026-11-01').map((item) => item.code)).toEqual(['local.runtime.value']);
      expect(runtime.get(back)).toBe('2026-11-12');
      expect(runtime.set(back, '2026-11-11')).toEqual([]);
      expect(runtime.set(company, '').map((item) => item.code)).toEqual(['local.runtime.value']);
      expect(runtime.set(business, false)).toEqual([]);
      expect(runtime.set(company, '')).toEqual([]);
      expect(runtime.set(departure, '2026-11-20')).toEqual([]);
      expect(runtime.get(back)).toBe('2026-11-11');
    });
  });

  it('reports invalid dynamic bounds and failing expressions atomically', () => {
    const document = compile([
      '<number bind="low" label="Low" initial="1">',
      '<number bind="value" label="Value" initial="3" min="{{ low + 4 }}" max="{{ low + 1 }}">',
      '<number bind="fragile" label="Fragile" initial="1" max="{{ 10 / divisor }}">',
      '<number bind="divisor" label="Divisor" initial="0">',
    ].join('\n'));
    withRuntime(document, (runtime) => {
      const [value, fragile] = [find(document, 'number', 1), find(document, 'number', 2)];
      expect(runtime.set(value, 3).map((item) => item.code)).toEqual(['local.runtime.value']);
      expect(runtime.get(value)).toBe(3);
      const before = runtime.snapshot().revision;
      expect(runtime.set(fragile, 2).map((item) => item.code)).toEqual(['local.runtime.value']);
      expect(runtime.snapshot().revision).toBe(before);
      expect(runtime.get(fragile)).toBe(1);
    });
  });

  it('requires shared controls to declare the same dynamic expression', () => {
    expect(codes([
      '<number bind="n" label="A" min="{{ floor }}" max="10">',
      '<number bind="n" label="B" min="0" max="10">',
      '<number bind="floor" label="Floor" initial="1">',
    ].join('\n'))).toContain('local.binding.constraint');

    expect(codes([
      '<date bind="start" label="Start">',
      '<date bind="end" label="A" min="{{ start }}">',
      '<date bind="end" label="B">',
    ].join('\n'))).toContain('local.binding.constraint');
  });

  it('rejects dynamic attributes with the wrong expression type', () => {
    const result = compileLocal([
      '<number bind="n" label="N" max="{{ \'five\' }}">',
      '<date bind="d" label="D" min="{{ 5 }}">',
      '<input bind="t" label="T" required="{{ 1 }}">',
      '<toggle bind="flag" label="F">',
    ].join('\n'));
    expect(result.ok).toBe(false);
    expect(result.diagnostics.filter((d) => d.code === 'local.type')).toHaveLength(3);
  });

  it('does not modify reset values that are invalid under current constraints', () => {
    const document = compile([
      '<panel title="Plan">',
      '<number bind="rooms" label="Rooms" initial="2" min="1" max="5">',
      '<number bind="guests" label="Guests" initial="6" min="1" max="{{ rooms * 4 }}">',
      '</panel>',
    ].join('\n'));
    withRuntime(document, (runtime) => {
      runtime.setParameter('guests', 3);
      expect(runtime.getParameter('guests')).toBe(3);
      runtime.reset(find(document, 'panel'));
      expect(runtime.getParameter('guests')).toBe(6);
      expect(runtime.getParameter('rooms')).toBe(2);
    });
  });
});

/* ------------------------------------------------------------------ */
/* Expression range & dateAdd regressions                             */
/* ------------------------------------------------------------------ */

function evalExpr(source: string): LocalValue {
  return compileExpression(source).evaluate({});
}

function exprFailure(run: () => unknown): LocalExpressionError {
  try {
    run();
  } catch (error) {
    if (error instanceof LocalExpressionError) return error;
    throw error;
  }
  throw new Error('Expected a LocalExpressionError.');
}

describe('range iterative construction', () => {
  const isStrictlyIncreasing = (values: readonly number[]) =>
    values.every((value, i) => i === 0 || value > values[i - 1]);

  it('returns exactly 10000 values when the division estimate rounds up', () => {
    const values = evalExpr('range(0, 8.9, 0.00089)') as number[];
    expect(values).toHaveLength(10_000);
    expect(values[0]).toBe(0);
    expect(values[9999]).toBe(0.00089 * 9999);
    expect(values[9999] < 8.9).toBe(true);
    expect(isStrictlyIncreasing(values)).toBe(true);
  });

  it('accepts exactly the item limit and rejects the 10,001st value', () => {
    const exact = evalExpr('range(0, 10000)') as number[];
    expect(exact).toHaveLength(10_000);
    expect(exact[9_999]).toBe(9_999);
    expect(exprFailure(() => evalExpr('range(0, 10001)')).code).toBe('expression-budget');
    expect(exprFailure(() => evalExpr('range(0, 8.90089, 0.00089)')).code).toBe('expression-budget');
  });

  it('compares represented values at the exclusive endpoint', () => {
    const values = evalExpr('range(0, 0.9, 0.3)') as number[];
    expect(values).toHaveLength(4);
    expect(values[2]).toBe(0.6);
    expect(values[3]).toBe(0.8999999999999999);
    expect(values[3] < 0.9).toBe(true);
    expect(evalExpr('range(0, 1, 0.9999999999999999)')).toEqual([0, 0.9999999999999999]);
    expect(evalExpr('range(0, 1, 0.9999999999999998)')).toHaveLength(2);
  });

  it('keeps the documented fractional boundaries', () => {
    expect(evalExpr('range(0, 0.3, 0.1)')).toHaveLength(3);
    expect(evalExpr('range(0, 1, 0.1)')).toHaveLength(10);
    expect(evalExpr('range(3, 0, -1)')).toEqual([3, 2, 1]);
    expect(evalExpr('range(0, 5, -1)')).toEqual([]);
    expect(evalExpr('range(-1, 1, 2)')).toEqual([-1]);
  });

  it('emits distinct representable values above 2^53', () => {
    const two = evalExpr('range(1e16, 10000000000000004, 2)') as number[];
    expect(two).toEqual([1e16, 1e16 + 2]);
    expect(new Set(two).size).toBe(2);

    const three = evalExpr('range(1e16, 10000000000000006, 2)') as number[];
    expect(three).toEqual([1e16, 1e16 + 2, 1e16 + 4]);
    expect(new Set(three).size).toBe(3);

    const negative = evalExpr('range(-1e16, -10000000000000006, -2)') as number[];
    expect(negative).toEqual([-1e16, -1e16 - 2, -1e16 - 4]);
    expect(new Set(negative).size).toBe(3);

    expect(evalExpr('range(1e16, 10000000000000002, 100)')).toEqual([1e16]);
  });

  it('rejects a step that cannot advance as a domain error', () => {
    const positive = exprFailure(() => evalExpr('range(1e16, 10000000000000004, 1)'));
    expect(positive.code).toBe('expression-domain');
    expect(positive.message).toMatch(/advance/i);

    const negative = exprFailure(() => evalExpr('range(-1e16, -10000000000000004, -1)'));
    expect(negative.code).toBe('expression-domain');
    expect(negative.message).toMatch(/advance/i);
  });

  it('rejects a non-finite generated value as a number error', () => {
    expect(exprFailure(() => evalExpr('range(1.7e308, 1.79e308, 1e308)')).code).toBe('expression-number');
  });
});

describe('dateAdd sub-millisecond amounts', () => {
  it('keeps negative fractions in the containing millisecond', () => {
    expect(evalExpr("dateAdd('1970-01-01', -0.5, 'milliseconds')")).toBe('1969-12-31');
    expect(evalExpr("dateAdd('2026-01-01', -0.5, 'milliseconds')")).toBe('2025-12-31');
  });

  it('keeps positive fractions on the starting day', () => {
    expect(evalExpr("dateAdd('1970-01-01', 0.5, 'milliseconds')")).toBe('1970-01-01');
    expect(evalExpr("dateAdd('2026-01-01', 0.5, 'milliseconds')")).toBe('2026-01-01');
  });

  it('keeps ordinary negative fractional day and hour offsets', () => {
    expect(evalExpr("dateAdd('2026-01-01', -0.5, 'days')")).toBe('2025-12-31');
    expect(evalExpr("dateAdd('2026-01-01', -1.5, 'days')")).toBe('2025-12-30');
    expect(evalExpr("dateAdd('2026-01-01', -0.75, 'hours')")).toBe('2025-12-31');
    expect(evalExpr("dateAdd('2026-01-02', -36.5, 'hours')")).toBe('2025-12-31');
  });

  it('rejects a sub-millisecond result outside the calendar range', () => {
    expect(exprFailure(() => evalExpr("dateAdd('0001-01-01', -0.5, 'milliseconds')")).code).toBe('expression-domain');
  });

  it('preserves the day boundary for offsets smaller than the epoch timestamp precision', () => {
    expect(evalExpr("dateAdd('2026-01-01', -0.00001, 'milliseconds')")).toBe('2025-12-31');
    expect(evalExpr("dateAdd('2026-01-01', 86399999.99999, 'milliseconds')")).toBe('2026-01-01');
    expect(evalExpr("dateAdd('2026-01-01', -5e-324, 'milliseconds')")).toBe('2025-12-31');
    expect(exprFailure(() => evalExpr("dateAdd('0001-01-01', -0.001, 'milliseconds')")).code).toBe('expression-domain');
  });
});

/* ------------------------------------------------------------------ */
/* Cross-field validation & diagnostic truncation                     */
/* ------------------------------------------------------------------ */

describe('cross-field validation rules', () => {
  const numeric = (label: string, bind: string, initial: number) =>
    `<number bind="${bind}" label="${label}" initial="${initial}" min="0" max="100">`;

  it('publishes serializable metadata and keeps the tag in the render tree', () => {
    const document = compile([
      numeric('Start', 'start', 5),
      numeric('End', 'end', 3),
      '<validation when="{{ end > start }}" message="End must follow start" fields="start end">',
    ].join('\n'));
    expect(document.validations).toHaveLength(1);
    const node = find(document, 'validation');
    expect(document.validations?.[0]).toMatchObject({
      nodeId: node.id,
      expression: 'end > start',
      dependencies: ['end', 'start'],
      message: 'End must follow start',
      fields: ['start', 'end'],
      range: node.range,
    });
    expect(() => structuredClone(document)).not.toThrow();
    expect(all(document.nodes).some((item) => item.name === 'validation')).toBe(true);
  });

  it('omits validations metadata when no rule is declared', () => {
    expect(compile(numeric('Only', 'only', 1)).validations).toBeUndefined();
  });

  it('validates when shape, field names, dependencies and the declaration budget', () => {
    expect(codes(`<validation when="true" message="m" fields="n">${numeric('N', 'n', 1)}`)).toContain('local.validation.when');
    expect(codes(`${numeric('N', 'n', 1)}<validation when="{{ n + 1 }}" message="m" fields="n">`)).toContain('local.type');
    expect(codes(`${numeric('N', 'n', 1)}<validation when="{{ missing > 0 }}" message="m" fields="n">`)).toContain('local.binding.unknown');
    expect(codes(`${numeric('N', 'n', 1)}<validation when="{{ n > 0 }}" message="m" fields="">`)).toContain('local.validation.fields');
    expect(codes(`${numeric('N', 'n', 1)}<validation when="{{ n > 0 }}" message="m" fields="n n">`)).toContain('local.validation.fields');
    expect(codes(`${numeric('N', 'n', 1)}<validation when="{{ n > 0 }}" message="m" fields="unknown">`)).toContain('local.validation.fields');
    expect(codes(['<computed name="readOnly" value="{{ 1 }}">', numeric('N', 'n', 1),
      '<validation when="{{ n > 0 }}" message="m" fields="readOnly">'].join('\n'))).toContain('local.validation.fields');
  });

  it('rejects rules inside inline content', () => {
    expect(codes(`${numeric('N', 'n', 1)}\n<badge>text <validation when="{{ n > 0 }}" message="m" fields="n"></badge>`))
      .toContain('local.validation.placement');
  });

  it('allows exactly 100 rules and rejects the 101st, including hidden rules', () => {
    const rule = '<validation when="{{ n > 0 }}" message="m" fields="n">';
    expect(compile([numeric('N', 'n', 0), ...Array.from({ length: 100 }, () => rule)].join('\n')).validations).toHaveLength(100);
    expect(codes([numeric('N', 'n', 0), ...Array.from({ length: 101 }, () => rule)].join('\n'))).toContain('local.validation.budget');
    expect(codes([
      numeric('N', 'n', 0), '<if when="{{ n > 5 }}">', ...Array.from({ length: 101 }, () => rule), '</if>',
    ].join('\n'))).toContain('local.validation.budget');
  });

  it('returns advisory failures without blocking writes and refreshes with the revision', () => {
    const document = compile([
      numeric('Start', 'start', 5),
      numeric('End', 'end', 3),
      '<validation when="{{ end > start }}" message="End must follow start ({{ start }}-{{ end }})" fields="start end">',
    ].join('\n'));
    withRuntime(document, (runtime) => {
      const end = find(document, 'number', 1);
      const start = find(document, 'number', 0);
      const failures = runtime.validate();
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({
        code: 'local.validation.failed',
        message: 'End must follow start (5-3)',
        range: find(document, 'validation').range,
        severity: 'error',
      });

      expect(runtime.set(end, 6)).toEqual([]);
      expect(runtime.validate()).toEqual([]);
      expect(runtime.set(start, 1)).toEqual([]);
      expect(runtime.validate()).toEqual([]);
      expect(runtime.set(end, 0)).toEqual([]);
      expect(runtime.validate()).toHaveLength(1);
    });
  });

  it('caches by revision and returns cloned diagnostics', () => {
    const document = compile([
      numeric('N', 'n', 0),
      '<validation when="{{ n > 0 }}" message="Positive" fields="n">',
    ].join('\n'));
    withRuntime(document, (runtime) => {
      const first = runtime.validate();
      const second = runtime.validate();
      expect(second).toEqual(first);
      expect(second).not.toBe(first);
      expect(second[0]).not.toBe(first[0]);
      expect(second[0].range).not.toBe(first[0].range);
      expect(second[0].details).not.toBe(first[0].details);
      first[0].message = 'mutated';
      first[0].range.start = 0;
      expect(runtime.validate()[0].message).toBe('Positive');
      expect(runtime.set(find(document, 'number'), 1)).toEqual([]);
      expect(runtime.validate()).toEqual([]);
    });
  });

  it('isolates expression failures, non-boolean results and a failing message template', () => {
    const document = compile([
      '<computed name="bad" value="{{ 1 / zero }}">',
      '<computed name="maybe" value="{{ budget > 0 ? true : null }}">',
      numeric('Zero', 'zero', 0),
      numeric('Budget', 'budget', 0),
      '<validation when="{{ 1 / zero > 0 }}" message="Zero {{ bad }}" fields="zero">',
      '<validation when="{{ budget > 0 }}" message="Budget {{ bad }}" fields="budget">',
      '<validation when="{{ maybe }}" message="Maybe" fields="budget">',
    ].join('\n'));
    withRuntime(document, (runtime) => {
      const failures = runtime.validate();
      expect(failures.map((d) => d.code)).toEqual([
        'local.validation.expression',
        'local.validation.failed',
        'local.validation.expression',
      ]);
      expect(failures[1].message).toBe('Validation failed.');
      expect(runtime.set(find(document, 'number', 0), 2)).toEqual([]);
      expect(runtime.validate().map((d) => d.code)).toEqual([
        'local.validation.failed',
        'local.validation.expression',
      ]);
    });
  });

  it('evaluates computed values before constraints and tracks reset/setMany commits', () => {
    const document = compile([
      '<computed name="double" value="{{ base * 2 }}">',
      numeric('Base', 'base', 2),
      '<range-slider bind-start="a" bind-end="b" label="Range" initial-start="0" initial-end="10">',
      '<validation when="{{ double <= 10 }}" message="Double {{ double }} is too large" fields="base a b">',
    ].join('\n'));
    withRuntime(document, (runtime) => {
      expect(runtime.validate()).toEqual([]);
      expect(runtime.set(find(document, 'number'), 6)).toEqual([]);
      expect(runtime.validate()[0].message).toBe('Double 12 is too large');
      expect(runtime.setMany(find(document, 'range-slider'), { start: 1, end: 9 })).toEqual([]);
      expect(runtime.validate()).toHaveLength(1);
      runtime.reset(find(document, 'number'));
      expect(runtime.validate()).toEqual([]);
    });
  });

  it('ignores malformed forged metadata and re-evaluates edited expressions', () => {
    const document = compile([
      numeric('N', 'n', 0),
      '<validation when="{{ n > 0 }}" message="Positive" fields="n">',
    ].join('\n'));
    document.validations?.push(null as never, { expression: 3 } as never);
    if (document.validations?.[0]) document.validations[0].expression = '1 / n > 0';
    withRuntime(document, (runtime) => {
      const failures = runtime.validate();
      expect(failures).toHaveLength(1);
      expect(failures[0].code).toBe('local.validation.expression');
    });
  });
});

describe('diagnostic text truncation', () => {
  const unpairedSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  it('never splits a surrogate pair at the diagnostic message budget', () => {
    const bounded = boundLocalDiagnosticMessage('x'.repeat(1998) + '😀' + 'tail'.repeat(10));
    expect(bounded.length).toBeLessThanOrEqual(2000);
    expect(bounded.endsWith('…')).toBe(true);
    expect(unpairedSurrogate.test(bounded)).toBe(false);
    expect(bounded).toBe(`${'x'.repeat(1998)}…`);
    expect(boundLocalDiagnosticMessage('x'.repeat(1997) + '😀' + 'tail')).toBe(`${'x'.repeat(1997)}😀…`);
  });

  it('keeps bounded diagnostic params and rendered text well-formed', () => {
    const details = localDiagnosticDetails('local.binding.unknown', { name: 'x'.repeat(254) + '😀' + 'tail' });
    const name = String(details.params?.name);
    expect(name).toBe(`${'x'.repeat(254)}…`);
    expect(unpairedSurrogate.test(name)).toBe(false);

    const formatted = formatLocalDiagnostic({
      code: 'host.custom',
      message: 'x'.repeat(1998) + '😀' + 'tail',
      severity: 'error',
      line: 1,
      column: 1,
      range: { start: 0, end: 0 },
    });
    expect(formatted).toBe(`${'x'.repeat(1998)}…`);
  });

  it('drops only a trailing high surrogate from a code-unit prefix', () => {
    expect(localCodeUnitPrefix('a😀b', 2)).toBe('a');
    expect(localCodeUnitPrefix('a😀b', 3)).toBe('a😀');
    expect(localCodeUnitPrefix('abc', 10)).toBe('abc');
    expect(localCodeUnitPrefix('abc', 0)).toBe('');
  });
});

/* ------------------------------------------------------------------ */
/* Preview subscriptions & author tool integration                    */
/* ------------------------------------------------------------------ */

describe('local preview subscriptions', () => {
  const subSource = [
    '<number bind="a" label="A" initial="1">',
    '<number bind="b" label="B" initial="2">',
    '',
    'A: {{ a }}.',
    '',
    'B: {{ b }}.',
  ].join('\n');

  it('notifies only matching blocks once per batched change, plus uncertain readers', () => {
    withRuntime(compile(subSource), (runtime) => {
      const subscriptions = createLocalBlockSubscriptions(runtime);
      const a = vi.fn(), b = vi.fn(), both = vi.fn(), empty = vi.fn(), wildcard = vi.fn();
      const releases = [
        subscriptions.subscribe(['a'], a),
        subscriptions.subscribe(['b'], b),
        subscriptions.subscribe(['a', 'b'], both),
        subscriptions.subscribe([], empty),
        subscriptions.subscribe(null, wildcard),
      ];
      try {
        expect(runtime.setParameters({ a: 3 })).toEqual([]);
        expect(a).toHaveBeenCalledTimes(1);
        expect(b).not.toHaveBeenCalled();
        expect(both).toHaveBeenCalledTimes(1);
        expect(empty).not.toHaveBeenCalled();
        expect(wildcard).toHaveBeenCalledTimes(1);

        expect(runtime.setParameters({ a: 4, b: 5 })).toEqual([]);
        expect(a).toHaveBeenCalledTimes(2);
        expect(b).toHaveBeenCalledTimes(1);
        expect(both).toHaveBeenCalledTimes(2);
        expect(empty).not.toHaveBeenCalled();
        expect(wildcard).toHaveBeenCalledTimes(2);
      } finally {
        releases.forEach(release => release());
      }
    });
  });

  it('refreshes every block after a runtime document commit or a subtree reset', () => {
    withRuntime(compile(subSource), (runtime) => {
      const subscriptions = createLocalBlockSubscriptions(runtime);
      const changed = vi.fn(), staticBlock = vi.fn();
      const stopChanged = subscriptions.subscribe(['a'], changed);
      const stopStatic = subscriptions.subscribe([], staticBlock);
      try {
        const next = compile(subSource.replace('A: {{ a }}.', 'Edited: {{ a }}.'));
        expect(updateLocalRuntime(runtime, next, { notify: false }).ok).toBe(true);
        expect(changed).not.toHaveBeenCalled();
        expect(staticBlock).not.toHaveBeenCalled();
        notifyLocalRuntime(runtime);
        expect(changed).toHaveBeenCalledTimes(1);
        expect(staticBlock).toHaveBeenCalledTimes(1);

        const target = next.nodes.find(node => node.attrs?.bind === 'a')!;
        runtime.reset(target);
        expect(changed).toHaveBeenCalledTimes(2);
        expect(staticBlock).toHaveBeenCalledTimes(2);
        expect(subscriptions.getResetTokens()?.get(target.id)).toBe(1);

        stopChanged();
        expect(runtime.setParameters({ a: 4 })).toEqual([]);
        expect(changed).toHaveBeenCalledTimes(2);
        expect(staticBlock).toHaveBeenCalledTimes(2);
      } finally {
        stopChanged();
        stopStatic();
      }
    });
  });

  it('preserves cached reset projections across unrelated value writes', () => {
    const document = compile(subSource);
    withRuntime(document, (runtime) => {
      const subscriptions = createLocalBlockSubscriptions(runtime);
      expect(subscriptions.getResetTokens()?.size).toBe(0);
      runtime.reset(document.nodes[0]);
      const tokens = subscriptions.getResetTokens();
      expect(tokens?.get(document.nodes[0].id)).toBe(1);
      expect(runtime.setParameters({ b: 8 })).toEqual([]);
      expect(subscriptions.getResetTokens()).toBe(tokens);
    });
  });
});

describe('integration with author tools and diagnostic contracts', () => {
  const source = `<const name="rate" value="{{ 80 }}">
<computed name="total" value="{{ seats * rate }}">
<number bind="seats" label="Seats" initial="4" min="1" max="20">
<number bind="budget" label="Budget" initial="500" min="0">
<input bind="item" label="Global item" initial="A">
<number bind="index" label="Global index" initial="9">
<validation when="{{ total <= budget }}" message="Total: {{ total }}" fields="seats  budget">
<data-table label="Items" rows="{{ [item] }}" key="{{ item }}" max-rows="1">
<column label="Item" value="{{ item }}">
<column label="Position" value="{{ index + 1 }}">
<column label="Cost" value="{{ total }}">
</data-table>

Global index: {{ index }}. Total: {{ total }}.

<plot label="Cost line" min="0" max="1">
$$ y = \\mathrm{total}x $$
</plot>`;

  it('tracks read-only declarations and renames values through calculations, hints, columns and formulas', () => {
    expect(compileLocal(source).diagnostics).toEqual([]);
    const names = analyzeLocalSource(source).bindings.map(binding => binding.name);
    expect(names).toEqual(expect.arrayContaining(['rate', 'total', 'seats', 'budget', 'item', 'index']));
    for (const [from, to] of [['seats', 'people'], ['rate', 'unitPrice'], ['total', 'estimate'], ['budget', 'limit']]) {
      const renamed = renameLocalBinding(source, from, to).source;
      expect(compileLocal(renamed).ok, renamed).toBe(true);
      expect(analyzeLocalSource(renamed).bindings.some(binding => binding.name === to)).toBe(true);
    }
    expect(renameLocalBinding(source, 'budget', 'limit').source).toContain('fields="seats  limit"');
    expect(renameLocalBinding(source, 'total', 'estimate').source).toContain('\\mathrm{estimate}');
    expect(() => renameLocalBinding(source, 'seats', 'total')).toThrow(/already exists/);
  });

  it('keeps table row locals distinct from same-named document values', () => {
    const analysis = analyzeLocalSource(source);
    expect(analysis.bindings.find(binding => binding.name === 'item')!.references).toHaveLength(1);
    expect(analysis.bindings.find(binding => binding.name === 'index')!.references).toHaveLength(1);
    const renamed = renameLocalBinding(renameLocalBinding(source, 'item', 'subject').source, 'index', 'globalPosition').source;
    expect(renamed).toContain('rows="{{ [subject] }}" key="{{ item }}"');
    expect(renamed).toContain('value="{{ index + 1 }}"');
    expect(compileLocal(renamed).ok).toBe(true);
  });

  it('registers new calculation, collection and validation codes without changing existing ones', () => {
    for (const text of ['<computed name="total" value="{{ missing }}">', '<computed name="n" value="{{ n }}">', '<data-table label="Bad" rows="{{ 1 }}" key="{{ item }}">\n<column label="Item" value="{{ item }}">\n</data-table>']) {
      const result = compileLocal(text);
      expect(result.ok).toBe(false);
      for (const diagnostic of result.diagnostics) expect(isLocalDiagnosticCode(diagnostic.code), diagnostic.code).toBe(true);
    }
    const document = compile('<number bind="people" label="People" initial="4">\n<validation when="{{ people <= 3 }}" message="Choose at most three." fields="people">');
    withRuntime(document, (runtime) => {
      expect(isLocalDiagnosticCode(runtime.validate()[0].code)).toBe(true);
      expect(formatLocalDiagnostic({
        code: 'local.expression.expression-index', message: 'Index error', severity: 'error',
        range: { start: 0, end: 1 }, line: 1, column: 1,
        messageKey: 'local.expression.error', params: { code: 'expression-index', detail: 'Index error' },
      }, 'zh')).toContain('安全整数');
    });
  });
});

/* ------------------------------------------------------------------ */
/* Local-draft-4 examples suite                                       */
/* ------------------------------------------------------------------ */

const exampleSources = import.meta.glob<string>('../examples/local/*.rmd', {
  eager: true,
  query: '?raw',
  import: 'default',
});

const exampleDocs = Object.fromEntries(
  Object.entries(exampleSources).map(([path, source]) => [
    path.split('/').at(-1)!.replace('.rmd', ''),
    source,
  ]),
) as Record<string, string>;

const normalExampleIds = [
  'comparison', 'parameters', 'checklist', 'charts', 'diagram', 'catalog',
  'planning', 'components', 'pricing', 'counter', 'gallery', 'html-compat',
  'minimal-budget', 'structured-samples',
];

const expectedExampleState: Record<string, Record<string, LocalValue>> = {
  comparison: { annual: false },
  parameters: { name: '', role: 'personal', appointment: '2026-10-22', message: '', showNotes: false },
  checklist: { done: ['item-1'] },
  charts: { P: 10000, m: 500, r: 5, t: 20, people: 2 },
  diagram: { selected: 'input', a: 1, f: 1 },
  planning: { total: 240, people: 3, tip: 10 },
  components: { preference: 'concise' },
  pricing: { seats: 2, annual: false },
  counter: { count: 0 },
  'html-compat': { count: 2 },
  'minimal-budget': {
    item: 'Design workshop', notes: 'Confirm the venue.', eventDate: '2026-12-01',
    plan: 'team', quantity: 3, budget: 100, showNotes: true,
  },
  gallery: { name: 'Alex', quantity: 3, plan: 'pro', annual: false, express: true, budgetLevel: 50 },
  'structured-samples': { threshold: 20 },
};

describe('local-draft-4 examples', () => {
  const compileExample = (id: string) => compile(exampleDocs[id]);

  it('contains fourteen runnable examples and one intentional diagnostic document', () => {
    expect(Object.keys(exampleDocs)).toHaveLength(15);
    expect(normalExampleIds.every((id) => exampleDocs[id])).toBe(true);
    expect(exampleDocs.diagnostics).toBeTruthy();
  });

  for (const id of normalExampleIds) {
    it(`${id}: compiles, initializes bindings and starts a runtime`, () => {
      const document = compileExample(id);
      expect(document.syntax).toBe('local');
      expect(document.initialState).toBeTypeOf('object');

      const expected = expectedExampleState[id] ?? {};
      for (const [name, value] of Object.entries(expected)) {
        expect(document.bindings[name], id + ' binding ' + name).toBeTruthy();
        expect(document.initialState[name], id + ' initial ' + name).toEqual(value);
      }

      withRuntime(document, (runtime) => {
        expect(runtime.snapshot().state).toMatchObject(expected);
        expect(runtime.snapshot().revision).toBe(0);
      });
    });
  }

  it('updates expressions and resets a panel atomically', () => {
    const document = compileExample('pricing');
    withRuntime(document, (runtime) => {
      const seats = control(document, 'seats');
      const annual = control(document, 'annual');
      expect(runtime.get(seats)).toBe(2);
      expect(runtime.get(annual)).toBe(false);
      expect(runtime.set(seats, 5)).toEqual([]);
      expect(runtime.set(annual, true)).toEqual([]);
      expect(runtime.evaluate('seats * (annual ? 80 : 100)')).toBe(400);
      expect(runtime.text('Monthly total: {{ seats * (annual ? 80 : 100) }} USD.')).toBe('Monthly total: 400 USD.');

      runtime.reset(find(document, 'panel'));
      expect(runtime.snapshot().state).toMatchObject({ seats: 2, annual: false });
    });
  });

  it('updates checklist arrays and reads their length', () => {
    const document = compileExample('checklist');
    withRuntime(document, (runtime) => {
      const done = control(document, 'done');
      expect(runtime.get(done)).toEqual(['item-1']);
      expect(runtime.set(done, ['item-1', 'item-2', 'item-3'])).toEqual([]);
      expect(runtime.evaluate('len(done)')).toBe(3);
    });
  });

  it('keeps gallery calculations and diagram selection reactive', () => {
    const gallery = compileExample('gallery');
    withRuntime(gallery, (galleryRuntime) => {
      expect(galleryRuntime.evaluate("round(quantity * 80 * (plan == 'pro' ? 1 : 0.8) * (annual ? 0.8 : 1))")).toBe(240);
      expect(galleryRuntime.set(control(gallery, 'quantity'), 5)).toEqual([]);
      expect(galleryRuntime.set(control(gallery, 'annual'), true)).toEqual([]);
      expect(galleryRuntime.evaluate("round(quantity * 80 * (plan == 'pro' ? 1 : 0.8) * (annual ? 0.8 : 1))")).toBe(320);
    });

    const diagram = compileExample('diagram');
    withRuntime(diagram, (diagramRuntime) => {
      expect(diagramRuntime.set(control(diagram, 'selected'), 'compute')).toEqual([]);
      expect(diagramRuntime.text('Current step: {{ selected }}.')).toBe('Current step: compute.');
    });
  });

  it('filters structured samples by threshold and updates computed values', () => {
    const document = compileExample('structured-samples');
    withRuntime(document, (runtime) => {
      expect(document.computations).toHaveProperty('kept');
      expect(document.computations).toHaveProperty('values');
      expect(document.initialState).toMatchObject({ threshold: 20 });
      expect(document.initialState).not.toHaveProperty('values');
      expect(document.bindings).not.toHaveProperty('values');
      expect(runtime.get(control(document, 'threshold'))).toBe(20);
      expect(runtime.evaluate('values')).toEqual([20, 30]);
      expect(runtime.setParameter('threshold', 30)).toEqual([]);
      expect(runtime.evaluate('values')).toEqual([30]);
      expect(runtime.setParameter('threshold', 31)).toEqual([]);
      expect(runtime.evaluate('values')).toEqual([]);
    });
  });

  it('isolates runtimes created from the same document', () => {
    const document = compileExample('pricing');
    withRuntime(document, (first) => {
      withRuntime(document, (second) => {
        first.set(control(document, 'seats'), 8);
        expect(first.snapshot().state.seats).toBe(8);
        expect(second.snapshot().state.seats).toBe(2);
      });
    });
  });

  it('rejects the diagnostic document with positioned errors for every listed class', () => {
    const result = compileLocal(exampleDocs.diagnostics);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.length).toBeGreaterThanOrEqual(8);
    for (const diagnostic of result.diagnostics) {
      expect(diagnostic.line).toBeGreaterThan(0);
      expect(diagnostic.column).toBeGreaterThan(0);
      expect(diagnostic.range.start).toBeGreaterThanOrEqual(0);
      expect(diagnostic.range.end).toBeLessThanOrEqual(exampleDocs.diagnostics.length);
      expect(diagnostic.range.end).toBeGreaterThanOrEqual(diagnostic.range.start);
    }
    expect(new Set(result.diagnostics.map((d) => d.code))).toEqual(new Set([
      'local.initial.duplicate',
      'local.binding.unknown',
      'local.initial.range',
      'local.type',
      'local.component.unknown',
      'local.attribute.unknown',
      'local.diagram.edge',
      'local.math',
      'local.chart.numeric',
    ]));
    const text = result.diagnostics.map((d) => d.message).join('\n');
    expect(text).toMatch(/undeclared parameter seat\b/);
    expect(text).toMatch(/seats/);
    expect(text).toMatch(/ratio/);
    expect(text).toMatch(/slidr/i);
    expect(text).toMatch(/on-click/);
    expect(text).toMatch(/missing/);
    expect(text).toMatch(/\\int/);
    expect(text).toMatch(/20 USD/);
  });
});

/* ------------------------------------------------------------------ */
/* V2 core controls: colors, text, jump, multi-select, slots, etc.    */
/* ------------------------------------------------------------------ */

describe('local-draft-4 colors', () => {
  it('accepts only named CSS colors and #RGB/#RRGGBB', () => {
    for (const value of ['red', 'RebeccaPurple', '#abc', '#A1B2C3']) expect(isLocalColor(value)).toBe(true);
    for (const value of [
      'red;display:none', 'rgb(1,2,3)', 'rgba(0,0,0,0.5)', 'var(--brand)', 'url(x)',
      '#abcd', '#12345', 'transparent', ' currentColor', '', '#xgx',
    ]) expect(isLocalColor(value)).toBe(false);
  });

  it('rejects unsafe colors at compile time and accepts them on color-capable controls', () => {
    expect(codes('<text color="red;display:none">Hidden</text>')).toContain('local.attribute.color');
    expect(codes('<section color="var(--x)">Body</section>')).toContain('local.attribute.color');
    expect(codes('<slider label="N" color="rgba(0,0,0,0.5)">')).toContain('local.attribute.color');
    expect(codes('<progress label="P" value="1" color="url(x)">')).toContain('local.attribute.color');
    expect(compile('<slider label="N" color="#2563eb">').nodes.length).toBeGreaterThan(0);
    expect(compile('<badge color="red">Hot</badge>').nodes.length).toBeGreaterThan(0);
    expect(compile('<text color="red">A</text>\n<section color="blue">\nB\n</section>').nodes.length).toBeGreaterThan(0);
  });

  it('requires color on section', () => {
    expect(codes('<section>Missing</section>')).toContain('local.attribute.required');
  });
});

describe('inline text styles', () => {
  it.each(['color="red"', 'size="sm"', 'size="md"', 'size="lg"', 'size="xl"',
    'size="20"', 'size="20.5"', 'font="sans"', 'font="serif"', 'font="mono"', 'size="lg" font="serif"'])('accepts %s without other styles', (attrs) => {
    expect(compileLocal(`<text ${attrs}>**Inline** {{ 1 + 1 }}</text>`).ok).toBe(true);
  });

  it('requires at least one style in both strict and tolerant compilation', () => {
    const source = '<text>Missing</text>';
    for (const strict of [true, false]) {
      const result = compileLocal(source, { strict });
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toMatchObject([{
        code: 'local.attribute.required',
        messageKey: 'attribute.requiredOneOf',
        message: 'Component <text> requires at least one of: color, size, font.',
        range: { start: 0, end: source.length },
      }]);
    }
  });

  it.each(['size="24px"', 'size="0"', 'size="-20"', 'size="Infinity"', 'font="Arial"', 'size=""', 'font=""'])('rejects %s as an invalid style', (attrs) => {
    expect(codes(`<text ${attrs}>Inline</text>`)).toEqual(['local.attribute.type']);
  });
});

describe('jump and anchor navigation', () => {
  it('resolves jumps to heading slugs and explicit anchors without a hash', () => {
    const document = compile([
      '## Result',
      '',
      '<jump to="result">View result</jump>',
      '',
      '<anchor id="details">',
      '',
      '<jump to="details" appearance="button" color="#2563eb">Details</jump>',
      '',
      '<text color="#2563eb">**inline** {{ 1 + 1 }}</text>',
    ].join('\n'));
    const jumps = all(document.nodes).filter((node) => node.name === 'jump');
    expect(jumps).toHaveLength(2);
    expect(jumps[0].attrs?.appearance).toBeUndefined();
    expect(jumps[1].attrs?.appearance).toBe('button');
  });

  it('rejects missing targets, hashes, whitespace and duplicate/colliding anchors', () => {
    expect(codes('<jump to="missing">Go</jump>')).toContain('local.jump.target');
    expect(codes('<jump to="#result">Go</jump>')).toContain('local.jump.target');
    expect(codes('<jump to="two words">Go</jump>')).toContain('local.jump.target');
    expect(codes('<anchor id="dup">\n<anchor id="dup">')).toContain('local.anchor.duplicate');
    expect(codes('## Result\n\n<anchor id="result">')).toContain('local.anchor.duplicate');
    expect(codes('<anchor id="1bad">')).toContain('local.anchor.id');
  });

  it('keeps jump bodies inline and non-interactive', () => {
    expect(codes('<jump to="x"><toggle label="Open"></jump>')).toContain('local.structure.children');
    expect(codes('<text color="red"><slider label="N"></text>')).toContain('local.structure.children');
  });
});

describe('multi-select', () => {
  const source = (attrs = '') =>
    `<multi-select label="Subjects"${attrs}>\n<option value="math">Math</option>\n<option value="physics">Physics</option>\n<option value="art">Art</option>\n</multi-select>`;

  it('initializes to an empty array and normalizes writes to source order', () => {
    const document = compile(source(' bind="subjects" max-selected="2"'));
    expect(document.bindings.subjects).toMatchObject({
      type: 'array', initial: [], options: ['math', 'physics', 'art'], maxItems: 2,
    });
    withRuntime(document, (runtime) => {
      const node = find(document, 'multi-select');
      expect(runtime.set(node, ['art', 'math'])).toEqual([]);
      expect(runtime.snapshot().state.subjects).toEqual(['math', 'art']);
      expect(runtime.set(node, ['math', 'physics', 'art'])[0]?.code).toBe('local.runtime.value');
      expect(runtime.snapshot().state.subjects).toEqual(['math', 'art']);
    });
  });

  it('parses comma-separated initial values and rejects unknown or excessive selections', () => {
    expect(compile(source(' bind="s" initial="physics, math"')).initialState.s).toEqual(['math', 'physics']);
    expect(codes(source(' bind="s" initial="chemistry"'))).toContain('local.initial.option');
    expect(codes(source(' bind="s" max-selected="1" initial="math,art"'))).toContain('local.initial.range');
  });

  it('rejects commas in option values and shared bindings', () => {
    expect(codes('<multi-select label="S">\n<option value="a,b">AB</option>\n</multi-select>')).toContain('local.option.value');
    expect(codes('<multi-select bind="s" label="A">\n<option value="a">A</option>\n</multi-select>\n<multi-select bind="s" label="B">\n<option value="b">B</option>\n</multi-select>'))
      .toContain('local.binding.exclusive');
  });
});

describe('range-slider slots', () => {
  it('applies start and end defaults, binds both slots and resets atomically', () => {
    const document = compile('<range-slider label="Range" bind-start="lo" bind-end="hi" initial-end="60">');
    const node = find(document, 'range-slider');
    expect(document.initialState.lo).toBe(0);
    expect(document.initialState.hi).toBe(60);
    expect(document.bindingSlots?.[node.id]).toEqual({ start: 'lo', end: 'hi' });
    withRuntime(document, (runtime) => {
      expect(runtime.get(node, 'start')).toBe(0);
      expect(runtime.get(node, 'end')).toBe(60);
      expect(runtime.set(node, 20, 'start')).toEqual([]);
      expect(runtime.set(node, 80, 'end')).toEqual([]);
      expect(runtime.snapshot().state).toMatchObject({ lo: 20, hi: 80 });
      runtime.reset(node);
      expect(runtime.get(node, 'start')).toBe(0);
      expect(runtime.get(node, 'end')).toBe(60);
    });
  });

  it('snaps the default end down to the step grid and validates initial values', () => {
    const document = compile('<range-slider label="R" max="97" step="10">');
    withRuntime(document, (runtime) => {
      expect(runtime.get(find(document, 'range-slider'), 'end')).toBe(90);
    });
    expect(codes('<range-slider label="R" initial-start="80" initial-end="20">')).toContain('local.initial.range');
    expect(codes('<range-slider label="R" initial-start="5" min="0" max="10" step="2">')).toContain('local.initial.step');
  });

  it('rejects crossings, bad slots and non-atomic multi-slot writes', () => {
    const document = compile('<range-slider label="R" bind-start="lo" bind-end="hi" initial-start="20" initial-end="60">');
    const node = find(document, 'range-slider');
    withRuntime(document, (runtime) => {
      const before = runtime.snapshot();
      expect(runtime.set(node, 70, 'start')[0]?.code).toBe('local.runtime.value');
      expect(runtime.snapshot()).toBe(before);
      expect(runtime.setMany(node, { start: 90, end: 10 })[0]?.code).toBe('local.runtime.value');
      expect(runtime.snapshot().revision).toBe(before.revision);
      expect(runtime.setMany(node, { nope: 1 })[0]?.code).toBe('local.runtime.binding');
      expect(runtime.set(node, 30)[0]?.code).toBe('local.runtime.binding');
      expect(runtime.setMany(node, { start: 30, end: 40 })).toEqual([]);
      expect(runtime.snapshot().state).toMatchObject({ lo: 30, hi: 40 });
      expect(runtime.snapshot().revision).toBe(before.revision + 1);
    });
  });

  it('keeps omitted slot bindings internal and marks slots exclusive', () => {
    const document = compile('<range-slider label="R">');
    const node = find(document, 'range-slider');
    expect(Object.keys(document.bindings).every((key) => key.startsWith('@'))).toBe(true);
    expect(document.bindingSlots?.[node.id]?.start).toBe(`@${node.id}:start`);
    expect(codes('<range-slider label="R" bind-start="same" bind-end="same">')).toContain('local.binding.exclusive');
    expect(codes('<range-slider label="R" bind-start="lo">\n<slider label="S" bind="lo">')).toContain('local.binding.exclusive');
    expect(codes('<range-slider label="R" bind-start="x">')).toContain('local.binding.reserved');
  });
});

describe('coordinate slots', () => {
  it('defaults each axis to the nearest legal zero and updates x/y atomically', () => {
    const document = compile('<coordinate label="Point" bind-x="px" bind-y="py" initial-x="-2" initial-y="3">');
    const node = find(document, 'coordinate');
    expect(document.initialState.px).toBe(-2);
    expect(document.initialState.py).toBe(3);
    withRuntime(document, (runtime) => {
      const before = runtime.snapshot().revision;
      expect(runtime.setMany(node, { x: 1, y: 2 })).toEqual([]);
      expect(runtime.snapshot().state).toMatchObject({ px: 1, py: 2 });
      expect(runtime.snapshot().revision).toBe(before + 1);
      expect(runtime.setMany(node, { x: 99, y: 2 })[0]?.code).toBe('local.runtime.value');
      expect(runtime.snapshot().state.px).toBe(1);
      expect(runtime.set(node, 6, 'y')[0]?.code).toBe('local.runtime.value');
    });
    expect(compile('<coordinate label="P">')).toBeDefined();
  });

  it('validates ranges, steps and reserved slot names', () => {
    expect(codes('<coordinate label="P" x-min="5" x-max="1">')).toContain('local.constraint');
    expect(codes('<coordinate label="P" initial-x="0.5" step="1">')).toContain('local.initial.step');
    expect(codes('<coordinate label="P" bind-x="x">')).toContain('local.binding.reserved');
    const wide = compile('<coordinate label="P" x-min="1" x-max="10">');
    expect(wide.bindings).toHaveProperty('@' + find(wide, 'coordinate').id + ':x');
  });
});

describe('quiz', () => {
  it('accepts choice and numeric quizzes without creating a public binding', () => {
    const choice = compile('<quiz label="Capital" answer="paris">\n<option value="paris">Paris</option>\n<option value="rome">Rome</option>\n</quiz>');
    expect(choice.bindings).toEqual({});
    expect(choice.initialState).toEqual({});
    expect(compile('<quiz type="number" label="Sum" answer="3.5" tolerance="0.1" explanation="Hint: {{ 1 + 1 }}">\n</quiz>').bindings).toEqual({});
  });

  it('rejects invalid answers, bodies and tolerances', () => {
    expect(codes('<quiz label="C" answer="london">\n<option value="paris">P</option>\n</quiz>')).toContain('local.quiz.answer');
    expect(codes('<quiz type="number" label="N" answer="abc">\n</quiz>')).toContain('local.quiz.answer');
    expect(codes('<quiz type="number" label="N" answer="2">Compute it</quiz>')).toContain('local.structure.children');
    expect(codes('<quiz type="number" label="N" answer="2" tolerance="-1">\n</quiz>')).toContain('local.attribute.range');
    expect(codes('<quiz label="C">\n<option value="paris">P</option>\n</quiz>')).toContain('local.attribute.required');
  });
});

describe('steps', () => {
  const source = '<steps bind="stage" label="Flow" initial="two">\n<step label="One">\nFirst\n</step>\n<step label="Two" value="two">\nSecond\n</step>\n</steps>';

  it('generates step values in order and exposes an exclusive string family', () => {
    const document = compile(source);
    expect(document.bindings.stage).toMatchObject({ type: 'string', options: ['step-1', 'two'] });
    expect(document.initialState.stage).toBe('two');
    withRuntime(document, (runtime) => {
      const node = find(document, 'steps');
      expect(runtime.set(node, 'step-1')).toEqual([]);
      expect(runtime.get(node)).toBe('step-1');
      runtime.reset(node);
      expect(runtime.get(node)).toBe('two');
    });
  });

  it('enforces step-only children, uniqueness and membership', () => {
    expect(codes('<steps label="F">\n<step label="A">A</step>\n<card title="X">B</card>\n</steps>')).toContain('local.structure.children');
    expect(codes('<steps label="F">\n<step label="A" value="x">A</step>\n<step label="B" value="x">B</step>\n</steps>')).toContain('local.step.value');
    expect(codes('<steps label="F" initial="missing">\n<step label="A">A</step>\n</steps>')).toContain('local.initial.option');
    expect(codes('<steps label="A" bind="s">\n<step label="A">A</step>\n</steps>\n<steps label="B" bind="s">\n<step label="B">B</step>\n</steps>'))
      .toContain('local.binding.exclusive');
  });
});

describe('table and chart selection bindings', () => {
  const tableSource = (key = '', rows = '| a | Alpha |\n| b | Beta |') =>
    `<table label="Items" key="id"${key ? ` bind="${key}"` : ''}>\n| id | name |\n| --- | --- |\n${rows}\n</table>`;

  it('does not add implicit bindings to documents without a key', () => {
    expect(compile('<table label="Items">\n| id | name |\n| --- | --- |\n| a | Alpha |\n</table>').bindings).toEqual({});
  });

  it('writes stable row keys and restores the initial selection on reset', () => {
    const document = compile(tableSource('selected').replace('key="id"', 'key="id" initial="b"'));
    const node = find(document, 'table');
    expect(document.bindings.selected.options).toEqual(['', 'a', 'b']);
    expect(document.initialState.selected).toBe('b');
    withRuntime(document, (runtime) => {
      expect(runtime.set(node, 'a')).toEqual([]);
      expect(runtime.get(node)).toBe('a');
      expect(runtime.set(node, 'missing')[0]?.code).toBe('local.runtime.value');
      runtime.reset(node);
      expect(runtime.get(node)).toBe('b');
    });
  });

  it('shares a selection binding between table and chart only with matching key order', () => {
    const shared = compile(
      '<table label="T" key="id" bind="sel">\n| id | name |\n| --- | --- |\n| a | Alpha |\n| b | Beta |\n</table>\n<chart key="id" bind="sel">\n| id | value |\n| --- | --- |\n| a | 1 |\n| b | 2 |\n</chart>',
    );
    expect(shared.bindings.sel.nodeIds).toHaveLength(2);
    withRuntime(shared, (runtime) => {
      expect(runtime.set(find(shared, 'table'), 'a')).toEqual([]);
      expect(runtime.get(find(shared, 'chart'))).toBe('a');
    });
    expect(codes(
      '<table label="T" key="id" bind="sel">\n| id | name |\n| --- | --- |\n| a | Alpha |\n| b | Beta |\n</table>\n<chart key="id" bind="sel">\n| id | value |\n| --- | --- |\n| b | 2 |\n| a | 1 |\n</chart>',
    )).toContain('local.binding.option');
  });

  it('requires a key for bind/initial and validates key cells', () => {
    expect(codes('<table label="T" bind="s">\n| id | name |\n| --- | --- |\n| a | A |\n</table>')).toContain('local.selection.key');
    expect(codes('<table label="T" initial="a">\n| id | name |\n| --- | --- |\n| a | A |\n</table>')).toContain('local.selection.key');
    expect(codes('<table label="T" key="id">\n| id | name |\n| --- | --- |\n| a | A |\n| a | B |\n</table>')).toContain('local.selection.key');
    expect(codes('<table label="T" key="id">\n| id | name |\n| --- | --- |\n| {{ 1 }} | A |\n</table>')).toContain('local.selection.key');
    expect(codes(tableSource('').replace('key="id"', 'key="id" initial="nope"'))).toContain('local.initial.option');
    expect(codes(tableSource('').replace('key="id"', 'key="missing"'))).toContain('local.selection.key');
  });
});

describe('runtime hardening for v2 slots', () => {
  it('ignores forged node metadata and keeps the whole snapshot on rejection', () => {
    const document = compile('<coordinate label="P" bind-x="px" bind-y="py">');
    const node = find(document, 'coordinate');
    withRuntime(document, (runtime) => {
      const forged = { ...node, attrs: { ...node.attrs, 'bind-x': 'evil' } };
      expect(runtime.setMany(forged, { x: 2, y: -1 })).toEqual([]);
      expect(runtime.snapshot().state.px).toBe(2);
      expect(runtime.snapshot().state.evil).toBeUndefined();
      const revision = runtime.snapshot().revision;
      expect(runtime.setMany(node, { x: 1, y: 99 })[0]?.code).toBe('local.runtime.value');
      expect(runtime.snapshot()).toMatchObject({ revision });
      expect(runtime.get({ ...node, id: 'not-canonical' }, 'x')).toBeNull();
    });
  });
});
