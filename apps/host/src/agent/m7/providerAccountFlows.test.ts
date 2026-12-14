import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createCipheriv, randomBytes } from 'node:crypto';
import { get } from 'node:http';
import { acquireHostAdmission, AdmissionError, WRITER_ADMISSION_LEDGER_FILE, WRITER_ADMISSION_MARKER_FILE } from '@cindy/maker-core/handover-gate';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { commitVolatileAppSession } from '../../../../desktop/src/main/appSessionState.js';
import { createClaudeNativeCli } from '../../../../desktop/src/main/maker-host/claude-native-cli.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { ownerStoragePrefix } from '../../../../desktop/src/main/secrets/providerSecretOwnerKey.js';
import { createDesktopLogins, createDesktopVault, type LoginOperation } from '../../../../desktop/src/main/host-window-adapters/m7CredentialBroker.js';
import { createProviderAccountFlows, type ProviderCaller } from './providerAccountFlows.js';

function barrier() {
  let open!: () => void;
  const pending = new Promise<void>(resolve => { open = resolve; });
  return { pending, open };
}
async function fixture(t: TestContext, splitDelivery = true) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'm7-provider-'));
  const verify = async (profile: string) => {
    assert.equal(profile, root);
    assert.ok(fs.readdirSync(root).every(f => f.startsWith('writer-admission.sqlite') || f === WRITER_ADMISSION_MARKER_FILE));
  };
  const host = { held: false, cutover: true };
  const gate = await acquireHostAdmission(root, {
    verifyRetirement: verify, fenceDatabases: verify,
    assertWritable() { if (!host.cutover) throw new AdmissionError('HANDOVER_UNVERIFIED'); },
  }, true);
  const responses: Promise<number>[] = [];
  t.after(async () => {
    await Promise.allSettled(responses);
    gate.release();
    fs.rmSync(root, { force: true, recursive: true });
  });
  const inner = gate.admission;
  if (!inner) throw new Error('Missing admission');
  const lease = {
    profile: inner.profile, release: inner.release,
    ...(splitDelivery ? { assertDeliveryCurrent: inner.assertCurrent } : {}),
    assertCurrent() {
      inner.assertCurrent();
      if (host.held) throw new AdmissionError('WRITER_STILL_RUNNING');
    },
  };
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', 'A');
  const makeWindow = (senderId: number) => {
    const live = { profile: root, senderId, document: {}, owner: 'A', ownerGeneration: 1,
      bindingGeneration: 1, partition: {}, lease, held: false, holdGeneration: 0 };
    const controller = new AbortController();
    let trusted = true;
    const checks: (() => boolean)[] = [];
    const caller: ProviderCaller = { original: Object.freeze({ ...live }), signal: controller.signal,
      assertCallerAuthorized() { if (!trusted) throw new Error('unauthorized'); },
      registerReplyCheck(check) { checks.push(check); } };
    return { caller, live, controller, checks, revoke() { trusted = false; } };
  };
  const a = makeWindow(1), b = makeWindow(2);
  const key = 'mcp_token_sample';
  const file = path.join(root, 'safe-storage', ownerStoragePrefix('A') + key + '.enc');
  const secret = randomBytes(32);
  const state = {
    after: () => {}, before: () => {}, onDevice: () => {},
    onCli: async (_scope: LoginOperation) => {}, onRead: async () => {},
    onToken: async () => {}, onEffect: (_action: string) => {},
    prepared: 0, cancelled: 0, finalized: 0, writes: 0, removes: 0, effects: [] as string[],
    codes: [] as number[], urls: [] as number[], bound: false, confirmed: 0,
  };
  const vault = createDesktopVault(root, {
    isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'test',
    encryptString(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', secret, iv);
      const bytes = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
    },
  }, {
    async prepare(_key, check) { check(); state.prepared++; return { ok: true }; },
    async finalize(_key, check) { check(); state.finalized++; state.after(); return { ok: true }; },
    cancel() { state.cancelled++; },
    readPreviousXd() { throw new Error('unexpected read'); },
    notifyXd() { throw new Error('unexpected notification'); },
  });
  const storage = {
    read: () => null, readStrict: () => null,
    write(_key: string, value: string) {
      assert.ok(value.length > 0);
      state.writes++; state.bound = true; state.after(); return true;
    },
    remove() { state.removes++; state.bound = false; state.after(); return true; },
  };
  const device = { device_code: 'fixture', verification_uri: 'https://auth.x.ai/verify',
    user_code: 'synthetic', expires_in: 120 };
  const flows = createProviderAccountFlows({
    current: id => id === 1 ? a.live : id === 2 ? b.live : null,
    vault,
    quota: {
      source: (_target, r) => r.providerId === 'b' ? 'bailian' : r.providerId === 'q' ? 'qianfan' : 'credential',
      async read(scope) {
        scope.assertCurrent();
        await state.onRead();
        return { status: 'ready', stale: false, snapshot: { kind: 'deepseek-balance', balances: [], isAvailable: true, fetchedAt: 5 } };
      },
      async bailian(scope, _id, action, confirmation) {
        scope.assertCurrent();
        if (action === 'connect') return { status: 'unavailable', error: 'bailian-confirmation-required',
          bailianCodingBinding: { state: 'pending', confirmationId: 'internal-id' } };
        assert.equal(confirmation, 'internal-id');
        state.confirmed++;
        return { status: 'unavailable', error: 'auth', bailianCodingBinding: { state: 'confirmed' } };
      },
      async qianfan(scope, _id, action) {
        await state.onRead();
        scope.assertCurrent();
        state.effects.push(action);
        return { status: 'unavailable', error: 'auth' };
      },
    },
    login: createDesktopLogins({
      claude(scope) {
        const cli = createClaudeNativeCli({
          binaryPath: () => path.join(root, 'controlled-cli'),
          resolveOutboundProxy: async () => null,
          async readStatus() { await state.onCli(scope); return { loggedIn: true }; },
        });
        return { cli, configDir: root };
      },
      xai() {
        return {
          async outboundFetch(url) {
            if (String(url).includes('well-known')) return Response.json({});
            if (String(url).includes('device')) { state.before(); return Response.json(device); }
            return Response.json({ access_token: 'synthetic', expires_in: 120 });
          },
          genericOAuthSecretIo: storage,
          getProviderSecretStore: () => ({ get: storage.read, set: storage.write, remove: () => ({ success: storage.remove() }) }),
        };
      },
      effect(_provider, action, ctx) {
        ctx.assertCurrent();
        state.effects.push(action);
        if (action === 'bind') state.bound = true;
        if (action === 'unbind') state.bound = false;
        state.onEffect(action);
      },
      authorized: () => state.bound,
      provider(_scope, _id, method) {
        return {
          name: 'Fixture', managed: false, storage,
          descriptor: { clientId: 'fixture', tokenUrl: 'https://example.invalid/token', scopes: 'test',
            ...(method === 'device' ? { flow: 'device-code' as const, deviceAuthorizationUrl: 'https://example.invalid/device' }
              : { authorizeUrl: 'https://example.invalid/auth' }) },
          async fetch(url) {
            if (String(url).endsWith('/device')) { state.before(); return Response.json(device); }
            await state.onToken();
            return Response.json({ access_token: 'synthetic', expires_in: 120 });
          },
        };
      },
      async open(scope, url) {
        scope.assertCurrent();
        state.urls.push(scope.target.senderId);
        const auth = new URL(url);
        const callback = new URL(auth.searchParams.get('redirect_uri')!);
        assert.equal(callback.hostname, '127.0.0.1');
        assert.equal(callback.protocol, 'http:');
        callback.searchParams.set('state', auth.searchParams.get('state')!);
        callback.searchParams.set('code', 'synthetic');
        responses.push(new Promise<number>((resolve, reject) => {
          get(callback, { agent: false }, res => { res.resume(); res.on('end', () => resolve(res.statusCode!)); }).on('error', reject);
        }));
      },
      deviceCode(scope) { scope.assertCurrent(); state.codes.push(scope.target.senderId); state.onDevice(); },
    }),
  });
  const issue = (value: string | null) => vault.issue(flows.capture(a.caller), key, value).id;
  return { a, b, state, issue, file, root, gate, host, flows, h: flows.handlers, responses };
}

