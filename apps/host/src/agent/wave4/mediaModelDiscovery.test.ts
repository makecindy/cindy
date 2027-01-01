import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setDiscoveredProviderMediaModels } from '../../../../desktop/src/main/maker-host/active-catalog.ts';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from '../claude-auth.mjs';
import { createHostMediaModelDiscovery } from './mediaModelDiscovery.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const cleanups: Array<() => void> = [];
let ownerSeq = 0;

function fixture(options: { imagesKey?: string | null; signedIn?: boolean; status?: number; holdXai?: Promise<void>; holdOpenAi?: Promise<void> } = {}) {
  const key = { value: options.imagesKey === undefined ? 'sk-images' : options.imagesKey };
  const credentialGeneration = { value: 1 };
  const held = { value: false };
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'media-discovery-')));
  configureUserDataDir(dir);
  configureHostOwner({ userDataDir: dir, ownerId: `owner-media-${process.pid}-${++ownerSeq}` });
  cleanups.push(() => { configureHostOwner({ userDataDir: dir, ownerId: null }); fs.rmSync(dir, { recursive: true, force: true }); });
  const urls: Array<{ url: string; auth: string }> = [];
  const applied: Array<{ providerId: string; snapshot: unknown }> = [];
  const keyFlags: boolean[] = [];
  const triggers: Array<string | undefined> = [];
  const fetchImpl = (async (url: string, init?: { headers?: Record<string, string> }) => {
    urls.push({ url, auth: String(init?.headers?.Authorization ?? '') });
    if (options.holdXai && url.includes('x.ai')) await options.holdXai;
    if (options.holdOpenAi && url.includes('api.openai.com')) await options.holdOpenAi;
    if (options.status && options.status !== 200) return json({}, options.status);
    if (url.includes('api.openai.com')) return json({ data: [{ id: 'gpt-image-1' }, { id: 'gpt-4o' }] });
    if (url.includes('image-generation-models')) return json({ models: [{ id: 'grok-imagine-image', input_modalities: ['text', 'image'], output_modalities: ['image'] }] });
    return json({ models: [{ id: 'grok-imagine-video', input_modalities: ['text', 'image'], output_modalities: ['video'] }] });
  }) as typeof fetch;
  const discovery = createHostMediaModelDiscovery({
    grok: {
      hasGrokOAuthLogin: () => options.signedIn !== false,
      getGrokAccessToken: async (_id: string, request?: { trigger?: string }) => { triggers.push(request?.trigger); return 'token-xai'; },
      getGrokOAuthCredentialGeneration: () => credentialGeneration.value,
      peekGrokAccessToken: () => 'token-xai',
      recoverGrokAuthAfterRejection: async () => 'failed',
      setGrokAuthInvalidatedHandler: () => {},
    } as never,
    readImagesApiKey: () => key.value,
    fetchImpl,
    isCurrent: () => true,
    isHeld: () => held.value,
    applyMedia: (providerId, snapshot) => { applied.push({ providerId, snapshot }); },
    setImagesKeyConfigured: configured => { keyFlags.push(configured); },
  });
  return { discovery, urls, applied, keyFlags, key, credentialGeneration, held, triggers };
}

const scope = (ended = () => false) => ({ signal: new AbortController().signal, assertBeforeCommit() { if (ended()) throw new Error('ended'); } });

test.afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  setDiscoveredProviderMediaModels('xai', null);
  setDiscoveredProviderMediaModels('openai', null);
});

test('refreshing the Grok image and video models succeeds with the account sign-in', async () => {
  const f = fixture();
  const publish = await f.discovery.discoverXaiMediaScoped(scope());
  assert.equal(publish(), true);
  assert.ok(f.urls.some(call => call.url.endsWith('/image-generation-models')) && f.urls.some(call => call.url.endsWith('/video-generation-models')));
  assert.ok(f.urls.every(call => call.auth === 'Bearer token-xai'));
  assert.ok(f.triggers.length > 0 && f.triggers.every(trigger => trigger === 'background'));
});

