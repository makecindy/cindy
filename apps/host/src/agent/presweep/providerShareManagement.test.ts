import '../../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { acquireHostAdmission, AdmissionError, WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import {
  HOST_IPC_CALLER_DOCUMENT_HEADER, hostIpcFingerprint, type HostIpcEntry, type HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import {
  getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath,
} from '../../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { setProviderShareCredentialConsent } from '../../../../desktop/src/main/device-link/providerShareGuestPrefs.js';
import {
  isProviderSharePureNodeAction, PROVIDER_SHARE_COMMAND_ACTIONS,
} from '../../../../desktop/src/main/device-link/providerShareManagementRuntimeCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import type { HostIpcBinding } from '../../ipc-bindings/index.js';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import {
  createProviderShareManagementSource, PROVIDER_SHARE_COMMAND_CHANNEL, type ProviderShareManagementCaller,
} from './providerShareManagement.js';

const CHANNEL = PROVIDER_SHARE_COMMAND_CHANNEL;
const PROVIDER = 'openai';
const VISIBILITY = 'provider-share-visibility.json';
const ENTRY = { channel: CHANNEL, contractVersion: 1, audience: ['local'], access: 'write', sender: 'trusted-app-renderer',
  params: [{ type: 'json' }], result: { type: 'json' } } as HostIpcEntry;
const SET = { action: 'set-visibility', providerId: PROVIDER, visibility: { usage: true } };
const GET = { action: 'get-visibility', providerId: PROVIDER };

type LeaseKind = 'release' | 'ledger' | 'cutover' | 'successor';

async function fixture(context: TestContext, options: { legacyLease?: boolean } = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'provider-share-management-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
  fs.mkdirSync(path.join(root, 'app-data'));
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-a' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const ownerDir = path.dirname(ownerScopedUserDataPath(VISIBILITY));
  let held = false;
  let cutover = true;
  let holdGeneration = 0;
  let onOwnerRead: (() => void) | undefined;
  const occupancy = await acquireHostAdmission(profile, {
    assertWritable() { if (!cutover) throw new AdmissionError('HANDOVER_UNVERIFIED'); },
    verifyRetirement: async () => {}, fenceDatabases: async () => {},
  }, true);
  t.after(() => occupancy.release());
  const inner = occupancy.admission!;
  const lease: { profile: string; release(): void; assertCurrent(): void; assertDeliveryCurrent?: () => void } = {
    profile: inner.profile,
    release: inner.release,
    ...(options.legacyLease ? {} : { assertDeliveryCurrent: inner.assertCurrent }),
    assertCurrent() {
      inner.assertCurrent();
      if (held) throw new AdmissionError('WRITER_STILL_RUNNING');
    },
  };
  let successor: typeof lease | null = null;
  const announced: HostIpcOwnerStamp[] = [];
  const source = createProviderShareManagementSource({
    sessionControl: { profile: lease.profile, current: () => successor ?? lease },
    holdGeneration: () => holdGeneration,
    readOwner: () => { onOwnerRead?.(); return isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(); },
    ownedChanged: owner => { announced.push(owner); },
  });
  const replies: Array<() => boolean> = [];
  const call = (command: unknown, ctx: Partial<ProviderShareManagementCaller> = {}) => source[CHANNEL]([command], {
    owner: getActiveDataOwnerPushStamp(), signal: new AbortController().signal, callerDocument: 'doc-1',
    registerReplyCheck: check => { replies.push(check); }, ...ctx,
  });
  const files = () => fs.existsSync(ownerDir) ? fs.readdirSync(ownerDir).sort() : [];
  const stored = () => JSON.parse(fs.readFileSync(path.join(ownerDir, VISIBILITY), 'utf8')) as unknown;
  return {
    source, call, replies, announced, files, stored, ownerDir,
    onOwnerRead(hook: (() => void) | undefined) { onOwnerRead = hook; },
    advanceHold() { holdGeneration++; },
    setHeld(value: boolean) { held = value; },
    switchAccount() {
      configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-b' });
      return () => configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-a' });
    },
    loseLease(kind: LeaseKind) {
      if (kind === 'release') inner.release();
      else if (kind === 'ledger') {
        const ledger = path.join(fs.realpathSync.native(profile), WRITER_ADMISSION_LEDGER_FILE);
        fs.copyFileSync(ledger, ledger + '.swap');
        fs.renameSync(ledger + '.swap', ledger);
      } else if (kind === 'cutover') cutover = false;
      else successor = { ...lease };
    },
  };
}

