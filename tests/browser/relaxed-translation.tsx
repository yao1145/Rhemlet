import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { compileLocal, createLocalRuntime } from '../../src/local';
import { notifyLocalRuntime, updateLocalRuntime } from '../../src/local/runtime/runtime';
import type { Diagnostic, LocalCompileResult } from '../../src/local/types';
import { applySharedLocalResultPatch, encodeLocalResultPatch } from '../../src/compiler/transport/compile-patch';
import { LocalDocumentView } from '../../src/react/rendering/document/LocalDocumentView';

/** Exercise a real Worker-style translated patch and the recovery-enabled React reader. */
export async function checkRelaxedTranslation() {
  const paragraphs = Array.from({ length: 40 }, (_, i) => `Paragraph ${i}: [link](/article-${i}).`);
  const expression = '{{ 1 / 0 }}';
  const suffix = [...paragraphs, expression].join('\n\n');
  const source = `Opening.\n\n${suffix}`;
  const edited = `An edited opening\nwith another line.\n\n${suffix}`;
  const compile = (value: string) => {
    const result = compileLocal(value, { strict: false });
    if (!result.ok) throw new Error('Expected a compilable source');
    return result;
  };
  const current = compile(source), next = compile(edited);
  const patch = encodeLocalResultPatch(current, next);
  const shared = patch && applySharedLocalResultPatch(current, structuredClone(patch));
  if (!shared?.ok) throw new Error('Expected a translated patch');
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host), runtime = createLocalRuntime(current.document);
  let requests = 0, issues: Diagnostic[] = [], navigation = -1;
  const policy = () => { ++requests; return true; };
  const diagnostics = (items: Diagnostic[]) => { issues = items; };
  const navigate = (target: { range: { start: number } }) => { navigation = target.range.start; };
  const show = (result: Extract<LocalCompileResult, { ok: true }>) => flushSync(() => root.render(
    <LocalDocumentView runtime={runtime} document={result.document} recoverRenderErrors urlPolicy={policy}
      onDiagnostics={diagnostics} onSourceNavigate={navigate} />,
  ));
  const settled = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  try {
    show(current);
    await settled();
    const coldChecks = requests;
    requests = 0;
    updateLocalRuntime(runtime, shared.document, { notify: false });
    show(shared);
    notifyLocalRuntime(runtime);
    await settled();
    const last = host.querySelectorAll<HTMLElement>('article p')[paragraphs.length];
    last.click();
    const error = issues.find(item => item.code === 'local.runtime.render');
    return {
      coldChecks, editChecks: requests, count: paragraphs.length,
      allLinksPresent: host.querySelectorAll('article a').length === paragraphs.length,
      navigationMatches: navigation === edited.indexOf(paragraphs.at(-1)!),
      fallbackMatches: host.querySelector('[data-local-fallback]')?.textContent === expression,
      diagnosticMatches: error?.range.start === edited.indexOf(expression)
        && error?.range.end === edited.length && error?.line === edited.split('\n').length && error?.column === 1,
    };
  } finally { flushSync(() => root.unmount()); runtime.dispose(); host.remove(); }
}
