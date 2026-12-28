import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';

interface ComposerAttachmentPresenceEntry {
  deviceId: string;
  check: () => boolean;
}

const checks = new Map<string, Set<ComposerAttachmentPresenceEntry>>();

function taskKey(sessionKey: string): string | null {
  const accountKey = getMobileAuthOwner().accountKey;
  return accountKey && sessionKey ? `${accountKey}\u0000${sessionKey}` : null;
}

export function registerComposerAttachmentPresence(
  deviceId: string,
  sessionKey: string,
  check: () => boolean,
): () => void {
  const key = taskKey(sessionKey);
  if (!key || !deviceId) return () => undefined;
  const entry: ComposerAttachmentPresenceEntry = { deviceId, check };
  const entries = checks.get(key) ?? new Set<ComposerAttachmentPresenceEntry>();
  entries.add(entry);
  checks.set(key, entries);
  return () => {
    const current = checks.get(key);
    if (!current?.delete(entry)) return;
    if (current.size === 0) checks.delete(key);
  };
}

export function hasLiveComposerAttachments(sessionKey: string): boolean {
  const key = taskKey(sessionKey);
  const entries = key ? checks.get(key) : undefined;
  if (!entries || entries.size === 0) return false;
  for (const entry of entries) {
    try {
      if (entry.check()) return true;
    } catch {
      return true;
    }
  }
  return false;
}
