import { isScopedPeer } from '@cindy/device-link';
import type { PrIdentity } from '@cindy/maker-shared';

import { extractIpcError } from '@/utils/ipcError';

export const REMOTE_PR_REFS_CHANNEL = 'git-context:pr-refs:list';
const MAX_DENIED_READS = 256;

export function isGitPermissionDenied(error: unknown): boolean {
  return (
    extractIpcError(error)?.code === 'PERMISSION_DENIED' ||
    (typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'PERMISSION_DENIED')
  );
}

export function createRemotePrReadGate() {
  const scopedSessions = new Map<string, number>();
  const denied = new Map<string, string>();
  const pending = new Set<{ deviceId: string }>();
  const key = (deviceId: string, sessionId: string, channel: string) =>
    JSON.stringify([deviceId, sessionId, channel]);

  function trackScopedSession(sessionId: string) {
    scopedSessions.set(sessionId, (scopedSessions.get(sessionId) ?? 0) + 1);
    return () => {
      const count = scopedSessions.get(sessionId) ?? 0;
      if (count <= 1) scopedSessions.delete(sessionId);
      else scopedSessions.set(sessionId, count - 1);
    };
  }

  function isScoped(sessionId: string, deviceId?: string) {
    return scopedSessions.has(sessionId) || isScopedPeer(deviceId);
  }

  function isDenied(deviceId: string, sessionId: string, channel: string) {
    return denied.size > 0 && denied.has(key(deviceId, sessionId, channel));
  }

  function blocksRefs(sessionId: string, deviceId?: string) {
    return (
      isScoped(sessionId, deviceId) ||
      Boolean(deviceId && isDenied(deviceId, sessionId, REMOTE_PR_REFS_CHANNEL))
    );
  }

  function statusDenied(deviceId: string, sessionId: string, ref: PrIdentity) {
    return isDenied(
      deviceId,
      sessionId,
      ref.provider === 'gitlab' ? 'git-context:mr-status' : 'git-context:pr-status',
    );
  }

  async function invoke(deviceId: string, sessionId: string, channel: string, args: unknown[]) {
    const request = { deviceId };
    pending.add(request);
    try {
      return await window.electronAPI.deviceLink.invoke(deviceId, channel, args);
    } catch (error) {
      if (pending.has(request) && isGitPermissionDenied(error)) {
        denied.set(key(deviceId, sessionId, channel), deviceId);
        if (denied.size > MAX_DENIED_READS) {
          const oldest = denied.keys().next().value;
          if (oldest !== undefined) denied.delete(oldest);
        }
      }
      throw error;
    } finally {
      pending.delete(request);
    }
  }

  function reopen(deviceId: string) {
    for (const request of pending) {
      if (request.deviceId === deviceId) pending.delete(request);
    }
    let changed = false;
    for (const [id, peer] of denied) {
      if (peer === deviceId) {
        denied.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  function clear() {
    pending.clear();
    denied.clear();
  }

  return { trackScopedSession, isScoped, blocksRefs, statusDenied, invoke, reopen, clear };
}
