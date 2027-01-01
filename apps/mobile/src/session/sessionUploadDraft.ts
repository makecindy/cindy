import {
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { remoteSessionStore } from './remoteSessionStore';

export interface SessionUploadScope {
  owner: MobileAuthOwnerGeneration;
  deviceId: string;
  sessionId: string;
}

function draftKey({ owner, deviceId, sessionId }: SessionUploadScope) {
  return JSON.stringify([owner.accountKey, owner.generation, deviceId, sessionId]);
}

export function isUploadScopeCurrent({ owner, deviceId, sessionId }: SessionUploadScope): boolean {
  return !!owner.accountKey && !!deviceId && !!sessionId
    && isMobileAuthOwnerCurrent(owner) && !revokedDevicesStore.has(deviceId);
}

const IDLE_DRAFT_MS = 24 * 60 * 60_000;

export function createSessionUploadDraftStore<T extends {
  dispose: (discardOrphans?: boolean) => void;
  waitForIdle: () => Promise<unknown>;
}>() {
  const drafts = new Map<string, { take(): T; discard(): void }>();

  function take(scope: SessionUploadScope) {
    const entry = drafts.get(draftKey(scope));
    if (isUploadScopeCurrent(scope)) return entry?.take();
    entry?.discard();
  }

  function keep(scope: SessionUploadScope, batch: T) {
    const key = draftKey(scope);
    if (!isUploadScopeCurrent(scope) || drafts.has(key)) return false;
    const { deviceId, sessionId } = scope;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const detach = () => {
      drafts.delete(key);
      if (expiry) clearTimeout(expiry);
      for (const stop of subscriptions) stop();
      return batch;
    };
    const discard = () => {
      if (drafts.get(key) === entry) detach().dispose(isUploadScopeCurrent(scope));
    };
    const check = () => { if (!isUploadScopeCurrent(scope)) discard(); };
    const matchesDevice = (id: string) => id === deviceId || (
      !!id && (remoteSessionStore.resolveCanonicalDeviceId?.(id) || id)
        === (remoteSessionStore.resolveCanonicalDeviceId?.(deviceId) || deviceId)
    );
    const subscriptions = [
      subscribeMobileAuthOwner(check),
      revokedDevicesStore.subscribe(check),
      remoteSessionStore.onSessionRemoved((id, removed) => {
        if (sessionId === removed && (!id || matchesDevice(id))) discard();
      }),
      remoteSessionStore.onDeviceRemoved(id => { if (matchesDevice(id)) discard(); }),
    ];
    const entry = { take: detach, discard };
    drafts.set(key, entry);
    void batch.waitForIdle().then(() => {
      if (drafts.get(key) === entry) expiry = setTimeout(discard, IDLE_DRAFT_MS);
    });
    return true;
  }

  return { keep, take };
}
