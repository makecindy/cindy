import path from 'node:path';
import { lstat, mkdir } from 'node:fs/promises';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { MANAGED_LLAMACPP_PROVIDER_ID } from '../../../desktop/src/shared/llamaCpp.js';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { createWindowsLlamaRecovery } from '../../../desktop/src/main/local-model-runtime/windowsLlamaRecovery.js';
import type { LlamaCppDownloadInput } from '../../../desktop/src/shared/llamaCpp.js';
import type { LlamaCppDownloadPorts } from '../../../desktop/src/main/local-model-runtime/llamaCppDownloads.js';
import { createLlamaCppService } from '../../../desktop/src/main/local-model-runtime/llamaCppService.js';
import { createLlamaCppActions } from '../../../desktop/src/main/local-model-runtime/llamaCppIpcCore.js';
import { localGpuMemory } from '../../../desktop/src/main/local-model-runtime/localHostGpu.js';
import { localRuntimeArch } from '../../../desktop/src/main/local-model-runtime/runtimeArch.js';
import { assertManagedLlamaCppProvider, ensureManagedLlamaCppProvider } from '../../../desktop/src/main/local-model-runtime/managedLlamaCppProvider.js';
import { readModelContextLimits } from '../../../desktop/src/main/maker-host/model-context-limit-store.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import type { HostFamilyAssembly } from './context.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { HostIpcBinding, HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { createDesktopProcessPresence, type DesktopIdentity } from '../platform/desktop-process-presence.js';

interface RuntimePorts {
  profileDir: string;
  admission: HostTaskWriteAdmissionDeps;
  refreshCatalog(check: () => void): Promise<unknown>;
  broadcastChanged(owner: HostIpcHandlerContext['owner']): void;
  hasActiveTurn(): boolean;
  createService?: () => ReturnType<typeof createLlamaCppService>;
  validateProvider?: () => Promise<void>;
  isRetired?: (identity: DesktopIdentity) => boolean;
}

export function createHostLlamaCppRuntime(ports: RuntimePorts) {
  const root = path.join(ports.profileDir, 'llamacpp-runtime');
  const validate = ports.validateProvider ?? assertManagedLlamaCppProvider;
  const make = ports.createService ?? (() => createLlamaCppService(ports.profileDir, readModelContextLimits, validate,
    undefined, process.platform === 'win32' ? createWindowsLlamaRecovery() : undefined));
  let service: ReturnType<typeof make> | undefined;
  let cleanup: Promise<void> | undefined;
  let generation = 0;
  let closed = false;
  let needsDrain = false;
  const writes = new Set<Promise<unknown>>();
  const current = () => service ??= make();

  function drain() {
    if (cleanup) return cleanup;
    generation++;
    const previous = service;
    const pending = [...writes];
    cleanup = (async () => {
      await previous?.dispose();
      await Promise.allSettled(pending);
      service = undefined;
      needsDrain = false;
    })().catch(error => {
      needsDrain = true;
      throw error;
    }).finally(() => { cleanup = undefined; });
    return cleanup;
  }

  const presence = createDesktopProcessPresence(() => {
    void drain().catch(() => {
      createLogger('host-llamacpp').warn('unable to finish stopping the managed runtime');
    });
  }, ports.isRetired);

  async function checkLayout() {
    await Promise.all(['', 'current.json', 'server-owner.json', 'models', 'models.ini', 'cache'].map(async name => {
      const info = await lstat(path.join(root, name)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (info?.isSymbolicLink()) throwIpcError('PRECONDITION_FAILED', 'RUNTIME_OWNED_ELSEWHERE');
    }));
  }

  function scope(caller: Pick<HostIpcHandlerContext, 'owner' | 'signal' | 'assertCallerAuthorized'>) {
    const admitted = captureHostTaskWriteAdmission(ports.admission, caller);
    const version = generation;
    const db = getCurrentDbClientSnapshot();
    const active = () => !ports.admission.isOwnerBoundaryPending() &&
      matchesHostIpcOwnerStamp(caller.owner, ports.admission.readOwnerStamp()) &&
      db === getCurrentDbClientSnapshot() && (!db || db.userId === caller.owner.dataOwnerId);
    const check = () => {
      admitted();
      caller.assertCallerAuthorized?.();
      if (!active()) throwIpcError('OWNER_CHANGED', 'Active account changed');
      if (version !== generation || closed || cleanup || needsDrain) throwIpcError('PRECONDITION_FAILED', 'BUSY');
    };
    function write<T>(operation: (assertWritable: () => void) => Promise<T>) {
      check();
      const result = (async () => {
        await checkLayout();
        check();
        await mkdir(root, { recursive: true });
        check();
        return withCrossProcessLock(path.join(root, 'runtime-writer.lock'),
          { label: 'llamacpp writer', waitMs: 0, beforeAttempt: check }, async lock => {
            check();
            if (!lock.held) throwIpcError('PRECONDITION_FAILED', 'BUSY');
            return operation(check);
          }, caller.signal);
      })();
      writes.add(result);
      return result.finally(() => writes.delete(result));
    }
    caller.signal.throwIfAborted();
    if (!active()) throwIpcError('OWNER_CHANGED', 'Active account changed');
    if (closed || cleanup) throwIpcError('PRECONDITION_FAILED', 'BUSY');
    const runtime = current();
    const assertExecutor = () => {
      check();
      if (!presence.hasExecutor()) throwIpcError('PRECONDITION_FAILED', 'LOCAL_LLAMACPP_NOT_READY');
    };
    const start = async (reload = false) => {
      assertExecutor();
      await runtime.start(reload, assertExecutor, write, caller.signal);
      assertExecutor();
    };
    const snapshot = async () => {
      await checkLayout();
      return runtime.snapshot();
    };
    const actions = createLlamaCppActions({
      active,
      canReconcile() {
        try { check(); return !writes.size; }
        catch { return false; }
      },
      service: { ...runtime, snapshot, start, stop: () => runtime.stop(undefined, check, write) },
      refreshCatalog: () => { check(); return ports.refreshCatalog(check); },
      broadcastChanged: () => { check(); ports.broadcastChanged(caller.owner); },
      ensureProvider: (models, stillActive, catalog) => ensureManagedLlamaCppProvider(models, stillActive, catalog, write),
      gpuMemory: () => localGpuMemory(),
      arch: () => localRuntimeArch(),
    });
    async function transfer(downloads: LlamaCppDownloadPorts, input?: LlamaCppDownloadInput) {
      await write(async verify => {
        const guarded = {
          ...downloads,
          fetch: (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
            verify();
            return downloads.fetch(url, init);
          },
        };
        if (input) await runtime.download(input, guarded, verify, caller.signal);
        else await runtime.install(guarded, verify, caller.signal);
      });
      if (input && active() && !caller.signal.aborted && version === generation && !cleanup && !closed) {
        await actions.publishModels();
      }
    }
    return { actions, start, snapshot, check, assertExecutor, transfer };
  }

  async function startScope(caller: Pick<HostIpcHandlerContext, 'owner' | 'signal' | 'assertCallerAuthorized'>) {
    const admitted = captureHostTaskWriteAdmission(ports.admission, caller);
    admitted();
    if (cleanup || needsDrain) await (cleanup ?? drain());
    admitted();
    return scope(caller);
  }

  const bindings = {
    'maker:llamacpp:status': async (_, ctx) => scope(ctx).actions.status(),
    'maker:llamacpp:ensure': async (_, ctx) => {
      const request = scope(ctx);
      request.check();
      return request.actions.ensure();
    },
    'maker:llamacpp:start': async (_, ctx) => (await startScope(ctx)).actions.start(),
    'maker:llamacpp:stop': async (_, ctx) => scope(ctx).actions.stop(),
    'maker:llamacpp:cancel': async ([action], ctx) => {
      const request = scope(ctx);
      request.check();
      request.actions.cancel(action);
    },
  } satisfies Record<string, HostIpcBinding>;

  return {
    transfer(ctx: HostIpcHandlerContext, downloads: LlamaCppDownloadPorts, input?: LlamaCppDownloadInput) {
      return scope(ctx).transfer(downloads, input);
    },
    family: {
      family: 'maker-llamacpp',
      resultFields: {},
      bind: () => bindings,
      replyChannels: ['maker:llamacpp:status', 'maker:llamacpp:ensure', 'maker:llamacpp:start', 'maker:llamacpp:stop', 'maker:llamacpp:cancel'],
      replyScope: () => {
        const owner = ports.admission.readOwnerStamp();
        return () => !ports.admission.isOwnerBoundaryPending() && matchesHostIpcOwnerStamp(owner, ports.admission.readOwnerStamp());
      },
    } satisfies HostFamilyAssembly,
    onExecutorAttach: presence.attach,
    async preflight(input: { providerId: string; remoteHostId: string | null; signal?: AbortSignal }) {
      if (input.remoteHostId || input.providerId !== MANAGED_LLAMACPP_PROVIDER_ID) return;
      const caller = { owner: ports.admission.readOwnerStamp(), signal: input.signal ?? new AbortController().signal };
      const request = await startScope(caller);
      request.assertExecutor();
      await validate();
      request.assertExecutor();
      if ((await request.snapshot()).running) { request.assertExecutor(); return; }
      await request.start();
    },
    async prepareDesktopHold() {
      if (service && ports.hasActiveTurn()) throwIpcError('PRECONDITION_FAILED', 'BUSY');
      await drain();
    },
    async close() {
      closed = true;
      presence.close();
      await drain();
    },
  };
}
