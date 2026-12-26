import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';

// Live attachment state of the pages currently open for a task. A page that has already left uses this
// before it clears a draft, so it cannot wipe attachments that a page of the task still holds.
interface ComposerAttachmentPresenceEntry {
  deviceId: string;
  check: () => boolean;
}

// Keyed by account and task, one entry per open page: a task's device id can be replaced while it stays
// the same task, and the same task can be open on more than one page at once.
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

/**
 * Whether any page currently open for the task holds attachments: anything in its composer, an upload
 * or paste placeholder, a file picker still open, or attachments stashed for a queued or message edit.
 * True also when a page is open but its state cannot be read, so callers keep the draft instead of
 * clearing.
 */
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
