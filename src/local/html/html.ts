import { defaultTreeAdapter, parse, parseFragment, serializeOuter } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';
import { localDiagnosticDetails } from '../configuration/diagnostics';
import { MAX_LOCAL_DIAGNOSTICS } from '../../contracts/limits';
import type { Diagnostic, LocalHtmlPolicy } from '../types';
import { LOCAL_HTML_ALIGN_ELEMENTS, LOCAL_HTML_ANCHOR_ATTRIBUTES, localHtmlAlign, localHtmlLinkRel } from '../../contracts/html-names';
import { HTML_TABLE_NAMES, HTML_TABLE_ATTRIBUTES, validHtmlTableValue } from './html-table-names';

type PElement = DefaultTreeAdapterTypes.Element;
type PParent = DefaultTreeAdapterTypes.ParentNode;
type PChild = DefaultTreeAdapterTypes.ChildNode;
type PAttribute = { name: string; value: string; namespace?: string; prefix?: string };
type UrlKind = 'link' | 'image' | 'frame' | 'media' | 'form' | 'source';
type Span = { start: number; end: number };

const HTML_NS = 'http://www.w3.org/1999/xhtml';
const words = (list: string): Set<string> => new Set(list.split(' '));
const P0_ELEMENTS = new Set([
  ...'b strong i em s del u mark sup sub br hr p h1 h2 h3 h4 h5 h6 div span details summary blockquote code pre ul ol li a img'.split(' '),
  ...HTML_TABLE_NAMES,
]);
const WRAPPER_ELEMENTS = words('html head body');
const ALWAYS_DENIED = words('frameset frame noframes applet');
const VOID_ELEMENTS = words('area base br col embed hr img input link meta param source track wbr');
const ANIMATION_ELEMENTS = words('animate animatemotion animatetransform set discard');
const PRESENTATION_ATTRIBUTES = words(
  'alignment-baseline baseline-shift clip clip-path clip-rule color color-interpolation color-interpolation-filters '
  + 'color-rendering cursor direction display dominant-baseline fill fill-opacity fill-rule filter flood-color flood-opacity '
  + 'font font-family font-size font-size-adjust font-stretch font-style font-variant font-weight glyph-orientation-horizontal '
  + 'glyph-orientation-vertical image-rendering kerning letter-spacing lighting-color marker marker-end marker-mid marker-start '
  + 'mask opacity overflow paint-order pointer-events shape-rendering stop-color stop-opacity stroke stroke-dasharray '
  + 'stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit stroke-opacity stroke-width text-anchor text-decoration '
  + 'text-rendering transform-origin unicode-bidi vector-effect visibility word-spacing writing-mode',
);
const P0_GLOBAL_ATTRIBUTES = words('id class title lang dir');
const LEGACY_PRESENTATION_ATTRIBUTES = words(
  'align bgcolor background face text link alink vlink border cellpadding cellspacing frame rules hspace vspace',
);
const P0_TAG_ATTRIBUTES: Record<string, ReadonlySet<string>> = {
  a: LOCAL_HTML_ANCHOR_ATTRIBUTES,
  img: words('src alt width height'),
  ol: words('start'),
  details: words('open'),
  ...HTML_TABLE_ATTRIBUTES,
  script: words('type src async defer nomodule crossorigin integrity referrerpolicy'),
  style: words('type media'),
  link: words('rel href type media crossorigin integrity referrerpolicy disabled'),
};
const URL_ATTRIBUTES: Record<string, UrlKind> = {
  href: 'link', action: 'form', formaction: 'form', poster: 'image',
  background: 'image', data: 'frame', src: 'source', cite: 'link', longdesc: 'link',
};
const DIRECT_FRAGMENT_ELEMENTS = new Set([...P0_ELEMENTS, 'dl', 'dt', 'dd', 'section', 'figure', 'figcaption']);
const DIRECT_FRAGMENT_ATTRIBUTES = words('class title lang dir role alt open start rowspan colspan scope');
const BLOCKED_FRAME_PERMS = words('allow allowfullscreen allowpaymentrequest');
const BLOCKED_HTTP_EQUIV = words('refresh content-security-policy set-cookie');

