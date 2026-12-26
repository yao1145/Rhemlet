/**
 * Bidirectional (submit + subscribe) network adapters over WebSocket and
 * WebRTC data channels. Wire protocol (default JSON):
 *   client -> server  {"type":"submit","requestId":"1","payload":{...},"idempotencyKey":"..."}
 *   server -> client  {"type":"ack"|"reject","requestId":"1",...} | {"type":"data","value":...}
 * Submits are never replayed; browser globals are read lazily on connect.
 */

import type {
  ChannelError,
  ChannelValidator,
  Json,
  JsonPayload,
  NetworkChannel,
  SubmitAdapterContext,
  SubmitResult,
  SubscribeAdapterContext,
} from '../network';
import {
  CONTROL_CHAR,
  MAX_ENDPOINT_LENGTH,
  TOKEN_PATTERN,
  bindListeners,
  exceedsBytes,
  isObject,
  requireFn,
  requireInt,
  requireMethods,
  requireOptions,
  safeCall,
} from './transport';

/** A decoded inbound message. Unknown types are ignored by the adapter. */
export interface DuplexAck {
  readonly type: 'ack';
  readonly requestId: string;
}
export interface DuplexReject {
  readonly type: 'reject';
  readonly requestId: string;
  readonly message?: string;
}
export interface DuplexPush {
  readonly type: 'data';
  readonly value: unknown;
}
export type DuplexInbound = DuplexAck | DuplexReject | DuplexPush;

export interface DuplexSubmit {
  readonly type: 'submit';
  readonly requestId: string;
  readonly payload: JsonPayload;
  readonly idempotencyKey?: string;
}

/** Wire mapping for a duplex channel. */
export interface DuplexCodec {
  encodeSubmit(message: DuplexSubmit): unknown;
  decode(raw: unknown): DuplexInbound | undefined;
}

export interface DuplexTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface DuplexReconnectOptions {
  /** First retry delay in milliseconds. Defaults to 1000. */
  readonly delayMs?: number;
  /** Exponential backoff cap in milliseconds. Defaults to 30000. */
  readonly maxDelayMs?: number;
  /** Maximum consecutive attempts. Defaults to unbounded. */
  readonly attempts?: number;
}

interface ReconnectPlan {
  readonly delayMs: number;
  readonly maxDelayMs: number;
  readonly attempts: number;
}

export interface DuplexChannelOptions {
  readonly validateSubmit?: ChannelValidator<JsonPayload>;
  readonly validateSubscribe?: ChannelValidator<Json>;
  /** Encoded JSON byte budget handed to the core. */
  readonly maxBytes?: number;
  /** Raw inbound message budget in bytes before decoding. Defaults to 64 KiB. */
  readonly maxMessageBytes?: number;
  /** Defaults to `jsonDuplexCodec`. */
  readonly codec?: DuplexCodec;
  /** How long a sent submit waits for an ack. Defaults to 15000 ms. */
  readonly ackTimeoutMs?: number;
  /** How long one connection attempt may take. Defaults to 15000 ms. */
  readonly connectTimeoutMs?: number;
  /** Reconnect after unexpected close while subscribed; disabled by default. */
  readonly reconnect?: boolean | DuplexReconnectOptions;
  readonly timers?: DuplexTimers;
}