test('all fourteen operations use local authority, a one-shot vault receipt and the original confirmation', async t => {
  const { a, b, h, issue, state, file } = await fixture(t);
  assert.equal(Object.keys(h).length, 14);
  const id = issue('fixture');
  await assert.rejects(h['safe-storage-store'](b.caller, id));
  assert.equal(await h['safe-storage-store'](a.caller, id), true);
  assert.equal(Buffer.from(fs.readFileSync(file, 'utf8'), 'base64').includes('fixture'), false);
  await assert.rejects(h['safe-storage-store'](a.caller, id));
  const connect = h['maker:provider:bailian-quota-connection'];
  const ticket = (await connect(a.caller, { providerId: 'b', action: 'connect' })).bailianCodingBinding;
  assert.ok(ticket?.state === 'pending');
  const confirm = { providerId: 'b', action: 'confirm' as const, confirmationId: ticket.confirmationId };
  await assert.rejects(connect(b.caller, confirm));
  await connect(a.caller, confirm);
  assert.equal(state.confirmed, 1);
  await h['maker:provider:qianfan-quota-connection'](a.caller, { providerId: 'q', action: 'connect' });
  assert.deepEqual(state.effects, ['connect']);
  a.live.ownerGeneration++;
  assert.throws(() => h['maker:provider:account-usage']({ ...a.caller, original: { ...a.live } }, { providerId: 'q' }), /partition/);
});

