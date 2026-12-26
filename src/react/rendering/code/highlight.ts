import { normalizeLanguage } from './language-name';
export { normalizeLanguage };
import { common, createLowlight } from 'lowlight';
import latex from 'highlight.js/lib/languages/latex';
import django from 'highlight.js/lib/languages/django';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import type { Element, RootContent } from 'hast';
import { cattca, mermaid, vue } from './code-languages';

/** Sources longer than this render as plain text. */
export const MAX_HIGHLIGHT_CHARS = 20_000;
export const MAX_HIGHLIGHT_CACHE_ENTRIES = 512;
const MAX_HIGHLIGHT_NODES = 20_000;
const MAX_TOKEN_DEPTH = 100;
const MAX_HIGHLIGHT_CACHE = 1024 * 1024;

const lowlight = createLowlight(common);
lowlight.register({ latex, django, dockerfile, cattca, mermaid, vue });

const AUTO_LANGUAGES = [
  'javascript', 'typescript', 'python', 'bash', 'json', 'yaml', 'sql',
  'xml', 'css', 'java', 'cpp', 'rust', 'go', 'latex', 'dockerfile', 'mermaid', 'cattca', 'django',
];

const LANGUAGE_ALIASES: Record<string, string> = {
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', tsx: 'typescript', py: 'python',
  sh: 'bash', shell: 'bash', zsh: 'bash',
  html: 'xml', htm: 'xml', svg: 'xml', xml: 'xml',
  json: 'json', jsonc: 'json', json5: 'json',
  css: 'css', md: 'markdown', markdown: 'markdown', yml: 'yaml', yaml: 'yaml',
  tex: 'latex', jinja: 'django', jinja2: 'django', j2: 'django', docker: 'dockerfile',
  text: 'plaintext', txt: 'plaintext', plain: 'plaintext', nohighlight: 'plaintext',
};

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#x27;', '\r': '&#13;',
};
const escapeHtml = (text: string) => text.replace(/[&<>"'\r]/g, ch => HTML_ESCAPES[ch]);

function resolveLanguage(name: string): string | null {
  const alias = Object.hasOwn(LANGUAGE_ALIASES, name) ? LANGUAGE_ALIASES[name] : undefined;
  if (alias !== undefined && lowlight.registered(alias)) return alias;
  return lowlight.registered(name) ? name : null;
}

function safeClassName(properties: Element['properties']): string | undefined {
  const raw: unknown = properties.className;
  const values: unknown[] = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const safe = values.filter((v): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]+$/.test(v));
  return safe.length ? safe.join(' ') : undefined;
}

function flattenText(children: readonly RootContent[]): string | null {
  let text = '';
  let nodes = 0;
  const stack: RootContent[] = [...children].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (++nodes > MAX_HIGHLIGHT_NODES) return null;
    if (node.type === 'text') { text += node.value; continue; }
    if (node.type !== 'element' || node.tagName !== 'span') return null;
    for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
  }
  return text;
}

function renderTokens(children: readonly RootContent[], depth = 0): string {
  if (depth > MAX_TOKEN_DEPTH) throw new Error('Code token tree is nested too deeply.');
  let html = '';
  for (const node of children) {
    if (node.type === 'text') html += escapeHtml(node.value);
    else if (node.type === 'element' && node.tagName === 'span') {
      const className = safeClassName(node.properties);
      html += `${className ? `<span class="${className}">` : '<span>'}${renderTokens(node.children, depth + 1)}</span>`;
    }
  }
  return html;
}

export interface CodeHighlight {
  markup?: { __html: string };
  language?: string;
}

export interface CodeHighlighter {
  (value: string, requested: string | null): CodeHighlight;
  peek?: (value: string, requested: string | null) => CodeHighlight | undefined;
}

const plainCode: CodeHighlight = {};
const highlights = new Map<string, { result: CodeHighlight; size: number }>();
let highlightCacheSize = 0;

function lookupHighlight(value: string, requested: string | null): { hit: CodeHighlight } | { key: string; resolved: string | null } {
  if (value === '' || value.length > MAX_HIGHLIGHT_CHARS || value.includes('\0')) return { hit: plainCode };
  const resolved = requested === null ? null : resolveLanguage(requested);
  if (requested !== null && (resolved === null || resolved === 'plaintext')) return { hit: plainCode };
  const key = `${resolved ?? ''}\0${value}`;
  const known = highlights.get(key);
  if (known) {
    highlights.delete(key);
    highlights.set(key, known);
    return { hit: known.result };
  }
  return { key, resolved };
}