function routeFor(binding: HostIpcBinding) {
  const route = createHostIpcRoute({
    instanceId: 'host-a', entries: [ENTRY], bindings: { [CHANNEL]: binding }, assertWritable: () => {},
    readOwnerStamp: () => getActiveDataOwnerPushStamp(), isOwnerBoundaryPending: isAppSessionBoundaryPending,
  });
  return async (command: unknown, perturb: (request: { abort(): void; revokeDocument(): void }) => unknown) => {
    const controller = new AbortController();
    let authorized = true;
    const response = await route.handle({
      channel: CHANNEL, caller: 'local-api:host-a', signal: controller.signal,
      headers: { 'x-cindy-host-instance': 'host-a', 'x-cindy-ipc-contract': hostIpcFingerprint(ENTRY), [HOST_IPC_CALLER_DOCUMENT_HEADER]: 'doc-1' },
      body: { args: [command], owner: getActiveDataOwnerPushStamp() },
      assertCallerAuthorized: () => { if (!authorized) throw createIpcError('PERMISSION_DENIED', 'Caller document revoked'); },
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const finalize = await response.prepareReply();
    await perturb({ abort: () => controller.abort(), revokeDocument: () => { authorized = false; } });
    return finalize();
  };
}

const code = (error: { code?: string }) => error.code;

const openLedgerSwap = (swapsLedger: boolean) => ({ skip: swapsLedger && process.platform === 'win32' && 'Windows refuses to replace the ledger the live lease holds open' });

test('reads visibility and credential consent from the original files without writing anything', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.call(GET), { quota: true, usage: false, revision: 0 });
  assert.deepEqual(await f.call({ action: 'get-credential-consent', shareId: 'share-1' }), { skip: false });
  assert.deepEqual(f.files(), []);
  await setProviderShareCredentialConsent('share-1', 'cn', true);
  const before = f.files();
  assert.deepEqual(await f.call({ action: 'get-credential-consent', shareId: 'share-1' }), { skip: true });
  assert.deepEqual(f.files(), before);
  assert.deepEqual(f.replies.map(check => check()), [true, true, true]);
  assert.deepEqual(f.announced, []);
});

test('credential consent follows changes another process makes to the preferences file', async t => {
  const f = await fixture(t);
  const file = path.join(f.ownerDir, 'provider-share-guest-prefs.json');
  const consent = () => f.call({ action: 'get-credential-consent', shareId: 'share-1' });
  await setProviderShareCredentialConsent('share-1', 'cn', true);
  assert.deepEqual(await consent(), { skip: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, shares: {} }));
  assert.deepEqual(await consent(), { skip: false });
  fs.writeFileSync(file, JSON.stringify({ version: 1, shares: { 'share-1': { region: 'cn', skipCredentialConsent: true } } }));
  assert.deepEqual(await consent(), { skip: true });
  fs.rmSync(file);
  assert.deepEqual(await consent(), { skip: false });
  const untouched = f.files();
  assert.deepEqual(await consent(), { skip: false });
  fs.writeFileSync(file, JSON.stringify({ version: 1, shares: { 'share-1': { region: 'global', skipCredentialConsent: true } } }));
  assert.deepEqual(await consent(), { skip: true });
  assert.deepEqual(untouched.includes('provider-share-guest-prefs.json'), false);
  assert.deepEqual(f.files().filter(name => name !== 'provider-share-guest-prefs.json'), untouched);
});

test('a visibility write commits, then still delivers when a same-account hold lands after the commit', async t => {
  const f = await fixture(t);
  let triggered = false;
  f.onOwnerRead(() => {
    if (!triggered && f.files().includes(VISIBILITY)) { triggered = true; f.advanceHold(); f.setHeld(true); }
  });
  assert.deepEqual(await f.call(SET), { quota: true, usage: true, revision: 1 });
  f.onOwnerRead(undefined);
  assert.equal(triggered, true);
  assert.deepEqual(f.stored(), { providers: { [PROVIDER]: { quota: true, usage: true, revision: 1 } } });
  assert.deepEqual(f.files(), [VISIBILITY]);
  assert.deepEqual(f.announced, [getActiveDataOwnerPushStamp()]);
  assert.deepEqual(f.replies.map(check => check()), [true]);
});

