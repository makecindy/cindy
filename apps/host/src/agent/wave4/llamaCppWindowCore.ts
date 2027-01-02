import { realpathSync, statSync } from 'node:fs';
import { validLlamaCppFile, validLlamaCppRepo, MANAGED_LLAMACPP_PROVIDER_ID } from '../../../../desktop/src/shared/llamaCpp.js';
import { isDeviceLinkInvoke } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import type { LlamaCppDownloadPorts } from '../../../../desktop/src/main/local-model-runtime/llamaCppDownloads.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostLlamaCppRuntime } from '../../assembly/llama-cpp.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import type { HostIpcBinding, HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { captureHostTaskWriteAdmission } from '../provisional-session-commit.js';

type Runtime = ReturnType<typeof createHostLlamaCppRuntime>;
type Ports = Pick<Parameters<typeof createHostLlamaCppRuntime>[0], 'profileDir' | 'admission' | 'hasActiveTurn'> & {
  runtime: Runtime;
  captureDocument(context: HostIpcHandlerContext): RequestDocumentScope | null;
  downloads(check: () => void): LlamaCppDownloadPorts;
};
const errors = new Set([
  'DOWNLOAD_NETWORK', 'DOWNLOAD_TIMEOUT', 'DOWNLOAD_BLOCKED', 'DOWNLOAD_NOT_FOUND', 'DOWNLOAD_SIZE', 'DOWNLOAD_FAILED',
  'BUSY', 'RUNTIME_OWNED_ELSEWHERE', 'DISK_SPACE', 'UNSUPPORTED', 'INVALID_MODEL',
  'MODEL_NOT_FOUND', 'MODEL_INCOMPLETE', 'DOWNLOAD_CHECKSUM', 'DOWNLOAD_FORBIDDEN', 'RELEASE_UNAVAILABLE',
  'PORT_CONFLICT', 'NOT_INSTALLED', 'START_FAILED', 'START_TIMEOUT', 'STOP_TIMEOUT',
  'PROVIDER_CONFLICT', 'OWNER_CHANGED', 'OPERATION_CANCELLED',
]);

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Original model window required');
}
function busy(): never {
  throw new Error('BUSY');
}
function failure(error: unknown): never {
  if (error instanceof Error && 'code' in error && error.code === 'PERMISSION_DENIED') deny();
  const reason = error instanceof Error ? error.message.replace(/^\[PRECONDITION_FAILED\] /, '') : '';
  const message = error instanceof Error && error.name === 'AbortError' ? 'OPERATION_CANCELLED'
    : errors.has(reason) ? reason : 'LLAMACPP_OPERATION_FAILED';
  throwIpcError(message === 'INVALID_MODEL' ? 'INVALID_PARAMS' : 'PRECONDITION_FAILED', message);
}

