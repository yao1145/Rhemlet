export interface RMDViewServices {
  readonly math?: typeof import('./plugins/math').math;
  readonly html?: typeof import('./plugins/html').html;
  readonly highlight?: typeof import('./plugins/highlight').highlight;
}

export interface EngineServices extends RMDViewServices {
  readonly gfm?: typeof import('./plugins/gfm').gfm;
  readonly planner?: typeof import('./plugins/planner').planner;
  readonly 'compiler-v3'?: typeof import('./plugins/compiler-v3').compilerV3;
}

export type RMDEnginePlugin = NonNullable<EngineServices[keyof EngineServices]>;

const methods = {
  math: ['inspect', 'render', 'literal'],
  html: ['inspect', 'fragment', 'document', 'frame', 'sandbox'],
  highlight: ['code'],
  gfm: ['syntax'],
  planner: ['scan'],
  'compiler-v3': ['createSession'],
} as const;

export function installEnginePlugins(plugins: readonly RMDEnginePlugin[]): EngineServices {
  const installed: EngineServices = {};
  for (const plugin of plugins) {
    const name = plugin.engine;
    if (!Object.hasOwn(methods, name) || methods[name].some(key => typeof Reflect.get(plugin, key) !== 'function')
      || (name === 'html' && !plugin.parser)) {
      throw new TypeError('Invalid RMD engine plugin: ' + name);
    }
    if (Object.hasOwn(installed, name)) throw new TypeError('Duplicate RMD engine plugin: ' + name);
    Object.defineProperty(installed, name, { value: Object.freeze({ ...plugin }), enumerable: true });
  }
  return Object.freeze(installed);
}
