import { candidatePriorityRank, isPrivateCandidateAddress } from './types.js';
import type { DirectAddress } from './pathRouter.js';

const BATCH_SIZE = 16;
const MAX_BATCHES = 8;
export type LocalCandidate = DirectAddress & { interfaceName?: string };

export function normalizeCandidates(found: LocalCandidate[], publicOnly: boolean): DirectAddress[] {
  const seen = new Set<string>();
  const rank = (item: LocalCandidate) => candidatePriorityRank(item.address, item.interfaceName);
  return found.filter(item => item.address.length <= 128 && (!publicOnly || !isPrivateCandidateAddress(item.address)))
    .sort((a, b) => rank(a) - rank(b))
    .filter(({ address, port }) => {
      const key = `${address}|${port}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, BATCH_SIZE * MAX_BATCHES)
    .map(({ address, port }) => ({ address, port }));
}

// The ordered control stream starts each new snapshot with a legacy replacement.
// Older peers ignore the following lines and retain that first batch.
export class CandidateExchange {
  private pending: DirectAddress[] = [];
  private remaining = 0;

  start(candidates: DirectAddress[]): DirectAddress[] {
    const first: DirectAddress[] = [];
    this.pending = [];
    // Keep the legacy ULA quota unless it would leave the final batch overflowing.
    const privateLimit = Math.max(2, candidates.length - BATCH_SIZE * (MAX_BATCHES - 1));
    let privateV6 = 0;
    for (const candidate of candidates) {
      const ula = candidate.address.includes(':') && isPrivateCandidateAddress(candidate.address);
      if (first.length < BATCH_SIZE && (!ula || privateV6 < privateLimit)) {
        first.push(candidate);
        if (ula) privateV6++;
      } else if (this.pending.length < BATCH_SIZE * (MAX_BATCHES - 1)) {
        this.pending.push(candidate);
      }
    }
    return first;
  }

  supplement(write: (line: string) => void): void {
    if (this.pending.length) write(JSON.stringify({ additionalCandidates: this.pending.splice(0, BATCH_SIZE) }) + '\n');
  }

  read(message: { candidates?: unknown; additionalCandidates?: unknown }, allowed: (item: DirectAddress) => boolean) {
    const append = !Array.isArray(message.candidates);
    const raw = append ? message.additionalCandidates : message.candidates;
    if (!Array.isArray(raw) || (append && !this.remaining)) return;
    this.remaining = append ? this.remaining - 1 : MAX_BATCHES - 1;
    const candidates = raw.slice(0, BATCH_SIZE)
      .filter(item => item && typeof item.address === 'string' && item.address.length <= 128
        && Number.isInteger(item.port) && item.port > 0 && item.port <= 65535)
      .map(({ address, port }): DirectAddress => ({ address, port }))
      .filter(allowed);
    return { append, candidates };
  }
}
