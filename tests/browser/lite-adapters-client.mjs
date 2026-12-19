import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { createRMD } from 'reactive-md/lite';
import { mountAll } from 'reactive-md/lite/standalone';
import { gfm } from 'reactive-md/plugins/gfm';
import slider from 'reactive-md/plugins/standard/component/slider';

const host = createRMD({ plugins: [gfm, slider] });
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
const payload = JSON.parse(document.querySelector('[data-reactive-md-auto]').textContent);
thread.postMessage({ id: 1, source: payload.source, options: host.compileOptions });
