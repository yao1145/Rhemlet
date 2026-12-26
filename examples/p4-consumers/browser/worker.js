import { startExternalCompilerV3Worker } from '@rhemlet/engine/compiler/v3-external';
import wasmUrl from '@rhemlet/engine/compiler/v3.wasm?url';

// Vite resolves both assets under the public base, including nested deployments.
startExternalCompilerV3Worker(wasmUrl);
