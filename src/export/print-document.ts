import { defaultTreeAdapter, parse, serialize, type DefaultTreeAdapterTypes } from 'parse5';

type PElement = DefaultTreeAdapterTypes.Element;
type PParent = DefaultTreeAdapterTypes.ParentNode;
type PChild = DefaultTreeAdapterTypes.ChildNode;

const NATIVE_WRAPPER_CLASS = 'reactive-md-native-document';
const NATIVE_FRAME_CLASS = 'reactive-md-native-frame';
const EXPORT_ROOT_CLASS = 'reactive-md-export-root';
const FRAGMENT_FRAME_CLASS = 'local-extended-fragment-frame';
const HTML_NS = 'http://www.w3.org/1999/xhtml';
const PRINT_FRAGMENT_TAGS = new Set([
  'article', 'section', 'header', 'footer', 'div', 'p', 'span', 'figure', 'figcaption',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'code', 'br', 'hr',
  'b', 'strong', 'i', 'em', 'u', 's', 'del', 'mark', 'sub', 'sup', 'img',
  'dl', 'dd', 'dt', 'ol', 'ul', 'li', 'table', 'caption', 'colgroup', 'col', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
]);
const PRINT_FRAGMENT_ATTRIBUTES = new Set(['alt', 'title', 'dir', 'lang', 'start', 'colspan', 'rowspan', 'scope']);
const INLINE_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/]+=*$/i;
const ENGINE_FORMAT = /^reactive-md-html\/v[0-9]+$/;
const ENGINE_DOCTYPE = /^\s*<!doctype html>/i;
const FORBIDDEN_ELEMENTS = new Set(['script', 'base', 'link']);
const FETCHING_ATTRIBUTES = new Set(['src', 'srcset', 'poster', 'data', 'xlink:href', 'background']);
const PRINT_DIAGNOSTIC_CLASSES = new Set([
  'local-extension-error', 'local-error', 'component-error', 'local-host-unavailable',
  'local-component-loading', 'field-error', 'local-validation-hint', 'reactive-md-standalone-error',
]);
const PRINT_DIAGNOSTIC_ATTRIBUTES = [
  'data-local-extension-error', 'data-rmd-extension-error', 'data-local-fallback',
  'data-rmd-component-load', 'data-reactive-md-error', 'data-rmd-external-slot',
];
const PRINT_DIAGNOSTIC_HINT = new RegExp([...PRINT_DIAGNOSTIC_CLASSES, ...PRINT_DIAGNOSTIC_ATTRIBUTES, 'local-inactive'].join('|'), 'i');
const PRINT_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-src about: data: blob:; base-uri 'none'; form-action 'none'";

const isElement = (node: PChild): node is PElement => defaultTreeAdapter.isElementNode(node);
const isText = (node: PChild): node is DefaultTreeAdapterTypes.TextNode => defaultTreeAdapter.isTextNode(node);
const templateContent = (element: PElement) => defaultTreeAdapter.getTemplateContent(element as DefaultTreeAdapterTypes.Template);
const attribute = (element: PElement, name: string) => element.attrs.find((entry) => entry.name.toLowerCase() === name)?.value;
const classTokens = (element: PElement) => attribute(element, 'class')?.split(/\s+/).filter(Boolean) ?? [];
const hasClass = (element: PElement, name: string) => classTokens(element).includes(name);
const firstElement = (parent: PParent, tag: string) =>
  parent.childNodes.find((child): child is PElement => isElement(child) && child.tagName.toLowerCase() === tag) ?? null;
const onlyElement = (parent: PElement): PElement | null => {
  const children = parent.childNodes.filter((child) => !(isText(child) && child.value.trim() === ''));
  return children.length === 1 && isElement(children[0]) ? children[0] : null;
};
const metaContent = (head: PElement, name: string) => {
  const meta = head.childNodes.find((node): node is PElement =>
    isElement(node) && node.tagName === 'meta' && attribute(node, 'name')?.trim().toLowerCase() === name);
  return meta ? attribute(meta, 'content') : undefined;
};
const isStaticEngineShell = (head: PElement): boolean => {
  const format = metaContent(head, 'reactive-md-html-format');
  return format !== undefined && ENGINE_FORMAT.test(format.trim())
    && metaContent(head, 'reactive-md-output')?.trim().toLowerCase() === 'static';
};
const hasContentSecurityPolicy = (head: PElement): boolean =>
  head.childNodes.some((node) => isElement(node) && node.tagName === 'meta'
    && attribute(node, 'http-equiv')?.trim().toLowerCase() === 'content-security-policy');
