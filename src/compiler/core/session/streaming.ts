import { standardAssembly } from '../../../assemblies/default-options';
import { compileRecovering, compileStreaming } from './recovery';

export { LOCAL_STREAMING_MAX_ATTEMPTS, type LocalStreamingTrackedCompile } from './recovery';
export const compileLocalStreamingTracked = compileStreaming.bind(undefined, standardAssembly);
export const compileLocalRecoveringTracked = compileRecovering.bind(undefined, standardAssembly);
