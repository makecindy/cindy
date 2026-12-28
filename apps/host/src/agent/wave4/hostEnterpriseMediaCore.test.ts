import assert from 'node:assert/strict';
import test from 'node:test';
import type { CindyMediaToolRequest } from 'cindy-tools';
import type { MediaDownloadContext } from '../../../../desktop/src/main/cindy-media/mediaDownloadCore.js';
import type { ProviderMediaRuntimeModel } from '../../../../desktop/src/main/cindy-media/providerMediaRuntime.js';
import { createHostEnterpriseMediaGate, type HostEnterpriseMediaGatePorts } from './hostEnterpriseMediaCore.js';

const enterprise: ProviderMediaRuntimeModel = {
  id: 'byok-acme/tts', name: 'Speech', providerId: 'byok-acme', mode: 'audio_speech', guideDriven: true,
  guideProtocol: 'tokenhub-minimax-tts', sourceAgent: 'pi', sourceAgents: ['pi'], modalities: { input: ['text'], output: ['audio'] },
};

function gate(overrides: Partial<HostEnterpriseMediaGatePorts> = {}) {
  const calls: Array<{ request: CindyMediaToolRequest; context: MediaDownloadContext; sessionId?: string }> = [];
  let writable = true;
  let writerCurrent = true;
  const call = createHostEnterpriseMediaGate({
    invoke: async (request, context, sessionId) => {
      calls.push({ request, context, sessionId });
      return { ok: true, status: 'complete' };
    },
    readBinding: async id => id === 'enterprise'
      ? { providerId: 'byok-acme', executor: 'provider-http', connectionRevision: 'r', sourceAgent: 'pi', guideSource: 'official', guideProtocol: 'tokenhub-minimax-tts' }
      : id === 'personal'
        ? { providerId: 'tencent-tokenhub', executor: 'provider-http', connectionRevision: 'r', sourceAgent: 'pi', guideSource: 'official' }
        : null,
    enterprise: () => ({
      waitForDirectory: async () => {},
      models: capabilities => capabilities?.every(capability => capability === 'audio.generate') ? [enterprise] : [],
      findModel: (providerId, modelId) => (providerId === undefined || providerId === enterprise.providerId) && modelId === enterprise.id ? enterprise : undefined,
      paused: (providerId, modelId) => (providerId === undefined || providerId === enterprise.providerId) && modelId === 'byok-acme/paused-video',
    }),
    captureWriter: () => () => { if (!writerCurrent) throw Object.assign(new Error('账号已切换'), { code: 'ACCOUNT_CHANGED' }); },
    assertWritable: () => { if (!writable) throw Object.assign(new Error('资料已交给桌面端'), { code: 'PROFILE_HELD' }); },
    ...overrides,
  });
  return { call, calls, hold: () => { writable = false; }, switchAccount: () => { writerCurrent = false; } };
}

test('list_models keeps enterprise rows, their unavailable entries and guidance, and drops the rest', async () => {
  const g = gate({
    invoke: async () => ({
      ok: true,
      models: [{ id: 'xd-tts', provider_id: 'xd' }, { id: enterprise.id, provider_id: enterprise.providerId }],
      unavailable: [{ modelId: 'xd-video', errorCode: 'GUIDE_NOT_AVAILABLE' }, { modelId: enterprise.id, errorCode: 'GUIDE_SERVICE_UNAVAILABLE' }],
      unavailable_model_count: 2,
      guidance: 'fixture guidance',
    }),
  });
  assert.deepEqual(await g.call({ action: 'list_models', capability: 'audio.generate' }), {
    ok: true,
    models: [{ id: enterprise.id, provider_id: enterprise.providerId }],
    unavailable: [{ modelId: enterprise.id, errorCode: 'GUIDE_SERVICE_UNAVAILABLE' }],
    unavailable_model_count: 1,
    guidance: 'fixture guidance',
  });
  const only = gate({ invoke: async () => ({ ok: true, models: [{ id: enterprise.id, provider_id: enterprise.providerId }],
    unavailable: [{ modelId: 'xd-video' }], unavailable_model_count: 1, guidance: 'gateway guidance' }) });
  assert.deepEqual(await only.call({ action: 'list_models' }), { ok: true, models: [{ id: enterprise.id, provider_id: enterprise.providerId }] });
  assert.deepEqual(await only.call({ action: 'list_models', capability: 'video.generate' }), { ok: false, errorCode: 'CAPABILITY_NOT_SUPPORTED',
    message: 'Host 的 media 工具目前只提供企业管理员发布的媒体模型，当前账号没有支持该能力的企业媒体模型',
    retryable: false, outcomeKnown: true, allowedActions: ['use_another_tool'] });
});