for (const mode of ['owner', 'epoch', 'partition', 'document', 'permission', 'abort', 'lease', 'binding', 'hold']) {
  test('quota, prepared writes and delivery across ' + mode, async t => {
    const { h, a, issue, state, file, gate } = await fixture(t);
    const change = () => {
      switch (mode) {
        case 'owner': a.live.owner = 'B'; break;
        case 'epoch': a.live.ownerGeneration++; break;
        case 'binding': a.live.bindingGeneration++; break;
        case 'partition': a.live.partition = {}; break;
        case 'document': a.live.document = {}; break;
        case 'permission': a.revoke(); break;
        case 'abort': a.controller.abort(); break;
        case 'lease': gate.release(); break;
        case 'hold': a.live.holdGeneration++; break;
      }
    };
    const read = h['maker:provider:account-usage'](a.caller, { providerId: 'q' });
    const observed = mode === 'hold' ? read.then(result => assert.equal(result.status, 'ready')) : assert.rejects(read);
    const write = h['safe-storage-store'](a.caller, issue('synthetic'));
    assert.equal(state.prepared, 1);
    change();
    await assert.rejects(write);
    assert.equal(state.cancelled, 1);
    assert.equal(fs.existsSync(file), false);
    await observed;
    assert.equal(a.checks.every(check => check()), mode === 'hold');
  });

  test('after successful finalize only hold can advance: ' + mode, async t => {
    const { h, a, state, file, issue, gate } = await fixture(t);
    const id = issue('synthetic');
    state.after = () => {
      if (mode === 'hold') a.live.holdGeneration++;
      if (mode === 'owner') a.live.owner = 'B';
      if (mode === 'epoch') a.live.ownerGeneration++;
      if (mode === 'binding') a.live.bindingGeneration++;
      if (mode === 'partition') a.live.partition = {};
      if (mode === 'document') a.live.document = {};
      if (mode === 'permission') a.revoke();
      if (mode === 'abort') a.controller.abort();
      if (mode === 'lease') gate.release();
    };
    const write = h['safe-storage-store'](a.caller, id);
    if (mode === 'hold') assert.equal(await write, true);
    else await assert.rejects(write);
    assert.equal(state.finalized, 1);
    assert.equal(state.cancelled, 0);
    assert.ok(fs.existsSync(file));
    assert.equal(a.checks.every(check => check()), mode === 'hold');
  });
}

