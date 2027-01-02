import { PROVIDER_GROUP_TURN_WINDOW_MS } from './router.js';
import { PROVIDER_GROUP_ADOPT_TIMEOUT_MS, withTimeout } from './sessionGroupCore.js';

export function createAccountSwitchRounds(now: () => number) {
  const rounds = new Map<string, { at: number; accounts: Set<string> }>();
  return {
    async untried(sessionId: string, read: Promise<string | null>): Promise<string | null> {
      const token = await withTimeout(read.catch(() => null), PROVIDER_GROUP_ADOPT_TIMEOUT_MS);
      if (!token) return null;
      const at = now();
      for (const [id, round] of rounds) {
        if (at - round.at > PROVIDER_GROUP_TURN_WINDOW_MS) rounds.delete(id);
      }
      return rounds.get(sessionId)?.accounts.has(token) ? null : token;
    },
    note(sessionId: string, token: string): void {
      const round = rounds.get(sessionId) ?? { at: now(), accounts: new Set<string>() };
      round.accounts.add(token);
      round.at = now();
      rounds.set(sessionId, round);
    },
    reset(sessionId: string): void { rounds.delete(sessionId); },
  };
}