/** Minimal structural WebSocket surface used by the adapter. */
export interface DuplexSocketLike {
  send(data: unknown): void;
  close(): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export type DuplexSocketFactory = (url: string, protocols: readonly string[]) => DuplexSocketLike;

export interface WebSocketEndpoint {
  readonly url?: string;
  readonly protocols?: string | readonly string[];
}

export interface WebSocketChannelOptions extends DuplexChannelOptions {
  readonly endpoint: string;
  readonly protocols?: string | readonly string[];
  readonly prepare?: (context: { readonly signal: AbortSignal }) => WebSocketEndpoint | Promise<WebSocketEndpoint>;
  readonly webSocket?: DuplexSocketFactory;
}

/** Minimal structural RTCDataChannel surface used by the adapter. */
export interface DuplexDataChannelLike {
  readonly readyState?: string;
  send(data: unknown): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

/** A data channel borrowed from the host; the adapter never closes it. */
export interface WebRtcPeer {
  readonly channel: DuplexDataChannelLike;
  readonly release?: () => void;
}

export type WebRtcConnect = (endpoint: string, signal: AbortSignal) => WebRtcPeer | Promise<WebRtcPeer>;

export interface WebRtcChannelOptions extends DuplexChannelOptions {
  readonly endpoint: string;
  readonly connect: WebRtcConnect;
}

export const DEFAULT_DUPLEX_ACK_TIMEOUT_MS = 15_000;
export const DEFAULT_DUPLEX_MESSAGE_BYTES = 64 * 1024;

const CANCELLED: ChannelError = Object.freeze({ code: 'cancelled', message: 'The operation was cancelled.' });
const TRANSPORT: ChannelError = Object.freeze({ code: 'transport', message: 'The channel could not communicate with its endpoint.' });
const UNCONFIRMED: ChannelError = Object.freeze({ code: 'unconfirmed', message: 'The submission was sent but was not confirmed.' });
const INVALID: ChannelError = Object.freeze({ code: 'invalid-data', message: 'The channel received invalid data.' });

const EMPTY_PROTOCOLS: readonly string[] = Object.freeze([]);
const MAX_PROTOCOLS = 16;
const MAX_REASON_LENGTH = 200;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]+/g;

const DEFAULT_TIMERS: DuplexTimers = {
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const failure = (error: ChannelError): SubmitResult => ({ ok: false, error });

function normalizeProtocols(input: unknown): readonly string[] {
  if (input === undefined) return EMPTY_PROTOCOLS;
  const list = typeof input === 'string' ? [input] : Array.isArray(input) ? input : undefined;
  if (list === undefined || list.length > MAX_PROTOCOLS) {
    throw new TypeError(`protocols must be a string or an array of at most ${MAX_PROTOCOLS} tokens.`);
  }
  const result: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string' || !TOKEN_PATTERN.test(item)) {
      throw new TypeError('Each WebSocket subprotocol must be a non-empty HTTP token.');
    }
    if (result.includes(item)) throw new TypeError('WebSocket subprotocols must be unique.');
    result.push(item);
  }
  return Object.freeze(result);
}

function normalizeWebSocketEndpoint(endpoint: unknown): string {
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint !== endpoint.trim()
    || endpoint.length > MAX_ENDPOINT_LENGTH) {
    throw new TypeError('endpoint must be a non-empty, trimmed ws: or wss: URL.');
  }
  let url: URL;
  try { url = new URL(endpoint); } catch {
    throw new TypeError('endpoint must be an absolute ws: or wss: URL.');
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new TypeError('endpoint must use the ws: or wss: protocol.');
  }
  return url.toString();
}

function normalizeSignalPath(endpoint: unknown): string {
  if (typeof endpoint !== 'string') throw new TypeError('endpoint must be a non-empty signaling path.');
  const text = endpoint.trim();
  if (text.length === 0 || text.length > MAX_ENDPOINT_LENGTH || CONTROL_CHAR.test(text)) {
    throw new TypeError('endpoint must be a non-empty signaling path without control characters.');
  }
  return text;
}

function normalizeReconnect(input: boolean | DuplexReconnectOptions | undefined): ReconnectPlan | undefined {
  if (input === undefined || input === false) return undefined;
  if (input === true) return { delayMs: 1000, maxDelayMs: 30_000, attempts: Number.POSITIVE_INFINITY };
  if (typeof input !== 'object' || input === null) {
    throw new TypeError('reconnect must be a boolean or an options object.');
  }
  const delayMs = requireInt(input.delayMs, 'reconnect.delayMs', 0, 1000);
  const maxDelayMs = requireInt(input.maxDelayMs, 'reconnect.maxDelayMs', 0, 30_000);
  if (maxDelayMs < delayMs) {
    throw new TypeError('reconnect.maxDelayMs must not be smaller than reconnect.delayMs.');
  }
  const attempts = requireInt(input.attempts, 'reconnect.attempts', 0, Number.POSITIVE_INFINITY);
  if (attempts < 1) throw new TypeError('reconnect.attempts must be at least 1.');
  return { delayMs, maxDelayMs, attempts };
}

