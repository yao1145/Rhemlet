import type { RhemletViewServices } from './engine-plugins';
import { renderWithServices, type ServerDocumentOptions } from './react/server-core';
import type { LocalReactConfig } from './react/sdk-core';

import { mayContainUnavailableExtension } from './export/render-markers';

/** Only a potential renderer placeholder loads the full HTML tree checker. */
export async function renderLocalStaticDocument(options: ServerDocumentOptions & {
  readonly reactConfig: LocalReactConfig;
  readonly views: RhemletViewServices;
}) {
  const result = renderWithServices(options, options.views, () => options.reactConfig);
  if (!result.ok || !mayContainUnavailableExtension(result.markup)) return result;
  return (await import('./react/server-markup')).checkServerMarkup(result);
}