test('list_models discards the downstream result after the request account retires', async () => {
  const entered = Promise.withResolvers<void>();
  const downstream = Promise.withResolvers<Record<string, unknown>>();
  const g = gate({ invoke: () => { entered.resolve(); return downstream.promise; } });
  const pending = g.call({ action: 'list_models', capability: 'audio.generate' });
  await entered.promise;
  g.switchAccount();
  downstream.resolve({ ok: true, models: [{ id: enterprise.id, provider_id: enterprise.providerId }] });
  const result = await pending;
  assert.equal(result.errorCode, 'ACCOUNT_CHANGED');
  assert.equal(result.models, undefined);
});

test('only enterprise bindings reach the executor, with a Host download context that refuses off-Guide hosts', async () => {
  const g = gate();
  assert.equal((await g.call({ action: 'poll', invocationId: 'personal' })).errorCode, 'UNSUPPORTED_CAPABILITY');
  assert.equal((await g.call({ action: 'prepare', capability: 'audio.generate', modelId: enterprise.id, sourceInvocationId: 'personal' })).errorCode,
    'INVOCATION_NOT_FOUND');
  assert.equal(g.calls.length, 0);
  assert.equal((await g.call({ action: 'request', invocationId: 'enterprise', body: { text: 'hi' } }, undefined, 'session-a')).ok, true);
  const [{ context, sessionId }] = g.calls;
  assert.equal(sessionId, 'session-a');
  await assert.rejects(context.confirm({ source: 'https://elsewhere.example', reasons: [] }), { code: 'MEDIA_DOWNLOAD_CONFIRMATION_REQUIRED' });
  context.assertActive();
  g.switchAccount();
  assert.throws(() => context.assertActive(), { code: 'ACCOUNT_CHANGED' });
  assert.throws(() => context.assertProfileWritable?.(), { code: 'ACCOUNT_CHANGED' });
});

test('an incoming session context keeps its approvals and the profile hold stops the call before any read', async () => {
  const g = gate();
  const approvals = new Set<string>();
  let confirmed = 0;
  let active = true;
  const incoming: MediaDownloadContext = {
    approvals,
    assertActive: () => { if (!active) throw Object.assign(new Error('turn ended'), { code: 'MEDIA_DOWNLOAD_DEFERRED' }); },
    confirm: async () => { confirmed += 1; return true; },
  };
  await g.call({ action: 'poll', invocationId: 'enterprise' }, incoming);
  const [{ context }] = g.calls;
  assert.equal(context.approvals, approvals);
  assert.equal(await context.confirm({ source: 'https://cdn.example', reasons: [] }), true);
  assert.equal(confirmed, 1);
  active = false;
  assert.throws(() => context.assertActive(), { code: 'MEDIA_DOWNLOAD_DEFERRED' });
  g.hold();
  const held = await g.call({ action: 'poll', invocationId: 'enterprise' });
  assert.equal(held.errorCode, 'PROFILE_HELD');
  assert.equal(g.calls.length, 1);
  assert.equal((await gate({ enterprise: () => null }).call({ action: 'list_models' })).errorCode, 'UNSUPPORTED_CAPABILITY');
});

test('prepare names a paused enterprise model and never reaches the executor, while its earlier invocation still polls', async () => {
  const g = gate();
  for (const providerId of [undefined, 'byok-acme']) {
    const refused = await g.call({ action: 'prepare', capability: 'video.generate', providerId, modelId: 'byok-acme/paused-video' });
    assert.equal(refused.errorCode, 'MODEL_PAUSED');
    assert.deepEqual(refused.allowedActions, ['choose_another_model', 'use_another_tool']);
  }
  assert.equal((await g.call({ action: 'prepare', capability: 'video.generate', modelId: 'byok-acme/unknown' })).errorCode, 'MODEL_NOT_AVAILABLE');
  assert.equal(g.calls.length, 0);
  assert.equal((await g.call({ action: 'poll', invocationId: 'enterprise' })).ok, true);
  assert.equal(g.calls.length, 1);
});