function normalizeInbound(value: unknown): DuplexInbound | undefined {
  if (!isObject(value)) return undefined;
  if (value.type === 'ack' && typeof value.requestId === 'string') {
    return { type: 'ack', requestId: value.requestId };
  }
  if (value.type === 'reject' && typeof value.requestId === 'string') {
    return {
      type: 'reject',
      requestId: value.requestId,
      ...(typeof value.message === 'string' ? { message: value.message } : {}),
    };
  }
  return value.type === 'data' && 'value' in value ? { type: 'data', value: value.value } : undefined;
}

function decodeJsonPayload(raw: unknown): unknown {
  if (typeof raw === 'string') return raw.length === 0 ? undefined : JSON.parse(raw);
  if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
    return JSON.parse(new TextDecoder().decode(raw));
  }
  return undefined;
}

/** Default JSON wire protocol; see the module comment for the message shapes. */
export const jsonDuplexCodec: DuplexCodec = Object.freeze({
  encodeSubmit: (message: DuplexSubmit): string => JSON.stringify(message),
  decode: (raw: unknown): DuplexInbound | undefined => normalizeInbound(decodeJsonPayload(raw)),
});

function safeReason(message: unknown): string {
  const text = typeof message === 'string'
    ? message.replace(CONTROL_CHARACTERS, ' ').trim().slice(0, MAX_REASON_LENGTH)
    : '';
  return text.length > 0 ? text : 'The channel rejected the submission.';
}

const eventData = (event: unknown): unknown =>
  typeof event === 'object' && event !== null && 'data' in event
    ? (event as { readonly data: unknown }).data
    : undefined;

function releasePeer(value: unknown): void {
  if (typeof value !== 'object' || value === null) return;
  const release = (value as { readonly release?: unknown }).release;
  if (typeof release === 'function') safeCall(() => (release as () => void).call(value));
}

interface ConnectionHandle {
  send(data: unknown): void;
  dispose(): void;
}
interface ConnectionEvents {
  message(raw: unknown): void;
  close(): void;
}
type ConnectionFactory = (events: ConnectionEvents, signal: AbortSignal) => ConnectionHandle | Promise<ConnectionHandle>;

interface Waiter {
  ready(): void;
  fail(error: ChannelError): void;
}
interface SessionState {
  readonly signal: AbortSignal;
  abortListener: () => void;
  readonly subscribers: Set<SubscribeAdapterContext>;
  readonly pending: Map<string, { finish(result: SubmitResult): void }>;
  waiters: Waiter[];
  handle?: ConnectionHandle;
  connecting?: AbortController;
  connectTimer?: unknown;
  reconnectTimer?: unknown;
  reconnectAttempts: number;
}

