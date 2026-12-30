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

function fixture(options: { imagesKey?: string | null; signedIn?: boolean; status?: number } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'media-discovery-')));
  configureUserDataDir(dir);
  configureHostOwner({ userDataDir: dir, ownerId: `owner-media-${process.pid}-${++ownerSeq}` });
  cleanups.push(() => { configureHostOwner({ userDataDir: dir, ownerId: null }); fs.rmSync(dir, { recursive: true, force: true }); });
  const urls: Array<{ url: string; auth: string }> = [];
  const fetchImpl = (async (url: string, init?: { headers?: Record<string, string> }) => {
    urls.push({ url, auth: String(init?.headers?.Authorization ?? '') });
    if (options.status && options.status !== 200) return json({}, options.status);
    if (url.includes('api.openai.com')) return json({ data: [{ id: 'gpt-image-1' }, { id: 'gpt-4o' }] });
    if (url.includes('image-generation-models')) return json({ models: [{ id: 'grok-imagine-image', input_modalities: ['text', 'image'], output_modalities: ['image'] }] });
    return json({ models: [{ id: 'grok-imagine-video', input_modalities: ['text', 'image'], output_modalities: ['video'] }] });
  }) as typeof fetch;
  const discovery = createHostMediaModelDiscovery({
    grok: {
      hasGrokOAuthLogin: () => options.signedIn !== false,
      getGrokAccessToken: async () => 'token-xai',
      getGrokOAuthCredentialGeneration: () => 1,
      peekGrokAccessToken: () => 'token-xai',
      recoverGrokAuthAfterRejection: async () => 'failed',
      setGrokAuthInvalidatedHandler: () => {},
    } as never,
    readImagesApiKey: () => options.imagesKey === undefined ? 'sk-images' : options.imagesKey,
    fetchImpl,
    isCurrent: () => true,
  });
  return { discovery, urls };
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
