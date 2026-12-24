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
  /** Optional Chromium executable path passed to Playwright `chromium.launch`. */
  readonly executablePath?: string;
  /** Optional injected Playwright driver or async loader. */
  readonly playwright?: LocalPlaywrightSource;
  /** Treat reported problems as fatal, like the CLI's --strict. */
  readonly strict?: boolean;
  /** Called once per problem; a relaxed export still writes its PDF. */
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

function isPlaywrightApi(value: unknown): value is LocalPlaywrightApi {
  if (typeof value !== 'object' || value === null) return false;
  const chromium = (value as { chromium?: unknown }).chromium;
  return typeof chromium === 'object' && chromium !== null && typeof (chromium as { launch?: unknown }).launch === 'function';
}

async function resolvePlaywright(source?: LocalPlaywrightSource): Promise<LocalPlaywrightApi> {
  if (source !== undefined) {
    const candidate = typeof source === 'function' ? await source() : source;
    if (!isPlaywrightApi(candidate)) {
      throw new Error('Injected Playwright driver must expose chromium.launch().');
    }
    return candidate;
  }
  let playwrightError: unknown;
  try {
    const mod = await import('playwright');
    if (isPlaywrightApi(mod)) return mod;
    playwrightError = new Error('Loaded playwright package does not expose chromium.launch().');
  } catch (cause: unknown) {
    playwrightError = cause;
  }
  const coreSpecifier = 'playwright-core';
  try {
    const mod = await import(coreSpecifier);
    if (isPlaywrightApi(mod)) return mod;
    throw new Error('Loaded playwright-core package does not expose chromium.launch().');
  } catch (coreCause: unknown) {
    const first = playwrightError instanceof Error ? playwrightError.message : String(playwrightError);
    const second = coreCause instanceof Error ? coreCause.message : String(coreCause);
    throw new Error(`Playwright is not installed or could not be loaded (playwright: ${first}; playwright-core: ${second}).`, { cause: coreCause });
  }
}

/** Check whether Playwright and a Chromium binary are available for PDF export without throwing. */
export async function checkLocalPdfSupport(
  options?: { readonly executablePath?: string; readonly playwright?: LocalPlaywrightSource },
): Promise<LocalPdfSupportReport> {
  const requested = typeof options?.executablePath === 'string' && options.executablePath.trim().length > 0
    ? options.executablePath.trim()
    : undefined;
  let chromium: LocalPlaywrightChromium;
  try {
    const playwright = await resolvePlaywright(options?.playwright);
    chromium = playwright.chromium;
  } catch (cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return Object.freeze({
      available: false,
      playwrightInstalled: false,
      chromiumAvailable: false,
      ...(requested ? { executablePath: requested } : {}),
      reason: detail,
      installHint: PDF_INSTALL_HINT,
    });
  }
  let executablePath: string | undefined;
  if (requested !== undefined) {
    executablePath = requested;
  } else {
    if (typeof chromium.executablePath !== 'function') {
      return Object.freeze({
        available: false,
        playwrightInstalled: true,
        chromiumAvailable: false,
        reason: 'Loaded Playwright driver does not expose chromium.executablePath().',
        installHint: PDF_INSTALL_HINT,
      });
    }
    try {
      const detected = chromium.executablePath();
      executablePath = typeof detected === 'string' && detected.length > 0 ? detected : undefined;
    } catch (cause: unknown) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      return Object.freeze({
        available: false,
        playwrightInstalled: true,
        chromiumAvailable: false,
        reason: `Could not resolve Chromium executable path: ${detail}`,
        installHint: 'npx playwright install chromium',
      });
    }
  }
  if (!executablePath || !existsSync(executablePath)) {
    return Object.freeze({
      available: false,
      playwrightInstalled: true,
      chromiumAvailable: false,
      ...(executablePath ? { executablePath } : {}),
      reason: executablePath
        ? `Chromium executable was not found at "${executablePath}".`
        : 'Playwright did not report a Chromium executable path.',
      installHint: requested !== undefined
        ? 'Check executablePath or install Chromium with "npx playwright install chromium".'
        : 'npx playwright install chromium',
    });
  }
  return Object.freeze({
    available: true,
    playwrightInstalled: true,
    chromiumAvailable: true,
    executablePath,
  });
}

