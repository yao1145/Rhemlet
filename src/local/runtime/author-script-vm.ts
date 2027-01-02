import variant from '@jitl/quickjs-singlefile-browser-release-sync';
import { newQuickJSWASMModuleFromVariant, type QuickJSContext, type QuickJSHandle } from 'quickjs-emscripten-core';
import { MAX_LOCAL_ARRAY_LENGTH, MAX_LOCAL_STRING_LENGTH } from '../../contracts/limits';
import type { LocalValue } from '../types';
import {
  COUNTER_ACTIONS, type AuthorAction, type AuthorActionRegistration,
  type AuthorBindingReply, type AuthorBindingRequest,
} from './author-script-protocol';

const MAX_REQUESTS = 128, MAX_JOBS = 1024, STEP_MS = 1_000, MAX_BLOCKS = 128, MAX_ACTION_HANDLERS = 128, MAX_NAME_LENGTH = 128;

type ScriptHandler = { registration: AuthorActionRegistration; callback: QuickJSHandle; block: number };

function authorName(vm: QuickJSContext, value: QuickJSHandle | undefined): string {
  if (!value || vm.typeof(value) !== 'string') throw new Error('Expected a name.');
  const name = vm.getString(value);
  if (name.length > MAX_NAME_LENGTH || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) throw new Error('Invalid name.');
  return name;
}

function readValue(vm: QuickJSContext, isArray: QuickJSHandle, value: QuickJSHandle | undefined): LocalValue {
  if (!value) throw new Error('Expected a binding value.');
  const type = vm.typeof(value);
  if (type === 'string') {
    const text = vm.getString(value);
    if (text.length > MAX_LOCAL_STRING_LENGTH) throw new Error('Binding value is too long.');
    return text;
  }
  if (type === 'boolean') return vm.eq(value, vm.true);
  if (type === 'number') {
    const num = vm.getNumber(value);
    if (!Number.isFinite(num)) throw new Error('Expected a finite number.');
    return num;
  }
  if (type === 'object' && vm.eq(value, vm.null)) return null;
  if (type !== 'object' || !vm.unwrapResult(vm.callFunction(isArray, vm.undefined, value)).consume(r => vm.eq(r, vm.true))) {
    throw new Error('Expected a scalar or a homogeneous array.');
  }
  const length = vm.getLength(value);
  if (length === undefined || length > MAX_LOCAL_ARRAY_LENGTH) throw new Error('Binding array is too large.');
  const items: (number | string)[] = [];
  for (let i = 0; i < length; i++) {
    using item = vm.getProp(value, i);
    const kind = vm.typeof(item);
    if (kind !== 'number' && kind !== 'string') throw new Error('Expected an array of strings or numbers.');
    const scalar = readValue(vm, isArray, item) as number | string;
    if (items.length && typeof items[0] !== typeof scalar) throw new Error('Expected a homogeneous array.');
    items.push(scalar);
  }
  return items as string[] | number[];
}

function guestValue(vm: QuickJSContext, value: LocalValue | undefined): QuickJSHandle {
  if (value === undefined) return vm.undefined;
  if (value === null) return vm.null;
  if (typeof value === 'boolean') return value ? vm.true : vm.false;
  if (typeof value === 'number') return vm.newNumber(value);
  if (typeof value === 'string') return vm.newString(value);
  if (!Array.isArray(value)) throw new Error('Structured values are read-only expression data.');
  const array = vm.newArray();
  value.forEach((item, i) => { using h = guestValue(vm, item); vm.setProp(array, i, h); });
  return array;
}

function guestError(vm: QuickJSContext, error: QuickJSHandle): Error {
  if (vm.typeof(error) === 'string') return new Error(vm.getString(error).slice(0, 300));
  try {
    using message = vm.getProp(error, 'message');
    if (vm.typeof(message) === 'string') return new Error(vm.getString(message).slice(0, 300));
  } catch { /* A thrown proxy may reject inspection. */ }
  return new Error('Author JavaScript threw an exception.');
}