const MAX_HTML_SRCDOC_DEPTH = 4;
const MAX_FRAME_ORIGINS = 32;
const MAX_FRAGMENT_DEPTH = 64;
const MAX_HTML_DATA_FRAME_LENGTH = 64 * 1024;
const PARSE_OPTIONS = { scriptingEnabled: false, sourceCodeLocationInfo: true } as const;

export interface LocalHtmlSanitizeResult { markup: string; diagnostics: Diagnostic[] }
export interface LocalHtmlFragmentResult { markup?: string; inlineSafe?: boolean; diagnostics: Diagnostic[] }

interface SanitizeState {
  readonly policy: LocalHtmlPolicy;
  readonly source: string;
  readonly lines: number[];
  readonly diagnostics: Diagnostic[];
  readonly maxNodes: number;
  readonly depth: number;
  readonly fragment?: boolean;
  readonly frameOrigins?: ReadonlySet<string>;
  readonly budget: { nodes: number };
  bodyFallbacks: string[];
}

class HtmlBudgetError extends Error {
  constructor(readonly start: number, readonly end: number, readonly limit: number) {
    super(`Syntax nodes exceed the limit of ${limit}.`);
    this.name = 'HtmlBudgetError';
  }
}

function lineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) if (source[i] === '\n') starts.push(i + 1);
  return starts;
}

function createState(
  source: string,
  policy: LocalHtmlPolicy,
  maxNodes: number,
  diagnostics: Diagnostic[],
  allowedFrameOrigins?: readonly string[],
  fragment?: boolean,
): SanitizeState {
  return {
    policy, source, lines: lineStarts(source), diagnostics, maxNodes, depth: 0,
    ...(fragment ? { fragment: true } : {}),
    ...(allowedFrameOrigins === undefined ? {} : { frameOrigins: localHtmlFrameOrigins(allowedFrameOrigins) }),
    budget: { nodes: 0 }, bodyFallbacks: [],
  };
}

function position(state: SanitizeState, start: number, end: number) {
  const len = state.source.length;
  const safeStart = Math.max(0, Math.min(len, start));
  const safeEnd = Math.max(safeStart, Math.min(len, Math.max(safeStart, end)));
  let low = 0, high = state.lines.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (state.lines[mid] <= safeStart) low = mid; else high = mid - 1;
  }
  return { start: safeStart, end: safeEnd, line: low + 1, column: safeStart - state.lines[low] + 1 };
}

function errorDiag(
  code: string,
  message: string,
  messageKey: string,
  params: Diagnostic['params'],
  place: { start: number; end: number; line: number; column: number } = { start: 0, end: 0, line: 1, column: 1 },
): Diagnostic {
  return { code, message, severity: 'error', range: { start: place.start, end: place.end }, line: place.line, column: place.column, messageKey, params };
}

function warn(state: SanitizeState, code: string, message: string, range: Span, details?: { key: string; params?: Record<string, unknown> }): void {
  if (state.diagnostics.length >= MAX_LOCAL_DIAGNOSTICS) return;
  const place = position(state, range.start, range.end);
  const bounded = localDiagnosticDetails(details?.key ?? code, details?.params);
  state.diagnostics.push({
    code, message, severity: 'warning',
    range: { start: place.start, end: place.end }, line: place.line, column: place.column,
    messageKey: bounded.key, ...(bounded.params ? { params: bounded.params } : {}),
  });
}

const warnCap = (state: SanitizeState, message: string, range: Span, feature: string) =>
  warn(state, 'local.html.capability', message, range, { key: 'local.html.capability', params: { feature } });
const warnUrl = (state: SanitizeState, message: string, range: Span, name: string) =>
  warn(state, 'local.html.unsafe-url', message, range, { key: 'local.html.unsafe-url', params: { name } });
const warnAttr = (state: SanitizeState, message: string, range: Span, name: string, tag: string) =>
  warn(state, 'local.html.attribute', message, range, { key: 'local.html.attribute', params: { name, tag } });

