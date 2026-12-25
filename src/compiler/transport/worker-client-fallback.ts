// A static dependency only for the legacy synchronous scheduler. Worker-first
// browser consumers fetch this module on Worker creation, delivery or timeout failure.
export { createLocalCompileSession } from '../../local/compilation/dispatch';
export { analyzeResult } from './worker-job';