export async function createAuthorScriptVm(
  targets: readonly string[],
  request: (value: AuthorBindingRequest) => Promise<AuthorBindingReply>,
  register: (registrations: AuthorActionRegistration[]) => void,
  report: (block: number, message: string) => void,
) {
  const runtime = (await newQuickJSWASMModuleFromVariant(variant)).newRuntime();
  runtime.setMemoryLimit(8 * 1024 * 1024);
  runtime.setMaxStackSize(256 * 1024);
  const vm = runtime.newContext();
  let deadline = performance.now() + STEP_MS;
  runtime.setInterruptHandler(() => performance.now() > deadline);
  const allowed = new Set(targets);
  const handlers: ScriptHandler[] = [];
  let staging: ScriptHandler[] | undefined;
  let block = 0, requestCount = 0;
  let pending = new Set<Promise<void>>();
  let failure: Error | undefined;
  let disposed = false;
  const liveDeferreds = new Set<ReturnType<QuickJSContext['newPromise']>>();
  const liveOutputs = new Set<QuickJSHandle>();
  const isArray = vm.unwrapResult(vm.evalCode('Array.isArray'));

  function bridge(value: AuthorBindingRequest): QuickJSHandle {
    if (disposed) throw new Error('Author JavaScript runtime has been disposed.');
    if (++requestCount > MAX_REQUESTS) throw new Error('Author JavaScript exceeded the binding request budget.');
    const deferred = vm.newPromise();
    liveDeferreds.add(deferred);
    const result = deferred.handle.dup();
    const requests = pending;
    const complete = request(value).then(reply => {
      if (disposed || !deferred.alive) return;
      if (reply.ok) { using h = guestValue(vm, reply.value); deferred.resolve(h); }
      else { using e = vm.newError(reply.message.slice(0, 300)); deferred.reject(e); }
    }).catch(error => {
      if (disposed) return;
      failure = error instanceof Error ? error : new Error('Binding request failed.');
    }).finally(() => {
      liveDeferreds.delete(deferred);
      if (!disposed && deferred.alive) deferred.dispose();
      requests.delete(complete);
    });
    requests.add(complete);
    return result;
  }

  const registerAction = (takeover: boolean, targetHandle?: QuickJSHandle, actionHandle?: QuickJSHandle, callback?: QuickJSHandle) => {
    const target = authorName(vm, targetHandle);
    const name = authorName(vm, actionHandle) as AuthorAction;
    if (!staging) throw new Error('Register actions during script initialization.');
    if (!allowed.has(target) || !COUNTER_ACTIONS.includes(name) || !callback || vm.typeof(callback) !== 'function') {
      throw new Error('Invalid action registration.');
    }
    if (handlers.length + staging.length >= MAX_ACTION_HANDLERS) throw new Error('Too many action handlers.');
    if (takeover && [...handlers, ...staging].some(({ registration: r }) => r.takeover && r.target === target && r.action === name)) {
      throw new Error('This action already has a handler.');
    }
    staging.push({ registration: { target, action: name, takeover }, callback: callback.dup(), block });
  };

  using api = vm.newObject();
  const methods: readonly [string, (...args: QuickJSHandle[]) => QuickJSHandle | void][] = [
    ['get', name => bridge({ operation: 'get', name: authorName(vm, name) })],
    ['set', (name, value) => bridge({ operation: 'set', name: authorName(vm, name), value: readValue(vm, isArray, value) })],
    ['setMany', handle => {
      if (!handle || vm.typeof(handle) !== 'object' || vm.eq(handle, vm.null)) throw new Error('Expected a binding record.');
      using names = vm.unwrapResult(vm.getOwnPropertyNames(handle, { strings: true, onlyEnumerable: true }));
      if (names.length > MAX_REQUESTS) throw new Error('Too many bindings in one update.');
      const values: Record<string, LocalValue> = Object.create(null);
      for (const key of names) { using v = vm.getProp(handle, key); values[authorName(vm, key)] = readValue(vm, isArray, v); }
      return bridge({ operation: 'setMany', values });
    }],
    ['handleAction', (...args) => registerAction(true, args[0], args[1], args[2])],
    ['observeAction', (...args) => registerAction(false, args[0], args[1], args[2])],
  ];
  for (const [name, fn] of methods) { using h = vm.newFunction(name, fn); vm.setProp(api, name, h); }
  vm.setProp(vm.global, 'rmd', api);
  vm.evalCode('Object.defineProperty(globalThis, "rmd", { value: Object.freeze(rmd), writable: false, configurable: false });').dispose();

  const unwrap = <T>(res: { error?: QuickJSHandle; value?: T }): T => {
    if (res.error) { using err = res.error; throw guestError(vm, err); }
    return res.value!;
  };

  async function settle(output: QuickJSHandle): Promise<void> {
    let jobs = 0;
    for (;;) {
      if (disposed) return;
      if (failure) throw failure;
      if (performance.now() > deadline || jobs >= MAX_JOBS) throw new Error('Author JavaScript exceeded its execution budget.');
      if (runtime.hasPendingJob()) jobs += unwrap(runtime.executePendingJobs(Math.min(64, MAX_JOBS - jobs)));
      const state = vm.getPromiseState(output);
      if (state.type === 'rejected') { using err = state.error; throw guestError(vm, err); }
      if (state.type === 'fulfilled') {
        if (state.value !== output) state.value.dispose();
        if (!pending.size && !runtime.hasPendingJob()) return;
      } else if (!pending.size && !runtime.hasPendingJob()) {
        throw new Error('Author JavaScript is waiting for an unavailable operation.');
      }
      if (pending.size) {
        const waitingSince = performance.now();
        await Promise.race(pending);
        if (disposed) return;
        deadline += performance.now() - waitingSince;
      }
    }
  }

  async function run(index: number, evaluate: () => ReturnType<QuickJSContext['evalCode']>): Promise<boolean> {
    if (disposed) return false;
    deadline = performance.now() + STEP_MS;
    pending = new Set();
    failure = undefined;
    requestCount = 0;
    let output: QuickJSHandle | undefined;
    try {
      output = unwrap(evaluate());
      liveOutputs.add(output);
      await settle(output);
      return !disposed;
    } catch (error) {
      if (disposed) return false;
      report(index, error instanceof Error ? error.message.slice(0, 300) : 'Author JavaScript failed.');
      await Promise.all(pending);
      if (disposed) return false;
      if (runtime.hasPendingJob()) throw new Error('Author JavaScript left pending jobs after a failed step.');
      return false;
    } finally {
      if (output) {
        liveOutputs.delete(output);
        if (!disposed && output.alive) output.dispose();
      }
    }
  }

  return {
    async initialize(blocks: readonly string[]) {
      if (blocks.length > MAX_BLOCKS) throw new Error('Too many author JavaScript blocks.');
      for (block = 0; block < blocks.length; block++) {
        if (disposed) return;
        staging = [];
        try {
          if (await run(block, () => vm.evalCode(`(async () => {\n"use strict";\n${blocks[block]}\n})()`, `document-block-${block + 1}.js`))) {
            if (disposed) return;
            handlers.push(...staging);
            if (staging.length) register(staging.map(item => item.registration));
            staging = undefined;
          }
        } finally {
          if (!disposed) staging?.forEach(item => item.callback.dispose());
          staging = undefined;
        }
      }
    },
    async dispatch(target: string, name: AuthorAction) {
      if (disposed) return;
      const candidates = handlers
        .filter(({ registration: r }) => r.target === target && r.action === name)
        .sort((a, b) => Number(b.registration.takeover) - Number(a.registration.takeover));
      for (const item of candidates) {
        if (disposed) return;
        await run(item.block, () => vm.callFunction(item.callback, vm.undefined));
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const deferred of liveDeferreds) {
        if (deferred.alive) deferred.dispose();
      }
      liveDeferreds.clear();
      for (const output of liveOutputs) {
        if (output.alive) output.dispose();
      }
      liveOutputs.clear();
      staging?.forEach(item => item.callback.dispose());
      staging = undefined;
      handlers.forEach(item => item.callback.dispose());
      handlers.length = 0;
      isArray.dispose();
      vm.dispose();
      runtime.dispose();
    },
  };
}