function createDuplexChannel(options: DuplexChannelOptions, factory: ConnectionFactory): NetworkChannel {
  const { validateSubmit, validateSubscribe } = options;
  if (validateSubmit === undefined && validateSubscribe === undefined) {
    throw new TypeError('A duplex channel needs validateSubmit, validateSubscribe, or both.');
  }
  requireFn(validateSubmit, 'validateSubmit');
  requireFn(validateSubscribe, 'validateSubscribe');

  const codec = options.codec ?? jsonDuplexCodec;
  requireMethods(codec, ['encodeSubmit', 'decode'], 'codec must provide encodeSubmit and decode functions.');
  const timers = options.timers ?? DEFAULT_TIMERS;
  requireMethods(timers, ['setTimeout', 'clearTimeout'], 'timers must provide setTimeout and clearTimeout functions.');

  const ackTimeoutMs = requireInt(options.ackTimeoutMs, 'ackTimeoutMs', 1, DEFAULT_DUPLEX_ACK_TIMEOUT_MS);
  const connectTimeoutMs = requireInt(options.connectTimeoutMs, 'connectTimeoutMs', 1, DEFAULT_DUPLEX_ACK_TIMEOUT_MS);
  const maxMessageBytes = requireInt(options.maxMessageBytes, 'maxMessageBytes', 1, DEFAULT_DUPLEX_MESSAGE_BYTES);
  const maxBytes = options.maxBytes === undefined ? undefined : requireInt(options.maxBytes, 'maxBytes', 1, 1);
  const reconnect = normalizeReconnect(options.reconnect);
  const sessions = new Map<AbortSignal, SessionState>();

  const clearTimer = (state: SessionState, key: 'connectTimer' | 'reconnectTimer'): void => {
    const timer = state[key];
    if (timer === undefined) return;
    timers.clearTimeout(timer);
    state[key] = undefined;
  };

  const notifySubscribers = (state: SessionState, fn: (subscriber: SubscribeAdapterContext) => void): void => {
    for (const subscriber of [...state.subscribers]) fn(subscriber);
  };

  const drainWaiters = (state: SessionState, error?: ChannelError): void => {
    const ready = state.waiters;
    state.waiters = [];
    for (const waiter of ready) {
      if (error) waiter.fail(error);
      else waiter.ready();
    }
  };

  const drainPending = (state: SessionState, error: ChannelError): void => {
    for (const entry of [...state.pending.values()]) entry.finish(failure(error));
  };
  const stopConnection = (state: SessionState): void => {
    clearTimer(state, 'reconnectTimer');
    clearTimer(state, 'connectTimer');
    const controller = state.connecting;
    state.connecting = undefined;
    controller?.abort();
    const current = state.handle;
    state.handle = undefined;
    if (current) safeCall(() => current.dispose());
  };
  const maybeClose = (state: SessionState): void => {
    if (state.subscribers.size > 0 || state.pending.size > 0 || state.waiters.length > 0) return;
    if (state.handle || state.connecting) stopConnection(state);
    else clearTimer(state, 'reconnectTimer');
  };
  const teardown = (state: SessionState): void => {
    state.signal.removeEventListener('abort', state.abortListener);
    sessions.delete(state.signal);
    state.subscribers.clear();
    drainPending(state, CANCELLED);
    state.pending.clear();
    drainWaiters(state, CANCELLED);
    stopConnection(state);
  };
  const sessionFor = (signal: AbortSignal): SessionState | undefined => {
    const existing = sessions.get(signal);
    if (existing !== undefined) return existing;
    if (signal.aborted) return undefined;
    const state: SessionState = {
      signal,
      abortListener: () => teardown(state),
      subscribers: new Set(),
      pending: new Map(),
      waiters: [],
      reconnectAttempts: 0,
    };
    signal.addEventListener('abort', state.abortListener, { once: true });
    sessions.set(signal, state);
    return state;
  };
  const scheduleReconnect = (state: SessionState): boolean => {
    if (reconnect === undefined || state.subscribers.size === 0) return false;
    state.reconnectAttempts += 1;
    if (state.reconnectAttempts > reconnect.attempts) {
      state.reconnectAttempts = 0;
      return false;
    }
    const delayMs = Math.min(reconnect.delayMs * 2 ** (state.reconnectAttempts - 1), reconnect.maxDelayMs);
    notifySubscribers(state, (s) => s.status('connecting'));
    state.reconnectTimer = timers.setTimeout(() => {
      state.reconnectTimer = undefined;
      if (state.subscribers.size > 0 && !state.handle && !state.connecting) startConnect(state);
    }, delayMs);
    return true;
  };
  const notifyFailure = (state: SessionState): void => {
    drainWaiters(state, TRANSPORT);
    if (state.subscribers.size === 0) return maybeClose(state);
    if (scheduleReconnect(state)) return;
    notifySubscribers(state, (s) => { s.error(TRANSPORT); s.status('closed'); });
  };
  const finishConnect = (state: SessionState, controller: AbortController, connection?: ConnectionHandle): void => {
    if (state.connecting !== controller) {
      if (connection) safeCall(() => connection.dispose());
      return;
    }
    state.connecting = undefined;
    clearTimer(state, 'connectTimer');
    if (!connection) return notifyFailure(state);
    state.handle = connection;
    state.reconnectAttempts = 0;
    notifySubscribers(state, (s) => s.status('open'));
    drainWaiters(state);
  };
  const receive = (state: SessionState, raw: unknown): void => {
    let message: DuplexInbound | undefined;
    try {
      if (exceedsBytes(raw, maxMessageBytes)) throw new RangeError();
      message = codec.decode(raw);
    } catch {
      return notifySubscribers(state, (s) => s.error(INVALID));
    }
    if (message === undefined) return;
    if (message.type === 'data') return notifySubscribers(state, (s) => s.data(message.value));
    const entry = state.pending.get(message.requestId);
    if (!entry) return;
    entry.finish(
      message.type === 'ack'
        ? { ok: true }
        : { ok: false, error: Object.freeze({ code: 'rejected', message: safeReason(message.message) }) },
    );
  };
  const transportClosed = (state: SessionState): void => {
    if (!state.handle) return;
    state.handle = undefined;
    drainPending(state, UNCONFIRMED);
    notifyFailure(state);
  };
  const startConnect = (state: SessionState): void => {
    if (state.handle || state.connecting) return;
    clearTimer(state, 'reconnectTimer');
    const controller = new AbortController();
    state.connecting = controller;
    state.connectTimer = timers.setTimeout(() => {
      state.connectTimer = undefined;
      if (state.connecting !== controller) return;
      controller.abort();
      finishConnect(state, controller);
    }, connectTimeoutMs);
    let result: ConnectionHandle | Promise<ConnectionHandle>;
    try {
      result = factory({ message: (raw) => receive(state, raw), close: () => transportClosed(state) }, controller.signal);
    } catch {
      return finishConnect(state, controller);
    }
    Promise.resolve(result).then(
      (connection) => finishConnect(state, controller, connection),
      () => finishConnect(state, controller),
    );
  };

  const openSubscription = (context: SubscribeAdapterContext): () => void => {
    const state = sessionFor(context.sessionSignal);
    if (state === undefined || context.signal.aborted) {
      context.status('closed');
      return () => {};
    }
    let active = true;
    const release = (): void => {
      if (!active) return;
      active = false;
      context.signal.removeEventListener('abort', release);
      state.subscribers.delete(context);
      maybeClose(state);
    };
    state.subscribers.add(context);
    if (state.handle) context.status('open');
    else {
      context.status('connecting');
      startConnect(state);
    }
    context.signal.addEventListener('abort', release, { once: true });
    return release;
  };

  const send = (payload: JsonPayload, context: SubmitAdapterContext): Promise<SubmitResult> => {
    const requestId = context.requestId;
    const state = sessionFor(context.sessionSignal);
    if (state === undefined) return Promise.resolve(failure(CANCELLED));
    return new Promise<SubmitResult>((resolve) => {
      let settled = false;
      let timer: unknown;
      let waiter: Waiter | undefined;

      const finish = (result: SubmitResult): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          timers.clearTimeout(timer);
          timer = undefined;
        }
        context.signal.removeEventListener('abort', cancel);
        if (waiter !== undefined) {
          const index = state.waiters.indexOf(waiter);
          if (index >= 0) state.waiters.splice(index, 1);
          waiter = undefined;
        }
        if (state.pending.get(requestId)?.finish === finish) state.pending.delete(requestId);
        maybeClose(state);
        resolve(result);
      };
      const cancel = (): void => finish(failure(CANCELLED));

      if (context.signal.aborted) return finish(failure(CANCELLED));
      context.signal.addEventListener('abort', cancel, { once: true });

      const start = (connection: ConnectionHandle): void => {
        if (settled) return;
        let encoded: unknown;
        try {
          encoded = codec.encodeSubmit({
            type: 'submit',
            requestId,
            payload,
            ...(context.idempotencyKey === undefined ? {} : { idempotencyKey: context.idempotencyKey }),
          });
        } catch {
          return finish(failure(TRANSPORT));
        }
        state.pending.set(requestId, { finish });
        timer = timers.setTimeout(() => {
          timer = undefined;
          if (state.pending.get(requestId)?.finish === finish) finish(failure(UNCONFIRMED));
        }, ackTimeoutMs);
        try { connection.send(encoded); } catch { finish(failure(TRANSPORT)); }
      };
      if (state.handle) return start(state.handle);
      waiter = {
        ready() {
          waiter = undefined;
          if (!state.handle) finish(failure(TRANSPORT));
          else start(state.handle);
        },
        fail: (error) => finish(failure(error)),
      };
      state.waiters.push(waiter);
      startConnect(state);
    });
  };

  const budget = maxBytes === undefined ? {} : { maxBytes };
  return Object.freeze({
    ...(validateSubmit && { submit: Object.freeze({ validate: validateSubmit, ...budget, send }) }),
    ...(validateSubscribe && { subscribe: Object.freeze({ validate: validateSubscribe, ...budget, open: openSubscription }) }),
  });
}

