import type { Maker } from '@cindy/maker-core';

import type { CindyMemoryTidyFailure } from '../../shared/cindyMemoryTidy.js';
import type { UtilityTextResult } from '../../shared/utilityTextResult.js';
import type { UtilityTextRequestOptions } from '../utility-model/oneShotCandidatesCore.js';
import type { LocalTidyRoute } from './globalMemoryTidy.js';
import type { MemoryTextReply } from './cindyMemoryTidyCore.js';

const MAX_TOKENS = 8192;
const MAX_FAILED_ROUTES = 2;

function failureReason(result: Extract<UtilityTextResult, { ok: false }>): CindyMemoryTidyFailure {
  if (result.reason === 'no_candidate') return 'no-model';
  return result.reason === 'timeout' ? 'timeout' : 'failed';
}

export function createLocalMemoryTextRequest<M extends Pick<Maker, 'oneShot'>>(ports: {
  getMaker(): M | null;
  resolveRoutes(): Promise<readonly LocalTidyRoute[]>;
  requestUtilityText(maker: M, prompt: string, opts: UtilityTextRequestOptions): Promise<UtilityTextResult>;
}) {
  return async (prompt: string, { timeoutMs }: { timeoutMs: number }): Promise<MemoryTextReply> => {
    const maker = ports.getMaker();
    if (!maker) return { ok: false, reason: 'failed' };
    const shared: UtilityTextRequestOptions = {
      source: 'cindy-memory-tidy', maxTokens: MAX_TOKENS, timeoutMs,
      beforeDispatch: async (route) => !route.agentDeviceId,
    };
    let failures = 0;
    for (const route of await ports.resolveRoutes()) {
      if (failures >= MAX_FAILED_ROUTES) break;
      if (!route.providerId) continue;
      const result = await ports.requestUtilityText(maker, prompt, {
        ...shared, providerId: route.providerId, agentKind: route.agentKind, model: route.model,
      });
      if (result.ok) return { ok: true, text: result.text };
      if (result.reason === 'timeout') return { ok: false, reason: 'timeout' };
      if (result.reason !== 'no_candidate') failures += 1;
    }
    const result = await ports.requestUtilityText(maker, prompt, shared);
    if (result.ok) return { ok: true, text: result.text };
    return { ok: false, reason: failures > 0 && result.reason === 'no_candidate' ? 'failed' : failureReason(result) };
  };
}
