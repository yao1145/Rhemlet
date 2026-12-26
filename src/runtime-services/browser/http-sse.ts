/**
 * HTTP submission and SSE subscription adapters (lazy browser globals; safe to import on server).
 */

import type {
  ChannelValidator,
  Json,
  JsonPayload,
  SubmitAdapter,
  SubmitAdapterContext,
  SubmitResult,
  SubscribeAdapter,
  SubscribeAdapterContext,
} from '../network';
import { DEFAULT_NETWORK_MAX_BYTES } from '../network';
import {
  CONTROL_OR_SPACE,
  MAX_ENDPOINT_LENGTH,
  TOKEN_PATTERN,
  bindAbort,
  bindListeners,
  exceedsBytes,
  fail,
  isObject,
  requireFn,
  requireInt,
  requireOptions,
  safeCall,
} from './transport';

const DEFAULT_IDEMPOTENCY_HEADER = 'Idempotency-Key';
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

const HEADER_VALUE = /[\u0000-\u0008\u000a-\u001f\u007f]/;
const HTTP_METHOD = /^[A-Za-z][A-Za-z0-9!#$%&'*+\-.^_`|~]*$/;
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const HTTP_AUTHORITY = /^https?:\/\/[^/]/i;

/** Injected `fetch` replacement: receives the resolved endpoint and init. */
export type HttpFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Request body produced by the default encoder or a host `encode` hook. */
export interface HttpEncodedBody {
  readonly body: string;
  /** Defaults to `application/json`; `null` omits the header. */
  readonly contentType?: string | null;
}

/** The response facts `interpret` receives after a request completes. */
export interface HttpSubmitResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Headers;
  /** Decoded response text. Empty when there is no response body. */
  readonly text: string;
}

export interface HttpSubmitOptions {
  /** Absolute HTTP(S) URL or a same-origin relative path. */
  readonly endpoint: string;
  readonly validate: ChannelValidator<JsonPayload>;
  /** Outbound budget in UTF-8 bytes of the encoded body. Defaults to 64 KiB. */
  readonly maxBytes?: number;
  /** Budget for response bytes delivered to the interpreter. Defaults to 64 KiB. */
  readonly maxResponseBytes?: number;
  /** Deadline for fetching and reading the response, in milliseconds. Defaults to 15000. */
  readonly timeoutMs?: number;
  /** Defaults to `POST`. */
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>
    | ((context: SubmitAdapterContext) => Readonly<Record<string, string>>);
  readonly credentials?: RequestCredentials;
  /** Defaults to `globalThis.fetch`, read when a submission starts. */
  readonly fetch?: HttpFetch;
  readonly encode?: (payload: JsonPayload, context: SubmitAdapterContext) => HttpEncodedBody;
  /** Return a result to override the status rules (2xx confirms, 4xx rejects, else unconfirmed). */
  readonly interpret?: (response: HttpSubmitResponse) => SubmitResult | undefined;
  /** Header used for `idempotencyKey`; `null` or `''` disables it. Defaults to `Idempotency-Key`. */
  readonly idempotencyHeader?: string | null;
}

/** The subset of an EventSource-compatible client this adapter needs. */
export interface SseEventSourceLike {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
  close(): void;
  /** 0 / 1 / 2 as in the EventSource spec. */
  readonly readyState?: number;
}

export interface SseStreamOptions {
  /** Absolute HTTP(S) URL or a same-origin relative path. */
  readonly endpoint: string;
  readonly validate: ChannelValidator<Json>;
  /** Early limit in UTF-8 bytes of the raw event text. Defaults to 64 KiB. */
  readonly maxBytes?: number;
  /** Event names to listen for; defaults to `['message']`. */
  readonly events?: readonly string[];
  readonly withCredentials?: boolean;
  readonly createEventSource?: (url: string) => SseEventSourceLike;
  /** Decode raw event data; defaults to `JSON.parse` for string data. */
  readonly decode?: (data: unknown, event: Event) => unknown;
}