function managedConnection(
  events: ConnectionEvents,
  signal: AbortSignal,
  defaultError: string,
  onRelease: () => void,
  setup: (conn: {
    readonly isSettled: () => boolean;
    readonly isDisposed: () => boolean;
    readonly fail: (message?: string) => void;
    readonly attach: (target: DuplexDataChannelLike, readyState?: string) => void;
    readonly run: <T>(work: () => T | Promise<T>, onValue: (value: T) => void) => void;
  }) => void,
): Promise<ConnectionHandle> {
  return new Promise<ConnectionHandle>((resolve, reject) => {
    let settled = false;
    let live = false;
    let disposed = false;
    let detach: () => void = () => {};

    const release = (): void => {
      detach();
      detach = () => {};
      onRelease();
    };
    const fail = (message = defaultError): void => {
      if (settled || disposed) return;
      settled = true;
      disposed = true;
      signal.removeEventListener('abort', onAbort);
      release();
      reject(new Error(message));
    };
    const onAbort = (): void => fail();
    signal.addEventListener('abort', onAbort, { once: true });

    const close = (): void => {
      if (disposed) return;
      if (!live) return fail();
      disposed = true;
      release();
      events.close();
    };
    const attach = (target: DuplexDataChannelLike, readyState?: string): void => {
      const open = (): void => {
        if (settled || disposed) return;
        settled = true;
        live = true;
        signal.removeEventListener('abort', onAbort);
        resolve({
          send: (data) => target.send(data),
          dispose(): void {
            if (disposed) return;
            disposed = true;
            release();
          },
        });
      };
      detach = bindListeners(target, [
        ['open', open],
        ['message', (event) => { if (live && !disposed) events.message(eventData(event)); }],
        ['close', close],
        ['error', () => { if (!live) fail(); }],
      ]);
      if (readyState === 'open') open();
      else if (readyState === 'closed') close();
    };

    setup({
      isSettled: () => settled || disposed,
      isDisposed: () => disposed,
      fail,
      attach,
      run(work, onValue): void {
        try { Promise.resolve(work()).then(onValue, () => fail()); } catch { fail(); }
      },
    });
  });
}

