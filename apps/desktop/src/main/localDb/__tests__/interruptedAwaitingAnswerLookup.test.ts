import { describe, expect, it } from 'vitest';

import type { DbClient } from '../client/DbClient.js';
import { findInterruptedAwaitingAnswerCards } from '../interruptedResumeCandidates.js';

describe('interrupted awaiting answer lookups', () => {
  it('keeps the per-session question lookups inside one bounded batch', async () => {
    let active = 0;
    let peak = 0;
    const drizzle = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async () => {
                active += 1;
                peak = Math.max(peak, active);
                await Promise.resolve();
                active -= 1;
                return [];
              },
            }),
          }),
        }),
      }),
    };
    const rows = Array.from({ length: 64 }, (_, index) => ({ sessionId: `session-${index}`, startedAt: 1 }));
    const cards = await findInterruptedAwaitingAnswerCards(rows, { drizzle } as unknown as DbClient);
    expect(cards.size).toBe(0);
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(8);
  });
});