function requireEndpoint(value: unknown, label: string): string {
  const bad = (message: string): never => {
    throw new TypeError(`${label} ${message}`);
  };
  if (typeof value !== 'string') return bad('requires a string endpoint.');
  const endpoint = value.trim();
  if (endpoint.length === 0) return bad('requires a non-empty endpoint.');
  if (endpoint.length > MAX_ENDPOINT_LENGTH) return bad(`endpoint must be at most ${MAX_ENDPOINT_LENGTH} characters.`);
  if (CONTROL_OR_SPACE.test(endpoint)) return bad('endpoint must not contain whitespace or control characters.');
  if (endpoint.includes('\\')) return bad('endpoint must not contain backslashes.');
  if (URL_SCHEME.test(endpoint)) {
    if (!HTTP_AUTHORITY.test(endpoint)) return bad('endpoint must use HTTP(S) or be a same-origin relative path.');
    try { new URL(endpoint); } catch { return bad('endpoint must be a valid HTTP(S) URL.'); }
    return endpoint;
  }
  if (endpoint.startsWith('//')) return bad('endpoint must not be protocol-relative.');
  if (endpoint.startsWith('#')) return bad('endpoint must name a resource, not a fragment.');
  return endpoint;
}

function requireMethod(value: unknown): string {
  if (value === undefined) return 'POST';
  if (typeof value !== 'string' || !HTTP_METHOD.test(value)) {
    throw new TypeError('httpSubmit method must be an HTTP method token.');
  }
  return value;
}

function requireCredentials(value: unknown): RequestCredentials | undefined {
  if (value === undefined) return undefined;
  if (value !== 'omit' && value !== 'same-origin' && value !== 'include') {
    throw new TypeError('httpSubmit credentials must be "omit", "same-origin" or "include".');
  }
  return value;
}

function requireIdempotencyHeader(value: unknown): string | null {
  if (value === undefined) return DEFAULT_IDEMPOTENCY_HEADER;
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || !TOKEN_PATTERN.test(value)) {
    throw new TypeError('httpSubmit idempotencyHeader must be an HTTP header name, null or an empty string.');
  }
  return value;
}

function normalizeHeaderRecord(value: unknown): Record<string, string> {
  if (!isObject(value)) throw new TypeError('HTTP headers must be a plain object of strings.');
  const result: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(value)) {
    if (!TOKEN_PATTERN.test(name)) throw new TypeError(`Invalid HTTP header name: ${name}.`);
    if (typeof headerValue !== 'string' || HEADER_VALUE.test(headerValue)) {
      throw new TypeError(`Invalid value for HTTP header ${name}.`);
    }
    result[name] = headerValue;
  }
  return result;
}

function hasHeader(headers: Readonly<Record<string, string>>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

function requestHeaders(
  base: Readonly<Record<string, string>>,
  contentType: string | null,
  idempotencyHeader: string | null,
  context: SubmitAdapterContext,
): Record<string, string> {
  const headers: Record<string, string> = { ...base };
  if (contentType !== null && !hasHeader(headers, 'content-type')) headers['Content-Type'] = contentType;
  if (idempotencyHeader !== null && context.idempotencyKey !== undefined && !hasHeader(headers, idempotencyHeader)) {
    headers[idempotencyHeader] = context.idempotencyKey;
  }
  return headers;
}

function resolveFetch(injected: HttpFetch | undefined): HttpFetch | undefined {
  if (injected !== undefined) return injected;
  const candidate = (globalThis as { fetch?: unknown }).fetch;
  return typeof candidate === 'function'
    ? (url, init) => (candidate as HttpFetch).call(globalThis, url, init)
    : undefined;
}

/** Returns undefined if the stream exceeds the budget. */
async function readResponseText(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (body === null) return '';
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let remaining = maxBytes;
  let text = '';
  let complete = false;
  const cancel = (): void => { void reader.cancel().catch(() => {}); };
  const unbind = bindAbort([signal], cancel);
  try {
    for (;;) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) {
        complete = true;
        return text + decoder.decode();
      }
      remaining -= chunk.value.byteLength;
      if (remaining < 0) return undefined;
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    unbind();
    if (!complete && !signal.aborted) cancel();
    reader.releaseLock();
  }
}

async function confirmHttpResponse(
  response: Response,
  signal: AbortSignal,
  maxResponseBytes: number,
  interpret: HttpSubmitOptions['interpret'],
): Promise<SubmitResult> {
  if (!interpret || signal.aborted) {
    void response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
  } else {
    let text: string | undefined;
    try { text = await readResponseText(response.body, maxResponseBytes, signal); } catch {
      return fail('unconfirmed', 'The server responded but its confirmation could not be read.');
    }
    if (text === undefined) {
      return fail('unconfirmed', `The server response exceeds the ${maxResponseBytes}-byte budget.`);
    }
    signal.throwIfAborted();
    try {
      const result = interpret({ status: response.status, ok: response.ok, headers: response.headers, text });
      if (result !== undefined) return result;
    } catch {
      return fail('unconfirmed', 'The server responded but its result could not be interpreted.');
    }
  }
  if (response.ok) return { ok: true };
  if (response.status >= 400 && response.status < 500) {
    return fail('rejected', `The server rejected the submission (HTTP ${response.status}).`);
  }
  return fail('unconfirmed', `The submission outcome was not confirmed (HTTP ${response.status}).`);
}

