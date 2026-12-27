import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { createLocalConfig } from '../src/assemblies/default-config';
import { getLocalComponentDefinition } from '../src/assemblies/default-registry';
import { plainCompiledData } from '../src/compiler/core/publication/compiled-data';
import { compileLocalTracked } from '../src/compiler/core/semantics/document-compile';
import { optionSourcePhase, withFinalStatus } from '../src/compiler/core/session/source-phase';
import { compileLocalRecoveringTracked, compileLocalStreamingTracked } from '../src/compiler/core/session/streaming';
import { parseInline } from '../src/compiler/core/syntax/inline-parser';
import {
  concatSequence,
  locateSequence,
  sequenceItems,
  sequenceOf,
  sizeOfSequence,
  splitSequence,
  widthOfSequence,
  type Sequence,
} from '../src/compiler/core/syntax/sequence';
import { SourceText } from '../src/compiler/core/syntax/source-text';
import {
  LocalCompileSession,
  createCompilerV2CompileSession,
  createLocalCompileSession as createJsCompileSession,
} from '../src/compiler/frontends/javascript/compile-session';
import {
  compileV2,
  createCompilerV2Session,
  createCompilerV2SharedSession,
  type CompilerV2Result,
} from '../src/compiler/frontends/javascript/compiler';
import {
  LOCAL_RESULT_PATCH_PROTOCOL,
  applyLocalResultPatch,
  diffSourceEdit,
  encodeLocalResultPatch,
} from '../src/compiler/transport/compile-patch';
import {
  startLocalCompileWorker,
  type LocalCompileWorkerResponse,
  type LocalCompileWorkerScope,
} from '../src/compiler/transport/worker';
import { startLocalCompileWorkerWithSession } from '../src/compiler/transport/worker-handler';
import { loadDefaultComponentView } from '../src/components/default-lazy-views';
import { DEFAULT_COMPONENT_VIEWS } from '../src/components/default-preset';
import { compileLocal } from '../src/local/compilation/compiler';
import { sameControlRevision } from '../src/local/compilation/control-revision';
import { createLocalCompileSession as createDispatchCompileSession } from '../src/local/compilation/dispatch';
import { presentationRevision, samePresentationRevision } from '../src/local/compilation/presentation-revision';
import { staticBlockIdentity } from '../src/local/compilation/static-block-identity';
import { parseLocal } from '../src/local/parsing/parser';
import { createLocalRuntime, localRuntimeNode, updateLocalRuntime } from '../src/local/runtime/runtime';
import { walkLocalNodes } from '../src/local/source/source-context';
import type { LocalCompileOptions, LocalCompileResult, LocalDocument, LocalNode, LocalSourcePhase } from '../src/local/types';
import { DEFAULT_COMPONENT_NAMES } from '../src/presets/default-semantics';
import { LocalReactiveDocumentV2, LocalReactiveDocumentV2Lazy } from '../src/react';
import { LocalReactiveDocument } from '../src/react/rendering/document/LocalDocumentView';
import { createLocalRuntimeServices, type LocalComponentStateDocument } from '../src/runtime-services';
import { localComponentDigest } from '../src/sdk/manifest';
import corpus from './fixtures/compiler-v2-corpus.json';

function freshResult(source: string, options?: LocalCompileOptions, phase?: LocalSourcePhase): LocalCompileResult {
  const effective = phase ?? optionSourcePhase(options);
  const reference = effective === 'streaming'
    ? compileLocalStreamingTracked(source, options)
    : options?.strict === false
      ? compileLocalRecoveringTracked(source, options, undefined, false)
      : compileLocalTracked(source, options);
  return plainCompiledData(withFinalStatus(reference.result, effective));
}

function compileLocalTrackedPlain(source: string, options?: LocalCompileOptions) {
  return plainCompiledData(compileLocalTracked(source, options).result);
}

function unwrapV2(outcome: CompilerV2Result) {
  if (!outcome.supported || !outcome.result.ok) throw new Error(JSON.stringify(outcome));
  return { work: outcome.work, result: outcome.result, document: outcome.result.document };
}

function createPrng(seed: number): (limit: number) => number {
  let state = seed;
  return (limit) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 0x100000000) * limit);
  };
}

/** Incremental blocks carry renamed node ids; compare everything else exactly. */
function canonicalResult(result: LocalCompileResult): unknown {
  const ids = new Map<string, string>();
  const visit = (nodes: readonly LocalNode[] | undefined) => {
    for (const node of nodes ?? []) {
      ids.set(node.id, `node-${ids.size}`);
      visit(node.children);
    }
  };
  if (result.ok) visit(result.document.nodes);
  return JSON.parse(JSON.stringify(result), (_key, value) => {
    if (typeof value === 'string') return ids.get(value) ?? value;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [ids.get(k) ?? k, v]));
    }
    return value;
  });
}

describe('V2 checkpoint Markdown references', () => {
  const control = '<slider bind="gain" label="Gain" initial="2">';
  const reference = 'A [cross reference][Source] remains valid.';
  const definition = '[source]: https://example.com/a "Source"';

  it.each(['\n', '\r\n', '\r'])('preserves the full strict IR with line separator %j', (br) => {
    const source = [control, reference, definition].join(br + br);
    const candidate = compileV2(source);
    expect(candidate.work.scope).toBeUndefined();
    expect(candidate.result).toStrictEqual(compileLocal(source));
    expect(candidate.result).toMatchObject({ ok: true, document: { nodes: [
      { type: 'component' }, { type: 'paragraph', children: [
        { type: 'text' }, { type: 'linkReference', children: [{ type: 'text', value: 'cross reference' }] }, { type: 'text' },
      ] }, { type: 'definition', url: 'https://example.com/a', title: 'Source' },
    ] } });
  });

  it.each([
    [reference, '~~~md\n' + definition + '\n~~~'],
    [reference, '<panel>\n\n' + definition + '\n\n</panel>'],
    [reference, 'Paragraph continues\n' + definition],
    [reference, definition + '\n "continued title"'],
    [reference, definition + '\u2028A logical line still has more data'],
    [reference + '\u2028', definition],
    ['![image][source]', definition],
    ['A [shortcut][source] with [extra].', definition],
    ['www.example.com [link][source]', definition],
    ['<panel>\n\n' + reference + '\n\n</panel>', definition],
    [reference, '[source]: /relative'],
    ['Heading\n' + definition, reference],
  ])('falls back instead of guessing local scope or remark semantics for %s / %s', (left, right) => {
    const source = [control, left, right].join('\n\n');
    const candidate = compileV2(source);
    expect(candidate.work.scope).toBe('document');
    expect(candidate.result).toStrictEqual(compileLocal(source));
  });

  it('rechecks previous reference uses when a definition is edited', () => {
    const source = [control, reference, definition].join('\n\n');
    const start = source.lastIndexOf('[source]');
    const session = createCompilerV2Session(source);
    expect(session.compile().result).toStrictEqual(compileLocal(source));
    const renamed = session.edit(start, start + 8, '[other]');
    expect(renamed.result).toStrictEqual(compileLocal(source.replace(definition, definition.replace('source', 'other'))));
    const restored = session.edit(start, start + 7, '[source]');
    expect(restored.result).toStrictEqual(compileLocal(source));
    expect(restored.work.reusedSpans).toBe(0);
  });
});

