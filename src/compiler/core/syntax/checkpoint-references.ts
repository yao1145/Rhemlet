import type { GreenNode } from './syntax';
import type { SourceText } from './source-text';

const definitionPattern = /^\[([a-z0-9-]{1,64})\]:[ \t]+(https?:\/\/[a-z0-9.-]+(?::[0-9]+)?(?:\/[a-z0-9/_.%?=#-]*)?)(?:[ \t]+"([a-z0-9 ._-]+)")?(?=\r\n?|\n|$)/gim;
const referencePattern = /^([\p{L}\p{N} .,;:!?-]*)\[([\p{L}\p{N} .-]+)\]\[([a-z0-9-]{1,64})\]([\p{L}\p{N} .,;:!?-]*)$/iu;

export interface CheckpointReferences {
  readonly definitions: ReadonlyMap<number, GreenNode>;
  readonly labels: ReadonlySet<string>;
  seen: number;
}

/** Index candidates, then require the block parser to certify every offset. */
export function checkpointReferences(source: SourceText): CheckpointReferences | undefined {
  const text = source.toString();
  if (!text.includes('][') || !text.includes(']:')) return;
  const definitions = new Map<number, GreenNode>(), labels = new Set<string>();
  for (const match of text.matchAll(definitionPattern)) {
    const { index } = match;
    let beforeLine = index - 1;
    if (text[beforeLine] === '\n' && text[beforeLine - 1] === '\r') beforeLine--;
    let prior = beforeLine - 1;
    while (text[prior] === ' ' || text[prior] === '\t') prior--;
    if ((index !== 0 && prior >= 0 && text[prior] !== '\r' && text[prior] !== '\n') || definitions.size === 128) return;
    definitions.set(index, { type: 'definition', from: 0, to: match[0].length, url: match[2], title: match[3] ?? null });
    labels.add(match[1].toLowerCase());
  }
  if (definitions.size) return { definitions, labels, seen: 0 };
}

/** A single complete reference in an otherwise plain top-level paragraph. */
export function checkpointReference(text: string, labels: ReadonlySet<string>): readonly GreenNode[] | undefined {
  if (!text.includes('][') || /\bwww\./i.test(text)) return;
  const match = referencePattern.exec(text);
  if (!match || match[0] !== text || match[1].endsWith('!') || match[2] !== match[2].trim()
    || !labels.has(match[3].toLowerCase())) return;
  const [, prefix, label, identifier, suffix] = match;
  const from = prefix.length, to = from + label.length + identifier.length + 4;
  return [
    ...(prefix ? [{ type: 'text', from: 0, to: from, value: prefix }] : []),
    { type: 'linkReference', from, to, children: [{ type: 'text', from: from + 1, to: from + 1 + label.length, value: label }] },
    ...(suffix ? [{ type: 'text', from: to, to: text.length, value: suffix }] : []),
  ];
}
