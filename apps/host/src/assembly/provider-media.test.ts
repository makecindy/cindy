import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildUserProvider, type CustomProviderConfig, type Provider } from '@cindy/model-providers';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { setCodexImageAuthBinding } from '../../../desktop/src/main/cindy-brain/codexImageAuthBinding.js';
import { callCindyMedia, readMediaInvocationBinding } from '../../../desktop/src/main/cindy-media/invocationServiceCore.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { setCustomProviderConfigs, setManagedProviders, setSubscriptionPoolProviders } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { clearModelVisibilityMirror, syncModelVisibilityMirrorForOwner } from '../../../desktop/src/main/maker-host/model-visibility-mirror.js';
import { setByokCredentialReader, setByokEndpointReader } from '../../../desktop/src/main/model-access/byokCredentials.js';
import { resetExecutableMediaModelCache } from '../../../desktop/src/main/model-access/mediaModelsCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { hostEnterpriseMedia, installHostByokMediaRuntime } from '../agent/byok-media.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { captureHostMediaWriter, installHostMediaInvocationRuntime } from '../agent/media-invocation-runtime.js';
import { createHostEnterpriseMediaGate } from '../agent/wave4/hostEnterpriseMediaCore.js';
import { hostOutbound } from '../outbound.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServerApi } from '../server-api.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostProviderMediaSources, unsupportedHostMediaNote, unsupportedHostMediaSource } from './provider-media.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const SERVER = 'https://model-access.example.invalid';
const guides = (JSON.parse(fs.readFileSync(new URL('../../../desktop/src/test/fixtures/media-guides/server-guides.json', import.meta.url), 'utf8')) as {
  guides: Array<Record<string, unknown> & { protocol?: string }>;
}).guides;
const image = (id: string) => ({ id, name: `${id} label`, mode: 'image_generation' as const, modalities: { input: ['text', 'image'], output: ['image'] } });
const video = (id: string) => ({ id, name: `${id} label`, mode: 'video_generation' as const, modalities: { input: ['text', 'image'], output: ['video'] } });

const connections = [
  { id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: { pi: { baseUrl: 'https://relay.example.invalid/v1', wireProtocol: 'openai-chat',
    imageApi: 'openai-images', models: [image('team/draw')] } } },
  { id: 'films', name: 'Films', auth: { method: 'apiKey' }, runtimes: { pi: { baseUrl: 'https://films.example.invalid/v1', wireProtocol: 'openai-chat',
    videoApi: 'xai-videos', models: [video('film-1')] } } },
  { id: 'xai-api', name: 'xAI API', auth: { method: 'apiKey' }, runtimes: { pi: { baseUrl: 'https://api.x.ai/v1', wireProtocol: 'openai-chat',
    models: [image('grok-imagine-image')] } } },
] as unknown as CustomProviderConfig[];
const company = { ...buildUserProvider({ id: 'byok-company', name: 'Company', runtimes: {} }), source: 'organization', auth: { method: 'managed' },
  imageModels: [image('byok-company/draw')] } as unknown as Provider;

