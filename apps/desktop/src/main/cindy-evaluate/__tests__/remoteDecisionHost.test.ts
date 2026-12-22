import { beforeEach, expect, it, vi } from 'vitest';
import type { UtilityTextRequestOptions } from '../../utility-model/oneShotCandidates.js';
import { listHostedDecisionModels, runHostedDecision } from '../remoteDecisionHost.js';

const mocks = vi.hoisted(() => ({
  explicit: vi.fn(), ordinary: vi.fn(), resolve: vi.fn(), list: vi.fn(),
}));
vi.mock('../../utility-model/oneShotCandidates.js', () => ({
  requestUtilityText: mocks.ordinary, requestExplicitUtilityText: mocks.explicit,
}));
vi.mock('../../maker-host/index.js', () => ({ getMaker: () => ({}) }));
vi.mock('../ownModels.js', () => ({ resolveOwnDecisionModel: mocks.resolve, listOwnDecisionModels: mocks.list }));
vi.mock('../openaiNativeDecisions.js', () => ({}));
vi.mock('../decisionInput.js', () => ({}));

const model = { id: 'test', provider_id: 'provider', agentKind: 'codex', execution_mode: 'llm_simulated' };
const route = { model: 'test', providerId: 'provider', agentKind: 'codex' } as const;
const image = { mediaType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };
const state = { prompt: '查看当前画面', image };
const questions = { cindyTestVision: { type: 'choice', instructions: 'cindy-test-vision-v1', criteria: { stop: 'stop' } } };
const request = { ...route, questions, state, signal: new AbortController().signal, assertAllowed: vi.fn(), onUsage: vi.fn() };
const text = '{"action":"stop"}';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.resolve.mockReturnValue(model);
  mocks.list.mockReturnValue([model]);
});

it('advertises the vision adapter and uses an explicit tool-free route with guest billing', async () => {
  expect(listHostedDecisionModels({isGuest:true,guestProviderId:'provider',isAllowed:()=>true})[0]).toMatchObject({cindyTestVision:true});
  mocks.explicit.mockImplementation(async (prompt: string, options: UtilityTextRequestOptions) => {
    expect(prompt).toBe(state.prompt);
    expect(options).toMatchObject({ ...route, inlineImage: image, maxTokens: 1024 });
    expect(options).not.toHaveProperty('tools');
    expect(await options.beforeDispatch?.(route)).toBe(true);
    expect(options.validateResponse?.('{"action":"stop","tools":[]}')).toBe(false);
    expect(options.validateResponse?.(text)).toBe(true);
    return { ok: true, ...route, text };
  });
  expect(await runHostedDecision(request)).toMatchObject({ok:true,answers:{cindyTestVision:{text}}});
  expect(request.onUsage).toHaveBeenCalledWith(expect.objectContaining({samples:[expect.objectContaining({model:'test',turns:1})]}));
  expect(mocks.ordinary).not.toHaveBeenCalled();
});

it('rejects malformed frames, mixed questions, swapped routes, and cancellation before dispatch', async () => {
  for (const invalid of [
    { ...state, tools: [] }, { ...state, image: { ...image, mediaType: 'image/jpeg' } },
    { ...state, image: { ...image, data: 'A'.repeat(100000) } }, { ...state, image: { ...image, data: 'invalid!' } },
  ]) expect(await runHostedDecision({ ...request, state: invalid })).toMatchObject({ok:false,errorCode:'INVALID_INPUT'});
  expect(await runHostedDecision({ ...request, questions: { ...questions, extra: {} } })).toMatchObject({ok:false});
  expect(await runHostedDecision({ ...request, model:'other' })).toMatchObject({ok:false});
  expect(await runHostedDecision({ ...request, signal:AbortSignal.abort() })).toMatchObject({ok:false});
  expect(mocks.explicit).not.toHaveBeenCalled();
  expect(mocks.ordinary).not.toHaveBeenCalled();
});

it('rechecks the selected provider and member permission immediately before sending', async () => {
  for (const swapped of [true,false]) {
    mocks.explicit.mockImplementationOnce(async (_prompt: string, options: UtilityTextRequestOptions) => {
      if (!swapped) request.assertAllowed.mockImplementationOnce(() => { throw Error('denied'); });
      expect(await options.beforeDispatch?.(swapped ? {...route, providerId:'other'} : route)).toBe(false);
      return {ok:false,reason:'no_candidate',attempts:[]};
    });
    expect(await runHostedDecision(request)).toMatchObject({ok:false,errorCode:'MODEL_NOT_AUTHORIZED'});
  }
});
