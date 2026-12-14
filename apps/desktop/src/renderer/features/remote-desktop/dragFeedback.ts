type Sample = {
  id: string;
  packetsSent: number;
  totalPacketSendDelay: number;
  retransmittedPacketsSent?: number;
};

export function dragFeedback(limit: number, changed: () => void) {
  let previous: Sample | undefined;
  let next = 0;
  let pending = false;
  let reduced = false;
  let healthy = 0;
  let epoch = 0;
  return {
    ceiling: () => (reduced ? Math.floor(limit * 0.75) : limit),
    reset() {
      epoch++;
      previous = undefined;
      next = healthy = 0;
      reduced = pending = false;
    },
    async sample(sender?: RTCRtpSender) {
      if (!sender?.getStats || pending || performance.now() < next) return;
      next = performance.now() + 150;
      pending = true;
      const current = epoch;
      try {
        const stats = await sender.getStats();
        if (current !== epoch) return;
        for (const row of stats.values()) {
          if (row.type !== 'outbound-rtp' || row.kind !== 'video') continue;
          const prior = previous;
          previous = row;
          if (!prior || prior.id !== row.id) return;
          const packets = row.packetsSent - prior.packetsSent;
          const delay = row.totalPacketSendDelay - prior.totalPacketSendDelay;
          if (packets < 10 || !Number.isFinite(delay) || delay < 0) return;
          const queueMs = (delay * 1000) / packets;
          const retries = (row.retransmittedPacketsSent ?? 0) - (prior.retransmittedPacketsSent ?? 0);
          const congested = queueMs >= 10 || (queueMs >= 4 && retries >= packets * 0.1);
          const drained = queueMs < 1 || (queueMs < 3 && retries < packets * 0.1);
          healthy = drained ? healthy + 1 : 0;
          if (congested && !reduced) {
            reduced = true;
            changed();
          } else if (reduced && healthy >= 4) {
            reduced = false;
            changed();
          }
          return;
        }
      } catch {
        return;
      } finally {
        if (current === epoch) pending = false;
      }
    },
  };
}