function createWebSocketConnection(config: {
  readonly endpoint: string;
  readonly protocols: readonly string[];
  readonly prepare?: WebSocketChannelOptions['prepare'];
  readonly createSocket: DuplexSocketFactory;
}): ConnectionFactory {
  return (events, signal) => {
    let socket: DuplexSocketLike | undefined;
    return managedConnection(events, signal, 'The WebSocket connection failed.', () => {
      const current = socket;
      socket = undefined;
      if (current) safeCall(() => current.close());
    }, (conn) => {
      const begin = (endpoint: WebSocketEndpoint | undefined): void => {
        if (conn.isSettled()) return;
        let url: string;
        let protocols: readonly string[];
        try {
          url = normalizeWebSocketEndpoint(endpoint?.url ?? config.endpoint);
          protocols = normalizeProtocols(endpoint?.protocols ?? config.protocols);
        } catch {
          return conn.fail('The WebSocket endpoint is invalid.');
        }
        try {
          socket = config.createSocket(url, protocols);
          conn.attach(socket);
        } catch {
          conn.fail();
        }
      };
      if (config.prepare === undefined) begin(undefined);
      else conn.run(() => config.prepare!({ signal }), begin);
    });
  };
}

function browserSocket(url: string, protocols: readonly string[]): DuplexSocketLike {
  const Constructor = (globalThis as unknown as {
    readonly WebSocket?: new (url: string, protocols?: string | string[]) => DuplexSocketLike;
  }).WebSocket;
  if (typeof Constructor !== 'function') {
    throw new TypeError('WebSocket is unavailable in this context; pass options.webSocket.');
  }
  return new Constructor(url, protocols.length > 0 ? [...protocols] : undefined);
}