test('refreshing the ChatGPT image models succeeds with the saved images key', async () => {
  const f = fixture();
  const publish = await f.discovery.discoverOpenAiMediaScoped(scope());
  assert.equal(publish(), true);
  assert.ok(f.urls.every(call => call.auth === 'Bearer sk-images'));
});

test('without an images key the ChatGPT media refresh makes no request and reports nothing applied', async () => {
  const f = fixture({ imagesKey: null });
  assert.equal((await f.discovery.discoverOpenAiMediaScoped(scope()))(), false);
  assert.deepEqual(f.urls, []);
});

test('a rejected Grok media request is not applied and does not throw', async () => {
  const f = fixture({ status: 500 });
  assert.equal((await f.discovery.discoverXaiMediaScoped(scope()))(), false);
});

test('a media refresh whose operation has already ended publishes nothing', async () => {
  const f = fixture();
  let ended = false;
  const pending = f.discovery.discoverXaiMediaScoped(scope(() => ended));
  ended = true;
  await assert.rejects(pending);
});

test('an OpenAI refresh that finishes first does not let an ended Grok refresh publish', async () => {
  let release!: () => void;
  const f = fixture({ holdXai: new Promise<void>(resolve => { release = resolve; }) });
  let xaiEnded = false;
  const xaiPending = f.discovery.discoverXaiMediaScoped(scope(() => xaiEnded));
  const xaiSettled = xaiPending.then(() => 'resolved', () => 'rejected');
  await f.discovery.discoverOpenAiMediaScoped(scope());
  xaiEnded = true;
  release();
  assert.equal(await xaiSettled, 'rejected');
  assert.ok(!f.applied.some(entry => entry.providerId === 'xai' && entry.snapshot !== null));
  assert.ok(f.applied.some(entry => entry.providerId === 'openai' && entry.snapshot !== null));
});

test('a Grok refresh that ends does not stop a still valid ChatGPT refresh from publishing', async () => {
  let release!: () => void;
  const f = fixture({ holdXai: new Promise<void>(resolve => { release = resolve; }) });
  let xaiEnded = false;
  const xaiSettled = f.discovery.discoverXaiMediaScoped(scope(() => xaiEnded)).then(() => 'resolved', () => 'rejected');
  xaiEnded = true;
  assert.equal((await f.discovery.discoverOpenAiMediaScoped(scope()))(), true);
  release();
  assert.equal(await xaiSettled, 'rejected');
  assert.ok(f.applied.some(entry => entry.providerId === 'openai' && entry.snapshot !== null));
});

test('closing the Host clears the published Grok and ChatGPT media lists and the images key flag', async () => {
  const f = fixture();
  await f.discovery.discoverXaiMediaScoped(scope());
  await f.discovery.discoverOpenAiMediaScoped(scope());
  f.applied.length = 0;
  f.keyFlags.length = 0;
  f.discovery.close();
  assert.deepEqual(f.applied, [{ providerId: 'xai', snapshot: null }, { providerId: 'openai', snapshot: null }]);
  assert.deepEqual(f.keyFlags, [false]);
  const after = f.applied.length;
  await f.discovery.discoverXaiMediaScoped(scope());
  assert.equal(f.applied.length, after);
});

test('a ChatGPT refresh that arrives after the Host closed leaves the images key flag alone and reports nothing applied', async () => {
  const f = fixture();
  f.discovery.close();
  f.keyFlags.length = 0;
  assert.equal((await f.discovery.discoverOpenAiMediaScoped(scope()))(), false);
  assert.deepEqual(f.keyFlags, []);
});

test('removing the images key clears the published ChatGPT media list and the flag, and saving one refreshes it', async () => {
  const f = fixture();
  await f.discovery.discoverOpenAiMediaScoped(scope());
  f.applied.length = 0;
  f.keyFlags.length = 0;
  f.key.value = null;
  f.discovery.credentialChanged();
  assert.deepEqual(f.applied, [{ providerId: 'openai', snapshot: null }]);
  assert.deepEqual(f.keyFlags, [false]);
  f.key.value = 'sk-new';
  f.urls.length = 0;
  f.discovery.credentialChanged();
  await settle(() => f.applied.some(entry => entry.providerId === 'openai' && entry.snapshot !== null));
  assert.deepEqual(f.keyFlags, [false, true]);
  assert.ok(f.urls.length > 0 && f.urls.every(call => call.auth === 'Bearer sk-new'));
  assert.ok(f.applied.some(entry => entry.providerId === 'openai' && entry.snapshot !== null));
});

