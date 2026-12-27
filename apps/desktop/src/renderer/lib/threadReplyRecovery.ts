import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

function recoveryKey(scope: string) {
  const id = getDataOwnerGeneration().dataOwnerId;
  return id && `cindy.thread-reply.v1:${encodeURIComponent(id)}:${scope}`;
}

export function writeThreadRecovery(scope: string, value: { clientId: string } & Record<string, unknown>) {
  const key = recoveryKey(scope);
  if (key) localStorage.setItem(key, JSON.stringify(value));
}

export function readThreadRecovery(scope: string): unknown {
  const key = recoveryKey(scope);
  if (!key) return;
  try {
    const raw = localStorage.getItem(key);
    if (raw) return JSON.parse(raw);
  } catch {}
}

export function forgetThreadRecovery(scope: string, clientId: string) {
  const key = recoveryKey(scope);
  const previous = readThreadRecovery(scope);
  if (key && previous && typeof previous === 'object' && 'clientId' in previous && previous.clientId === clientId) {
    try { localStorage.removeItem(key); } catch {}
  }
}

export function discardThreadRecoveries(scope: string) {
  if (!scope.startsWith('bot-group:')) return;
  const prefix = recoveryKey(scope);
  if (!prefix) return;
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key && (key === prefix || key.startsWith(`${prefix}:`))) localStorage.removeItem(key);
    }
  } catch {}
}