test('remove waits on the physical vault lock, then leaves successor bytes intact on retirement', async t => {
  const { h, a, issue, root, file, state } = await fixture(t);
  assert.equal(await h['safe-storage-store'](a.caller, issue('before')), true);
  const lock = path.join(root, '.' + path.basename(file) + '.lock');
  await withCrossProcessLock(lock, { label: 'test' }, async status => {
    assert.ok(status.held);
    const ready = barrier();
    const open = fs.promises.open;
    const observed = t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
      try { return await open(...args); }
      catch (error) {
        if (args[0] === lock && (error as NodeJS.ErrnoException).code === 'EEXIST') ready.open();
        throw error;
      }
    });
    const remove = h['safe-storage-remove'](a.caller, issue(null));
    await ready.pending;
    observed.mock.restore();
    fs.renameSync(file, file + '.old');
    fs.writeFileSync(file, 'replacement');
    a.live.holdGeneration++;
    await assert.rejects(remove);
  });
  assert.equal(state.cancelled, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), 'replacement');
  state.after = () => a.live.holdGeneration++;
  assert.deepEqual(await h['safe-storage-remove'](a.caller, issue(null)), { success: true });
  assert.equal(fs.existsSync(file), false);
});

test('generic OAuth uses the real loopback listener and strips credentials from both receipts', async t => {
  const { h, a, state, responses } = await fixture(t);
  state.after = () => a.live.holdGeneration++;
  const start = h['maker:provider:oauth:login'](a.caller, 'custom', { loginKey: 'a', method: 'browser' });
  assert.deepEqual(await start.done, { ok: true });
  assert.deepEqual(await Promise.all(responses), [200]);
  assert.deepEqual(state.urls, [1]);
  assert.equal(state.writes, 1);
  assert.deepEqual(await h['maker:provider:oauth:logout'](a.caller, 'custom'), { ok: true });
  assert.equal(state.removes, 1);
});

test('navigation between token response and commit refuses the binding', async t => {
  const { h, a, state } = await fixture(t);
  state.onToken = async () => { a.live.document = {}; };
  await assert.rejects(h['maker:provider:oauth:login'](a.caller, 'custom', { loginKey: 'a' }).done);
  assert.equal(state.writes, 0);
});

for (const family of ['provider', 'claude', 'xai'] as const) {
  test(family + ' logout cannot delete a replacement with the same account name', async t => {
    const { h, a, state } = await fixture(t);
    state.bound = true;
    const logout = family === 'provider' ? h['maker:provider:oauth:logout'](a.caller, 'custom')
      : h[`maker:${family}-oauth:logout`](a.caller);
    a.live.ownerGeneration++;
    await assert.rejects(logout);
    assert.throws(() => h['maker:provider:oauth:logout'](a.caller, 'custom'));
    assert.equal(state.removes, 0);
    assert.equal(state.bound, true);
  });
}

for (const family of ['provider', 'xai'] as const) {
  test(family + ' checks the document before delivering a device code', async t => {
    const { a, h, state } = await fixture(t);
    state.before = () => { a.live.document = {}; };
    const options = { method: 'device' as const, loginKey: 'a' };
    const login = family === 'provider' ? h['maker:provider:oauth:login'](a.caller, 'custom', options)
      : h['maker:xai-oauth:login'](a.caller, options);
    await assert.rejects(login.done);
    assert.deepEqual(state.codes, []);
    assert.equal(state.writes, 0);
  });
}

