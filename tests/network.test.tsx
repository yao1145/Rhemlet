import { describe, expect, it, vi } from 'vitest';
import {
  webRtcChannel,
  webSocketChannel,
  type DuplexDataChannelLike,
  type DuplexSocketLike,
  type DuplexTimers,
  type WebRtcPeer,
} from '../src/runtime-services/browser/duplex';
import {
  httpSubmit,
  sseStream,
  type HttpSubmitResponse,
  type SseEventSourceLike,
} from '../src/runtime-services/browser/http-sse';
import {
  DEFAULT_NETWORK_MAX_BYTES,
  type JsonPayload,
  type NetworkChannel,
  type NetworkConfig,
  type StreamEvent,
  type SubmitAdapterContext,
  type SubmitResult,
  type SubscribeAdapterContext,
} from '../src/runtime-services/network';
import { createDetachedRuntimeServices } from '../src/runtime-services/runtime';
import { compileLocal } from '../src/local/compilation/compiler';
import { createLocalRuntime, updateLocalRuntime } from '../src/local/runtime/runtime';
import type { LocalValue } from '../src/local/types';
import { minimalReactPresetPackage } from '../src/components/minimal-preset';
import network from '../src/components/plugins/network';
import { parseSubmissionFields, submitButtonDefinition } from '../src/components/network/submit-button';
import { createReactHost } from '../src/react/package';
import { renderLocalStaticDocument } from '../src/react/server';

const payload: JsonPayload = { choice: 'yes', comment: '' };

const flush = async (): Promise<void> => { await Promise.resolve(); };
const settle = async (): Promise<void> => { await new Promise<void>((resolve) => { setTimeout(resolve, 0); }); };

function decode(raw: unknown): Record<string, unknown> {
  return JSON.parse(String(raw)) as Record<string, unknown>;
}

function createDocument(source = '# Survey') {
  const result = compileLocal(source);
  if (!result.ok) throw new Error(result.diagnostics.map((item) => item.message).join('\n'));
  return result.document;
}

type FakeListener<E = unknown> = (event: E) => void;

class FakeEventTarget<E = unknown> {
  readonly listeners = new Map<string, Set<FakeListener<E>>>();

  addEventListener(type: string, listener: FakeListener<E>): void {
    const set = this.listeners.get(type) ?? new Set<FakeListener<E>>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: FakeListener<E>): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: E = {} as E): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  listenerCount(): number {
    let count = 0;
    for (const set of this.listeners.values()) count += set.size;
    return count;
  }
}

/* ------------------------------------------------------------------ */
/* Duplex channels (WebSocket & WebRTC)                               */
/* ------------------------------------------------------------------ */

/** Timers the adapter cannot run until a test advances them. */
class ControlledTimers implements DuplexTimers {
  private nextHandle = 1;
  private now = 0;
  private readonly tasks = new Map<number, { due: number; callback: () => void }>();

  setTimeout(callback: () => void, delayMs: number): unknown {
    const handle = this.nextHandle++;
    this.tasks.set(handle, { due: this.now + delayMs, callback });
    return handle;
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === 'number') this.tasks.delete(handle);
  }

  advance(delayMs: number): void {
    const target = this.now + delayMs;
    for (;;) {
      let next: { handle: number; due: number; callback: () => void } | undefined;
      for (const [handle, task] of this.tasks) {
        if (task.due <= target && (next === undefined || task.due < next.due)) {
          next = { handle, due: task.due, callback: task.callback };
        }
      }
      if (next === undefined) break;
      this.tasks.delete(next.handle);
      this.now = next.due;
      next.callback();
    }
    this.now = target;
  }

  get pending(): number {
    return this.tasks.size;
  }
}

class FakeSocket extends FakeEventTarget implements DuplexSocketLike {
  readonly sent: unknown[] = [];
  closed = false;

  constructor(readonly url: string, readonly protocols: readonly string[]) {
    super();
  }

  send(data: unknown): void {
    if (this.closed) throw new Error('The fake socket is closed.');
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
  }

  open(): void {
    this.emit('open');
  }

  push(data: unknown): void {
    this.emit('message', { data });
  }

  /** Simulates the endpoint closing the connection. */
  serverClose(): void {
    this.closed = true;
    this.emit('close');
  }
}

class FakeDataChannel extends FakeEventTarget implements DuplexDataChannelLike {
  readyState = 'connecting';
  readonly sent: unknown[] = [];

  send(data: unknown): void {
    if (this.readyState !== 'open') throw new Error('The fake data channel is not open.');
    this.sent.push(data);
  }

  open(): void {
    this.readyState = 'open';
    this.emit('open');
  }

  push(data: unknown): void {
    this.emit('message', { data });
  }

  /** Simulates the remote peer closing the borrowed channel. */
  remoteClose(): void {
    this.readyState = 'closed';
    this.emit('close');
  }
}

function webSocketHarness(maxMessageBytes?: number) {
  const sockets: FakeSocket[] = [];
  const timers = new ControlledTimers();
  const channel = webSocketChannel({
    endpoint: 'wss://example.test/survey',
    validateSubmit: () => true,
    validateSubscribe: () => true,
    ackTimeoutMs: 1_000,
    connectTimeoutMs: 200,
    maxMessageBytes,
    timers,
    webSocket: (url, protocols) => {
      const socket = new FakeSocket(url, protocols);
      sockets.push(socket);
      return socket;
    },
  });
  return { channel, sockets, timers };
}

function webRtcHarness(options: { readonly connect?: (endpoint: string, signal: AbortSignal) => WebRtcPeer | Promise<WebRtcPeer> } = {}) {
  const dataChannels: FakeDataChannel[] = [];
  const releases: ReturnType<typeof vi.fn>[] = [];
  const endpoints: string[] = [];
  const timers = new ControlledTimers();
  const channel = webRtcChannel({
    endpoint: 'survey-peer',
    validateSubmit: () => true,
    validateSubscribe: () => true,
    ackTimeoutMs: 1_000,
    connectTimeoutMs: 200,
    timers,
    connect(endpoint, signal) {
      endpoints.push(endpoint);
      if (options.connect !== undefined) return options.connect(endpoint, signal);
      const dataChannel = new FakeDataChannel();
      const release = vi.fn();
      dataChannels.push(dataChannel);
      releases.push(release);
      return { channel: dataChannel, release };
    },
  });
  return { channel, dataChannels, releases, endpoints, timers };
}

