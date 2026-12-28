import { parseProviderSharePeer } from '@cindy/device-link';

type Receipt = Readonly<{ availability?: true; ownerDeviceId: string; generation: string }>;
export type StandbyReceiptSource = {
  captureReceipt(peer: string, session: string): (() => Receipt | null) | null;
};
export type StandbyRecordKey = Readonly<{
  shareId: string; memberId: string; guestDeviceId: string; sessionId: string; generation: string;
}>;

export function createStandbyReceipts(device: string, leases: StandbyReceiptSource) {
  const proofs = new WeakMap<StandbyRecordKey, () => boolean>();
  function capture(peer: string, sessionId: string) {
    const guest = parseProviderSharePeer(peer);
    if (!device || guest?.role !== 'guest' || !guest.memberId || !sessionId || guest.deviceId === device) return null;
    const read = leases.captureReceipt(peer, sessionId);
    const receipt = read?.();
    if (!read || receipt?.availability !== true || !receipt.generation || !receipt.ownerDeviceId || receipt.ownerDeviceId === device) return null;
    const { ownerDeviceId, generation } = receipt;
    const key = Object.freeze({
      shareId: guest.shareId, memberId: guest.memberId, guestDeviceId: guest.deviceId, sessionId, generation,
    });
    proofs.set(key, () => {
      const live = read();
      return live?.availability === true && live.ownerDeviceId === ownerDeviceId && live.generation === generation;
    });
    return key;
  }
  function executor(key: StandbyRecordKey): 'executor' | 'not-executor' | 'unknown' {
    const valid = proofs.get(key);
    if (!valid) return 'unknown';
    return valid() ? 'executor' : 'not-executor';
  }
  return { capture, executor };
}
