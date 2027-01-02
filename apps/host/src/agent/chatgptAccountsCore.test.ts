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
import { getActiveCatalog, setDiscoveredCodexModels } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { codexAccountDisplayKey } from '../../../desktop/src/main/maker-host/codex-auth-identity.js';
import { commitRenewedCodexLogin } from '../../../desktop/src/main/maker-host/codexRenewedLoginCore.js';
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
  const signIn = (accessToken: string, person: object = { email: EMAIL, sub: 'second' }) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ tokens: { access_token: accessToken, refresh_token: 'refresh', account_id: 'workspace',
      id_token: encoded({ ...person, 'https://api.openai.com/auth': { chatgpt_account_id: 'workspace' } }) } }), { mode: 0o600 });
  };
  signIn(token(1));
  const state = { now: 1_000_000, current: true, holds: 0, launches: 0, stopped: 0, renewals: 0, answer: (): Response | Promise<Response> => Response.json({ access_token: token(9), refresh_token: 'next' }) };
  const accounts = createHostChatgptAccounts({
    codexHome: () => path.join(profile, 'codex-home'),
    engine: () => ({
      async refreshLocalModels(options: { onModelsListed: ListedModels }) { state.launches++; await engine(options.onModelsListed); },
      async disposeAccountHosts() { state.stopped++; },
    }) as unknown as ReturnType<HostChatgptAccountsPorts['engine']>,
    outboundFetch: async () => { state.renewals++; return state.answer(); },
    captureCheck: () => {
      const holds = state.holds;
      return () => { if (!state.current || state.holds !== holds) throw new Error('Subscription account owner changed'); };
    },
    now: () => state.now,
  });
  const login = async (assertLease: () => void = () => {}) => (await accounts.profile(id, undefined, assertLease)).readCodexTokens;
  const link = (identity: string) => updatePool('openai', pool => ({ ...pool, accounts: pool.accounts.map(account => ({
    ...account, linkedLogin: { directory: path.dirname(file), identity, accountKey: codexAccountDisplayKey(identity, 'workspace')! } })) }));
  const takeOver = (released: boolean) => { state.holds++; state.current = released; };
  const saved = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).tokens.refresh_token : null;
  return { id, file, signIn, state, accounts, login, link, takeOver, saved };
}

test('a rejected token is not used again; the task asks for one renewal and saves it in the account\'s own login', async t => {
  const f = await fixture(t);
  let renewing = false, checksAtStartAndAfterReading = 0;
  const bothHaveRead = Promise.withResolvers<void>();
  const read = await f.login(() => { if (renewing && ++checksAtStartAndAfterReading === 4) bothHaveRead.resolve(); });
  const first = await read();
  assert.equal(first.canDispatch(), true);

  f.accounts.rejectToken(f.id, first.accessToken);
  assert.equal(first.canDispatch(), false);
  const answer = f.state.answer;
  f.state.answer = async () => { await bothHaveRead.promise; return answer(); };
  renewing = true;
  const [one, two] = await Promise.all([read(true), read(true)]);

  assert.equal(f.state.renewals, 1);
  assert.equal(one.accessToken, two.accessToken);
  assert.notEqual(one.accessToken, first.accessToken);
  assert.equal(one.canDispatch(), true);
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).tokens.refresh_token, 'next');
});

