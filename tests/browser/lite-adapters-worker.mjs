import { startRhemletWorker } from '@rhemlet/engine/lite/worker';
import { gfm } from '@rhemlet/engine/plugins/gfm';
import { compilerV3 } from '@rhemlet/engine/plugins/compiler-v3';
startRhemletWorker(undefined, { plugins: [gfm, compilerV3] });