test('a new images key is refreshed and published even when an ended ChatGPT refresh joined the same request', async () => {
  let release!: () => void;
  const f = fixture({ holdOpenAi: new Promise<void>(resolve => { release = resolve; }) });
  f.discovery.credentialChanged();
  await settle(() => f.urls.length >= 1);
  let ended = false;
  const joined = f.discovery.discoverOpenAiMediaScoped(scope(() => ended)).then(() => 'resolved', () => 'rejected');
  ended = true;
  release();
  assert.equal(await joined, 'rejected');
  await settle(() => f.applied.some(entry => entry.providerId === 'openai' && entry.snapshot !== null));
  assert.ok(f.applied.some(entry => entry.providerId === 'openai' && entry.snapshot !== null));
});

test('before any Grok media discovery ran, an account change does nothing', async () => {
  const f = fixture();
  f.discovery.xaiAccountChanged({ clear: true });
  assert.deepEqual(f.applied, []);
  assert.deepEqual(f.urls, []);
});

test('a change of the Grok account clears its media list and fetches it again for the new account', async () => {
  const f = fixture();
  await f.discovery.discoverXaiMediaScoped(scope());
  f.applied.length = 0;
  f.discovery.xaiAccountChanged({ clear: true });
  assert.deepEqual(f.applied, [{ providerId: 'xai', snapshot: null }]);
  await settle(() => f.applied.some(entry => entry.providerId === 'xai' && entry.snapshot !== null));
  assert.ok(f.applied.some(entry => entry.providerId === 'xai' && entry.snapshot !== null));
});

test('an account change without a certain new identity refreshes the Grok media list without clearing it first', async () => {
  const f = fixture();
  await f.discovery.discoverXaiMediaScoped(scope());
  f.applied.length = 0;
  f.discovery.xaiAccountChanged({ clear: false });
  await settle(() => f.applied.some(entry => entry.providerId === 'xai' && entry.snapshot !== null));
  assert.ok(!f.applied.some(entry => entry.snapshot === null));
  assert.ok(f.applied.some(entry => entry.providerId === 'xai' && entry.snapshot !== null));
});

test('the Grok media refresh after an account change waits for the sign-in to finish advancing its credential generation', async () => {
  const f = fixture();
  await f.discovery.discoverXaiMediaScoped(scope());
  f.applied.length = 0;
  f.discovery.xaiAccountChanged({ clear: true });
  f.credentialGeneration.value += 1;
  await settle(() => f.applied.some(entry => entry.providerId === 'xai' && entry.snapshot !== null));
  assert.ok(f.applied.some(entry => entry.providerId === 'xai' && entry.snapshot !== null));
});

const settle = async (done: () => boolean, limitMs = 15_000) => {
  const end = Date.now() + limitMs;
  while (!done() && Date.now() < end) await new Promise(resolve => setImmediate(resolve));
};

test('resuming with a saved images key marks the key as configured and publishes the ChatGPT and Grok image models without any client', async () => {
  const f = fixture();
  f.discovery.resume();
  await settle(() => ['xai', 'openai'].every(id => f.applied.some(entry => entry.providerId === id && entry.snapshot !== null)));
  assert.deepEqual(f.keyFlags.slice(0, 1), [true]);
  assert.ok(f.applied.some(entry => entry.providerId === 'openai' && entry.snapshot !== null));
  assert.ok(f.applied.some(entry => entry.providerId === 'xai' && entry.snapshot !== null));
});

test('resuming without an images key marks it as not configured, and a failed request neither throws nor clears the lists', async () => {
  const f = fixture({ imagesKey: null, status: 500 });
  f.discovery.resume();
  await settle(() => f.urls.length >= 2);
  assert.deepEqual(f.keyFlags.slice(0, 1), [false]);
  assert.ok(!f.applied.some(entry => entry.snapshot === null));
});

