declare const __RMD_V3_INTEGRITY__: string;

/** Only fetch host-selected assets. A mismatched or unavailable build selects JS. */
export async function loadCompilerV3Module(
  url: URL | string, signal?: AbortSignal,
): Promise<WebAssembly.Module | null> {
  try {
    const response = await fetch(url, { integrity: __RMD_V3_INTEGRITY__, signal });
    if (!response.ok) return null;
    const type = response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase();
    if (type === 'application/wasm' && typeof WebAssembly.compileStreaming === 'function') {
      return await WebAssembly.compileStreaming(response);
    }
    return await WebAssembly.compile(await response.arrayBuffer());
  } catch {
    return null;
  }
}
