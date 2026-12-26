import type { PlotMath } from './local/evaluation/math/plot-service';

type MathService = Omit<typeof import('./plugins/math').math, 'plotMath'> & { readonly plotMath?: PlotMath };

export interface RhemletViewServices {
  readonly math?: MathService;
  readonly html?: typeof import('./plugins/html').html;
  readonly highlight?: typeof import('./plugins/highlight').highlight;
}

export interface EngineServices extends RhemletViewServices {
  readonly gfm?: typeof import('./plugins/gfm').gfm;
  readonly planner?: typeof import('./plugins/planner').planner;
  readonly 'compiler-v3'?: typeof import('./plugins/compiler-v3').compilerV3;
}

export type RhemletEnginePlugin = NonNullable<EngineServices[keyof EngineServices]>;

const methods = {
  math: ['inspect', 'render', 'literal'],
  html: ['inspect', 'fragment', 'document', 'frame', 'sandbox'],
  highlight: ['code'],
  gfm: ['syntax'],
  planner: ['scan'],
  'compiler-v3': ['createSession'],
} as const;

export function installEnginePlugins(
  plugins: readonly RhemletEnginePlugin[],
  { allowViewOnly = true }: { readonly allowViewOnly?: boolean } = {},
): EngineServices {
  const installed: EngineServices = {};
  for (const plugin of plugins) {
    const name = plugin.engine;
    const plot = name === 'math' ? plugin.plotMath : undefined;
    if ((plot !== undefined && (!plot || [plot.kind, plot.compile, plot.gridSize].some(method => typeof method !== 'function')))
      || !Object.hasOwn(methods, name) || methods[name].some(key => typeof Reflect.get(plugin, key) !== 'function')
      || (name === 'html' && !plugin.parser)) {
      throw new TypeError('Invalid Rhemlet engine plugin: ' + name);
    }
    if (!allowViewOnly && name === 'highlight') {
      throw new TypeError('View-only Rhemlet engine plugin is not supported here: ' + name);
    }
    if (Object.hasOwn(installed, name)) throw new TypeError('Duplicate Rhemlet engine plugin: ' + name);
    const value = Object.freeze({
      ...plugin,
      ...(plot && { plotMath: Object.freeze({ kind: plot.kind, compile: plot.compile, gridSize: plot.gridSize }) }),
    });
    Object.defineProperty(installed, name, { value, enumerable: true });
  }
  return Object.freeze(installed);
}
