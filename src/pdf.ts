import { existsSync } from 'node:fs';
import { prepareLocalPrintHtml, waitForLocalPrintImages } from './export/print-document';

/** Minimal structural Playwright surface accepted by `reactive-md/pdf`. */
export interface LocalPlaywrightChromium {
  launch(options?: { readonly headless?: boolean; readonly executablePath?: string }): Promise<any>;
  executablePath?(): string;
}

export interface LocalPlaywrightApi {
  readonly chromium: LocalPlaywrightChromium;
}

export type LocalPlaywrightSource = LocalPlaywrightApi | (() => Promise<LocalPlaywrightApi>);

/** A problem that only the print engine can observe, with no document position. */
export interface LocalPdfDiagnostic {
  readonly code: 'local.pdf.image-decode';
  readonly message: string;
}

export interface LocalPdfOptions {
  readonly format?: string;
  readonly landscape?: boolean;
  readonly margin?: { readonly top?: string; readonly right?: string; readonly bottom?: string; readonly left?: string };
  readonly printBackground?: boolean;
  readonly executablePath?: string;
  readonly playwright?: LocalPlaywrightSource;
  readonly strict?: boolean;
  readonly onDiagnostic?: (diagnostic: LocalPdfDiagnostic) => void;
}

export interface LocalPdfSupportReport {
  readonly available: boolean;
  readonly playwrightInstalled: boolean;
  readonly chromiumAvailable: boolean;
  readonly executablePath?: string;
  readonly reason?: string;
  readonly installHint?: string;
}

const PDF_INSTALL_HINT = 'npm install playwright && npx playwright install chromium';
const CSS_LENGTH = /^(?:\d+(?:\.\d+)?|\.\d+)(?:px|in|cm|mm)?$/i;

const errMsg = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));
const trimNonEmpty = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

const isPlaywrightApi = (value: unknown): value is LocalPlaywrightApi => {
  const chromium = typeof value === 'object' && value !== null ? (value as { chromium?: unknown }).chromium : undefined;
  return typeof chromium === 'object' && chromium !== null && typeof (chromium as { launch?: unknown }).launch === 'function';
};

async function resolvePlaywright(source?: LocalPlaywrightSource): Promise<LocalPlaywrightApi> {
  if (source !== undefined) {
    const candidate = typeof source === 'function' ? await source() : source;
    if (!isPlaywrightApi(candidate)) throw new Error('Injected Playwright driver must expose chromium.launch().');
    return candidate;
  }
  const errors: string[] = [];
  let lastCause: unknown;
  for (const specifier of ['playwright', 'playwright-core']) {
    try {
      const mod = await import(specifier);
      if (isPlaywrightApi(mod)) return mod;
      errors.push(`${specifier}: Loaded ${specifier} package does not expose chromium.launch().`);
    } catch (cause) {
      lastCause = cause;
      errors.push(`${specifier}: ${errMsg(cause)}`);
    }
  }
  throw new Error(`Playwright is not installed or could not be loaded (${errors.join('; ')}).`, { cause: lastCause });
}

const supportFailure = (
  playwrightInstalled: boolean,
  reason: string,
  installHint: string,
  executablePath?: string,
): LocalPdfSupportReport => Object.freeze({
  available: false,
  playwrightInstalled,
  chromiumAvailable: false,
  ...(executablePath ? { executablePath } : {}),
  reason,
  installHint,
});

