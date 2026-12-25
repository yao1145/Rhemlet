import type { RMDViewServices } from '../engine-plugins';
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
  readonly views: RMDViewServices;
}

/** Publish only the latest prepared revision. A plain or previously loaded document is synchronous. */
export function prepareWorkerDocument(document: LocalDocument, host = getPreparedWorkerHost()): PreparedWorkerDocument | Promise<PreparedWorkerDocument> {
  const demand = standardViewDemand(document, name => componentViewDemand(host, name));
  // Initiate all view modules and feature services before awaiting either group.
  const active = hostForCarriedContracts(host, demand.components, document.componentDefinitions);
  const pending = active === host ? loadDocumentComponents(host, demand.components, demand.allStock) : [];
  const services = loadStandardViewServices(demand.services);
  const present = (views: RMDViewServices, selected: LocalReactHost) => Object.freeze({ document, host: selected, views });
  if (!(services instanceof Promise) && !(active instanceof Promise) && pending.length === 0) return present(services, active);
  return Promise.all([services, active, ...pending] as const).then(([views, selected]) => present(views, selected));
}

// When an explicit host and the transported contract disagree, Standard uses its
// default registry to display normal diagnostics rather than aborting the whole preview.
const fallbackConfig = () => getPreparedWorkerHost().reactConfig;
export function PreparedDocumentView({ prepared, ...props }: Omit<LocalDocumentViewProps, 'document' | 'reactConfig'> & { prepared: PreparedWorkerDocument }) {
  return <LocalDocumentViewCore {...props} document={prepared.document} reactConfig={prepared.host.reactConfig}
    views={prepared.views} getBaseConfig={fallbackConfig} />;
}
