import { DeviceLinkError, type LinkCloseReason } from './protocol.js';

export class LinkClosedLocallyError extends DeviceLinkError {
  constructor(readonly dst: string, message: string) {
    super('LINK_NOT_OPEN', message);
  }
}

interface OutboundOpening { closed: DeviceLinkError | null; }

export class OutboundOpenings {
  private readonly peers = new Map<string, Set<OutboundOpening>>();

  has(dst: string): boolean {
    return this.peers.has(dst);
  }

  async run<T>(dst: string, work: (assertCurrent: () => void) => Promise<T>): Promise<T> {
    const opening: OutboundOpening = { closed: null };
    const openings = this.peers.get(dst) ?? new Set();
    this.peers.set(dst, openings.add(opening));
    try {
      return await work(() => { if (opening.closed) throw opening.closed; });
    } finally {
      openings.delete(opening);
      if (!openings.size && this.peers.get(dst) === openings) this.peers.delete(dst);
    }
  }

  cancel(dst: string, reason: LinkCloseReason): void {
    if (reason === 'transport-timeout') return;
    for (const opening of this.peers.get(dst) ?? []) {
      opening.closed = new LinkClosedLocallyError(dst, `control link closed locally (${reason})`);
    }
    this.peers.delete(dst);
  }
}
