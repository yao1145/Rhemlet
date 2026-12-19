import { standardAssembly } from '../../assemblies/default-options';
import { LocalParseCache } from './parse-cache';

export class LocalParseSession extends LocalParseCache {
  constructor() {
    super(standardAssembly);
  }
}
