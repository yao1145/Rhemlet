import '../styles.css';
import '../print.css';
import './standalone.css';

export { RHEMLET_MOUNTED_ATTRIBUTE, isRhemletMounted, mount, mountAll } from './session';
export type { RhemletHandle, RhemletMountOptions } from './session';
export { RHEMLET_DOC_TAG, RhemletDocElement, defineRhemletDoc } from './element';
export { parseMountPayload } from './payload';
export type { MountPayloadParseResult } from './payload';
export { prepareStandaloneDocument } from './prepare';
export type { PreparedStandaloneDocument } from './prepare';
export { diagnosticsFromError, RhemletMountError } from './diagnostics';
export { RHEMLET_DIAGNOSTICS_EVENT, RHEMLET_STATE_CHANGE_EVENT } from './events';
export {
  RHEMLET_STANDALONE_GENERATOR,
  RHEMLET_STANDALONE_VERSION,
} from './version';

import { mountAll } from './session';

let autoRunScheduled = false;

/**
 * The shareable HTML export places an `application/rhemlet+json` payload
 * script before the bundled runtime. Scan exactly once; a later manual
 * `mountAll()` call still skips already mounted targets.
 */
function scheduleAutoMount(): void {
  if (autoRunScheduled || typeof document === 'undefined') return;
  autoRunScheduled = true;
  const run = (): void => {
    try {
      mountAll(document);
    } catch (error) {
      if (typeof console !== 'undefined' && typeof console.error === 'function') {
        console.error('Rhemlet: automatic mounting failed.', error);
      }
    }
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', run, { once: true });
  } else {
    queueMicrotask(run);
  }
}

scheduleAutoMount();
