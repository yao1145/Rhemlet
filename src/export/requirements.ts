import { readLocalConfig } from '../assemblies/default-config';
import type { Diagnostic } from '../local/types';
import type { LocalConfig } from '../sdk/types';
import { validateLocalExtensionRequirements as validateRequirements } from './contract-check';

export { extensionDiagnostic, validateLocalComponentContracts, type LocalComponentContractCheck } from './contract-check';

export function validateLocalExtensionRequirements(requirements: unknown, config?: LocalConfig): Diagnostic[] {
  return validateRequirements(requirements, config, readLocalConfig);
}