test('Claude binds and unbinds with the original CLI and preserves the last effect across hold', async t => {
  const { a, h, state } = await fixture(t);
  state.onEffect = action => { if (action === 'syncUsage') a.live.holdGeneration++; };
  const result = await h['maker:claude-oauth:login'](a.caller, { loginKey: 'first' }).done;
  assert.deepEqual(result, { ok: true, authorized: true });
  assert.deepEqual(state.effects, ['resetCooldown', 'bind', 'attachPool', 'probe', 'broadcast', 'syncUsage']);
  state.onEffect = action => { if (action === 'clearModels') a.live.holdGeneration++; };
  assert.deepEqual(await h['maker:claude-oauth:logout'](a.caller), { authorized: false });
  assert.ok(a.checks.slice(-2).every(check => check()));
});

test('Claude hold before binding stops all remaining effects', async t => {
  const { a, h, state } = await fixture(t);
  state.onEffect = () => a.live.holdGeneration++;
  await assert.rejects(h['maker:claude-oauth:login'](a.caller, { loginKey: 'first' }).done);
  assert.deepEqual(state.effects, ['resetCooldown']);
  assert.equal(state.bound, false);
});

test('Claude cancellation is scoped to a live generation and document, not a reused login key', async t => {
  const { h, a, b, state } = await fixture(t);
  const run = h['maker:claude-oauth:login'], cancel = h['maker:claude-oauth:cancel'];
  const entered = barrier(), resume = barrier();
  const key = { loginKey: 'same' };
  state.onCli = async () => { entered.open(); await resume.pending; };
  const first = run(a.caller, key);
  const rejected = assert.rejects(first.done);
  await entered.pending;
  const peer = run(b.caller, key);
  const next = run(a.caller, key);
  assert.equal(cancel(a.caller, { ...key, loginGeneration: first.loginGeneration }), false);
  assert.equal(cancel(b.caller, { ...key, loginGeneration: next.loginGeneration }), false);
  assert.equal(cancel(b.caller, { ...key, loginGeneration: peer.loginGeneration }), false);
  assert.equal(cancel(a.caller, { loginKey: 'wrong', loginGeneration: next.loginGeneration }), false);
  assert.equal(cancel(a.caller, { ...key, loginGeneration: next.loginGeneration }), true);
  resume.open();
  await Promise.all([rejected, assert.rejects(peer.done), assert.rejects(next.done)]);
  assert.equal(state.effects.filter(e => e === 'bind').length, 0);
});

