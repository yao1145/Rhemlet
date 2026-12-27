import { gzipSync } from 'fflate/browser';
import { gzipDecoderSource } from './gunzip-fallback.generated';
import inflateLicense from '../../node_modules/fflate/LICENSE?raw';

// A plain inline script is preferable for small custom bundles. Large offline
// bundles are compressed deterministically; the document and styles stay readable
// before either the native inflater or the portable JavaScript fallback runs.
const MIN_RUNTIME_BYTES = 64 * 1024;

const toBase64 = (bytes: Uint8Array): string => {
  // Chunks divisible by three can be encoded separately without interior padding.
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x6000) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 0x6000))));
  }
  return parts.join('');
};

// The isolated, tree-shaken gunzip-only fallback runs
// only when the browser has no native decompressor or native decompression fails.
// No eval, network fetch, blob script, or additional CSP permission is needed.
const BOOTSTRAP = `(()=>{const block=document.currentScript.previousElementSibling;const fail=error=>{const message=document.createElement('p');message.setAttribute('role','status');message.textContent=document.documentElement.lang.startsWith('zh')?'交互运行时无法解压；静态文档仍可阅读。':'The interactive runtime could not be unpacked. The static document is still available.';document.body.append(message);console.error('Rhemlet: unable to unpack the offline runtime.',error)};const inflate=bytes=>{\n/*! ${inflateLicense.trim().replace(/\*\//g, '* /')} */\n${gzipDecoderSource}\nreturn RhemletGunzip(bytes)};const start=async()=>{const bytes=Uint8Array.from(atob(block.textContent),c=>c.charCodeAt(0));let scriptBytes;if(typeof DecompressionStream==='function'){try{scriptBytes=new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer())}catch{scriptBytes=inflate(bytes)}}else scriptBytes=inflate(bytes);const script=document.createElement('script');script.textContent=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(scriptBytes);document.body.append(script)};void start().catch(fail)})();`;

/** Return compressed, inert script data and an inline loader if smaller than the original. */
export function compressStandaloneRuntime(script: string, escapeScript: (value: string) => string): string | undefined {
  if (script.length < MIN_RUNTIME_BYTES) return undefined;
  const bytes = new TextEncoder().encode(script);
  // Preserve non-UTF-8-representable JavaScript source rather than replacing it.
  if (new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) !== script) return undefined;
  const packed = toBase64(gzipSync(bytes, { level: 6, mtime: 0 }));
  const result = `<script type="application/rhemlet+gzip" data-rhemlet-runtime>${packed}</script>\n<script>${escapeScript(BOOTSTRAP)}</script>`;
  return result.length < script.length ? result : undefined;
}
