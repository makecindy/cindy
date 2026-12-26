import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { HostPromptDocumentTarget } from '../../host-confirmations.js';
import type { HostPluginWorkspacePlatform } from './pluginWorkspaceRequestsCore.js';

export interface HostPluginTaskFocusPorts {
  selectMainDocument(): HostPromptDocumentTarget | null;
  readOwnerStamp(): HostIpcOwnerStamp | null;
  platform(): Pick<HostPluginWorkspacePlatform, 'canOpenPluginWorkspace' | 'focusPluginTask'> | null | undefined;
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
}

export interface HostPluginTaskFocus {
  available(): boolean;
  focus(sessionId: string): Promise<boolean>;
  close(): void;
}

export function createHostPluginTaskFocus(ports: HostPluginTaskFocusPorts): HostPluginTaskFocus {
  const stop = new AbortController();
  const originalWindow = () => {
    const owner = ports.readOwnerStamp();
    const document = ports.selectMainDocument();
    const platform = ports.platform();
    if (stop.signal.aborted || !owner?.dataOwnerId || !document || document.registration.signal.aborted
      || !matchesHostIpcOwnerStamp(document.registration.owner, owner) || !platform?.canOpenPluginWorkspace()) return null;
    return { owner, document, platform };
  };
  return {
    available: () => originalWindow() !== null,
    async focus(sessionId) {
      const found = originalWindow();
      if (!found) return false;
      const signal = AbortSignal.any([stop.signal, found.document.registration.signal]);
      try {
        const reply = await found.platform.focusPluginTask({
          documentId: found.document.registration.document,
          ownerGeneration: found.owner.ownerGeneration,
          sessionId,
        }, signal);
        reply.assertCurrent();
        return true;
      } catch (error) {
        ports.log?.warn('plugin task focus failed', { err: error instanceof Error ? error.message : String(error) });
        return false;
      }
    },
    close() {
      stop.abort();
    },
  };
}
