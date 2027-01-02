import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { invokeRemoteResourceAction, type RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { isTransientRemoteError } from '@/device-link/remoteRetry';
import { BOT_GROUP_REMOTE_COLLECTION_ID } from '@cindy/maker-shared/botGroupChat';
import { isDeviceUnresponsiveRemoteError } from '@cindy/maker-shared/device-link-contract';
import { botGroupErrorCode, botGroupResourceRef } from './botGroupRemote';

export type PendingHostGroupRead =
  | { kind: 'local'; at: number }
  | { kind: 'receipt'; messageId: string; sequence: number };

export function captureHostGroupReadScope(deviceId: string) {
  return { deviceId, owner: getMobileAuthOwner(), revocation: revokedDevicesStore.getRevocationToken(deviceId) };
}

type ReadScope = ReturnType<typeof captureHostGroupReadScope>;
type ReadInvoke = <T = unknown>(deviceId: string, channel: string, args?: unknown[], options?: { preSend?: () => void }) => Promise<T>;
type Entry = { scope: ReadScope; host: RemoteResourceHostTarget; groupId: string; locale: string; read: PendingHostGroupRead };
const pending = new Map<string, Entry>();
const active = new Map<string, { current: () => boolean }>();
const listeners = new Set<(deviceId: string) => void>();
const keyFor = (deviceId: string, groupId: string) => JSON.stringify([deviceId, groupId]);

export function isHostGroupReadScopeCurrent(scope: ReadScope): boolean {
  return isMobileAuthOwnerCurrent(scope.owner) && !revokedDevicesStore.has(scope.deviceId)
    && revokedDevicesStore.getRevocationToken(scope.deviceId) === scope.revocation;
}

function resetPendingHostGroupReads(): void {
  pending.clear(); active.clear();
}

export const resetPendingHostGroupReadsForTests = resetPendingHostGroupReads;
subscribeMobileAuthOwner(resetPendingHostGroupReads);
revokedDevicesStore.subscribe(() => {
  for (const [key, entry] of pending) if (!isHostGroupReadScopeCurrent(entry.scope)) pending.delete(key);
});

export function isRetryableHostGroupReadError(error: unknown): boolean {
  const code = botGroupErrorCode(error);
  if (code === 'NOT_FOUND' || code === 'PERMISSION_DENIED' || code === 'INVALID_PARAMS') return false;
  return isTransientRemoteError(error) || isDeviceUnresponsiveRemoteError(error)
    || code === 'SERVICE_ERROR' || code === 'CHAT_UNAVAILABLE' || code === 'HOST_NOT_READY';
}

export function clearPendingHostGroupRead(deviceId: string, groupId: string, sent?: PendingHostGroupRead): void {
  const key = keyFor(deviceId, groupId);
  const entry = pending.get(key);
  if (!sent || (entry?.read.kind === 'local' && sent.kind === 'local' && entry.read.at <= sent.at)
    || (entry?.read.kind === 'receipt' && sent.kind === 'receipt' && entry.read.sequence <= sent.sequence)) pending.delete(key);
}

export function queuePendingHostGroupRead(scope: ReadScope, host: RemoteResourceHostTarget, groupId: string, locale: string, read: PendingHostGroupRead): void {
  if (!isHostGroupReadScopeCurrent(scope)) return;
  const key = keyFor(host.deviceId, groupId);
  const existing = pending.get(key);
  if (existing && isHostGroupReadScopeCurrent(existing.scope)
    && ((existing.read.kind === 'local' && read.kind === 'local' && existing.read.at >= read.at)
      || (existing.read.kind === 'receipt' && read.kind === 'receipt' && existing.read.sequence >= read.sequence))) return;
  pending.set(key, { scope, host, groupId, locale, read });
  if (pending.size > 128) pending.delete(pending.keys().next().value!);
  for (const listener of listeners) listener(host.deviceId);
}

export function getPendingHostGroupReadDevices(): string[] {
  for (const [key, entry] of pending) if (!isHostGroupReadScopeCurrent(entry.scope)) pending.delete(key);
  return [...new Set([...pending.values()].map(entry => entry.host.deviceId))];
}

export function subscribePendingHostGroupReads(listener: (deviceId: string) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export async function replayPendingHostGroupReads(
  deviceId: string,
  invoke: ReadInvoke,
  isStillCurrent: () => boolean,
  openLink: (deviceId: string) => Promise<unknown>,
): Promise<void> {
  for (const [key, entry] of pending) {
    if (entry.host.deviceId !== deviceId) continue;
    const current = () => isStillCurrent() && isHostGroupReadScopeCurrent(entry.scope) && pending.get(key) === entry;
    if (!current()) continue;
    const previous = active.get(key);
    if (previous?.current()) continue;
    const run = (async () => {
      try {
        await openLink(deviceId);
        if (!current()) return;
        await invokeRemoteResourceAction(<T,>(target: string, channel: string, args?: unknown[]) => {
          if (!current()) throw new Error('OWNER_CHANGED');
          return invoke<T>(target, channel, args, { preSend: () => { if (!current()) throw new Error('OWNER_CHANGED'); } });
        }, entry.host, {
          collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'read', resourceRef: botGroupResourceRef(entry.groupId),
          input: entry.read.kind === 'local' ? { at: entry.read.at } : { messageId: entry.read.messageId },
        }, entry.locale);
        if (current()) pending.delete(key);
      } catch (error) {
        if (current() && !isRetryableHostGroupReadError(error)) pending.delete(key);
      }
    })();
    const replay = { current };
    active.set(key, replay);
    await run;
    if (active.get(key) === replay) active.delete(key);
  }
}
