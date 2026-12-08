import type { Maker } from '@cindy/maker-core';
import type { UtilityTextResult } from '../../shared/utilityTextResult.js';
import type { requestUtilityText } from '../utility-model/oneShotCandidates.js';
import { createLogger } from '../logger.js';

const log = createLogger('maker-host/memory-review-one-shot');

export interface MemoryReviewOneShotDeps {
  getMaker: () => Maker | null;
  requestText: (
    maker: Maker,
    prompt: string,
    opts: Parameters<typeof requestUtilityText>[2],
  ) => Promise<UtilityTextResult>;
}

export type MemoryReviewOneShot = (
  prompt: string,
  opts: { maxTokens: number; timeoutMs: number },
) => Promise<string | null>;

export function createMemoryReviewOneShotCore(
  resolved: MemoryReviewOneShotDeps,
): MemoryReviewOneShot {
  return async (prompt, opts) => {
    const maker = resolved.getMaker();
    if (!maker) return null;
    try {
      const result = await resolved.requestText(maker, prompt, {
        source: 'memory-review',
        maxTokens: opts.maxTokens,
        timeoutMs: opts.timeoutMs,
        disableReasoning: true,
      });
      if (result.ok) {
        return result.text.trim().length > 0 ? result.text : null;
      }
      log.warn('memory review utility chain produced no usable text', { reason: result.reason });
      return null;
    } catch (error) {
      log.warn('memory review utility chain failed', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return null;
    }
  };
}