describe('compiler V2 worker session', () => {
  const source = [
    '<slider bind="people" label="People" initial="2" min="0" max="10">',
    '',
    '## Headcount',
    '',
    'Current headcount: {{ people }}.',
    '',
    '- one',
    '- two',
  ].join('\n');

  const edited = source.replace('Current headcount: {{ people }}.', 'The current headcount is {{ people }}.');

  it.each(['\n', '\r\n'])('keeps indented code context when editing across a blank line (%j)', (newline) => {
    const session = createCompilerV2CompileSession();
    const prefix = '    code' + newline.repeat(2);
    for (const tail of ['', '2', '2.', '2. ', '2. x', '1. x', '2) x', '    next', '2) x', 'Text']) {
      const text = prefix + tail;
      expect(session.compileShared(text), JSON.stringify(text)).toStrictEqual(freshResult(text));
    }
    session.dispose();
  });

  it('retains reference IDs outside a structural edit and rechecks a changed definition', () => {
    const session = createCompilerV2CompileSession();
    const initial = '[Link][docs]\n\nFirst paragraph\n\n[docs]: https://example.org/docs';
    session.compileShared(initial);
    const split = initial.replace('First paragraph', 'First\n\nparagraph');
    expect(session.compileShared(split)).toStrictEqual(freshResult(split));
    expect(session.stats.mode).toBe('incremental');
    const renamed = split.replace('[docs]:', '[other]:');
    expect(session.compileShared(renamed)).toStrictEqual(freshResult(renamed));
  });

  it('moves validation diagnostics after whitespace edits at a macro boundary', () => {
    const session = createCompilerV2CompileSession();
    const initial = ['<!-- rhemlet: local-draft-4 + macros -->', '',
      '<macro name="greeting">', 'Hello', '</macro>', '', '<use macro="greeting">', '',
      '<number bind="n" label="N" initial="1">', '',
      '<validation when="{{ n > 2 }}" message="Too low" fields="n">'].join('\r\n');
    const first = session.compileShared(initial);
    if (!first.ok) throw new Error(JSON.stringify(first.diagnostics));
    const runtime = createLocalRuntime(first.document);
    expect(runtime.validate()).toHaveLength(1);
    for (const gap of [' ', ' \t', ' \t\r\n', '\r\n\r\n', '']) {
      const text = initial.replace('</macro>', '</macro>' + gap);
      const result = session.compileShared(text);
      expect(result).toStrictEqual(freshResult(text));
      expect(session.stats.compiledCharacters).toBeLessThan(12);
      if (!result.ok) throw new Error('Expected a valid document');
      expect(updateLocalRuntime(runtime, result.document).ok).toBe(true);
      const expected = createLocalRuntime(result.document);
      expect(runtime.validate()).toStrictEqual(expected.validate());
      expected.dispose();
    }
    runtime.dispose();
  });

  it.each(['', '<!-- mixed -->\r\n\r\n'])('splices structural edits and restores a rejected table edit %s', (prefix) => {
    const session = createCompilerV2CompileSession();
    let text = prefix + ['# Title', '', 'First paragraph', '', 'Second paragraph', '',
      '<table key="id" bind="selected">', '| id | Amount |', '| --- | --- |', '| first | 123 |',
      '</table>', '', 'Footer.'].join('\r\n');
    const initial = text;
    const snapshot = session.compileShared(text);
    for (const [find, replacement] of [
      ['First paragraph', 'First\r\n\r\nparagraph'],
      ['paragraph\r\n\r\nSecond', 'paragraph Second'],
      ['# Title', ' # Title'],
      ['| id |', '| |id |'],
      ['| |id |', '| id |'],
      ['Footer.', 'Footer **emphasis**.'],
    ]) {
      text = text.replace(find, replacement);
      const result = session.compileShared(text);
      expect(result).toStrictEqual(freshResult(text));
      expect(result.ok).toBe(replacement !== '| |id |');
      expect(session.stats.compiledCharacters).toBeLessThan(text.length);
    }
    expect(snapshot).toStrictEqual(freshResult(initial));
  });

  it('keeps parse diagnostics in document coordinates and repairs an attribute separator', () => {
    const session = createCompilerV2CompileSession();
    const initial = '<!-- comment -->\n\n😀\n\n<number bind="n" label="N" initial="2">\n\nFooter.';
    session.compileShared(initial);
    for (const separator of ['!', '?', '  ']) {
      const text = initial.replace(' label=', separator + ' label=');
      expect(session.compileShared(text)).toStrictEqual(freshResult(text));
      expect(session.stats.mode).toBe('incremental');
    }
  });

  it('rechecks comment boundaries when the closing marker breaks', () => {
    const session = createCompilerV2CompileSession();
    const initial = '#<!-- test -->\n\n# Heading\n\n<number bind="n" label="N" initial="2">';
    session.compileShared(initial);
    const broken = initial.replace('-->', '--   >');
    expect(session.compileShared(broken)).toStrictEqual(freshResult(broken));
  });

  it.each(['streaming', 'final'] as const)('retains clean %s fragments until recovery needs literal ranges', (phase) => {
    const session = createCompilerV2CompileSession();
    const options = { strict: false };
    const initial = '<!-- comment -->\n\n# Title\n\nParagraph\n\nFooter';
    session.compileShared(initial, options, phase);
    for (const replacement of ['Para\n\ngraph', '<panel>\nText', 'Repaired']) {
      const text = initial.replace('Paragraph', replacement);
      expect(session.compileShared(text, options, phase)).toStrictEqual(freshResult(text, options, phase));
      if (replacement.startsWith('Para')) expect(session.stats.compiledCharacters).toBeLessThan(text.length);
    }
  });

  it('matches a fresh session for implicit and explicit final compiles', () => {
    const session = createCompilerV2CompileSession();
    try {
      expect(session.compile(source)).toStrictEqual(freshResult(source));
      expect(session.compile(source, undefined, 'final')).toStrictEqual(freshResult(source, undefined, 'final'));
    } finally {
      session.dispose();
    }
  });

  it('reuses blocks across edits and still matches a fresh compile', () => {
    const session = createCompilerV2CompileSession();
    try {
      session.compileShared!(source);
      expect(session.stats.mode).toBe('full');
      session.compileShared!(source);
      expect(session.stats.mode).toBe('cached');
      expect(session.compileShared!(edited)).toStrictEqual(freshResult(edited));
      expect(session.stats.mode).toBe('incremental');
      expect(session.stats.reusedBlocks).toBeGreaterThan(0);
    } finally {
      session.dispose();
    }
  });

  it('compiles document-scoped syntax and caches the resulting revision', () => {
    const session = createCompilerV2CompileSession();
    const complex = 'First line\n<badge>Ready</badge> [site][ref].\n\n[ref]: /guide';
    try {
      const first = session.compileShared(complex);
      expect(first).toStrictEqual(freshResult(complex));
      expect(session.compileShared(complex)).toBe(first);
      expect(session.stats).toMatchObject({ mode: 'cached', compiledCharacters: 0 });
      expect(session.compileShared(source)).toStrictEqual(freshResult(source));
    } finally {
      session.dispose();
    }
  });

  it('reuses document-scoped Markdown across prose, table and fenced-code edits', () => {
    const doc = [
      '> A quote on two lines', '> retains its context.', '',
      '# Heading', '', 'A paragraph with `inline code` and **emphasis**.', '',
      '| Language | Example |', '| --- | --- |', '| Python | `print(1)` shows a value |', '',
      '```python', 'print(1)', '```', '', 'The last paragraph.',
    ].join('\n');
    const session = createCompilerV2CompileSession();
    const first = session.compileShared(doc);
    let text = doc;
    for (const [before, after] of [
      ['# Heading', '# Heading revised'], ['emphasis**.', 'emphasis**. Revised'],
      ['shows a value', 'shows a new value'], ['\nprint(1)\n', '\nprint(42)\n'],
    ]) {
      text = text.replace(before, after);
      expect(session.compileShared(text)).toStrictEqual(freshResult(text));
      expect(session.stats.mode).toBe('incremental');
      expect(session.stats.compiledCharacters).toBeLessThan(text.length);
    }
    expect(first.ok && first.document.source).toBe(doc);
    text = text.replace('print(42)', '```\nAn extra paragraph.');
    expect(session.compileShared(text)).toStrictEqual(freshResult(text));
    expect(session.stats.mode).toBe('full');
    session.dispose();
  });

  it('rebases declaration metadata when an isolated heading moves it', () => {
    const doc = ['<!-- comment -->', '', '# Heading', '', '<const name="price" value="{{ 20 }}">', '',
      '<number bind="seats" label="Seats" initial="2">', '', 'Total: {{ seats * price }}.', '', 'Footer.'].join('\r\n');
    const session = createCompilerV2CompileSession();
    const before = session.compileShared(doc);
    expect(before.ok).toBe(true);
    const updated = doc.replace('# Heading', '# Heading revised');
    const after = session.compileShared(updated);
    expect(after).toStrictEqual(freshResult(updated));
    expect(session.stats.mode).toBe('incremental');
    expect(before).toStrictEqual(freshResult(doc));
    expect(session.compileShared(updated.replace('Footer.', '[Footer]: /target'))).toStrictEqual(
      freshResult(updated.replace('Footer.', '[Footer]: /target')),
    );
    expect(session.stats.mode).toBe('full');
    session.dispose();
  });

  it('reparses quote content and individual rows in a document-scoped revision', () => {
    const table = ['| Item | Value |', '| --- | --- |', ...Array.from({ length: 500 }, (_, i) =>
      `| Row ${i} | A markdown cell with \`inline code\` and **emphasis** |`)].join('\r\n');
    const doc = ['> Read [the guide](/guide).', '> Start with this example.', '', table, '', 'Footer.'].join('\r\n');
    const session = createCompilerV2CompileSession();
    expect(session.compileShared(doc).ok).toBe(true);
    const quoted = doc.replace('this example', 'that example');
    expect(session.compileShared(quoted)).toStrictEqual(freshResult(quoted));
    expect(session.stats.mode).toBe('incremental');
    const row = quoted.replace('| Row 250 |', '| Row 250 revised |');
    expect(session.compileShared(row)).toStrictEqual(freshResult(row));
    expect(session.stats).toMatchObject({ mode: 'incremental', compiledBlocks: 1 });
    expect(session.stats.compiledCharacters).toBeLessThan(150);
  });

  it('reuses document syntax while validating component attributes and body edits', () => {
    const doc = ['<!-- comment -->', '', '<number bind="seats" label="Seats" initial="2" max="5">', '',
      '<card title="Summary">', '', 'Current seats: {{ seats }}.', '', '</card>', '', 'Footer.'].join('\n');
    const session = createCompilerV2CompileSession();
    expect(session.compileShared(doc).ok).toBe(true);
    let text = doc.replace('Footer.', 'End of document.');
    const proseEdit = session.compileShared(text);
    expect(proseEdit).toStrictEqual(freshResult(text));
    text = text.replace('label="Seats"', 'label="Available seats"');
    const labelEdit = session.compileShared(text);
    expect(labelEdit).toStrictEqual(freshResult(text));
    expect(session.stats.mode).toBe('incremental');
    if (!proseEdit.ok || !labelEdit.ok) throw new Error('Expected compiled documents');
    expect(labelEdit.document.bindings).toBe(proseEdit.document.bindings);
    for (const [before, after] of [
      ['initial="2"', 'initial="3"'],
      ['Current seats', 'Remaining seats'], ['initial="3"', 'initial="9"'], ['initial="9"', 'initial="4"'],
    ]) {
      text = text.replace(before, after);
      expect(session.compileShared(text)).toStrictEqual(freshResult(text));
      expect(session.stats.mode).toBe('incremental');
    }
  });

  it('stabilizes streaming snapshots without replacing the final revision', () => {
    const session = createCompilerV2CompileSession();
    const partial = source + '\n\n<card> {{ pending';
    try {
      const final = session.compileShared(source);
      expect(session.compile(partial, undefined, 'streaming')).toStrictEqual(freshResult(partial, undefined, 'streaming'));
      expect(session.compile(partial, { sourcePhase: 'streaming' })).toMatchObject({ ok: true, status: 'partial' });
      expect(session.stats).toMatchObject({ mode: 'streaming', compiledCharacters: 0 });
      expect(session.compileShared(source)).toBe(final);
    } finally {
      session.dispose();
    }
  });

  it('revalidates options and phase on the same source', () => {
    const session = createCompilerV2CompileSession();
    const invalidPhase = 'undefined' as LocalSourcePhase;
    try {
      expect(session.compile(source).ok).toBe(true);
      expect(session.compile(source, { sourcePhase: invalidPhase })).toMatchObject({
        ok: false, diagnostics: [{ messageKey: 'local.options.invalid.source-phase' }],
      });
      expect(session.compile(source, undefined, invalidPhase)).toMatchObject({ ok: false, status: 'failed' });
      expect(session.compile(source, { sourcePhase: 'streaming' }, 'final')).toMatchObject({ ok: true, status: 'valid' });
      const options = { limits: { maxParseWork: 2 } };
      expect(session.compile(source, options)).toStrictEqual(freshResult(source, options));
      expect(session.compile(source, options)).toMatchObject({ ok: false, diagnostics: [{ code: 'local.budget' }] });
      expect(session.compile(source).ok).toBe(true);
      expect(session.compile(source, { limits: {} }).ok).toBe(true);
      const unknownLimit = { limits: { maxUnknown: 1 } } as unknown as LocalCompileOptions;
      expect(session.compile(source, unknownLimit)).toMatchObject({
        ok: false, diagnostics: [{ code: 'local.options.invalid' }],
      });
    } finally {
      session.dispose();
    }
  });

  it('rejects compiles after dispose', () => {
    const session = createCompilerV2CompileSession();
    session.dispose();
    expect(() => session.compileShared!(source)).toThrow(/disposed/);
  });

  it('reports a malformed source without disturbing the retained document', () => {
    const session = createCompilerV2CompileSession();
    try {
      const before = session.compileShared(source);
      expect(session.compile(null as unknown as string, undefined, 'final')).toMatchObject({
        ok: false, status: 'failed', diagnostics: [{ messageKey: 'local.parse.source' }],
      });
      expect(session.compileShared(source)).toBe(before);
    } finally {
      session.dispose();
    }
  });
});

describe('default compile worker V2 session', () => {
  const source = [
    '<slider bind="people" label="People" initial="2" min="0" max="10">',
    '',
    '## Headcount',
    '',
    'Current headcount: {{ people }}.',
    '',
    '- one',
    '- two',
  ].join('\n');

  const edited = source.replace('Current headcount: {{ people }}.', 'The current headcount is {{ people }}.');

  interface FakeScope extends LocalCompileWorkerScope {
    responses: LocalCompileWorkerResponse[];
  }

  function createScope(): FakeScope {
    const scope: FakeScope = {
      onmessage: null,
      responses: [],
      postMessage(message: LocalCompileWorkerResponse): void {
        scope.responses.push(message);
      },
    };
    return scope;
  }

  function requestEvent(data: unknown): MessageEvent {
    return { data } as unknown as MessageEvent;
  }

  it.each([
    { before: source, after: edited },
    { before: 'See [guide][ref].\n\n[ref]: /guide', after: 'See [guide][ref].\n\n[ref]: /updated' },
  ])('answers full requests and patch edits for $before', ({ before, after }) => {
    const scope = createScope();
    const control = startLocalCompileWorker(scope);
    try {
      scope.onmessage!(requestEvent({ id: 1, source: before, protocol: LOCAL_RESULT_PATCH_PROTOCOL }));
      const first = scope.responses[0];
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      const firstResponse = first as { result: LocalCompileResult; revision?: number };
      expect(firstResponse.result).toStrictEqual(freshResult(before));

      scope.onmessage!(requestEvent({
        id: 2,
        protocol: LOCAL_RESULT_PATCH_PROTOCOL,
        baseRevision: firstResponse.revision,
        revision: (firstResponse.revision ?? 0) + 1,
        edit: diffSourceEdit(before, after),
      }));
      const second = scope.responses[1];
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      const secondResponse = second as { result?: LocalCompileResult; patch?: Parameters<typeof applyLocalResultPatch>[1] };
      if (secondResponse.patch) {
        expect(applyLocalResultPatch(firstResponse.result, secondResponse.patch)).toStrictEqual(freshResult(after));
      } else if (secondResponse.result) {
        expect(secondResponse.result).toStrictEqual(freshResult(after));
      } else {
        throw new Error('The patch response carried neither a patch nor a result');
      }
    } finally {
      control.dispose();
    }
  });
});

