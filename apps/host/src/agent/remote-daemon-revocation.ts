import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RevokeReceipt } from '../../../remote-daemon/src/edge/edgeManager.js';
import type { RemoteDaemonEdgeRevokeReason } from '../../../remote-daemon/src/protocol.js';
import type { AttachedHostRemoteDaemonBridge } from '../remote-daemon-bridge.js';

export function createHostEdgeRetirement(profile: string, warn: (message: string) => void) {
  const file = join(profile, 'host-edge-revocation.pending');
  const syncParent = () => {
    if (process.platform === 'win32') return;
    const fd = openSync(profile, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  };
  function pending() {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile() || !stat.ino || stat.nlink !== 1n || stat.size !== 64n) throw new Error('INVALID_EDGE_INTENT');
    const id = readFileSync(file, 'utf8');
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('INVALID_EDGE_INTENT');
    return { id, stat };
  }
  function remember(id: string) {
    const fd = openSync(file, 'wx', 0o600);
    try { writeFileSync(fd, id); fsyncSync(fd); }
    finally { closeSync(fd); }
    syncParent();
    return pending();
  }
  function finish(original: NonNullable<ReturnType<typeof pending>>) {
    const current = pending();
    if (!current || current.id !== original.id || current.stat.ino !== original.stat.ino ||
        current.stat.dev !== original.stat.dev || current.stat.ctimeNs !== original.stat.ctimeNs) return false;
    unlinkSync(file);
    syncParent();
    return true;
  }

  async function reconcile(bridge: AttachedHostRemoteDaemonBridge, current: () => boolean) {
    try {
      const intent = pending();
      if (!intent) return current();
      if (!current()) return false;
      const result = await bridge.client.reconcileEdgeRevocation(intent.id);
      if (result.status === 'confirmed' && current() && finish(intent)) return true;
    } catch {}
    warn('Remote daemon revocation unresolved. Delegation suspended.');
    return false;
  }

  async function retire(bridge: AttachedHostRemoteDaemonBridge, reason: RemoteDaemonEdgeRevokeReason): Promise<RevokeReceipt> {
    const { client } = bridge;
    const id = client.revocationId;
    let intent: ReturnType<typeof pending>;
    try {
      try { if (id) intent = remember(id); }
      catch { warn('Remote daemon revocation intent unavailable'); }
      const result = await client.revokeEdgeAndWait(reason, { receipt: true });
      if (result.status === 'confirmed') {
        if (intent && intent.id === id && !finish(intent)) warn('Remote daemon receipt changed');
      } else {
        warn('Remote daemon revocation ' + result.status + '/' + result.reason);
        if (result.status === 'failed' && result.reason === 'unconfirmed' && id &&
            client.isConnected && client.revocationId === id) {
          const retry = await client.revokeEdgeAndWait(reason, { receipt: true });
          if (retry.status === 'failed') return retry;
          return { status: 'pending_reconcile', reason: 'cleanup_failed' };
        }
      }
      return result;
    } catch {
      warn('Remote daemon revocation failed');
      return { status: 'failed', reason: 'unconfirmed' };
    } finally { bridge.dispose(); }
  }

  function handoff(bridge: AttachedHostRemoteDaemonBridge, version: string, original: string | null, next: string | null) {
    if (!original || original !== next) return false;
    try {
      if (pending()) return false;
    } catch { return false; }
    if (bridge.client.isConnected) {
      try { bridge.prepareForHostUpgrade(version); }
      catch { warn('Remote daemon unreachable during upgrade handoff'); }
    } else {
      warn('Remote daemon disconnected during upgrade handoff');
    }
    bridge.dispose();
    return true;
  }

  return { retire, reconcile, handoff };
}
