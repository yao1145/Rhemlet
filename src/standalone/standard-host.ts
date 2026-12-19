import { mountAll as mountLite, mountConfigured, type ConfiguredHost } from './host';
import { standardStandalone } from './standard-services';

/** Existing bundles supply only reactConfig. Lite hosts also supply their own services. */
export function mountAll(root: ParentNode | undefined, host: Omit<ConfiguredHost, 'views'> & Partial<Pick<ConfiguredHost, 'views'>>) {
  return host.views
    ? mountLite(root, { reactConfig: host.reactConfig, views: host.views })
    : mountConfigured(root, host.reactConfig, standardStandalone);
}
