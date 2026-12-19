import { realpathSync, statSync } from 'node:fs';
import { isDeviceLinkInvoke } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { MANAGED_OLLAMA_PROVIDER_ID, canonicalOllamaModelRef, normalizeOllamaPullName } from '../../../../desktop/src/shared/localModelRuntime.js';
import { PullAbortedError, PullBusyError, type LocalModelService } from '../../../../desktop/src/main/local-model-runtime/service.js';
import { createModelWrites } from '../../../../desktop/src/main/local-model-runtime/ollamaOwnershipCore.js';
import { readManagedOllamaProvider } from '../../../../desktop/src/main/local-model-runtime/managedOllamaProvider.js';
import { stopManagedSidecar } from '../../../../desktop/src/main/local-model-runtime/ollamaSidecar.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { modelProgressSender } from '../../ipc/modelProgressCore.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createDesktopProcessPresence, type DesktopIdentity } from '../../platform/desktop-process-presence.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';
import type { HostManagedModelPreflight } from '../pi-native-providers.js';

type Ports = {
  profileDir: string;
  service: LocalModelService;
  admission: HostTaskWriteAdmissionDeps;
  hasActiveTurn(): boolean;
  captureDocument(context: HostIpcHandlerContext): RequestDocumentScope | null;
  refreshCatalog(check: () => void): Promise<unknown>;
  broadcastChanged(): void;
};
type Action = 'status' | 'start' | 'list' | 'ensure' | 'pull' | 'delete' | 'abort' | 'discard-paused' | 'install' | 'install-abort';

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Original model window required');
}
function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'LOCAL_OLLAMA_NOT_READY');
}
function nameOf(raw: unknown) {
  const name = typeof raw === 'string' && normalizeOllamaPullName(raw);
  if (!name) throwIpcError('INVALID_PARAMS', 'invalid ollama model name');
  return name;
}

