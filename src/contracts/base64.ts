export function decodeBase64(source: string): Uint8Array<ArrayBuffer> {
  const bytes = Uint8Array as typeof Uint8Array & { fromBase64?: (input: string) => Uint8Array<ArrayBuffer> };
  if (typeof bytes.fromBase64 === 'function') return bytes.fromBase64(source);
  // Node 22 predates Uint8Array.fromBase64. Buffer is a Uint8Array, so the
  // native decoder avoids an intermediate string and per-byte JavaScript.
  const host = globalThis as typeof globalThis & {
    Buffer?: { from(input: string, encoding: 'base64'): Uint8Array<ArrayBuffer>; isBuffer(value: unknown): boolean };
  };
  if (typeof host.Buffer?.from === 'function' && typeof host.Buffer?.isBuffer === 'function') {
    return host.Buffer.from(source, 'base64');
  }
  const binary = atob(source);
  const decoded = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) decoded[i] = binary.charCodeAt(i);
  return decoded;
}
