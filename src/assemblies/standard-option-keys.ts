import { readLocalConfig } from './default-config';
import { compileOptionsKey, type SessionAssembly } from './session-assembly';

/** Worker hosts compare options without installing a parser, typesetter or backend. */
export const localCompileOptionsKey: SessionAssembly['compileKey'] =
  (options) => compileOptionsKey(options, true, readLocalConfig);
export const standardTransportKeys: Pick<SessionAssembly, 'compileKey' | 'readConfig'> = Object.freeze({ compileKey: localCompileOptionsKey, readConfig: readLocalConfig });