/**
 * Submit one payload with `fetch`. Status rules: 2xx confirms, 4xx rejects,
 * any other outcome is unconfirmed; caller/session abort reports `cancelled`.
 */
export function httpSubmit(options: HttpSubmitOptions): SubmitAdapter {
  requireOptions(options, 'httpSubmit');
  const endpoint = requireEndpoint(options.endpoint, 'httpSubmit');
  if (typeof options.validate !== 'function') throw new TypeError('httpSubmit requires a validate function.');
  const maxBytes = requireInt(options.maxBytes, 'httpSubmit maxBytes', 1, DEFAULT_NETWORK_MAX_BYTES);
  const maxResponseBytes = requireInt(options.maxResponseBytes, 'httpSubmit maxResponseBytes', 1, DEFAULT_NETWORK_MAX_BYTES);
  const timeoutMs = requireInt(options.timeoutMs, 'httpSubmit timeoutMs', 1, DEFAULT_HTTP_TIMEOUT_MS);
  if (timeoutMs > MAX_TIMER_DELAY_MS) throw new TypeError('httpSubmit timeoutMs exceeds the maximum timer delay.');
  const method = requireMethod(options.method);
  const headers = options.headers === undefined || typeof options.headers === 'function'
    ? options.headers
    : normalizeHeaderRecord(options.headers);
  const credentials = requireCredentials(options.credentials);
  const fetchOption = requireFn(options.fetch, 'httpSubmit fetch');
  const encode = requireFn(options.encode, 'httpSubmit encode');
  const interpret = requireFn(options.interpret, 'httpSubmit interpret');
  const idempotencyHeader = requireIdempotencyHeader(options.idempotencyHeader);

  return Object.freeze({
    validate: options.validate,
    maxBytes,
    async send(payload: JsonPayload, context: SubmitAdapterContext): Promise<SubmitResult> {
      const aborted = (): boolean => context.signal.aborted || context.sessionSignal.aborted;
      if (aborted()) return fail('cancelled', 'The submission was cancelled.');

      let body: string;
      let initHeaders: Record<string, string>;
      try {
        const encoded = encode === undefined
          ? { body: JSON.stringify(payload), contentType: 'application/json' as const }
          : encode(payload, context);
        if (typeof encoded.body !== 'string') throw new TypeError('The encoder must return a string body.');
        body = encoded.body;
        const contentType = encoded.contentType === undefined ? 'application/json' : encoded.contentType;
        if (contentType !== null && typeof contentType !== 'string') {
          throw new TypeError('The encoder contentType must be a string or null.');
        }
        const base = typeof headers === 'function' ? normalizeHeaderRecord(headers(context)) : headers ?? {};
        initHeaders = requestHeaders(base, contentType, idempotencyHeader, context);
      } catch {
        return fail('transport', 'The submission could not be encoded.');
      }

      const bodyless = method === 'GET' || method === 'HEAD';
      if (bodyless && body !== '') return fail('invalid-data', `${method} submissions cannot carry a request body.`);
      if (exceedsBytes(body, maxBytes)) return fail('invalid-data', `The submission exceeds the ${maxBytes}-byte budget.`);

      const fetchImpl = resolveFetch(fetchOption);
      if (!fetchImpl) return fail('transport', 'HTTP fetch is unavailable in this context; pass options.fetch.');
      if (aborted()) return fail('cancelled', 'The submission was cancelled.');

      const controller = new AbortController();
      let settleStop!: (result: SubmitResult) => void;
      const stopped = new Promise<SubmitResult>((resolve) => { settleStop = resolve; });
      const stop = (result: SubmitResult): void => {
        settleStop(result);
        controller.abort();
      };
      const unbind = bindAbort(
        [context.signal, context.sessionSignal],
        () => stop(fail('cancelled', 'The submission was cancelled.')),
      );
      const timeout = setTimeout(() => stop(fail('unconfirmed', 'The submission timed out before confirmation.')), timeoutMs);
      const request = async (): Promise<SubmitResult> => {
        try {
          const response = await fetchImpl(endpoint, {
            method, headers: initHeaders, body: bodyless ? undefined : body, credentials, signal: controller.signal,
          });
          return await confirmHttpResponse(response, controller.signal, maxResponseBytes, interpret);
        } catch {
          return fail('unconfirmed', 'The submission was sent but no confirmation arrived.');
        }
      };
      try {
        return await Promise.race([stopped, request()]);
      } finally {
        clearTimeout(timeout);
        unbind();
      }
    },
  });
}

