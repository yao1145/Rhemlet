import { startRMDWorker } from 'reactive-md/lite/worker';
import { gfm } from 'reactive-md/plugins/gfm';
import { compilerV3 } from 'reactive-md/plugins/compiler-v3';
startRMDWorker(undefined, { plugins: [gfm, compilerV3] });
