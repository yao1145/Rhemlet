import { createElement } from 'react';
import { compileLocal, createLocalRuntime } from '@rhemlet/engine';
import { LocalDocumentView } from '@rhemlet/engine/react';
import { options, source } from '../quote.mjs';

export const identifierPrefix = 'quote-';

export function createQuote() {
  const result = compileLocal(source, options);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  const runtime = createLocalRuntime(result.document);
  return { runtime, view: createElement(LocalDocumentView, { document: result.document, runtime }) };
}
