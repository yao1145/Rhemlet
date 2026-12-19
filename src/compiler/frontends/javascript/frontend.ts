import type { SessionAssembly } from '../../../local/configuration/session-assembly';
import { LocalParseCache } from '../../../local/parsing/parse-cache';
import { SharedCompileSession } from '../../core/session/compile-session';
import type { CompilerFrontend } from '../../core/session/compiler';

export function createJavaScriptFrontend(assembly: SessionAssembly): CompilerFrontend {
  return { assembly, backend: 'v2', document: () => new LocalParseCache(assembly) };
}

export class JavaScriptSession extends SharedCompileSession {
  protected readonly frontend: CompilerFrontend;

  constructor(assembly: SessionAssembly) {
    super();
    this.frontend = createJavaScriptFrontend(assembly);
  }
}
