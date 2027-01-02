import type { InvokeResultPayload } from '@cindy/device-link';

export class CrossRegionPeer {
  status = 'idle';
  readonly opened = new Set<string>();
  readonly statuses = new Set<(status: string) => void>();
  constructor(private readonly answer: (peer: string) => Promise<InvokeResultPayload>) {}
  start() { this.status = 'online'; }
  stop() { this.drop('stopped'); }
  drop(status: string) { this.status = status; for (const listener of [...this.statuses]) listener(status); }
  getStatus() { return this.status; }
  getConnectionEpoch() { return 1; }
  getPeerLinkGeneration() { return 1; }
  isOutboundExplicitlyClosed() { return false; }
  onStatusChange(listener: (status: string) => void) { this.statuses.add(listener); return () => { this.statuses.delete(listener); }; }
  onFrame() { return () => {}; }
  onPeerStreamAccepted() { return () => {}; }
  isLinkReady(peer: string) { return this.status === 'online' && this.opened.has(peer); }
  needsLinkRecovery() { return false; }
  hasOfflineDirectPath() { return false; }
  async waitUntilOnline() {}
  async openLink(peer: string, _payload: unknown, _timeoutMs?: number, options?: { preSend?: () => void }) { options?.preSend?.(); this.opened.add(peer); return {}; }
  async invoke(peer: string, _payload: unknown, _timeoutMs?: number, options?: { preSend?: () => void; beforeDispatch?: () => void; onRequestWritten?: () => void }) {
    options?.preSend?.();
    options?.beforeDispatch?.();
    options?.onRequestWritten?.();
    return this.answer(peer);
  }
}
