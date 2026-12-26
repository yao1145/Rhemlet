import path from 'node:path';

/** Stable, forward-slash path used in diagnostics. */
export function displayPath(filePath) {
  const absolute = path.resolve(filePath);
  const relative = path.relative(process.cwd(), absolute);
  return (relative === '' ? path.basename(absolute) : relative).split(path.sep).join('/');
}

/** Escape terminal control characters so messages stay on one printable line. */
export const escapeControlChars = (value) =>
  String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

const diagnosticLine = (value) => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : 1;
};
const diagnosticSeverity = (value) => (value === 'warning' ? 'warning' : 'error');
const diagnosticText = (value) => String(value ?? '').replace(/\s*\r?\n\s*/g, ' ').trim();

/** JSON-safe, deterministic diagnostic record for `lint --json`. */
export const diagnosticToJson = (diagnostic) => ({
  severity: diagnosticSeverity(diagnostic?.severity),
  code: diagnosticText(diagnostic?.code),
  message: diagnosticText(diagnostic?.message),
  line: diagnosticLine(diagnostic?.line),
  column: diagnosticLine(diagnostic?.column),
});

/** `relative-path:line:column severity code message` */
export const formatDiagnostic = (file, diagnostic) =>
  `${file}:${diagnosticLine(diagnostic?.line)}:${diagnosticLine(diagnostic?.column)} `
  + `${diagnosticSeverity(diagnostic?.severity)} ${diagnosticText(diagnostic?.code)} ${diagnosticText(diagnostic?.message)}`;

/** Code-unit comparison; avoids locale-dependent report ordering. */
export const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Sort by source position, then code/message, independent of compiler order. */
export const compareDiagnostics = (a, b) =>
  diagnosticLine(a?.line) - diagnosticLine(b?.line)
  || diagnosticLine(a?.column) - diagnosticLine(b?.column)
  || compareText(diagnosticText(a?.code), diagnosticText(b?.code))
  || compareText(diagnosticText(a?.message), diagnosticText(b?.message));

const TITLE_TEXT_NODES = new Set(['text', 'inlineCode', 'code', 'inlineMath', 'math', 'html', 'fallback']);
const SKIPPED_TITLE_NODES = new Set(['interpolation', 'comment', 'definition']);

function collectHeadingText(node, parts) {
  if (!node || typeof node !== 'object') return;
  if (TITLE_TEXT_NODES.has(node.type)) {
    if (typeof node.value === 'string') parts.push(node.value);
  } else if (node.type === 'image') {
    if (typeof node.alt === 'string') parts.push(node.alt);
  } else if (node.type === 'break') {
    parts.push(' ');
  } else if (!SKIPPED_TITLE_NODES.has(node.type) && Array.isArray(node.children)) {
    for (const child of node.children) collectHeadingText(child, parts);
  }
}

/** First heading in document order, pre-order, including nested blocks. */
export function findFirstHeading(nodes) {
  if (!Array.isArray(nodes)) return null;
  for (const node of nodes) {
    if (node?.type === 'heading') return node;
    const nested = findFirstHeading(node?.children);
    if (nested) return nested;
  }
  return null;
}

/** Convert the first heading to plain text, or return `fallback`. */
export function extractDocumentTitle(document, fallback) {
  const heading = findFirstHeading(document?.nodes);
  if (!heading) return fallback;
  const parts = [];
  collectHeadingText(heading, parts);
  return parts.join('').replace(/\s+/g, ' ').trim() || fallback;
}
