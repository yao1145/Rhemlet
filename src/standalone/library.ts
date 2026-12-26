/** Host-bundled standalone entry. No automatic mount or implicit registration. */
export { mount, mountAll, isRhemletMounted, RHEMLET_MOUNTED_ATTRIBUTE } from './session';
export type { RhemletMountOptions, RhemletHandle } from './session';
export { parseMountPayload } from './payload';
export { RhemletMountError } from './diagnostics';
export { RHEMLET_DIAGNOSTICS_EVENT, RHEMLET_STATE_CHANGE_EVENT } from './events';
