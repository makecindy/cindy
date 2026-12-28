import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { buildUserProvider, isModelDisabled, isOrganizationManagedProvider, isProviderDisabled, XAI_API_CUSTOM_PROVIDER_ID,
  xaiApiOfficialRuntimeAgents, type AgentKind, type ModelDisableOverrides, type Provider } from '@cindy/model-providers';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as appSession from '../../appSessionState.js';
import * as imageParameters from '../../cindy-media/imageParameters.js';
import * as mediaCapabilities from '../../cindy-media/mediaCapabilities.js';
import * as mediaRuntime from '../../cindy-media/providerMediaRuntime.js';
import * as customVideo from '../../cindy-media/customVideoProtocol.js';
import * as sharedImage from '../../cindy-media/sharedSubscriptionImage.js';
import * as gatewayImageClient from '../../cindy-proxy-media/api/gatewayImageClient.js';
import * as xaiVideo from '../../cindy-proxy-media/video/providers/xai.js';
import { VideoProviderRegistry } from '../../cindy-proxy-media/video/registry.js';
import * as geminiConnection from '../../maker-host/gemini-image-connection.js';
import * as byokMedia from '../../model-access/byokMedia.js';
import * as mediaModels from '../../model-access/mediaModelsCore.js';
import * as byokImageChannel from '../byokImageChannel.js';
import * as cindyMediaCatalog from '../cindyMediaCatalog.js';
import * as codexAuth from '../codexImageAuthBinding.js';
import * as codexImageClient from '../codexImageClient.js';
import * as customImageChannel from '../customImageChannel.js';
import * as customMedia from '../customMediaConnection.js';
import * as geminiImageClient from '../geminiImageClient.js';
import * as imageRegistry from '../imageChannelRegistry.js';
import * as xaiImageClient from '../xaiImageClient.js';

type Runtime = Parameters<typeof mediaRuntime.configureProviderMediaRuntime>[0];