const isInertSandbox = (frame: PElement): boolean => {
  const sandbox = attribute(frame, 'sandbox');
  return sandbox !== undefined && !/\ballow-(?:same-origin|scripts)\b/i.test(sandbox);
};
const parseParts = (html: string) => {
  const doc = parse(html, { scriptingEnabled: false });
  const root = firstElement(doc, 'html');
  return { doc, head: root && firstElement(root, 'head'), body: root && firstElement(root, 'body') };
};

function nativeFrame(body: PElement): string | undefined {
  const root = body.childNodes.find((node): node is PElement => isElement(node) && hasClass(node, EXPORT_ROOT_CLASS));
  const wrapper = root && onlyElement(root);
  const frame = wrapper && hasClass(wrapper, NATIVE_WRAPPER_CLASS) ? onlyElement(wrapper) : null;
  return frame && frame.tagName === 'iframe' && hasClass(frame, NATIVE_FRAME_CLASS) && isInertSandbox(frame)
    ? attribute(frame, 'srcdoc')
    : undefined;
}

function hasRemoteCandidate(value: string): boolean {
  return value.split(/[\s,]+/).some((candidate) => {
    const url = candidate.trim();
    if (url === '' || url.startsWith('#')) return false;
    if (url.startsWith('//')) return true;
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1].toLowerCase();
    return scheme !== undefined && scheme !== 'data' && scheme !== 'about';
  });
}

/** Remove elements and attributes that could execute or fetch outside a sandbox. */
function scrub(nodes: PChild[]): PChild[] {
  const kept: PChild[] = [];
  for (const node of nodes) {
    if (!isElement(node)) { kept.push(node); continue; }
    const tag = node.tagName.toLowerCase();
    if (FORBIDDEN_ELEMENTS.has(tag) || (tag === 'meta' && attribute(node, 'http-equiv') !== undefined)) continue;
    node.attrs = node.attrs.filter(({ name, value }) => {
      const lower = name.toLowerCase();
      return !lower.startsWith('on') && (!FETCHING_ATTRIBUTES.has(lower) || !hasRemoteCandidate(value));
    });
    if (tag === 'template') {
      const content = templateContent(node);
      content.childNodes = scrub(content.childNodes);
    }
    node.childNodes = scrub(node.childNodes);
    kept.push(node);
  }
  return kept;
}

function printableFrame(frame: PElement, depth: number): PChild[] {
  const srcdoc = attribute(frame, 'srcdoc');
  if (srcdoc && isInertSandbox(frame) && depth < 5) {
    const { head, body } = parseParts(srcdoc);
    if (head && body && hasContentSecurityPolicy(head)) return printableFragment(body.childNodes, depth + 1);
  }
  const title = attribute(frame, 'title');
  return title ? [{ nodeName: '#text', value: title, parentNode: null }] : [];
}

/** Promote only inert HTML, plain text and inline raster images out of frames. */
function printableFragment(nodes: readonly PChild[], depth: number): PChild[] {
  const result: PChild[] = [];
  for (const node of nodes) {
    if (isText(node)) { result.push(node); continue; }
    if (!isElement(node) || node.namespaceURI !== HTML_NS) continue;
    if (node.tagName === 'iframe') {
      const block = defaultTreeAdapter.createElement('div', node.namespaceURI, []);
      for (const child of printableFrame(node, depth)) defaultTreeAdapter.appendChild(block, child);
      result.push(block);
      continue;
    }
    if (FORBIDDEN_ELEMENTS.has(node.tagName) || node.tagName === 'style' || node.tagName === 'template') continue;
    const children = printableFragment(node.childNodes, depth);
    if (!PRINT_FRAGMENT_TAGS.has(node.tagName)) { result.push(...children); continue; }
    node.attrs = node.attrs.filter(({ name, value, namespace }) => !namespace && (
      PRINT_FRAGMENT_ATTRIBUTES.has(name) || (node.tagName === 'img' && name === 'src' && INLINE_IMAGE.test(value))
    ));
    node.childNodes = children;
    result.push(node);
  }
  return result;
}

function expandExtendedPrintFrames(root: PParent): boolean {
  let changed = false;
  for (const child of root.childNodes) {
    if (!isElement(child)) continue;
    if (attribute(child, 'data-extended-html') !== 'sandbox') {
      changed = expandExtendedPrintFrames(child) || changed;
      continue;
    }
    const frame = onlyElement(child);
    if (frame && frame.tagName === 'iframe' && hasClass(frame, FRAGMENT_FRAME_CLASS)) {
      child.childNodes = printableFrame(frame, 0);
      changed = true;
    }
  }
  return changed;
}