function elementRange(element: PElement, state: SanitizeState): Span {
  const loc = element.sourceCodeLocation;
  const start = loc && Number.isInteger(loc.startOffset) ? loc.startOffset : 0;
  const end = loc && Number.isInteger(loc.endOffset) ? loc.endOffset : start;
  const len = state.source.length;
  return { start: Math.max(0, Math.min(len, start)), end: Math.max(0, Math.min(len, end)) };
}

function attributeRange(element: PElement, attr: PAttribute, state: SanitizeState): Span {
  const attrs = element.sourceCodeLocation?.attrs;
  const found = attrs && (attrs[attr.name] ?? (attr.prefix ? attrs[`${attr.prefix}:${attr.name}`] : undefined));
  return found && Number.isInteger(found.startOffset) && Number.isInteger(found.endOffset)
    ? { start: found.startOffset, end: found.endOffset }
    : elementRange(element, state);
}

const countNode = (state: SanitizeState, start: number, end: number): void => {
  if (++state.budget.nodes > state.maxNodes) throw new HtmlBudgetError(start, end, state.maxNodes);
};
const cleanNul = (value: string): string => value.replace(/\u0000/g, '\uFFFD');
const makeText = (value: string) => defaultTreeAdapter.createTextNode(cleanNul(value));
const fallbackSource = (el: PElement, state: SanitizeState): string => {
  const { start, end } = elementRange(el, state);
  return cleanNul(state.source.slice(start, end));
};

function safeUrl(value: string, kind: UrlKind): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed.replace(/[\u0000- \u007f-\u009f]+/g, ''));
  if (!match) return true;
  const scheme = match[1].toLowerCase();
  if (scheme === 'http' || scheme === 'https') return true;
  if (scheme === 'data') {
    return kind === 'image' && /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/i.test(trimmed.replace(/\s+/g, ''));
  }
  return kind === 'link' && (scheme === 'mailto' || scheme === 'tel');
}

function urlKind(name: string, tag: string): UrlKind {
  if ((name === 'href' || name === 'xlink:href') && tag === 'image') return 'image';
  if (name === 'href' && tag === 'base') return 'source';
  if (name === 'xlink:href') return 'link';
  if (name === 'src') {
    if (tag === 'img' || tag === 'image') return 'image';
    if (tag === 'iframe' || tag === 'frame' || tag === 'embed') return 'frame';
    if (tag === 'audio' || tag === 'video' || tag === 'source' || tag === 'track') return 'media';
    return 'source';
  }
  return URL_ATTRIBUTES[name] ?? 'source';
}

const allowedP0Attribute = (tag: string, name: string): boolean =>
  P0_GLOBAL_ATTRIBUTES.has(name) || name.startsWith('aria-') || name.startsWith('data-') || (P0_TAG_ATTRIBUTES[tag]?.has(name) ?? false);

/** Sandbox tokens that keep author documents separate from their host. */
export function localHtmlSandbox(policy: LocalHtmlPolicy): string {
  return [...(policy.enableJavaScript ? ['allow-scripts'] : []), ...(policy.enableExtendedHtml ? ['allow-forms'] : [])].join(' ');
}

function sanitizeSandbox(value: string, policy: LocalHtmlPolicy): string {
  return value.split(/\s+/).filter((token) => {
    const name = token.toLowerCase();
    return (name === 'allow-forms' && policy.enableExtendedHtml) || (name === 'allow-scripts' && policy.enableJavaScript);
  }).join(' ');
}

function findChildElement(parent: PParent, tag: string): PElement | null {
  for (const child of parent.childNodes) {
    if (defaultTreeAdapter.isElementNode(child) && child.tagName.toLowerCase() === tag) return child;
  }
  return null;
}

const serializeChildren = (parent: PParent): string =>
  parent.childNodes.map((child) => serializeOuter(child, { scriptingEnabled: false })).join('');
const serializeFallbacks = (state: SanitizeState): string =>
  state.bodyFallbacks.map((value) => serializeOuter(makeText(value), { scriptingEnabled: false })).join('');
