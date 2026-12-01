import type {Runtime} from './index.mjs';
export function dispatchRuntimeCall(runtime:Runtime,input:unknown,options?:{signal?:AbortSignal}):Promise<any>;
