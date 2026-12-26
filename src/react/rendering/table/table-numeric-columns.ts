import type { LocalNode, LocalRuntime, LocalValue } from '../../../local/types';
import { defaultLocalize, type Localize } from '../../localization';

const NUMERIC_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function scalarText(value: LocalValue): string | null {
  if (value === null) return '';
  if (typeof value === 'string' || typeof value === 'boolean') return String(value);
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : null;
}

function collectInlineText(
  nodes: LocalNode[] | undefined,
  runtime: Pick<LocalRuntime, 'evaluate'> | undefined,
  state: { error: boolean },
): string {
  let text = '';
  for (const node of nodes ?? []) {
    if (node.type === 'interpolation') {
      try {
        const scalar = runtime ? scalarText(runtime.evaluate((node.value ?? '').trim())) : null;
        if (scalar === null) state.error = true;
        else text += scalar;
      } catch {
        state.error = true;
      }
    } else if (node.type === 'image') text += node.alt ?? '';
    else if (node.children?.length) text += collectInlineText(node.children, runtime, state);
    else if (node.value) text += node.value;
  }
  return text;
}

function readNumericCell(cell: LocalNode, runtime: Pick<LocalRuntime, 'evaluate'> | undefined) {
  const children = cell.children ?? [];
  const significant = children.filter(c => !(c.type === 'text' && !(c.value ?? '').trim()));
  if (significant.length === 1 && significant[0].type === 'interpolation') {
    try {
      const value = runtime?.evaluate((significant[0].value ?? '').trim());
      return { empty: false, numeric: typeof value === 'number' && Number.isFinite(value) ? value : null };
    } catch {
      return { empty: false, numeric: null };
    }
  }
  const state = { error: false };
  const trimmed = collectInlineText(children, runtime, state).trim();
  if (significant.length > 0 && significant.every(c => c.type === 'text') && NUMERIC_TEXT.test(trimmed)) {
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) return { empty: false, numeric };
  }
  return { empty: !state.error && trimmed === '', numeric: null };
}

/** Shared numeric-column detection for native HTML tables. */
export function tableNumericColumns(
  rows: readonly LocalNode[][],
  runtime: Pick<LocalRuntime, 'evaluate'> | undefined,
  _t: Localize = defaultLocalize,
): boolean[] {
  const width = rows[0]?.length ?? 0;
  if (!rows.every(row => row.length === width)) return Array(width).fill(false);
  const cells = rows.map(row => row.map(cell => {
    const children = cell.children ?? [];
    const effective = children.length === 1 && children[0].type === 'paragraph' ? (children[0].children ?? []) : children;
    return readNumericCell({ ...cell, children: effective }, runtime);
  }));
  return Array.from({ length: width }, (_, col) => {
    let seen = false;
    for (const row of cells) {
      const cell = row[col];
      if (!cell || cell.empty) continue;
      if (cell.numeric === null) return false;
      seen = true;
    }
    return seen;
  });
}