const escapeAttribute = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const wrapDocument = (state: SanitizeState, body: string, head = '', htmlAttr = '', headAttr = '', bodyAttr = ''): string => {
  const csp = escapeAttribute(localHtmlContentSecurityPolicy(state.policy, state.frameOrigins ? [...state.frameOrigins] : undefined, state.fragment));
  return `<!doctype html><html${htmlAttr}><head${headAttr}><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">${head}</head><body${bodyAttr}>${body}</body></html>`;
};

/** Build the CSP header value for native documents or isolated fragments. */
export function localHtmlContentSecurityPolicy(policy: LocalHtmlPolicy, frameOrigins?: readonly string[], fragment = false): string {
  const extended = policy.enableExtendedHtml;
  const frameSources = frameOrigins !== undefined
    ? ['about:', ...normalizedFrameOrigins(frameOrigins)]
    : extended ? ['about:', 'data:', 'blob:'] : [];
  return [
    "default-src 'none'",
    fragment ? "base-uri 'none'" : extended ? "base-uri 'self' http: https:" : "base-uri 'none'",
    fragment ? "form-action 'none'" : extended ? 'form-action http: https:' : "form-action 'none'",
    "object-src 'none'", "connect-src 'none'", "media-src 'none'", 'font-src data:', 'img-src data:',
    policy.enableCss ? "style-src 'unsafe-inline'" : "style-src 'none'",
    policy.enableJavaScript ? "script-src 'unsafe-inline'" : "script-src 'none'",
    frameSources.length === 0 ? "frame-src 'none'" : `frame-src ${frameSources.join(' ')}`,
  ].join('; ');
}

/** Normalize one host frame grant to an exact HTTPS origin, or null if invalid. */
export function normalizeLocalFrameOrigin(value: string): string | null {
  if (typeof value !== 'string') return null;
  const match = /^https:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*)(?::([0-9]{1,5}))?\/?$/i.exec(value.trim());
  if (!match) return null;
  const port = match[2] ? Number(match[2]) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const host = match[1].toLowerCase();
  return port === 443 ? `https://${host}` : `https://${host}:${port}`;
}

function normalizedFrameOrigins(allowed: readonly string[]): string[] {
  if (!Array.isArray(allowed)) return [];
  const origins: string[] = [];
  for (const entry of allowed.slice(0, MAX_FRAME_ORIGINS)) {
    const origin = normalizeLocalFrameOrigin(entry);
    if (origin && !origins.includes(origin)) origins.push(origin);
  }
  return origins;
}

/** Host grants for one mount; an empty list denies every remote frame. */
export const localHtmlFrameOrigins = (allowedFrameOrigins?: readonly string[]): ReadonlySet<string> =>
  new Set(normalizedFrameOrigins(allowedFrameOrigins ?? []));

function frameSourceAllowed(value: string, origins: ReadonlySet<string>): boolean {
  const trimmed = value.trim();
  if (/^about:blank$/i.test(trimmed)) return true;
  if (!trimmed) return false;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return false;
    const origin = normalizeLocalFrameOrigin(url.origin);
    return origin !== null && origins.has(origin);
  } catch {
    return false;
  }
}

function fragmentDataDocument(value: string): string | null | undefined {
  const trimmed = value.trim();
  if (!/^data:/i.test(trimmed)) return undefined;
  const comma = trimmed.length <= MAX_HTML_DATA_FRAME_LENGTH ? trimmed.indexOf(',') : -1;
  if (comma < 0) return null;
  const meta = trimmed.slice(5, comma).toLowerCase();
  const base64 = meta.endsWith(';base64');
  const media = (base64 ? meta.slice(0, -7) : meta).split(';')[0].trim();
  if (media !== 'text/html' && media !== 'application/xhtml+xml') return null;
  const body = trimmed.slice(comma + 1);
  try {
    const decoded = base64
      ? new TextDecoder().decode(Uint8Array.from(atob(body.replace(/\s+/g, '')), (ch) => ch.charCodeAt(0)))
      : decodeURIComponent(body);
    return decoded.length > MAX_HTML_DATA_FRAME_LENGTH ? null : decoded;
  } catch {
    return null;
  }
}

