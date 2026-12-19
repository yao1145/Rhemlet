import { checkServerMarkup } from './server-markup';
import { standardViews } from '../standard-views';
import { createReactHost } from './package';
import { renderWithServices, type ServerDocumentOptions } from './server-core';
import type { LocalReactConfig } from './sdk-core';

export { renderLocalStaticMarkup, type LocalStaticRenderResult } from './static-server';

let base: LocalReactConfig | undefined;
const getBaseConfig = () => base ??= createReactHost().reactConfig;

export function renderLocalStaticDocument(options: ServerDocumentOptions) {
  return checkServerMarkup(renderWithServices(options, options.views ?? standardViews, getBaseConfig));
}