for (const family of ['provider', 'claude'] as const) {
  test(family + ' login in another window of the same account cannot rebind after a completed logout', async t => {
    const { h, a, b, state } = await fixture(t);
    const entered = barrier(), resume = barrier();
    state.onCli = state.onToken = async () => { entered.open(); await resume.pending; };
    const login = family === 'provider' ? h['maker:provider:oauth:login'](a.caller, 'custom', { loginKey: 'first' })
      : h['maker:claude-oauth:login'](a.caller, { loginKey: 'first' });
    const rejected = assert.rejects(login.done);
    await entered.pending;
    let settled = false;
    const logout = (family === 'provider' ? h['maker:provider:oauth:logout'](b.caller, 'custom')
      : h['maker:claude-oauth:logout'](b.caller)).finally(() => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    resume.open();
    await rejected;
    assert.deepEqual(await logout, family === 'provider' ? { ok: true } : { authorized: false });
    assert.equal(state.writes, 0);
    assert.equal(state.effects.includes('bind'), false);
    assert.equal(state.bound, false);
    assert.equal(a.checks.at(-1)!(), false);
  });
}

for (const family of ['provider', 'xai'] as const) {
  test(family + ' only sends the initiating window a code and cancels the captured login', async t => {
    const { a, b, h, state } = await fixture(t);
    const ready = barrier();
    state.onDevice = ready.open;
    const input = { method: 'device' as const, loginKey: 'first' };
    const login = family === 'provider' ? h['maker:provider:oauth:login'](a.caller, 'custom', input)
      : h['maker:xai-oauth:login'](a.caller, input);
    const cancel = (c: ProviderCaller, loginGeneration: string) => family === 'provider'
      ? h['maker:provider:oauth:cancel'](c, 'custom', { ...input, loginGeneration })
      : h['maker:xai-oauth:cancel'](c, { ...input, loginGeneration });
    await ready.pending;
    assert.deepEqual(state.codes, [1]);
    assert.equal(cancel(b.caller, login.loginGeneration), false);
    assert.equal(cancel(a.caller, 'stale'), false);
    assert.equal(cancel(a.caller, login.loginGeneration), true);
    await assert.rejects(login.done);
    assert.equal(state.writes, 0);
  });
}

test('xAI device grant binds and removes the temporary native account through the SQLite writer', async t => {
  const { a, state, root, h } = await fixture(t);
  const ready = barrier();
  state.onDevice = ready.open;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const login = h['maker:xai-oauth:login'](a.caller, { loginKey: 'first', method: 'device' });
  await ready.pending;
  t.mock.timers.tick(5_000);
  assert.deepEqual(await login.done, { ok: true, authorized: true });
  t.mock.timers.reset();
  const binding = path.join(root, 'native-provider-auth.json');
  assert.equal(JSON.parse(fs.readFileSync(binding, 'utf8')).xai, 'A');
  assert.equal(state.writes, 1);
  assert.deepEqual(await h['maker:xai-oauth:logout'](a.caller), { authorized: false });
  assert.equal(state.removes, 1);
  assert.equal(JSON.parse(fs.readFileSync(binding, 'utf8')).xai, undefined);
});

test('an issued delete cannot follow a file replaced before dispatch', async t => {
  const { a, state, file, issue, h } = await fixture(t);
  assert.equal(await h['safe-storage-store'](a.caller, issue('first')), true);
  const id = issue(null);
  fs.renameSync(file, file + '.old');
  fs.writeFileSync(file, 'replacement');
  await assert.rejects(h['safe-storage-remove'](a.caller, id), /target changed/);
  assert.equal(state.prepared, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), 'replacement');
});

test('a completed login cannot send another progress event or deliver to the next generation', async t => {
  const { h, a, state } = await fixture(t);
  const seen: LoginOperation[] = [];
  state.onCli = async scope => { seen.push(scope); };
  const login = h['maker:claude-oauth:login'];
  await login(a.caller, { loginKey: 'first' }).done;
  const previous = a.checks.at(-1)!;
  assert.equal(previous(), true);
  assert.throws(() => seen[0]!.assertCurrent(), /finished/);
  await login(a.caller, { loginKey: 'next' }).done;
  assert.equal(previous(), false);
});

test('an in-flight connection rechecks the captured partition before dispatch', async t => {
  const { h, a, state } = await fixture(t);
  const pending = h['maker:provider:qianfan-quota-connection'](a.caller, { providerId: 'q', action: 'connect' });
  a.live.partition = {};
  await assert.rejects(pending);
  assert.deepEqual(state.effects, []);
});

test('credential quota is not returned to a retired caller after reading it', async t => {
  const { h, a, state } = await fixture(t);
  const read = h['maker:provider:account-usage'];
  assert.equal((await read(a.caller, { providerId: 'custom' })).status, 'ready');
  state.onRead = async () => { a.live.partition = {}; };
  await assert.rejects(read(a.caller, { providerId: 'custom' }));
});