function shell(state: SanitizeState, document: DefaultTreeAdapterTypes.Document): string {
  const html = findChildElement(document, 'html');
  const head = html ? findChildElement(html, 'head') : null;
  const body = html ? findChildElement(html, 'body') : null;
  const bodyMarkup = serializeFallbacks(state) + serializeChildren(body ?? html ?? document);
  const attrs = (el: PElement | null) => (el?.attrs ?? [])
    .map((a) => ` ${a.prefix ? `${a.prefix}:` : ''}${a.name}="${escapeAttribute(a.value)}"`).join('');
  return wrapDocument(state, bodyMarkup, head ? serializeChildren(head) : '', attrs(html), attrs(head), attrs(body));
}

function literalHtmlDocument(state: SanitizeState): string {
  const literal = cleanNul(state.source).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return wrapDocument(state, `<pre data-local-html-fallback="document">\n${literal}</pre>`);
}

function sanitizeDocumentTree(document: DefaultTreeAdapterTypes.Document, state: SanitizeState, cleanUnwrapped: boolean): string {
  const html = findChildElement(document, 'html');
  if (html) {
    const startIndex = state.diagnostics.length;
    if (!cleanAttributes(html, 'html', true, state)) {
      markLiteralDiagnostics(state, startIndex);
      return literalHtmlDocument(state);
    }
    cleanParent(html, state, false);
  } else if (cleanUnwrapped) {
    cleanParent(document, state, false);
  }
  return shell(state, document);
}

function sanitizeSrcdoc(value: string, state: SanitizeState, range: Span): string {
  if (state.depth >= MAX_HTML_SRCDOC_DEPTH) return '';
  const diagnosticStart = state.diagnostics.length;
  const nested: SanitizeState = { ...state, source: value, lines: lineStarts(value), depth: state.depth + 1, bodyFallbacks: [] };
  try {
    return sanitizeDocumentTree(parse(value, PARSE_OPTIONS), nested, false);
  } catch (error) {
    if (error instanceof HtmlBudgetError) throw error;
    markLiteralDiagnostics(state, diagnosticStart);
    warn(state, 'local.html.fallback', 'Native HTML was safely converted to inert source text.', range);
    return literalHtmlDocument(nested);
  }
}

function pushSanitizedSrcdoc(raw: string, state: SanitizeState, range: Span, kept: PAttribute[], target?: PAttribute): void {
  if (kept.some((item) => item.name === 'srcdoc')) return;
  const sanitized = sanitizeSrcdoc(raw, state, range);
  if (sanitized === '') return;
  if (target) { target.value = sanitized; kept.push(target); }
  else kept.push({ name: 'srcdoc', value: sanitized });
}