test('an older admission without a delivery check stays conservative after the commit', async t => {
  const f = await fixture(t, { legacyLease: true });
  let triggered = false;
  f.onOwnerRead(() => {
    if (!triggered && f.files().includes(VISIBILITY)) { triggered = true; f.setHeld(true); }
  });
  await assert.rejects(f.call(SET), (error: { code?: string }) => code(error) === 'PRECONDITION_FAILED');
  assert.deepEqual(f.stored(), { providers: { [PROVIDER]: { quota: true, usage: true, revision: 1 } } });
  assert.deepEqual(f.announced, []);
});

test('nothing is written when the hold, lease, account, document or signal is lost before the write', async t => {
  const aborted = new AbortController();
  aborted.abort();
  const cases: Array<[string, (f: Awaited<ReturnType<typeof fixture>>) => Promise<unknown>]> = [
    ['held', f => { f.setHeld(true); return f.call(SET); }],
    ['hold advanced while waiting', f => { let reads = 0; f.onOwnerRead(() => { if (++reads === 2) f.advanceHold(); }); return f.call(SET); }],
    ['lease released', f => { f.loseLease('release'); return f.call(SET); }],
    ['ledger swapped', f => { f.loseLease('ledger'); return f.call(SET); }],
    ['cutover lost', f => { f.loseLease('cutover'); return f.call(SET); }],
    ['lease replaced after capture', f => { let reads = 0; f.onOwnerRead(() => { if (++reads === 2) f.loseLease('successor'); }); return f.call(SET); }],
    ['stale account', f => f.call(SET, { owner: { ...getActiveDataOwnerPushStamp(), ownerGeneration: -1 } })],
    ['document revoked', f => f.call(SET, { assertCallerAuthorized: () => { throw createIpcError('PERMISSION_DENIED', 'Caller document revoked'); } })],
    ['aborted', f => f.call(SET, { signal: aborted.signal })],
    ['no document', f => f.call(SET, { callerDocument: undefined })],
    ['device tunnel', f => runDeviceLinkInvokeContext({ controllerDeviceId: 'mini', channel: CHANNEL }, () => f.call(SET))],
  ];
  for (const [label, run] of cases) {
    await t.test(label, openLedgerSwap(label === 'ledger swapped'), async t => {
      const f = await fixture(t);
      await assert.rejects(run(f));
      assert.deepEqual(f.files(), [], label);
      assert.deepEqual(f.announced, [], label);
    });
  }
});

test('a hold that lands while the write waits for its lock leaves no file behind', async t => {
  const f = await fixture(t);
  let landed = false;
  f.onOwnerRead(() => {
    if (!landed && f.files().some(name => name.endsWith('.lock'))) { landed = true; f.setHeld(true); }
  });
  await assert.rejects(f.call(SET), (error: { code?: string; message?: string }) =>
    code(error) === 'PRECONDITION_FAILED' && /Session writer admission changed$/.test(error.message ?? ''));
  f.onOwnerRead(undefined);
  assert.equal(landed, true);
  assert.deepEqual(f.files(), []);
  assert.deepEqual(f.announced, []);
});

test('an account switch after the commit withholds the result and the announcement', async t => {
  const f = await fixture(t);
  let restore: (() => void) | undefined;
  f.onOwnerRead(() => {
    if (!restore && f.files().includes(VISIBILITY)) restore = f.switchAccount();
  });
  await assert.rejects(f.call(SET), (error: { code?: string }) => code(error) === 'OWNER_CHANGED');
  f.onOwnerRead(undefined);
  restore?.();
  assert.deepEqual(f.stored(), { providers: { [PROVIDER]: { quota: true, usage: true, revision: 1 } } });
  assert.deepEqual(f.announced, []);
});

test('an account switch right before the final delivery check withholds the result and the announcement', async t => {
  const f = await fixture(t);
  let afterCommit = 0;
  let restore: (() => void) | undefined;
  f.onOwnerRead(() => {
    if (!restore && f.files().includes(VISIBILITY) && ++afterCommit === 2) restore = f.switchAccount();
  });
  await assert.rejects(f.call(SET), (error: { code?: string }) => code(error) === 'OWNER_CHANGED');
  f.onOwnerRead(undefined);
  restore?.();
  assert.equal(afterCommit, 2);
  assert.deepEqual(f.stored(), { providers: { [PROVIDER]: { quota: true, usage: true, revision: 1 } } });
  assert.deepEqual(f.announced, []);
});