const isPrintDiagnosticElement = (element: PElement): boolean =>
  classTokens(element).some((token) => PRINT_DIAGNOSTIC_CLASSES.has(token))
  || (hasClass(element, 'local-inactive') && hasClass(element, 'md-document'))
  || PRINT_DIAGNOSTIC_ATTRIBUTES.some((name) => attribute(element, name) !== undefined);

function stripPrintDiagnostics(parent: PParent): number {
  let removed = 0;
  const kept: PChild[] = [];
  for (const node of parent.childNodes) {
    if (isElement(node)) {
      if (isPrintDiagnosticElement(node)) { removed += 1; continue; }
      if (node.tagName === 'template') removed += stripPrintDiagnostics(templateContent(node));
      removed += stripPrintDiagnostics(node);
    }
    kept.push(node);
  }
  if (removed > 0) parent.childNodes = kept;
  return removed;
}

/**
 * Promote a static native document out of its preview frame so Chromium can
 * paginate it, and remove engine diagnostic/status chrome for printing.
 */
export function prepareLocalPrintHtml(html: string): string {
  const hasNativeFrame = html.includes(NATIVE_WRAPPER_CLASS) && html.includes(NATIVE_FRAME_CLASS);
  const hasFragmentFrame = html.includes(FRAGMENT_FRAME_CLASS);
  if (!hasNativeFrame && !hasFragmentFrame && !PRINT_DIAGNOSTIC_HINT.test(html)) return html;

  const { doc: parsed, head, body } = parseParts(html);
  if (hasNativeFrame && head && body && isStaticEngineShell(head)) {
    const markup = nativeFrame(body);
    if (markup && ENGINE_DOCTYPE.test(markup)) {
      const native = parseParts(markup);
      if (native.head && native.body && hasContentSecurityPolicy(native.head)) {
        const policy = defaultTreeAdapter.createElement('meta', head.namespaceURI, [
          { name: 'http-equiv', value: 'Content-Security-Policy' },
          { name: 'content', value: PRINT_CSP },
        ]);
        const styles = head.childNodes.filter((n) => isElement(n) && n.tagName === 'style');
        const nativeStyles = native.head.childNodes.filter((n) => isElement(n) && n.tagName === 'style');
        const metadata = head.childNodes.filter((n) => isElement(n)
          && (n.tagName === 'meta' || n.tagName === 'title')
          && attribute(n, 'http-equiv')?.toLowerCase() !== 'refresh');
        native.head.childNodes = [policy, ...metadata, ...styles, ...scrub(nativeStyles)];
        native.body.childNodes = scrub(native.body.childNodes);
        stripPrintDiagnostics(native.body);
        return serialize(native.doc, { scriptingEnabled: false });
      }
    }
  }

  let changed = stripPrintDiagnostics(parsed) > 0;
  const root = body?.childNodes.find((n): n is PElement => isElement(n) && hasClass(n, EXPORT_ROOT_CLASS));
  if ((hasNativeFrame || hasFragmentFrame) && head && body && isStaticEngineShell(head) && root) {
    changed = expandExtendedPrintFrames(root) || changed;
  }
  return changed ? serialize(parsed, { scriptingEnabled: false }) : html;
}

/**
 * Wait for fonts and images before printing; self-contained for `page.evaluate`.
 */
export async function waitForLocalPrintImages(target?: Document | void): Promise<readonly string[]> {
  const controlText = /[\u0000-\u001f\u007f-\u009f]/g;
  const label = (image: { readonly alt?: unknown }, index: number): string => {
    const raw = typeof image.alt === 'string' ? image.alt.replace(controlText, ' ').trim() : '';
    const clean = !raw || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//') ? '' : raw;
    const text = clean || `#${index + 1}`;
    return text.length > 120 ? `${text.slice(0, 117)}...` : text;
  };
  const doc = target ?? (typeof document === 'undefined' ? undefined : document);
  if (!doc) return [];
  const images = Array.from(doc.images ?? []);
  for (const image of images) { try { image.loading = 'eager'; } catch { /* ignore */ } }
  if (typeof doc.fonts?.ready?.then === 'function') { try { await doc.fonts.ready; } catch { /* ignore */ } }
  const decoded = await Promise.all(images.map(async (image) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        image.decode(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('image decode timed out')), 15_000); }),
      ]);
      return true;
    } catch { return false; } finally { if (timer !== undefined) clearTimeout(timer); }
  }));
  return images.flatMap((image, index) => (decoded[index] ? [] : [label(image, index)]));
}