function submitChannel(
  channel: NetworkChannel,
  sessionSignal: AbortSignal,
  requestId: string,
  options: { readonly payload?: JsonPayload; readonly idempotencyKey?: string } = {},
) {
  const adapter = channel.submit;
  if (adapter === undefined) throw new TypeError('Expected a submit adapter.');
  const controller = new AbortController();
  const outcome = adapter.send(options.payload ?? payload, {
    signal: controller.signal,
    sessionSignal,
    requestId,
    ...(options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
  });
  return { controller, result: Promise.resolve(outcome) };
}

function subscribeChannel(channel: NetworkChannel, sessionSignal: AbortSignal) {
  const adapter = channel.subscribe;
  if (adapter === undefined) throw new TypeError('Expected a subscribe adapter.');
  const status = vi.fn();
  const data = vi.fn();
  const error = vi.fn();
  const release = adapter.open({ signal: new AbortController().signal, sessionSignal, status, data, error });
  if (typeof release !== 'function') throw new TypeError('Expected a synchronous subscription release.');
  return { status, data, error, release };
}

describe('webSocketChannel', () => {
  it('counts UTF-8 bytes before decoding an acknowledgement', async () => {
    const ack = { type: 'ack', requestId: 'utf8', padding: '😀' };
    const atLimit = JSON.stringify(ack);
    const maxMessageBytes = new TextEncoder().encode(atLimit).length;
    const oversized = JSON.stringify({ ...ack, padding: '😀😀' });
    expect(oversized.length).toBeLessThanOrEqual(maxMessageBytes);

    const { channel, sockets } = webSocketHarness(maxMessageBytes);
    const session = new AbortController();
    const subscription = subscribeChannel(channel, session.signal);
    const { result } = submitChannel(channel, session.signal, ack.requestId);
    try {
      await settle();
      sockets[0].open();
      await settle();
      let confirmed = false;
      void result.then(() => { confirmed = true; });
      sockets[0].push(oversized);
      await settle();
      expect(confirmed).toBe(false);
      expect(subscription.error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'invalid-data' }));
      sockets[0].push(atLimit);
      await expect(result).resolves.toEqual({ ok: true });
    } finally {
      session.abort();
    }
  });

  it('matches acknowledgements and rejections to their requestId', async () => {
    const { channel, sockets } = webSocketHarness();
    const session = new AbortController();
    const subscription = subscribeChannel(channel, session.signal);
    await settle();

    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toBe('wss://example.test/survey');
    expect(sockets[0].protocols).toEqual([]);
    sockets[0].open();
    await settle();
    expect(subscription.status).toHaveBeenLastCalledWith('open');

    const first = submitChannel(channel, session.signal, 'req-a', { idempotencyKey: 'key-a' });
    const second = submitChannel(channel, session.signal, 'req-b');
    expect(sockets[0].sent).toHaveLength(2);
    expect(decode(sockets[0].sent[0])).toEqual({
      type: 'submit',
      requestId: 'req-a',
      payload,
      idempotencyKey: 'key-a',
    });
    expect(decode(sockets[0].sent[1])).toEqual({ type: 'submit', requestId: 'req-b', payload });
    expect(sockets).toHaveLength(1);

    sockets[0].push(JSON.stringify({ type: 'ack', requestId: 'req-b' }));
    await expect(second.result).resolves.toEqual({ ok: true });

    let firstSettled = false;
    void first.result.then(() => { firstSettled = true; });
    await settle();
    expect(firstSettled).toBe(false);

    sockets[0].push(JSON.stringify({ type: 'reject', requestId: 'req-a', message: '\n invalid  choice \t' }));
    await expect(first.result).resolves.toEqual({
      ok: false,
      error: { code: 'rejected', message: 'invalid  choice' },
    });
    expect(sockets[0].closed).toBe(false);

    sockets[0].push(JSON.stringify({ type: 'data', value: 7 }));
    expect(subscription.data).toHaveBeenCalledExactlyOnceWith(7);
  });

  it('reports a sent submission as unconfirmed when its acknowledgement times out', async () => {
    const { channel, sockets, timers } = webSocketHarness();
    const session = new AbortController();
    const { result } = submitChannel(channel, session.signal, 'req-timeout');
    await settle();

    expect(sockets[0].sent).toHaveLength(0);
    sockets[0].open();
    await settle();
    expect(sockets[0].sent).toHaveLength(1);

    const observed: SubmitResult[] = [];
    void result.then((value) => { observed.push(value); });
    timers.advance(1_000);
    await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'unconfirmed' } });
    expect(observed).toHaveLength(1);
    expect(timers.pending).toBe(0);

    expect(sockets[0].closed).toBe(true);
    expect(sockets[0].listenerCount()).toBe(0);

    sockets[0].push(JSON.stringify({ type: 'ack', requestId: 'req-timeout' }));
    await settle();
    expect(observed).toHaveLength(1);
  });

  it('reports a submission as transport when its connection attempt fails', async () => {
    const { channel, sockets, timers } = webSocketHarness();
    const session = new AbortController();
    const { result } = submitChannel(channel, session.signal, 'req-connect');
    await settle();
    expect(sockets[0].sent).toHaveLength(0);

    sockets[0].emit('error');
    await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'transport' } });
    expect(sockets[0].closed).toBe(true);
    expect(sockets[0].listenerCount()).toBe(0);
    expect(timers.pending).toBe(0);
  });

  it('reports a sent submission as unconfirmed when the transport closes', async () => {
    const { channel, sockets } = webSocketHarness();
    const session = new AbortController();
    const subscription = subscribeChannel(channel, session.signal);
    await settle();
    sockets[0].open();
    await settle();

    const { result } = submitChannel(channel, session.signal, 'req-close');
    expect(sockets[0].sent).toHaveLength(1);

    sockets[0].serverClose();
    await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'unconfirmed' } });
    expect(subscription.error).toHaveBeenLastCalledWith({ code: 'transport', message: expect.any(String) });
    expect(subscription.status).toHaveBeenLastCalledWith('closed');
    expect(sockets[0].listenerCount()).toBe(0);
  });

  it('keeps the shared connection while an unconfirmed submission outlives its last subscriber', async () => {
    const { channel, sockets } = webSocketHarness();
    const session = new AbortController();
    const subscription = subscribeChannel(channel, session.signal);
    await settle();
    sockets[0].open();
    await settle();

    const { result } = submitChannel(channel, session.signal, 'req-keep');
    expect(sockets[0].sent).toHaveLength(1);

    subscription.release();
    await settle();
    expect(sockets[0].closed).toBe(false);
    expect(sockets[0].listenerCount()).toBeGreaterThan(0);

    sockets[0].push(JSON.stringify({ type: 'ack', requestId: 'req-keep' }));
    await expect(result).resolves.toEqual({ ok: true });
    expect(sockets[0].closed).toBe(true);
    expect(sockets[0].listenerCount()).toBe(0);
  });

  it('shares one socket between subscriptions in the same session and keeps the others alive', async () => {
    const { channel, sockets } = webSocketHarness();
    const session = new AbortController();
    const first = subscribeChannel(channel, session.signal);
    const second = subscribeChannel(channel, session.signal);
    await settle();
    expect(sockets).toHaveLength(1);
    sockets[0].open();
    await settle();
    expect(first.status).toHaveBeenLastCalledWith('open');
    expect(second.status).toHaveBeenLastCalledWith('open');

    sockets[0].push(JSON.stringify({ type: 'data', value: 'shared' }));
    expect(first.data).toHaveBeenCalledWith('shared');
    expect(second.data).toHaveBeenCalledWith('shared');

    first.release();
    expect(sockets[0].closed).toBe(false);
    sockets[0].push(JSON.stringify({ type: 'data', value: 'still' }));
    expect(second.data).toHaveBeenLastCalledWith('still');

    second.release();
    expect(sockets[0].closed).toBe(true);
    expect(sockets[0].listenerCount()).toBe(0);
  });

  it('drops a late acknowledgement after cancellation and closes an unshared connection', async () => {
    const { channel, sockets } = webSocketHarness();
    const session = new AbortController();
    const { result, controller } = submitChannel(channel, session.signal, 'req-cancel');
    await settle();
    sockets[0].open();
    await settle();
    expect(sockets[0].sent).toHaveLength(1);

    controller.abort();
    await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(sockets[0].closed).toBe(true);

    sockets[0].push(JSON.stringify({ type: 'ack', requestId: 'req-cancel' }));
    await settle();
    expect(sockets[0].listenerCount()).toBe(0);
  });

  it('aborts a pending connect when the only subscriber leaves and reconnects later', async () => {
    const { channel, sockets, timers } = webSocketHarness();
    const session = new AbortController();
    const first = subscribeChannel(channel, session.signal);
    await settle();
    expect(sockets).toHaveLength(1);
    expect(first.status).toHaveBeenCalledExactlyOnceWith('connecting');

    first.release();
    expect(sockets[0].closed).toBe(true);
    expect(sockets[0].listenerCount()).toBe(0);
    expect(timers.pending).toBe(0);

    sockets[0].open();
    sockets[0].push(JSON.stringify({ type: 'data', value: 1 }));
    await settle();
    expect(first.status).toHaveBeenCalledTimes(1);
    expect(first.data).not.toHaveBeenCalled();

    const second = subscribeChannel(channel, session.signal);
    await settle();
    expect(sockets).toHaveLength(2);
    second.release();
    expect(sockets[1].closed).toBe(true);
    expect(sockets[1].listenerCount()).toBe(0);
  });

  it('cancels pending work and closes the shared socket when the session ends', async () => {
    const { channel, sockets, timers } = webSocketHarness();
    const session = new AbortController();
    const subscription = subscribeChannel(channel, session.signal);
    await settle();
    sockets[0].open();
    await settle();

    const { result } = submitChannel(channel, session.signal, 'req-session');
    expect(sockets[0].sent).toHaveLength(1);

    session.abort();
    await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(sockets[0].closed).toBe(true);
    expect(sockets[0].listenerCount()).toBe(0);
    expect(timers.pending).toBe(0);

    sockets[0].push(JSON.stringify({ type: 'ack', requestId: 'req-session' }));
    subscription.release();
    expect(subscription.status).not.toHaveBeenCalledWith('closed');
  });
});

