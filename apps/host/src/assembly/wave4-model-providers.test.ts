import assert from 'node:assert/strict';
import test from 'node:test';
import { checkHostIpcValue, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { parseModelsListResponse } from '@cindy/model-providers';
import type { HostAssemblyContext } from './context.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { wave4ModelProvidersFamily } from './wave4-model-providers.js';

test('only clients that distinguish inferred Copilot protocols receive the fallback', async () => {
  const baseUrl = 'https://api.githubcopilot.com';
  const chat = { vendor: 'Azure OpenAI', capabilities: { type: 'chat' } };
  const models = parseModelsListResponse({ data: [
    { ...chat, id: 'inferred', context_window: 64000 },
    { ...chat, id: 'declared', supported_endpoints: ['/chat/completions'] },
  ] }, baseUrl + '/models')!;
  const catalog = { ok: true, complete: true, models };
  const diagnostics = {
    modelsFetch: async () => catalog,
    detect: async () => ({ candidates: [], reason: 'insufficient_evidence', catalog }),
  };
  const handlers = wave4ModelProvidersFamily.bind({
    providerDocument: () => ({ diagnostics }),
  } as unknown as HostAssemblyContext);
  for (const channel of [
    'maker:provider:detect', 'maker:provider:detect:v2', 'maker:provider:detect:v3', 'maker:provider:detect:v4',
    'maker:provider:models-fetch', 'maker:provider:models-fetch:v2', 'maker:provider:models-fetch:v3', 'maker:provider:models-fetch:v4',
  ] as const) {
    const result = await handlers[channel]([{ baseUrl, agent: 'pi', authMethod: 'apiKey' }], {} as HostIpcHandlerContext);
    assert.equal(checkHostIpcValue(findHostIpcEntry(channel)!.result, result), null, channel);
    const listing = channel.includes(':detect') ? (result as { catalog: typeof catalog }).catalog : result as typeof catalog;
    const [inferred, declared] = listing.models;
    const infersProtocol = channel.endsWith(':v3') || channel.endsWith(':v4');
    assert.equal(inferred.discoveredMetadata?.contextWindow, 64000);
    assert.equal(inferred.nativeApiInferred, infersProtocol ? true : undefined);
    assert.equal(inferred.discoveredMetadata?.nativeApi, infersProtocol ? 'openai-completions' : undefined);
    assert.equal(declared.discoveredMetadata?.nativeApi, 'openai-completions');
  }
});

test('catalog v3 keeps the original failure code while v4 reports the admission rejection', async () => {
  for (const [status, legacy] of [[422, 'UNKNOWN'], [403, 'AUTH_FORBIDDEN']] as const) {
    const rejected = { ok: false, code: 'PROVIDER_CLIENT_ADMISSION_REJECTED', status, complete: false };
    const diagnostics = {
      modelsFetch: async () => rejected,
      detect: async () => ({ candidates: [], reason: 'insufficient_evidence', catalog: rejected }),
    };
    const handlers = wave4ModelProvidersFamily.bind({
      providerDocument: () => ({ diagnostics }),
    } as unknown as HostAssemblyContext);
    for (const [channel, expected] of [
      ['maker:provider:detect:v2', legacy], ['maker:provider:detect:v3', legacy], ['maker:provider:detect:v4', 'PROVIDER_CLIENT_ADMISSION_REJECTED'],
      ['maker:provider:models-fetch:v2', legacy], ['maker:provider:models-fetch:v3', legacy], ['maker:provider:models-fetch:v4', 'PROVIDER_CLIENT_ADMISSION_REJECTED'],
    ] as const) {
      const input = { baseUrl: 'https://ordinary.test/v1', agent: 'pi', authMethod: 'apiKey', ...(channel.includes(':detect') && { requestId: 'probe' }) };
      const result = await handlers[channel]([input], {} as HostIpcHandlerContext);
      assert.equal(checkHostIpcValue(findHostIpcEntry(channel)!.result, result), null, channel);
      const listing = channel.includes(':detect') ? (result as { catalog: { code?: string } }).catalog : result as { code?: string };
      assert.equal(listing.code, expected, channel + ' ' + status);
    }
  }
});