interface Sent { url: string; authorization: string | null; key: string | null; body: Record<string, unknown> }

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const profileDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-provider-media-')));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureUserDataDir(profileDir);
  configureAppDataDir(profileDir);
  const layout = hostRuntimeLayout();
  const signIn = async (ownerId: string) => {
    clearModelVisibilityMirror();
    configureHostOwner({ userDataDir: profileDir, ownerId });
    const stamp = getActiveDataOwnerPushStamp();
    assert.equal(syncModelVisibilityMirrorForOwner({}, stamp, stamp, isAppSessionBoundaryPending(), () => {}), true);
    const { db, drizzle } = await openOwnerDatabase({ userDataDir: profileDir, ownerId, isPackaged: false,
      drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
    const client = createDbClientForHandle({ db, drizzle, dispose: async () => { db.close(); } });
    setCurrentDbClient(client, ownerId);
    state.owner = ownerId;
    return async () => { clearCurrentDbClient(client); await client.dispose(); };
  };
  const state = { owner: '', grok: true, grokToken: async () => 'fixture-grok', chatgpt: true, keys: { gemini: 'fixture-gemini' } as Record<string, string>,
    custom: { relay: 'fixture-relay', films: 'fixture-films', 'xai-api': 'fixture-xai-key' } as Record<string, string>, companyKey: 'fixture-company' as string | null, unreadable: new Set<string>(), sent: [] as Sent[] };
  let signOut = await signIn('fixture-owner-a');
  cleanup.after(async () => { await signOut(); clearModelVisibilityMirror(); configureHostOwner({ userDataDir: profileDir, ownerId: null }); });
  cleanup.after(() => {
    setCustomProviderConfigs([]); setManagedProviders([]); setSubscriptionPoolProviders([]); setCodexImageAuthBinding(null);
    setByokCredentialReader(() => null); setByokEndpointReader(() => null);
  });
  resetExecutableMediaModelCache();
  setCustomProviderConfigs(connections);
  setManagedProviders([company]);
  setByokCredentialReader(() => state.companyKey);
  setByokEndpointReader(() => 'https://company.example.invalid/v1');
  setCodexImageAuthBinding({
    hasAuth: id => id === 'openai' && state.chatgpt,
    getAuth: async () => ({ accessToken: 'fixture-chatgpt', accountId: 'fixture-account' }),
    onAuthFailure: async () => undefined,
  });
  t.mock.method(hostOutbound, 'outboundFetch', async (input: string | URL | Request, init?: RequestInit, beforeDispatch?: () => void) => {
    const url = new URL(String(input));
    if (url.origin === SERVER) {
      if (url.pathname.endsWith('/models')) return Response.json({ schemaVersion: 5, accountTier: 'free', models: [] });
      const wanted = url.searchParams.get('protocol') === 'gateway' ? 'meta-images-v1' : url.searchParams.get('protocol');
      const { protocol = wanted, ...guide } = guides.find(entry => (entry.protocol ?? entry.guideId) === wanted) ?? {};
      return guide.guideId ? Response.json({ modelId: url.searchParams.get('modelId'), guide }) : Response.json({ code: 'MEDIA_INVOCATION_GUIDE_NOT_FOUND' }, { status: 404 });
    }
    beforeDispatch?.();
    const headers = new Headers(init?.headers);
    state.sent.push({ url: url.href, authorization: headers.get('authorization'), key: headers.get('x-goog-api-key'),
      body: init?.body ? JSON.parse(Buffer.from(await new Response(init.body).arrayBuffer()).toString('utf8')) as Record<string, unknown> : {} });
    if (url.pathname.includes('/videos/')) return Response.json(init?.method === 'POST' ? { request_id: 'task-1' } : { status: 'pending' });
    return Response.json(url.hostname === 'generativelanguage.googleapis.com'
      ? { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } }] } }] }
      : { data: [{ b64_json: PNG.toString('base64') }] });
  });
  const serverApi = createHostServerApi({ token: () => 'fixture-access', refresh: async () => false, invalidate: async () => {}, locale: () => 'zh-CN' });
  installHostMediaInvocationRuntime({
    gateway: () => null,
    account: () => ({ authenticated: true, realm: 'cn', userId: state.owner }),
    serverApi: (route, init) => serverApi(route, init),
    modelAccessApiBaseUrl: () => SERVER,
    billingCurrency: async () => null,
    assertProfileWritable: () => {},
    holdGeneration: () => 0,
    enqueueSessionWrite: async (_sessionId, _label, write) => write(),
  });
  const grok = {
    hasGrokOAuthLogin: () => { saved('xai', ''); return state.grok; }, getGrokAccessToken: () => state.grokToken(), getGrokOAuthCredentialGeneration: () => 1,
    peekGrokAccessToken: () => 'fixture-grok', recoverGrokAuthAfterRejection: async () => false, setGrokAuthInvalidatedHandler: () => {},
  };
  const saved = (id: string, value: string | undefined) => {
    if (state.unreadable.has(id)) throw Object.assign(new Error('fixture credential store is unreadable'), { code: 'CREDENTIAL_STORE_UNAVAILABLE' });
    return value ?? null;
  };
  installHostByokMediaRuntime({
    directory: () => null, waitForDirectory: async () => {}, refresh: async () => {},
    sources: createHostProviderMediaSources({
      providerConfig: () => ({ grok, builtinStore: { get: (id: string) => saved(id, state.keys[id]) }, readKey: (id: string) => saved(id, state.custom[id]) }) as never,
      gateway: () => null,
      outboundFetch: (...args) => hostOutbound.outboundFetch(...args),
    }),
  });
  const call = createHostEnterpriseMediaGate({
    invoke: (request, context, sessionId) => callCindyMedia(request, context, sessionId),
    readBinding: (id, context) => readMediaInvocationBinding(id, context),
    enterprise: hostEnterpriseMedia,
    unsupportedSource: unsupportedHostMediaSource,
    unsupportedNote: unsupportedHostMediaNote,
    captureWriter: () => captureHostMediaWriter(() => 0),
    assertWritable: () => {},
  });
  const prepare = (providerId: string, modelId: string, capability: 'image.generate' | 'video.generate' = 'image.generate') =>
    call({ action: 'prepare', capability, providerId, modelId, guideSource: 'official' });
  const switchAccount = async (ownerId: string) => { await signOut(); signOut = await signIn(ownerId); };
  return { state, call, prepare, switchAccount };
}

