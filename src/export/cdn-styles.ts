import { sha256Utf16 } from '../contracts/sha256-utf16';

export const KATEX_CDN = {
  url: 'https://cdn.jsdelivr.net/npm/katex@0.19.1/dist/katex.min.css',
  integrity: 'sha384-WwGtaC6ywCHxA5cstpj/3+xIZvTez8dq2IcBQaXRkenHZ7FVVq1ZROtURwfbtTlG',
  fonts: 'https://cdn.jsdelivr.net/npm/katex@0.19.1/dist/fonts/',
} as const;

// These immutable published files were verified against the release. An unshipped
// style change, custom host styles or a version drift must stay inline until reviewed.
export const CORE_STYLE_CDN = [
  { url: 'https://cdn.jsdelivr.net/npm/@rhemlet/engine@0.12.2/dist-library/rhemlet-core.css',
    integrity: 'sha384-BtnO2xPD7GR3d9felUaWh6KTPMTwT54ZheWK279MGBr+8Ei/hsUrYZuMHB95YeW9' },
  { url: 'https://cdn.jsdelivr.net/npm/@rhemlet/engine@0.12.2/dist-library/rhemlet-print.css',
    integrity: 'sha384-89wnsae22nw6z4FR9DgKgq80xVmj8dnJNssYeuOgKMZKM+cxEscnkOx9N7BXpsPZ' },
] as const;
let previous = '';
export function hasPublishedCoreStyles(css: string) {
  if (css.length !== 256910) return false;
  if (previous === css) return true;
  if (sha256Utf16(css) !== 'sha256:3418e3f1eb930ecfbe45a6e61cc8d1b9e196c6e77c20ca7a023c28f832e202de') return false;
  previous = css;
  return true;
}

export type ExportStylesheet = { readonly url: string; readonly integrity: string };