function cleanAttributes(element: PElement, tag: string, html: boolean, state: SanitizeState): boolean {
  const kept: PAttribute[] = [];
  let sandboxed = false;
  let supported = true;

  for (const attr of element.attrs) {
    const name = attr.name.toLowerCase();
    const fullName = attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name;
    const range = attributeRange(element, attr, state);

    if (html && HTML_TABLE_NAMES.has(tag) && !validHtmlTableValue(name, attr.value)) {
      supported = false;
      warn(state, 'local.html.table', `Invalid value for ${name} on native HTML <${tag}>.`, range, { key: 'html.table.value', params: { name, tag } });
      continue;
    }
    if (html && name === 'align' && LOCAL_HTML_ALIGN_ELEMENTS.has(tag)) {
      const align = localHtmlAlign(attr.value);
      if (align) kept.push({ ...attr, value: align });
      else { supported = false; warnAttr(state, 'HTML attribute align requires left, center, right or justify.', range, fullName, tag); }
      continue;
    }
    if (/^on[a-z]/i.test(name)) {
      if (state.policy.enableJavaScript) kept.push(attr);
      else warnCap(state, `Author event handler attribute ${fullName} was disabled by the compile options.`, range, 'event handlers');
      continue;
    }
    if (name === 'style' || PRESENTATION_ATTRIBUTES.has(name) || (html && LEGACY_PRESENTATION_ATTRIBUTES.has(name))) {
      if (state.policy.enableCss) kept.push(attr);
      else warnCap(state, `Author style attribute ${fullName} was disabled by the compile options.`, range, 'CSS');
      continue;
    }
    if (name === 'srcset' || name === 'imagesrcset') {
      warnUrl(state, `Unsafe URL in attribute ${fullName} was removed.`, range, fullName);
      continue;
    }
    if (tag === 'iframe' && name === 'srcdoc') { pushSanitizedSrcdoc(attr.value, state, range, kept, attr); continue; }
    if (tag === 'iframe' && name === 'sandbox') {
      attr.value = sanitizeSandbox(attr.value, state.policy);
      sandboxed = true;
      kept.push(attr);
      continue;
    }
    if (state.frameOrigins !== undefined && tag === 'iframe') {
      if (BLOCKED_FRAME_PERMS.has(name)) {
        warnCap(state, `Author frame permission ${fullName} was disabled.`, range, 'frame permission');
        continue;
      }
      if (name === 'src') {
        const inline = fragmentDataDocument(attr.value);
        if (inline === null) warnUrl(state, `Unsafe frame source in attribute ${fullName} was removed.`, range, fullName);
        else if (inline !== undefined) pushSanitizedSrcdoc(inline, state, range, kept);
        else if (!frameSourceAllowed(attr.value, state.frameOrigins)) warnUrl(state, `Remote frame source ${fullName} is not an allowed origin.`, range, fullName);
        else kept.push(attr);
        continue;
      }
    }
    if ((Object.hasOwn(URL_ATTRIBUTES, name) || name === 'xlink:href') && !safeUrl(attr.value, urlKind(name, tag))) {
      warnUrl(state, `Unsafe URL in attribute ${fullName} was removed.`, range, fullName);
      continue;
    }
    if (name === 'target' && /^_(?:top|parent)$/i.test(attr.value.trim())) {
      warnCap(state, `Navigation target ${attr.value} was disabled.`, range, 'top-level navigation');
      continue;
    }
    if (!state.policy.enableExtendedHtml && !allowedP0Attribute(tag, name)) {
      supported = false;
      warnAttr(state, `HTML attribute ${fullName} on <${tag}> is not supported; the element is shown as source.`, range, fullName, tag);
      continue;
    }
    kept.push(attr);
  }

  if (tag === 'iframe' && !sandboxed) kept.push({ name: 'sandbox', value: localHtmlSandbox(state.policy) });
  if (tag === 'a') {
    const target = kept.find((a) => a.name.toLowerCase() === 'target')?.value;
    const relAttr = kept.find((a) => a.name.toLowerCase() === 'rel');
    const rel = localHtmlLinkRel(relAttr?.value, target);
    if (rel !== undefined) {
      if (relAttr) relAttr.value = rel;
      else kept.push({ name: 'rel', value: rel });
    }
  }
  element.attrs = kept;
  return supported;
}

