import { sha256Utf16 as digest } from '../../../contracts/sha256-utf16';

type Diagnostics = typeof import('../../../local/configuration/diagnostics');
type Manifest = typeof import('../../../sdk/manifest');
declare const __RHM_V3_SDK_LIMIT__: number;
declare const __RHM_V3_MACRO_INPUT__: string;
declare const __RHM_V3_MACRO_KEY__: string;

export const MAX_LOCAL_SDK_COMPONENTS = typeof __RHM_V3_SDK_LIMIT__ === 'number' ? __RHM_V3_SDK_LIMIT__ : 0;
export const needsSession = Symbol('requires-sdk-session');
let diagnostics: Diagnostics | undefined, generation = 0;
const pending = Symbol('deferred-validation');

function suspend(): never { generation++; throw pending; }

export const diagnosticEnglish: Diagnostics['diagnosticEnglish'] = (...args) => (diagnostics ?? suspend()).diagnosticEnglish(...args);
export const localDiagnosticDetails: Diagnostics['localDiagnosticDetails'] = (...args) => (diagnostics ?? suspend()).localDiagnosticDetails(...args);
export const renderLocalDiagnostic: Diagnostics['renderLocalDiagnostic'] = (...args) => (diagnostics ?? suspend()).renderLocalDiagnostic(...args);
export const localComponentRequirement: Manifest['localComponentRequirement'] = () => { throw needsSession; };
export const validationEpoch = () => generation;
export async function deferredRetry(epoch: number, error?: unknown) {
  if (generation === epoch && error !== pending) return false;
  diagnostics = await import('../../../local/configuration/diagnostics');
  return true;
}
export const sha256Utf16 = (input: string) => input === __RHM_V3_MACRO_INPUT__ ? __RHM_V3_MACRO_KEY__ : digest(input);