describe('V2 control label and presentation revisions', () => {
  const flat = (count: number) => Array.from({ length: count }, (_, i) =>
    `<${i % 2 ? 'number' : 'slider'} bind="value${i}" label='Label ${i}' min="0" max="100" initial="10" />`,
  ).join('\r\n');

  it('reuses semantics for same-width and shifting labels while giving callers mutable independent output', () => {
    let source = flat(30);
    const session = createCompilerV2Session(source);
    const first = unwrapV2(session.compile());
    expect(first.result).toStrictEqual(compileLocal(source));
    first.document.nodes[0].attrs!.label = 'Caller label';
    first.document.nodes[0].range.end = -1;
    first.document.nodes[0].children!.push(first.document.nodes[1]);
    first.document.bindings.value0.nodeIds[0] = 'Caller id';
    first.document.initialState.value0 = -1;
    first.document.kernel!.bindingAttributes!.value0.bind = 'Caller bind';

    for (const [before, insert] of [['Label 11', 'Title 11'], ['Label 17', 'Longer title 17'], ['Longer title 17', 'A']]) {
      const from = source.indexOf(before);
      const to = from + before.length;
      source = source.slice(0, from) + insert + source.slice(to);
      const changed = unwrapV2(session.edit(from, to, insert));
      expect(changed.work.semantics).toBe('reused');
      expect(changed.work.scannedCodeUnits).toBeLessThan(400);
      expect(changed.result).toStrictEqual(unwrapV2(compileV2(source)).result);
      expect(changed.result).toStrictEqual(compileLocal(source));
      expect(changed.document.dependencies).toBe(first.document.dependencies);
      expect(Object.isFrozen(changed.document.dependencies)).toBe(true);
      expect(sameControlRevision(first.document, changed.document)).toBe(false);
    }
    expect(unwrapV2(session.compile()).result).toStrictEqual(compileLocal(source));
  });

  it('preserves syntax after reuse and reevaluates semantic and invalid edits', () => {
    let source = flat(4);
    const session = createCompilerV2SharedSession(source);
    let previous = unwrapV2(session.compile());
    for (const [before, insert, semantics] of [
      ['Label 1', 'Longer label', 'reused'],
      ['initial="10"', 'initial="20"', 'evaluated'],
      ['Longer label', 'Label &amp; more', 'evaluated'],
    ]) {
      const from = source.indexOf(before);
      const to = from + before.length;
      source = source.slice(0, from) + insert + source.slice(to);
      const current = unwrapV2(session.edit(from, to, insert));
      expect(current.work.semantics).toBe(semantics);
      expect(current.result).toStrictEqual(unwrapV2(compileV2(source)).result);
      expect(current.result).toStrictEqual(compileLocal(source));
      expect(sameControlRevision(previous.document, current.document)).toBe(semantics === 'reused');
      expect(current.document.bindings === previous.document.bindings).toBe(semantics === 'reused');
      previous = current;
    }
    const from = source.indexOf('min="0"');
    const end = from + 'min="0"'.length;
    const insert = 'min="invalid"';
    source = source.slice(0, from) + insert + source.slice(end);
    const invalid = session.edit(from, end, insert);
    expect(invalid).toMatchObject({ supported: true, result: { ok: false }, work: { semantics: 'evaluated' } });
    expect(invalid.result).toStrictEqual(compileLocal(source));
  });

  it('keeps shared metadata and unchanged control nodes at scale', () => {
    const source = flat(5_000);
    const session = createCompilerV2SharedSession(source);
    const initial = unwrapV2(session.compile());
    const before = 'Label 2500';
    const from = source.indexOf(before);
    const changed = unwrapV2(session.edit(from, from + before.length, 'Title 2500'));
    expect(changed.work).toMatchObject({ semantics: 'reused' });
    expect(changed.work.parsedSpans).toBeLessThan(5);
    expect(changed.document.nodes[2499]).toBe(initial.document.nodes[2499]);
    expect(changed.document.nodes[2500].attrs!.label).toBe('Title 2500');
    expect(changed.document.nodes[2501]).toBe(initial.document.nodes[2501]);
    expect(changed.document.dependencies).toBe(initial.document.dependencies);
    expect(changed.document.kernel).toBe(initial.document.kernel);
    expect(sameControlRevision(initial.document, changed.document)).toBe(true);
  });

  it('adopts a shared title edit without migrating controls and updates canonical source ranges', () => {
    let source = [
      '<slider bind="amount" label="Amount" initial="2">',
      '## Heading',
      '{{ amount }}',
      '<number bind="counterValue" label="Count" initial="6">',
    ].join('\n\n');
    const session = createCompilerV2SharedSession(source);
    const initial = unwrapV2(session.compile());
    const runtime = createLocalRuntime(initial.document);
    expect(runtime.setParameters({ amount: 9 })).toEqual([]);
    const state = runtime.snapshot().state;
    const heading = source.indexOf('Heading');
    const title = 'A longer heading';
    source = source.slice(0, heading) + title + source.slice(heading + 'Heading'.length);
    const revised = unwrapV2(session.edit(heading, heading + 'Heading'.length, title));
    expect(revised.work.semantics).toBe('reused');
    expect(revised.result).toStrictEqual(compileLocal(source));
    expect(samePresentationRevision(initial.document, revised.document)).toBe(true);
    expect(updateLocalRuntime(runtime, revised.document)).toMatchObject({ ok: true, changed: true });
    expect(runtime.snapshot().state).toBe(state);
    expect(runtime.getParameters().amount).toBe(9);
    const shifted = revised.document.nodes.at(-1)!;
    expect(shifted.range.start).toBe(source.indexOf('<number'));
    expect(localRuntimeNode(runtime, shifted.id)).toBe(shifted);

    const attribute = source.indexOf('initial="2"');
    const semantic = unwrapV2(session.edit(attribute, attribute + 'initial="2"'.length, 'initial="3"'));
    expect(semantic.work.semantics).toBe('evaluated');
    expect(samePresentationRevision(revised.document, semantic.document)).toBe(false);
    expect(updateLocalRuntime(runtime, semantic.document).ok).toBe(true);
    expect(runtime.getParameters().amount).toBe(3);
  });

  it('retains nested panels and publishes only the edited root as a new presentation', () => {
    let source = [
      '<panel>\n<panel>\n' + flat(4) + '\n</panel>\n</panel>',
      '<panel>\n<slider bind="lastValue" label="Last" initial="2">\n</panel>',
    ].join('\n\n');
    const session = createCompilerV2SharedSession(source);
    const first = unwrapV2(session.compile());
    expect(first.result).toStrictEqual(compileLocal(source));
    const runtime = createLocalRuntime(first.document);
    expect(runtime.setParameters({ value1: 13 })).toEqual([]);
    const previousRoots = presentationRevision(first.document)!.roots!;
    for (const [before, insert] of [['Label 1', 'Longer nested label'], ['Longer nested label', 'Fresh nested label']]) {
      const from = source.indexOf(before);
      const to = from + before.length;
      source = source.slice(0, from) + insert + source.slice(to);
      const updated = unwrapV2(session.edit(from, to, insert));
      expect(updated.work.semantics).toBe('reused');
      expect(updated.result).toStrictEqual(compileLocal(source));
      expect(samePresentationRevision(first.document, updated.document)).toBe(true);
      const roots = presentationRevision(updated.document)!.roots!;
      expect(roots[0]).not.toBe(previousRoots[0]);
      expect(roots[1]).toBe(previousRoots[1]);
      expect(updateLocalRuntime(runtime, updated.document).ok).toBe(true);
      expect(runtime.getParameters().value1).toBe(13);
    }
  });

  it('resets internal bindings after a title edit just as a full runtime update does', () => {
    const source = '## Heading\n\n<slider label="Anonymous" initial="2">';
    const session = createCompilerV2SharedSession(source);
    const initial = unwrapV2(session.compile());
    const runtime = createLocalRuntime(initial.document);
    const slider = initial.document.nodes[1];
    expect(runtime.set(slider, 9)).toEqual([]);
    const result = unwrapV2(session.edit(3, 10, 'Longer heading'));
    expect(result.work.semantics).toBe('reused');
    expect(samePresentationRevision(initial.document, result.document)).toBe(false);
    expect(updateLocalRuntime(runtime, result.document).ok).toBe(true);
    expect(runtime.get(result.document.nodes[1])).toBe(2);
  });
});

describe('default checkpoint compile session', () => {
  const source = '<input bind="value" label="Value" initial="Draft">\n\nCurrent value: {{ value }}.';

  it('preserves both factory spellings and isolates public copies from the shared result', () => {
    expect(createJsCompileSession).toBe(createCompilerV2CompileSession);
    const session = createJsCompileSession();
    expect(session).toBeInstanceOf(LocalCompileSession);
    try {
      const shared = session.compileShared(source);
      expect(shared.ok).toBe(true);
      const copied = session.compile(source);
      expect(copied).toStrictEqual(shared);
      if (!copied.ok) throw new Error('Expected compiled document');
      copied.document.nodes[0].attrs!.label = 'changed';
      expect(session.compileShared(source)).toBe(shared);
      expect(session.compile(source)).toStrictEqual(shared);
      expect(session.stats.stages?.publicSnapshotMs).toBeGreaterThanOrEqual(0);
    } finally {
      session.dispose();
    }
  });

  it('keeps streaming separate, reports real work, and needs no idle preparation', async () => {
    const session = new LocalCompileSession();
    try {
      expect(session.compileShared(source, undefined, 'final', true)).toMatchObject({ ok: true, status: 'valid' });
      expect(session.stats).toMatchObject({ mode: 'full', sharedNodes: 0 });
      expect(session.stats.stages?.totalMs).toBeGreaterThanOrEqual(0);
      expect(session.stats.stages?.parseMs).toBeGreaterThanOrEqual(0);
      expect(session.stats.stages?.semanticMs).toBeGreaterThanOrEqual(0);
      expect(session.compileShared(source + '\n\n{{ unfinished', undefined, 'streaming')).toMatchObject({
        ok: true, status: 'partial',
      });
      expect(session.stats.mode).toBe('streaming');
      expect(session.compileShared(source, undefined, 'final', true)).toMatchObject({ ok: true, status: 'valid' });
      expect(session.stats).toMatchObject({ mode: 'cached', compiledBlocks: 0, compiledCharacters: 0 });
      expect(session.stats.sharedNodes).toBeGreaterThan(0);
      expect(session.hasPendingPreparation).toBe(false);
      expect(session.prepare()).toBe(false);
      expect(await session.prepareAsync()).toBe(false);
    } finally {
      session.dispose();
    }
  });
});

