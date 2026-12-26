/** Version of the standalone browser runtime bundle. */
export const RHEMLET_STANDALONE_VERSION = '0.4.0' as const;

/** Generator recorded in state files produced by the standalone runtime. */
export const RHEMLET_STANDALONE_GENERATOR = Object.freeze({
  name: 'rhemlet-standalone',
  version: RHEMLET_STANDALONE_VERSION,
});