describe('webRtcChannel', () => {
  it('fails immediately when the host hands over a closed data channel', async () => {
    const dataChannel = new FakeDataChannel();
    dataChannel.readyState = 'closed';
    const release = vi.fn();
    const { channel, timers } = webRtcHarness({ connect: () => ({ channel: dataChannel, release }) });
    const session = new AbortController();
    const subscription = subscribeChannel(channel, session.signal);
    const { result } = submitChannel(channel, session.signal, 'already-closed');
    try {
      await settle();
      expect(timers.pending).toBe(0);
      expect(subscription.status).toHaveBeenLastCalledWith('closed');
      expect(subscription.error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'transport' }));
      await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'transport' } });
      expect(dataChannel.sent).toEqual([]);
      expect(dataChannel.listenerCount()).toBe(0);
      expect(release).toHaveBeenCalledOnce();
    } finally {
      session.abort();
    }
  });

  it('matches acknowledgements and rejections to their requestId', async () => {
    const { channel, dataChannels, releases, endpoints } = webRtcHarness();
    const session = new AbortController();
    const subscription = subscribeChannel(channel, session.signal);
    await settle();

    expect(endpoints).toEqual(['survey-peer']);
    expect(dataChannels).toHaveLength(1);
    dataChannels[0].open();
    await settle();
    expect(subscription.status).toHaveBeenLastCalledWith('open');

    const first = submitChannel(channel, session.signal, 'rtc-a');
    const second = submitChannel(channel, session.signal, 'rtc-b');
    expect(dataChannels[0].sent).toHaveLength(2);
    expect(decode(dataChannels[0].sent[0])).toEqual({ type: 'submit', requestId: 'rtc-a', payload });

    dataChannels[0].push(JSON.stringify({ type: 'reject', requestId: 'rtc-b', message: 'blocked' }));
    await expect(second.result).resolves.toEqual({
      ok: false,
      error: { code: 'rejected', message: 'blocked' },
    });

    let firstSettled = false;
    void first.result.then(() => { firstSettled = true; });
    await settle();
    expect(firstSettled).toBe(false);

    dataChannels[0].push(JSON.stringify({ type: 'ack', requestId: 'rtc-a' }));
    await expect(first.result).resolves.toEqual({ ok: true });
    expect(releases[0]).not.toHaveBeenCalled();

    dataChannels[0].push(JSON.stringify({ type: 'data', value: { total: 4 } }));
    expect(subscription.data).toHaveBeenCalledExactlyOnceWith({ total: 4 });
  });

  it('reports an acknowledgement timeout as unconfirmed and releases the borrowed channel', async () => {
    const { channel, dataChannels, releases, timers } = webRtcHarness();
    const session = new AbortController();
    const { result } = submitChannel(channel, session.signal, 'rtc-timeout');
    await settle();

    expect(dataChannels[0].sent).toHaveLength(0);
    dataChannels[0].open();
    await settle();
    expect(dataChannels[0].sent).toHaveLength(1);

    const observed: SubmitResult[] = [];
    void result.then((value) => { observed.push(value); });
    timers.advance(1_000);
    await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'unconfirmed' } });
    expect(observed).toHaveLength(1);
    expect(timers.pending).toBe(0);
    expect(releases[0]).toHaveBeenCalledTimes(1);
    expect(dataChannels[0].listenerCount()).toBe(0);

    dataChannels[0].push(JSON.stringify({ type: 'ack', requestId: 'rtc-timeout' }));
    await settle();
    expect(observed).toHaveLength(1);
  });

  it('reports a sent submission as unconfirmed when the peer closes the channel', async () => {
    const { channel, dataChannels, releases } = webRtcHarness();
    const session = new AbortController();
    const subscription = subscribeChannel(channel, session.signal);
    await settle();
    dataChannels[0].open();
    await settle();

    const { result } = submitChannel(channel, session.signal, 'rtc-close');
    expect(dataChannels[0].sent).toHaveLength(1);

    dataChannels[0].remoteClose();
    await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'unconfirmed' } });
    expect(subscription.error).toHaveBeenLastCalledWith({ code: 'transport', message: expect.any(String) });
    expect(subscription.status).toHaveBeenLastCalledWith('closed');
    expect(releases[0]).toHaveBeenCalledTimes(1);
    expect(dataChannels[0].listenerCount()).toBe(0);
  });

  it('keeps the borrowed channel while an unconfirmed submission outlives its last subscriber', async () => {
    const { channel, dataChannels, releases } = webRtcHarness();
    const session = new AbortController();
    const subscription = subscribeChannel(channel, session.signal);
    await settle();
    dataChannels[0].open();
    await settle();

    const { result } = submitChannel(channel, session.signal, 'rtc-keep');
    subscription.release();
    await settle();
    expect(releases[0]).not.toHaveBeenCalled();
    expect(dataChannels[0].listenerCount()).toBeGreaterThan(0);

    dataChannels[0].push(JSON.stringify({ type: 'ack', requestId: 'rtc-keep' }));
    await expect(result).resolves.toEqual({ ok: true });
    expect(releases[0]).toHaveBeenCalledTimes(1);
    expect(dataChannels[0].listenerCount()).toBe(0);
  });

  it('releases a borrowed peer that connects after the submission was cancelled', async () => {
    let resolvePeer: (peer: WebRtcPeer) => void = () => {};
    const peer = new Promise<WebRtcPeer>((resolve) => { resolvePeer = resolve; });
    const dataChannel = new FakeDataChannel();
    const release = vi.fn();
    let connectSignal: AbortSignal | undefined;
    const { channel } = webRtcHarness({
      connect: (_endpoint, signal) => {
        connectSignal = signal;
        return peer;
      },
    });
    const session = new AbortController();
    const { result, controller } = submitChannel(channel, session.signal, 'rtc-late');
    await settle();

    controller.abort();
    expect(connectSignal?.aborted).toBe(true);
    await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } });

    resolvePeer({ channel: dataChannel, release });
    await settle();
    expect(release).toHaveBeenCalledTimes(1);
    expect(dataChannel.listenerCount()).toBe(0);
  });

  it('drops a late acknowledgement after cancellation and releases on last leave', async () => {
    const { channel, dataChannels, releases } = webRtcHarness();
    const session = new AbortController();
    const subscription = subscribeChannel(channel, session.signal);
    await settle();
    dataChannels[0].open();
    await settle();

    const { result, controller } = submitChannel(channel, session.signal, 'rtc-cancel');
    expect(dataChannels[0].sent).toHaveLength(1);
    controller.abort();
    await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } });

    dataChannels[0].push(JSON.stringify({ type: 'ack', requestId: 'rtc-cancel' }));
    await settle();
    expect(releases[0]).not.toHaveBeenCalled();
    expect(dataChannels[0].listenerCount()).toBeGreaterThan(0);

    subscription.release();
    expect(releases[0]).toHaveBeenCalledTimes(1);
    expect(dataChannels[0].listenerCount()).toBe(0);
  });

  it('reports a submission as transport when peer selection fails', async () => {
    const { channel, timers } = webRtcHarness({ connect: () => Promise.reject(new Error('no peer')) });
    const { result } = submitChannel(channel, new AbortController().signal, 'rtc-no-peer');
    await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'transport' } });
    expect(timers.pending).toBe(0);

    const throwing = webRtcHarness({ connect: () => { throw new Error('signaling down'); } });
    const second = submitChannel(throwing.channel, new AbortController().signal, 'rtc-throw');
    await expect(second.result).resolves.toMatchObject({ ok: false, error: { code: 'transport' } });
    expect(throwing.timers.pending).toBe(0);
  });

  it('reports failed peer selection as transport', async () => {
    const rejected = webRtcHarness({ connect: () => Promise.reject(new Error('no peer')) });
    const first = subscribeChannel(rejected.channel, new AbortController().signal);
    await settle();
    expect(first.error).toHaveBeenCalledWith({ code: 'transport', message: expect.any(String) });
    expect(first.status).toHaveBeenLastCalledWith('closed');

    const throwing = webRtcHarness({ connect: () => { throw new Error('signaling down'); } });
    const second = subscribeChannel(throwing.channel, new AbortController().signal);
    await settle();
    expect(second.error).toHaveBeenCalledWith({ code: 'transport', message: expect.any(String) });
    expect(second.status).toHaveBeenLastCalledWith('closed');
  });
});

