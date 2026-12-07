import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { InstallProgressEvent, InstallResult } from './installService.js';

interface ActiveInstall {
  window: { isDestroyed(): boolean; send(channel: string, payload: InstallProgressEvent): void };
  document: { id: string; signal: AbortSignal };
  owner: HostIpcOwnerStamp;
  isTrusted(): boolean;
}

export function createNativeInstallProgress(ports: {
  readOwner(): HostIpcOwnerStamp;
  boundaryPending(): boolean;
}) {
  const active = new Map<string, Set<ActiveInstall>>();

  function deliver(install: ActiveInstall, progress: InstallProgressEvent, stamp: unknown): boolean {
    const { document, window, owner } = install;
    const current = ports.readOwner();
    if (document.signal.aborted || window.isDestroyed() || ports.boundaryPending() || !current.dataOwnerId
      || !matchesHostIpcOwnerStamp(owner, current) || !matchesHostIpcOwnerStamp(stamp, current) || !install.isTrusted()) return false;
    try { window.send('skillhub:install-progress', progress); } catch { return false; }
    return true;
  }

  return {
    async invoke(install: ActiveInstall, name: unknown, run: () => Promise<InstallResult>) {
      const document = install.document.id;
      const running = active.get(document) ?? new Set<ActiveInstall>();
      running.add(install);
      active.set(document, running);
      try {
        const result = await run();
        if (result.success && typeof result.name === 'string' && typeof result.version === 'string'
          && typeof result.absolutePath === 'string') {
          deliver(install, { phase: 'done', name: result.name, version: result.version, absolutePath: result.absolutePath }, install.owner);
        } else if (!result.success && typeof name === 'string' && typeof result.errorCode === 'string' && typeof result.message === 'string') {
          deliver(install, { phase: 'failed', name, errorCode: result.errorCode, message: result.message }, install.owner);
        }
        return result;
      } finally {
        running.delete(install);
        if (!running.size) active.delete(document);
      }
    },
    forward(payload: unknown, stamp: unknown) {
      const frame = payload as { document: string; progress: InstallProgressEvent } | null;
      if (!frame?.progress || frame.progress.phase === 'done' || frame.progress.phase === 'failed') return;
      for (const install of active.get(frame.document) ?? []) {
        if (deliver(install, frame.progress, stamp)) break;
      }
    },
  };
}
