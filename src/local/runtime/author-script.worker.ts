import type { AuthorActionTarget, AuthorBindingReply, AuthorBindingRequest, AuthorWorkerInput, AuthorWorkerOutput } from './author-script-protocol';
import { createAuthorScriptVm } from './author-script-vm';

const worker = globalThis as unknown as {
  onmessage: ((event: MessageEvent<AuthorWorkerInput>) => void) | null;
  postMessage(message: AuthorWorkerOutput): void;
};
const post = (message: AuthorWorkerOutput) => worker.postMessage(message);
const replies = new Map<number, (value: AuthorBindingReply) => void>();
let requestId = 0, started = false, failed = false, pendingActions = 0;
let session: Awaited<ReturnType<typeof createAuthorScriptVm>> | undefined;
let queue = Promise.resolve();
let actionTarget: AuthorActionTarget | undefined;

function request(value: AuthorBindingRequest): Promise<AuthorBindingReply> {
  const id = ++requestId;
  return new Promise(resolve => {
    replies.set(id, resolve);
    post({ kind: 'request', id, request: value, target: actionTarget });
  });
}

function enqueue(task: () => Promise<void>) {
  queue = queue.then(async () => {
    if (failed) return;
    try { await task(); }
    catch (error) {
      failed = true;
      session?.dispose();
      post({ kind: 'failed', message: error instanceof Error ? error.message.slice(0, 300) : 'Unable to start author JavaScript.' });
    }
  });
}

worker.onmessage = ({ data }) => {
  if (data.kind === 'reply') {
    const resolve = replies.get(data.id);
    replies.delete(data.id);
    resolve?.(data.result);
  } else if (data.kind === 'start' && !started) {
    started = true;
    enqueue(async () => {
      session = await createAuthorScriptVm(
        data.targets,
        request,
        registrations => post({ kind: 'registered', registrations }),
        (block, message) => post({ kind: 'diagnostic', block, message }),
      );
      await session.initialize(data.blocks);
    });
  } else if (data.kind === 'action' && started && !failed) {
    if (pendingActions >= 128) {
      failed = true;
      post({ kind: 'failed', message: 'Author JavaScript action queue is full.' });
      return;
    }
    pendingActions += 1;
    enqueue(async () => {
      try { actionTarget = data.target; await session?.dispatch(data.target.id, data.action); }
      finally { actionTarget = undefined; pendingActions -= 1; }
    });
  }
};
