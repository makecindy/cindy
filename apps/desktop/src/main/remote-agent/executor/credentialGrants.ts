export interface CredentialGrantRecord {
  restore(permission: string): boolean;
  remember(permission: string): void;
  forget(): void;
  watch(revoke: () => void): () => void;
}

const grants = new Map<string, Map<string, string>>();
const revokers = new Map<string, Set<() => void>>();

function revokeLive(sessionId: string): void {
  for (const revoke of [...(revokers.get(sessionId) ?? [])]) revoke();
}

export function watchCredentialGrantRevocation(sessionId: string, revoke: () => void): () => void {
  let live = revokers.get(sessionId);
  if (!live) { live = new Set(); revokers.set(sessionId, live); }
  live.add(revoke);
  return () => {
    const current = revokers.get(sessionId);
    if (!current) return;
    current.delete(revoke);
    if (current.size === 0) revokers.delete(sessionId);
  };
}

export function credentialGrantPermission(permissionMode: string | null | undefined, planMode: boolean): string {
  return JSON.stringify([permissionMode ?? null, planMode]);
}

export function credentialGrantFor(sessionId: string, deviceId: string): CredentialGrantRecord {
  const forget = () => {
    const byDevice = grants.get(sessionId);
    if (byDevice) {
      byDevice.delete(deviceId);
      if (byDevice.size === 0) grants.delete(sessionId);
    }
    revokeLive(sessionId);
  };
  return {
    restore(permission) {
      if (grants.get(sessionId)?.get(deviceId) === permission) return true;
      forget();
      return false;
    },
    remember(permission) {
      let byDevice = grants.get(sessionId);
      if (!byDevice) {
        byDevice = new Map();
        grants.set(sessionId, byDevice);
      }
      byDevice.set(deviceId, permission);
    },
    forget,
    watch(revoke) {
      return watchCredentialGrantRevocation(sessionId, revoke);
    },
  };
}

export function forgetCredentialGrants(sessionId: string): void {
  grants.delete(sessionId);
  revokeLive(sessionId);
}
