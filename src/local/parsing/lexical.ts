/** End offset (exclusive) of `{{ ... }}` opened at `start`, or -1 if unclosed. */
export function scanInterpolationEnd(source: string, start: number, limit: number): number {
  let quote = '';
  for (let i = start + 2; i < limit - 1; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '}' && source[i + 1] === '}') {
      return i + 2;
    }
  }
  return -1;
}

/** End of an escaped `\X ... \close` pair opening at `from`. */
export function escapedPairEnd(source: string, from: number, end: number, close: string): number | null {
  for (let i = from; i + 1 < end; i += 1) {
    if (source[i] !== '\\') continue;
    if (source[i + 1] === close) return i + 2;
    i += 1;
  }
  return null;
}

/** End of an escaped `\\[ ... \\]` display wrapper. */
export function escapedDisplayEnd(source: string, from: number, end: number): number | null {
  for (let i = from; i + 2 < end; i += 1) {
    if (source[i] !== '\\') continue;
    if (source[i + 1] === '\\' && source[i + 2] === ']' && /\s/.test(source[i - 1] ?? '')) return i + 3;
    i += 1;
  }
  return null;
}

/** End of the formula token starting at `start`, or null when not a formula. */
export function mathTokenEnd(source: string, start: number, end: number): number | null {
  if (source.startsWith('\\\\[', start)) return escapedDisplayEnd(source, start + 3, end) ?? start + 3;
  if (source[start] === '\\' && (source[start + 1] === '(' || source[start + 1] === '[')) {
    return escapedPairEnd(source, start + 2, end, source[start + 1] === '(' ? ')' : ']') ?? start + 2;
  }
  if (source[start] !== '$') return null;
  if (source[start + 1] === '$') {
    for (let i = start + 2; i + 1 < end; i += 1) {
      if (source[i] === '\\') i += 1;
      else if (source[i] === '$' && source[i + 1] === '$') return i + 2;
    }
    return start + 2;
  }
  for (let i = start + 1; i < end; i += 1) {
    const ch = source[i];
    if (ch === '\\') { i += 1; continue; }
    if (ch === '\n' || ch === '\r') break;
    if (ch !== '$') continue;
    const after = source[i + 1];
    if (!source.slice(start + 1, i).trim() || (after !== undefined && after >= '0' && after <= '9')) break;
    return i + 1;
  }
  return start + 1;
}
