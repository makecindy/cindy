import assert from 'node:assert/strict';
import test from 'node:test';
import { checkHostIpcArgs, checkHostIpcValue, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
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
    'maker:provider:detect', 'maker:provider:detect:v2', 'maker:provider:detect:v3',
    'maker:provider:models-fetch', 'maker:provider:models-fetch:v2', 'maker:provider:models-fetch:v3',
  ] as const) {
    const result = await handlers[channel]([{ baseUrl, agent: 'pi', authMethod: 'apiKey' }], {} as HostIpcHandlerContext);
    assert.equal(checkHostIpcValue(findHostIpcEntry(channel)!.result, result), null, channel);
    const listing = channel.includes(':detect') ? (result as { catalog: typeof catalog }).catalog : result as typeof catalog;
    const [inferred, declared] = listing.models;
    assert.equal(inferred.discoveredMetadata?.contextWindow, 64000);
    assert.equal(inferred.nativeApiInferred, channel.endsWith(':v3') ? true : undefined);
    assert.equal(inferred.discoveredMetadata?.nativeApi, channel.endsWith(':v3') ? 'openai-completions' : undefined);
    assert.equal(declared.discoveredMetadata?.nativeApi, 'openai-completions');
  }
});

test('a manual account usage refresh reaches the Host as a user action', async () => {
  const entry = findHostIpcEntry('maker:provider:account-usage')!;
  const args = [{ providerId: 'kimi', agent: 'pi', forceRefresh: true, userInitiated: true }, { sender: 1 }];
  assert.equal(checkHostIpcArgs(entry, args), null);
  let received: unknown;
  const handlers = wave4ModelProvidersFamily.bind({
    providerDocument: () => ({ quota: async (_caller: unknown, _command: unknown, input: unknown) => { received = input; } }),
  } as unknown as HostAssemblyContext);
  await handlers['maker:provider:account-usage'](args, {} as HostIpcHandlerContext);
  assert.deepEqual(received, args);
});
