import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { createHostChatgptAccounts, type HostChatgptAccountsPorts } from './chatgptAccountsCore.js';
import { configureHostOwner } from './claude-auth.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { createCodexLoginRenewal } from '../../../desktop/src/main/maker-host/codexLoginRenewalCore.js';
import { codexAccountDisplayKey } from '../../../desktop/src/main/maker-host/codex-auth-identity.js';
import { restoreCodexModelSnapshot } from '../../../desktop/src/main/subscription-accounts/codexModelSnapshot.js';
import { accountDirectory, defaultPool, updatePool } from '../../../desktop/src/main/subscription-accounts/store.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { DEFAULT_SUBSCRIPTION_ACCOUNT } from '../../../desktop/src/shared/subscriptionAccounts.js';

const encoded = (claims: object) => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'synthetic'].join('.');
const token = (serial: number) => encoded({ exp: Math.floor(Date.now() / 1000) + 86_400, serial });
const EMAIL = 'second@example.invalid';
const ACCOUNT_KEY = codexAccountDisplayKey(EMAIL, 'workspace')!;

type ListedModels = (models: object[]) => unknown;

async function fixture(context: TestContext, engine: (listed: ListedModels) => Promise<unknown> = async () => {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-chatgpt-accounts-core-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
  configureAppDataDir(root);
  const ownerId = `owner-${randomUUID()}`;
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => commitVolatileAppSession('signed-out', null, true));
  const id = `cindy-${createHash('sha256').update(ownerId).digest('hex').slice(0, 12)}-${randomUUID()}`;
  await updatePool('openai', () => ({ ...defaultPool(), accounts: [{ ...DEFAULT_SUBSCRIPTION_ACCOUNT, id }] }));
  const file = path.join(accountDirectory('openai', id), 'auth.json');
  const signIn = (accessToken: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ tokens: { access_token: accessToken, refresh_token: 'refresh', account_id: 'workspace',
      id_token: encoded({ email: EMAIL, sub: 'second', 'https://api.openai.com/auth': { chatgpt_account_id: 'workspace' } }) } }), { mode: 0o600 });
  };
  signIn(token(1));
  const state = { now: 1_000_000, current: true, launches: 0, stopped: 0, renewals: 0, answer: () => Response.json({ access_token: token(9), refresh_token: 'next' }) };
  const accounts = createHostChatgptAccounts({
    codexHome: () => path.join(profile, 'codex-home'),
    engine: () => ({
      async refreshLocalModels(options: { onModelsListed: ListedModels }) { state.launches++; await engine(options.onModelsListed); },
      async disposeAccountHosts() { state.stopped++; },
    }) as unknown as ReturnType<HostChatgptAccountsPorts['engine']>,
    renewal: createCodexLoginRenewal({ outboundFetch: async () => { state.renewals++; return state.answer(); }, log: { info() {}, warn() {} } } as never),
    captureCheck: () => () => { if (!state.current) throw new Error('Subscription account owner changed'); },
    now: () => state.now,
  });
  const login = async () => (await accounts.profile(id, undefined, () => {})).readCodexTokens;
  return { id, file, signIn, state, accounts, login };
}

test('a rejected token is not used again; the task asks for one renewal and saves it in the account\'s own login', async t => {
  const f = await fixture(t);
  const read = await f.login();
  const first = await read();
  assert.equal(first.canDispatch(), true);

  f.accounts.rejectToken(f.id, first.accessToken);
  assert.equal(first.canDispatch(), false);
  const [one, two] = await Promise.all([read(true), read(true)]);

  assert.equal(f.state.renewals, 1);
  assert.equal(one.accessToken, two.accessToken);
  assert.notEqual(one.accessToken, first.accessToken);
  assert.equal(one.canDispatch(), true);
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).tokens.refresh_token, 'next');
});

test('a renewal that fails leaves the login file alone and the rejected token unusable', async t => {
  const f = await fixture(t);
  f.state.answer = () => new Response('{"error":"invalid_grant"}', { status: 400 });
  const read = await f.login();
  const first = await read();
  const saved = fs.readFileSync(f.file, 'utf8');

  f.accounts.rejectToken(f.id, first.accessToken);
  const after = await read(true);

  assert.equal(after.canDispatch(), false);
  assert.equal(fs.readFileSync(f.file, 'utf8'), saved);
});

test('failing to read an account\'s models is not repeated for a minute, and Codex is stopped each time', async t => {
  const f = await fixture(t, async () => { throw new Error('app-server failed'); });

  assert.equal(await f.accounts.discoverModels(f.id, ACCOUNT_KEY), undefined);
  f.state.now += 59_999;
  assert.equal(await f.accounts.discoverModels(f.id, ACCOUNT_KEY), undefined);
  assert.deepEqual([f.state.launches, f.state.stopped], [1, 1]);
  f.state.now += 1;
  assert.equal(await f.accounts.discoverModels(f.id, ACCOUNT_KEY), undefined);
  assert.deepEqual([f.state.launches, f.state.stopped], [2, 2]);
});

for (const takenOver of [false, true]) {
  test(`an account's models are ${takenOver ? 'not saved when the desktop app takes over while they are read' : 'saved for the next start'}`, async t => {
    const f = await fixture(t, async listed => {
      await listed([{ id: 'gpt-listed', model: 'gpt-listed', displayName: 'Listed' }]);
      f.state.current = !takenOver;
    });

    await f.accounts.discoverModels(f.id, ACCOUNT_KEY);

    const saved = await restoreCodexModelSnapshot(f.id, ACCOUNT_KEY);
    assert.deepEqual(saved?.models.map(model => model.id), takenOver ? undefined : ['gpt-listed']);
  });
}
