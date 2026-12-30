import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';

import { GhostChangeChecksSlot, type ChangeCheckPush } from '../../../desktop/src/main/cindy-brain/changeChecksSlot.js';
import { hasConversationChanges } from '../../../desktop/src/main/localDb/historyChangeCheck.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';

export interface HostPluginChangeChecksPorts {
  owner(): HostIpcOwnerStamp | null;
  list(): InstalledGhost[];
  isDbOwnerCurrent(): boolean;
  wake(ghost: InstalledGhost): Promise<boolean>;
  deliver(id: string, payload: ChangeCheckPush): Promise<boolean>;
  readTool(providerId: string, tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  conversationChanges?(from: number, to: number): Promise<boolean>;
  now?(): number;
  timeoutMs?: number;
}

export interface HostPluginChangeChecks {
  request(callerId: string, payload: unknown): Promise<unknown>;
  result(senderId: string, payload: unknown): void;
  cancelFor(pluginId: string): void;
  dispose(): void;
}

export function createHostPluginChangeChecks(ports: HostPluginChangeChecksPorts): HostPluginChangeChecks {
  const readConversationChanges = ports.conversationChanges ?? hasConversationChanges;
  let slot: GhostChangeChecksSlot;
  const unanswered = (providerId: string, requestId: string) =>
    slot.result(providerId, { requestId, state: 'unknown' });
  slot = new GhostChangeChecksSlot({
    owner: () => {
      const stamp = ports.owner();
      return stamp?.dataOwnerId ? JSON.stringify([stamp.dataOwnerId, stamp.ownerGeneration]) : null;
    },
    list: () => ports.list(),
    wake: async ghost => {
      if (!await ports.wake(ghost)) throw new Error('PLUGIN_UNAVAILABLE');
    },
    send: (id, payload) => {
      void ports.deliver(id, payload).then(
        delivered => { if (!delivered) unanswered(id, payload.requestId); },
        () => unanswered(id, payload.requestId),
      );
      return true;
    },
    readTool: (providerId, tool, args, signal) => ports.readTool(providerId, tool, args, signal),
    conversationChanges: async (from, to) => {
      if (!ports.isDbOwnerCurrent()) throw new Error('DB_OWNER_CHANGED');
      const changed = await readConversationChanges(from, to);
      if (!ports.isDbOwnerCurrent()) throw new Error('DB_OWNER_CHANGED');
      return changed;
    },
    ...(ports.now ? { now: ports.now } : {}),
    ...(ports.timeoutMs !== undefined ? { timeoutMs: ports.timeoutMs } : {}),
  });
  return {
    request: (callerId, payload) => slot.request(callerId, payload),
    result: (senderId, payload) => slot.result(senderId, payload),
    cancelFor: pluginId => slot.cancelFor(pluginId),
    dispose: () => slot.dispose(),
  };
}
