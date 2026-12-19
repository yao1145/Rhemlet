import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDefaultLocalConfig, localComponentConfigKey } from '../src/assemblies/default-config';
import { compileLocal, createLocalCompileSession, type CompilerReport } from '../src/local';
import * as oneShot from '../src/compiler/frontends/wasm/one-shot';
import * as sdk from '../src/compiler/frontends/wasm/sdk-one-shot';

declare const __RMD_DEFAULT_COMPONENT_KEY__: string | undefined;

const control = '<slider label="Volume" bind="n" initial="2">';
const planned = Array.from({ length: 160 }, (_, i) =>
  '<slider label="Control" bind="n' + i + '" initial="2">\n\nValue {{ n' + i + ' + 1 }}').join('\n\n');

afterEach(() => { vi.restoreAllMocks(); });

describe('synchronous one-shot frontend', () => {
  it('shares flat projections with the cold compiler and keeps public snapshots independent', () => {
    const project = vi.spyOn(sdk, 'compileSdkOneShot');
    for (const text of ['# Plain\n\nText', planned, control + '\n\n{{ missing }}']) {
      project.mockClear();
      const reports: CompilerReport[] = [];
      const result = compileLocal(text, undefined, { onBackend: report => reports.push(report) });
      expect(project).toHaveBeenCalledTimes(1);
      expect(project.mock.results[0].value).toBeDefined();
      expect(reports).toEqual([{ backend: 'v3', route: 'rust-blocks' }]);
      const js = compileLocal(text, undefined, { backend: 'v2' });
      expect(result).toStrictEqual(js);
      const cached = compileLocal(text);
      expect(cached).toStrictEqual(js);
      if (cached.ok) cached.document.nodes.length = 0;
      cached.diagnostics.length = 0;
      expect(compileLocal(text)).toStrictEqual(js);
    }
  });

  it('keeps configured, observed, streaming, session and JS calls out of the default specialization', () => {
    const project = vi.spyOn(sdk, 'compileSdkOneShot');
    const traces: string[] = [];
    const observed = compileLocal(control, { observer: { onTrace: event => { traces.push(event.type); } } });
    expect(observed.ok).toBe(true);
    expect(traces).toEqual(['compile-start', 'compile-end']);
    for (const options of [{ strict: false }, { limits: { maxSyntaxNodes: 1 } },
      { sourcePhase: 'streaming' as const }, { markdownBreaks: true }]) {
      const text = control + '\n\n{{ missing }}';
      expect(compileLocal(text, options)).toStrictEqual(compileLocal(text, options, { backend: 'v2' }));
    }
    const session = createLocalCompileSession();
    try {
      expect(session.compile(control).ok).toBe(true);
      expect(session.compile(control + '!').ok).toBe(true);
    } finally {
      session.dispose();
    }
    expect(compileLocal(control, undefined, { backend: 'v2' }).ok).toBe(true);
    expect(project).not.toHaveBeenCalled();
  });

  it('activates the direct compiler with the build-time component key and matches V2', () => {
    const liveKey = getDefaultLocalConfig().key;
    expect(typeof __RMD_DEFAULT_COMPONENT_KEY__).toBe('string');
    expect(__RMD_DEFAULT_COMPONENT_KEY__).toBe(liveKey);
    expect(localComponentConfigKey()).toBe(liveKey);

    const publish = vi.spyOn(oneShot, 'publishOneShot');
    const sample = [
      '<panel title="Inputs">',
      '<slider bind="rate" label="Rate" initial="2" min="0" max="8">',
      '<input label="Place" bind="place" initial="Vienna">',
      '<toggle label="Enabled" initial="true" bind="enabled">',
      '<badge tone="success">Done</badge>',
      '</panel>',
      '',
      'Reading: {{ rate + 1 }}',
    ].join('\n\n');
    const actual = compileLocal(sample);
    const expected = compileLocal(sample, undefined, { backend: 'v2' });
    expect(publish).toHaveBeenCalledTimes(1);
    const product = publish.mock.results[0].value;
    expect(product).toBeDefined();
    expect(product?.strategy).toBe('direct');
    expect(product?.result.ok).toBe(true);
    expect(product?.result).toStrictEqual(expected);
    expect(actual).toStrictEqual(expected);
  });
});
