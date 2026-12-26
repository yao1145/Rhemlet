import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { createRhemlet } from '@rhemlet/engine/lite';
import { mountAll } from '@rhemlet/engine/lite/standalone';
import { gfm } from '@rhemlet/engine/plugins/gfm';
import slider from '@rhemlet/engine/plugins/standard/component/slider';

const host = createRhemlet({ plugins: [gfm, slider] });
const [handle] = mountAll(document.getElementById('offline-root'), host);
if (!handle) throw new Error('Standalone did not mount');
const thread = new Worker('/worker.js', { type: 'module' });
thread.onerror = event => { throw new Error(event.message); };
thread.onmessage = ({ data }) => {
  if (!data.ok || !data.result?.ok) throw new Error(JSON.stringify(data));
  const { document: compiled } = data.result;
  const runtime = host.createRuntime(compiled);
  const root = createRoot(document.getElementById('worker-view'));
  root.render(createElement(host.DocumentView, { document: compiled, runtime }));
  document.body.dataset.backend = data.incremental.backend;
  window.addEventListener('pagehide', () => { root.unmount(); runtime.dispose(); handle.unmount(); thread.terminate(); }, { once: true });
};
const payload = JSON.parse(document.querySelector('[data-rhemlet-auto]').textContent);
thread.postMessage({ id: 1, source: payload.source, options: host.compileOptions });
