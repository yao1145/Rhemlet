/** Only real marker candidates need structural HTML inspection during strict export. */
export function mayContainUnavailableExtension(markup: string): boolean {
  return /(?:data-rhm-extension-error|data-local-extension-error|local-sdk-unavailable)/i.test(markup);
}