for (const operation of ['store', 'remove', 'login', 'logout', 'usage'] as const) {
  for (const change of ['hold', 'release', 'ledger', 'cutover', 'lease', 'owner', 'partition', 'document', 'revoke', 'abort']) {
    test(`production admission after ${operation}: ${change}`, async t => {
      const { a, state, host, issue, file, root, h } = await fixture(t);
      const { live, caller, checks } = a;
      if (operation === 'remove') assert.equal(await h['safe-storage-store'](caller, issue('before')), true);
      if (operation === 'logout') state.bound = true;
      checks.length = 0;
      let completed = 0;
      function complete() {
        completed++;
        host.held = live.held = true;
        live.holdGeneration++;
        switch (change) {
          case 'release': live.lease.release(); break;
          case 'ledger': {
            const ledger = path.join(root, WRITER_ADMISSION_LEDGER_FILE);
            if (process.platform === 'win32') fs.linkSync(ledger, ledger + '.alias');
            else {
              fs.renameSync(ledger, ledger + '.original');
              fs.writeFileSync(ledger, 'replacement', { flag: 'wx' });
            }
            break;
          }
          case 'cutover': host.cutover = false; break;
          case 'lease': live.lease = { ...live.lease }; break;
          case 'owner': live.owner = 'B'; break;
          case 'partition': live.partition = {}; break;
          case 'document': live.document = {}; break;
          case 'revoke': a.revoke(); break;
          case 'abort': a.controller.abort(); break;
        }
      }
      state.after = complete;
      state.onRead = async () => complete();
      state.onEffect = effect => {
        if (effect === (operation === 'login' ? 'syncUsage' : 'clearModels')) complete();
      };
      function run() {
        switch (operation) {
          case 'store': return h['safe-storage-store'](caller, issue('sample'));
          case 'remove': return h['safe-storage-remove'](caller, issue(null));
          case 'login': return h['maker:claude-oauth:login'](caller, { loginKey: 'original' }).done;
          case 'logout': return h['maker:claude-oauth:logout'](caller);
          case 'usage': return h['maker:provider:account-usage'](caller, { providerId: 'custom' });
        }
      }
      if (change === 'hold') {
        const value = await run();
        const expected = {
          store: true, remove: { success: true }, login: { ok: true, authorized: true }, logout: { authorized: false },
          usage: { status: 'ready', stale: false, snapshot: { kind: 'deepseek-balance', balances: [], isAvailable: true, fetchedAt: 5 } },
        };
        assert.deepEqual(value, expected[operation]);
      } else await assert.rejects(run());
      assert.equal(completed, 1);
      assert.ok(checks.length && checks.every(check => check() === (change === 'hold')));
      assert.throws(live.lease.assertCurrent, { code: ['release', 'ledger', 'cutover'].includes(change)
        ? 'HANDOVER_UNVERIFIED' : 'WRITER_STILL_RUNNING' });
      if (operation === 'store' || operation === 'remove') {
        assert.equal(fs.existsSync(file), operation === 'store');
        assert.equal(state.finalized, operation === 'store' ? 1 : 2);
        assert.equal(state.cancelled, 0);
      }
      if (operation === 'login' || operation === 'logout') assert.equal(state.bound, operation === 'login');
    });
  }
}

test('the live admission hold blocks prepared writes and CLI binding before the window sees hold', async t => {
  const { a, host, state, file, h, issue } = await fixture(t);
  const reached = barrier(), resume = barrier();
  state.onCli = async () => { reached.open(); await resume.pending; };
  const login = h['maker:claude-oauth:login'](a.caller, { loginKey: 'original' }).done;
  await reached.pending;
  const store = h['safe-storage-store'](a.caller, issue('sample'));
  assert.equal(state.prepared, 1);
  host.held = true;
  resume.open();
  await Promise.all([assert.rejects(login, { code: 'WRITER_STILL_RUNNING' }),
    assert.rejects(store, { code: 'WRITER_STILL_RUNNING' })]);
  assert.equal(state.bound, false);
  assert.deepEqual(state.effects, []);
  assert.equal(state.cancelled, 1);
  assert.equal(state.finalized, 0);
  assert.equal(fs.existsSync(file), false);
});

test('a legacy admission without a delivery check remains strict', async t => {
  const { a, host, state, h } = await fixture(t, false);
  state.onRead = async () => { host.held = true; };
  await assert.rejects(h['maker:provider:account-usage'](a.caller, { providerId: 'q' }), { code: 'WRITER_STILL_RUNNING' });
  assert.equal(a.checks.at(-1)!(), false);
});
