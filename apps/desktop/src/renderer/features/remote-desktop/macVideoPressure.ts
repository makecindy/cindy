type Counters = {
  id: string;
  packetsSent: number;
  totalPacketSendDelay: number;
  framesEncoded: number;
  pliCount?: number;
  firCount?: number;
};

export function keyframeRequests(row: Pick<Counters, 'pliCount' | 'firCount'>) {
  return (row.pliCount ?? 0) + (row.firCount ?? 0);
}

export function macVideoPressure(
  maxBitrate: number,
  retune: () => void,
  onIdleRequest?: (requests: number) => void,
) {
  let previous: Counters | undefined;
  let ceiling = maxBitrate;
  let queued = 0;
  let drained = 0;
  let missing = 0;
  let revision = 0;
  let pending = false;

  const adjust = (next: number) => {
    if (next === ceiling) return;
    ceiling = next;
    drained = 0;
    retune();
  };
  const reset = () => {
    revision++;
    pending = false;
    previous = undefined;
    queued = drained = missing = 0;
    const limited = ceiling < maxBitrate;
    ceiling = maxBitrate;
    return limited;
  };
  const unavailable = () => {
    queued = drained = 0;
    previous = undefined;
    if (++missing >= 4) adjust(maxBitrate);
  };
  const observe = (row: Counters, available: number) => {
    const last = previous;
    previous = row;
    missing = 0;
    if (!last) return;
    const sent = row.packetsSent - last.packetsSent;
    const delay = row.totalPacketSendDelay - last.totalPacketSendDelay;
    const frames = row.framesEncoded - last.framesEncoded;
    if (last.id !== row.id || sent < 0 || delay < 0 || frames < 0) {
      queued = drained = 0;
      adjust(maxBitrate);
      return;
    }
    const waitMs = sent ? (delay * 1000) / sent : 0;
    const busy = sent >= 5 && frames >= 2 && available >= maxBitrate * 0.9;
    queued = busy && waitMs >= 25 ? queued + 1 : 0;
    if (busy && waitMs >= 100) {
      adjust(Math.floor(maxBitrate * 0.5));
    } else if (queued >= 2) {
      adjust(Math.min(ceiling, Math.floor(maxBitrate * 0.7)));
    }
    drained = sent > 0 && waitMs <= 5 ? drained + 1 : 0;
    if (drained >= 4 && ceiling < maxBitrate)
      adjust(Math.min(maxBitrate, Math.round(ceiling * 1.35)));
    const requests = keyframeRequests(row);
    if (frames === 0 && row.framesEncoded > 1 && requests > keyframeRequests(last))
      onIdleRequest?.(requests);
  };
  return {
    ceiling: () => ceiling,
    reset,
    async sample(peer: RTCPeerConnection) {
      if (pending) return;
      pending = true;
      const epoch = revision;
      try {
        const stats = await peer.getStats();
        if (epoch !== revision) return;
        for (const row of stats.values()) {
          if (row.type !== 'outbound-rtp' || row.kind !== 'video') continue;
          const transport = stats.get(row.transportId);
          const available = stats.get(transport?.selectedCandidatePairId)?.availableOutgoingBitrate;
          if (![available, row.packetsSent, row.totalPacketSendDelay, row.framesEncoded].every(Number.isFinite))
            break;
          observe(row, available);
          return;
        }
        unavailable();
      } catch {
        if (epoch === revision) unavailable();
      } finally {
        if (epoch === revision) pending = false;
      }
    },
  };
}