describe('V2 compiler syntax and IR parity', () => {
  type Outcome = ReturnType<typeof compileV2>;

  function check(label: string, expected: ReturnType<typeof compileLocalTrackedPlain>, actual: Outcome): void {
    expect(actual.supported, label).toBe(true);
    if (actual.supported) expect(actual.result, label).toStrictEqual(expected);
  }

  it('invalidates symbol readers across the document and retains unrelated semantic tasks', () => {
    let source = [
      '<const name="base" value="{{ 2 }}">',
      '<computed name="derived" value="{{ base }}">',
      'Dependent {{ derived }}.',
      ...Array.from({ length: 40 }, (_, index) => `Independent {{ ${index} + 1 }}.`),
      '[ref]: /document-context',
    ].join('\n\n');
    const session = createCompilerV2Session(source);
    check('initial', compileLocalTrackedPlain(source), session.compile());
    function edit(before: string, insert: string) {
      const from = source.indexOf(before);
      const result = session.edit(from, from + before.length, insert);
      source = source.slice(0, from) + insert + source.slice(from + before.length);
      check(source, compileLocalTrackedPlain(source), result);
      expect(result.work.semanticTasks?.reused).toBeGreaterThanOrEqual(40);
      expect(result.work.semanticTasks?.evaluated).toBeLessThan(15);
      return result.result;
    }
    edit('{{ 2 }}', '{{ [2] }}');
    edit('name="base"', 'name="renamed"');
    edit('value="{{ base }}"', 'value="{{ renamed }}"');
    expect(edit('{{ [2] }}', '{{ 2 }}').ok).toBe(true);
    expect(edit('<const name="renamed"', 'New block {{ 42 }}.\n\n<const name="renamed"').ok).toBe(true);
    expect(edit('New block {{ 42 }}.\n\n<const', '<const').ok).toBe(true);
  });

  it('propagates constant values and row types to their actual consumers', () => {
    let source = [
      '<const name="denominator" value="{{ 2 }}">',
      '<const name="rate" value="{{ 10 / denominator }}">',
      '<const name="rows" value="{{ [2] }}">',
      '<data-table label="Rows" rows="{{ rows }}" key="{{ item }}">',
      '<column label="Price" value="{{ item * rate }}">',
      '</data-table>',
      'Rate {{ rate }}.',
      'Unrelated {{ 3 }}.',
    ].join('\n\n');
    const session = createCompilerV2Session(source);
    expect(session.compile().result.ok).toBe(true);
    for (const [before, after, ok] of [
      ['{{ 2 }}', '{{ 0 }}', false],
      ['{{ 0 }}', '{{ 4 }}', true],
      ['{{ [2] }}', '{{ ["x"] }}', false],
      ['{{ ["x"] }}', '{{ [2] }}', true],
    ] as const) {
      const from = source.indexOf(before);
      source = source.slice(0, from) + after + source.slice(from + before.length);
      const result = session.edit(from, from + before.length, after);
      expect(result.result.ok).toBe(ok);
      check(source, compileLocalTrackedPlain(source), result);
      expect(result.work.semanticTasks?.reused).toBeGreaterThan(0);
    }
  });

  it('revalidates navigation targets when a document-scoped heading changes', () => {
    const source = '<!-- document parser -->\n\n## Original heading\n\n<anchor id="reserved-heading">';
    const session = createCompilerV2Session(source);
    expect(session.compile().result.ok).toBe(true);
    const from = source.indexOf('Original');
    const changed = session.edit(from, from + 'Original'.length, 'Reserved');
    const edited = source.replace('Original', 'Reserved');
    expect(changed.result.ok).toBe(false);
    check(edited, compileLocalTrackedPlain(edited), changed);
  });

  it('invalidates expanded instances when a macro argument changes', () => {
    let source = [
      '<!-- rhemlet: local-draft-4 + macros -->',
      '<use macro="message" value="{{ 3 }}">',
      '<use macro="message" value="{{ 4 }}">',
      '<macro name="message" params="value">',
      'Value {{ value }}.',
      '</macro>',
      'Outside {{ 2 }}.',
    ].join('\n\n');
    const session = createCompilerV2Session(source);
    expect(session.compile().result.ok).toBe(true);
    for (const [before, after, ok] of [
      ['{{ 3 }}', '{{ [3] }}', false],
      ['{{ [3] }}', '{{ 8 }}', true],
    ] as const) {
      const from = source.indexOf(before);
      source = source.slice(0, from) + after + source.slice(from + before.length);
      const result = session.edit(from, from + before.length, after);
      expect(result.result.ok).toBe(ok);
      check(source, compileLocalTrackedPlain(source), result);
      expect(result.work.semanticTasks?.reused).toBeGreaterThan(0);
    }
  });

  it.each(corpus.cases)('$name', ({ name, source, options, ok, diagnostic, recovery }) => {
    const expected = compileLocalTrackedPlain(source, options);
    expect(expected.ok).toBe(ok);
    if (diagnostic) expect(expected.diagnostics.map((item) => item.code)).toContain(diagnostic);
    if (recovery) expect(expected.recoveries?.map((item) => item.code)).toContain(recovery);
    check(name, expected, compileV2(source, options));
    check(`${name} (session)`, expected, createCompilerV2Session(source, options).compile());
  });

  it('keeps diagnostic and recovery ranges in raw UTF-16 coordinates', () => {
    const source = '🚀 前文\r\n\r\n<card>\n文字\r\n\r\n## 后续\n\n后文';
    const options: LocalCompileOptions = { strict: false };
    const expected = compileLocalTrackedPlain(source, options);
    const start = source.indexOf('<card>');
    const end = source.indexOf('## 后续');
    expect(expected.ok).toBe(true);
    expect(expected.recoveries).toMatchObject([{
      code: 'local.recovery.unclosed',
      causeRange: { start, end: start + '<card>'.length },
      affectedRange: { start, end },
      boundary: 'heading',
    }]);
    expect(expected.diagnostics).toContainEqual(expect.objectContaining({
      code: 'local.recovery.unclosed',
      range: { start, end: start + '<card>'.length },
      line: 3,
      column: 1,
    }));
    check('raw UTF-16 recovery ranges', expected, compileV2(source, options));
  });

  it.each([
    '<badge tone="success">Ready</badge>',
    '# Build\n\n<badge>**Ready**</badge>  \n\n<badge></badge>\n\n# Next',
    '<panel>\n<badge tone="success">Ready</badge>\n\n</panel>',
  ])('keeps the paragraph wrapper and reserved IDs for a standalone inline component %s', (source) => {
    check('standalone inline component', compileLocalTrackedPlain(source), compileV2(source));
  });

  it.each([
    'First line\n<badge>Ready</badge>',
    '<badge>Ready</badge>\nContinuation',
  ])('keeps inline components in a multiline paragraph %s', (source) => {
    check('inline component in a paragraph', compileLocalTrackedPlain(source), compileV2(source));
  });

  it.each([
    ['footnotes and definitions', 'A note[^note]. [Link][reference].\n\n[^note]: A **footnote**.\n\n[reference]: /docs "Docs"'],
    ['loose and lazy list items', '1. First\n\n   Second paragraph\n\n   > Nested quote\n2. Last\ncontinuation'],
    ['indented and unclosed code', '    {{ literal }}\n\nOther\n\n~~~md\n<card>literal</card>'],
    ['inline native HTML and autolinks', 'A <b>bold</b> word, <local@example.com>, and <img alt="Photo" src="/photo.png">.'],
    ['native HTML table', '<table><thead><tr><th>Value</th></tr></thead><tbody><tr><td>2</td></tr></tbody></table>'],
    ['multiline attributes and inline components', '<number\n  bind="count"\n  label="Count"\n  initial="2">\n\nThe <badge>label</badge> and {{ count }}.'],
    ['inline component in a quote continuation', '> Quote\r\n<badge>Ready</badge>'],
    ['inline component in a list continuation', '- [x] Task\n<badge>Ready</badge>'],
    ['inline component in a table continuation', '| A | B |\n| - | - |\n| 1 | 2 |\n<badge>Ready</badge>'],
    ['author styles', '<style>p { color: red; }</style>\n\nAn authored paragraph.'],
    ['macro expansion', '<!-- rhemlet: local-draft-4 + macros -->\n<use macro="greeting">\n<macro name="greeting">\n**Hi**\n</macro>'],
    ['named and numeric character references in attributes', '<number bind="n" label="Caf&#233; &copy; &amp; tea" initial="2">'],
    ['component source alias', '<slider label="Label" initial="2">\n\nNext'],
    ['malformed attribute', '<slider label="broken" label="duplicate" initial="2">'],
    ['nested inline code emphasis', 'This ***`code`*** and _more_.'],
    ['trailing spaces on a heading', '## Heading   \n\nText'],
  ])('compiles %s with identical IDs, fields and diagnostics', (label, source) => {
    check(label, compileLocalTrackedPlain(source), compileV2(source));
  });

  it.each(corpus.traces)('$name', ({ name, source, options, edits }) => {
    let revision = source;
    const session = createCompilerV2Session(revision, options);
    const verify = (step: string, incremental: Outcome) => {
      const expected = compileLocalTrackedPlain(revision, options);
      const cold = compileV2(revision, options);
      check(`${name} ${step} (cold)`, expected, cold);
      check(`${name} ${step} (session)`, expected, incremental);
      expect(incremental.supported, `${name} ${step} warm/cold coverage`).toBe(cold.supported);
      if (cold.supported && incremental.supported) {
        expect(incremental.result).toStrictEqual(cold.result);
      }
    };

    verify('initial', session.compile());
    for (const [index, { before, insert }] of edits.entries()) {
      const from = revision.indexOf(before);
      expect(from, `edit ${index + 1} of ${name}: ${before}`).toBeGreaterThanOrEqual(0);
      expect(revision.lastIndexOf(before), `unique edit ${index + 1} of ${name}`).toBe(from);
      const to = from + before.length;
      revision = revision.slice(0, from) + insert + revision.slice(to);
      verify(`edit ${index + 1}`, session.edit(from, to, insert));
    }
  });
});

