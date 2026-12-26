const REPORT_ONLY_DIAGNOSTIC_CODES: ReadonlySet<string> = new Set([
  ...[
    'budget', 'config', 'config-key', 'host', 'host-import', 'notice-budget', 'notice-conflict', 'notice-invalid',
    'resource-budget', 'resource-conflict', 'resource-cycle', 'resource-invalid', 'resource-missing', 'resource-remote',
    'resource-traversal', 'resource-unsupported', 'resource-unresolved', 'script', 'theme', 'vite',
  ].map(name => `local.build.${name}`),
  ...[
    'binding', 'bundle-assembly', 'bundle-integrity', 'bundle-mismatch', 'bundle-missing', 'bundle-theme', 'config',
    'config-mismatch', 'contract', 'contract-metadata', 'event', 'export-capability', 'render', 'renderer-missing',
    'requirements', 'resource-budget', 'resource-conflict', 'resource-invalid', 'resource-missing', 'restore-assembly',
    'restore-capability', 'restore-component-missing', 'restore-config', 'restore-contract', 'restore-metadata',
    'restore-resource-digest', 'restore-resource-missing', 'restore-sdk', 'restore-source', 'restore-theme',
    'restore-version', 'ssr-render', 'theme-missing', 'write',
  ].map(name => `local.extension.${name}`),
]);

/** True for an engine-owned report code outside the compiler's registry. */
export function isReportOnlyDiagnosticCode(code: string): boolean {
  return REPORT_ONLY_DIAGNOSTIC_CODES.has(code);
}