function cleanElement(element: PElement, state: SanitizeState, inHead: boolean): PChild[] {
  const diagnosticStart = state.diagnostics.length;
  const range = elementRange(element, state);
  countNode(state, range.start, range.end);
  const tag = element.tagName.toLowerCase();
  const html = element.namespaceURI === HTML_NS;
  const keepLeaf = () =>
    cleanAttributes(element, tag, html, state) ? [element] : literalElement(element, state, inHead, diagnosticStart);

  if (ALWAYS_DENIED.has(tag)) {
    if (state.fragment) {
      warn(state, 'local.html.fallback', `HTML element <${tag}> cannot be rendered in an extended fragment; it is shown as source.`, range, { key: 'html.fallback' });
      return literalElement(element, state, inHead, diagnosticStart);
    }
    state.bodyFallbacks.push(fallbackSource(element, state));
    warn(state, 'local.html.fallback', `HTML element <${tag}> requires enableExtendedHtml in this mode; it is shown as source.`, range, { key: 'local.html.extended', params: { name: tag } });
    return [];
  }
  if (state.fragment && tag === 'base') { warnCap(state, 'Author HTML base was disabled in an extended fragment.', range, 'document base'); return []; }
  if (!html && !state.policy.enableCss && ANIMATION_ELEMENTS.has(tag)) { warnCap(state, `Author animation <${tag}> was disabled by the compile options.`, range, 'animation'); return []; }
  if (tag === 'script') {
    if (!state.policy.enableJavaScript) { warnCap(state, 'Author JavaScript was disabled by the compile options.', range, 'JavaScript'); return []; }
    return keepLeaf();
  }
  if (tag === 'style') {
    if (!state.policy.enableCss) { warnCap(state, 'Author CSS was disabled by the compile options.', range, 'CSS'); return []; }
    return keepLeaf();
  }
  if (tag === 'link') {
    const rel = element.attrs.find((a) => a.name.toLowerCase() === 'rel')?.value.toLowerCase() ?? '';
    if (rel.split(/\s+/).includes('stylesheet')) {
      if (!state.policy.enableCss) { warnCap(state, 'Author CSS was disabled by the compile options.', range, 'CSS'); return []; }
      return keepLeaf();
    }
    return state.policy.enableExtendedHtml ? keepLeaf() : disallowed(element, state);
  }
  if (tag === 'meta') {
    if (!state.policy.enableExtendedHtml) return disallowed(element, state);
    const httpEquiv = element.attrs.find((a) => a.name.toLowerCase() === 'http-equiv')?.value.trim().toLowerCase() ?? '';
    if (BLOCKED_HTTP_EQUIV.has(httpEquiv)) { warnCap(state, `Author metadata ${httpEquiv} was disabled.`, range, 'document metadata'); return []; }
    return keepLeaf();
  }
  if (tag === 'title' && !state.policy.enableExtendedHtml) return disallowed(element, state, inHead);

  if (!(state.policy.enableExtendedHtml || (html && (P0_ELEMENTS.has(tag) || WRAPPER_ELEMENTS.has(tag))))) {
    return disallowed(element, state, inHead);
  }
  if (!cleanAttributes(element, tag, html, state)) return literalElement(element, state, inHead, diagnosticStart);
  cleanParent(tag === 'template' ? defaultTreeAdapter.getTemplateContent(element as DefaultTreeAdapterTypes.Template) : element, state, tag === 'template' ? false : inHead);
  return [element];
}

function disallowed(element: PElement, state: SanitizeState, inHead = false): PChild[] {
  const diagnosticStart = state.diagnostics.length;
  const tag = element.tagName.toLowerCase();
  warn(state, 'local.html.extended', `HTML element <${tag}> requires enableExtendedHtml in this mode; it is shown as source.`, elementRange(element, state), { key: 'local.html.extended', params: { name: tag } });
  return literalElement(element, state, inHead, diagnosticStart);
}

function literalElement(element: PElement, state: SanitizeState, inHead: boolean, diagnosticStart: number): PChild[] {
  markLiteralDiagnostics(state, diagnosticStart);
  const text = fallbackSource(element, state);
  if (inHead) { state.bodyFallbacks.push(text); return []; }
  return [makeText(text)];
}

function markLiteralDiagnostics(state: SanitizeState, diagnosticStart: number): void {
  for (let i = diagnosticStart; i < state.diagnostics.length; i += 1) {
    if (state.diagnostics[i].severity === 'warning') state.diagnostics[i].code = 'local.html.fallback';
  }
}

function cleanParent(parent: PParent, state: SanitizeState, inHead: boolean): void {
  const next: PChild[] = [];
  for (const child of parent.childNodes) {
    if (defaultTreeAdapter.isTextNode(child) || defaultTreeAdapter.isCommentNode(child)) {
      countNode(state, 0, 0);
      next.push(child);
    } else if (defaultTreeAdapter.isElementNode(child)) {
      next.push(...cleanElement(child, state, inHead || child.tagName.toLowerCase() === 'head'));
    }
  }
  parent.childNodes = next;
}