describe('incremental compiler v2', () => {
  function checkRevision(source: string, warm: CompilerV2Result, label: string): void {
    const cold = compileV2(source);
    expect(warm.result, label).toStrictEqual(cold.result);
    expect(cold.result, label).toStrictEqual(compileLocal(source));
  }

  function prose(count: number, separator = '\n\n'): string {
    return Array.from({ length: count }, (_, index) => `Paragraph ${index} contains ordinary text.`).join(separator);
  }

  it('reparses a bounded window and reuses both sides of a middle edit', () => {
    const source = prose(1000);
    const session = createCompilerV2Session(source);
    const initial = session.compile();
    expect(initial.work.reparsedFrom).toBe(0);
    expect(initial.work.reparsedTo).toBe(source.length);
    expect(initial.work.scannedCodeUnits).toBe(source.length);
    expect(initial.work.reusedSpans).toBe(0);
    expect(initial.work.parsedSpans).toBeGreaterThan(1000);

    const from = source.indexOf('500 contains');
    const insert = '500 has';
    const to = from + '500 contains'.length;
    const revision = source.slice(0, from) + insert + source.slice(to);
    const warm = session.edit(from, to, insert);
    checkRevision(revision, warm, 'middle edit');
    expect(warm.work.reparsedFrom).toBeGreaterThan(from - 150);
    expect(warm.work.reparsedFrom).toBeLessThanOrEqual(from);
    expect(warm.work.reparsedTo).toBeGreaterThanOrEqual(from + insert.length);
    expect(warm.work.reparsedTo).toBeLessThan(to + 150);
    expect(warm.work.scannedCodeUnits).toBeLessThan(250);
    expect(warm.work.parsedSpans).toBeGreaterThan(0);
    expect(warm.work.parsedSpans).toBeLessThan(10);
    expect(warm.work.reusedSpans).toBeGreaterThan(initial.work.parsedSpans - 10);

    const repeated = session.compile();
    expect(repeated.result).toStrictEqual(warm.result);
    expect(repeated.work).toEqual({
      reparsedFrom: 0,
      reparsedTo: 0,
      scannedCodeUnits: 0,
      parsedSpans: 0,
      reusedSpans: initial.work.parsedSpans,
      semantics: 'static',
    });
  });

  it('matches cold and V1 ranges after UTF-16 and CRLF edits with reused spans', () => {
    let source = 'Before\r\n\r\nWhite 🧪 text\r\n\r\n## After\r\n\r\n**More** text\r\n\r\n<card>\r\nChild\r\n</card>\r\n';
    const session = createCompilerV2Session(source);
    checkRevision(source, session.compile(), 'initial CRLF source');

    const initialAstral = source.indexOf('🧪');
    const carriageReturn = source.indexOf('\r\n\r\n## After');
    const edits: [string, number, number, string][] = [
      ['replacing one code unit of an astral character', initialAstral + 1, initialAstral + 2, '\uddec'],
      ['removing a carriage return from CRLF', carriageReturn, carriageReturn + 1, ''],
      ['restoring CRLF and shifting reused suffix spans', carriageReturn, carriageReturn, '\r'],
      ['inserting an astral character', initialAstral, initialAstral, '🪻'],
    ];
    for (const [label, from, to, insert] of edits) {
      source = source.slice(0, from) + insert + source.slice(to);
      const warm = session.edit(from, to, insert);
      expect(warm.work.reusedSpans, label).toBeGreaterThan(0);
      checkRevision(source, warm, label);
    }
  });

  it.each([
    ['fence', '~~~ts\ntext\n', '~~~', true],
    ['component', '<card>\nText\n', '</card>', false],
  ])('compiles after a %s delimiter is removed and restored', (_, open, close, ok) => {
    const before = `Lead\n\n${open}`;
    const after = '\n\n## Suffix\n\nSuffix text.';
    const source = before + close + after;
    const session = createCompilerV2Session(source);
    checkRevision(source, session.compile(), 'closed');

    const unclosed = session.edit(before.length, before.length + close.length, '');
    expect(unclosed).toMatchObject({ result: { ok }, work: { scope: 'document' } });
    checkRevision(before + after, unclosed, 'unclosed');
    const cached = session.compile();
    expect(cached.result).toStrictEqual(unclosed.result);
    expect(cached.work.scannedCodeUnits).toBe(0);

    checkRevision(source, session.edit(before.length, before.length, close), 'restored');
  });

  it('keeps the current revision after rejecting invalid ranges', () => {
    const session = createCompilerV2Session('Initial text.\n\n## End');
    session.compile();
    const updated = session.edit(0, 'Initial'.length, 'Edited 🧪');

    for (const [from, to] of [[-1, 0], [2, 1], [0, Infinity], [0, 99], [0.5, 2], [NaN, 1]]) {
      expect(() => session.edit(from!, to!, 'Invalid')).toThrow(RangeError);
      const current = session.compile();
      expect(current.result).toStrictEqual(updated.result);
      expect(current.work.parsedSpans).toBe(0);
    }
    checkRevision('Edited 🧪 text.\n\n## End', session.compile(), 'after invalid edits');
  });

  it('reuses evaluated metadata for isolated prose in a reactive document', () => {
    const source = '<slider bind="n" label="Amount" initial="2">\n\n## Original heading\n\nTotal: {{ n * 2 }}.\n\nMore prose.';
    const session = createCompilerV2Session(source);
    const initial = session.compile();
    expect(initial.work.semantics).toBe('evaluated');
    if (!initial.result.ok) throw new Error('Expected a reactive document');
    initial.result.document.initialState.n = 99;
    const from = source.indexOf('Original');
    const replacement = 'Revised and longer';
    const result = session.edit(from, from + 'Original'.length, replacement);
    expect(result.work.semantics).toBe('reused');
    if (!result.result.ok) throw new Error('Expected a reactive document after the edit');
    expect(result.result.document.dependencies).toBe(initial.result.document.dependencies);
    expect(Object.isFrozen(result.result.document.dependencies)).toBe(true);
    checkRevision(source.replace('Original', replacement), result, 'reactive document prose edit');
  });

  it('reuses unchanged semantics for prose beside an interpolation, but reevaluates an expression edit', () => {
    let source = '<slider bind="n" label="Amount" initial="2">\n\n## Original {{ n }}\n\nOriginal **formatted** text with {{ n * 2 }}.\n\nTail.';
    const session = createCompilerV2Session(source);
    const initial = session.compile();
    for (const [before, insert, semantics] of [
      ['## Original', '## Revised heading', 'reused'],
      ['Original **', 'Updated **', 'reused'],
      ['n * 2', 'n * 3', 'evaluated'],
    ]) {
      const from = source.indexOf(before);
      expect(from).toBeGreaterThanOrEqual(0);
      const result = session.edit(from, from + before.length, insert);
      source = source.slice(0, from) + insert + source.slice(from + before.length);
      expect(result.work.semantics).toBe(semantics);
      checkRevision(source, result, before);
      if (result.result.ok && initial.result.ok && semantics === 'reused') {
        expect(result.result.document.dependencies).toBe(initial.result.document.dependencies);
      }
    }
  });

  it('rechecks author metadata when a local edit adds or removes an author attribute', () => {
    const source = '<slider bind="n" label="Amount" initial="2">\n\nValue: {{ n }}';
    const session = createCompilerV2Session(source);
    checkRevision(source, session.compile(), 'initial plain control');
    const from = source.indexOf('>');
    const css = ' css="color: red"';
    const edited = source.slice(0, from) + css + source.slice(from);
    const styled = session.edit(from, from, css);
    checkRevision(edited, styled, 'styled control');
    if (!styled.result.ok) throw new Error('Expected a styled control');
    expect(styled.result.document.capabilities?.componentStyles).toEqual({ 'local-0': 'color: red' });
    checkRevision(source, session.edit(from, from + css.length, ''), 'removed control style');
  });

  it('reevaluates heading edits when navigation observes heading slugs', () => {
    const source = '## Original heading\n\n<anchor id="unknown-heading">';
    const session = createCompilerV2Session(source);
    checkRevision(source, session.compile(), 'initial jump target');
    const from = source.indexOf('Original');
    const result = session.edit(from, from + 'Original'.length, 'Unknown');
    expect(result.work.semantics).toBe('evaluated');
    checkRevision(source.replace('Original', 'Unknown'), result, 'edited jump target');
  });

  it('matches cold output through deterministic structural edits', () => {
    const variants = [
      'ordinary prose', '## Heading', '> Quoted 🧪 text', '**Strong** and plain text', '~~~txt\nbody\n~~~',
      '<card>\nContents\n</card>', '~~~txt\nunclosed', '<card>\nunclosed', '<details>Native HTML</details>', '',
    ];
    const random = createPrng(88301);
    const blocks = ['Opening', 'A paragraph', 'Another paragraph', '## End'];
    const separator = '\n\n';
    const session = createCompilerV2Session(blocks.join(separator));
    checkRevision(blocks.join(separator), session.compile(), 'initial');
    const scopes = new Set<CompilerV2Result['work']['scope']>();

    for (let step = 0; step < 150; step++) {
      const index = random(blocks.length);
      const insert = variants[random(variants.length)]!;
      const from = blocks.slice(0, index).reduce((sum, block) => sum + block.length + separator.length, 0);
      const to = from + blocks[index]!.length;
      blocks[index] = insert;
      const warm = session.edit(from, to, insert);
      scopes.add(warm.work.scope);
      checkRevision(blocks.join(separator), warm, `edit ${step + 1} in block ${index}: ${JSON.stringify(insert)}`);
    }
    expect(scopes).toEqual(new Set([undefined, 'document']));
  });
});

describe('V2 inline parser', () => {
  function unoffset(node: LocalNode): unknown {
    const { type, range, value, children, url, title } = node;
    return {
      type, from: range.start, to: range.end,
      ...(value === undefined ? {} : { value }),
      ...(children === undefined ? {} : { children: children.map(unoffset) }),
      ...(url === undefined ? {} : { url }),
      ...(title === undefined ? {} : { title }),
    };
  }

  it('materializes UTF-16 ranges relative to the supplied block source', () => {
    const source = 'skip 😀 **x** end';
    expect(parseInline(source, 5, 13, {})).toEqual([
      { type: 'text', from: 5, to: 8, value: '😀 ' },
      {
        type: 'strong', from: 8, to: 13, children: [
          { type: 'text', from: 10, to: 11, value: 'x' },
        ],
      },
    ]);
  });

  it.each([
    'a *one **two** and three*',
    'a ***both***, **left*** and x_y_z',
    'a ***b **c*',
    'a ~~gone~~ and ~also~',
    'a **{{ n }}** and _{{ "}}" }}_',
    'a {{x}}{{y}} b',
    'a **{{x}}**😀, b',
    'a a*{{x}}*b and a_{{x}}_b',
    'a `{{ $x$ ** <plot> }}` b',
    'a `` `text` `` b',
    'a unmatched `code and **attention',
    'A 😀 and [**bold**](https://example.test).',
    'And $x + y$ or \\(z^2\\).',
    'The price is $5 and $10.',
    'a www.example.com b',
    'a WWW.Example.com.',
    'a https://example.test/f?p=1#top b',
    'a http://example.test!',
    'a &amp; &quot; &apos; &lt; &gt; &nbsp; &copy; &#128512; &#x1F600; b',
    'a &amp; \r\nb',
    'a &#42;entity&#42; and &amp;copy;',
    'a \\*literal\\* and unmatched **open',
    'a \r\nb',
    'a **b** \r\nc',
    'a  \r\nb and c\\\r\nd',
  ])('agrees with the existing parser for %j', (source) => {
    for (const markdownBreaks of [false, true]) {
      const reference = parseLocal(source, { markdownBreaks });
      const actual = parseInline(source, 0, source.length, { markdownBreaks, gfm: true });
      expect(reference.diagnostics).toEqual([]);
      expect(reference.nodes).toHaveLength(1);
      expect(reference.nodes[0].type).toBe('paragraph');
      expect(actual).toEqual(reference.nodes[0].children?.map(unoffset));
    }
  });

  it('treats tilde runs as text when GFM is disabled', () => {
    const source = 'a ~text~';
    expect(parseInline(source, 0, source.length, { gfm: false })).toEqual([
      { type: 'text', from: 0, to: source.length, value: source },
    ]);
  });

  it.each([
    'a {{ unclosed',
    'a [reference]',
    'a &CounterClockwiseContourIntegral; entity',
    'a &#0; invalid numeric entity',
    'a <Button />',
    'a mail@example.test',
    'a (https://example.test).',
    'a www&#46;example.test',
    'a *!-*~~b**~~** b',
    'a $$display$$ b',
  ])('defers unsupported syntax in %j', (source) => {
    expect(parseInline(source, 0, source.length, { gfm: true })).toBeUndefined();
  });
});