/* ------------------------------------------------------------------ */
/* HTTP submit & SSE stream adapters                                  */
/* ------------------------------------------------------------------ */

function submitContext(overrides: Partial<SubmitAdapterContext> = {}): SubmitAdapterContext {
  return {
    signal: new AbortController().signal,
    sessionSignal: new AbortController().signal,
    requestId: 'req-1',
    ...overrides,
  };
}

function fetchReturning(response: Response | (() => Promise<Response>)) {
  const calls: { url: string; init: RequestInit }[] = [];
  return {
    calls,
    fetch: async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return typeof response === 'function' ? response() : response;
    },
  };
}

class FakeEventSource extends FakeEventTarget<Event> implements SseEventSourceLike {
  readyState = 0;
  readonly closed = vi.fn();

  constructor(readonly url: string) {
    super();
  }

  close(): void {
    this.readyState = 2;
    this.closed();
  }

  override emit(type: string, event: Event | Record<string, unknown> = {}): void {
    if (type === 'open') this.readyState = 1;
    super.emit(type, event as Event);
  }
}

function subscribeContext(overrides: Partial<SubscribeAdapterContext> = {}): SubscribeAdapterContext {
  return {
    signal: new AbortController().signal,
    sessionSignal: new AbortController().signal,
    status: vi.fn(),
    data: vi.fn(),
    error: vi.fn(),
    ...overrides,
  };
}

function sseHarness(options: { maxBytes?: number; events?: readonly string[] } = {}) {
  const sources: FakeEventSource[] = [];
  const adapter = sseStream({
    endpoint: '/api/events',
    validate: () => true,
    createEventSource: (url) => {
      const source = new FakeEventSource(url);
      sources.push(source);
      return source;
    },
    ...options,
  });
  return { adapter, sources };
}

