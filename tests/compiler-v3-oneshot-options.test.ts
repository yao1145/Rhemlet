import { describe, expect, it, vi } from 'vitest';
import { standardAssembly } from '../src/assemblies/default-options';
import { compileLocal } from '../src/local/compilation/compiler';
import { compilerModule } from '../src/local/compilation/backend';
import { compileSdkOneShot } from '../src/compiler/frontends/wasm/sdk-one-shot';
import { WasmParser } from '../src/compiler/frontends/wasm/wasm';
import type { LocalCompileOptions, LocalNode } from '../src/local/types';

function compileV2Reference(source: string, options?: LocalCompileOptions) {
  return compileLocal(source, options, { backend: 'v2' });
}

function collectNodeTypes(nodes: readonly LocalNode[]): string[] {
  const types: string[] = [];
  for (const node of nodes) {
    types.push(node.type);
    if (node.children) types.push(...collectNodeTypes(node.children));
  }
  return types;
}

describe('compileLocal option-keyed cache and V3 one-shot options', () => {
  const plainSoftBreak = '# Title\n\nLine one\nLine two';
  const componentSoftBreak = '<slider bind="n" label="Count" initial="2" min="0" max="10">\n\nLine one\nLine two\n\nValue: {{ n }}';
  const optionSets: readonly [string, LocalCompileOptions][] = [
    ['empty options', {}],
    ['markdownBreaks enabled', { markdownBreaks: true }],
    ['demo html policy', { enableCss: true, enableJavaScript: false, enableExtendedHtml: false }],
  ];

  it.each(optionSets)('matches V2 reference byte-for-byte for %s', (_label, options) => {
    for (const source of [plainSoftBreak, componentSoftBreak]) {
      const actual = compileLocal(source, options);
      const expected = compileV2Reference(source, options);
      expect(actual).toStrictEqual(expected);
      if (options.markdownBreaks) {
        expect(actual.ok).toBe(true);
        if (actual.ok) expect(collectNodeTypes(actual.document.nodes)).toContain('break');
      } else {
        expect(actual.ok).toBe(true);
        if (actual.ok) expect(collectNodeTypes(actual.document.nodes)).not.toContain('break');
      }
    }
  });

  it('returns an independent plain copy on repeat compileLocal with explicit options', () => {
    const options: LocalCompileOptions = { markdownBreaks: true };
    const first = compileLocal(plainSoftBreak, options);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const expectedSnapshot = structuredClone(first);
    const firstNode = first.document.nodes[0];
    if (firstNode.children?.[0]) {
      (firstNode.children[0] as { value?: string }).value = 'MUTATED';
    }
    (first.document.nodes as LocalNode[]).push({
      type: 'paragraph',
      id: 'injected',
      range: { start: 0, end: 0 },
      children: [],
    });

    const second = compileLocal(plainSoftBreak, options);
    expect(second).toStrictEqual(expectedSnapshot);
  });

  it('does not return stale cached results when markdownBreaks, limits, htmlIslands, or sourcePhase change', () => {
    const breaksOn = compileLocal(plainSoftBreak, { markdownBreaks: true });
    const breaksOff = compileLocal(plainSoftBreak, { markdownBreaks: false });
    expect(breaksOn).toStrictEqual(compileV2Reference(plainSoftBreak, { markdownBreaks: true }));
    expect(breaksOff).toStrictEqual(compileV2Reference(plainSoftBreak, { markdownBreaks: false }));
    if (breaksOn.ok && breaksOff.ok) {
      expect(collectNodeTypes(breaksOn.document.nodes)).toContain('break');
      expect(collectNodeTypes(breaksOff.document.nodes)).not.toContain('break');
    }

    const highLimit = compileLocal(plainSoftBreak, { limits: { maxSyntaxNodes: 250_000 } });
    const lowLimit = compileLocal(plainSoftBreak, { limits: { maxSyntaxNodes: 2 } });
    expect(highLimit.ok).toBe(true);
    expect(lowLimit.ok).toBe(false);
    expect(lowLimit).toStrictEqual(compileV2Reference(plainSoftBreak, { limits: { maxSyntaxNodes: 2 } }));

    const islandsOff = compileLocal(plainSoftBreak, { htmlIslands: false });
    const islandsOn = compileLocal(plainSoftBreak, { htmlIslands: true });
    expect(islandsOff).toStrictEqual(compileV2Reference(plainSoftBreak, { htmlIslands: false }));
    expect(islandsOn.ok).toBe(true);
    if (islandsOff.ok && islandsOn.ok) {
      expect(collectNodeTypes(islandsOff.document.nodes)).not.toContain('htmlIsland');
      expect(collectNodeTypes(islandsOn.document.nodes)).toContain('htmlIsland');
    }

    const finalPhase = compileLocal(plainSoftBreak, { sourcePhase: 'final' });
    const streamingPhase = compileLocal(plainSoftBreak, { sourcePhase: 'streaming' });
    expect(finalPhase).toStrictEqual(compileV2Reference(plainSoftBreak, { sourcePhase: 'final' }));
    expect(streamingPhase).toStrictEqual(compileV2Reference(plainSoftBreak, { sourcePhase: 'streaming' }));
  });

  it('still fires observer.onTrace and observer.onDiagnostic on every repeat compileLocal call', () => {
    const onTrace = vi.fn();
    const onDiagnostic = vi.fn();
    const options: LocalCompileOptions = { observer: { onTrace, onDiagnostic } };

    // Warm cache without observer first.
    expect(compileLocal(plainSoftBreak, {})).toMatchObject({ ok: true });

    const firstValid = compileLocal(plainSoftBreak, options);
    const secondValid = compileLocal(plainSoftBreak, options);
    expect(firstValid.ok).toBe(true);
    expect(secondValid.ok).toBe(true);
    expect(onTrace.mock.calls.filter(([event]) => event.type === 'compile-start')).toHaveLength(2);
    expect(onTrace.mock.calls.filter(([event]) => event.type === 'compile-end')).toHaveLength(2);

    const invalidSource = '<number bind="count">';
    const firstInvalid = compileLocal(invalidSource, options);
    const secondInvalid = compileLocal(invalidSource, options);
    expect(firstInvalid.ok).toBe(false);
    expect(secondInvalid.ok).toBe(false);
    expect(onDiagnostic).toHaveBeenCalledTimes(
      firstInvalid.diagnostics.length + secondInvalid.diagnostics.length,
    );
  });

  it('respects markdownBreaks and maxSyntaxNodes in compileSdkOneShot with fresh option objects', () => {
    const module = compilerModule();
    expect(module).not.toBeNull();
    if (!module) return;

    const parser = new WasmParser(module);
    const runOneShot = (source: string, rawOptions?: LocalCompileOptions) => {
      const checked = standardAssembly.readOptions(rawOptions);
      expect(checked.ok).toBe(true);
      if (!checked.ok) return;
      const records = parser.parse(source);
      expect(typeof records).not.toBe('string');
      if (typeof records === 'string') return;
      return compileSdkOneShot(parser, source, records, checked);
    };

    const plainWithBreaks = runOneShot(plainSoftBreak, { markdownBreaks: true });
    expect(plainWithBreaks?.publication).toStrictEqual(compileV2Reference(plainSoftBreak, { markdownBreaks: true }));
    if (plainWithBreaks?.publication.ok) {
      expect(collectNodeTypes(plainWithBreaks.publication.document.nodes)).toContain('break');
    }

    const plainWithoutBreaks = runOneShot(plainSoftBreak, { markdownBreaks: false });
    expect(plainWithoutBreaks?.publication).toStrictEqual(compileV2Reference(plainSoftBreak, { markdownBreaks: false }));
    if (plainWithoutBreaks?.publication.ok) {
      expect(collectNodeTypes(plainWithoutBreaks.publication.document.nodes)).not.toContain('break');
    }

    const compFirst = runOneShot(componentSoftBreak, { markdownBreaks: true });
    const compSecond = runOneShot(componentSoftBreak, { markdownBreaks: true });
    expect(compFirst?.publication).toStrictEqual(compileV2Reference(componentSoftBreak, { markdownBreaks: true }));
    expect(compSecond?.publication).toStrictEqual(compFirst?.publication);

    const overBudget = runOneShot(plainSoftBreak, { limits: { maxSyntaxNodes: 2 } });
    expect(overBudget).toBeUndefined();
  });
});
