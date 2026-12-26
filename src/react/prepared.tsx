import type { RhemletViewServices } from '../engine-plugins';
import type { LocalDocument } from '../local/types';
import { loadStandardViewServices, standardViewDemand } from '../standard-view-demand';
import { LocalDocumentViewCore, type LocalDocumentViewProps } from './rendering/document/LocalDocumentViewCore';
import { componentViewDemand, getPreparedWorkerHost, hostForCarriedContracts, loadDocumentComponents } from './prepared-host';
import type { LocalReactHost } from './package-core';

export { createPreparedWorkerHost } from './prepared-host';
export type { LocalReactHost, LocalReactHostInput } from './package-core';
export { createLocalRuntime, updateLocalRuntime, notifyLocalRuntime } from '../local/runtime/runtime';
export { planLocalStateRetention, applyLocalStateRetention } from '../local/runtime/retention';

export interface PreparedWorkerDocument {
  readonly document: LocalDocument;
  readonly host: LocalReactHost;
  readonly views: RhemletViewServices;
}

/** Publish only the latest prepared revision. A plain or previously loaded document is synchronous. */
export function prepareWorkerDocument(document: LocalDocument, host = getPreparedWorkerHost()): PreparedWorkerDocument | Promise<PreparedWorkerDocument> {
  const demand = standardViewDemand(document, name => componentViewDemand(host, name));
  const active = hostForCarriedContracts(host, demand.components, document.componentDefinitions);
  const pending = active === host ? loadDocumentComponents(host, demand.components, demand.allStock) : [];
  const services = loadStandardViewServices(demand.services);
  const present = (views: RhemletViewServices, selected: LocalReactHost) => Object.freeze({ document, host: selected, views });
  if (!(services instanceof Promise) && !(active instanceof Promise) && pending.length === 0) return present(services, active);
  return Promise.all([services, active, ...pending] as const).then(([views, selected]) => present(views, selected));
}

const fallbackConfig = () => getPreparedWorkerHost().reactConfig;
export const PreparedDocumentView = ({ prepared, ...props }: Omit<LocalDocumentViewProps, 'document' | 'reactConfig'> & { prepared: PreparedWorkerDocument }) => (
  <LocalDocumentViewCore {...props} document={prepared.document} reactConfig={prepared.host.reactConfig}
    views={prepared.views} getBaseConfig={fallbackConfig} />
);