function requireEventTypes(value: unknown): readonly string[] {
  if (value === undefined) return ['message'];
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError('sseStream events must be a non-empty array of event names.');
  }
  const seen = new Set<string>();
  for (const type of value) {
    if (typeof type !== 'string' || type.length === 0 || CONTROL_OR_SPACE.test(type)) {
      throw new TypeError('sseStream event names must be non-empty strings without whitespace.');
    }
    if (type === 'open' || type === 'error') {
      throw new TypeError('sseStream event names must not be "open" or "error".');
    }
    if (seen.has(type)) throw new TypeError(`sseStream event name "${type}" is listed twice.`);
    seen.add(type);
  }
  return [...value];
}

function builtInSourceFactory(withCredentials: boolean): ((url: string) => SseEventSourceLike) | undefined {
  const EventSourceCtor = (globalThis as unknown as {
    EventSource?: new (url: string, init?: { withCredentials?: boolean }) => SseEventSourceLike;
  }).EventSource;
  return typeof EventSourceCtor === 'function' ? (url) => new EventSourceCtor(url, { withCredentials }) : undefined;
}

/**
 * Subscribe to a server-sent event stream. Never reconnects; cancellation
 * removes listeners and closes the EventSource-compatible client idempotently.
 */
export function sseStream(options: SseStreamOptions): SubscribeAdapter {
  requireOptions(options, 'sseStream');
  const endpoint = requireEndpoint(options.endpoint, 'sseStream');
  if (typeof options.validate !== 'function') throw new TypeError('sseStream requires a validate function.');
  const maxBytes = requireInt(options.maxBytes, 'sseStream maxBytes', 1, DEFAULT_NETWORK_MAX_BYTES);
  const eventTypes = requireEventTypes(options.events);
  if (options.withCredentials !== undefined && typeof options.withCredentials !== 'boolean') {
    throw new TypeError('sseStream withCredentials must be a boolean.');
  }
  const withCredentials = options.withCredentials === true;
  const createEventSource = requireFn(options.createEventSource, 'sseStream createEventSource');
  const decode = requireFn(options.decode, 'sseStream decode');

  return Object.freeze({
    validate: options.validate,
    maxBytes,
    open(context: SubscribeAdapterContext): () => void {
      if (context.signal.aborted || context.sessionSignal.aborted) return () => {};
      const failOpen = (message: string): (() => void) => {
        context.error({ code: 'unavailable', message });
        context.status('closed');
        return () => {};
      };
      const createSource = createEventSource ?? builtInSourceFactory(withCredentials);
      if (!createSource) return failOpen('EventSource is unavailable in this context; pass options.createEventSource.');
      let source: SseEventSourceLike;
      try { source = createSource(endpoint); } catch { return failOpen('The event stream could not be opened.'); }

      let disposed = false;
      let detach: () => void = () => {};
      let unbind: () => void = () => {};
      const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        detach();
        unbind();
        safeCall(() => source.close());
      };

      const onMessage = (event: Event): void => {
        if (disposed) return;
        const raw = (event as MessageEvent).data;
        if (raw === undefined) return;
        if (typeof raw === 'string' && exceedsBytes(raw, maxBytes)) {
          context.error({ code: 'invalid-data', message: `An event exceeded the ${maxBytes}-byte budget.` });
          return;
        }
        let value: unknown;
        try {
          value = decode === undefined ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : decode(raw, event);
        } catch {
          context.error({ code: 'invalid-data', message: 'An event could not be decoded.' });
          return;
        }
        context.data(value);
      };

      detach = bindListeners(source, [
        ['open', () => { if (!disposed) context.status('open'); }],
        ['error', () => {
          if (disposed) return;
          context.error({ code: 'transport', message: 'The event stream reported an error.' });
          if (source.readyState === 2) {
            context.status('closed');
            dispose();
          } else if (source.readyState === 0) {
            context.status('connecting');
          }
        }],
        ...eventTypes.map((type): readonly [string, (event: Event) => void] => [type, onMessage]),
      ]);
      unbind = bindAbort([context.signal, context.sessionSignal], dispose);
      if (context.signal.aborted || context.sessionSignal.aborted) dispose();
      return dispose;
    },
  });
}