export function createLlamaCppWindowCore(ports: Ports) {
  const { runtime, admission } = ports;
  const bindings = runtime.family.bind();
  const root = realpathSync.native(ports.profileDir);
  const identity = statSync(root, { bigint: true });
  const pending = new Set<Promise<unknown>>();
  const retired = new AbortController();
  let job: { kind: 'start' | 'install' | 'download'; original: DocumentRegistration; cancel: AbortController; done: Promise<void> } | undefined;
  let preflights = 0;
  let stopping = false;
  function profile() {
    if (retired.signal.aborted || realpathSync.native(ports.profileDir) !== root) deny();
    const now = statSync(root, { bigint: true });
    if (!identity.ino || !now.isDirectory() || identity.ino !== now.ino || identity.dev !== now.dev) deny();
  }

  function capture(ctx: HostIpcHandlerContext) {
    if (ctx.caller !== 'local' || isDeviceLinkInvoke() || !ctx.callerDocument || !ctx.registerReplyCheck ||
        !ctx.assertCallerAuthorized || !ctx.onReplyFinished) deny();
    const lease = ports.captureDocument(ctx) ?? deny();
    const life = getHostDocumentLifetime(ctx);
    const original = lease.registration;
    const db = getCurrentDbClientSnapshot();
    const signal = AbortSignal.any([life, lease.signal, original.signal, ctx.signal, retired.signal]);
    const admitted = captureHostTaskWriteAdmission(admission, ctx);
    const delivery = () => {
      profile();
      if (signal.aborted || !db || !ctx.owner.dataOwnerId || db.userId !== ctx.owner.dataOwnerId ||
          db !== getCurrentDbClientSnapshot() || getHostDocumentLifetime(ctx) !== life || isDeviceLinkInvoke() ||
          original !== lease.registration || original.document !== ctx.callerDocument ||
          original.owner.dataOwnerId !== ctx.owner.dataOwnerId || original.owner.ownerGeneration !== ctx.owner.ownerGeneration) deny();
      lease.assertCurrent();
    };
    const check = () => { delivery(); admitted(); };
    check();
    ctx.registerReplyCheck(() => { try { delivery(); return true; } catch { return false; } });
    const owns = (entry: NonNullable<typeof job>) => entry.original.connection === original.connection &&
      entry.original.document === original.document && entry.original.signal === original.signal;
    return { original, check, delivery, owns, caller: { ...ctx, signal, assertCallerAuthorized: check } };
  }

  type Request = ReturnType<typeof capture>;
  function bind(run: (req: Request, args: readonly unknown[]) => Promise<unknown>): HostIpcBinding {
    return (args, ctx) => {
      const work = Promise.resolve().then(async () => {
        const request = capture(ctx);
        const result = await run(request, args);
        request.delivery();
        return result;
      }).catch(failure);
      pending.add(work);
      return work.finally(() => pending.delete(work));
    };
  }

  function exclusive(kind: 'start' | 'install' | 'download') {
    return bind(async (req, [value]) => {
      if (job || stopping || preflights || (kind === 'start' && ports.hasActiveTurn())) busy();
      const cancel = new AbortController();
      const done = Promise.withResolvers<void>();
      job = { kind, original: req.original, cancel, done: done.promise };
      const caller = { ...req.caller, signal: AbortSignal.any([req.caller.signal, cancel.signal]) };
      try {
        if (kind === 'start') return await bindings['maker:llamacpp:start']([], caller);
        const downloads = ports.downloads(() => { caller.signal.throwIfAborted(); req.check(); });
        if (kind === 'install') return await runtime.transfer(caller, downloads);
        const input = value as { repo?: unknown; file?: unknown } | null;
        if (!validLlamaCppRepo(input?.repo) || !validLlamaCppFile(input?.file)) throw new Error('INVALID_MODEL');
        return await runtime.transfer(caller, downloads, { repo: input.repo, file: input.file });
      } finally {
        job = undefined;
        done.resolve();
      }
    });
  }

  const handlers = {
    'maker:llamacpp:status': bind(async req => {
      const before = job;
      const snapshot = await bindings['maker:llamacpp:status']([], req.caller);
      if (!before || before !== job || !req.owns(before)) delete snapshot.operation;
      return snapshot;
    }),
    'maker:llamacpp:ensure': bind(async req => {
      if (job || stopping) busy();
      return bindings['maker:llamacpp:ensure']([], req.caller);
    }),
    'maker:llamacpp:download': exclusive('download'),
    'maker:llamacpp:install': exclusive('install'),
    'maker:llamacpp:start': exclusive('start'),
    'maker:llamacpp:cancel': bind(async (req, [action = 'cancel']) => {
      const active = job;
      if (!active) return;
      if (!req.owns(active)) deny();
      if (action !== 'cancel') return bindings['maker:llamacpp:cancel']([action], req.caller);
      active.cancel.abort();
      await active.done;
    }),
    'maker:llamacpp:stop': bind(async req => {
      if (job && !req.owns(job)) deny();
      if (stopping || preflights || ports.hasActiveTurn()) busy();
      stopping = true;
      try {
        if (job) {
          job.cancel.abort();
          await job.done;
        }
        req.check();
        if (ports.hasActiveTurn()) busy();
        return await bindings['maker:llamacpp:stop']([], req.caller);
      } finally { stopping = false; }
    }),
  };
  return {
    handlers, onExecutorAttach: runtime.onExecutorAttach,
    async preflight(input: Parameters<Runtime['preflight']>[0]) {
      if (input.remoteHostId || input.providerId !== MANAGED_LLAMACPP_PROVIDER_ID) return;
      profile();
      if (stopping || (job && job.kind !== 'download')) busy();
      const reuseOnly = job?.kind === 'download';
      preflights++;
      const signal = input.signal ? AbortSignal.any([input.signal, retired.signal]) : retired.signal;
      const task = runtime.preflight({ ...input, signal }, reuseOnly ? { reuseOnly: true } : undefined);
      pending.add(task);
      try { await task; }
      finally { preflights--; pending.delete(task); }
    },
    async hold() {
      job?.cancel.abort();
      if (!ports.hasActiveTurn()) await runtime.prepareDesktopHold();
      await Promise.allSettled([...pending]);
    },
    async close() {
      retired.abort();
      try { await runtime.close(); }
      finally { await Promise.allSettled([...pending]); }
    },
  };
}