test('the real route delivers a committed write under a same-account hold and withholds it on every other loss', async t => {
  await t.test('same-account hold', async t => {
    const f = await fixture(t);
    const send = routeFor(f.source[CHANNEL] as HostIpcBinding);
    const delivered = await send(SET, () => { f.advanceHold(); f.setHeld(true); });
    assert.equal(delivered.status, 200);
    assert.deepEqual((delivered.body as { result: unknown }).result, { quota: true, usage: true, revision: 1 });
  });
  for (const [label, perturb] of [
    ['abort', (request: { abort(): void; revokeDocument(): void }) => request.abort()],
    ['document', (request: { abort(): void; revokeDocument(): void }) => request.revokeDocument()],
  ] as const) {
    await t.test(label, async t => {
      const f = await fixture(t);
      const withheld = await routeFor(f.source[CHANNEL] as HostIpcBinding)(SET, perturb);
      assert.notEqual(withheld.status, 200, label);
      assert.equal(withheld.body.ok, false, label);
      assert.deepEqual(f.stored(), { providers: { [PROVIDER]: { quota: true, usage: true, revision: 1 } } });
    });
  }
  await t.test('account switch', async t => {
    const f = await fixture(t);
    let restore: (() => void) | undefined;
    const switched = await routeFor(f.source[CHANNEL] as HostIpcBinding)(SET, () => { restore = f.switchAccount(); });
    restore?.();
    assert.equal(switched.status, 409);
    assert.deepEqual(switched.body, { ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' } });
  });
  for (const kind of ['release', 'ledger', 'cutover', 'successor'] as const) {
    await t.test(kind, openLedgerSwap(kind === 'ledger'), async t => {
      const f = await fixture(t);
      const withheld = await routeFor(f.source[CHANNEL] as HostIpcBinding)(SET, () => { f.setHeld(true); f.loseLease(kind); });
      assert.notEqual(withheld.status, 200, kind);
      assert.equal(withheld.body.ok, false, kind);
      assert.deepEqual(f.stored(), { providers: { [PROVIDER]: { quota: true, usage: true, revision: 1 } } });
    });
  }
});

test('the 33 actions without an Electron-free original holder are refused before any read or write', async t => {
  const f = await fixture(t);
  const unported = PROVIDER_SHARE_COMMAND_ACTIONS.filter(action => !isProviderSharePureNodeAction(action));
  assert.equal(unported.length, 33);
  for (const action of unported) {
    await assert.rejects(f.call({ action, providerId: PROVIDER, shareId: 'share-1', memberId: 'm', requestId: 'r' }),
      (error: { code?: string; message?: string }) => code(error) === 'UNSUPPORTED_CAPABILITY'
        && /unavailable on this computer/.test(error.message ?? ''), action);
  }
  await assert.rejects(f.call({ action: 'drop-everything' }), (error: { code?: string }) => code(error) === 'INVALID_PARAMS');
  await assert.rejects(f.call(null), (error: { code?: string }) => code(error) === 'INVALID_PARAMS');
  await assert.rejects(f.call({ action: 'set-visibility', providerId: PROVIDER, visibility: { owner: true } }),
    (error: { code?: string }) => code(error) === 'INVALID_PARAMS');
  await assert.rejects(runDeviceLinkInvokeContext({ controllerDeviceId: 'mini', channel: CHANNEL }, () => f.call(GET)),
    (error: { code?: string }) => code(error) === 'PERMISSION_DENIED');
  assert.deepEqual(f.files(), []);
  assert.deepEqual(f.replies, []);
  assert.deepEqual(f.announced, []);
  assert.deepEqual(await f.call(GET), { quota: true, usage: false, revision: 0 });
});

test('reads are refused while the profile is held and touch no file', async t => {
  const f = await fixture(t);
  f.setHeld(true);
  await assert.rejects(f.call(GET), (error: { code?: string }) => code(error) === 'PRECONDITION_FAILED');
  await assert.rejects(f.call({ action: 'get-credential-consent', shareId: 'share-1' }),
    (error: { code?: string }) => code(error) === 'PRECONDITION_FAILED');
  assert.deepEqual(f.files(), []);
  f.setHeld(false);
  assert.deepEqual(await f.call(GET), { quota: true, usage: false, revision: 0 });
});