describe('experimental V2 source-to-render entry', () => {
  it('loads the same builtin implementations through the lazy view entry', async () => {
    const eager = new Set(['slider', 'number', 'panel']);
    const lazy = DEFAULT_COMPONENT_NAMES.filter((name) => !eager.has(name));
    const views = await Promise.all(lazy.map(loadDefaultComponentView));
    expect(views).toEqual(lazy.map((name) => DEFAULT_COMPONENT_VIEWS[name]));
    expect(loadDefaultComponentView('unknown-component')).toBeUndefined();
  });

  it('keeps default slider and number markup in interactive and static mode', () => {
    const source = [
      '<panel>',
      '<slider bind="amount" label="Amount" initial="2">',
      '<number bind="counterValue" label="Count" initial="6">',
      '</panel>',
    ].join('\n');
    for (const mode of ['interactive', 'static'] as const) {
      const props = { source, mode, locale: 'zh' as const, initialParameters: { amount: 9 } };
      const rendered = renderToStaticMarkup(<LocalReactiveDocumentV2 {...props} />);
      expect(rendered).toBe(renderToStaticMarkup(<LocalReactiveDocument {...props} />));
      expect(rendered).toContain('Amount');
      expect(rendered).toContain('Count');
    }
  });

  it('renders stock badges, text fields and tables without JavaScript', () => {
    const source = [
      '<badge tone="success">SSR-ready</badge>', '',
      '<input bind="name" label="Reader" initial="Alice">', '',
      '<table label="Items">', '| Item | Count |', '| --- | --- |', '| Paper | 2 |', '</table>',
    ].join('\n');
    for (const mode of ['interactive', 'static'] as const) {
      const markup = renderToStaticMarkup(<LocalReactiveDocumentV2 source={source} mode={mode} />);
      expect(markup).toBe(renderToStaticMarkup(<LocalReactiveDocument source={source} mode={mode} />));
      expect(markup).toContain('SSR-ready');
      expect(markup).toContain('Alice');
      expect(markup).toContain('Paper');
      expect(markup).not.toContain('data-rhm-component-load');
    }
    const lazyMarkup = renderToStaticMarkup(<LocalReactiveDocumentV2Lazy source={source} />);
    expect(lazyMarkup).toContain('data-rhm-component-load="loading"');
  });

  it('uses only the stock views present in the supplied configuration', () => {
    const slider = getLocalComponentDefinition('slider')!;
    const config = createLocalConfig({ presets: [], components: [slider] });
    const sliderMarkup = renderToStaticMarkup(<LocalReactiveDocumentV2 config={config}
      source={'<slider bind="n" label="Custom assembly" initial="2">'} />);
    expect(sliderMarkup).toContain('data-rhm-slider="arc"');
    expect(sliderMarkup).toContain('Custom assembly');
    const numberMarkup = renderToStaticMarkup(<LocalReactiveDocumentV2 config={config}
      source={'<number bind="n" label="Removed control" initial="2">'} />);
    expect(numberMarkup).not.toContain('data-rhm-component="number"');
  });

  it('publishes one reusable deeply frozen plain manifest per actual component', () => {
    const first = compileV2('<input bind="one" label="One">');
    const second = compileV2('<input bind="two" label="Two">');
    if (!first.supported || !first.result.ok || !second.supported || !second.result.ok) {
      throw new Error('Expected successful V2 input compilation');
    }
    const firstDefinitions = first.result.document.componentDefinitions!;
    const secondDefinitions = second.result.document.componentDefinitions!;
    expect(firstDefinitions).not.toBe(secondDefinitions);
    const manifest = firstDefinitions[0];
    expect(manifest).toBe(secondDefinitions[0]);
    expect(Object.getPrototypeOf(manifest.props)).toBe(Object.prototype);
    expect(Object.isFrozen(manifest.props.label)).toBe(true);
    expect(localComponentDigest(manifest)).toBe(localComponentDigest(getLocalComponentDefinition('input')!));
    const external = structuredClone(manifest);
    const changed = { ...external, props: { ...external.props, label: { ...external.props.label, static: true } } };
    expect(localComponentDigest(changed)).not.toBe(localComponentDigest(manifest));
  });

  it('renders reference links through the V2 source entry', () => {
    const source = 'Open [the site][1].\n\n[1]: https://example.com';
    expect(compileV2(source).result.ok).toBe(true);
    const rendered = renderToStaticMarkup(<LocalReactiveDocumentV2 source={source} />);
    expect(rendered).toBe(renderToStaticMarkup(<LocalReactiveDocument source={source} />));
    expect(rendered).toContain('the site');
  });
});

describe('V2 static projection', () => {
  it('projects static edits with cold-equivalent postorder IDs, values and UTF-16 ranges', () => {
    const lines = Array.from({ length: 80 }, (_, i) => `## Title ${i}\r\n\r\nA **bold** word ${i}.\r\n\r\n- one\r\n- two`);
    let source = lines.join('\r\n\r\n');
    const session = createCompilerV2SharedSession(source);
    const first = unwrapV2(session.compile()).result;
    const runtime = createLocalRuntime(first.document);
    let previous = first.document;
    for (const [find, insert] of [
      ['Title 35', 'Label 35'], ['Title 1', 'Long title 1'], ['Title 60', 'T'],
      ['**bold** word 10', 'bold word 10'], ['- one\r\n- two', '## Heading'],
      ['A **bold** word 25.', 'A \u{1f642} word'], ['Title 79', ''], ['Title 42', 'Updated\r\n\r\nNew root'],
      ['Heading', 'Heading **strong**'], ['Long title 1', 'Long title 1 again'],
    ]) {
      const offset = source.indexOf(find);
      expect(offset).toBeGreaterThanOrEqual(0);
      source = source.slice(0, offset) + insert + source.slice(offset + find.length);
      const actual = unwrapV2(session.edit(offset, offset + find.length, insert)).result;
      expect(actual).toStrictEqual(unwrapV2(compileV2(source)).result);
      if (find === 'Title 35') {
        expect(actual.document.nodes[0]).toBe(previous.nodes[0]);
        expect(actual.document.nodes.at(-1)).toBe(previous.nodes.at(-1));
      }
      if (find === 'Title 1') {
        expect(actual.document.nodes.at(-1)).not.toBe(previous.nodes.at(-1));
        expect(staticBlockIdentity(actual.document.nodes.at(-1)!)).toBe(staticBlockIdentity(previous.nodes.at(-1)!));
      }
      expect(updateLocalRuntime(runtime, actual.document).ok).toBe(true);
      for (const node of walkLocalNodes(actual.document.nodes)) expect(localRuntimeNode(runtime, node.id)).toBe(node);
      previous = actual.document;
    }
    expect(first.document.source).toBe(lines.join('\r\n\r\n'));
    expect(first).toStrictEqual(unwrapV2(compileV2(first.document.source)).result);
  });

  it('restarts safely across empty, static and reactive output; public results remain independent', () => {
    let source = '';
    const session = createCompilerV2SharedSession(source);
    for (const next of ['hello', '', '   ', '## Title\n\ntext', '<number bind="n" label="N" initial="3">', 'static again', '']) {
      const actual = unwrapV2(session.edit(0, source.length, next)).result;
      expect(actual).toStrictEqual(unwrapV2(compileV2(next)).result);
      source = next;
    }
    const publicSession = createCompilerV2Session('## Hello\n\nText');
    const mutable = unwrapV2(publicSession.compile()).result;
    mutable.document.nodes[0].children![0].value = 'mutated';
    expect(unwrapV2(publicSession.compile()).result).toStrictEqual(unwrapV2(compileV2('## Hello\n\nText')).result);
  });
});

describe('compiler v2 weighted sequence', () => {
  function checkBalance(tree: Sequence<unknown>): void {
    if (tree?.kind !== 'branch') return;
    expect(Math.abs(tree.left.height - tree.right.height)).toBeLessThanOrEqual(1);
    expect(tree.height).toBe(Math.max(tree.left.height, tree.right.height) + 1);
    expect(tree.width).toBe(tree.left.width + tree.right.width);
    expect(tree.size).toBe(tree.left.size + tree.right.size);
    checkBalance(tree.left);
    checkBalance(tree.right);
  }

  it('splits at item indices, shares subtrees and leaves, and traverses a suffix', () => {
    const items = Array.from({ length: 128 }, (_, index) => index);
    const tree = sequenceOf(items, () => 1);
    if (tree?.kind !== 'branch') throw new Error('Expected a branch');

    const [left, right] = splitSequence(tree, 64);
    expect(left).toBe(tree.left);
    expect(right).toBe(tree.right);
    expect(splitSequence(tree, 0)[1]).toBe(tree);
    expect(splitSequence(tree, items.length)[0]).toBe(tree);
    expect(concatSequence(null, tree)).toBe(tree);
    expect(concatSequence(tree, null)).toBe(tree);
    expect(Array.from(sequenceItems(tree, 121))).toEqual(items.slice(121));
    expect(Array.from(sequenceItems(tree, items.length))).toEqual([]);
    expect(() => splitSequence(tree, -1)).toThrow(RangeError);
    expect(() => splitSequence(tree, 1.5)).toThrow(RangeError);
    expect(() => splitSequence(tree, 129)).toThrow(RangeError);
  });

  it('matches a deterministic model across insertions, removals, splits and weighted seeks', () => {
    const random = createPrng(443);
    let model: number[] = [];
    let tree: Sequence<number> = null;
    for (let turn = 0; turn < 250; turn++) {
      const index = random(model.length + 1);
      const deleteCount = random(Math.min(model.length - index, 8) + 1);
      const insert = Array.from({ length: random(11) }, () => random(5));
      const [left, prior]: [Sequence<number>, Sequence<number>] = splitSequence(tree, index);
      const [, right]: [Sequence<number>, Sequence<number>] = splitSequence(prior, deleteCount);
      expect(Array.from(sequenceItems(left))).toEqual(model.slice(0, index));
      expect(Array.from(sequenceItems(right))).toEqual(model.slice(index + deleteCount));
      model = [...model.slice(0, index), ...insert, ...model.slice(index + deleteCount)];
      tree = concatSequence(concatSequence(left, sequenceOf(insert, (item) => item)), right);

      const width = model.reduce((sum, item) => sum + item, 0);
      expect(sizeOfSequence(tree)).toBe(model.length);
      expect(widthOfSequence(tree)).toBe(width);
      expect(Array.from(sequenceItems(tree))).toEqual(model);
      expect(locateSequence(tree, width)).toBeUndefined();
      expect(locateSequence(tree, -1)).toBeUndefined();
      const suffix = random(model.length + 1);
      expect(Array.from(sequenceItems(tree, suffix))).toEqual(model.slice(suffix));
      const offset = random(width + 1);
      let start = 0;
      const found = model.findIndex((item) => {
        if (offset < start + item) return true;
        start += item;
        return false;
      });
      expect(locateSequence(tree, offset)).toEqual(found < 0 ? undefined : { item: model[found], index: found, start });
      checkBalance(tree);
    }
  });
});