const listed = (result: Record<string, unknown>) => (result.models as Array<{ id: string; provider_id: string }> | undefined ?? [])
  .map(model => `${model.provider_id}|${model.id}`);

for (const [name, providerId, modelId, url, expected, setup] of [
  ['the main ChatGPT account', 'openai', 'openai/gpt-image-2', 'https://chatgpt.com/backend-api/codex/images/generations', { authorization: 'Bearer fixture-chatgpt' }],
  ['a saved OpenAI key', 'openai', 'openai/gpt-image-2', 'https://api.openai.com/v1/images/generations', { authorization: 'Bearer fixture-openai' }, { 'openai-images': 'fixture-openai' }],
  ['the Grok sign-in', 'xai', 'xai/grok-imagine-image', 'https://api.x.ai/v1/images/generations', { authorization: 'Bearer fixture-grok' }],
  ['a saved xAI key', 'xai-api', 'grok-imagine-image', 'https://api.x.ai/v1/images/generations', { authorization: 'Bearer fixture-xai-key' }],
  ['a Gemini key', 'gemini', 'gemini/gemini-3-pro-image', /^https:\/\/generativelanguage\.googleapis\.com\/.*gemini-3-pro-image:generateContent$/, { key: 'fixture-gemini' }],
  ['a custom connection', 'relay', 'team/draw', 'https://relay.example.invalid/v1/images/generations', { authorization: 'Bearer fixture-relay' }],
  ['an enterprise image model', 'byok-company', 'byok-company/draw', 'https://company.example.invalid/v1/images/generations', { authorization: 'Bearer fixture-company' }],
] as Array<[string, string, string, string | RegExp, Partial<Sent>, Record<string, string>?]>) {
  test(`an image from ${name} is requested once, from that source only`, async t => {
    const f = await fixture(t);
    Object.assign(f.state.keys, setup);
    assert.ok(listed(await f.call({ action: 'list_models', capability: 'image.generate' })).includes(`${providerId}|${modelId}`));
    const prepared = await f.prepare(providerId, modelId);
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    assert.equal(f.state.sent.length, 0);
    const request = { action: 'request', invocationId: String(prepared.invocation_id), body: { prompt: 'a red apple' } } as const;
    const [first, second] = await Promise.all([f.call(request), f.call(request)]);
    const done = [first, second].find(result => result.ok === true);
    assert.equal(done?.status, 'complete', JSON.stringify([first, second]));
    assert.match(String((done?.xdt_image_urls as string[])[0]), /^cindy-media:\/\//);
    await f.call(request);
    assert.equal(f.state.sent.length, 1, 'a repeated request never pays twice');
    const [sent] = f.state.sent;
    if (typeof url === 'string') assert.equal(sent.url, url);
    else assert.match(sent.url, url);
    for (const [key, value] of Object.entries(expected)) assert.equal(sent[key as keyof Sent], value);
    assert.match(JSON.stringify(sent.body), /a red apple/);
  });
}

for (const [name, providerId, modelId, origin, authorization] of [
  ['the Grok sign-in', 'xai', 'xai/grok-imagine-video', 'https://api.x.ai/v1', 'Bearer fixture-grok'],
  ['a custom connection', 'films', 'film-1', 'https://films.example.invalid/v1', 'Bearer fixture-films'],
] as const) {
  test(`a video from ${name} is submitted once and polled at the same source`, async t => {
    const f = await fixture(t);
    const prepared = await f.prepare(providerId, modelId, 'video.generate');
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const invocationId = String(prepared.invocation_id);
    const pending = await f.call({ action: 'request', invocationId, body: { prompt: 'slow waves' } });
    assert.equal(pending.status, 'pending', JSON.stringify(pending));
    await f.call({ action: 'request', invocationId, body: { prompt: 'slow waves' } });
    await f.call({ action: 'poll', invocationId });
    const submits = f.state.sent.filter(sent => sent.url === `${origin}/videos/generations`);
    assert.equal(submits.length, 1);
    assert.equal(submits[0].authorization, authorization);
    assert.equal(submits[0].body.prompt, 'slow waves');
    const polls = f.state.sent.filter(sent => sent.url === `${origin}/videos/task-1`);
    assert.ok(polls.length >= 1);
    assert.equal(f.state.sent.length, submits.length + polls.length);
  });
}

test('a call prepared by one account cannot run after another one signs in', async t => {
  const f = await fixture(t);
  const prepared = await f.prepare('xai', 'xai/grok-imagine-image');
  const request = { action: 'request', invocationId: String(prepared.invocation_id), body: { prompt: 'a red apple' } } as const;
  await f.switchAccount('fixture-owner-b');
  assert.equal((await f.call(request)).errorCode, 'INVOCATION_NOT_FOUND');
  assert.equal((await f.call({ action: 'poll', invocationId: request.invocationId })).errorCode, 'INVOCATION_NOT_FOUND');
  assert.deepEqual(f.state.sent, []);
  await f.switchAccount('fixture-owner-a');
  assert.equal((await f.call(request)).status, 'complete');
  assert.equal(f.state.sent.length, 1);
});

test('an account switch while the credential is being read sends nothing', async t => {
  const f = await fixture(t);
  const prepared = await f.prepare('xai', 'xai/grok-imagine-image');
  const reading = Promise.withResolvers<void>();
  const token = Promise.withResolvers<string>();
  f.state.grokToken = () => { reading.resolve(); return token.promise; };
  const pending = f.call({ action: 'request', invocationId: String(prepared.invocation_id), body: { prompt: 'a red apple' } });
  await reading.promise;
  await f.switchAccount('fixture-owner-b');
  token.resolve('fixture-grok');
  assert.equal((await pending).ok, false);
  assert.deepEqual(f.state.sent, []);
});

test('a source that is not ready is an error and never falls back to another account or source', async t => {
  const f = await fixture(t);
  const prepared = await Promise.all([f.prepare('xai', 'xai/grok-imagine-image'), f.prepare('openai', 'openai/gpt-image-2'), f.prepare('relay', 'team/draw')]);
  Object.assign(f.state, { grok: false, chatgpt: false, custom: {}, companyKey: null });
  for (const { invocation_id: invocationId } of prepared) {
    const refused = await f.call({ action: 'request', invocationId: String(invocationId), body: { prompt: 'a red apple' } });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.ok(refused.message);
  }
  for (const [providerId, modelId] of [['xai', 'xai/grok-imagine-image'], ['openai', 'openai/gpt-image-2'], ['byok-company', 'byok-company/draw']]) {
    assert.equal((await f.prepare(providerId, modelId)).errorCode, 'MODEL_NOT_AVAILABLE');
  }
  assert.equal((await f.prepare('relay', 'team/draw')).errorCode, 'CONNECTION_UNAVAILABLE');
  assert.deepEqual(listed(await f.call({ action: 'list_models', capability: 'image.generate' })).filter(id => !/^(gemini|relay|xai-api)\|/.test(id)), []);
  assert.deepEqual(f.state.sent, []);
});

test('one unreadable saved credential only takes away its own source', async t => {
  const f = await fixture(t);
  f.state.unreadable = new Set(['openai-images', 'gemini', 'xai', 'relay', 'xai-api', 'films']);
  const list = await f.call({ action: 'list_models', capability: 'image.generate' });
  assert.equal(list.ok, true, JSON.stringify(list));
  assert.ok(listed(list).includes('byok-company|byok-company/draw'));
  assert.equal(listed(list).some(id => /^(gemini|xai)\|/.test(id)), false);
  for (const [providerId, modelId, errorCode] of [['gemini', 'gemini/gemini-3-pro-image', 'MODEL_NOT_AVAILABLE'],
    ['xai', 'xai/grok-imagine-image', 'MODEL_NOT_AVAILABLE'], ['relay', 'team/draw', 'CONNECTION_UNAVAILABLE']]) {
    assert.equal((await f.prepare(providerId, modelId)).errorCode, errorCode);
  }
  const prepared = await f.prepare('byok-company', 'byok-company/draw');
  const done = await f.call({ action: 'request', invocationId: String(prepared.invocation_id), body: { prompt: 'a red apple' } });
  assert.equal(done.status, 'complete', JSON.stringify([prepared, done]));
  assert.deepEqual(f.state.sent.map(sent => sent.authorization), ['Bearer fixture-company']);
});

test('extra ChatGPT accounts and shared subscriptions are refused with the reason', async t => {
  const f = await fixture(t);
  assert.equal((await f.call({ action: 'list_models', capability: 'image.generate' })).host_note, undefined);
  setSubscriptionPoolProviders([{ id: 'openai-second', kind: 'openai', name: 'Second ChatGPT' }] as never);
  const list = await f.call({ action: 'list_models', capability: 'image.generate' });
  assert.match(String(list.host_note), /额外添加的 ChatGPT 账号.*Second ChatGPT/);
  assert.equal(listed(list).some(id => id.startsWith('openai-second|')), false);
  assert.equal((await f.call({ action: 'list_models', capability: 'video.generate' })).host_note, undefined);
  for (const extra of [await f.prepare('openai-second', 'openai-second/gpt-image-2'),
    await f.call({ action: 'prepare', capability: 'image.generate', modelId: 'openai-second/gpt-image-2' })]) {
    assert.equal(extra.errorCode, 'UNSUPPORTED_CAPABILITY');
    assert.match(String(extra.message), /额外添加的 ChatGPT 账号/);
  }
  const shared = await f.prepare('share:fixture', 'openai/gpt-image-2');
  assert.equal(shared.errorCode, 'UNSUPPORTED_CAPABILITY');
  assert.match(String(shared.message), /共享的订阅/);
  assert.deepEqual(f.state.sent, []);
});
