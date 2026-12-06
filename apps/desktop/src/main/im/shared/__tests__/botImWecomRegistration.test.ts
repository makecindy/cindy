/**
 * Companion bot WeCom QR registration flow tests.
 * Verifies polling transitions (pending -> scanned -> success -> commit) and runId-scoped cancel isolation.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  cancelWecomConnectionRegistration,
  startWecomConnectionRegistration,
} from '../botImWecomRegistration';
import type { BotImWecomRegistrationStatus } from '../../../../shared/botImConnection';

afterEach(() => {
  cancelWecomConnectionRegistration();
  vi.useRealTimers();
});

describe('botImWecomRegistration', () => {
  it('completes QR scan and commits credentials to the target companion bot', async () => {
    vi.useFakeTimers();
    let pollStep = 0;
    const committed: Array<{ botId: string; secret: string }> = [];
    const statuses: BotImWecomRegistrationStatus[] = [];

    const begin = await startWecomConnectionRegistration({
      request: async () => ({
        scode: 'sc-comp-1',
        verificationUrl: 'https://work.weixin.qq.com/ai/qc/c?s=sc-comp-1',
        qrPageUrl: 'https://work.weixin.qq.com/ai/qc/gen?scode=sc-comp-1',
        expiresIn: 300,
        interval: 1,
      }),
      poll: async () => {
        pollStep += 1;
        if (pollStep === 1) return { status: 'scanned' };
        return {
          status: 'success',
          result: { botId: 'aib_comp_1', secret: 'sec_comp_1' },
        };
      },
      commit: async (result) => {
        committed.push(result);
      },
      isCurrent: () => true,
      onStatus: (status) => statuses.push(status),
    });

    expect(begin.ok).toBe(true);
    expect(begin.verificationUrl).toBe('https://work.weixin.qq.com/ai/qc/c?s=sc-comp-1');

    await vi.advanceTimersByTimeAsync(1100);
    await vi.advanceTimersByTimeAsync(1100);

    expect(statuses.map((s) => s.status)).toEqual(['scanned', 'success']);
    expect(committed).toEqual([{ botId: 'aib_comp_1', secret: 'sec_comp_1' }]);
  });

  it('ignores cancel calls with a mismatched runId so newer sessions are not killed', async () => {
    const statuses: BotImWecomRegistrationStatus[] = [];
    const begin = await startWecomConnectionRegistration({
      request: async () => ({
        scode: 'sc-comp-2',
        verificationUrl: 'https://work.weixin.qq.com/ai/qc/c?s=sc-comp-2',
        qrPageUrl: 'https://work.weixin.qq.com/ai/qc/gen?scode=sc-comp-2',
        expiresIn: 300,
        interval: 60,
      }),
      poll: async () => ({ status: 'pending' }),
      commit: vi.fn(async () => undefined),
      isCurrent: () => true,
      onStatus: (status) => statuses.push(status),
    });

    expect(begin.ok).toBe(true);
    const runId = begin.runId!;

    // Stale runId cancel does nothing
    cancelWecomConnectionRegistration(runId + 999);
    expect(statuses).toEqual([]);

    // Matching runId cancels cleanly
    cancelWecomConnectionRegistration(runId);
    expect(statuses).toEqual([{ status: 'cancelled', runId }]);
  });
});