describe('compiler v2 source text', () => {
  it('edits individual UTF-16 code units and keeps earlier versions readable', () => {
    const initial = SourceText.from('ab🧪cd');
    const edited = initial.replace(3, 4, '\udc00');
    expect(initial.toString()).toBe('ab🧪cd');
    expect(edited.toString()).toBe('ab\ud83e\udc00cd');
    expect(edited.length).toBe(6);
    expect(edited.charCodeAt(2)).toBe(0xd83e);
    expect(edited.charCodeAt(3)).toBe(0xdc00);
    expect(edited.charCodeAt(6)).toBeNaN();
    expect(Array.from(edited.chunks(2))).toEqual(['\ud83e', '\udc00', 'cd']);
    expect(Array.from(edited.chunks(6))).toEqual([]);
    expect(edited.slice(2, 4)).toBe('\ud83e\udc00');
    expect(edited.slice(-4, -2)).toBe('\ud83e\udc00');
    expect(edited.replace(1, 1, '')).toBe(edited);
    for (const [from, to] of [[-1, 2], [2, 1], [0, 7], [0, 1.5], [NaN, 1]]) {
      expect(() => edited.replace(from!, to!, '')).toThrow(RangeError);
    }
  });

  it('matches plain strings through deterministic edits and suffix reads', () => {
    const random = createPrng(902);
    const fragments = ['', 'abc', '🍰', '\ud83c', '\udf70', '\r\n', 'é', '\u0000'];
    const versions: { source: SourceText; model: string }[] = [];
    let model = fragments.join('');
    let source = SourceText.from(model);
    for (let turn = 0; turn < 500; turn++) {
      versions.push({ source, model });
      const from = random(model.length + 1);
      const to = from + random(Math.min(model.length - from, 3) + 1);
      const insert = fragments[random(fragments.length)]!;
      model = model.slice(0, from) + insert + model.slice(to);
      source = source.replace(from, to, insert);

      const start = random(model.length + 1);
      const end = start + random(model.length - start + 1);
      expect(source.length).toBe(model.length);
      expect(source.toString()).toBe(model);
      expect(source.slice(start, end)).toBe(model.slice(start, end));
      expect(source.charCodeAt(start)).toBe(model.charCodeAt(start));
      expect(Array.from(source.chunks(start)).join('')).toBe(model.slice(start));
      const prior = versions[random(versions.length)]!;
      expect(prior.source.toString()).toBe(prior.model);
    }
  });
});

describe.each([{ placement: 'top-level', wrapped: false }, { placement: 'component', wrapped: true }])(
  '$placement table row checkpoints',
  ({ wrapped }) => {
    function fixture(count: number, isWrapped: boolean): string {
      const rows = Array.from({ length: count }, (_, index) => {
        const label = String(index).padStart(4, '0');
        return `| Row ${label} porridge | {{ base + ${index} }} |`;
      });
      const table = ['| Item | Value |', '| :--- | ---: |', ...rows].join('\n');
      return [
        '<number bind="base" label="Base" initial="1">',
        isWrapped ? `<card>\n\n${table}\n\n</card>` : table,
        'After table.',
      ].join('\n\n');
    }

    function tableIn(document: LocalDocument, isWrapped: boolean): LocalNode {
      const table = isWrapped
        ? document.nodes.find((node) => node.name === 'card')?.children?.find((node) => node.type === 'table')
        : document.nodes.find((node) => node.type === 'table');
      if (!table) throw new Error('Expected a GFM table');
      return table;
    }

    function findEdit(source: string, before: string, offset: number, count: number) {
      const at = source.indexOf(before);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(source.lastIndexOf(before)).toBe(at);
      return { from: at + offset, to: at + offset + count };
    }

    function assertParity(outcome: CompilerV2Result, source: string, cold = compileV2(source)): LocalDocument {
      const result = unwrapV2(outcome).result;
      expect(result).toStrictEqual(unwrapV2(cold).result);
      expect(result).toStrictEqual(compileLocal(source));
      return result.document;
    }

    it('reparses one row and shifts later public ranges across repeated text and expression edits', () => {
      const original = fixture(1_000, wrapped);
      const session = createCompilerV2Session(original);
      const initial = assertParity(session.compile(), original);
      expect(tableIn(initial, wrapped).children).toHaveLength(1_001);
      let source = original;
      let previous = initial;
      const edits = [
        { before: 'Row 0500 porridge', at: 'Row 0500 '.length, remove: 'porridge'.length, insert: 'oatcakes' },
        { before: '{{ base + 500 }}', at: '{{ base '.length, remove: '+'.length, insert: '-' },
        { before: '{{ base - 500 }}', at: '{{ base - '.length, remove: '500'.length, insert: '12345' },
        { before: 'Row 0500 oatcakes', at: 'Row 0500 '.length, remove: 'oatcakes'.length, insert: 'pear' },
      ];
      for (const { before, at, remove, insert } of edits) {
        const { from, to } = findEdit(source, before, at, remove);
        const oldRows = tableIn(previous, wrapped).children!;
        const oldTail = previous.nodes.at(-1)!.range;
        const previousSource = source;
        const delta = insert.length - (to - from);
        source = source.slice(0, from) + insert + source.slice(to);
        const outcome = session.edit(from, to, insert);
        const next = assertParity(outcome, source);
        expect(outcome.work.scannedCodeUnits).toBeLessThan(150);
        expect(outcome.work.reusedTableRows ?? 0).toBeGreaterThanOrEqual(999);

        const rows = tableIn(next, wrapped).children!;
        expect(rows).not.toBe(oldRows);
        expect(rows).toHaveLength(oldRows.length);
        expect(rows[500].range).toStrictEqual(oldRows[500].range);
        expect(rows[501].range).toStrictEqual({
          start: oldRows[501].range.start,
          end: oldRows[501].range.end + delta,
        });
        for (const index of [502, 1_000]) {
          const retired = oldRows[index].range;
          const shifted = rows[index].range;
          expect(shifted).toStrictEqual({ start: retired.start + delta, end: retired.end + delta });
          expect(source.slice(shifted.start, shifted.end)).toBe(previousSource.slice(retired.start, retired.end));
        }
        expect(next.nodes.at(-1)!.range).toStrictEqual({ start: oldTail.start + delta, end: oldTail.end + delta });
        expect(previous.source).toBe(previousSource);
        previous = next;
      }
      expect(initial.source).toBe(original);
    });

    it.each([
      { name: 'add a cell to a rectangular row', before: '{{ base + 5 }} |', at: '{{ base + 5 }} |'.length, remove: 0, insert: ' Extra |' },
      { name: 'replace a separator between physical rows', before: '{{ base + 5 }} |\n| Row 0006', at: '{{ base + 5 }} |'.length, remove: 2, insert: '\n| Added row | {{ base + 90 }} |\n|' },
    ])('returns to the block parser to $name', ({ before, at, remove, insert }) => {
      const source = fixture(12, wrapped);
      const session = createCompilerV2Session(source);
      assertParity(session.compile(), source);
      const { from, to } = findEdit(source, before, at, remove);
      const next = source.slice(0, from) + insert + source.slice(to);
      const hot = session.edit(from, to, insert);
      const cold = compileV2(next);
      assertParity(hot, next, cold);
      expect(hot.work.reusedTableRows ?? 0).toBe(0);
    });
  },
);

describe('persistent editing sessions', () => {
  it.each([true, false])('keeps exact patch results across successive keystrokes with strict=%s', (strict) => {
    const options = { strict };
    const session = createJsCompileSession();
    const source = (text: string) => `<slider bind="n" label="N" initial="2">\n\nBefore.\n\nA **bold** ${text} with {{ n * 2 }}.\n\nAfter.`;
    const full = (text: string) => strict ? compileLocal(text, options)
      : compileLocalRecoveringTracked(text, options, undefined, false).result;
    try {
      let previous = session.compileShared(source('phrase'), options);
      for (const text of ['phrases', 'phrase', 'word', '文字', '文本']) {
        const next = session.compileShared(source(text), options);
        expect(canonicalResult(next)).toEqual(canonicalResult(full(source(text))));
        if (strict) {
          expect(session.stats.mode).toBe('incremental');
          expect(session.stats.reusedBlocks).toBeGreaterThan(0);
        }
        if (!previous.ok || !next.ok) throw new Error('Expected valid revisions');
        if (strict) {
          expect(next.document.nodes[1]).toBe(previous.document.nodes[1]);
          expect(next.document.dependencies).toBe(previous.document.dependencies);
        }
        expect(next.document.nodes[2].id).toBe(previous.document.nodes[2].id);
        expect(previous.document.source).not.toBe(next.document.source);
        const patch = encodeLocalResultPatch(previous, next);
        if (!patch) throw new Error('Expected a Worker patch');
        if (strict) expect(patch.document.records).toBeUndefined();
        expect(applyLocalResultPatch(previous, structuredClone(patch))).toEqual(next);
        previous = next;
      }

      for (const text of ['{{ missing }}', 'phrase\n\nNew paragraph', 'repaired']) {
        expect(canonicalResult(session.compileShared(source(text), options)))
          .toEqual(canonicalResult(full(source(text))));
      }
    } finally {
      session.dispose();
    }
  });

  it('rechecks the document when a word edit creates new Markdown syntax', () => {
    const session = createJsCompileSession();
    try {
      for (const line of ['wwx.example.com', 'www.example.com', 'Ordinary prose', '1. Ordinary prose', 'Ordinary prose']) {
        const source = `Before.\n\n${line}\n\nAfter.`;
        expect(canonicalResult(session.compileShared(source))).toEqual(canonicalResult(compileLocal(source)));
      }
    } finally {
      session.dispose();
    }
  });

  it('keeps the document-wide parser work limit across small revisions', () => {
    const session = createJsCompileSession();
    const source = 'alpha\n\nbeta\n\ngamma\n\ndelta\n\nepsilon';
    const options = { limits: { maxParseWork: source.length } };
    try {
      expect(session.compile(source, options).ok).toBe(true);
      const next = source.replace('gamma', 'gamma longer');
      const result = session.compile(next, options);
      expect(result.ok).toBe(false);
      expect(result).toEqual(compileLocal(next, options));
    } finally {
      session.dispose();
    }
  });

  it('checks conditional adjacency across edited Markdown between unchanged blocks', () => {
    const session = createJsCompileSession();
    const before = '<if when="{{ true }}">First.</if>\n\n\n\n<else>Second.</else>\n\nParagraph one.\n\nParagraph two.';
    const unrelatedEdit = before.replace('Paragraph two.', 'Updated paragraph two.');
    const separated = unrelatedEdit.replace('\n\n\n\n', '\n\nSeparator paragraph.\n\n');
    try {
      expect(session.compile(before).ok).toBe(true);
      expect(canonicalResult(session.compile(unrelatedEdit))).toEqual(canonicalResult(compileLocal(unrelatedEdit)));
      expect(compileLocal(separated).diagnostics).toContainEqual(expect.objectContaining({ code: 'local.else' }));
      expect(canonicalResult(session.compile(separated))).toEqual(canonicalResult(compileLocal(separated)));
      expect(canonicalResult(session.compile(before))).toEqual(canonicalResult(compileLocal(before)));
    } finally {
      session.dispose();
    }
  });

  const makeSource = (n: number) => `<slider bind="n" label="N" initial="${n}">\n\nFirst paragraph\n\nValue {{ n * 2 }}\n\nLast paragraph`;

  it('reuses checkpoint IR for a safe prose edit and gives public callers independent copies', () => {
    const session = createJsCompileSession();
    const before = makeSource(2);
    const after = before.replace('Last paragraph', 'Edited final paragraph');
    try {
      const firstShared = session.compileShared(before);
      const nextShared = session.compileShared(after);
      expect(nextShared).toEqual(compileLocal(after));
      expect(session.stats.mode).toBe('incremental');
      expect(session.stats.reusedBlocks).toBeGreaterThan(0);
      if (!firstShared.ok || !nextShared.ok) throw new Error('Expected compiled documents');
      expect(nextShared.document.nodes[1]).toBe(firstShared.document.nodes[1]);
      expect(nextShared.document.dependencies).toBe(firstShared.document.dependencies);

      const first = session.compile(after);
      const second = session.compile(after);
      expect(session.stats.mode).toBe('cached');
      expect(second).toEqual(first);
      if (!first.ok || !second.ok) throw new Error('Expected compiled documents');
      expect(Object.getPrototypeOf(second.document.dependencies)).toBe(Object.prototype);
      expect(Object.isFrozen(second.document.dependencies)).toBe(true);
      first.document.nodes[1].children![0].value = 'corrupted';
      expect(second.document.nodes[1].children![0].value).toBe('First paragraph');
      expect(session.compileShared(after)).toBe(nextShared);
      expect(nextShared.document.nodes[1]).not.toBe(second.document.nodes[1]);
    } finally {
      session.dispose();
    }
  });

  it('publishes its checkpoints synchronously and resets them on clear', () => {
    const session = createJsCompileSession();
    try {
      const before = makeSource(2);
      const first = session.compileShared(before);
      const { totalBlocks } = session.stats;
      expect(totalBlocks).toBeGreaterThan(0);
      expect(session.compileShared(before)).toBe(first);
      expect(session.stats).toMatchObject({ mode: 'cached', totalBlocks, reusedBlocks: totalBlocks });

      session.compileShared('# Streaming', undefined, 'streaming');
      expect(session.compileShared(before)).toBe(first);
      expect(session.stats).toMatchObject({ mode: 'cached', totalBlocks, reusedBlocks: totalBlocks });
      expect(session.compileShared(before, { limits: { maxSyntaxNodes: 1 } }).ok).toBe(false);

      session.clear();
      const fresh = session.compileShared(before);
      expect(fresh).not.toBe(first);
      expect(fresh).toEqual(first);
      expect(session.stats).toMatchObject({ mode: 'full', reusedBlocks: 0 });
    } finally {
      session.dispose();
    }
  });

  it.each([
    ['list lazy continuation crosses Markdown block boundaries', 'p\n\n* one\n  * x', 'p\n\n* one\n  *\n x', ['p', 'q']],
    ['a lone carriage return separates lines', 'a\n\nb\n\nc', 'a\n\nb\r\n\r=\nc', ['a', 'z']],
    ['a table line becomes a lazy continuation of a list item', '* one\n  x\n\n中文 😀\n\n* one\n  * x\n\np\n* q\n\n| a | b |\n| --- | --- |\n| 1 | 2 |', '* one\n  x\n\n中文 😀\n\n* one\n  * x\n\np\n* q\n| a | b |\n| --- | --- |\n| 1 | 2 |', ['中文', '中文段落']],
    ['a component line runs into the following Markdown', '<slider bind="n" label="N" initial="2">\n1. first\n* one\n\n    indented\npara one\n\n---\n\n## Heading', '<slider bind="n" label="N" initial="2">\n1. first\n* one\n\n    inden{{ n * 2 }}ted\npara one\n\n---\n\n## Heading', undefined],
  ] as const)('matches a full compile when %s', (_label, before, after, followUp) => {
    const session = createJsCompileSession();
    try {
      expect(canonicalResult(session.compile(before))).toEqual(canonicalResult(compileLocal(before)));
      expect(canonicalResult(session.compile(after))).toEqual(canonicalResult(compileLocal(after)));
      if (followUp) {
        const edited = after.replace(followUp[0], followUp[1]);
        expect(canonicalResult(session.compile(edited))).toEqual(canonicalResult(compileLocal(edited)));
      }
    } finally {
      session.dispose();
    }
  });
});

