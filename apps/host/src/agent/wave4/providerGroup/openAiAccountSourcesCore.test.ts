import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildUserProvider } from '@cindy/model-providers';
import { ownerScopedUserDataPath } from '../../../../../desktop/src/main/appSessionState.js';
import { withCrossProcessLock } from '../../../../../desktop/src/main/device-link/crossProcessLock.js';
import { setCustomProviders } from '../../../../../desktop/src/main/maker-host/active-catalog.js';
import { setCustomProviderKeyReader } from '../../../../../desktop/src/main/maker-host/provider-route.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { lifoCleanup } from '../../../test-support/cleanup.mjs';
import { configureHostOwner } from '../../claude-auth.mjs';
import type { AccountActionControl } from './accountActions.js';
import { createHostOpenAiAccountSources } from './openAiAccountSourcesCore.js';

const codec = {
  encrypt: (value: string) => Buffer.from('host:' + value).toString('base64'),
  decrypt(value: string) {
    const text = Buffer.from(value, 'base64').toString();
    if (!text.startsWith('host:')) throw new Error('unreadable');
    return text.slice(5);
  },
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'openai-account-sources-')));
  cleanup.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-' + randomUUID() });
  cleanup.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const id = 'openai-host-' + randomUUID().slice(0, 8);
  const provider = buildUserProvider({ id, name: 'Fixture', auth: { method: 'apiKey' }, runtimes: {
    codex: { baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-responses', models: [{ id: 'gpt-5-nano', name: 'GPT-5 nano' }] },
  } });
  setCustomProviders([provider]);
  setCustomProviderKeyReader(() => 'FAKE-host-key');
  cleanup.after(() => { setCustomProviders([]); setCustomProviderKeyReader(() => null); });
  const calls: { url: string; init?: RequestInit; before: boolean }[] = [];
  let respond = async (url: string, init?: RequestInit): Promise<Response> =>
    init?.method === 'GET' ? json({ object: 'list', data: [{ object: 'model', id: 'gpt-5-nano' }] })
      : json({ error: { code: 'credit_balance_exhausted' } }, 429);
  const changed: string[] = [];
  const sources = createHostOpenAiAccountSources({
    credentials: () => codec,
    readKey: () => 'FAKE-host-key',
    changed: providerId => changed.push(providerId),
    async outbound(input, init, before) {
      before?.();
      calls.push({ url: String(input), init, before: !!before });
      return respond(String(input), init);
    },
  });
  const file = ownerScopedUserDataPath('openai-account-health.json');
  return { id, provider, sources, calls, changed, file, setRespond(next: typeof respond) { respond = next; } };
}

function control(over: Partial<AccountActionControl> = {}): AccountActionControl {
  return { signal: new AbortController().signal, canWrite: () => true, assertWritable() {}, assertDelivery() {}, ...over };
}

test('account test refuses without the original window and never dispatches', async t => {
  const f = await fixture(t);
  assert.throws(() => f.sources.probeAccount(f.id), /PRECONDITION_FAILED/);
  assert.deepEqual(f.calls, []);
  assert.equal(fs.existsSync(f.file), false);
});

test('account test goes out through the Host transport and seals the hold with the Host credential store', async t => {
  const f = await fixture(t);
  const signal = new AbortController().signal;
  assert.deepEqual(await f.sources.probeAccount(f.id, 'codex', control({ signal })),
    { ok: false, code: 'QUOTA_EXCEEDED', billingCode: 'credit_balance_exhausted' });
  assert.deepEqual(f.calls.map(call => [call.url, call.init?.redirect, call.before]), [
    ['https://api.openai.com/v1/models', 'error', true], ['https://api.openai.com/v1/responses', 'error', true],
  ]);
  for (const call of f.calls) assert.equal(call.init?.signal?.aborted, false);
  const saved = JSON.parse(fs.readFileSync(f.file, 'utf8')).blocked[f.id + ':codex'];
  assert.match(Buffer.from(saved.credential, 'base64').toString(), /^host:/);
  assert.deepEqual(f.sources.keyChecks(), [{ providerId: f.id, checks: [{ agent: 'codex', hold: 'QUOTA_EXCEEDED' }] }]);
  assert.deepEqual(f.sources.accountResult(f.provider).checks?.[0], {
    agent: 'codex', blocked: true, result: { ok: false, code: 'QUOTA_EXCEEDED', billingCode: 'credit_balance_exhausted' },
  });
  assert.deepEqual(f.changed, [f.id]);
});

test('a caller that loses the window before the probe is sent gets no request and no write', async t => {
  const f = await fixture(t);
  let revoked = false;
  f.setRespond(async (_url, init) => {
    if (init?.method === 'GET') { revoked = true; return json({ object: 'list', data: [{ object: 'model', id: 'gpt-5-nano' }] }); }
    return json({ error: { code: 'credit_balance_exhausted' } }, 429);
  });
  const lost = control({ canWrite: () => !revoked });
  assert.deepEqual(await f.sources.probeAccount(f.id, 'codex', lost), { ok: false, code: 'UNKNOWN' });
  assert.deepEqual(f.calls.map(call => call.url), ['https://api.openai.com/v1/models']);
  assert.equal(fs.existsSync(f.file), false);
  assert.deepEqual(f.changed, []);
});

test('a caller revoked while the health file lock is held is refused before the hold is written', { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  const locked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  fs.mkdirSync(path.dirname(f.file), { recursive: true });
  const holder = withCrossProcessLock(f.file + '.lock', { label: 'fixture-health', waitMs: 10_000 }, async () => {
    locked.resolve();
    await release.promise;
  });
  await locked.promise;
  let checks = 0, waiting = 0, revoked = false;
  const retrying = Promise.withResolvers<void>();
  f.setRespond(async (_url, init) => {
    if (init?.method === 'GET') return json({ object: 'list', data: [{ object: 'model', id: 'gpt-5-nano' }] });
    waiting = checks + 3;
    return json({ error: { code: 'credit_balance_exhausted' } }, 429);
  });
  const lost = control({
    canWrite: () => !revoked,
    assertWritable() {
      checks++;
      if (waiting && checks >= waiting) retrying.resolve();
      if (revoked) throw new Error('caller revoked');
    },
  });
  const refused = assert.rejects(f.sources.probeAccount(f.id, 'codex', lost), /caller revoked/);
  try {
    await retrying.promise;
    revoked = true;
    await refused;
  } finally {
    release.resolve();
    await holder;
  }
  assert.equal(fs.existsSync(f.file), false);
  assert.deepEqual(f.changed, []);
});

test('an aborted caller is answered without any request', async t => {
  const f = await fixture(t);
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await f.sources.probeAccount(f.id, 'codex', control({ signal: aborted.signal })), { ok: false, code: 'UNKNOWN' });
  assert.deepEqual(f.calls, []);
  assert.equal(fs.existsSync(f.file), false);
});

test('without a credential store holds stay unverified and are not reported as key checks', async t => {
  const f = await fixture(t);
  const sources = createHostOpenAiAccountSources({
    credentials: () => null, readKey: () => 'FAKE-host-key',
    outbound: async (_input, init, before) => {
      before?.();
      return init?.method === 'GET' ? json({ object: 'list', data: [{ object: 'model', id: 'gpt-5-nano' }] })
        : json({ error: { code: 'credit_balance_exhausted' } }, 429);
    },
  });
  await sources.probeAccount(f.id, 'codex', control());
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).blocked[f.id + ':codex'].credential, undefined);
  assert.deepEqual(sources.keyChecks(), []);
  assert.equal(sources.accountResult(f.provider).checks?.[0]?.blocked, true);
});