const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
function between(from: string, to: string): string {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`missing source range: ${from}`);
  return source.slice(start, end);
}
const code = ts.transpileModule([
  between('function getVideoProviderRegistry()', '\nfunction isVideoCatalogProviderReady('),
  between('const MEDIA_PREFERENCE_PREFIX', '\nfunction resolveMediaPreferenceModel('),
  between('function assertMediaModelStillEnabled(', '\nfunction getGhostVideoCapabilities('),
  between('const registeredCodexImageAccounts', '\nfunction getPluginOneshotModelSelection('),
].join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function installSources(ports: Record<string, unknown>): Runtime {
  let installed: Runtime | undefined;
  const bindings: Record<string, unknown> = {
    createHash, isModelDisabled, isOrganizationManagedProvider, isProviderDisabled, XAI_API_CUSTOM_PROVIDER_ID, xaiApiOfficialRuntimeAgents,
    ...appSession, ...imageParameters, ...mediaCapabilities, ...mediaRuntime, ...customVideo, ...sharedImage, ...gatewayImageClient,
    ...xaiVideo, ...geminiConnection, ...byokMedia, ...mediaModels, ...byokImageChannel, ...cindyMediaCatalog, ...codexAuth,
    ...codexImageClient, ...customImageChannel, ...customMedia, declaredCustomMediaAgents: customMedia.customMediaAgents,
    ...geminiImageClient, ...imageRegistry, ...xaiImageClient, ...ports,
    configureProviderMediaRuntime: (next: Runtime) => { installed = next; mediaRuntime.configureProviderMediaRuntime(next); },
  };
  const own = new Set(['customMediaAgents']);
  const names = Object.keys(bindings).filter(name => !own.has(name));
  new Function(...names, code)(...names.map(name => bindings[name]));
  return installed!;
}

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const IMAGE = { input: ['text', 'image'], output: ['image'] };

function custom(id: string, runtimes: Parameters<typeof buildUserProvider>[0]['runtimes'], method: 'apiKey' | 'none' = 'apiKey'): Provider {
  return buildUserProvider({ id, name: `${id} name`, auth: { method }, runtimes });
}

function builtin(id: string, extra: Partial<Provider>): Provider {
  return { id, name: `${id} name`, source: 'builtin', auth: { method: 'oauth', native: id === 'openai' ? 'codex' : id },
    agents: ['codex'], models: {}, routing: {}, ...extra } as unknown as Provider;
}

const image = (id: string, extra = {}) => ({ id, name: `${id} label`, mode: 'image_generation' as const, modalities: IMAGE, ...extra });
const video = (id: string, extra = {}) => ({ id, name: `${id} label`, mode: 'video_generation' as const,
  modalities: { input: ['text', 'image'], output: ['video'] }, ...extra });

const providers = () => [
  builtin('openai', { imageModels: [image('openai/gpt-image-2')] as never }),
  builtin('xai', { imageModels: [image('xai/grok-image')] as never, videoModels: [video('xai/grok-video')] as never }),
  builtin('gemini', { imageModels: [image('gemini/gemini-3-image')] as never }),
  custom('relay', { pi: { baseUrl: 'https://relay.example.invalid/v1', wireProtocol: 'openai-chat', imageApi: 'openai-images',
    models: [image('team/draw')] } }),
  custom('films', { pi: { baseUrl: 'https://films.example.invalid/v1', wireProtocol: 'openai-chat', videoApi: 'xai-videos',
    models: [video('film-1')] } }),
  { ...builtin('byok-company', { imageModels: [image('company-draw')] as never }), source: 'organization', auth: { method: 'managed' } } as unknown as Provider,
];

function harness() {
  const state = {
    providers: providers(), owner: 'a', generation: 1, pending: false, grok: true, codexLogin: true, openaiKey: '', geminiKey: 'invalid-gemini-key',
    companyKey: 'invalid-company-key' as string | null, relayKey: 'invalid-relay-key' as string | null, grokGeneration: 1,
    hidden: new Set<string>(), overrides: { disabledModels: {}, disabledProviders: {} } as ModelDisableOverrides, grokToken: 'invalid-grok-token',
  };
  const requests: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const invalidateXaiBridgeAuth = vi.fn(async (_failure: { status: number }) => { state.grokToken = 'invalid-grok-renewed'; });
  const registry = new VideoProviderRegistry();
  const catalogModels = (kind: string) => state.providers.flatMap(provider => ((kind === 'image' ? provider.imageModels : provider.videoModels) ?? [])
    .filter(model => !isProviderDisabled(state.overrides, provider.id) && !isModelDisabled(state.overrides, provider.id, model.id))
    .map(model => ({ id: model.id, label: model.name, providerId: provider.id, supportsEdit: true })));
  codexAuth.setCodexImageAuthBinding({
    getAuth: async () => ({ accessToken: 'invalid-codex-token', accountId: 'invalid-account' }),
    onAuthFailure: async () => undefined,
  });
  const runtime = installSources({
    isGhostBoundaryPending: () => state.pending,
    isAppSessionBoundaryPending: () => state.pending,
    activeOwnerScopeKey: () => `${state.owner}:${state.generation}`,
    getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: state.owner, generation: state.generation }),
    getActiveCatalog: () => ({ providers: state.providers }),
    getXdGatewayModels: () => [],
    getCindyVideoProviderRegistry: () => registry,
    isVideoCatalogProviderReady: (id: string) => id === 'xai' && state.grok && !state.pending,
    getCatalogMediaConfig: (kind: string) => ({ models: catalogModels(kind), defaults: null }),
    isCatalogMediaModelVisible: (_provider: string, model: string) => !state.hidden.has(model),
    readModelDisableOverrides: () => state.overrides,
    readCustomProviderKey: (id: string, _agent: AgentKind) => id === 'relay' ? state.relayKey : 'invalid-films-key',
    readByokCredential: () => state.companyKey,
    readByokInferenceBase: () => 'https://company.example.invalid',
    getProviderSecretStore: () => ({ get: (id: string) => id === 'gemini' ? state.geminiKey : state.openaiKey }),
    geminiImageConnectionId: () => null,
    getProviderRouteCredentialRevision: () => 1,
    isProviderRouteMutationInProgress: () => false,
    getCustomProvider: async () => null,
    hasGrokOAuthLogin: () => state.grok,
    getGrokAccessToken: async () => state.grokToken,
    getGrokOAuthCredentialGeneration: () => state.grokGeneration,
    invalidateXaiBridgeAuth,
    hasCodexOAuthLoginReadOnly: () => state.codexLogin,
    log: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
    outboundFetch: async (url: string, init: RequestInit) => {
      const headers = Object.fromEntries([...new Headers(init.headers)]);
      requests.push({ url: String(url), headers, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return Response.json(String(url).includes('generativelanguage')
        ? { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } }] } }] }
        : { data: [{ b64_json: PNG.toString('base64') }] });
    },
  });
  const generate = (providerId: string, modelId: string) =>
    runtime.invoke({ providerId, modelId, capability: 'image.generate', prompt: 'a cat', imagePaths: [] });
  return { state, runtime, requests, generate, invalidateXaiBridgeAuth };
}

