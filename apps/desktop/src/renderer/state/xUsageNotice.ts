const STORAGE_KEY = 'xUsageNotice.acknowledgedPrincipals';

let memoryAcknowledged = new Set<string>();

function readStored(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export function isXUsageAcknowledged(principalId: string): boolean {
  if (principalId.length === 0) return false;
  return readStored().includes(principalId) || memoryAcknowledged.has(principalId);
}

export function acknowledgeXUsage(principalId: string): void {
  if (principalId.length === 0) return;
  const next = new Set([...readStored(), ...memoryAcknowledged, principalId]);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...next]));
    memoryAcknowledged = new Set();
  } catch {
    memoryAcknowledged = next;
  }
}

export function resetXUsageNoticeMemoryState(): void {
  memoryAcknowledged = new Set();
}
