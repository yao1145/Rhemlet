import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { compileLocal, createLocalRuntime, updateLocalRuntime, notifyLocalRuntime,
  planLocalStateRetention, applyLocalStateRetention } from '../src/local';
import { LocalDocumentView } from '../src/react/rendering/document/LocalDocumentView';
import { createReactHost } from '../src/react/package';
import * as preview from '../src/react/worker-render';

it('preserves Standard method identity and renders an existing Worker-shaped document', () => {
  expect(preview.LocalDocumentView).toBe(LocalDocumentView);
  expect(preview.createReactHost).toBe(createReactHost);
  expect(preview.createLocalRuntime).toBe(createLocalRuntime);
  expect(preview.updateLocalRuntime).toBe(updateLocalRuntime);
  expect(preview.notifyLocalRuntime).toBe(notifyLocalRuntime);
  expect(preview.planLocalStateRetention).toBe(planLocalStateRetention);
  expect(preview.applyLocalStateRetention).toBe(applyLocalStateRetention);
  const result = compileLocal('# Worker heading\n\nA **visible** paragraph and $x^2$.');
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture did not compile');
  const doc = structuredClone(result.document);
  const runtime = preview.createLocalRuntime(doc);
  const markup = renderToStaticMarkup(<preview.LocalDocumentView document={doc} runtime={runtime} />);
  expect(markup).toBe(renderToStaticMarkup(<LocalDocumentView document={doc} runtime={runtime} />));
  expect(markup).toContain('Worker heading');
  expect(markup).toContain('visible');
});
