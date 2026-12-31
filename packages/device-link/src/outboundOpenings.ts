import { DeviceLinkError, type LinkCloseReason } from './protocol.js';

interface OutboundOpening { closed: DeviceLinkError | null; }

export class OutboundOpenings {
  private readonly peers = new Map<string, Set<OutboundOpening>>();

  async run<T>(dst: string, work: (assertCurrent: () => void) => Promise<T>): Promise<T> {
    const opening: OutboundOpening = { closed: null };
    const openings = this.peers.get(dst) ?? new Set();
    this.peers.set(dst, openings.add(opening));
    const assertCurrent = () => { if (opening.closed) throw opening.closed; };
    try {
      const result = await work(assertCurrent);
      assertCurrent();
      return result;
    } finally {
      openings.delete(opening);
      if (!openings.size && this.peers.get(dst) === openings) this.peers.delete(dst);
    }
  }

  cancel(dst: string, reason: LinkCloseReason): void {
    if (reason === 'transport-timeout') return;
    for (const opening of this.peers.get(dst) ?? []) {
      opening.closed = new DeviceLinkError('LINK_NOT_OPEN', `control link closed locally (${reason})`);
    }
    this.peers.delete(dst);
  }
}
