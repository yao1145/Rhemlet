declare module 'virtual:rhemlet/host' {
  /** Host-owned metadata exports; never sent to the compiler or Worker. */
  /** Manual mode only: the explicit `extensions` module namespace. */
  export const extensions: Readonly<Record<string, unknown>>;
  export const host: import('@rhemlet/engine/react').LocalReactHost;
  export const config: typeof host.config;
  export const reactConfig: typeof host.reactConfig;
  export const resources: typeof host.resources;
  export const css: string;
  export const notices: typeof host.notices;
  /**
   * Directory mode snapshot facts. Undefined in manual mode. The export is
   * refreshed in place after a theme stylesheet update.
   */
  export const discovery: {
    readonly files: readonly string[];
    readonly directories: readonly string[];
    readonly themes: readonly {
      readonly file: string;
      readonly id: string;
      readonly name: string;
    }[];
    readonly plugins: readonly {
      readonly file: string;
      readonly resources: readonly string[];
    }[];
    readonly assets: readonly import('@rhemlet/engine/build').LocalBuildAsset[];
  } | undefined;
}
declare module 'virtual:rhemlet/prepared-host' {
  export { host, config, reactConfig, resources, css, notices, discovery, extensions } from 'virtual:rhemlet/host';
}
declare module 'virtual:rhemlet/bundle' {
  const bundle: import('@rhemlet/engine/build').LocalStandaloneBuild | {
    readonly error: string;
    readonly diagnostics: readonly import('@rhemlet/engine').Diagnostic[];
  };
  export default bundle;
}
/**
 * Minimal base preset with the same discovered packages, preset identities,
 * dependencies, order and resources as `virtual:rhemlet/host`. Available
 * when the adapter is created with `rhemlet({ includeMinimal: true })`.
 */
declare module 'virtual:rhemlet-minimal-host' {
  export const extensions: Readonly<Record<string, unknown>>;
  export const host: import('@rhemlet/engine/react').LocalReactHost;
  export const config: typeof host.config;
  export const reactConfig: typeof host.reactConfig;
  export const resources: typeof host.resources;
  export const css: string;
  export const notices: typeof host.notices;
  export const discovery: import('virtual:rhemlet/host').discovery;
}
declare module 'virtual:rhemlet-minimal-bundle' {
  const bundle: import('virtual:rhemlet/bundle').default;
  export default bundle;
}
