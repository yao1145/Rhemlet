import { describe, expect, it } from 'vitest';
import {
  analyzeLocalSource,
  localDefinitionAt,
  localDocumentSymbols,
  localPrepareRenameAt,
  localReferencesAt,
} from '../src/authoring';
import { compileLocal } from '../src/local/compilation/compiler';
import { negotiateLocalDocumentExpressions } from '../src/sdk/document-expressions';

function offsetOf(source: string, needle: string, occurrence = 0): number {
  let from = 0;
  for (let i = 0; i <= occurrence; i += 1) {
    const index = source.indexOf(needle, from);
    if (index < 0) throw new Error(`Missing "${needle}" occurrence #${occurrence}`);
    if (i === occurrence) return index;
    from = index + needle.length;
  }
  throw new Error('Unreachable');
}

describe('authoring macro ranges and symbol navigation', () => {
  it('populates macro nameRange and uses for active <use> calls only', () => {
    const source = [
      '<macro name="seat-card" params="title,capacity" outputs="seats">',
      '<number bind="seats" initial="{{ capacity }}" label="{{ title }}">',
      '</macro>',
      '',
      '```markdown',
      '<use macro="seat-card" title="Ignored" capacity="1">',
      '```',
      '',
      '<use macro="seat-card" title="A" capacity="10">',
      '<use macro="seat-card" title="B" capacity="20">',
      '',
      '<!-- <use macro="seat-card" title="Comment" capacity="0"> -->',
    ].join('\n');

    const analysis = analyzeLocalSource(source);
    expect(analysis.macros).toHaveLength(1);
    const macro = analysis.macros![0];
    expect(macro.name).toBe('seat-card');
    expect(macro.nameRange).toBeDefined();
    expect(source.slice(macro.nameRange!.start, macro.nameRange!.end)).toBe('seat-card');
    expect(macro.uses).toHaveLength(2);
    for (const useRange of macro.uses!) {
      expect(source.slice(useRange.start, useRange.end)).toBe('seat-card');
    }

    const firstUseOffset = offsetOf(source, 'macro="seat-card"', 1) + 'macro="'.length + 2;
    const def = localDefinitionAt(analysis, firstUseOffset);
    expect(def).toEqual({
      kind: 'macro',
      name: 'seat-card',
      range: macro.nameRange,
      selectionRange: macro.nameRange,
    });

    const allRefs = localReferencesAt(analysis, firstUseOffset);
    expect(allRefs).toHaveLength(3);
    expect(allRefs[0]).toEqual({ kind: 'macro', name: 'seat-card', range: macro.nameRange, isDeclaration: true });
    expect(allRefs[1].isDeclaration).toBe(false);
    expect(allRefs[2].isDeclaration).toBe(false);

    const refsOnly = localReferencesAt(analysis, firstUseOffset, { includeDeclaration: false });
    expect(refsOnly).toHaveLength(2);
    expect(refsOnly.every((item) => !item.isDeclaration)).toBe(true);

    // Macros are not renamed through binding rename.
    expect(localPrepareRenameAt(analysis, firstUseOffset)).toBeUndefined();
  });

  it('resolves unique bindings and blocks ambiguous declarations', () => {
    const source = [
      '<number bind="rate" initial="10" label="Rate">',
      '<computed name="doubleRate" value="{{ rate * 2 }}">',
      'Value: {{ rate }} and {{ doubleRate }}.',
    ].join('\n');

    const analysis = analyzeLocalSource(source);
    const declOffset = offsetOf(source, 'bind="rate"') + 'bind="'.length;
    const refOffset = offsetOf(source, '{{ rate * 2 }}') + 3;

    const fromDecl = localDefinitionAt(analysis, declOffset);
    const fromRef = localDefinitionAt(analysis, refOffset);
    expect(fromDecl).toEqual(fromRef);
    expect(fromDecl?.kind).toBe('binding');
    expect(fromDecl?.name).toBe('rate');
    expect(source.slice(fromDecl!.range.start, fromDecl!.range.end)).toBe('rate');

    const refs = localReferencesAt(analysis, refOffset);
    expect(refs.map((item) => item.isDeclaration)).toEqual([true, false, false]);

    const refsWithoutDecl = localReferencesAt(analysis, refOffset, { includeDeclaration: false });
    expect(refsWithoutDecl).toHaveLength(2);
    expect(refsWithoutDecl.every((item) => !item.isDeclaration)).toBe(true);

    const rename = localPrepareRenameAt(analysis, refOffset);
    expect(rename).toBeDefined();
    expect(rename!.name).toBe('rate');
    expect(source.slice(rename!.range.start, rename!.range.end)).toBe('rate');

    // Ambiguous binding with two declarations returns undefined for definition and prepareRename.
    const ambiguous = [
      '<number bind="dup" initial="1" label="One">',
      '<number bind="dup" initial="2" label="Two">',
      '{{ dup }}',
    ].join('\n');
    const ambiguousAnalysis = analyzeLocalSource(ambiguous);
    const dupRef = offsetOf(ambiguous, '{{ dup }}') + 3;
    expect(localDefinitionAt(ambiguousAnalysis, dupRef)).toBeUndefined();
    expect(localPrepareRenameAt(ambiguousAnalysis, dupRef)).toBeUndefined();
    expect(localReferencesAt(ambiguousAnalysis, dupRef).filter((item) => item.isDeclaration)).toHaveLength(2);
  });

  it('lists headings, macros, bindings with declaredKind, and host functions sorted by range', () => {
    const documentExpressionsV2 = negotiateLocalDocumentExpressions({
      target: 'document',
      protocols: ['reactive-md-document-expressions/v2'],
      sdkRange: '0.7.0',
      functions: [{
        name: 'doubleIt',
        version: '1.0.0',
        parameters: [{ name: 'amount', kind: 'number' }],
        result: 'number',
        dependencies: [],
        body: 'amount * 2',
      }],
    });
    const source = [
      '# Overview',
      '',
      '<macro name="badge" params="label">',
      '**{{ label }}**',
      '</macro>',
      '',
      '<number bind="price" initial="10" label="Price">',
      '',
      '## Details',
      '',
      'Result: {{ doubleIt(price) }}',
      'Again: {{ doubleIt(2) }}',
    ].join('\n');

    const compiled = compileLocal(source, { documentExpressionsV2 });
    if (!compiled.ok) throw new Error(compiled.diagnostics.map((d) => d.message).join('; '));
    const analysis = analyzeLocalSource(source, { documentExpressionsV2 }, { document: compiled.document });
    const symbols = localDocumentSymbols(analysis, compiled.document);

    expect(symbols.map((item) => `${item.kind}:${item.name}`)).toEqual([
      'heading:Overview',
      'macro:badge',
      'binding:price',
      'heading:Details',
      'function:doubleIt',
    ]);
    expect(symbols[0].level).toBe(1);
    expect(symbols[3].level).toBe(2);
    expect(symbols[2].detail).toBe('number');
    expect(symbols[4].detail).toContain('doubleIt(amount: number): number');

    // Host function definition has no source declaration range, while references list all calls.
    const fnCallOffset = offsetOf(source, 'doubleIt(price)') + 2;
    expect(localDefinitionAt(analysis, fnCallOffset)).toBeUndefined();
    expect(localPrepareRenameAt(analysis, fnCallOffset)).toBeUndefined();
    const fnRefs = localReferencesAt(analysis, fnCallOffset);
    expect(fnRefs).toHaveLength(2);
    expect(fnRefs.every((item) => item.kind === 'function' && !item.isDeclaration)).toBe(true);

    // Out-of-bounds or invalid offsets safely return empty results.
    expect(localDefinitionAt(analysis, -1)).toBeUndefined();
    expect(localReferencesAt(analysis, -1)).toEqual([]);
    expect(localPrepareRenameAt(analysis, Number.NaN)).toBeUndefined();
  });
});