test('a login renewed by another task while this task reads it is read again, not refused', async t => {
  const f = await fixture(t);
  const read = await f.login();
  for (let turns = 0; turns < 12; turns++) {
    const signedIn = token(100 + turns), renewed = token(200 + turns);
    f.signIn(signedIn);
    const reading = read();
    for (let turn = 0; turn < turns; turn++) await new Promise(resolve => setImmediate(resolve));
    commitRenewedCodexLogin(f.file, 'refresh', { tokens: { access_token: renewed, refresh_token: 'next', account_id: 'workspace',
      id_token: encoded({ email: EMAIL, sub: 'second', 'https://api.openai.com/auth': { chatgpt_account_id: 'workspace' } }) } });

    const login = await reading;
    assert.ok([signedIn, renewed].includes(login.accessToken));
    assert.equal(login.canDispatch(), login.accessToken === renewed);
  }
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

for (const released of [false, true]) {
  const when = released ? 'once the desktop app has closed again' : 'while the desktop app is open';

  test(`a renewal still waiting when the desktop app takes over is not sent ${when}`, async t => {
    const f = await fixture(t);
    const read = await f.login();
    const earlier = await read();
    const first = Promise.withResolvers<Response>(), sent = Promise.withResolvers<void>();
    f.state.answer = () => { sent.resolve(); return first.promise; };
    const reads = Promise.allSettled([read(true), read(true)]);
    await sent.promise;

    f.takeOver(released);
    fs.writeFileSync(f.file, fs.readFileSync(f.file, 'utf8').replace('"refresh"', '"desktop"'));
    first.reject(new Error('offline'));

    assert.deepEqual((await reads).map(result => result.status), ['rejected', 'rejected']);
    assert.deepEqual([f.state.renewals, f.saved(), earlier.canDispatch()], [1, 'desktop', false]);
  });

  for (const [login, expected] of [['the same', 'next'], ['another', 'desktop'], ['no', null]] as const) {
    test(`a renewal answered ${when} ${expected === 'next' ? 'is saved, as its old token is spent' : 'is dropped'} when ${login} login is on disk`, async t => {
      const f = await fixture(t);
      const read = await f.login();
      f.state.answer = () => {
        f.takeOver(released);
        if (login === 'another') fs.writeFileSync(f.file, fs.readFileSync(f.file, 'utf8').replace('"refresh"', '"desktop"'));
        if (login === 'no') fs.rmSync(f.file);
        return Response.json({ access_token: token(9), refresh_token: 'next' });
      };

      await assert.rejects(read(true), login === 'no' ? { code: 'ENOENT' } : /Subscription account owner changed/);
      assert.deepEqual([f.state.renewals, f.saved()], [1, expected]);
    });
  }
}

const OTHER_PERSON = { email: 'other@example.invalid', sub: 'other' };

for (const [who, person] of [['another person in the same workspace', OTHER_PERSON], ['a login that names nobody', {}]] as const) for (const renew of [false, true]) {
  test(`a linked login that becomes ${who} stops the task${renew ? ' when its token is renewed' : ''}`, async t => {
    const f = await fixture(t);
    await f.link(EMAIL);
    const read = await f.login();
    assert.equal((await read(renew)).canDispatch(), true);

    f.signIn(token(2), person);

    await assert.rejects(read(renew), /Subscription account changed/);
  });
}

test('a linked login that is another person only while its token is read is not used', async t => {
  const f = await fixture(t);
  await f.link(EMAIL);
  const read = await f.login();
  f.signIn(token(2), OTHER_PERSON);
  const readFile = fs.promises.readFile;
  t.mock.method(fs.promises, 'readFile', (...args: Parameters<typeof readFile>) => {
    if (args[0] === f.file) f.signIn(token(1));
    return readFile(...args);
  });

  await assert.rejects(read(), /Subscription account changed/);
});

test('a linked login without an e-mail address keeps working', async t => {
  const f = await fixture(t);
  f.signIn(token(1), { name: 'Phone only', sub: 'phone' });
  await f.link('Phone only');

  assert.equal((await (await f.login())()).canDispatch(), true);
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

test('models are not listed when the desktop app takes over while they are refreshed', async t => {
  const f = await fixture(t, async listed => {
    await listed([{ id: 'gpt-listed', model: 'gpt-listed', displayName: 'Listed' }]);
    f.state.current = f.state.launches === 1;
  });
  t.after(() => setDiscoveredCodexModels([]));
  const check = () => { if (!f.state.current) throw new Error('Subscription account owner changed'); };
  await f.accounts.discoverModels(f.id, ACCOUNT_KEY);

  await assert.rejects(f.accounts.rediscover('openai', [{ id: f.id, known: { accountKey: ACCOUNT_KEY } }], check, async () => true, async () => {}), /owner changed/);

  assert.doesNotMatch(JSON.stringify(getActiveCatalog()), /gpt-listed/);
});
