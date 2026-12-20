export const WINDOWS_AUTO_MIN_KBPS = 350;

type Sample = {
  id: string;
  packetsSent: number;
  totalPacketSendDelay: number;
  retransmittedPacketsSent?: number;
};

export function dragFeedback(limit: number, changed: () => void, dragging = () => true) {
  let previous: Sample | undefined;
  let next = 0;
  let pending = false;
  let reduced = false;
  let healthy = 0;
  let epoch = 0;
  let networkLimit = Infinity;
  let drainedSamples = 0;
  let missingSamples = 0;
  let previousBandwidth = 0;
  let previousQueue = 0;
  const clearNetworkLimit = () => {
    networkLimit = Infinity;
    drainedSamples = missingSamples = 0;
    previousBandwidth = previousQueue = 0;
  };
  return {
    ceiling: (dragging = true) =>
      Math.min(networkLimit, dragging ? (reduced ? Math.floor(limit * 0.75) : limit) : Infinity),
    release() {
      reduced = false;
      healthy = 0;
    },
    reset() {
      epoch++;
      clearNetworkLimit();
      previous = undefined;
      next = healthy = 0;
      reduced = pending = false;
    },
    async sample(sender?: RTCRtpSender | RTCPeerConnection) {
      if (!sender?.getStats || pending || performance.now() < next) return;
      next = performance.now() + 150;
      pending = true;
      const current = epoch;
      let measured = false;
      try {
        const stats = await sender.getStats();
        if (current !== epoch) return;
        for (const row of stats.values()) {
          if (row.type !== 'outbound-rtp' || row.kind !== 'video') continue;
          const transport = stats.get(row.transportId);
          const pair = transport?.selectedCandidatePairId ? stats.get(transport.selectedCandidatePairId) : undefined;
          const available = pair?.availableOutgoingBitrate;
          measured = Number.isFinite(available) && available > 0;
          if (measured) missingSamples = 0;
          const prior = previous;
          previous = row;
          const lastBandwidth = previousBandwidth;
          const lastQueue = previousQueue;
          previousBandwidth = measured ? available : 0;
          previousQueue = 0;
          if (!prior || prior.id !== row.id) return;
          const packets = row.packetsSent - prior.packetsSent;
          const delay = row.totalPacketSendDelay - prior.totalPacketSendDelay;
          if (!Number.isFinite(packets) || packets < 1 || !Number.isFinite(delay) || delay < 0) return;
          const queueMs = (delay * 1000) / packets;
          previousQueue = queueMs;
          const retries = (row.retransmittedPacketsSent ?? 0) - (prior.retransmittedPacketsSent ?? 0);
          const before = networkLimit;
          const loss = queueMs >= 4 && packets >= 10 && retries >= packets * 0.1;
          const congested = queueMs >= 10 || loss;
          const falling = available < lastBandwidth * 0.9;
          const firstWarning =
            !Number.isFinite(networkLimit) && row.qualityLimitationReason === 'bandwidth' && queueMs >= 3;
          const queued = queueMs >= 150 || (queueMs >= 10 && (lastQueue >= 5 || falling));
          if (measured && available < limit && (loss || queued || firstWarning)) {
            const budget = Math.max(
              WINDOWS_AUTO_MIN_KBPS * 1000,
              Math.floor((available * 0.8) / 50_000) * 50_000,
            );
            if (budget < networkLimit * 0.9) networkLimit = budget;
            drainedSamples = 0;
          } else if (measured && Number.isFinite(networkLimit)) {
            if (queueMs < 3 || (queueMs < 10 && !retries && !falling)) drainedSamples++;
            else if (loss || queued || falling) drainedSamples = 0;
            if (drainedSamples >= 4) {
              const headroom = networkLimit >= available * 0.9 ? 1.25 : 1;
              const probe = Math.min(networkLimit * 1.5, available * headroom);
              if (available >= limit && probe >= limit) clearNetworkLimit();
              else if (probe > networkLimit * 1.05) networkLimit = Math.floor(probe);
              drainedSamples = 0;
            }
          }
          if (!dragging()) {
            healthy = 0;
            reduced = false;
            if (before !== networkLimit) changed();
            return;
          }
          const drained = queueMs < 1 || (queueMs < 3 && retries < packets * 0.1);
          healthy = drained ? healthy + 1 : 0;
          const wasReduced = reduced;
          if (congested && !reduced) {
            reduced = true;
          } else if (reduced && healthy >= 4) {
            reduced = false;
          }
          if (before !== networkLimit || wasReduced !== reduced) changed();
          return;
        }
      } catch {
        return;
      } finally {
        if (current === epoch) {
          pending = false;
          if (!measured && Number.isFinite(networkLimit) && ++missingSamples >= 12) {
            clearNetworkLimit();
            changed();
          }
        }
      }
    },
  };
}
