import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import { CindyAuthClient, serializeAuthSessionRecord } from '@cindy/auth-client';
import { findHostIpcEntry, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcRoute } from '../../apps/host/src/ipc-route.mjs';
import { AUTH_SESSION_KEY } from '../../apps/desktop/src/main/authCredentialKeys.ts';
import { isDefinitiveRefreshError } from '../../apps/desktop/src/main/authRefreshError.ts';
import { readAtomicSafeRecord } from '../../apps/desktop/src/main/authSafeStorageHealth.ts';
import { openRuntime } from './main-auth-fixture.mts';
import { atomicWriteFileSync } from '../../apps/desktop/src/main/utils/atomicWriteFile.ts';
import { refreshHostSession, HostRefreshDeferredError } from '../../apps/host/src/auth/refresh.mjs';
import { createCredentialStore } from '../../apps/host/src/credentials/store.mjs';
import { projectAdoptedSession } from '../../apps/host/src/credentials/session.mjs';
import { readClaudeSubscriptionState } from '../../apps/host/src/agent/claude-auth.mjs';
import { createHostChromiumProbe } from '../../apps/host/src/plugins/chromium-readiness.ts';
import { invokeSnapshotCodec } from '../../apps/host/src/credentials/snapshot-codec.ts';
import { createChromiumProxyHelper } from '../../apps/host/src/chromium-proxy.ts';
import { createHostPowerMonitor } from '../../apps/host/src/platform/power.mjs';
import { openSystemBrowser } from '../../apps/host/src/browser-open.mjs';
import '../../apps/host/src/loaders/test-slow-fs.ts';

assert(process.permission && !process.permission.has('child') && !process.permission.has('addons'));
const dir = process.cwd();
const protectedFile = path.join(dir, 'safe-storage', AUTH_SESSION_KEY + '.enc');
for (const [name, probe] of Object.entries({ readClaudeSubscriptionState, createHostChromiumProbe, invokeSnapshotCodec,
  createChromiumProxyHelper, createHostPowerMonitor, openSystemBrowser })) {
  assert.throws(() => Reflect.apply(probe, null, []), { message: 'qualification port: ' + name });
}
function codec(domain: string) {
  return { encrypt: (value: string) => Buffer.from(domain + ':' + value).toString('base64'),
    decrypt(value: string) {
      const text = Buffer.from(value, 'base64').toString();
      if (!text.startsWith(domain + ':')) throw new Error('CREDENTIAL_STORE_UNAVAILABLE');
      return text.slice(domain.length + 1);
    } };
}
const cold = (domain = 'A') => {
  const options = { userDataDir: dir, codec: codec(domain), platform: 'darwin' };
  return createCredentialStore(options);
};
const saveDesktop = (refresh: string) => atomicWriteFileSync(protectedFile, codec('A').encrypt(serializeAuthSessionRecord('global', refresh)));
const readDesktop = (available: boolean) => readAtomicSafeRecord({ filepath: protectedFile, isEncryptionAvailable: () => available,
  readFileUtf8: file => fs.readFileSync(file, 'utf8'), decryptBase64: codec('A').decrypt });