/** Parse, sanitize, and serialize a native HTML document for a sandboxed `srcdoc` iframe. */
export function sanitizeLocalHtmlDocument(
  source: string,
  policy: LocalHtmlPolicy,
  maxSyntaxNodes: number,
  allowedFrameOrigins?: readonly string[],
): LocalHtmlSanitizeResult {
  const diagnostics: Diagnostic[] = [];
  const state = createState(source, policy, maxSyntaxNodes, diagnostics, allowedFrameOrigins);
  try {
    return { markup: sanitizeDocumentTree(parse(source, PARSE_OPTIONS), state, true), diagnostics };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      markup: literalHtmlDocument(state),
      diagnostics: [error instanceof HtmlBudgetError
        ? errorDiag('local.budget', error.message, 'local.budget.nodes', { limit: error.limit }, position(state, error.start, error.end))
        : errorDiag('local.parse', `Cannot parse the HTML document: ${detail}`, 'local.parse.document', { detail })],
    };
  }
}

export const LOCAL_HTML_P0_ELEMENTS = P0_ELEMENTS;
export const LOCAL_HTML_VOID_ELEMENTS = VOID_ELEMENTS;

function fragmentCanRenderDirectly(fragment: PParent): boolean {
  const stack = [...fragment.childNodes];
  while (stack.length) {
    const child = stack.pop()!;
    if (defaultTreeAdapter.isTextNode(child) || defaultTreeAdapter.isCommentNode(child)) continue;
    if (!defaultTreeAdapter.isElementNode(child) || child.namespaceURI !== HTML_NS || !DIRECT_FRAGMENT_ELEMENTS.has(child.tagName)
      || child.attrs.some((a) => a.namespace || (!DIRECT_FRAGMENT_ATTRIBUTES.has(a.name) && !/^aria-[a-z-]+$/.test(a.name)))) {
      return false;
    }
    stack.push(...child.childNodes);
  }
  return true;
}

function fragmentDepthExceeded(fragment: DefaultTreeAdapterTypes.DocumentFragment, limit: number): boolean {
  const stack: Array<{ node: PParent; depth: number }> = [{ node: fragment, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    for (const child of node.childNodes) {
      if (!defaultTreeAdapter.isElementNode(child)) continue;
      if (depth + 1 > limit) return true;
      stack.push({
        node: child.tagName.toLowerCase() === 'template' ? defaultTreeAdapter.getTemplateContent(child as DefaultTreeAdapterTypes.Template) : child,
        depth: depth + 1,
      });
    }
  }
  return false;
}

/** Parse, sanitize, and serialize one extended HTML fragment without a document shell. */
export function sanitizeLocalHtmlFragment(
  source: string,
  policy: LocalHtmlPolicy,
  maxSyntaxNodes: number,
  allowedFrameOrigins?: readonly string[],
): LocalHtmlFragmentResult {
  const diagnostics: Diagnostic[] = [];
  if (typeof source !== 'string' || !source.trim()) return { markup: '', diagnostics };
  const state = createState(source, policy, maxSyntaxNodes, diagnostics, allowedFrameOrigins, true);

  let fragment: DefaultTreeAdapterTypes.DocumentFragment;
  try {
    fragment = parseFragment(source, PARSE_OPTIONS);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warn(state, 'local.parse', `Cannot parse the HTML fragment: ${detail}`, { start: 0, end: 0 }, { key: 'local.parse.document', params: { detail } });
    return { diagnostics };
  }

  if (fragmentDepthExceeded(fragment, MAX_FRAGMENT_DEPTH)) {
    return {
      diagnostics: [errorDiag(
        'local.budget', `HTML fragment exceeds ${MAX_FRAGMENT_DEPTH} nested element levels.`, 'local.budget.nodes',
        { limit: MAX_FRAGMENT_DEPTH }, { start: 0, end: source.length, line: 1, column: 1 },
      )],
    };
  }

  try {
    cleanParent(fragment, state, false);
    return { markup: serializeFallbacks(state) + serializeChildren(fragment), inlineSafe: fragmentCanRenderDirectly(fragment), diagnostics };
  } catch (error) {
    return error instanceof HtmlBudgetError
      ? { diagnostics: [errorDiag('local.budget', error.message, 'local.budget.nodes', { limit: error.limit }, position(state, error.start, error.end))] }
      : { diagnostics };
  }
}