export function createOllamaWindowCore(ports: Ports) {
  const { service, admission } = ports;
  const root = realpathSync.native(ports.profileDir);
  const identity = statSync(root, { bigint: true });
  const pending = new Set<Promise<unknown>>();
  type Job = { original: DocumentRegistration; probing: boolean; stopped?: 'pause' | 'cancel' };
  const jobs = new Map<string, Job>();
  let epoch = new AbortController();
  let retired = false;
  let draining: Promise<void> | undefined;
  const presence = createDesktopProcessPresence(() => { void hold(); });
  const writes = createModelWrites(() => {
    const { dataOwnerId, ownerGeneration } = admission.readOwnerStamp();
    return { dataOwnerId, generation: ownerGeneration };
  }, check => (check as () => void)());

  function profile() {
    if (retired || realpathSync.native(ports.profileDir) !== root) deny();
    const now = statSync(root, { bigint: true });
    if (!identity.ino || !now.isDirectory() || identity.ino !== now.ino || identity.dev !== now.dev) deny();
  }
  function track<T>(task: Promise<T>) {
    pending.add(task);
    return task.finally(() => pending.delete(task));
  }
  function hold() {
    if (draining) return draining;
    epoch.abort();
    draining = Promise.allSettled([...pending]).then(() => {
      if (retired || !ports.hasActiveTurn()) stopManagedSidecar();
      if (!retired) epoch = new AbortController();
    }).finally(() => { draining = undefined; });
    return draining;
  }
  function capture(ctx: HostIpcHandlerContext) {
    if (ctx.caller !== 'local' || isDeviceLinkInvoke() || !ctx.callerDocument || !ctx.registerReplyCheck ||
        !ctx.assertCallerAuthorized || !ctx.onReplyFinished) deny();
    const lease = ports.captureDocument(ctx) ?? deny();
    const life = getHostDocumentLifetime(ctx);
    const original = lease.registration;
    const send = modelProgressSender(original) ?? deny();
    const db = getCurrentDbClientSnapshot();
    const signal = AbortSignal.any([life, lease.signal, original.signal, ctx.signal]);
    function delivery() {
      profile();
      if (signal.aborted || !db || !ctx.owner.dataOwnerId || db.userId !== ctx.owner.dataOwnerId ||
          db !== getCurrentDbClientSnapshot() || getHostDocumentLifetime(ctx) !== life || isDeviceLinkInvoke() ||
          original !== lease.registration || original.document !== ctx.callerDocument ||
          original.owner.dataOwnerId !== ctx.owner.dataOwnerId || original.owner.ownerGeneration !== ctx.owner.ownerGeneration ||
          modelProgressSender(original) !== send) deny();
      lease.assertCurrent();
    }
    delivery();
    ctx.registerReplyCheck(() => { try { delivery(); return true; } catch { return false; } });
    return { original, delivery, signal, send };
  }
  async function execute(action: Action, args: readonly unknown[], ctx: HostIpcHandlerContext & { modelOperationId?: string }) {
    const { original, delivery, signal, send } = capture(ctx);
    if (action === 'status') return service.status();
    const admit = captureHostTaskWriteAdmission(admission, ctx);
    const check = () => {
      delivery();
      admit();
      if (!presence.hasExecutor() || draining) unavailable();
    };
    return writes(check, async (scope, verify) => {
      const refresh = async () => {
        verify();
        await ports.refreshCatalog(verify);
        verify();
        ports.broadcastChanged();
      };
      const ready = async () => {
        const status = await service.status();
        verify();
        if (status.kind !== 'ready' && status.kind !== 'pulling') unavailable();
      };
      const managed = async (result: Awaited<ReturnType<LocalModelService['ensureProvider']>>) => {
        if (!result.ok) throwIpcError('PRECONDITION_FAILED', 'managed provider id conflict');
        await refresh();
        return { ok: true, created: result.created };
      };
      const owns = (key: string) => jobs.get(key)?.original === original;
      const keyOf = (name: string) => 'pull:' + canonicalOllamaModelRef(name);
      if (action === 'start') return service.start(scope);
      if (action === 'list') {
        const result = await service.list(scope);
        verify();
        if (result.catalogDirty) await refresh();
        const pulls = result.pulls.filter(p => p.phase === 'paused' || owns(keyOf(p.name)));
        return { ...result, pulls, pull: pulls[0] ?? null };
      }
      if (action === 'ensure') {
        await ready();
        return managed(await service.ensureProvider(scope));
      }
      if (action === 'abort') {
        const name = nameOf(args[1]);
        const job = jobs.get(keyOf(name));
        if (!job || job.original !== original || (args[0] !== 'pause' && args[0] !== 'cancel')) deny();
        if (job.probing) {
          if (job.stopped || args[0] === 'pause') throw new PullBusyError();
          job.stopped = args[0];
          return { ok: true };
        }
        return service.abortPull(args[0], name, scope);
      }
      if (action === 'install-abort') {
        if (!owns('install')) deny();
        return service.abortInstall(scope);
      }
      if (action === 'delete' || action === 'discard-paused') {
        const name = nameOf(args[0]);
        const key = keyOf(name);
        if (jobs.has(key)) throw new PullBusyError();
        if (action === 'delete') {
          await ready();
          if (jobs.has(key)) throw new PullBusyError();
          return managed(await service.deleteInstalled(name, scope));
        }
        await service.discardPaused(name, scope);
        await refresh();
        return { ok: true };
      }
      const operation = ctx.modelOperationId ?? deny();
      const name = action === 'pull' ? nameOf(args[0]) : '';
      const key = name ? keyOf(name) : 'install';
      if (jobs.has(key)) throw new PullBusyError();
      const job: Job = { original, probing: action === 'pull' };
      jobs.set(key, job);
      const current = () => jobs.get(key) === job && scope.ownerStillActive?.();
      try {
        if (action === 'install') {
          if ((args[0] as { consent?: unknown })?.consent !== true) throwIpcError('INVALID_PARAMS', 'consent is required');
          scope.installation = value => { if (current()) send(operation, 'install', value); };
          const status = await service.installRuntime(scope);
          verify();
          if (status.kind !== 'ready') return { ok: true, status };
          return { ...await managed(await service.ensureProvider(scope)), status };
        }
        scope.pulling = value => { if (current() && keyOf(value.name) === key) send(operation, 'pull', value); };
        await ready();
        job.probing = false;
        if (job.stopped) return { ok: true, stopped: job.stopped };
        await service.pull(name, scope);
        await refresh();
        return { ok: true };
      } catch (error) {
        if (error instanceof PullAbortedError) return { ok: true, stopped: error.reason };
        throw error;
      } finally {
        jobs.delete(key);
      }
    }, AbortSignal.any([signal, epoch.signal]));
  }

  const preflight: HostManagedModelPreflight = async input => {
    if (input.remoteHostId || input.providerId !== MANAGED_OLLAMA_PROVIDER_ID) return;
    const owner = admission.readOwnerStamp();
    const db = getCurrentDbClientSnapshot();
    const signal = input.signal ? AbortSignal.any([input.signal, epoch.signal]) : epoch.signal;
    const admitted = captureHostTaskWriteAdmission(admission, { owner, signal });
    function check() {
      profile();
      admitted();
      if (draining || !presence.hasExecutor() || !db || !db.userId || db.userId !== owner.dataOwnerId ||
          db !== getCurrentDbClientSnapshot()) unavailable();
    }
    return track(writes(check, async (scope, verify) => {
      if (!await readManagedOllamaProvider()) unavailable();
      verify();
      if ((await service.start(scope)).kind !== 'ready' || !await readManagedOllamaProvider()) unavailable();
      verify();
    }, signal)).catch(unavailable);
  };

  return {
    preflight, hold,
    onExecutorAttach(identity: DesktopIdentity) {
      const off = presence.attach(identity);
      return () => { off(); if (!presence.hasExecutor()) void hold(); };
    },
    async handle(action: Action, args: readonly unknown[], ctx: HostIpcHandlerContext) {
      try { return await track(execute(action, args, ctx)); }
      catch (error) {
        if (error instanceof PullBusyError || (error instanceof Error && 'code' in error && error.code === 'SESSION_RUNNING'))
          throwIpcError('SESSION_RUNNING', 'Ollama resources busy');
        if (error instanceof Error && 'code' in error && error.code === 'PERMISSION_DENIED') deny();
        if (error instanceof Error && 'code' in error && error.code === 'INVALID_PARAMS')
          throwIpcError('INVALID_PARAMS', 'Invalid model operation');
        unavailable();
      }
    },
    async close() {
      retired = true;
      presence.close();
      await Promise.all([hold(), writes.close()]);
    },
  };
}
