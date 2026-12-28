import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { NativePluginUiState } from '../../../desktop/src/main/mcp-apps/nativeState.js';
import { parsePluginUiInterests, parsePluginUiUpdates } from '../../../desktop/src/main/mcp-apps/pluginUiInterests.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { getApprovedGhostHostUi, ghostInstallApprovalToken, type InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { PluginUiControlState, PluginUiInterest, PluginUiStateChange } from '../../../desktop/src/shared/pluginUi.js';

export interface PluginNativeUiDocument {
  readonly key: object;
  readonly owner: HostIpcOwnerStamp;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  send(epoch: string, updates: PluginUiStateChange[]): boolean;
}

export interface HostPluginNativeUiPorts {
  owner(): HostIpcOwnerStamp | null;
  ghost(instanceId: string): InstalledGhost | undefined;
  deliver(instanceId: string, message: { type: 'ui-consumers'; consumers: PluginUiInterest[] }): void;
}

export const pluginNativeUiOwnerKey = (stamp: HostIpcOwnerStamp | null | undefined) =>
  stamp?.dataOwnerId ? JSON.stringify([stamp.dataOwnerId, stamp.ownerGeneration]) : null;

const EPOCH = /^(0|[1-9]\d{0,15})$/;
const UNAVAILABLE_OWNER = '\0unavailable';

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'MCP_APP_VIEW_UNAVAILABLE');
}

function allowedContribution(ghost: InstalledGhost | undefined, id: string) {
  return ghost && getApprovedGhostHostUi(ghost)?.contributions?.find(item =>
    item.id === id && item.position !== 'message.body' && item.position !== 'tool.body');
}

export function createHostPluginNativeUi(ports: HostPluginNativeUiPorts) {
  const documents = new Map<string, { document: PluginNativeUiDocument; epoch: number }>();
  const callers = new WeakMap<object, string>();
  const authorities = new Map<string, object>();
  let sequence = 0;
  let closed = false;

  function authority(interest: PluginUiInterest) {
    if (closed) return undefined;
    const ghost = ports.ghost(interest.instanceId);
    if (!ghost || !allowedContribution(ghost, interest.id)) return undefined;
    const key = JSON.stringify([interest.instanceId, ghostInstallApprovalToken(ghost.approval), interest.id]);
    let value = authorities.get(key);
    if (!value) authorities.set(key, value = Object.freeze({ key }));
    return value;
  }

  const state = new NativePluginUiState({
    initialRevision: Date.now() * 1000,
    owner: () => (closed ? null : pluginNativeUiOwnerKey(ports.owner())) ?? UNAVAILABLE_OWNER,
    isSessionBadge: (instance, id) => allowedContribution(ports.ghost(instance), id)?.position === 'session.badge',
    authority,
    demand(instance, consumers) {
      if (!closed) ports.deliver(instance, { type: 'ui-consumers', consumers });
    },
    send(caller, epoch, updates) {
      const entry = documents.get(caller);
      if (!entry || entry.document.signal.aborted || String(entry.epoch) !== epoch) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
      try { entry.document.assertCurrent(); } catch { return; }
      entry.document.send(epoch, updates);
    },
  });

  function release(caller: string) {
    if (!documents.has(caller)) return;
    documents.delete(caller);
    state.release(caller);
  }

  return {
    subscribe(document: PluginNativeUiDocument, epoch: unknown, entries: unknown): { updates: PluginUiStateChange[] } {
      if (closed || typeof epoch !== 'string' || !EPOCH.test(epoch)) throwIpcError('INVALID_PARAMS', 'MCP_APP_INVALID_REQUEST');
      let parsed: PluginUiInterest[];
      try { parsed = parsePluginUiInterests(entries); } catch { throwIpcError('INVALID_PARAMS', 'MCP_APP_INVALID_REQUEST'); }
      document.assertCurrent();
      const owner = pluginNativeUiOwnerKey(document.owner);
      if (document.signal.aborted || !owner || owner !== pluginNativeUiOwnerKey(ports.owner())) unavailable();
      let caller = callers.get(document.key);
      if (!caller) {
        caller = `document:${++sequence}`;
        callers.set(document.key, caller);
        const assigned = caller;
        document.signal.addEventListener('abort', () => release(assigned), { once: true });
      }
      const next = Number(epoch);
      const previous = documents.get(caller);
      if (previous && next <= previous.epoch) throwIpcError('PRECONDITION_FAILED', 'MCP_APP_STALE_INTEREST');
      documents.set(caller, { document, epoch: next });
      const updates = state.subscribe(caller, epoch, parsed);
      if (document.signal.aborted) {
        release(caller);
        unavailable();
      }
      return { updates };
    },
    snapshot(key: object, interest: PluginUiInterest): PluginUiControlState | undefined {
      const caller = callers.get(key);
      return closed || !caller || !documents.has(caller) ? undefined : state.snapshot(caller, interest);
    },
    consumers(instanceId: string): PluginUiInterest[] | undefined {
      return closed ? undefined : state.consumers(instanceId);
    },
    publish(instanceId: string, payload: unknown) {
      if (closed) unavailable();
      const updates = parsePluginUiUpdates(instanceId, payload);
      return { ok: true, observed: updates.map(input => state.publish(instanceId, input.id, input.target, () => input.state)) };
    },
    close() {
      closed = true;
      for (const caller of [...documents.keys()]) release(caller);
      authorities.clear();
    },
  };
}

export type HostPluginNativeUi = ReturnType<typeof createHostPluginNativeUi>;