const mode = process.argv[2];
const comparison = path.join(dir, 'positive-copy.enc'), bRecord = path.join(dir, 'B', 'safe-storage', AUTH_SESSION_KEY + '.enc');
if (mode === 'seed') {
  saveDesktop('first');
  fs.copyFileSync(protectedFile, comparison);
  atomicWriteFileSync(bRecord, codec('B').encrypt('separate account'));
}
else if (mode === 'desktop') {
  assert.deepEqual(readDesktop(false), { status: 'backend-unavailable' });
  assert.deepEqual(readDesktop(true), { status: 'ok', value: serializeAuthSessionRecord('global', 'rotated') });
} else {
  const before = fs.readFileSync(protectedFile), bBefore = fs.readFileSync(bRecord);
  const other = await cold('B');
  assert.throws(() => projectAdoptedSession(other), { code: 'CREDENTIAL_STORE_UNDECRYPTABLE' });
  assert.deepEqual(fs.readFileSync(protectedFile), before);
  assert.deepEqual(projectAdoptedSession(await cold()), { authenticated: true, realm: 'global' });
  const entry = findHostIpcEntry('maker:side-chat:list:v1');
  assert(entry);
  let businessReads = 0;
  const route = createHostIpcRoute({ instanceId: 'fixture', entries: [entry], readOwnerStamp: () => ({ dataOwnerId: 'A', ownerGeneration: 1 }),
    bindings: { [entry.channel]: () => { businessReads++; return []; } } });
  const call = (dataOwnerId: string) => route.handle({ channel: entry.channel, caller: 'local-api:fixture',
    headers: { 'x-cindy-host-instance': 'fixture', 'x-cindy-ipc-contract': hostIpcFingerprint(entry) },
    body: { args: ['parent'], owner: { dataOwnerId, ownerGeneration: 1 } } });
  assert.equal((await call('B')).status, 409);
  assert.equal(businessReads, 0);
  assert.deepEqual(fs.readFileSync(protectedFile), before);
  assert.equal((await call('A')).status, 200);
  assert.equal(businessReads, 1);
  const trace: string[] = [];
  let saved = 'first', access = 'initial', accepted = access, refreshStatus = 200;
  const server = createServer(async (req, res) => {
    const renewal = req.url === '/api/auth/refresh';
    if (renewal) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      assert.equal(JSON.parse(Buffer.concat(chunks).toString()).refreshToken, saved);
    } else assert.equal(req.url, '/resource');
    const status = renewal ? refreshStatus : req.headers.authorization === 'Bearer ' + accepted ? 200 : 401;
    trace.push((renewal ? 'refresh:' : 'resource:') + status);
    res.writeHead(status, { 'content-type': 'application/json' });
    const pair = { accessToken: accepted, refreshToken: 'rotated', membership: {
      id: 'A', kind: 'personal', role: 'owner', displayName: 'Fixture', email: null, orgId: null, orgName: null } };
    res.end(JSON.stringify(status === 200 ? (renewal ? pair : { ok: true }) : {
      error: { code: status === 503 ? 'SERVICE_UNAVAILABLE' : renewal ? 'INVALID_REFRESH_TOKEN' : 'TOKEN_EXPIRED' } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  try {
    let store = await cold();
    const auth = new CindyAuthClient({ baseUrl, deviceId: 'fixture', region: 'global', clientType: 'desktop', fetch });
    const renew = () => refreshHostSession({ store, buildRegion: 'global', sleep: async () => {},
      withVaultLock: async task => task(), refresh: token => auth.refresh(token) });
    if (mode.startsWith('cold-')) {
      refreshStatus = Number(mode.slice(5));
      if (refreshStatus === 200) {
        const result = await renew();
        assert.equal(result.sessionToken, accepted);
        assert.equal((await cold()).read(AUTH_SESSION_KEY), serializeAuthSessionRecord('global', 'rotated'));
      } else {
        await assert.rejects(renew, err => refreshStatus === 401 ? isDefinitiveRefreshError(err) : err instanceof HostRefreshDeferredError);
        assert.deepEqual(fs.readFileSync(protectedFile), before);
      }
      assert.deepEqual(trace, ['refresh:' + refreshStatus]);
      assert.deepEqual(fs.readFileSync(bRecord), bBefore);
    } else await checkAccess();

    async function checkAccess() {
      let runtime = openRuntime(renew, access, true);
      const read = () => runtime.request('/resource', { baseUrl });
      assert.equal(runtime.projection().authenticated, true);
      assert.equal(runtime.projection().accountDeletionRestored, true);
      await read();
      assert.deepEqual(trace.splice(0), ['resource:200']);
      accepted = 'renewed';
      for (const [status, expected] of [[503, 'retry'], [401, 'relogin']] as const) {
        refreshStatus = status;
        await assert.rejects(read);
        await runtime.settled();
        assert.deepEqual(trace.splice(0), ['resource:401', 'refresh:' + status]);
        assert.deepEqual(runtime.reasons, expected === 'retry' ? [] : ['account-unavailable']);
        assert.equal(runtime.projection().authenticated, expected === 'retry');
        assert.equal(runtime.projection().accountDeletionRestored, expected === 'retry');
        assert.deepEqual(fs.readFileSync(protectedFile), before);
        if (status === 503) {
          runtime.resumeAfterBackoff();
          refreshStatus = 200;
          await read();
          assert.deepEqual(trace.splice(0), ['resource:401', 'refresh:200', 'resource:200']);
          saveDesktop('first');
          accepted = 'reset';
        }
      }
      assert.equal(runtime.projection().mode, 'signed-out');
      assert.match(runtime.detail() ?? '', /sign in again with cindy-host login/i);
      await assert.rejects(read);
      assert.deepEqual(trace.splice(0), ['resource:401']);
      assert.deepEqual(runtime.reasons, ['account-unavailable']);
      saved = 'new-login';
      saveDesktop(saved);
      assert.equal((await cold()).read(AUTH_SESSION_KEY), serializeAuthSessionRecord('global', saved));
      store = await cold();
      runtime = openRuntime(renew, 'expired');
      assert.equal(runtime.projection().accountDeletionRestored, false);
      refreshStatus = 200;
      await read();
      assert.deepEqual(trace, ['resource:401', 'refresh:200', 'resource:200']);
      assert.deepEqual(fs.readFileSync(comparison), before);
      assert.deepEqual(fs.readFileSync(bRecord), bBefore);
    }
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}
const samples = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
if (process.env.CINDY_TEST_SLOW_FS === '1' && mode === 'host') {
  assert(samples.first.length && samples.first.some((n: number) => n > 0));
  console.log(JSON.stringify({ seed: samples.seed, delays: samples.first }));
}
