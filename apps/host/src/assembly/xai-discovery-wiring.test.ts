import assert from 'node:assert/strict';
import test from 'node:test';
import { batchOneSources } from './wiring/services.js';

const deep: unknown = new Proxy(function () {}, {
  get: (_t, key) => (key === 'then' || key === Symbol.toPrimitive ? undefined : deep),
  apply: () => deep,
});

function modelsPort(config: unknown) {
  const services = new Proxy({}, { get: (_t, key) => (key === 'account' ? { realm: 'global' } : deep) });
  return batchOneSources(services as never, {
    current: () => true, account: deep, modelAccess: deep, config, modelGroups: deep,
    fallback: deep, observeControl: deep, invalidateBot: () => {},
  } as never).models!;
}

test('refreshing the Grok provider reaches the Host xAI account model discovery', async () => {
  const scope = { signal: new AbortController().signal, assertBeforeCommit() {} };
  const seen: unknown[] = [];
  const publish = () => true;
  const models = modelsPort({ xaiModelDiscovery: { discoverScoped: async (input: unknown) => { seen.push(input); return publish; } } });
  assert.equal(await models.discovery.xai(scope), publish);
  assert.deepEqual(seen, [scope]);
});

test('refreshing the Grok and ChatGPT providers reaches the Host media model discovery', async () => {
  const scope = { signal: new AbortController().signal, assertBeforeCommit() {} };
  const seen: string[] = [];
  const publish = () => true;
  const models = modelsPort({ mediaModelDiscovery: {
    discoverXaiMediaScoped: async () => { seen.push('xai'); return publish; },
    discoverOpenAiMediaScoped: async () => { seen.push('openai'); return publish; },
  } });
  assert.equal(await models.discovery.xaiMedia(scope), publish);
  assert.equal(await models.discovery.openaiMedia(scope), publish);
  assert.deepEqual(seen, ['xai', 'openai']);
});
