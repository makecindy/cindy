import { ipcRenderer } from 'electron';
import { WORKER_PREFS_OWNER_SCOPE_KEY_CHANNEL } from '../shared/workerPrefsOwnerScope';

const scopes = new Map<string, string>();

/** One bounded main-process hash lookup per account and preload lifetime. */
export function workerPrefsOwnerScopeKey(ownerId: string): string {
  if (typeof ownerId !== 'string' || !ownerId || ownerId.length > 256) throw new Error('Invalid owner id');
  const cached = scopes.get(ownerId);
  if (cached) return cached;
  const scope: unknown = ipcRenderer.sendSync(WORKER_PREFS_OWNER_SCOPE_KEY_CHANNEL, ownerId);
  if (typeof scope !== 'string' || !/^[a-f0-9]{20}$/.test(scope)) throw new Error('Owner scope unavailable');
  if (scopes.size >= 64) scopes.delete(scopes.keys().next().value!);
  scopes.set(ownerId, scope);
  return scope;
}
