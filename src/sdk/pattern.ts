/** Restricted linear-time regular-expression subset for host schemas and SDK manifests. */

function quantifierLength(source: string, index: number): number {
  const char = source[index];
  if (char === '*' || char === '+' || char === '?') return source[index + 1] === '?' ? 2 : 1;
  if (char !== '{') return 0;
  const match = /^\{\d+(?:,\d*)?\}\??/.exec(source.slice(index));
  return match ? match[0].length : 0;
}

/**
 * True when `source` avoids backreferences, lookarounds, named groups, and
 * quantifiers over groups that contain quantifiers or alternation.
 */
export function isSafeLocalPattern(source: string): boolean {
  const groups: { quantified: boolean; alternation: boolean }[] = [];
  let escaped = false;
  let inClass = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\') {
      const next = source[i + 1];
      if ((next !== undefined && next >= '1' && next <= '9') || (next === 'k' && source[i + 2] === '<')) return false;
      escaped = true;
      continue;
    }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === '(') {
      if (source[i + 1] === '?') {
        if (source[i + 2] !== ':') return false;
        i += 2;
      }
      groups.push({ quantified: false, alternation: false });
      continue;
    }
    if (ch === '|') {
      const group = groups[groups.length - 1];
      if (group) group.alternation = true;
      continue;
    }
    if (ch === ')') {
      const group = groups.pop();
      if (!group) return false;
      const qLen = quantifierLength(source, i + 1);
      if (qLen && (group.quantified || group.alternation)) return false;
      const parent = groups[groups.length - 1];
      if (parent) {
        parent.quantified = parent.quantified || group.quantified || qLen > 0;
        parent.alternation = parent.alternation || group.alternation;
      }
      i += qLen;
      continue;
    }
    const qLen = quantifierLength(source, i);
    if (qLen) {
      const group = groups[groups.length - 1];
      if (group) group.quantified = true;
      i += qLen - 1;
    }
  }
  return groups.length === 0 && !escaped && !inClass;
}
