import { checkpointReferences } from '../syntax/checkpoint-references';
import { BlockParser, DocumentContextRequired, type BlockOptions } from '../syntax/block-parser';
import { concatSequence, locateSequence, sequenceItems, sequenceOf, sizeOfSequence, splitSequence, type Sequence } from '../syntax/sequence';
import type { SourceText } from '../syntax/source-text';
import { countLexicalNodes, type GreenBlock } from '../syntax/syntax';
import { editTableRow } from './table-edit';

export interface SyntaxWork {
  readonly reparsedFrom: number; readonly reparsedTo: number; readonly scannedCodeUnits: number;
  readonly parsedSpans: number; readonly reusedSpans: number; readonly reusedTableRows?: number;
}

export interface SyntaxRevision {
  readonly tree: Sequence<GreenBlock>;
  readonly hasDocumentReferences?: true; readonly overflowEarly?: true;
  readonly syntaxNodes: number; readonly lexicalSpans: number; readonly semanticSpans: number; readonly authorSpans: number;
  readonly work: SyntaxWork;
}

export interface SourceEdit { readonly from: number; readonly to: number; readonly inserted: number }

export function parseRevision(source: SourceText, options: BlockOptions, previous?: SyntaxRevision, edit?: SourceEdit): SyntaxRevision {
  if (previous && edit) {
    const table = editTableRow(source, options, previous, edit);
    if (table) return table;
  }
  const old = previous?.tree ?? null;
  let prefixCount = 0, restart = 0;
  if (edit && old) {
    const enclosing = locateSequence(old, Math.max(0, edit.from - 1));
    if (enclosing) {
      const before = locateSequence(old, enclosing.start - 1);
      const checkpoint = (before && !before.item.node ? locateSequence(old, before.start - 1) : before) ?? before ?? enclosing;
      prefixCount = checkpoint.index;
      restart = checkpoint.start;
    }
  }
  const references = previous === undefined ? checkpointReferences(source) : undefined;
  const maxSyntaxNodes = previous === undefined ? options.maxSyntaxNodes : undefined;
  const initialText = maxSyntaxNodes !== undefined ? source.toString() : undefined;
  const noComments = initialText !== undefined && !initialText.includes('<!--');
  const noLexical = noComments && !references && !/<|\{\{|\$|\\\(|\\\[/.test(initialText!);
  const parser = new BlockParser(source, restart, options, references, noLexical ? maxSyntaxNodes : undefined);
  const blocks: GreenBlock[] = [];
  let syntaxNodes = previous?.syntaxNodes ?? 0, lexicalSpans = previous?.lexicalSpans ?? 0;
  let semanticSpans = previous?.semanticSpans ?? 0, authorSpans = previous?.authorSpans ?? 0;
  let lexicalNodes = 0, earlyExit = false;
  const oldSuffix = edit ? locateSequence(old, edit.to) : undefined, oldCount = sizeOfSequence(old);
  let suffixIndex = oldSuffix?.index ?? oldCount, oldOffset = oldSuffix?.start ?? -1;
  const suffix = sequenceItems(old, suffixIndex)[Symbol.iterator]();
  const delta = edit ? edit.from + edit.inserted - edit.to : 0;
  const apply = (block: GreenBlock, sign: 1 | -1) => {
    syntaxNodes += sign * block.syntaxNodes;
    lexicalSpans += sign * Number(block.hasLexical);
    semanticSpans += sign * Number(block.hasSemantics);
    authorSpans += sign * Number(block.hasAuthorOrDeclarations);
  };
  for (;;) {
    if (edit && oldSuffix && parser.position >= edit.from + edit.inserted) {
      const corresponding = parser.position - delta;
      while (oldOffset < corresponding && suffixIndex < oldCount) {
        const next = suffix.next();
        if (next.done) break;
        oldOffset += next.value.width;
        suffixIndex++;
      }
      if (suffixIndex < oldCount && corresponding === oldOffset && corresponding >= edit.to) break;
    }
    const next = parser.read();
    if (!next) { suffixIndex = oldCount; break; }
    blocks.push(next);
    apply(next, 1);
    if (noComments && maxSyntaxNodes !== undefined) {
      if (next.hasLexical && next.node) lexicalNodes += countLexicalNodes(next.node);
      if (lexicalNodes > maxSyntaxNodes || (noLexical && syntaxNodes > maxSyntaxNodes)) { earlyExit = true; break; }
    }
  }
  if (!earlyExit && references && references.seen !== references.definitions.size) {
    throw new DocumentContextRequired(0, 'Reference definition in an opaque or nested block');
  }
  const [prefix, remaining] = splitSequence(old, prefixCount);
  const [removed, tail] = splitSequence(remaining, suffixIndex - prefixCount);
  for (const block of sequenceItems(removed)) apply(block, -1);
  return {
    ...(references && { hasDocumentReferences: true as const }),
    ...(earlyExit && { overflowEarly: true as const }),
    tree: concatSequence(concatSequence(prefix, sequenceOf(blocks, b => b.width)), tail),
    syntaxNodes, lexicalSpans, semanticSpans, authorSpans,
    work: { reparsedFrom: restart, reparsedTo: parser.position, scannedCodeUnits: parser.inspectedTo - restart,
      parsedSpans: blocks.length, reusedSpans: prefixCount + oldCount - suffixIndex },
  };
}

export const unchangedWork = (revision: SyntaxRevision): SyntaxWork => ({
  reparsedFrom: 0, reparsedTo: 0, scannedCodeUnits: 0, parsedSpans: 0, reusedSpans: sizeOfSequence(revision.tree),
});
