import os from 'node:os';
import { MANAGED_LLAMACPP_PROVIDER_ID } from '../../shared/llamaCpp.js';
import { resolveLlamaCppCatalog, resolveLlamaCppModelLists } from '../../shared/llamaCppCatalog.js';
import { getActiveCatalog, getActiveLocalModelCatalog } from '../maker-host/active-catalog.js';
import { customProviderExists } from '../maker-host/custom-provider-store.js';
import { ensureManagedLlamaCppProvider } from './managedLlamaCppProvider.js';
import type { LlamaCppService } from './llamaCppService.js';
import type { LocalGpuMemory } from '../../shared/localModelRuntime.js';
import { localGpuMemory } from './localHostGpu.js';
import { localRuntimeArch } from './runtimeArch.js';

export function createLlamaCppActions(deps: {
  service: Pick<LlamaCppService, 'start' | 'snapshot' | 'stop' | 'pause' | 'resume' | 'cancel'>;
  active: () => boolean;
  refreshCatalog(): Promise<unknown> | void;
  broadcastChanged(): void;
  getLocalCatalog?: () => unknown;
  canReconcile?: () => boolean;
  ensureProvider?: typeof ensureManagedLlamaCppProvider;
  gpuMemory?: () => Promise<LocalGpuMemory | undefined>;
  arch?: () => string;
}) {
  const { service, active, refreshCatalog, broadcastChanged, getLocalCatalog = getActiveLocalModelCatalog,
    ensureProvider = ensureManagedLlamaCppProvider, gpuMemory = localGpuMemory, arch = localRuntimeArch } = deps;
  function check() { if (!active()) throw new Error('OWNER_CHANGED'); }
  async function publishModels() {
    await ensureProvider((await service.snapshot()).models, active, resolveLlamaCppCatalog(getLocalCatalog()));
    check();
    await refreshCatalog();
    check();
    broadcastChanged();
  }
  async function ensure() {
    await ensureProvider(undefined, active);
    check();
    await refreshCatalog();
    check();
    broadcastChanged();
  }
  async function reconcile(snapshot: Awaited<ReturnType<typeof service.snapshot>>) {
    const changed = await ensureProvider(
      snapshot.models,
      active,
      resolveLlamaCppCatalog(getLocalCatalog()),
    );
    if (!active()) throw new Error('OWNER_CHANGED');
    const missingFromCatalog = !getActiveCatalog().providers.some(
      (provider) => provider.id === MANAGED_LLAMACPP_PROVIDER_ID,
    );
    if (
      changed ||
      (missingFromCatalog && (await customProviderExists(MANAGED_LLAMACPP_PROVIDER_ID)))
    ) {
      if (!active()) throw new Error('OWNER_CHANGED');
      await refreshCatalog();
      if (!active()) throw new Error('OWNER_CHANGED');
      broadcastChanged();
    }
  }
  async function status() {
    const snapshot = await service.snapshot();
    check();
    if (deps.canReconcile?.() !== false) await reconcile(snapshot);
    check();
    const gpu = await gpuMemory();
    check();
    const lists = resolveLlamaCppModelLists(
      { platform: process.platform, arch: arch(), totalmemBytes: os.totalmem(), ...(gpu ? { gpu } : {}) },
      getLocalCatalog(),
    );
    return {
      ...snapshot,
      ...lists,
      recommendation: { ...lists.recommendation, chip: os.cpus()[0]?.model },
    };
  }
  async function start() {
    await service.start(true);
    await publishModels();
  }
  function cancel(action: unknown = 'cancel') {
    if (action === 'pause') return service.pause();
    if (action === 'resume') return service.resume();
    if (action === 'cancel') return service.cancel();
    throw new Error('INVALID_MODEL');
  }
  return { ensure, status, start, stop: () => service.stop(), cancel, publishModels };
}