describe('httpSubmit configuration', () => {
  it('accepts HTTP(S) and same-origin relative endpoints only', () => {
    const validate = (): boolean => true;
    expect(() => httpSubmit({ endpoint: '/api/answers', validate })).not.toThrow();
    expect(() => httpSubmit({ endpoint: 'https://example.test/a', validate })).not.toThrow();
    for (const endpoint of ['', '   ', 'ftp://example.test/a', 'http://', 'https://[::', 'javascript:alert(1)', '//example.test/a', '#anchor', '/a?b c', 'x\\y', 7]) {
      expect(() => httpSubmit({ endpoint: endpoint as unknown as string, validate }))
        .toThrow(/endpoint/);
    }
  });

  it('rejects malformed options at creation without issuing requests', () => {
    const fetch = vi.fn();
    expect(() => httpSubmit({ endpoint: '/a', validate: undefined as never })).toThrow(/validate/);
    expect(() => httpSubmit({ endpoint: '/a', validate: () => true, maxBytes: 0 })).toThrow(/maxBytes/);
    expect(() => httpSubmit({ endpoint: '/a', validate: () => true, maxResponseBytes: 0 })).toThrow(/maxResponseBytes/);
    expect(() => httpSubmit({ endpoint: '/a', validate: () => true, timeoutMs: 2 ** 31 })).toThrow(/timeoutMs/);
    expect(() => httpSubmit({ endpoint: '/a', validate: () => true, headers: { 'bad header': 'x' } })).toThrow(/header/);
    expect(() => httpSubmit({ endpoint: '/a', validate: () => true, credentials: 'yes' as never })).toThrow(/credentials/);
    expect(() => httpSubmit({ endpoint: '/a', validate: () => true, method: 'BAD METHOD' })).toThrow(/method/);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('httpSubmit sending', () => {
  it('POSTs JSON with a JSON content type and the idempotency key', async () => {
    const fake = fetchReturning(new Response('', { status: 201 }));
    const adapter = httpSubmit({ endpoint: '/api/answers', validate: () => true, fetch: fake.fetch });

    const result = await adapter.send(payload, submitContext({ idempotencyKey: 'key-7' }));

    expect(result).toEqual({ ok: true });
    expect(fake.calls).toHaveLength(1);
    const [request] = fake.calls;
    expect(request.url).toBe('/api/answers');
    expect(request.init.method).toBe('POST');
    expect(request.init.body).toBe('{"choice":"yes","comment":""}');
    expect(request.init.headers).toMatchObject({
      'Content-Type': 'application/json',
      'Idempotency-Key': 'key-7',
    });
  });

  it('merges static and computed headers and keeps a host content type', async () => {
    const fake = fetchReturning(new Response('', { status: 200 }));
    const adapter = httpSubmit({
      endpoint: '/a',
      validate: () => true,
      headers: (context) => ({ 'X-Request': context.requestId }),
      encode: () => ({ body: 'a=1', contentType: 'application/x-www-form-urlencoded' }),
      fetch: fake.fetch,
    });
    await adapter.send(payload, submitContext({ idempotencyKey: 'k' }));
    expect(fake.calls[0].init.headers).toEqual({
      'X-Request': 'req-1',
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': 'k',
    });
  });

  it('can disable the idempotency header', async () => {
    const fake = fetchReturning(new Response('', { status: 200 }));
    const adapter = httpSubmit({
      endpoint: '/a',
      validate: () => true,
      idempotencyHeader: null,
      fetch: fake.fetch,
    });
    await adapter.send(payload, submitContext({ idempotencyKey: 'k' }));
    expect(fake.calls[0].init.headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it('distinguishes confirmation, explicit rejection and unknown outcomes', async () => {
    const confirm = httpSubmit({ endpoint: '/a', validate: () => true, fetch: fetchReturning(new Response(null, { status: 204 })).fetch });
    expect(await confirm.send(payload, submitContext())).toEqual({ ok: true });

    const reject = httpSubmit({ endpoint: '/a', validate: () => true, fetch: fetchReturning(new Response('nope', { status: 409 })).fetch });
    expect(await reject.send(payload, submitContext())).toEqual({
      ok: false,
      error: { code: 'rejected', message: expect.stringContaining('409') },
    });

    const unknown = httpSubmit({ endpoint: '/a', validate: () => true, fetch: fetchReturning(new Response('', { status: 503 })).fetch });
    expect(await unknown.send(payload, submitContext())).toEqual({
      ok: false,
      error: { code: 'unconfirmed', message: expect.stringContaining('503') },
    });
  });

  it('reports a lost confirmation as unconfirmed, not rejected', async () => {
    const adapter = httpSubmit({
      endpoint: '/a',
      validate: () => true,
      fetch: async () => { throw new TypeError('network down'); },
    });
    const result = await adapter.send(payload, submitContext());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unconfirmed');
      expect(result.error.message).not.toContain('network down');
    }
  });

  it('reports cancellation without calling fetch', async () => {
    const fake = fetchReturning(new Response('', { status: 200 }));
    const adapter = httpSubmit({ endpoint: '/a', validate: () => true, fetch: fake.fetch });
    const controller = new AbortController();
    controller.abort();
    const result = await adapter.send(payload, submitContext({ signal: controller.signal }));
    expect(result).toEqual({ ok: false, error: { code: 'cancelled', message: expect.any(String) } });
    expect(fake.calls).toHaveLength(0);

    const duringEncoding = new AbortController();
    const reentrant = httpSubmit({ endpoint: '/a', validate: () => true, fetch: fake.fetch, headers: () => {
      duringEncoding.abort();
      return {};
    } });
    await expect(reentrant.send(payload, submitContext({ signal: duringEncoding.signal }))).resolves.toMatchObject({
      ok: false, error: { code: 'cancelled' },
    });
    expect(fake.calls).toHaveLength(0);
  });

  it('enforces the encoded byte budget', async () => {
    const fake = fetchReturning(new Response('', { status: 200 }));
    const adapter = httpSubmit({ endpoint: '/a', validate: () => true, maxBytes: 4, fetch: fake.fetch });
    const result = await adapter.send({ value: 'long' }, submitContext());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('invalid-data');
    expect(fake.calls).toHaveLength(0);
  });

  it('lets the host interpret the response body', async () => {
    const fake = fetchReturning(new Response('{"accepted":false}', { status: 202 }));
    const adapter = httpSubmit({
      endpoint: '/a',
      validate: () => true,
      fetch: fake.fetch,
      interpret: (response: HttpSubmitResponse) => {
        const body = JSON.parse(response.text) as { accepted: boolean };
        return body.accepted ? undefined : { ok: false, error: { code: 'rejected', message: '业务拒绝' } };
      },
    });
    const result = await adapter.send(payload, submitContext());
    expect(result).toEqual({ ok: false, error: { code: 'rejected', message: '业务拒绝' } });
  });

  it.each([4, undefined])('cancels an oversized interpretation stream (budget option %s)', async (maxResponseBytes) => {
    const cancel = vi.fn();
    const interpret = vi.fn();
    const limit = maxResponseBytes ?? DEFAULT_NETWORK_MAX_BYTES;
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        if (limit > 4) stream.enqueue(new Uint8Array(limit - 4));
        stream.enqueue(new TextEncoder().encode('😀'));
        stream.enqueue(new TextEncoder().encode('x'));
      },
      cancel,
    });
    const adapter = httpSubmit({
      endpoint: '/a', validate: () => true, maxResponseBytes,
      fetch: async () => new Response(body, { status: 200 }),
      interpret,
    });
    try {
      await expect(adapter.send(payload, submitContext())).resolves.toMatchObject({
        ok: false, error: { code: 'unconfirmed', message: expect.stringContaining(String(limit)) },
      });
      expect(cancel).toHaveBeenCalledOnce();
      expect(interpret).not.toHaveBeenCalled();
    } finally {
      if (!body.locked) await body.cancel();
    }
  });

  it('reads a multibyte character split across chunks at the response limit', async () => {
    const bytes = new TextEncoder().encode('😀');
    const interpret = vi.fn(() => ({ ok: true } as const));
    const adapter = httpSubmit({
      endpoint: '/a', validate: () => true, maxResponseBytes: 4, interpret,
      fetch: async () => new Response(new ReadableStream({
        start(stream) {
          stream.enqueue(bytes.subarray(0, 2));
          stream.enqueue(bytes.subarray(2));
          stream.close();
        },
      })),
    });
    await expect(adapter.send(payload, submitContext())).resolves.toEqual({ ok: true });
    expect(interpret).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: '😀' }));
  });

  it('aborts a stalled fetch by default and reports an unconfirmed outcome', async () => {
    vi.useFakeTimers();
    try {
      const fake = fetchReturning(() => new Promise<Response>(() => {}));
      const adapter = httpSubmit({ endpoint: '/a', validate: () => true, fetch: fake.fetch });
      const result = adapter.send(payload, submitContext());
      await vi.advanceTimersByTimeAsync(14_999);
      expect(fake.calls[0].init.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(fake.calls[0].init.signal?.aborted).toBe(true);
      await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'unconfirmed' } });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('includes body reading in the deadline and keeps caller cancellation distinct', async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const interpret = vi.fn();
      const adapter = httpSubmit({
        endpoint: '/a', validate: () => true, timeoutMs: 20, interpret,
        fetch: async () => new Response(new ReadableStream({ cancel })),
      });
      const timedOut = adapter.send(payload, submitContext());
      await vi.advanceTimersByTimeAsync(20);
      expect(cancel).toHaveBeenCalledOnce();
      await expect(timedOut).resolves.toMatchObject({ ok: false, error: { code: 'unconfirmed' } });

      const caller = new AbortController();
      const cancelled = adapter.send(payload, submitContext({ signal: caller.signal }));
      await vi.advanceTimersByTimeAsync(0);
      caller.abort();
      expect(cancel).toHaveBeenCalledTimes(2);
      await expect(cancelled).resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } });
      expect(interpret).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a missing fetch implementation when nothing is injected', async () => {
    const scope = globalThis as { fetch?: unknown };
    const original = scope.fetch;
    scope.fetch = undefined;
    try {
      const adapter = httpSubmit({ endpoint: '/a', validate: () => true });
      const result = await adapter.send(payload, submitContext());
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe('transport');
    } finally {
      scope.fetch = original;
    }
  });
});