/** Check whether Playwright and a Chromium binary are available for PDF export without throwing. */
export async function checkLocalPdfSupport(
  options?: { readonly executablePath?: string; readonly playwright?: LocalPlaywrightSource },
): Promise<LocalPdfSupportReport> {
  const requested = trimNonEmpty(options?.executablePath);
  let chromium: LocalPlaywrightChromium;
  try {
    chromium = (await resolvePlaywright(options?.playwright)).chromium;
  } catch (cause) {
    return supportFailure(false, errMsg(cause), PDF_INSTALL_HINT, requested);
  }
  let executablePath = requested;
  if (executablePath === undefined) {
    if (typeof chromium.executablePath !== 'function') {
      return supportFailure(true, 'Loaded Playwright driver does not expose chromium.executablePath().', PDF_INSTALL_HINT);
    }
    try {
      executablePath = trimNonEmpty(chromium.executablePath());
    } catch (cause) {
      return supportFailure(true, `Could not resolve Chromium executable path: ${errMsg(cause)}`, 'npx playwright install chromium');
    }
  }
  if (!executablePath || !existsSync(executablePath)) {
    return supportFailure(
      true,
      executablePath ? `Chromium executable was not found at "${executablePath}".` : 'Playwright did not report a Chromium executable path.',
      requested !== undefined ? 'Check executablePath or install Chromium with "npx playwright install chromium".' : 'npx playwright install chromium',
      executablePath,
    );
  }
  return Object.freeze({ available: true, playwrightInstalled: true, chromiumAvailable: true, executablePath });
}

function printMargins(margin: LocalPdfOptions['margin']): string[] {
  const declarations: string[] = [];
  for (const side of ['top', 'right', 'bottom', 'left'] as const) {
    const raw = margin?.[side];
    if (raw === undefined) continue;
    const length = typeof raw === 'string' ? raw.trim() : '';
    if (!CSS_LENGTH.test(length)) {
      throw new TypeError(`LocalPdfOptions.margin.${side} must be a non-negative CSS length such as "12mm".`);
    }
    declarations.push(`margin-${side}: ${length === '0' || /[a-z]$/i.test(length) ? length : `${length}px`} !important;`);
  }
  return declarations;
}

/** Print self-contained static HTML using a caller-installed Chromium. */
export async function renderLocalPdf(html: string, options: LocalPdfOptions = {}): Promise<Uint8Array> {
  const margins = printMargins(options.margin);
  const { chromium } = await resolvePlaywright(options.playwright).catch((cause: unknown) => {
    throw new Error(
      options.playwright !== undefined
        ? `PDF export could not load the injected Playwright driver: ${errMsg(cause)}`
        : 'PDF export requires Playwright. Install it with "npm install playwright" and run "npx playwright install chromium".',
      { cause },
    );
  });
  const executablePath = trimNonEmpty(options.executablePath);
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  }).catch((cause: unknown) => {
    throw new Error(`Cannot launch Chromium for PDF export. Run "npx playwright install chromium". ${errMsg(cause)}`, { cause });
  });
  try {
    const context = await browser.newContext({ javaScriptEnabled: false, offline: true, serviceWorkers: 'block' });
    await context.route('**/*', (route: { abort(): unknown }) => route.abort());
    const page = await context.newPage();
    await page.emulateMedia({ media: 'print' });
    await page.setContent(prepareLocalPrintHtml(html), { waitUntil: 'load' });
    if (margins.length > 0) {
      await page.evaluate((css: string) => {
        const style = document.createElement('style');
        style.textContent = css;
        document.head.append(style);
      }, `@page { ${margins.join(' ')} }`);
    }
    await page.evaluate(() => {
      document.title = '';
      for (const meta of document.querySelectorAll('meta[name^="reactive-md-"], meta[name="generator"]')) meta.remove();
    });
    const broken = await page.evaluate(waitForLocalPrintImages) as readonly string[];
    for (const label of broken) {
      options.onDiagnostic?.({
        code: 'local.pdf.image-decode',
        message: `Image "${label}" could not be decoded by Chromium; it is missing from the PDF.`,
      });
    }
    if (options.strict === true && broken.length > 0) {
      throw new Error(`Strict PDF export stopped because ${broken.length} image(s) could not be decoded: ${broken.join(', ')}.`);
    }
    return await page.pdf({
      format: options.format ?? 'A4',
      landscape: options.landscape,
      margin: options.margin,
      printBackground: options.printBackground ?? true,
      displayHeaderFooter: false,
    }) as Uint8Array;
  } finally {
    await browser.close();
  }
}