describe('provider media sources', () => {
  let h: ReturnType<typeof harness>;
  beforeEach(() => { h = harness(); });

  const listed = (models: { providerId: string; id: string }[]) => models.map(model => `${model.providerId}/${model.id}`);

  it('lists every ready image source in catalog order and skips the ones that are switched off, hidden or signed out', () => {
    const all = ['openai/openai/gpt-image-2', 'xai/xai/grok-image', 'gemini/gemini/gemini-3-image', 'relay/team/draw', 'byok-company/company-draw'];
    expect(listed(h.runtime.listModels())).toEqual(all);
    h.state.hidden.add('xai/grok-image');
    expect(listed(h.runtime.listModels())).toEqual(all.filter(item => item !== 'xai/xai/grok-image'));
    expect(listed(h.runtime.listExecutableModels!())).toEqual(all);
    h.state.hidden.clear();
    h.state.overrides = { disabledProviders: { relay: true }, disabledModels: { 'gemini:gemini/gemini-3-image': true } };
    expect(listed(h.runtime.listModels())).toEqual(all.filter(item => !/relay|gemini/.test(item)));
    h.state.overrides = { disabledProviders: {}, disabledModels: {} };
    Object.assign(h.state, { codexLogin: false, grok: false, geminiKey: '', companyKey: null });
    expect(listed(h.runtime.listModels())).toEqual(['relay/team/draw']);
    expect(h.runtime.listModels()[0]).toMatchObject({ guideDriven: true, sourceAgent: 'pi', sourceAgents: ['pi'], imageProtocol: 'openai',
      modalities: IMAGE, mode: 'image_generation', name: 'team/draw label' });
  });

  it('lists Grok and custom video sources with their protocols and drops Grok after sign-out', () => {
    expect(h.runtime.listVideoModels!()).toEqual([
      expect.objectContaining({ providerId: 'xai', id: 'xai/grok-video', videoProtocol: 'xai-videos' }),
      expect.objectContaining({ providerId: 'films', id: 'film-1', videoProtocol: 'xai-videos', guideDriven: true, sourceAgents: ['pi'] }),
    ]);
    h.state.grok = false;
    expect(listed(h.runtime.listVideoModels!())).toEqual(['films/film-1']);
    h.state.hidden.add('film-1');
    expect(h.runtime.listVideoModels!()).toEqual([]);
    expect(listed(h.runtime.listExecutableVideoModels!())).toEqual(['films/film-1']);
  });

  it.each([
    ['openai', 'openai/gpt-image-2', 'https://chatgpt.com/backend-api/codex/images/generations', 'Bearer invalid-codex-token'],
    ['xai', 'xai/grok-image', 'https://api.x.ai/v1/images/generations', 'Bearer invalid-grok-token'],
    ['relay', 'team/draw', 'https://relay.example.invalid/v1/images/generations', 'Bearer invalid-relay-key'],
    ['byok-company', 'company-draw', 'https://company.example.invalid/v1/images/generations', 'Bearer invalid-company-key'],
  ])('sends a %s image request to its own endpoint with its own credential', async (providerId, modelId, url, authorization) => {
    await expect(h.generate(providerId, modelId)).resolves.toMatchObject({ mimeType: 'image/png' });
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]).toMatchObject({ url, headers: { authorization }, body: { prompt: 'a cat' } });
  });

  it('uses the OpenAI platform key instead of the ChatGPT sign-in when one is saved', async () => {
    h.state.openaiKey = 'invalid-openai-key';
    await h.generate('openai', 'openai/gpt-image-2');
    expect(h.requests).toEqual([expect.objectContaining({ url: 'https://api.openai.com/v1/images/generations',
      headers: expect.objectContaining({ authorization: 'Bearer invalid-openai-key' }), body: expect.objectContaining({ model: 'gpt-image-2' }) })]);
  });

  it('sends a Gemini image request with the Gemini key', async () => {
    await h.generate('gemini', 'gemini/gemini-3-image');
    expect(h.requests[0]!.url).toMatch(/generativelanguage\.googleapis\.com\/.*gemini-3-image:generateContent$/);
    expect(h.requests[0]!.headers['x-goog-api-key']).toBe('invalid-gemini-key');
  });

  it('refuses an image model whose source is unavailable instead of using another source', async () => {
    const refused = '图像模型或来源不可用,本次生成已取消';
    h.state.grok = false;
    await expect(h.generate('xai', 'xai/grok-image')).rejects.toThrow(refused);
    await expect(h.generate('openai', 'team/draw')).rejects.toThrow(refused);
    h.state.companyKey = null;
    await expect(h.generate('byok-company', 'company-draw')).rejects.toThrow(refused);
    h.state.relayKey = null;
    await expect(h.generate('relay', 'team/draw')).rejects.toThrow();
    h.state.overrides = { disabledProviders: { gemini: true }, disabledModels: {} };
    await expect(h.generate('gemini', 'gemini/gemini-3-image')).rejects.toThrow(refused);
    await expect(h.runtime.invoke({ providerId: 'openai', modelId: 'openai/gpt-image-2', capability: 'video.generate', prompt: '', imagePaths: [] }))
      .rejects.toThrow('当前第三方 Provider 执行通道不支持该媒体能力');
    expect(h.requests).toEqual([]);
  });

  it('keeps a Grok video connection on the account and sign-in that opened it', async () => {
    const connection = (await h.runtime.resolveVideoConnection!('xai', 'xai/grok-video'))!;
    expect(connection).toMatchObject({ baseUrl: 'https://api.x.ai/v1', headers: { Authorization: 'Bearer invalid-grok-token' }, requestModelId: 'grok-video' });
    connection.assertCurrent();
    await expect(connection.onAuthRejected!({ status: 401, body: '' })).resolves.toBe(true);
    expect(h.invalidateXaiBridgeAuth).toHaveBeenCalledWith({ status: 401, body: '', failedAccessToken: 'invalid-grok-token' });
    expect(connection.headers.Authorization).toBe('Bearer invalid-grok-renewed');
    const changed = '视频来源或账号已改变，本次操作已停止；不要重新生成';
    h.state.grokGeneration = 2;
    expect(() => connection.assertCurrent()).toThrow(changed);
    h.state.grokGeneration = 1;
    h.state.owner = 'b';
    expect(() => connection.assertCurrent()).toThrow(changed);
    h.state.grok = false;
    await expect(h.runtime.resolveVideoConnection!('xai', 'xai/grok-video')).resolves.toBeNull();
  });

  it('keeps custom connections on the account and key that opened them', async () => {
    const film = (await h.runtime.resolveVideoConnection!('films', 'film-1', 'pi'))!;
    expect(film).toMatchObject({ baseUrl: 'https://films.example.invalid/v1', headers: { authorization: 'Bearer invalid-films-key' } });
    const draw = (await h.runtime.resolveHttpConnection!('relay', 'team/draw', 'image.generate', 'pi'))!;
    expect(draw).toMatchObject({ baseUrl: 'https://relay.example.invalid/v1', headers: { authorization: 'Bearer invalid-relay-key' } });
    film.assertCurrent();
    draw.assertCurrent();
    h.state.relayKey = 'invalid-replaced-key';
    expect(() => draw.assertCurrent()).toThrow('媒体连接或账号已改变，请恢复原连接后查询原任务；不要重新生成');
    h.state.relayKey = 'invalid-relay-key';
    h.state.owner = 'b';
    expect(() => film.assertCurrent()).toThrow('视频连接或账号已改变，本次操作已停止；请恢复原连接后查询原任务');
    expect(() => draw.assertCurrent()).toThrow();
    expect(await h.runtime.resolveHttpConnection!('relay', 'team/draw', 'video.generate', 'pi')).toBeNull();
    h.state.relayKey = null;
    expect(await h.runtime.resolveHttpConnection!('relay', 'team/draw', 'image.generate', 'pi')).toBeNull();
  });

  it('names the protocol and the Guide target of each source', () => {
    const target = (providerId: string, modelId: string) => ({ providerId, modelId, agent: 'codex' as const });
    expect(h.runtime.guideProtocol!(target('openai', 'openai/gpt-image-2'))).toBe('openai');
    expect(h.runtime.guideProtocol!(target('gemini', 'gemini/gemini-3-image'))).toBe('gemini');
    expect(h.runtime.guideProtocol!(target('xai', 'xai/grok-video'))).toBe('xai-videos');
    expect(h.runtime.guideProtocol!({ ...target('films', 'film-1'), agent: 'pi' })).toBe('xai-videos');
    expect(h.runtime.guideTarget!(target('xai', 'xai/grok-video')).agent).toBe('pi');
    expect(h.runtime.guideTarget!(target('relay', 'team/draw')).agent).toBe('codex');
    expect(h.runtime.guideScope!({ ...target('relay', 'team/draw'), agent: 'pi' })).toMatch(/^[0-9a-f]{64}$/);
    expect(h.runtime.guideOfficialOnly!(target('byok-company', 'company-draw'))).toBe(false);
    expect(h.runtime.pausedModel!(undefined, 'company-draw')).toBe(false);
  });
});