describe('sseStream configuration', () => {
  it('rejects invalid endpoints and event names at creation', () => {
    const validate = (): boolean => true;
    expect(() => sseStream({ endpoint: 'wss://example.test/events', validate })).toThrow(/endpoint/);
    expect(() => sseStream({ endpoint: '/events', validate, events: [] })).toThrow(/event/);
    expect(() => sseStream({ endpoint: '/events', validate, events: ['error'] })).toThrow(/event/);
    expect(() => sseStream({ endpoint: '/events', validate, maxBytes: -1 })).toThrow(/maxBytes/);
  });
});

describe('sseStream opening', () => {
  it('reports status, decodes JSON data and closes on disposal', async () => {
    const { adapter, sources } = sseHarness();
    const context = subscribeContext();
    const dispose = await adapter.open(context);

    expect(sources).toHaveLength(1);
    expect(sources[0].url).toBe('/api/events');
    sources[0].emit('open');
    expect(context.status).toHaveBeenCalledWith('open');

    sources[0].emit('message', { data: '{"yes":18}' });
    expect(context.data).toHaveBeenCalledWith({ yes: 18 });

    dispose();
    expect(sources[0].closed).toHaveBeenCalledTimes(1);
    expect(sources[0].listenerCount()).toBe(0);
    dispose();
    expect(sources[0].closed).toHaveBeenCalledTimes(1);
  });

  it('reports undecodable and oversized messages without dispatching them', () => {
    const { adapter, sources } = sseHarness({ maxBytes: 8 });
    const context = subscribeContext();
    adapter.open(context);

    sources[0].emit('message', { data: 'not json' });
    sources[0].emit('message', { data: '{"long":"value"}' });

    expect(context.data).not.toHaveBeenCalled();
    expect(context.error).toHaveBeenCalledTimes(2);
    for (const call of vi.mocked(context.error).mock.calls) {
      expect(call[0].code).toBe('invalid-data');
    }
  });

  it('applies the default raw event budget before decoding', async () => {
    const { adapter, sources } = sseHarness();
    const context = subscribeContext();
    const dispose = await adapter.open(context);
    sources[0].emit('message', { data: ' '.repeat(DEFAULT_NETWORK_MAX_BYTES) + '1' });
    expect(context.data).not.toHaveBeenCalled();
    expect(context.error).toHaveBeenCalledWith(expect.objectContaining({ code: 'invalid-data' }));
    dispose();
  });

  it('reports a terminal client error as closed', () => {
    const { adapter, sources } = sseHarness();
    const context = subscribeContext();
    adapter.open(context);

    sources[0].readyState = 2;
    sources[0].emit('error');

    expect(context.error).toHaveBeenCalledWith({ code: 'transport', message: expect.any(String) });
    expect(context.status).toHaveBeenCalledWith('closed');
    expect(sources[0].listenerCount()).toBe(0);
  });

  it('reports a retrying client as connecting again', () => {
    const { adapter, sources } = sseHarness();
    const context = subscribeContext();
    adapter.open(context);
    sources[0].emit('open');

    sources[0].readyState = 0;
    sources[0].emit('error');

    expect(context.status).toHaveBeenLastCalledWith('connecting');
    expect(sources[0].listenerCount()).toBeGreaterThan(0);
  });

  it('closes when the operation or the session is cancelled', () => {
    const { adapter, sources } = sseHarness();
    const operation = new AbortController();
    const session = new AbortController();
    adapter.open(subscribeContext({ signal: operation.signal, sessionSignal: session.signal }));
    operation.abort();
    expect(sources[0].closed).toHaveBeenCalledTimes(1);

    const second = sseHarness();
    second.adapter.open(subscribeContext({ sessionSignal: session.signal }));
    session.abort();
    expect(second.sources[0].closed).toHaveBeenCalledTimes(1);
  });

  it('does not open a stream for an already-cancelled operation', async () => {
    const { adapter, sources } = sseHarness();
    const controller = new AbortController();
    controller.abort();
    const dispose = await adapter.open(subscribeContext({ signal: controller.signal }));
    expect(sources).toHaveLength(0);
    dispose();
  });

  it('surfaces a missing EventSource client', () => {
    const scope = globalThis as { EventSource?: unknown };
    const original = scope.EventSource;
    scope.EventSource = undefined;
    try {
      const adapter = sseStream({ endpoint: '/events', validate: () => true });
      const context = subscribeContext();
      adapter.open(context);
      expect(context.error).toHaveBeenCalledWith({ code: 'unavailable', message: expect.any(String) });
      expect(context.status).toHaveBeenCalledWith('closed');
    } finally {
      scope.EventSource = original;
    }
  });
});

/* ------------------------------------------------------------------ */
/* Runtime channels & submission field projection                     */
/* ------------------------------------------------------------------ */