/**
 * Chromium keeps CSS `@page` margins ahead of the print parameters, and the
 * bundled print stylesheet sets 18mm/16mm. An explicit margin must win, so it
 * is appended after the document styles as a later `@page` rule. Values are
 * re-validated here because callers may bypass the CLI.
 */
const CSS_LENGTH = /^(?:\d+(?:\.\d+)?|\.\d+)(?:px|in|cm|mm)?$/i;

function printLength(value: unknown, side: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`LocalPdfOptions.margin.${side} must be a non-negative CSS length such as "12mm".`);
  }
  const length = value.trim();
  if (!CSS_LENGTH.test(length)) {
    throw new TypeError(`LocalPdfOptions.margin.${side} must be a non-negative CSS length such as "12mm".`);
  }
  // A unitless non-zero length is pixels in Chromium's print parameters too.
  return length === '0' || /[a-z]$/i.test(length) ? length : `${length}px`;
}

function printMargins(margin: LocalPdfOptions['margin']): string[] {
  const declarations: string[] = [];
  for (const side of ['top', 'right', 'bottom', 'left'] as const) {
    const value = margin?.[side];
    if (value !== undefined) declarations.push(`margin-${side}: ${printLength(value, side)} !important;`);
  }
  return declarations;
}

/** Print self-contained static HTML using a caller-installed Chromium. */
export async function renderLocalPdf(html: string, options: LocalPdfOptions = {}): Promise<Uint8Array> {
  const margins = printMargins(options.margin);
  const { chromium } = await resolvePlaywright(options.playwright).catch((cause: unknown) => {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new Error(
      options.playwright !== undefined
        ? `PDF export could not load the injected Playwright driver: ${detail}`
        : 'PDF export requires Playwright. Install it with "npm install playwright" and run "npx playwright install chromium".',
      { cause },
    );
  });
  const executablePath = typeof options.executablePath === 'string' && options.executablePath.trim().length > 0
    ? options.executablePath.trim()
    : undefined;
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  }).catch((cause: unknown) => {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`Cannot launch Chromium for PDF export. Run "npx playwright install chromium". ${message}`, { cause });
  });
  try {
    const context = await browser.newContext({ javaScriptEnabled: false, offline: true, serviceWorkers: 'block' });
    await context.route('**/*', (route: { abort(): unknown }) => route.abort());
    const page = await context.newPage();
    await page.emulateMedia({ media: 'print' });
    // A native document otherwise lives in a sandboxed srcdoc frame, which
    // Chromium prints as one clipped viewport. Lift it before printing.
    await page.setContent(prepareLocalPrintHtml(html), { waitUntil: 'load' });
    if (margins.length > 0) {
      await page.evaluate((css: string) => {
        const style = document.createElement('style');
        style.textContent = css;
        document.head.append(style);
      }, `@page { ${margins.join(' ')} }`);
    }
    // Clear document title and strip engine-specific meta tags so no RMD
    // markers or fallback title leak into PDF metadata or browser headers.
    await page.evaluate(() => {
      document.title = '';
      for (const meta of document.querySelectorAll('meta[name^="reactive-md-"], meta[name="generator"]')) {
        meta.remove();
      }
    });
    const broken = await page.evaluate(waitForLocalPrintImages) as readonly string[];
    const diagnostics: LocalPdfDiagnostic[] = broken.map((label: string) => ({
      code: 'local.pdf.image-decode',
      message: `Image "${label}" could not be decoded by Chromium; it is missing from the PDF.`,
    }));
    for (const diagnostic of diagnostics) options.onDiagnostic?.(diagnostic);
    if (options.strict === true && diagnostics.length > 0) {
      throw new Error(
        `Strict PDF export stopped because ${broken.length} image(s) could not be decoded: ${broken.join(', ')}.`,
      );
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