/** Look up a cached highlight without invoking lowlight. */
export function peekHighlightCode(value: string, requested: string | null): CodeHighlight | undefined {
  const entry = lookupHighlight(value, requested);
  return 'hit' in entry ? entry.hit : undefined;
}

function runHighlightCode(value: string, requested: string | null): CodeHighlight {
  const entry = lookupHighlight(value, requested);
  if ('hit' in entry) return entry.hit;
  const { key, resolved } = entry;
  let result = plainCode;
  try {
    const tree = resolved === null
      ? lowlight.highlightAuto(value, { subset: AUTO_LANGUAGES })
      : lowlight.highlight(resolved, value);
    if ((resolved !== null || (tree.data?.language && (tree.data.relevance ?? 0) >= 2))
      && flattenText(tree.children) === value) {
      result = { markup: { __html: renderTokens(tree.children) }, language: resolved ?? tree.data?.language };
    }
  } catch { /* Keep source verbatim on grammar failure. */ }
  storeHighlight(key, result);
  return result;
}

export const highlightCode: CodeHighlighter = Object.assign(runHighlightCode, { peek: peekHighlightCode });

export function prepareTokens(language: string, value: string, ids: Map<string, number>): number[] | undefined {
  const resolved = resolveLanguage(language);
  if (!resolved || resolved === 'plaintext' || !value || value.length > MAX_HIGHLIGHT_CHARS || value.includes('\0')) return;
  try {
    const { children } = lowlight.highlight(resolved, value);
    if (flattenText(children) !== value) return;
    const tape: number[] = [];
    let offset = 0;
    const visit = (nodes: readonly RootContent[], depth: number) => {
      if (depth > MAX_TOKEN_DEPTH) throw new RangeError();
      for (const node of nodes) {
        if (node.type === 'text') {
          if (node.value) tape.push(offset += node.value.length);
        } else if (node.type === 'element') {
          const name = safeClassName(node.properties) ?? '';
          let id = ids.get(name);
          if (id === undefined) ids.set(name, id = ids.size + 1);
          tape.push(-id);
          visit(node.children, depth + 1);
          tape.push(0);
        }
      }
    };
    visit(children, 0);
    return tape;
  } catch { return; }
}

export function readTokens(value: string, tape: Int32Array, scopes: readonly string[]): string | undefined {
  if (tape.length > MAX_HIGHLIGHT_NODES * 2) return;
  let offset = 0, depth = 0, html = '';
  for (const token of tape) {
    if (token > 0) {
      if (token <= offset || token > value.length) return;
      html += escapeHtml(value.slice(offset, token));
      offset = token;
    } else if (!token) {
      if (--depth < 0) return;
      html += '</span>';
    } else {
      if (++depth > MAX_TOKEN_DEPTH) return;
      const name = scopes[-token - 1];
      if (typeof name !== 'string' || name.length > 256 || !/^[A-Za-z0-9_ -]*$/.test(name)) return;
      html += name ? `<span class="${name}">` : '<span>';
    }
  }
  return offset === value.length && !depth ? html : undefined;
}

export function primeHighlight(language: string, value: string, tape: Int32Array, scopes: readonly string[]): void {
  const resolved = resolveLanguage(language);
  if (!resolved || resolved === 'plaintext') return;
  const key = `${resolved}\0${value}`;
  if (highlights.has(key)) return;
  const html = readTokens(value, tape, scopes);
  if (html !== undefined) storeHighlight(key, { markup: { __html: html }, language: resolved });
}

function storeHighlight(key: string, result: CodeHighlight): void {
  const size = key.length + (result.markup?.__html.length ?? 0) + 64;
  if (size > MAX_HIGHLIGHT_CACHE) return;
  const existing = highlights.get(key);
  if (existing !== undefined) { highlightCacheSize -= existing.size; highlights.delete(key); }
  highlights.set(key, { result, size });
  highlightCacheSize += size;
  while (highlights.size > MAX_HIGHLIGHT_CACHE_ENTRIES || highlightCacheSize > MAX_HIGHLIGHT_CACHE) {
    const oldest = highlights.keys().next().value;
    if (oldest === undefined) break;
    highlightCacheSize -= highlights.get(oldest)!.size;
    highlights.delete(oldest);
  }
}