describe('long-lived previews', () => {
  function documentFor(text: string) {
    const result = compileLocal(text);
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    return result.document;
  }

  it('prevents retired writers from replacing a newer sidecar, even via a newly requested handle', () => {
    const document = documentFor('<counter label="N">');
    const values: unknown[] = [];
    const storage = { read: () => null, write(sidecar: LocalComponentStateDocument) {
      values.push(Object.values(sidecar.records)[0]?.data);
    }, remove: () => values.push('removed') };
    const input = { nodeId: document.nodes[0].id, component: 'example/game', componentVersion: '1.0.0' };
    const options = { documentId: 'doc', componentStateStorage: storage };
    const first = createLocalRuntime(document, { ...options, componentStateWriteDelayMs: 60_000 });
    const registry = first.services!.state;
    const old = registry.handle(input);
    const listener = vi.fn();
    registry.subscribe(listener);
    expect(old.save(1).ok).toBe(true);
    expect(values).toEqual([]);
    first.dispose();
    first.dispose();
    expect(values).toEqual([1]);
    const second = createLocalRuntime(document, options);
    try {
      expect(second.services!.state.handle(input).save(2).ok).toBe(true);
      expect(old.save(3)).toMatchObject({ ok: false, diagnostics: [{ code: 'local.runtime.state.stale-handle' }] });
      expect(old.load()).toBeNull();
      old.clear();
      expect(registry.handle(input).save(4).ok).toBe(false);
      registry.clear(old.key);
      expect(registry.restore(registry.snapshot()).accepted).toEqual([]);
      registry.flush();
      expect(listener).toHaveBeenCalledTimes(1);
      expect(values).toEqual([1, 2]);
    } finally { second.dispose(); }
  });

  it('preserves current writers across ordinary replacement, and never retires host-owned services', () => {
    const document = documentFor('<counter label="N">\n\nFirst');
    const services = createLocalRuntimeServices({ sourceDigest: 'external' });
    const input = { nodeId: document.nodes[0].id, component: 'example/game', componentVersion: '1.0.0' };
    const runtime = createLocalRuntime(document);
    const current = runtime.services!.state.handle(input);
    const shared = createLocalRuntime(document, { services });
    try {
      expect(updateLocalRuntime(runtime, documentFor('<counter label="N">\n\nSecond')).ok).toBe(true);
      expect(current.save(1).ok).toBe(true);
      const host = services.state.handle(input);
      shared.dispose();
      expect(host.save(2).ok).toBe(true);
      expect(host.load()?.data).toBe(2);
    } finally {
      runtime.dispose();
      shared.dispose();
      services.scheduler.dispose();
    }
  });

  it('preserves the classic legacy response and retires both legacy and named contexts exactly once', () => {
    const frames: LocalCompileWorkerResponse[] = [];
    const scope: LocalCompileWorkerScope = { onmessage: null, postMessage: (frame) => frames.push(frame) };
    const sessions: ReturnType<typeof createDispatchCompileSession>[] = [];
    const stop = vi.fn();
    const control = startLocalCompileWorkerWithSession(scope, {}, () => {
      const session = createDispatchCompileSession();
      vi.spyOn(session, 'dispose');
      sessions.push(session);
      return session;
    }, stop);
    const receive = scope.onmessage!;
    receive({ data: { id: 1, source: 'First' } });
    expect(frames[0]).toMatchObject({ id: 1, ok: true, result: { document: { source: 'First' } } });
    expect(frames[0]).not.toHaveProperty('documentId');
    expect(frames[0]).not.toHaveProperty('protocol');
    expect(frames[0]).not.toHaveProperty('revision');
    receive({ data: { id: 2, source: 'Second', documentId: 'doc', revision: 1 } });
    receive({ data: { control: 'dispose' } });
    control.dispose();
    control.cancelPreparation();
    receive({ data: { id: 3, source: 'Late' } });
    expect(control.disposed).toBe(true);
    expect(scope.onmessage).toBeNull();
    expect(frames).toHaveLength(2);
    expect(sessions).toHaveLength(2);
    for (const session of sessions) expect(session.dispose).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('revokes handles before a final delayed write can re-enter the registry', () => {
    const document = documentFor('<counter label="N">');
    const input = { nodeId: document.nodes[0].id, component: 'example/game', componentVersion: '1.0.0' };
    let writeAgain: () => void;
    const write = vi.fn(() => writeAgain());
    const runtime = createLocalRuntime(document, {
      documentId: 'doc', componentStateStorage: { read: () => null, write, remove: vi.fn() },
      componentStateWriteDelayMs: 60_000,
    });
    const registry = runtime.services!.state;
    const handle = registry.handle(input);
    const saves: boolean[] = [];
    writeAgain = () => {
      saves.push(handle.save(2).ok, registry.handle(input).save(3).ok);
      registry.flush();
    };
    expect(handle.save(1).ok).toBe(true);
    runtime.dispose();
    expect(write).toHaveBeenCalledOnce();
    expect(saves).toEqual([false, false]);
    expect(registry.diagnostics()).toEqual([]);
  });

  it('cancels evicted loads, requests a fresh base and ignores late completions after restart', async () => {
    const frames: LocalCompileWorkerResponse[] = [];
    const scope: LocalCompileWorkerScope = { onmessage: null, postMessage: (frame) => frames.push(frame) };
    const pending = new Map<string, { signal: AbortSignal; finish: () => void }>();
    const control = startLocalCompileWorkerWithSession(scope, {
      maxDocuments: 2,
      loadPrecompiled: (_id, source, signal) => new Promise<undefined>((resolve) => {
        pending.set(source, { signal, finish: () => resolve(undefined) });
      }),
    }, () => createDispatchCompileSession());
    const receive = scope.onmessage!;
    const full = (id: number, documentId: string, source: string) =>
      receive({ data: { id, documentId, revision: 1, source } });
    full(1, 'A', 'old A');
    full(2, 'B', 'old B');
    full(3, 'A', 'new A');
    expect(pending.get('old A')!.signal.aborted).toBe(true);
    expect(pending.get('old B')!.signal.aborted).toBe(false);
    full(4, 'C', 'old C');
    expect(pending.get('old B')!.signal.aborted).toBe(true);
    expect(pending.get('new A')!.signal.aborted).toBe(false);
    receive({ data: { id: 5, documentId: 'B', baseRevision: 1, revision: 2,
      edit: { from: 0, to: 0, insert: '!' } } });
    expect(frames).toMatchObject([{ id: 5, ok: false, documentId: 'B', code: 'stale-base', retryFull: true }]);
    pending.get('new A')!.finish();
    await Promise.resolve();
    expect(frames[1]).toMatchObject({ id: 3, ok: true, result: { document: { source: 'new A' } } });
    control.dispose();
    expect(pending.get('old C')!.signal.aborted).toBe(true);
    const next = startLocalCompileWorkerWithSession(scope, {}, () => createDispatchCompileSession());
    try {
      scope.onmessage!({ data: { id: 6, documentId: 'B', source: 'fresh B', revision: 1 } });
      for (const load of pending.values()) load.finish();
      await Promise.resolve();
      expect(frames.map((frame) => frame.id)).toEqual([5, 3, 6]);
      expect(frames[2]).toMatchObject({ id: 6, ok: true, result: { document: { source: 'fresh B' } } });
    } finally { next.dispose(); }
  });

  it('exposes retained cache sizes only under explicit profiling, including cache hits', () => {
    const session = createDispatchCompileSession();
    const options = { strict: false };
    // A genuine loose recovery allocates the document parser; clean documents
    // may now stay entirely in the Wasm checkpoint frontend.
    const source = '<slider bind="n" label="N" initial="2">\n\n{{ n * 2 }}\n\nReference [doc][r].\n\n[r]: https://example.org\n\n</card>';
    try {
      expect(session.compileShared(source, options, 'final', true).status).toBe('recovered');
      const stats = session.stats;
      expect(stats.semantic?.entries).toBeGreaterThan(0);
      expect(stats.parse?.entries).toBeGreaterThan(0);
      session.compileShared(source, options, 'final', true);
      expect(session.stats.mode).toBe('cached');
      expect(session.stats.semantic).toEqual(stats.semantic);
      expect(session.stats.parse).toEqual(stats.parse);
      session.compileShared(source, options, 'final', false);
      expect(session.stats.semantic).toBeUndefined();
      expect(session.stats.parse).toBeUndefined();
      session.clear();
      expect(session.stats.semantic).toBeUndefined();
      expect(session.stats.parse).toBeUndefined();
    } finally { session.dispose(); }
  });
});
