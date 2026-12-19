import type { EngineServices } from '../engine-plugins';
import { createLiteEngine } from '../lite-engine';
import { createRuntimeWithRegistry } from '../local/runtime/runtime-core';
import { LocalDocumentViewCore, type LocalDocumentViewProps } from '../react/rendering/document/LocalDocumentViewCore';
import type { LocalReactConfig } from '../react/sdk-core';
import type { StandaloneServices } from './services';
import { mountAllWithView } from './session-core';

export interface ConfiguredHost {
  readonly reactConfig: LocalReactConfig;
  readonly views: EngineServices;
}

export function mountConfigured(root: ParentNode | undefined, reactConfig: LocalReactConfig, services: StandaloneServices) {
  function DocumentView(props: LocalDocumentViewProps) {
    return <LocalDocumentViewCore {...props} views={services.views} reactConfig={reactConfig} getBaseConfig={() => reactConfig} />;
  }
  return mountAllWithView(services, DocumentView, root, { reactConfig });
}

/** Recompile source with the installed services. Standard IR has a different language policy. */
export function mountAll(root: ParentNode | undefined, { reactConfig, views }: ConfiguredHost) {
  const { config } = reactConfig;
  const { assembly, createSession } = createLiteEngine(views, config);
  return mountConfigured(root, reactConfig, {
    views, assembly,
    readConfig: value => value === undefined ? config : assembly.readConfig(value),
    createRuntime: (document, options) => createRuntimeWithRegistry(assembly.stockDefinition, document, options),
    compile(source, options) {
      const session = createSession();
      try { return session.compile(source, options); }
      finally { session.dispose(); }
    },
  });
}
