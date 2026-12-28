import { expect, it, vi } from 'vitest';
import { SYSTEM_ONE_DECISION_EXECUTION } from '../decisionModelExecution.js';
import type { OwnDecisionModel } from '../ownModelsCore.js';
import { createSystemOneDecisions } from '../systemOneDecisionsCore.js';

const noAuthModel: OwnDecisionModel = {
  id: 'system-one-local', provider_id: 'local-system-one', name: 'System One · Local System One',
  modelName: 'System One', group: 'Local System One', source: 'own', subscription: false, agentKind: 'codex',
  nativeAuth: 'systemone', nativeAuthMode: 'none', nativeEndpoint: 'http://localhost/v1/systemone',
  ...SYSTEM_ONE_DECISION_EXECUTION,
};

it('does not read or forward stored credentials for a no-auth System One model', async () => {
  const readHeaders = vi.fn(() => ({ Authorization: 'Bearer stale-test-key', 'OpenAI-Project': 'stale-project' }));
  const fetch = vi.fn(async (url: string, init: RequestInit, beforeDispatch?: () => void) => {
    expect(url).toBe('http://localhost/v1/systemone');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    beforeDispatch?.();
    return Response.json({ answers: [{ name: 'q0', type: 'predicate', probability: 0.8 }] });
  });
  const run = createSystemOneDecisions({
    fetch,
    resolve: (modelId, providerId) => modelId === noAuthModel.id && providerId === noAuthModel.provider_id ? noAuthModel : undefined,
    readHeaders,
  });
  const result = await run({
    model: noAuthModel,
    questions: { ask: { type: 'noul', instructions: 'Is it a request?' } },
    state: 'Please send the report',
    context: { assertCurrent: () => {}, readImage: vi.fn() },
  });
  expect(result).toEqual({ ok: true, answers: { ask: { type: 'noul', noul: 0.8 } }, usage: null });
  expect(readHeaders).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledOnce();
});
