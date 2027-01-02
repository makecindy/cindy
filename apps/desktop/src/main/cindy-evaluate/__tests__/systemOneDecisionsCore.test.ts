import { expect, it, vi } from 'vitest';
import sharp from 'sharp';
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
    expect(JSON.parse(String(init.body))).toEqual({
      model: noAuthModel.id,
      state: 'Please send the report',
      questions: { q0: { type: 'noul', instructions: 'Is it a request?' } },
    });
    beforeDispatch?.();
    return Response.json({ answers: { q0: { type: 'noul', noul: 0.8 } } });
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

it('sends native questions and image assets, then returns named answers and actual token counts', async () => {
  const model: OwnDecisionModel = {
    ...noAuthModel, id: 'jev-preview', nativeAuthMode: 'api_key',
    nativeEndpoint: 'https://api.typesafe.ai/v1/systemone',
  };
  const image = await sharp({ create: { width: 256, height: 256, channels: 3, background: 'red' } }).png().toBuffer();
  const questions = {
    isRed: { type: 'noul', instructions: 'Is this red?', criteria: { true: 'red', false: 'any other color' } },
    color: { type: 'choice', instructions: 'Which color?', criteria: { red: 'red', blue: 'blue' } },
    brightness: { type: 'score', instructions: 'How bright?', criteria: ['dark', 'bright'] },
  };
  const choice = { type: 'choice', choice: 'red', confidence: 0.8, probabilities: { red: 0.9, blue: 0.1 } };
  const score = { type: 'score', score: 0.7, confidence: 0.6, probabilities: { 0: 0.3, 1: 0.7 }, legend: { 0: 'dark', 1: 'bright' } };
  const fetch = vi.fn(async (url: string, init: RequestInit, beforeDispatch?: () => void) => {
    expect(url).toBe(model.nativeEndpoint);
    expect(init.headers).toEqual({
      Authorization: 'Bearer test-key', 'Content-Type': 'application/json', 'TypeSafe-Danger-Zone-Images': 'true',
    });
    const body = JSON.parse(String(init.body));
    const placeholder = body.state[1];
    expect(placeholder).toEqual(expect.any(String));
    expect(body).toEqual({
      model: model.id, state: ['Evaluate the image', placeholder],
      questions: { q0: questions.isRed, q1: questions.color, q2: questions.brightness },
      assets: { [placeholder]: { type: 'image', format: 'png', data_base64: expect.any(String) } },
    });
    expect(await sharp(Buffer.from(body.assets[placeholder].data_base64, 'base64')).metadata())
      .toMatchObject({ format: 'png', width: 256, height: 256 });
    beforeDispatch?.();
    return Response.json({
      model: model.id, answers: { q2: score, q0: { type: 'noul', noul: 0.9 }, q1: choice },
      usage: { input_tokens: 120, output_tokens: 12 },
    });
  });
  const run = createSystemOneDecisions({
    fetch, resolve: () => model, readHeaders: () => ({ Authorization: 'Bearer test-key' }),
  });
  const onUsage = vi.fn();
  const result = await run({
    model, questions, onUsage,
    state: [{ type: 'text', text: 'Evaluate the image' }, { type: 'image_url', image_url: { url: '/image.png' } }],
    context: { assertCurrent: () => {}, readImage: async () => image },
  });
  expect(result).toEqual({
    ok: true, answers: { isRed: { type: 'noul', noul: 0.9 }, color: choice, brightness: score },
    usage: { input_tokens: 120, output_tokens: 12, cached_tokens: 0, cache_write_tokens: 0 },
  });
  expect(onUsage).toHaveBeenCalledExactlyOnceWith({
    inputTokens: 120, outputTokens: 12, cacheReadTokens: 0, cacheCreateTokens: 0,
  });
});

it.each([
  [422, { detail: [] }, 'INVALID_INPUT'],
  [200, { answers: { q1: { type: 'noul', noul: 0.8 } } }, 'BAD_MODEL_OUTPUT'],
])('reports the appropriate error for a System One HTTP %i response', async (status, body, code) => {
  const run = createSystemOneDecisions({
    fetch: async (_url, _init, beforeDispatch) => {
      beforeDispatch?.();
      return Response.json(body, { status });
    },
    resolve: () => noAuthModel,
    readHeaders: () => ({}),
  });
  expect(await run({
    model: noAuthModel,
    state: { ticket: 'Please send the report' },
    questions: { ask: { type: 'noul', instructions: 'Is it a request?' } },
    context: { assertCurrent: () => {}, readImage: vi.fn() },
  })).toMatchObject({ ok: false, errorCode: code });
});
