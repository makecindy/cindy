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
  const clearNetworkLimit = () => {
    networkLimit = Infinity;
    drainedSamples = missingSamples = 0;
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
          if (!prior || prior.id !== row.id) return;
          const packets = row.packetsSent - prior.packetsSent;
          const delay = row.totalPacketSendDelay - prior.totalPacketSendDelay;
          if (!Number.isFinite(packets) || packets < 1 || !Number.isFinite(delay) || delay < 0) return;
          const queueMs = (delay * 1000) / packets;
          const retries = (row.retransmittedPacketsSent ?? 0) - (prior.retransmittedPacketsSent ?? 0);
          const before = networkLimit;
          const congested = queueMs >= 10 || (queueMs >= 4 && packets >= 10 && retries >= packets * 0.1);
          const firstWarning = !Number.isFinite(networkLimit) &&
            row.qualityLimitationReason === 'bandwidth' && queueMs >= 3;
          if (measured && available < limit && (congested || firstWarning)) {
            const budget = Math.max(WINDOWS_AUTO_MIN_KBPS * 1000, Math.floor((available * 0.8) / 50_000) * 50_000);
            if (budget < networkLimit * 0.9) networkLimit = budget;
            drainedSamples = 0;
          } else if (measured && Number.isFinite(networkLimit)) {
            drainedSamples = queueMs < 3 ? drainedSamples + 1 : 0;
            if (drainedSamples >= 4) {
              const probe = Math.min(networkLimit * 1.5, available);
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