describe('named runtime channels', () => {
  it('maps one validated message to a single read-only update without rewriting answers', async () => {
    let stream!: SubscribeAdapterContext;
    const release = vi.fn();
    const open = vi.fn((context: SubscribeAdapterContext) => {
      stream = context;
      return release;
    });
    const document = createDocument([
      '<external name="voteYes" type="number">',
      '<external name="voteNo" type="number">',
      '<computed name="total" value="{{ voteYes + voteNo }}">',
      '<input bind="answer" label="Answer">',
      'Votes: {{ total }}',
    ].join('\n'));
    const runtime = createLocalRuntime(document, {
      externalValues: { voteYes: 0, voteNo: 0 },
      network: { channels: { results: {
        subscribe: { validate: value => typeof value === 'number', open },
        mapExternalValues(value): Readonly<Record<string, LocalValue>> {
          return value === -1 ? { voteYes: 99, answer: 'overwrite' } : { voteYes: Number(value), voteNo: 2 };
        },
      } } },
    });
    try {
      runtime.setParameter('answer', 'still typing');
      await flush();
      expect(open).toHaveBeenCalledOnce();
      const component = vi.fn();
      runtime.network!.subscribe('results', component);
      await flush();
      expect(open).toHaveBeenCalledOnce();
      const observe = vi.fn(() => runtime.text('Votes: {{ total }}'));
      runtime.subscribe(observe);
      stream.data('rejected by the subscription validator');
      stream.data(-1);
      expect(observe).not.toHaveBeenCalled();
      stream.data(23);
      expect(observe.mock.results.map(result => result.value)).toEqual(['Votes: 25']);
      expect(runtime.getExternalValues()).toEqual({ voteYes: 23, voteNo: 2 });
      expect(runtime.getParameters()).toEqual({ answer: 'still typing' });
      expect(runtime.setParameter('voteYes', 3)).toHaveLength(1);
    } finally {
      runtime.dispose();
    }
    expect(release).toHaveBeenCalledOnce();
  });

  it('snapshots an optional success receipt and keeps confirmation when receipt data is unusable', async () => {
    const receipt = { registrationId: 'R-1042', seats: [1, 2] };
    const runtime = createLocalRuntime(createDocument(), { network: { channels: {
      signup: { submit: { validate: () => true, send: () => ({ ok: true, data: receipt }) } },
      invalid: { submit: { validate: () => true, send: () => ({ ok: true, data: { value: NaN } }) } },
      oversized: { submit: { validate: () => true, send: () => ({ ok: true, data: 'x'.repeat(65_536) }) } },
    } } });
    try {
      const result = await runtime.network!.submit('signup', {});
      receipt.seats.push(3);
      expect(result).toEqual({ ok: true, data: { registrationId: 'R-1042', seats: [1, 2] } });
      expect(result.ok && Object.isFrozen((result.data as { seats: unknown }).seats)).toBe(true);
      await expect(runtime.network!.submit('invalid', {})).resolves.toEqual({ ok: true });
      await expect(runtime.network!.submit('oversized', {})).resolves.toEqual({ ok: true });
    } finally {
      runtime.dispose();
    }
  });

  it('starts no I/O until an authorized operation passes validation', async () => {
    const send = vi.fn(() => ({ ok: true } as const));
    const open = vi.fn(() => () => {});
    const document = createDocument();
    const detached = createLocalRuntime(document);
    const configured = createLocalRuntime(document, {
      network: { channels: {
        answers: { submit: { validate: value => Object.keys(value).length === 1 && typeof value.answer === 'string', send } },
        results: { subscribe: { validate: () => true, open } },
      } },
    });
    try {
      const networkService = configured.network!;
      expect(networkService.supports('answers', 'submit')).toBe(true);
      expect(networkService.supports('Answers', 'submit')).toBe(false);
      expect(networkService.supports('results', 'submit')).toBe(false);
      expect(detached.network!.supports('answers', 'submit')).toBe(false);
      const listener = vi.fn();
      networkService.subscribe('answers', listener);
      expect(listener).not.toHaveBeenCalled();
      await flush();
      expect(listener).toHaveBeenCalledExactlyOnceWith({ type: 'error', error: expect.objectContaining({ code: 'unavailable' }) });
      await expect(networkService.submit('answers', { answer: 'yes', extra: false })).resolves.toMatchObject({ ok: false, error: { code: 'invalid-data' } });
      await expect(networkService.submit('results', {})).resolves.toMatchObject({ ok: false, error: { code: 'unavailable' } });
      expect(send).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      await expect(networkService.submit('answers', { answer: '' }, { idempotencyKey: 'retry-key' })).resolves.toEqual({ ok: true });
      expect(send).toHaveBeenCalledExactlyOnceWith({ answer: '' }, expect.objectContaining({
        requestId: expect.any(String),
        idempotencyKey: 'retry-key',
      }));
    } finally {
      detached.dispose();
      configured.dispose();
    }
  });

  it('shares ordered, validated messages within one runtime and isolates listeners and runtimes', async () => {
    const contexts: SubscribeAdapterContext[] = [];
    const report = vi.fn();
    const release = vi.fn();
    const configuration: NetworkConfig = {
      onListenerError: report,
      channels: { results: { subscribe: {
        maxBytes: 16,
        validate: value => typeof value === 'number' && value >= 0,
        open(context) {
          contexts.push(context);
          context.status('open');
          return release;
        },
      } } },
    };
    const document = createDocument();
    const services = createDetachedRuntimeServices();
    const first = createLocalRuntime(document, { documentId: 'survey', network: configuration, services });
    const second = createLocalRuntime(document, { documentId: 'survey', network: configuration, services });
    try {
      const a: StreamEvent[] = [], b: StreamEvent[] = [], c: StreamEvent[] = [];
      const offA = first.network!.subscribe('results', event => {
        a.push(event);
        if (event.type === 'data') throw new Error('listener failed');
      });
      const offB = first.network!.subscribe('results', event => b.push(event));
      second.network!.subscribe('results', event => c.push(event));
      await flush();
      expect(contexts).toHaveLength(2);
      expect(contexts[0].sessionSignal).not.toBe(contexts[1].sessionSignal);
      contexts[0].data(-1);
      contexts[0].data(1e-123);
      contexts[0].data(123456789012345600);
      contexts[0].data(2);
      offA();
      offA();
      contexts[0].data(3);
      expect(a.filter(event => event.type === 'data')).toEqual([{ type: 'data', value: 1e-123 }, { type: 'data', value: 2 }]);
      expect(b.filter(event => event.type === 'error')).toHaveLength(2);
      expect(b.at(-1)).toEqual({ type: 'data', value: 3 });
      expect(c.every(event => event.type === 'status')).toBe(true);
      expect(report).toHaveBeenCalledTimes(2);
      expect(release).not.toHaveBeenCalled();
      offB();
      expect(release).toHaveBeenCalledTimes(1);
      contexts[0].data(4);
      first.dispose();
      expect(contexts[1].sessionSignal.aborted).toBe(false);
      expect(b.at(-1)).toEqual({ type: 'data', value: 3 });
    } finally {
      first.dispose();
      second.dispose();
      services.scheduler.dispose();
    }
    expect(release).toHaveBeenCalledTimes(2);
  });

  it('aborts pending work and releases a connection that arrives after unsubscribe', async () => {
    let adapterContext: SubscribeAdapterContext | undefined;
    let completeOpen: ((release: () => void) => void) | undefined;
    let confirm: ((result: SubmitResult) => void) | undefined;
    let submitSignal: AbortSignal | undefined;
    const runtime = createLocalRuntime(createDocument(), { network: { channels: {
      survey: {
        submit: { validate: () => true, send(_payload, { signal }) {
          submitSignal = signal;
          return new Promise(resolve => { confirm = resolve; });
        } },
        subscribe: { validate: () => true, open(context) {
          adapterContext = context;
          return new Promise(resolve => { completeOpen = resolve; });
        } },
      },
    } } });
    const listener = vi.fn();
    const off = runtime.network!.subscribe('survey', listener);
    const sending = runtime.network!.submit('survey', {});
    await flush();
    off();
    runtime.dispose();
    const release = vi.fn();
    completeOpen!(release);
    adapterContext!.data(1);
    confirm!({ ok: true, data: { registrationId: 'late' } });
    await flush();
    expect(adapterContext!.signal.aborted).toBe(true);
    expect(submitSignal!.aborted).toBe(true);
    expect(listener).toHaveBeenCalledExactlyOnceWith({ type: 'status', state: 'connecting' });
    expect(release).toHaveBeenCalledOnce();
    await expect(sending).resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } });
  });

  it('keeps subscriptions on source adoption and delivers reentrant status changes in order', async () => {
    let stream!: SubscribeAdapterContext;
    const release = vi.fn();
    const open = vi.fn((context: SubscribeAdapterContext) => {
      stream = context;
      context.status('open');
      return release;
    });
    const runtime = createLocalRuntime(createDocument(), {
      network: { channels: { results: { subscribe: { validate: () => true, open } } } },
    });
    const networkService = runtime.network!;
    try {
      networkService.subscribe('results', event => {
        if (event.type === 'data') stream.status('closed');
      });
      await flush();
      expect(updateLocalRuntime(runtime, createDocument('# Edited survey'))).toMatchObject({ ok: true, changed: true });
      expect(runtime.network).toBe(networkService);

      const listener = vi.fn();
      networkService.subscribe('results', listener);
      stream.data(1);
      await flush();
      expect(listener.mock.calls.map(([event]) => event)).toEqual([
        { type: 'status', state: 'open' },
        { type: 'data', value: 1 },
        { type: 'status', state: 'closed' },
      ]);
      expect(open).toHaveBeenCalledOnce();
    } finally {
      runtime.dispose();
    }
    expect(release).toHaveBeenCalledOnce();
  });

  it('projects only named writable fields and stops on required or invalid drafts', () => {
    const document = createDocument([
      '<external name="rate" type="number">',
      '<computed name="total" value="{{ quantity * rate }}">',
      '<input bind="answer" label="Answer" required>',
      '<textarea bind="comment" label="Comment">',
      '<number bind="quantity" label="Quantity" initial="2">',
      '<toggle bind="anonymousVote" label="Anonymous vote">',
      '<input label="Internal">',
    ].join('\n'));
    const runtime = createLocalRuntime(document, { externalValues: { rate: 3 } });
    try {
      const read = (fields: string[]) => runtime.readSubmissionFields!(fields);
      expect(read(['answer'])).toEqual({ ok: false, field: 'answer', reason: 'required' });
      expect(runtime.setParameter('answer', 'yes')).toEqual([]);
      const internal = Object.keys(document.bindings).find(name => name.startsWith('@'))!;
      for (const name of ['rate', 'total', 'missing', internal]) {
        expect(read([name])).toEqual({ ok: false, field: name, reason: 'unavailable' });
      }
      expect(read(['comment', 'comment'])).toEqual({ ok: false, field: 'comment', reason: 'unavailable' });
      const expected = { ok: true, payload: { answer: 'yes', comment: '', quantity: 2, anonymousVote: false } };
      const selected = ['answer', 'comment', 'quantity', 'anonymousVote'];
      expect(read(selected)).toEqual(expected);
      const node = document.nodes.find(node => node.attrs?.bind === 'answer')!;
      const unregister = runtime.registerSubmissionField!(node, () => 'invalid');
      expect(read(selected)).toEqual({ ok: false, field: 'answer', reason: 'invalid' });
      unregister();
      expect(read(selected)).toEqual(expected);
    } finally {
      runtime.dispose();
    }
  });
});