/** WebSocket channel factory; supports protocols, prepared URLs and auth. */
export function webSocketChannel(options: WebSocketChannelOptions): NetworkChannel {
  requireOptions(options, 'webSocketChannel');
  const endpoint = normalizeWebSocketEndpoint(options.endpoint);
  const protocols = normalizeProtocols(options.protocols);
  requireFn(options.prepare, 'prepare');
  const createSocket = options.webSocket ?? browserSocket;
  if (typeof createSocket !== 'function') throw new TypeError('webSocket must be a function.');
  return createDuplexChannel(options, createWebSocketConnection({
    endpoint,
    protocols,
    ...(options.prepare === undefined ? {} : { prepare: options.prepare }),
    createSocket,
  }));
}

function isPeer(value: unknown): value is WebRtcPeer {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = (value as { readonly channel?: unknown }).channel as Partial<DuplexDataChannelLike> | null;
  return typeof candidate === 'object' && candidate !== null
    && typeof candidate.send === 'function'
    && typeof candidate.addEventListener === 'function'
    && typeof candidate.removeEventListener === 'function';
}

function createWebRtcConnection(endpoint: string, connect: WebRtcConnect): ConnectionFactory {
  return (events, signal) => {
    let hostRelease: (() => void) | undefined;
    return managedConnection(events, signal, 'The WebRTC data channel failed.', () => {
      const callback = hostRelease;
      hostRelease = undefined;
      safeCall(callback);
    }, (conn) => {
      conn.run(() => connect(endpoint, signal), (peer: unknown) => {
        if (conn.isDisposed() || !isPeer(peer)) {
          releasePeer(peer);
          if (!conn.isDisposed()) conn.fail();
          return;
        }
        hostRelease = typeof peer.release === 'function' ? peer.release.bind(peer) : undefined;
        if (signal.aborted) return conn.fail();
        try { conn.attach(peer.channel, peer.channel.readyState); } catch { conn.fail(); }
      });
    });
  };
}

/** WebRTC data-channel factory; the host owns peer selection and release. */
export function webRtcChannel(options: WebRtcChannelOptions): NetworkChannel {
  requireOptions(options, 'webRtcChannel');
  const endpoint = normalizeSignalPath(options.endpoint);
  if (typeof options.connect !== 'function') {
    throw new TypeError('connect must be a function that selects a peer.');
  }
  return createDuplexChannel(options, createWebRtcConnection(endpoint, options.connect));
}
