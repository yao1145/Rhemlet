/** Independent grants for author content. */
export const LOCAL_HTML_FLAGS = ['enableCss', 'enableJavaScript', 'enableExtendedHtml'] as const;

export type LocalHtmlFlag = (typeof LOCAL_HTML_FLAGS)[number];

/**
 * Identity of the tolerance strategy. It participates in the canonical option
 * key only when `strict` is false, so changing recovery ranges invalidates
 * caches without perturbing strict identities.
 */
export const LOCAL_RECOVERY_STRATEGY_VERSION = '2';
