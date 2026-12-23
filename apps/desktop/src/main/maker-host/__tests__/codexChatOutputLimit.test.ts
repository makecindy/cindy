import type { ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { buildUserProvider, parseModelsListResponse } from '@cindy/model-providers';
import {
  beginProviderImportConfirm,
  clearProviderImportDraftsForTest,
  createProviderImportDraftFromFile,
  previewProviderImport,
} from '../../provider-import/providerImport.js';
import { setCustomProviders } from '../active-catalog.js';
import * as host from '../codex-proxy-host.desktop.js';
import { setCustomProviderKeyReader } from '../provider-route.js';
import { clearSessionProvider, setSessionProvider } from '../session-provider-store.js';

const upstream = vi.hoisted(() => vi.fn<typeof fetch>());
vi.mock('../outbound-fetch.desktop.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../outbound-fetch.desktop.js')>(),
  outboundFetch: upstream,
}));

const model = 'private-chat-alias';
const session = 'budget-test';
const thread = 'budget-thread';

afterEach(() => {
  host.unregister(session);
  host.clearCodexProxyAuthInjection();
  clearSessionProvider(session);
  setCustomProviderKeyReader(() => null);
  setCustomProviders([]);
  clearProviderImportDraftsForTest();
  upstream.mockReset();
});

it.each([
  { manual: undefined, discovered: undefined, limit: undefined },
  { manual: undefined, discovered: 24000, limit: 24000 },
  { manual: 32000, discovered: undefined, limit: 32000 },
  { manual: 2048, discovered: 24000, limit: 2048 },
])('respects Codex Chat limits from import ($manual) and discovery ($discovered)', async ({ manual, discovered, limit }) => {
  const scope = { dataOwnerId: 'owner-a', generation: 1 };
  const input = {
    kind: 'custom', name: 'Synthetic', auth: { method: 'apiKey', apiKey: 'synthetic' },
    endpoints: [{
      protocol: 'openai-chat', baseUrl: 'https://relay.example/v1', targets: ['codex'],
      models: [{ id: model, contextWindow: 1_000_000, maxOutputTokens: manual }],
    }],
  };
  const id = createProviderImportDraftFromFile(Buffer.from(JSON.stringify(input)), scope);
  previewProviderImport(id, scope, []);
  const { draft } = beginProviderImportConfirm(id, scope, []);
  if (draft.kind !== 'custom') throw new Error('Expected a custom provider');
  if (discovered) {
    const models = parseModelsListResponse({ data: [{ id: model, limit: { output: discovered } }] });
    draft.config.runtimes.codex!.models[0]!.discoveredMetadata = models![0]!.discoveredMetadata;
  }
  const provider = buildUserProvider(draft.config);
  expect(provider.models.codex![0]!.maxOutput).toBe(limit);
  setCustomProviders([provider]);
  setCustomProviderKeyReader(() => 'synthetic');
  setSessionProvider(session, provider.id);
  host.registerComposed(session, thread, 'test');
  host.setCodexProxyAuthInjection('env-key');

  for (const [requested, expected] of [[undefined, limit], [1024, 1024], [48000, limit ?? 48000]]) {
    const body = { model, input: [{ role: 'user', content: 'hello' }], stream: true, max_output_tokens: requested };
    const ctx = { reqId: 1, method: 'POST', url: '/responses', headers: { 'thread-id': thread } };
    const decision = await host.createModelRoutingTransform()(body, ctx);
    const res = Object.assign(new PassThrough(), { writeHead: vi.fn(), setHeader: vi.fn() });
    let text = '';
    res.on('data', data => { text += data; });
    const chunk = { id: 'fixture', model, choices: [{ index: 0, delta: { content: 'answer' }, finish_reason: 'length' }] };
    upstream.mockResolvedValueOnce(new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { 'Content-Type': 'text/event-stream' },
    }));
    await decision!.localHandler!({
      rawBody: Buffer.from(JSON.stringify(body)), parsedBody: body, ctx, res: res as unknown as ServerResponse,
    });
    const payload = JSON.parse(String(upstream.mock.lastCall![1]!.body));
    expect(payload.max_tokens).toBe(expected);
    expect(payload.max_completion_tokens).toBeUndefined();
    expect(body.max_output_tokens).toBe(requested);
    expect(text).toContain('response.incomplete');
    expect(text).toContain('max_output_tokens');
  }
});
