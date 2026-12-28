import { request as httpRequest } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { acpHarnessKeyFromProviderId, acpHostProviderIdFromProviderId } from '@cindy/maker-core';
import { BUNDLED_CATALOG, mergeWithBundled, parseCatalog, providerPresetOAuth, providerPresetOAuthRuntimes, type CustomProviderConfig } from '@cindy/model-providers';
import { presetConnectionRuntime } from '../../../shared/presetConnectionRuntime.js';
import { isAcpInlineMediaLimit } from '../../../shared/inputError.js';

import {
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
} from '../../../shared/pluginEngines.js';
import { parsePluginEngineProviderId } from '../../plugin-engine-accounts/ids.js';
import { getBaseOfficialCatalog, setActiveCatalog, setXdGatewayModels, type XdGatewayModelInfo } from '../active-catalog.js';
import {
  createPluginHarnessModelProxyOpener,
  geminiMediaExplainsBodyLimit,
  openPluginHarnessModelProxy,
  resolveHostModelProxyRoute,
  type PluginHarnessModelProxyRoute,
} from '../pluginHarnessModelProxy.js';

describe('pluginHarnessModelProxy', () => {
  async function openGeminiTestProxy() {
    const outboundFetch = vi.fn<typeof fetch>().mockImplementation(async () => new Response('{}'));
    const proxy = await openPluginHarnessModelProxy({
      providerId: 'fixture-google', protocol: 'google-generative-ai',
      upstreamBaseUrl: 'https://fixture.example/v1beta', upstreamModelId: 'gemini-fixture',
      resolveUpstreamHeaders: async () => ({}),
    }, { outboundFetch });
    const request = (contents: unknown[], chunked = false) => new Promise<Response>((resolve, reject) => {
      const body = JSON.stringify({ contents });
      const req = httpRequest(`${proxy.url}/v1beta/models/gemini-fixture:generateContent`, {
        method: 'POST', agent: false,
        headers: { 'content-type': 'application/json', 'x-goog-api-key': proxy.token,
          ...(chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': Buffer.byteLength(body) }) },
      }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode })));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(body);
    });
    return { proxy, request, outboundFetch };
  }

  it('delivers the media rejection while a closing Gemini connection is still uploading history', async () => {
    const { proxy, request, outboundFetch } = await openGeminiTestProxy();
    const image = { inlineData: { mimeType: 'image/jpeg', data: 'A'.repeat(299_500) } };
    const turn = { role: 'user', parts: Array.from({ length: 5 }, () => image) };
    const history = Array.from({ length: 22 }, () => turn);
    try {
      expect((await request(history)).status).toBe(200);
      history.push(turn);
      for (const contents of [history, [...history, { role: 'user', parts: [{ text: 'continue' }] }]]) {
        const response = await request(contents);
        expect(response.status).toBe(413);
        const body = await response.json() as { error: { message: string } };
        expect(isAcpInlineMediaLimit(`ACP session/prompt failed (-32603): agent executor error: generating and executing: Error 0, Message: ${body.error.message}, Status: , Details: []`)).toBe(true);
      }
      expect(outboundFetch).toHaveBeenCalledOnce();
    } finally {
      await proxy.close();
    }
  });

  it.each([
    ['tool previews across turns', 'image/png', 40, 1, true],
    ['PDFs across turns', 'application/pdf', 40, 1, false],
    ['page images in one turn', 'image/png', 1, 40, false],
    ['page images in one tool result', 'image/jpeg', 1, 40, true],
    ['one large PDF in a tool result', 'application/pdf', 1, 1, true],
  ] as const)('recognizes the Gemini media limit for %s followed by text', async (_, mimeType, turns, pages, tool) => {
    const { proxy, request, outboundFetch } = await openGeminiTestProxy();
    const page = { inlineData: { mimeType, data: 'A'.repeat(40 * 1024 * 1024 / turns / pages) } };
    const parts = Array.from({ length: pages }, () => page);
    const turn = { role: 'user', parts: tool ? [{ functionResponse: { name: 'preview', response: {}, parts } }] : parts };
    try {
      const response = await request([...Array.from({ length: turns }, () => turn), { role: 'user', parts: [{ text: 'continue' }] }]);
      expect(response.status).toBe(413);
      const body = await response.json() as { error: { message: string } };
      expect(isAcpInlineMediaLimit(`ACP session/prompt failed (-32603): agent executor error: ${body.error.message}`)).toBe(true);
      expect(outboundFetch).not.toHaveBeenCalled();
    } finally {
      await proxy.close();
    }
  });

  it('keeps confirmed Gemini media when tool data is cut inside a Unicode escape', () => {
    const history = { parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }] };
    const tool = { parts: [{ functionResponse: { name: 'preview', response: { data: '\u0001' } } }] };
    const body = JSON.stringify({ contents: [history, tool] });
    const escapeStart = body.indexOf('\\u0001');
    for (let length = 1; length < 6; length++) {
      const prefix = Buffer.from(body.slice(0, escapeStart + length));
      expect(geminiMediaExplainsBodyLimit([prefix], String(32 * 1024 * 1024 + 4))).toBe(true);
      expect(geminiMediaExplainsBodyLimit([prefix], String(32 * 1024 * 1024 + 5))).toBe(false);
    }
  });

  function geminiImageTurn() {
    return { role: 'user', parts: [{ inlineData: { mimeType: 'image/jpeg', data: 'A'.repeat(1024 * 1024) } }] };
  }

  it.each([
    ['text alone', () => [{ role: 'user', parts: [{ text: 'x'.repeat(33 * 1024 * 1024) }] }]],
    ['oversized text after an image', () => [geminiImageTurn(), { role: 'user', parts: [{ text: 'x'.repeat(33 * 1024 * 1024) }] }]],
    ['serialized media in text', () => [{ role: 'user', parts: [{ text: JSON.stringify(geminiImageTurn()).repeat(33) }] }]],
    ['media in tool response metadata', () => [{
      role: 'user', parts: [{ functionResponse: { name: 'preview', response: { parts: Array(33).fill(geminiImageTurn().parts[0]) } } }],
    }]],
    ['a non-PDF MIME type', () => [{
      role: 'user', parts: [{ inlineData: { mimeType: 'application/pdfx', data: 'A'.repeat(33 * 1024 * 1024) } }],
    }]],
  ] as const)('keeps the general Gemini body limit for %s', async (_, contents) => {
    const { proxy, request, outboundFetch } = await openGeminiTestProxy();
    try {
      const rejected = await request(contents());
      expect(rejected.status).toBe(413);
      expect(await rejected.json()).toEqual({ error: { message: 'Request body exceeds maximum allowed size' } });
      expect(outboundFetch).not.toHaveBeenCalled();
    } finally {
      await proxy.close();
    }
  });

  it('offers text continuation only for a local Gemini body limit explained by confirmed inline media', async () => {
    const { proxy, request, outboundFetch } = await openGeminiTestProxy();
    const media = geminiImageTurn();
    try {
      const response = await request([...Array.from({ length: 33 }, () => media), { role: 'user', parts: [{ text: 'continue' }] }]);
      expect(response.status).toBe(413);
      const body = await response.json() as { error: { message: string } };
      expect(isAcpInlineMediaLimit(`ACP session/prompt failed (-32603): agent executor error: ${body.error.message}`)).toBe(true);
      expect(outboundFetch).not.toHaveBeenCalled();

      const unknownLength = await request(Array.from({ length: 33 }, () => media), true);
      expect(unknownLength.status).toBe(413);
      expect(await unknownLength.json()).toEqual({ error: { message: 'Request body exceeds maximum allowed size' } });
      expect(outboundFetch).not.toHaveBeenCalled();
      const resumed = await request([{ role: 'user', parts: [{ text: 'completed work; last requirement' }] }]);
      expect(resumed.status).toBe(200);
      await resumed.text();
      expect(JSON.parse(String(outboundFetch.mock.calls[0]?.[1]?.body))).toEqual({
        contents: [{ role: 'user', parts: [{ text: 'completed work; last requirement' }] }],
      });
      const belowLimit = await request(Array.from({ length: 31 }, () => media));
      expect(belowLimit.status).toBe(200);
      await belowLimit.text();
      expect(JSON.parse(String(outboundFetch.mock.calls[1]?.[1]?.body)).contents).toHaveLength(31);
      outboundFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Request body exceeds maximum allowed size' } }), { status: 413 }));
      const upstreamRejection = await request([media]);
      expect(upstreamRejection.status).toBe(413);
      expect(await upstreamRejection.json()).toEqual({ error: { message: 'Request body exceeds maximum allowed size' } });
      expect(outboundFetch).toHaveBeenCalledTimes(3);
      let finishUpload!: () => void;
      const rejectedBodyClosed = new Promise<void>(resolve => { finishUpload = resolve; });
      const unfinishedResponse = new Promise<number | undefined>((resolve, reject) => {
        const req = httpRequest(`${proxy.url}/v1beta/models/gemini-fixture:generateContent`, {
          method: 'POST', agent: false,
          headers: { 'x-goog-api-key': proxy.token, 'transfer-encoding': 'chunked' },
        }, res => { res.resume(); res.once('end', () => resolve(res.statusCode)); });
        req.once('error', reject);
        req.once('close', finishUpload);
        req.write('x'.repeat(32 * 1024 * 1024 + 1));
      });
      expect(await unfinishedResponse).toBe(413);
      await proxy.close();
      await rejectedBodyClosed;
    } finally {
      await proxy.close();
    }
  });

  it('reports published MiniMax plan limits to the harness and restores the offline fallback', async () => {
    const previous = getBaseOfficialCatalog();
    const preset = BUNDLED_CATALOG.presets!.find(entry => entry.id === 'minimax-cn')!;
    const modelId = 'MiniMax-M2.7';
    const agent = 'claude-code';
    const provider: CustomProviderConfig = {
      id: 'test-minimax-plan', name: 'MiniMax',
      auth: { method: 'oauth', oauth: providerPresetOAuth(preset.id)! },
      runtimes: { [agent]: {
        ...providerPresetOAuthRuntimes(preset)[agent]!,
        models: [{ id: modelId, name: modelId }],
      } },
    };
    const published = { ...BUNDLED_CATALOG, presets: [{ ...preset, runtimes: { [agent]: {
      ...preset.runtimes[agent]!,
      models: [{ id: modelId, name: modelId, maxOutputTokens: 131_072 }],
    } } }] };
    const resolve = (
      config = provider, protocol: 'anthropic-messages' | 'openai-responses' = 'anthropic-messages',
    ) => resolveHostModelProxyRoute({
      hostProviderId: config.id, modelId, supportedProtocols: [protocol],
    }, {
      isXaiSubscriptionProviderId: () => false, hasGrokOAuthLogin: () => false,
      getGrokAccessToken: async () => '', getCustomProvider: async () => config,
      readCustomProviderKey: () => undefined,
    });
    try {
      setActiveCatalog(mergeWithBundled(published), { authorityCatalog: published });
      await expect(resolve()).resolves.toMatchObject({
        protocol: 'anthropic-messages', contextWindow: 1_000_000, maxOutputTokens: 131_072,
      });
      const registry = BUNDLED_CATALOG.modelRegistry!;
      const nextRegistryRevision = (offset: number) => new Date(Date.parse(registry.updatedAt) + offset).toISOString();
      const registryOnly = {
        ...BUNDLED_CATALOG,
        presets: [],
        modelRegistry: { ...registry, updatedAt: nextRegistryRevision(1), interfaceProfiles: registry.interfaceProfiles!.map(profile =>
          profile.id === 'minimax-cn-anthropic-messages'
            ? { ...profile, defaults: { ...profile.defaults, maxOutputTokens: 131_072 } }
            : profile,
        ) },
      };
      setActiveCatalog(mergeWithBundled(registryOnly), { authorityCatalog: registryOnly });
      await expect(resolve()).resolves.toMatchObject({
        protocol: 'anthropic-messages', contextWindow: 1_000_000, maxOutputTokens: 131_072,
      });
      const responsesPreferred = {
        ...registryOnly,
        modelRegistry: {
          ...registryOnly.modelRegistry,
          interfaceProfiles: registryOnly.modelRegistry.interfaceProfiles.map(profile => {
            if (profile.id === 'minimax-cn-anthropic-messages') return { ...profile, defaultFor: [] };
            if (profile.id === 'minimax-cn-openai-responses') return {
              ...profile, defaultFor: ['claude-code' as const],
              defaults: { ...profile.defaults, maxOutputTokens: 65_536 },
            };
            return profile;
          }),
        },
      };
      setActiveCatalog(mergeWithBundled(responsesPreferred), { authorityCatalog: responsesPreferred });
      await expect(resolve()).resolves.toMatchObject({
        protocol: 'anthropic-messages', upstreamBaseUrl: 'https://api.minimaxi.com/anthropic',
        maxOutputTokens: 131_072,
      });
      const codex = providerPresetOAuthRuntimes(preset).codex!;
      expect(codex.models.find(model => model.id === modelId)?.api).toBe('anthropic-messages');
      await expect(resolve({ ...provider, runtimes: { codex } }, 'openai-responses'))
        .resolves.toMatchObject({
          protocol: 'openai-responses', upstreamBaseUrl: 'https://api.minimaxi.com/v1',
          maxOutputTokens: 65_536,
        });
      const legacySeeded = {
        ...provider,
        runtimes: { [agent]: { ...provider.runtimes[agent]!, models: [{
          id: modelId, name: modelId, api: 'anthropic-messages' as const,
          contextWindow: 204_800, supportsImageInput: false,
        }] } },
      };
      await expect(resolve(legacySeeded)).resolves.toMatchObject({
        protocol: 'anthropic-messages', contextWindow: 1_000_000, maxOutputTokens: 131_072,
      });
      for (const extra of [{}, { interfaceId: 'auto' }] as const) {
        const manual = {
          ...provider,
          runtimes: { [agent]: { ...provider.runtimes[agent]!, models: [{
            id: modelId, name: modelId, contextWindow: 204_800, supportsImageInput: false, ...extra,
          }] } },
        };
        await expect(resolve(manual)).resolves.toMatchObject({
          protocol: 'anthropic-messages', contextWindow: 204_800, maxOutputTokens: 131_072,
        });
      }
      const explicitDefaultPath = {
        ...registryOnly,
        modelRegistry: {
          ...registryOnly.modelRegistry,
          updatedAt: nextRegistryRevision(2),
          interfaceProfiles: registryOnly.modelRegistry.interfaceProfiles.map(profile =>
            profile.id === 'minimax-cn-anthropic-messages'
              ? { ...profile, baseUrl: 'https://api.minimaxi.com/anthropic/', requestPath: '/v1/messages' }
              : profile,
          ),
        },
      };
      setActiveCatalog(mergeWithBundled(explicitDefaultPath), { authorityCatalog: explicitDefaultPath });
      const liveRoute = await resolve();
      expect(liveRoute.requestPath).toBeUndefined();
      expect(liveRoute.maxOutputTokens).toBe(131_072);
      const differentRoute = {
        ...registryOnly,
        modelRegistry: {
          ...registryOnly.modelRegistry,
          updatedAt: nextRegistryRevision(3),
          interfaceProfiles: registryOnly.modelRegistry.interfaceProfiles.map(profile =>
            profile.id === 'minimax-cn-anthropic-messages'
              ? { ...profile, requestPath: '/v1/alternate-messages' }
              : profile,
          ),
        },
      };
      setActiveCatalog(mergeWithBundled(differentRoute), { authorityCatalog: differentRoute });
      expect(getBaseOfficialCatalog().modelRegistry?.interfaceProfiles?.find(
        profile => profile.id === 'minimax-cn-anthropic-messages',
      )?.requestPath).toBe('/v1/alternate-messages');
      const existingRoute = await resolve();
      expect(existingRoute).toMatchObject({
        protocol: liveRoute.protocol,
        upstreamBaseUrl: liveRoute.upstreamBaseUrl,
        contextWindow: 1_000_000,
        maxOutputTokens: 524_288,
      });
      expect(existingRoute.requestPath).toBe(liveRoute.requestPath);
      await expect(liveRoute.assertAuthorized?.()).resolves.toBeUndefined();
      const entryLimits = parseCatalog({
        ...registryOnly,
        modelRegistry: {
          ...registryOnly.modelRegistry,
          updatedAt: nextRegistryRevision(4),
          models: registry.models.map(entry =>
            entry.routes.some(route => route.providerId === 'minimax-cn' && route.modelId === modelId)
              ? { ...entry, maxOutputTokens: 262_144 }
              : entry,
          ),
          interfaceProfiles: registry.interfaceProfiles,
        },
      });
      setActiveCatalog(mergeWithBundled(entryLimits), { authorityCatalog: entryLimits });
      await expect(resolve()).resolves.toMatchObject({
        protocol: 'anthropic-messages', maxOutputTokens: 262_144,
      });
      setActiveCatalog(BUNDLED_CATALOG);
      await expect(resolve()).resolves.toMatchObject({ contextWindow: 1_000_000, maxOutputTokens: 524_288 });
    } finally {
      setActiveCatalog(previous);
    }
  });

  it.each([
    { basePath: 'api', apiVersion: 'v1' },
    { basePath: 'api/v1beta', apiVersion: 'v1beta' },
  ])('prepares Gemini $apiVersion generation under the approved model from $basePath', async ({ basePath, apiVersion }) => {
    const model = 'gemini-fixture';
    const protocol = 'google-generative-ai';
    const contents = [{ role: 'user', parts: [{ text: 'Original context' }] }];
    const folded = [{ role: 'user', parts: [{ text: 'Folded context' }] }];
    const upstreamBody = 'data: {"candidates":[]}\n\n';
    const outboundFetch = vi.fn(async () => new Response(upstreamBody, {
      headers: { 'content-type': 'text/event-stream' },
    }));
    let current = true;
    const prepareModelRequest = vi.fn(async () => ({ kind: 'transformed' as const,
      request: { model: 'other-model', contents: folded }, isCurrent: async () => current,
    }));
    const customProvider: CustomProviderConfig = {
      id: 'my-gemini', name: 'My Gemini', auth: { method: 'apiKey' },
      runtimes: { pi: { baseUrl: `https://example.test/${basePath}?tenant=example`, wireProtocol: protocol,
        models: [{ id: model, name: 'Gemini', contextWindow: 1_000_000, maxOutputTokens: 8192 }],
      } },
    };
    const route = await resolveHostModelProxyRoute({ hostProviderId: 'my-gemini', modelId: model, supportedProtocols: [protocol] }, {
      isXaiSubscriptionProviderId: () => false, hasGrokOAuthLogin: () => false,
      getGrokAccessToken: async () => '', getCustomProvider: async () => customProvider,
      readCustomProviderKey: () => 'fixture-upstream-key',
    });
    const proxy = await openPluginHarnessModelProxy(route, { outboundFetch, prepareModelRequest });
    const inference = (path: string, token = proxy.token) => fetch(`${proxy.url}/${apiVersion}/models/${path}`, {
      method: 'POST', headers: { 'x-goog-api-key': token }, body: JSON.stringify({ model: 'body-model', contents }),
    });
    try {
      expect((await inference(`${model}:streamGenerateContent`, 'invalid')).status).toBe(401);
      expect((await inference(`${model}:countTokens`)).status).toBe(404);
      expect(prepareModelRequest).not.toHaveBeenCalled();
      expect(outboundFetch).not.toHaveBeenCalled();

      const listed = await fetch(`${proxy.url}/${apiVersion}/models`, { headers: { 'x-goog-api-key': proxy.token } });
      expect(await listed.json()).toEqual({ models: [{ name: `models/${model}`, inputTokenLimit: 1_000_000,
        outputTokenLimit: 8192, supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
      }] });
      const stream = await inference('another-model:streamGenerateContent?key=untrusted');
      expect(stream.headers.get('content-type')).toBe('text/event-stream');
      expect(await stream.text()).toBe(upstreamBody);
      expect(prepareModelRequest).toHaveBeenCalledWith({ contents, model }, expect.any(AbortSignal));
      expect(outboundFetch).toHaveBeenLastCalledWith(`https://example.test/api/${apiVersion}/models/${model}:streamGenerateContent?tenant=example&alt=sse`, expect.objectContaining({
        body: JSON.stringify({ contents: folded }), redirect: 'manual',
        headers: expect.objectContaining({ 'x-goog-api-key': 'fixture-upstream-key' }),
      }));

      current = false;
      expect((await inference(`${model}:generateContent`)).status).toBe(200);
      expect(outboundFetch).toHaveBeenLastCalledWith(`https://example.test/api/${apiVersion}/models/${model}:generateContent?tenant=example`, expect.objectContaining({
        body: JSON.stringify({ contents }),
      }));
    } finally {
      await proxy.close();
    }
  });

  it('rewrites only authorized inference and never forwards a plugin-selected model', async () => {
    const input = [{ role: 'user', content: 'Original context' }];
    const folded = [{ role: 'user', content: 'Folded context' }];
    const outboundFetch = vi.fn(async () => new Response('{}'));
    let canApply = true;
    const prepareModelRequest = vi.fn(async () => ({
      kind: 'transformed' as const,
      request: { model: 'different-model', input: folded },
      isCurrent: async () => canApply,
    }));
    const proxy = await openPluginHarnessModelProxy({
      providerId: 'provider', protocol: 'openai-responses',
      upstreamBaseUrl: 'https://example.test/v1', upstreamModelId: 'allowed-model',
      resolveUpstreamHeaders: async () => ({ authorization: 'Bearer upstream-secret' }),
    }, { outboundFetch, prepareModelRequest });
    const inference = (token: string) => fetch(`${proxy.url}/responses`, {
      method: 'POST', headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: 'requested-model', input }),
    });
    try {
      expect((await inference('invalid')).status).toBe(401);
      expect(prepareModelRequest).not.toHaveBeenCalled();
      expect((await inference(proxy.token)).status).toBe(200);
      expect(prepareModelRequest).toHaveBeenCalledWith({ model: 'allowed-model', input }, expect.any(AbortSignal));
      expect(outboundFetch).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
        body: JSON.stringify({ model: 'allowed-model', input: folded }),
        headers: expect.objectContaining({ authorization: 'Bearer upstream-secret' }),
      }));

      canApply = false;
      expect((await inference(proxy.token)).status).toBe(200);
      expect(outboundFetch).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
        body: JSON.stringify({ model: 'allowed-model', input }),
      }));
    } finally {
      await proxy.close();
    }
  });

  it.each([true, false])('rejects upstream revocation during the final rewrite check (current: %s)', async current => {
    const outboundFetch = vi.fn(async () => new Response('{}'));
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<boolean>();
    let authorized = true;
    const proxy = await openPluginHarnessModelProxy({
      providerId: 'provider', protocol: 'openai-responses',
      upstreamBaseUrl: 'https://example.test/v1', upstreamModelId: 'allowed-model',
      assertAuthorized: () => {
        if (!authorized) throw new Error('Provider was revoked');
      },
      resolveUpstreamHeaders: async () => ({ authorization: 'Bearer fixture' }),
    }, {
      outboundFetch,
      prepareModelRequest: async () => ({
        kind: 'transformed', request: { input: 'folded' },
        isCurrent: () => {
          started.resolve();
          return finish.promise;
        },
      }),
    });
    try {
      const pending = fetch(`${proxy.url}/responses`, {
        method: 'POST', headers: { authorization: `Bearer ${proxy.token}` },
        body: JSON.stringify({ input: 'original' }),
      });
      await Promise.race([started.promise, pending.then(() => { throw new Error('Request bypassed the rewrite check'); })]);
      authorized = false;
      finish.resolve(current);
      expect((await pending).status).toBe(403);
      expect(outboundFetch).not.toHaveBeenCalled();
    } finally {
      finish.resolve(false);
      await proxy.close();
    }
  });

  it('routes a saved OpenCode Go model through Responses and rechecks the same route before forwarding', async () => {
    const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'opencode-go')!;
    const modelId = 'subq-savant-1.4-free';
    const model = preset.runtimes.pi!.models.find(item => item.id === modelId)!;
    const config: CustomProviderConfig = JSON.parse(JSON.stringify({
      id: 'saved-opencode-go', name: preset.name, runtimes: { pi: presetConnectionRuntime(preset, 'pi', [model]) },
    }));
    const resolve = (requestedModel: string, protocol: 'openai-responses' | 'anthropic-messages') =>
      resolveHostModelProxyRoute(
        { hostProviderId: config.id, modelId: requestedModel, supportedProtocols: [protocol] },
        {
          isXaiSubscriptionProviderId: () => false,
          hasGrokOAuthLogin: () => false,
          getGrokAccessToken: async () => '',
          getCustomProvider: async () => config,
          readCustomProviderKey: () => 'fixture-key',
        },
      );
    const route = await resolve(modelId, 'openai-responses');
    expect(route).toMatchObject({
      protocol: 'openai-responses',
      upstreamBaseUrl: 'https://opencode.ai/inference/go/openai/v1',
      upstreamModelId: modelId,
    });
    await expect(route.assertAuthorized?.()).resolves.toBeUndefined();

    config.runtimes.pi!.baseUrl = 'https://custom.example/v1';
    await expect(route.assertAuthorized?.()).rejects.toThrow('endpoint changed');

    const previousCatalog = getBaseOfficialCatalog();
    const modelRegistry = structuredClone(BUNDLED_CATALOG.modelRegistry!);
    modelRegistry.interfaceProfiles!.push({
      id: 'relay-chat', providerId: 'fixture-relay', api: 'openai-completions',
      inputBaseUrls: ['https://relay.example'], baseUrl: 'https://relay.example/v1',
      defaultFor: ['claude-code'], modelIds: ['relay-model'],
    });
    config.runtimes['claude-code'] = {
      catalogPresetId: 'fixture-relay', baseUrl: 'https://relay.example', wireProtocol: 'anthropic-messages',
      models: [{ id: 'relay-model', name: 'Relay model' }],
    };
    setActiveCatalog({ ...BUNDLED_CATALOG, modelRegistry });
    try {
      await expect(resolve('relay-model', 'anthropic-messages')).resolves.toMatchObject({
        protocol: 'anthropic-messages', upstreamBaseUrl: 'https://relay.example',
      });
    } finally {
      setActiveCatalog(previousCatalog);
    }
  });

  it('enforces ephemeral bearer auth, pins model id, injects live credentials, and streams SSE', async () => {
    const forwarded: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    let authorized = true;
    const onUpstreamError = vi.fn();

    const route: PluginHarnessModelProxyRoute = {
      providerId: 'xai',
      protocol: 'openai-responses',
      upstreamBaseUrl: 'https://cli-chat-proxy.grok.com/v1',
      upstreamModelId: 'grok-4.6',
      assertAuthorized: () => {
        if (!authorized) throw new Error('account switched');
      },
      resolveUpstreamHeaders: async () => ({
        authorization: 'Bearer real-supergrok-oauth-token',
        'x-xai-token-auth': 'xai-grok-cli',
      }),
      onUpstreamError,
    };

    const proxy = await openPluginHarnessModelProxy(route, {
      outboundFetch: async (input, init) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        forwarded.push({ url, headers, body });
        if (body.trigger401) {
          return new Response('{"error":"token_revoked"}', {
            status: 401,
            headers: { 'content-type': 'application/json' },
          });
        }
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('event: response.completed\ndata: {"ok":true}\n\n'));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });

    try {
      const unauth = await fetch(`${proxy.url}/models`);
      expect(unauth.status).toBe(401);
      const badToken = await fetch(`${proxy.url}/models`, {
        headers: { authorization: 'Bearer wrong-token' },
      });
      expect(badToken.status).toBe(401);

      const modelsRes = await fetch(`${proxy.url}/models`, {
        headers: { authorization: `Bearer ${proxy.token}` },
      });
      expect(modelsRes.status).toBe(200);
      expect(await modelsRes.json()).toEqual({
        object: 'list',
        data: [{ id: 'grok-4.6', object: 'model', owned_by: 'xai' }],
      });
      const apiKeyRes = await fetch(`${proxy.url}/api-key`, {
        headers: { authorization: `Bearer ${proxy.token}` },
      });
      expect(apiKeyRes.status).toBe(200);
      expect(forwarded).toHaveLength(0);

      const wrongPath = await fetch(`${proxy.url}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'grok-4.6' }),
      });
      expect(wrongPath.status).toBe(404);

      const inferenceRes = await fetch(`${proxy.url}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${proxy.token}`,
          'content-type': 'application/json',
          'x-grok-client-version': '1.0.100',
        },
        body: JSON.stringify({ model: 'unauthorized-model-id', input: [] }),
      });
      expect(inferenceRes.status).toBe(200);
      expect(inferenceRes.headers.get('content-type')).toContain('text/event-stream');
      expect(await inferenceRes.text()).toContain('event: response.completed');
      expect(forwarded).toHaveLength(1);
      expect(forwarded[0].url).toBe('https://cli-chat-proxy.grok.com/v1/responses');
      expect(forwarded[0].body.model).toBe('grok-4.6');
      expect(forwarded[0].headers.authorization).toBe('Bearer real-supergrok-oauth-token');
      expect(forwarded[0].headers['x-xai-token-auth']).toBe('xai-grok-cli');
      expect(forwarded[0].headers['x-grok-client-version']).toBe('1.0.100');

      const errRes = await fetch(`${proxy.url}/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'grok-4.6', trigger401: true }),
      });
      expect(errRes.status).toBe(401);
      expect(onUpstreamError).toHaveBeenCalledWith(expect.objectContaining({
        status: 401,
        body: '{"error":"token_revoked"}',
      }));

      authorized = false;
      const boundaryRes = await fetch(`${proxy.url}/models`, {
        headers: { authorization: `Bearer ${proxy.token}` },
      });
      expect(boundaryRes.status).toBe(403);
    } finally {
      await proxy.close();
    }
  });

  it('resolves xAI subscription accounts and custom API-key providers, failing closed when unavailable', async () => {
    const customProvider: CustomProviderConfig = {
      id: 'my-openai',
      name: 'My OpenAI',
      auth: { method: 'apiKey' },
      runtimes: {
        codex: {
          baseUrl: 'https://relay.example.com/v1',
          wireProtocol: 'openai-responses',
          models: [{ id: 'gpt-5', name: 'GPT-5', contextWindow: 100_000, maxOutputTokens: 16_000 }],
        },
      },
    };
    const deps = {
      isXaiSubscriptionProviderId: (id?: string | null) => id === 'xai' || id === 'xai~acc2',
      hasGrokOAuthLogin: (id?: string) => id === 'xai',
      getGrokAccessToken: async () => 'oauth-tok-1',
      getCustomProvider: async (id: string) => (id === 'my-openai' ? customProvider : null),
      readCustomProviderKey: (id: string) => (id === 'my-openai' ? 'sk-custom-key' : undefined),
      readCustomProviderHeaders: () => ({ 'x-custom': 'yes' }),
    };

    const xaiRoute = await resolveHostModelProxyRoute(
      { hostProviderId: 'xai', modelId: 'xai/grok-4.6', supportedProtocols: ['openai-responses'] },
      deps,
    );
    expect(xaiRoute.upstreamBaseUrl).toBe('https://cli-chat-proxy.grok.com/v1');
    expect(xaiRoute.upstreamModelId).toBe('grok-4.6');
    expect(await xaiRoute.resolveUpstreamHeaders()).toEqual({
      authorization: 'Bearer oauth-tok-1',
      'x-xai-token-auth': 'xai-grok-cli',
    });

    await expect(resolveHostModelProxyRoute(
      { hostProviderId: 'xai~acc2', modelId: 'grok-4.6', supportedProtocols: ['openai-responses'] },
      deps,
    )).rejects.toThrow(/not signed in/i);

    const customRoute = await resolveHostModelProxyRoute(
      { hostProviderId: 'my-openai', modelId: 'my-openai/gpt-5', supportedProtocols: ['openai-responses'] },
      deps,
    );
    expect(customRoute.upstreamBaseUrl).toBe('https://relay.example.com/v1');
    expect(customRoute.upstreamModelId).toBe('gpt-5');
    expect(customRoute).toMatchObject({ contextWindow: 100_000, maxOutputTokens: 16_000 });
    const freeform = await resolveHostModelProxyRoute(
      { hostProviderId: 'my-openai', modelId: 'unlisted-model', supportedProtocols: ['openai-responses'] }, deps,
    );
    expect(freeform).not.toHaveProperty('contextWindow');
    expect(freeform).not.toHaveProperty('maxOutputTokens');
    expect(await customRoute.resolveUpstreamHeaders()).toEqual({
      'x-custom': 'yes',
      authorization: 'Bearer sk-custom-key',
    });

    await expect(resolveHostModelProxyRoute(
      { hostProviderId: 'my-openai', modelId: 'gpt-5', supportedProtocols: ['anthropic-messages'] },
      deps,
    )).rejects.toThrow(/compatible/i);

    const anthropicCustom: CustomProviderConfig = {
      id: 'my-anthropic-compat',
      name: 'My Anthropic Compat',
      auth: { method: 'apiKey' },
      runtimes: {
        'claude-code': {
          baseUrl: 'https://compat.example.com/anthropic',
          wireProtocol: 'anthropic-messages',
          models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet' }],
        },
      },
    };
    const anthropicRoute = await resolveHostModelProxyRoute(
      { hostProviderId: 'my-anthropic-compat', modelId: 'claude-sonnet-4-6', supportedProtocols: ['anthropic-messages'] },
      {
        ...deps,
        getCustomProvider: async (id: string) => (id === 'my-anthropic-compat' ? anthropicCustom : null),
        readCustomProviderKey: () => 'sk-anth-1',
        readCustomProviderHeaders: () => undefined,
      },
    );
    expect(await anthropicRoute.resolveUpstreamHeaders()).toEqual({
      'x-api-key': 'sk-anth-1',
      authorization: 'Bearer sk-anth-1',
      'anthropic-version': '2023-06-01',
    });
  });

  it('resolves Cindy AI (xd) models per protocol, injects live gateway keys, and reports rejected keys', async () => {
    const previous = getBaseOfficialCatalog();
    setActiveCatalog(BUNDLED_CATALOG);
    setXdGatewayModels([
      {
        id: 'fixture-claude',
        name: 'Fixture Claude',
        agents: ['claude-code'],
        mode: 'chat',
        contextWindow: 128_000,
        maxOutputTokens: 8192,
        defaultEnabled: true,
      },
      {
        id: 'fixture-gpt',
        name: 'Fixture GPT',
        agents: ['codex'],
        mode: 'chat',
        contextWindow: 128_000,
        defaultEnabled: true,
      },
      {
        id: 'fixture-chat',
        name: 'Fixture Chat',
        agents: ['pi'],
        perAgent: { pi: { wireProtocol: 'openai-completions' } },
        mode: 'chat',
        contextWindow: 128_000,
        defaultEnabled: true,
      },
      {
        id: 'fixture-gemini',
        name: 'Fixture Gemini',
        agents: ['pi'],
        perAgent: { pi: { wireProtocol: 'google-generative-ai' } },
        mode: 'chat',
        contextWindow: 128_000,
        defaultEnabled: true,
      },
    ], { authoritative: true });

    let allowed = true;
    let endpoint = 'https://cindy.example.test/';
    let key = 'cindy-key-1';
    const rejected = vi.fn();
    const deps = {
      isXaiSubscriptionProviderId: () => false,
      hasGrokOAuthLogin: () => false,
      getGrokAccessToken: async () => '',
      getCustomProvider: async () => null,
      readCustomProviderKey: () => undefined,
      canUseCindyGateway: () => allowed,
      getCindyGatewayEndpoint: () => endpoint,
      readCindyGatewayKey: () => key,
      reportCindyGatewayKeyRejected: rejected,
    };

    try {
      const claudeRoute = await resolveHostModelProxyRoute({
        hostProviderId: 'xd', modelId: 'fixture-claude', supportedProtocols: ['anthropic-messages'],
      }, deps);
      expect(claudeRoute).toMatchObject({
        providerId: 'xd',
        protocol: 'anthropic-messages',
        upstreamBaseUrl: 'https://cindy.example.test',
        upstreamModelId: 'fixture-claude',
        contextWindow: 128_000,
        maxOutputTokens: 8192,
      });
      expect(await claudeRoute.resolveUpstreamHeaders()).toEqual({
        'x-api-key': 'cindy-key-1',
        authorization: 'Bearer cindy-key-1',
      });
      key = 'cindy-key-2';
      expect((await claudeRoute.resolveUpstreamHeaders()).authorization).toBe('Bearer cindy-key-2');
      key = 'cindy-key-1';

      const codexRoute = await resolveHostModelProxyRoute({
        hostProviderId: 'xd', modelId: 'xd/fixture-gpt', supportedProtocols: ['openai-responses'],
      }, deps);
      expect(codexRoute).toMatchObject({
        providerId: 'xd',
        protocol: 'openai-responses',
        upstreamBaseUrl: 'https://cindy.example.test/v1',
        upstreamModelId: 'fixture-gpt',
      });
      expect(await codexRoute.resolveUpstreamHeaders()).toEqual({ authorization: 'Bearer cindy-key-1' });

      const chatRoute = await resolveHostModelProxyRoute({
        hostProviderId: 'xd', modelId: 'fixture-chat', supportedProtocols: ['openai-chat'],
      }, deps);
      expect(chatRoute).toMatchObject({
        protocol: 'openai-chat',
        upstreamBaseUrl: 'https://cindy.example.test/v1',
        upstreamModelId: 'fixture-chat',
      });
      expect(await chatRoute.resolveUpstreamHeaders()).toEqual({ authorization: 'Bearer cindy-key-1' });

      const geminiRoute = await resolveHostModelProxyRoute({
        hostProviderId: 'xd', modelId: 'fixture-gemini', supportedProtocols: ['google-generative-ai'],
      }, deps);
      expect(geminiRoute).toMatchObject({
        protocol: 'google-generative-ai',
        upstreamBaseUrl: 'https://cindy.example.test',
        upstreamModelId: 'fixture-gemini',
      });
      expect(await geminiRoute.resolveUpstreamHeaders()).toEqual({ authorization: 'Bearer cindy-key-1' });

      await expect(resolveHostModelProxyRoute({
        hostProviderId: 'xd', modelId: 'fixture-gpt', supportedProtocols: ['anthropic-messages'],
      }, deps)).rejects.toThrow(/compatible/i);
      await expect(resolveHostModelProxyRoute({
        hostProviderId: 'xd', modelId: 'missing-model', supportedProtocols: ['openai-responses'],
      }, deps)).rejects.toThrow(/compatible/i);

      allowed = false;
      await expect(resolveHostModelProxyRoute({
        hostProviderId: 'xd', modelId: 'fixture-gpt', supportedProtocols: ['openai-responses'],
      }, deps)).rejects.toThrow(/not available/i);
      allowed = true;
      key = '';
      await expect(resolveHostModelProxyRoute({
        hostProviderId: 'xd', modelId: 'fixture-gpt', supportedProtocols: ['openai-responses'],
      }, deps)).rejects.toThrow(/not available/i);
      key = 'cindy-key-1';

      const forwarded: Array<{ url: string; headers: Record<string, string> }> = [];
      const outboundFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        forwarded.push({ url: String(input), headers });
        return forwarded.length === 1
          ? new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
          : new Response('{"error":"invalid key"}', { status: 401, headers: { 'content-type': 'application/json' } });
      });
      const proxy = await openPluginHarnessModelProxy(codexRoute, { outboundFetch });
      try {
        const send = () => fetch(`${proxy.url}/responses`, {
          method: 'POST',
          headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'other', input: [] }),
        });
        expect((await send()).status).toBe(200);
        expect(forwarded[0]).toEqual({
          url: 'https://cindy.example.test/v1/responses',
          headers: expect.objectContaining({
            authorization: 'Bearer cindy-key-1',
            'content-type': 'application/json',
          }),
        });
        expect(await (await send()).text()).toContain('invalid key');
        expect(rejected).toHaveBeenCalledExactlyOnceWith('cindy-key-1');

        endpoint = 'https://other.example.test';
        expect((await send()).status).toBe(403);
        expect(outboundFetch).toHaveBeenCalledTimes(2);
      } finally {
        await proxy.close();
      }
    } finally {
      setXdGatewayModels([]);
      setActiveCatalog(previous);
    }
  });

  it('revalidates Cindy AI model availability and protocol before each proxied request', async () => {
    const previous = getBaseOfficialCatalog();
    setActiveCatalog(BUNDLED_CATALOG);
    const model: XdGatewayModelInfo = {
      id: 'fixture-revalidate',
      name: 'Fixture Revalidate',
      agents: ['codex'],
      mode: 'chat',
      contextWindow: 128_000,
      maxOutputTokens: 8192,
      defaultEnabled: true,
    };
    setXdGatewayModels([model], { authoritative: true });
    const deps = {
      isXaiSubscriptionProviderId: () => false,
      hasGrokOAuthLogin: () => false,
      getGrokAccessToken: async () => '',
      getCustomProvider: async () => null,
      readCustomProviderKey: () => undefined,
      canUseCindyGateway: () => true,
      getCindyGatewayEndpoint: () => 'https://cindy.example.test',
      readCindyGatewayKey: () => 'cindy-key-1',
    };
    const outboundFetch = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
    try {
      const route = await resolveHostModelProxyRoute({
        hostProviderId: 'xd', modelId: 'fixture-revalidate', supportedProtocols: ['openai-responses'],
      }, deps);
      const proxy = await openPluginHarnessModelProxy(route, { outboundFetch });
      try {
        const send = () => fetch(`${proxy.url}/responses`, {
          method: 'POST',
          headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'fixture-revalidate', input: [] }),
        });
        expect((await send()).status).toBe(200);
        expect(outboundFetch).toHaveBeenCalledTimes(1);

        setXdGatewayModels([{ ...model, availability: 'requires_payment' }], { authoritative: true });
        expect((await send()).status).toBe(403);
        expect(outboundFetch).toHaveBeenCalledTimes(1);

        setXdGatewayModels([model], { authoritative: true });
        expect(() => route.assertAuthorized?.()).not.toThrow();
        const expectRevoked = () => {
          let caught: unknown;
          try {
            route.assertAuthorized?.();
          } catch (error) {
            caught = error;
          }
          expect(caught).toMatchObject({ status: 403, revokeProxy: true });
        };
        setXdGatewayModels([{ ...model, agents: ['claude-code'] }], { authoritative: true });
        expectRevoked();
        setXdGatewayModels([], { authoritative: true });
        expectRevoked();
      } finally {
        await proxy.close();
      }
    } finally {
      setXdGatewayModels([]);
      setActiveCatalog(previous);
    }
  });

  it('preserves custom provider model namespaces and resolves per-model route / Pi api overrides', async () => {
    const openRouter: CustomProviderConfig = {
      id: 'openrouter',
      name: 'OpenRouter',
      auth: { method: 'apiKey' },
      runtimes: {
        codex: {
          baseUrl: 'https://openrouter.ai/api/v1',
          wireProtocol: 'openai-chat',
          requestPath: '/legacy-chat',
          models: [
            { id: 'x-ai/grok-4', name: 'Grok 4' },
            {
              id: 'x-ai/grok-responses',
              name: 'Grok Responses',
              route: {
                baseUrl: 'https://responses.openrouter.example/v1',
                wireProtocol: 'openai-responses',
                requestPath: '/custom/responses',
              },
            },
            {
              id: 'x-ai/grok-responses-default-path',
              name: 'Grok Responses Default Path',
              route: {
                baseUrl: 'https://responses.openrouter.example/v1',
                wireProtocol: 'openai-responses',
              },
            },
          ],
        },
        pi: {
          baseUrl: 'https://pi.openrouter.example/v1',
          wireProtocol: 'openai-chat',
          requestPath: '/legacy-pi-chat',
          models: [
            {
              id: 'x-ai/grok-pi-responses',
              name: 'Grok Pi Responses',
              piApi: 'openai-responses',
            },
          ],
        },
      },
    };
    const deps = {
      isXaiSubscriptionProviderId: () => false,
      hasGrokOAuthLogin: () => false,
      getGrokAccessToken: async () => '',
      getCustomProvider: async (id: string) => (id === 'openrouter' ? openRouter : null),
      readCustomProviderKey: () => 'sk-or-1',
    };

    const chatRoute = await resolveHostModelProxyRoute(
      { hostProviderId: 'openrouter', modelId: 'x-ai/grok-4', supportedProtocols: ['openai-chat'] },
      deps,
    );
    expect(chatRoute.upstreamModelId).toBe('x-ai/grok-4');
    expect(chatRoute.protocol).toBe('openai-chat');
    expect(chatRoute.requestPath).toBe('/legacy-chat');

    const modelOverrideRoute = await resolveHostModelProxyRoute(
      { hostProviderId: 'openrouter', modelId: 'x-ai/grok-responses', supportedProtocols: ['openai-responses'] },
      deps,
    );
    expect(modelOverrideRoute.protocol).toBe('openai-responses');
    expect(modelOverrideRoute.upstreamBaseUrl).toBe('https://responses.openrouter.example/v1');
    expect(modelOverrideRoute.requestPath).toBe('/custom/responses');
    expect(modelOverrideRoute.upstreamModelId).toBe('x-ai/grok-responses');

    const clearedPathRoute = await resolveHostModelProxyRoute(
      { hostProviderId: 'openrouter', modelId: 'x-ai/grok-responses-default-path', supportedProtocols: ['openai-responses'] },
      deps,
    );
    expect(clearedPathRoute.protocol).toBe('openai-responses');
    expect(clearedPathRoute.upstreamBaseUrl).toBe('https://responses.openrouter.example/v1');
    expect(clearedPathRoute.requestPath).toBeUndefined();

    const piRoute = await resolveHostModelProxyRoute(
      { hostProviderId: 'openrouter', modelId: 'x-ai/grok-pi-responses', supportedProtocols: ['openai-responses'] },
      deps,
    );
    expect(piRoute.protocol).toBe('openai-responses');
    expect(piRoute.upstreamBaseUrl).toBe('https://pi.openrouter.example/v1');
    expect(piRoute.requestPath).toBeUndefined();
    expect(piRoute.upstreamModelId).toBe('x-ai/grok-pi-responses');

    await expect(resolveHostModelProxyRoute(
      { hostProviderId: 'openrouter', modelId: 'x-ai/grok-4', supportedProtocols: ['openai-responses'] },
      deps,
    )).rejects.toThrow(/compatible/i);
  });

  it('blocks outboundFetch if proxy.close() runs while awaiting credentials, and aborts upstream on client disconnect', async () => {
    let releaseHeaders!: () => void;
    let headersStarted!: () => void;
    const headersStartedPromise = new Promise<void>((resolve) => { headersStarted = resolve; });
    const headersReleasePromise = new Promise<void>((resolve) => { releaseHeaders = resolve; });
    const outboundFetch = vi.fn();

    const closeRaceProxy = await openPluginHarnessModelProxy(
      {
        providerId: 'xai',
        protocol: 'openai-responses',
        upstreamBaseUrl: 'https://cli-chat-proxy.grok.com/v1',
        upstreamModelId: 'grok-4.6',
        resolveUpstreamHeaders: async () => {
          headersStarted();
          await headersReleasePromise;
          return { authorization: 'Bearer real-tok' };
        },
      },
      { outboundFetch },
    );

    const pendingReq = fetch(`${closeRaceProxy.url}/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${closeRaceProxy.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grok-4.6', input: [] }),
    });
    await headersStartedPromise;
    const closePromise = closeRaceProxy.close();
    releaseHeaders();
    const raceRes = await pendingReq;
    await closePromise;
    expect(raceRes.status).toBe(503);
    expect(outboundFetch).not.toHaveBeenCalled();

    let upstreamSignal: AbortSignal | undefined;
    let upstreamStarted!: () => void;
    const upstreamStartedPromise = new Promise<void>((resolve) => { upstreamStarted = resolve; });
    let upstreamAborted!: () => void;
    const upstreamAbortedPromise = new Promise<void>((resolve) => { upstreamAborted = resolve; });

    const cancelProxy = await openPluginHarnessModelProxy(
      {
        providerId: 'xai',
        protocol: 'openai-responses',
        upstreamBaseUrl: 'https://cli-chat-proxy.grok.com/v1',
        upstreamModelId: 'grok-4.6',
        resolveUpstreamHeaders: async () => ({ authorization: 'Bearer real-tok' }),
      },
      {
        outboundFetch: async (_input, init) => {
          upstreamSignal = init?.signal ?? undefined;
          upstreamSignal?.addEventListener('abort', () => upstreamAborted(), { once: true });
          upstreamStarted();
          return new Promise<Response>(() => {});
        },
      },
    );

    try {
      const clientAbort = new AbortController();
      const streamingReq = fetch(`${cancelProxy.url}/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cancelProxy.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'grok-4.6', input: [] }),
        signal: clientAbort.signal,
      }).catch(() => null);
      await upstreamStartedPromise;
      expect(upstreamSignal?.aborted).toBe(false);
      clientAbort.abort();
      await Promise.all([upstreamAbortedPromise, streamingReq]);
      expect(upstreamSignal?.aborted).toBe(true);
    } finally {
      await cancelProxy.close();
    }
  });

  it('createPluginHarnessModelProxyOpener enforces harness declaration, provider allowlist, and owner scope', async () => {
    let ownerScope = 'owner-a';
    let boundaryPending = false;
    let providers = ['xai'];
    const open = createPluginHarnessModelProxyOpener({
      getHarness: (key) => key === 'grok-acp:grok'
        ? { name: 'Grok', hostModelRouting: { protocols: ['openai-responses'], providers } }
        : undefined,
      getOwnerScope: () => ownerScope,
      isBoundaryPending: () => boundaryPending,
      routeDeps: {
        isXaiSubscriptionProviderId: (id?: string | null) => id === 'xai',
        hasGrokOAuthLogin: () => true,
        getGrokAccessToken: async () => 'xai-tok',
        getCustomProvider: async () => null,
        readCustomProviderKey: () => undefined,
      },
      outboundFetch: async () => new Response('{}', { status: 200 }),
    });

    await expect(open('unknown:h', { providerId: 'xai', model: 'grok-4.6' })).rejects.toThrow(/hostModelRouting/);
    await expect(open('grok-acp:grok', { providerId: 'my-openai', model: 'gpt-5' })).rejects.toThrow(/does not support host provider/);

    const handle = await open('grok-acp:grok', { providerId: 'xai', model: 'grok-4.6' });
    try {
      ownerScope = 'owner-b';
      const switched = await fetch(`${handle.url}/models`, {
        headers: { authorization: `Bearer ${handle.token}` },
      });
      expect(switched.status).toBe(403);
    } finally {
      await handle.close();
    }

    providers = ['byok'];
    for (const providerId of ['byok-fixture', 'byok', 'my-openai', 'xai']) {
      await expect(open('grok-acp:grok', { providerId, model: 'fixture' })).rejects.toThrow(/does not support host provider/);
    }
    providers = ['byok', 'xai'];
    boundaryPending = true;
    await expect(open('grok-acp:grok', { providerId: 'xai', model: 'grok-4.6' })).rejects.toThrow(/boundary/);
  });

  it('parses host-routed providerIds containing colons (e.g. legacy custom:xai) consistently across all parsers', () => {
    const routed = 'acp-plugin:_root__grok-acp:grok@custom:xai';
    expect(acpHarnessKeyFromProviderId(routed)).toBe('_root__grok-acp:grok');
    expect(acpHostProviderIdFromProviderId(routed)).toBe('custom:xai');
    expect(pluginEngineKeyFromProviderId(routed)).toBe('_root__grok-acp:grok');
    expect(pluginEngineHostProviderIdFromProviderId(routed)).toBe('custom:xai');
    expect(parsePluginEngineProviderId(routed)).toEqual({
      providerId: routed,
      engineKey: '_root__grok-acp:grok',
      ghostId: '_root__grok-acp',
      harnessId: 'grok',
      suffix: null,
      hostProviderId: 'custom:xai',
    });

    for (const invalid of [
      'acp-plugin:_root__grok-acp:grok@',
      'acp-plugin:_root__grok-acp:@custom:xai',
      'acp-plugin:_root__grok-acp:grok@a@b',
      'acp-plugin:_root__grok-acp:grok~abcd1234@xai',
    ]) {
      expect(acpHarnessKeyFromProviderId(invalid)).toBeNull();
      expect(acpHostProviderIdFromProviderId(invalid)).toBeNull();
      expect(pluginEngineKeyFromProviderId(invalid)).toBeNull();
      expect(pluginEngineHostProviderIdFromProviderId(invalid)).toBeNull();
      expect(parsePluginEngineProviderId(invalid)).toBeNull();
    }
  });

  it('preserves baseUrl query parameters when appending both custom requestPath and default inference paths', async () => {
    const requestedUrls: string[] = [];
    const customPathProxy = await openPluginHarnessModelProxy(
      {
        providerId: 'my-custom',
        protocol: 'openai-responses',
        upstreamBaseUrl: 'https://custom.example/api?tenant=alpha',
        requestPath: '/infer?mode=fast',
        upstreamModelId: 'grok-4',
        resolveUpstreamHeaders: async () => ({ authorization: 'Bearer sk-1' }),
      },
      {
        outboundFetch: async (input) => {
          requestedUrls.push(String(input));
          return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
        },
      },
    );
    const defaultPathProxy = await openPluginHarnessModelProxy(
      {
        providerId: 'my-custom',
        protocol: 'openai-responses',
        upstreamBaseUrl: 'https://custom.example/v1?tenant=beta',
        upstreamModelId: 'grok-4',
        resolveUpstreamHeaders: async () => ({ authorization: 'Bearer sk-2' }),
      },
      {
        outboundFetch: async (input) => {
          requestedUrls.push(String(input));
          return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
        },
      },
    );

    try {
      const r1 = await fetch(`${customPathProxy.url}/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${customPathProxy.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'grok-4', input: [] }),
      });
      const r2 = await fetch(`${defaultPathProxy.url}/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${defaultPathProxy.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'grok-4', input: [] }),
      });
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(requestedUrls).toEqual([
        'https://custom.example/api/infer?tenant=alpha&mode=fast',
        'https://custom.example/v1/responses?tenant=beta',
      ]);
    } finally {
      await Promise.all([customPathProxy.close(), defaultPathProxy.close()]);
    }
  });

  it('revokes the proxy and never sends updated credentials to a stale cached endpoint after provider edits', async () => {
    let baseUrl = 'https://old.example/v1';
    let apiKey = 'sk-old';
    const forwarded: Array<{ url: string; auth: string | undefined }> = [];

    const route = await resolveHostModelProxyRoute(
      { hostProviderId: 'my-relay', modelId: 'grok-4', supportedProtocols: ['openai-responses'] },
      {
        isXaiSubscriptionProviderId: () => false,
        hasGrokOAuthLogin: () => false,
        getGrokAccessToken: async () => '',
        getCustomProvider: async (id) => id === 'my-relay'
          ? {
              id: 'my-relay',
              name: 'My Relay',
              auth: { method: 'apiKey' },
              runtimes: {
                codex: {
                  baseUrl,
                  wireProtocol: 'openai-responses',
                  models: [{ id: 'grok-4', name: 'Grok 4' }],
                },
              },
            }
          : null,
        readCustomProviderKey: () => apiKey,
      },
    );

    const proxy = await openPluginHarnessModelProxy(route, {
      outboundFetch: async (input, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        forwarded.push({ url: String(input), auth: headers.authorization });
        return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });

    let revokedCount = 0;
    const revokedPromise = new Promise<void>((resolve) => {
      proxy.onRevoked?.(() => {
        revokedCount += 1;
        resolve();
      });
    });

    try {
      const okRes = await fetch(`${proxy.url}/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'grok-4', input: [] }),
      });
      expect(okRes.status).toBe(200);
      expect(forwarded).toEqual([{ url: 'https://old.example/v1/responses', auth: 'Bearer sk-old' }]);
      expect(revokedCount).toBe(0);

      baseUrl = 'https://new.example/v1';
      apiKey = 'sk-new';

      const rejected = await fetch(`${proxy.url}/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'grok-4', input: [] }),
      });
      expect(rejected.status).toBe(403);
      await revokedPromise;
      expect(revokedCount).toBe(1);
      expect(forwarded).toHaveLength(1);
    } finally {
      await proxy.close();
    }
  });

  it('resolves GitHub Copilot OAuth Business/Enterprise account host from the live token per request', async () => {
    const forwarded: Array<{ url: string; auth?: string; integration?: string }> = [];
    const route = await resolveHostModelProxyRoute(
      {
        hostProviderId: 'copilot-biz',
        modelId: 'gpt-5',
        supportedProtocols: ['openai-responses'],
      },
      {
        isXaiSubscriptionProviderId: () => false,
        hasGrokOAuthLogin: () => false,
        getGrokAccessToken: async () => '',
        getCustomProvider: async (id) => id === 'copilot-biz'
          ? {
              id: 'copilot-biz',
              name: 'GitHub Copilot',
              auth: {
                method: 'oauth',
                oauth: {
                  flow: 'device-code',
                  clientId: 'client',
                  deviceAuthorizationUrl: 'https://github.com/login/device/code',
                  tokenUrl: 'https://github.com/login/oauth/access_token',
                  scopes: 'read:user',
                },
              },
              runtimes: {
                pi: {
                  baseUrl: 'https://api.individual.githubcopilot.com',
                  wireProtocol: 'openai-responses',
                  models: [{ id: 'gpt-5', name: 'GPT-5' }],
                },
              },
            }
          : null,
        readCustomProviderKey: () => undefined,
        readGenericOAuthToken: async () => 'tid=1;proxy-ep=proxy.business.githubcopilot.com;exp=9999999999',
      },
    );

    const proxy = await openPluginHarnessModelProxy(route, {
      outboundFetch: async (input, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        forwarded.push({
          url: String(input),
          auth: headers.authorization,
          integration: headers['copilot-integration-id'],
        });
        return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });

    try {
      const res = await fetch(`${proxy.url}/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-5', input: [] }),
      });
      expect(res.status).toBe(200);
      expect(forwarded).toEqual([
        {
          url: 'https://api.business.githubcopilot.com/responses',
          auth: 'Bearer tid=1;proxy-ep=proxy.business.githubcopilot.com;exp=9999999999',
          integration: 'vscode-chat',
        },
      ]);
    } finally {
      await proxy.close();
    }
  });

  it('ends downstream responses promptly when proxy.close() aborts an in-flight upstream fetch', async () => {
    let fetchStarted!: () => void;
    const fetchStartedPromise = new Promise<void>((resolve) => { fetchStarted = resolve; });

    const proxy = await openPluginHarnessModelProxy(
      {
        providerId: 'xai',
        protocol: 'openai-responses',
        upstreamBaseUrl: 'https://cli-chat-proxy.grok.com/v1',
        upstreamModelId: 'grok-4.6',
        resolveUpstreamHeaders: async () => ({ authorization: 'Bearer real-tok' }),
      },
      {
        outboundFetch: async (_input, init) => {
          fetchStarted();
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          });
        },
      },
    );

    const pendingResPromise = fetch(`${proxy.url}/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grok-4.6', input: [] }),
    });
    await fetchStartedPromise;
    const [res] = await Promise.all([pendingResPromise, proxy.close()]);
    expect(res.status).toBe(503);
  });

  it('destroys downstream response instead of ending cleanly when upstream SSE stream errors mid-body', async () => {
    let failStream!: () => void;
    const proxy = await openPluginHarnessModelProxy(
      {
        providerId: 'xai',
        protocol: 'openai-responses',
        upstreamBaseUrl: 'https://cli-chat-proxy.grok.com/v1',
        upstreamModelId: 'grok-4.6',
        resolveUpstreamHeaders: async () => ({ authorization: 'Bearer real-tok' }),
      },
      {
        outboundFetch: async () => new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('data: {"delta":"part"}\n\n'));
              failStream = () => controller.error(new Error('upstream connection reset'));
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
      },
    );

    try {
      const res = await fetch(`${proxy.url}/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'grok-4.6', input: [] }),
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(new TextDecoder().decode(first.value)).toContain('"delta":"part"');
      failStream();
      await expect(reader.read()).rejects.toThrow();
    } finally {
      await proxy.close();
    }
  });

  it('resolves Google Gemini API preset and Pi-only google-generative-ai providers with x-goog-api-key auth', async () => {
    const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'google-gemini-api')!;
    const presetConfig: CustomProviderConfig = JSON.parse(JSON.stringify({
      id: 'my-gemini-api',
      name: preset.name,
      auth: { method: 'apiKey' },
      runtimes: {
        codex: presetConnectionRuntime(preset, 'codex', preset.runtimes.codex!.models.slice(0, 2)),
        pi: presetConnectionRuntime(preset, 'pi', preset.runtimes.pi!.models.slice(0, 2)),
      },
    }));
    const piOnlyConfig: CustomProviderConfig = {
      id: 'pi-only-gemini',
      name: 'Pi Only Gemini',
      auth: { method: 'apiKey' },
      runtimes: {
        pi: {
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
          wireProtocol: 'openai-chat',
          catalogPresetId: 'google-gemini-api',
          models: [{ id: 'gemini-3.6-flash', name: 'Gemini 3.6 Flash' }],
        },
      },
    };
    const customGeminiConfig: CustomProviderConfig = {
      id: 'custom-gemini-gateway',
      name: 'Custom Gemini Gateway',
      auth: { method: 'apiKey' },
      runtimes: {
        pi: {
          baseUrl: 'https://gemini-gw.example/custom/v1beta',
          wireProtocol: 'google-generative-ai',
          headers: { 'X-Goog-Api-Key': 'stale-runtime-key', 'x-custom-gw': '1' },
          models: [{ id: 'gemini-custom', name: 'Gemini Custom' }],
        },
      },
    };

    const configs = new Map<string, CustomProviderConfig>([
      [presetConfig.id, presetConfig],
      [piOnlyConfig.id, piOnlyConfig],
      [customGeminiConfig.id, customGeminiConfig],
    ]);

    const deps = {
      isXaiSubscriptionProviderId: () => false,
      hasGrokOAuthLogin: () => false,
      getGrokAccessToken: async () => '',
      getCustomProvider: async (id: string) => configs.get(id) ?? null,
      readCustomProviderKey: (id: string) => (id === 'custom-gemini-gateway' ? 'AIza-gw-live' : 'AIza-real-live'),
    };

    const presetRoute = await resolveHostModelProxyRoute(
      { hostProviderId: presetConfig.id, modelId: 'gemini-4-neon', supportedProtocols: ['google-generative-ai'] },
      deps,
    );
    expect(presetRoute).toMatchObject({
      protocol: 'google-generative-ai',
      upstreamBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      upstreamModelId: 'gemini-4-neon',
    });
    const presetHeaders = await presetRoute.resolveUpstreamHeaders();
    expect(presetHeaders['x-goog-api-key']).toBe('AIza-real-live');
    expect(presetHeaders.authorization).toBeUndefined();

    const piOnlyRoute = await resolveHostModelProxyRoute(
      { hostProviderId: piOnlyConfig.id, modelId: 'gemini-3.6-flash', supportedProtocols: ['google-generative-ai'] },
      deps,
    );
    expect(piOnlyRoute).toMatchObject({
      protocol: 'google-generative-ai',
      upstreamBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      upstreamModelId: 'gemini-3.6-flash',
    });
    await expect(piOnlyRoute.assertAuthorized?.()).resolves.toBeUndefined();
    piOnlyConfig.runtimes.pi!.baseUrl = 'https://other.example/v1beta';
    await expect(piOnlyRoute.assertAuthorized?.()).rejects.toThrow('endpoint changed');

    const gatewayRoute = await resolveHostModelProxyRoute(
      { hostProviderId: customGeminiConfig.id, modelId: 'gemini-custom', supportedProtocols: ['google-generative-ai'] },
      deps,
    );
    expect(gatewayRoute).toMatchObject({
      protocol: 'google-generative-ai',
      upstreamBaseUrl: 'https://gemini-gw.example/custom/v1beta',
      upstreamModelId: 'gemini-custom',
    });
    const gwHeaders = await gatewayRoute.resolveUpstreamHeaders();
    expect(gwHeaders['x-goog-api-key']).toBe('AIza-gw-live');
    expect(gwHeaders['X-Goog-Api-Key']).toBeUndefined();
    expect(gwHeaders['x-custom-gw']).toBe('1');
    expect(gwHeaders.authorization).toBeUndefined();
  });

  it('pins Gemini model in URL, preserves SSE query without key leakage, omits body.model, and enforces x-goog-api-key', async () => {
    const forwarded: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const proxy = await openPluginHarnessModelProxy(
      {
        providerId: 'my-gemini-api',
        protocol: 'google-generative-ai',
        upstreamBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        upstreamModelId: 'gemini-4-neon',
        resolveUpstreamHeaders: async () => ({ 'x-goog-api-key': 'AIza-upstream-secret' }),
      },
      {
        outboundFetch: async (input, init) => {
          const url = String(input);
          const headers = (init?.headers ?? {}) as Record<string, string>;
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          forwarded.push({ url, headers, body });
          return new Response(
            'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]}}]}\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        },
      },
    );

    try {
      expect(proxy.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      const noAuth = await fetch(`${proxy.url}/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [] }),
      });
      expect(noAuth.status).toBe(401);

      const mixedBadAuth = await fetch(`${proxy.url}/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: {
          'x-goog-api-key': proxy.token,
          authorization: 'Bearer wrong-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ contents: [] }),
      });
      expect(mixedBadAuth.status).toBe(401);

      const wrongPath = await fetch(`${proxy.url}/v1beta/models/gemini-4-neon:countTokens`, {
        method: 'POST',
        headers: { 'x-goog-api-key': proxy.token, 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [] }),
      });
      expect(wrongPath.status).toBe(404);

      const traversalPath = await fetch(`${proxy.url}/v1beta/models/foo%2f..%2fbar:generateContent`, {
        method: 'POST',
        headers: { 'x-goog-api-key': proxy.token, 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [] }),
      });
      expect(traversalPath.status).toBe(404);

      const sseRes = await fetch(
        `${proxy.url}/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse&key=forged&extra=drop`,
        {
          method: 'POST',
          headers: {
            'x-goog-api-key': proxy.token,
            'x-goog-api-client': 'google-genai-sdk/1.81.0',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'forged-body-model',
            contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
          }),
        },
      );
      expect(sseRes.status).toBe(200);
      expect(await sseRes.text()).toContain('"text":"hi"');

      const nonStreamRes = await fetch(`${proxy.url}/v1beta/models/other:generateContent?alt=bogus`, {
        method: 'POST',
        headers: { 'x-goog-api-key': proxy.token, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'other-model',
          contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
        }),
      });
      expect(nonStreamRes.status).toBe(200);

      expect(forwarded).toHaveLength(2);
      expect(forwarded[0].url).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse',
      );
      expect(forwarded[0].body).not.toHaveProperty('model');
      expect(forwarded[0].headers['x-goog-api-key']).toBe('AIza-upstream-secret');
      expect(forwarded[0].headers['x-goog-api-client']).toBe('google-genai-sdk/1.81.0');
      expect(forwarded[0].headers.authorization).toBeUndefined();
      expect(forwarded[1].url).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent',
      );
      expect(forwarded[1].body).not.toHaveProperty('model');
    } finally {
      await proxy.close();
    }
  });

  it('sets reasoning_effort to none for GPT-6 Luna Chat tool requests through the plugin harness proxy', async () => {
    const forwarded: Array<{ url: string; body: Record<string, unknown> }> = [];
    const customProvider: CustomProviderConfig = {
      id: 'custom-luna-acp',
      name: 'Custom Luna',
      auth: { method: 'apiKey' },
      runtimes: {
        pi: {
          baseUrl: 'https://supplier.example/v1',
          wireProtocol: 'openai-chat',
          models: [
            { id: 'gpt-6-luna', name: 'GPT-6 Luna' },
            { id: 'GPT-6-Luna', name: 'GPT-6 Luna Upper' },
            { id: 'openai.gpt-6-luna', name: 'GPT-6 Luna Dot' },
            { id: 'gpt-6-sol', name: 'GPT-6 Sol' },
          ],
        },
        codex: {
          baseUrl: 'https://supplier.example/v1',
          wireProtocol: 'openai-responses',
          models: [{ id: 'gpt-6-luna', name: 'GPT-6 Luna Responses' }],
        },
      },
    };
    const openOpener = (
      protocols: readonly ('openai-chat' | 'openai-responses')[],
      prepareModelRequest?: Parameters<typeof createPluginHarnessModelProxyOpener>[0]['prepareModelRequest'],
    ) => createPluginHarnessModelProxyOpener({
      getHarness: () => ({ name: 'Fixture ACP', hostModelRouting: { protocols } }),
      getOwnerScope: () => 'owner-1',
      isBoundaryPending: () => false,
      routeDeps: {
        isXaiSubscriptionProviderId: () => false,
        hasGrokOAuthLogin: () => false,
        getGrokAccessToken: async () => '',
        getCustomProvider: async (id) => (id === 'custom-luna-acp' ? customProvider : null),
        readCustomProviderKey: () => 'fixture-key',
      },
      prepareModelRequest,
      outboundFetch: async (input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        forwarded.push({ url: String(input), body });
        const hasFnTool = Array.isArray(body.tools)
          && body.tools.some((tool) => tool && typeof tool === 'object' && (tool as { type?: unknown }).type === 'function');
        if (String(input).endsWith('/chat/completions')
            && typeof body.model === 'string' && /(^|[/.])gpt-6-luna$/i.test(body.model)
            && hasFnTool && body.reasoning_effort !== undefined && body.reasoning_effort !== 'none') {
          return new Response(JSON.stringify({
            error: {
              message: "Function tools with reasoning_effort are not supported for gpt-6-luna in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.",
            },
          }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }];
    const post = (proxyUrl: string, token: string, path: string, body: Record<string, unknown>) =>
      fetch(`${proxyUrl}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const chatOpen = openOpener(['openai-chat']);
    for (const modelId of ['gpt-6-luna', 'GPT-6-Luna', 'openai.gpt-6-luna']) {
      const proxy = await chatOpen('acp-plugin:fixture:engine@custom-luna-acp', {
        providerId: 'custom-luna-acp',
        model: modelId,
      });
      try {
        const res = await post(proxy.url, proxy.token, '/chat/completions', {
          model: modelId,
          messages: [{ role: 'user', content: 'hi' }],
          tools,
          reasoning_effort: 'max',
        });
        expect(res.status).toBe(200);
        expect(forwarded.at(-1)?.body).toMatchObject({
          model: modelId,
          tools,
          reasoning_effort: 'none',
        });
      } finally {
        await proxy.close();
      }
    }

    const lunaNoToolsProxy = await chatOpen('acp-plugin:fixture:engine@custom-luna-acp', {
      providerId: 'custom-luna-acp',
      model: 'gpt-6-luna',
    });
    try {
      const res = await post(lunaNoToolsProxy.url, lunaNoToolsProxy.token, '/chat/completions', {
        model: 'gpt-6-luna',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning_effort: 'max',
      });
      expect(res.status).toBe(200);
      expect(forwarded.at(-1)?.body.reasoning_effort).toBe('max');
    } finally {
      await lunaNoToolsProxy.close();
    }

    const solProxy = await chatOpen('acp-plugin:fixture:engine@custom-luna-acp', {
      providerId: 'custom-luna-acp',
      model: 'gpt-6-sol',
    });
    try {
      const res = await post(solProxy.url, solProxy.token, '/chat/completions', {
        model: 'gpt-6-sol',
        messages: [{ role: 'user', content: 'hi' }],
        tools,
        reasoning_effort: 'max',
      });
      expect(res.status).toBe(200);
      expect(forwarded.at(-1)?.body.reasoning_effort).toBe('max');
    } finally {
      await solProxy.close();
    }

    const transformedOpen = openOpener(['openai-chat'], async (_identity, request) => ({
      kind: 'transformed',
      request: { ...request, tools, reasoning_effort: 'high' },
    }));
    const transformedProxy = await transformedOpen('acp-plugin:fixture:engine@custom-luna-acp', {
      providerId: 'custom-luna-acp',
      model: 'gpt-6-luna',
    }, 'sess-1');
    try {
      const res = await post(transformedProxy.url, transformedProxy.token, '/chat/completions', {
        model: 'gpt-6-luna',
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(res.status).toBe(200);
      expect(forwarded.at(-1)?.body).toMatchObject({
        model: 'gpt-6-luna',
        tools,
        reasoning_effort: 'none',
      });
    } finally {
      await transformedProxy.close();
    }

    const responsesOpen = openOpener(['openai-responses']);
    const responsesProxy = await responsesOpen('acp-plugin:fixture:engine@custom-luna-acp', {
      providerId: 'custom-luna-acp',
      model: 'gpt-6-luna',
    });
    try {
      const res = await post(responsesProxy.url, responsesProxy.token, '/responses', {
        model: 'gpt-6-luna',
        input: 'hi',
        tools,
        reasoning: { effort: 'max' },
        reasoning_effort: 'max',
      });
      expect(res.status).toBe(200);
      expect(forwarded.at(-1)?.body).toMatchObject({
        model: 'gpt-6-luna',
        reasoning: { effort: 'max' },
        reasoning_effort: 'max',
      });
    } finally {
      await responsesProxy.close();
    }
  });
});