/* ------------------------------------------------------------------ */
/* Official submit button                                             */
/* ------------------------------------------------------------------ */

function compileWithNetwork(source: string) {
  const host = createReactHost({ presets: [minimalReactPresetPackage, network] });
  const result = compileLocal(source, host.compileOptions);
  if (!result.ok) throw new Error(result.diagnostics.map((item) => item.message).join('; '));
  return { document: result.document, host };
}

describe('official submit button', () => {
  it('parses a non-empty, duplicate-free public field list', () => {
    expect(parseSubmissionFields('choice comment')).toEqual(['choice', 'comment']);
    expect(parseSubmissionFields('  choice\tcomment ')).toEqual(['choice', 'comment']);
    expect(parseSubmissionFields('')).toBeNull();
    expect(parseSubmissionFields('   ')).toBeNull();
    expect(parseSubmissionFields('choice choice')).toBeNull();
    expect(parseSubmissionFields('choice,comment')).toBeNull();
    expect(parseSubmissionFields(undefined)).toBeNull();
  });

  it('declares a static channel and field list on a leaf manifest', () => {
    expect(submitButtonDefinition.name).toBe('submit-button');
    expect(submitButtonDefinition.form).toBe('leaf');
    expect(submitButtonDefinition.props.channel).toMatchObject({ kind: 'string', static: true, required: true });
    expect(submitButtonDefinition.props.fields).toMatchObject({ kind: 'string', static: true, required: true });
    expect(submitButtonDefinition.props.label).toMatchObject({ kind: 'string' });
    expect(submitButtonDefinition.props.label?.required).toBeUndefined();
  });

  it('rejects a missing or empty channel and field list', () => {
    const { host } = compileWithNetwork('<submit-button channel="answers" fields="choice">');
    const missingFields = compileLocal('<submit-button channel="answers">', host.compileOptions);
    expect(missingFields.ok).toBe(false);
    expect(missingFields.diagnostics.map((item) => item.code)).toContain('local.attribute.required');
    const empty = compileLocal('<submit-button channel="" fields="">', host.compileOptions);
    expect(empty.ok).toBe(false);
    expect(empty.diagnostics.map((item) => item.code)).toContain('local.constraint');
  });

  it('renders a non-interactive representation in static export', () => {
    const { document, host } = compileWithNetwork(
      '<submit-button channel="answers" fields="choice" label="Send">\n\nAfter',
    );
    const runtime = createLocalRuntime(document);
    try {
      const rendered = renderLocalStaticDocument({ document, runtime, reactConfig: host.reactConfig });
      if (!rendered.ok) throw new Error(rendered.diagnostics.map((item) => item.message).join('; '));
      expect(rendered.markup).toContain('data-rhm-static-submit');
      expect(rendered.markup).toContain('Send');
      expect(rendered.markup).not.toContain('md-button-primary');
      expect(rendered.markup).not.toContain('data-rhm-component="submit-button"');
    } finally {
      runtime.dispose();
    }
  });

  it('never requests during static rendering even with a live channel', () => {
    const send = vi.fn(() => ({ ok: true } as const));
    const { document, host } = compileWithNetwork(
      '<submit-button channel="answers" fields="choice" label="Send">',
    );
    const runtime = createLocalRuntime(document, {
      network: { channels: { answers: { submit: { validate: () => true, send } } } },
    });
    try {
      renderLocalStaticDocument({ document, runtime, reactConfig: host.reactConfig });
      expect(send).not.toHaveBeenCalled();
    } finally {
      runtime.dispose();
    }
  });

  it('stays out of the minimal presets', () => {
    expect(minimalReactPresetPackage.preset.components.map((item) => item.name))
      .not.toContain('submit-button');
  });
});
