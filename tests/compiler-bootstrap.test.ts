import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nativeDecoder = Object.getOwnPropertyDescriptor(Uint8Array, 'fromBase64');

function useTypedDecoder(value?: (base64: string) => Uint8Array) {
  Object.defineProperty(Uint8Array, 'fromBase64', { configurable: true, value });
}

const output = () => import('../src/local/compilation/backend');

afterEach(() => {
  if (nativeDecoder) Object.defineProperty(Uint8Array, 'fromBase64', nativeDecoder);
  else Reflect.deleteProperty(Uint8Array, 'fromBase64');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('embedded Wasm bootstrap', () => {
  it('uses the native typed-array decoder when available', async () => {
    const { compilerModule } = await output();
    const decode = vi.fn((text: string) => Uint8Array.from(Buffer.from(text, 'base64')));
    useTypedDecoder(decode);
    expect(compilerModule({ backend: 'v2' })).toBeNull();
    expect(decode).not.toHaveBeenCalled();
    const module = compilerModule();
    expect(module).toBeInstanceOf(WebAssembly.Module);
    expect(compilerModule()).toBe(module);
    expect(decode).toHaveBeenCalledTimes(1);
  });

  it('uses Node Buffer when the typed-array decoder is absent', async () => {
    const { compilerModule } = await output();
    useTypedDecoder();
    const atob = vi.spyOn(globalThis, 'atob').mockImplementation(() => { throw new Error('Unexpected text decode'); });
    expect(compilerModule()).toBeInstanceOf(WebAssembly.Module);
    expect(atob).not.toHaveBeenCalled();
  });

  it('keeps the atob route for hosts without either native decoder', async () => {
    const { compilerModule } = await output();
    useTypedDecoder();
    const atob = vi.spyOn(globalThis, 'atob');
    vi.stubGlobal('Buffer', undefined);
    expect(compilerModule()).toBeInstanceOf(WebAssembly.Module);
    expect(atob).toHaveBeenCalledTimes(1);
  });
});