test('while the profile is held, resuming makes no request and does not touch the images key flag', async () => {
  const f = fixture();
  f.held.value = true;
  f.discovery.resume();
  assert.equal((await f.discovery.discoverXaiMediaScoped(scope()))(), false);
  assert.equal((await f.discovery.discoverOpenAiMediaScoped(scope()))(), false);
  assert.deepEqual(f.urls, []);
  assert.deepEqual(f.keyFlags, []);
  assert.deepEqual(f.applied, []);
});

test('a media refresh already on its way when the hold starts publishes nothing, and resuming fetches again', async () => {
  let release!: () => void;
  const f = fixture({ holdXai: new Promise<void>(resolve => { release = resolve; }) });
  const refresh = f.discovery.discoverXaiMediaScoped(scope()).then(() => 'resolved', () => 'rejected');
  await settle(() => f.urls.some(entry => entry.url.includes('x.ai')));
  f.discovery.pauseForHold();
  release();
  assert.equal(await refresh, 'rejected');
  assert.ok(!f.applied.some(entry => entry.providerId === 'xai' && entry.snapshot !== null));
  f.discovery.resume();
  await settle(() => f.applied.some(entry => entry.providerId === 'xai' && entry.snapshot !== null));
  assert.ok(f.applied.some(entry => entry.providerId === 'xai' && entry.snapshot !== null));
});

test('a key change while the profile is held changes nothing, and resuming then reconciles a removed key', async () => {
  const f = fixture();
  f.discovery.resume();
  await settle(() => f.applied.some(entry => entry.providerId === 'openai' && entry.snapshot !== null));
  f.discovery.pauseForHold();
  f.held.value = true;
  f.key.value = null;
  f.keyFlags.length = 0;
  f.applied.length = 0;
  f.discovery.credentialChanged();
  assert.equal(f.keyFlags.length, 0);
  assert.equal(f.applied.length, 0);
  f.held.value = false;
  f.discovery.resume();
  assert.deepEqual(f.keyFlags, [false]);
  assert.ok(f.applied.some(entry => entry.providerId === 'openai' && entry.snapshot === null));
});

test('resuming after a key replaced during a hold drops the old list and fetches with the new key', async () => {
  const f = fixture();
  f.discovery.resume();
  await settle(() => f.applied.some(entry => entry.providerId === 'openai' && entry.snapshot !== null));
  f.discovery.pauseForHold();
  f.key.value = 'sk-replaced';
  f.applied.length = 0;
  f.urls.length = 0;
  f.discovery.resume();
  assert.ok(f.applied.some(entry => entry.providerId === 'openai' && entry.snapshot === null));
  await settle(() => f.urls.some(entry => entry.auth === 'Bearer sk-replaced'));
  assert.ok(f.urls.some(entry => entry.auth === 'Bearer sk-replaced'));
});

test('resuming after a hold sends a new request instead of reusing the one on its way before the hold', async () => {
  let release!: () => void;
  const f = fixture({ holdXai: new Promise<void>(resolve => { release = resolve; }) });
  f.discovery.resume();
  await settle(() => f.urls.some(entry => entry.url.endsWith('/image-generation-models')));
  const before = f.urls.filter(entry => entry.url.endsWith('/image-generation-models')).length;
  f.discovery.pauseForHold();
  f.discovery.resume();
  await settle(() => f.urls.filter(entry => entry.url.endsWith('/image-generation-models')).length > before);
  assert.equal(f.urls.filter(entry => entry.url.endsWith('/image-generation-models')).length, before + 1);
  release();
});

test('a hold that changes nothing keeps the published media lists, also if the refresh then fails', async () => {
  const f = fixture();
  f.discovery.resume();
  await settle(() => f.applied.some(entry => entry.providerId === 'openai' && entry.snapshot !== null));
  f.discovery.pauseForHold();
  f.applied.length = 0;
  f.discovery.resume();
  await settle(() => f.urls.filter(entry => entry.url.endsWith('/image-generation-models')).length >= 2);
  assert.equal(f.applied.filter(entry => entry.snapshot === null).length, 0);
});
