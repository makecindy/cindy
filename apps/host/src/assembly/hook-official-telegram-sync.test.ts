import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import {
  HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_WECOM, makeProviderBindState, type HookMessage,
} from '@cindy/slack-hook-protocol';
import {
  getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated,
} from '../../../desktop/src/main/appSessionState.ts';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.ts';
import { commitHostSharedProjectPrefs, commitHostSharedProviderSource } from '../../../desktop/src/main/hook-control/sharedProjectPrefs.ts';
import { getHostWorkspaceProviderSourceStore } from '../../../desktop/src/main/hook-control/workspaceProviderSourceStore.ts';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.ts';
import { createSessionControlAdmission } from '../assembly/wiring/services.ts';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { OFFICIAL_SETTINGS_FILE } from '../official-settings-file.ts';
import { createHostOfficialTelegramConnection } from '../official-telegram-connection.ts';
import { createHostTelegramRuntime } from '../telegram-runtime.ts';
import {
  adoptedMap, createHookStorageFixture, expireLocks, hasPref, hasSource, makePref, modHref, other,
  readPair, readPrefs, readSources, routeRow, runUnderLock, seedAdopted, seedPair, seedTelegramOwnedWithPendingFeishu,
  spawnChildScript, until, waitThenTrigger, writeJson, writePair,
} from '../test-support/hook-shared-prefs-fixture.ts';
import {
  alphaServerRow, assertRealSyncAborts, createSyntheticTransport, openRealOfficial, settleSync,
  startTelegramOnFixture, waitTelegramClean, type ServerPrefRow, type SyntheticTransportControl,
} from '../test-support/hook-official-telegram-fixture.ts';

async function createTelegramFixture(t: TestContext) {
  const base = await createHookStorageFixture(t);
  return { ...base, frames: [] as HookMessage[] };
}

test('F3b-real-official-lock-and-authority: real syncSharedPrefs waits on prefs.lock, preserves concurrent writes, and aborts on hold/generation loss', async t => {
  const f = await openRealOfficial(t, [makePref('shared', 'alpha', 'shared-lock')]);
  const projected = f.projection!.connection(f.session.current())!;
  const firstSync = await runUnderLock(`${f.prefsFile}.lock`, 'sync-lock-test', () => settleSync(projected), {
    onRelease() {
      const raw = readPrefs(f);
      assert.equal(raw.entries.some(e => e.channel === 'telegram'), false);
      raw.entries.push(makePref('slack', 'other', 'keep-me', { teamId: 'T1' }));
      writeJson(f.prefsFile, raw);
    },
  });
  assert.equal(firstSync.ok, true);
  assert.equal(hasPref(f, e => e.channel === 'slack' && e.workspace === 'other' && e.model === 'keep-me'), true);
  assert.equal(hasPref(f, e => e.channel === 'telegram' && e.workspace === 'alpha' && e.model === 'shared-lock'), true);
  await until(() => f.frames.some(frame => frame.type === 'provider.prefs.set' && frame.payload.workspace === 'alpha'));
  await waitTelegramClean(f.prefsFile, 'alpha');
  await assertRealSyncAborts(f, projected, 'beta', 'should-not-project', 'sync-hold-test', () => f.hold(true));
});

test('F3b-real-official-generation-change: real syncSharedPrefs aborts without writing on owner generation bump while waiting on prefs.lock', async t => {
  const f = await openRealOfficial(t);
  await assertRealSyncAborts(f, f.projection!.connection(f.session.current())!, 'delta', 'gen-lost-model', 'sync-gen-test', () => f.login('fixture'));
});

for (const startupMode of ['mirror-only', 'unsolicited-no-perm'] as const) {
  test(`P1-startup-crash-recovery-${startupMode}: fresh process recovers adoptionProof before mirror without wiping prefs`, async t => {
    const f = await createTelegramFixture(t);
    const perm = startupMode === 'unsolicited-no-perm' ? null : 'ask';
    const tgRow = makePref('telegram', 'alpha', 'tg-model', { effort: 'high', agentKind: 'codex', permissionMode: perm });
    writePair(f, { version: 1, migrated: { telegram: true }, entries: [tgRow] }, { entries: [routeRow, other] });
    const [initialPrefs] = readPair(f);
    const dead = spawnChildScript(`
      import { configureHostOwner } from '${modHref('../agent/claude-auth.mjs')}';
      import { commitHostSharedProjectPrefs } from '${modHref('../../../desktop/src/main/hook-control/sharedProjectPrefs.ts')}';
      import { getHostWorkspaceProviderSourceStore } from '${modHref('../../../desktop/src/main/hook-control/workspaceProviderSourceStore.ts')}';
      configureHostOwner({ userDataDir: process.argv[1], ownerId: 'fixture' });
      getHostWorkspaceProviderSourceStore().onChanged(() => process.exit(73));
      await commitHostSharedProjectPrefs(null);
    `, [f.profile]);
    assert.equal(dead.status, 73, dead.stderr);
    assert.equal(readPair(f)[0], initialPrefs);
    assert.match(readSources(f).entries.find(e => e.channel === 'shared' && e.workspace === 'alpha')?.adoptionProof ?? '', /^[a-f0-9]{64}$/);
    expireLocks([f.prefsFile, f.sourceFile], dead.pid!);
    const fresh = spawnChildScript(`
      import fs from 'node:fs';
      import path from 'node:path';
      import { setTimeout as delay } from 'node:timers/promises';
      import {
        HOOK_FEATURE_PROVIDER_BEHAVIOR, HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS,
        HOOK_FEATURE_PROVIDER_TELEGRAM, HOOK_FEATURE_SESSION_NEW, HOOK_FEATURE_SESSION_PICKER,
        makeProviderBindState, makeProviderPrefsState,
      } from '@cindy/slack-hook-protocol';
      import { configureHostOwner } from '${modHref('../agent/claude-auth.mjs')}';
      import { dataOwnerStorageKey } from '${modHref('../../../desktop/src/main/dataOwnerPath.ts')}';
      import { ownerScopedUserDataPath } from '${modHref('../../../desktop/src/main/appSessionState.ts')}';
      import { configureAppDataDir } from '${modHref('../../../desktop/src/main/userDataPath.ts')}';
      import { OFFICIAL_SETTINGS_FILE } from '${modHref('../official-settings-file.ts')}';
      import { createHostOfficialTelegramConnection } from '${modHref('../official-telegram-connection.ts')}';
      const [root, profile, mode] = process.argv.slice(1);
      configureAppDataDir(root);
      configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
      const ownerRoot = ownerScopedUserDataPath();
      const prefsFile = path.join(ownerRoot, 'hook-workspace-prefs.json');
      const sourceFile = path.join(ownerRoot, 'hook-workspace-provider-source.json');
      const settingsFile = path.join(ownerRoot, OFFICIAL_SETTINGS_FILE);
      const fp = dataOwnerStorageKey('fixture');
      fs.writeFileSync(settingsFile, JSON.stringify({ version: 2, accounts: { [fp]: { telegram: { enabled: true } } }, workspaces: {} }));
      const frames = [];
      const serverRow = { workspace: 'alpha', model: 'tg-model', effort: 'high', agentKind: 'codex', permissionMode: mode === 'unsolicited-no-perm' ? null : 'ask' };
      let getCallsAtPush = -1;
      const conn = createHostOfficialTelegramConnection({
        ownerRoot, settingsFile, admission: { assertCurrent() {} }, accountFingerprint: fp, isCurrent: () => true, assertWritable() {},
        getTelegramUrl: () => 'wss://synthetic.invalid/telegram', getFeishuUrl: () => '', getDiscordUrl: () => '',
        getAuthToken: async () => 'tok', refreshAuthToken: async () => false,
        deviceInfo: () => ({ deviceId: 'dev', deviceName: 'Dev' }), agents: ['codex'], listAgentModels: async () => [],
        createTransport: (opts) => {
          const reply = (replyTo, prefs) => makeProviderPrefsState({ replyTo, provider: 'telegram', bindingId: 'tg-b1', scopeId: 'bot-1', bound: true, prefs });
          const send = (msg) => {
            frames.push(msg);
            if (msg.type === 'provider.prefs.get') queueMicrotask(() => opts.onMessage(reply(msg.payload.requestId, [serverRow]), send));
            else if (msg.type === 'provider.prefs.set') queueMicrotask(() => opts.onMessage(reply(msg.payload.requestId, [msg.payload]), send));
            return true;
          };
          queueMicrotask(() => {
            opts.onWelcome?.({ serverName: 'syn', features: [
              HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_BEHAVIOR, HOOK_FEATURE_PROVIDER_PREFS,
              HOOK_FEATURE_PROVIDER_TELEGRAM, HOOK_FEATURE_SESSION_PICKER, HOOK_FEATURE_SESSION_NEW,
            ] });
            opts.onStatus('connected', null);
            opts.onMessage(makeProviderBindState({
              provider: 'telegram', replyTo: null, state: 'confirmed', attemptId: null, bindingId: 'tg-b1',
              principalId: 'u1', principalName: 'U1', scopeId: 'bot-1', scopeName: 'bot',
              connectUrl: null, expiresAt: null, reason: null, remediationUrl: null, actions: ['revoke'],
            }), send);
            if (mode === 'unsolicited-no-perm') {
              getCallsAtPush = frames.filter(m => m.type === 'provider.prefs.get').length;
              opts.onMessage(reply(null, [serverRow]), send);
            }
          });
          return { send, dispose() {} };
        },
      });
      conn.start();
      await conn.preparation();
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const parsed = JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
        if (parsed.sharedAdopted?.telegram === true && (mode === 'unsolicited-no-perm' || frames.some(m => m.type === 'provider.prefs.get'))) break;
        // real-wait: Wait for async Telegram startup recovery and prefs exchange in fresh child process.
        await delay(20);
      }
      // real-wait: Allow any follow-up projection or mirror frame to flush before reading state.
      await delay(100);
      const setsFirst = frames.filter(m => m.type === 'provider.prefs.set').length;
      const pairBefore = [fs.readFileSync(prefsFile, 'utf8'), fs.readFileSync(sourceFile, 'utf8')];
      let reconnectUnchanged = true;
      if (mode === 'mirror-only') {
        await conn.pause();
        conn.start();
        await conn.preparation();
        const deadline2 = Date.now() + 5000;
        while (Date.now() < deadline2 && frames.filter(m => m.type === 'provider.prefs.get').length < 2) {
          // real-wait: Wait for second mirror round after reconnect to verify idempotency.
          await delay(20);
        }
        // real-wait: Allow reconnect settle pass to complete before reading final state.
        await delay(100);
        const pairAfter = [fs.readFileSync(prefsFile, 'utf8'), fs.readFileSync(sourceFile, 'utf8')];
        reconnectUnchanged = pairBefore[0] === pairAfter[0] && pairBefore[1] === pairAfter[1];
      }
      await conn.close();
      process.stdout.write(JSON.stringify({
        getCallsAtPush,
        setsFirstCount: setsFirst,
        setsTotalCount: frames.filter(m => m.type === 'provider.prefs.set').length,
        getsCount: frames.filter(m => m.type === 'provider.prefs.get').length,
        reconnectUnchanged,
      }));
    `, [path.dirname(path.dirname(f.profile)), f.profile, startupMode]);
    t.diagnostic(JSON.stringify({
      p1Mode: startupMode, p1Interrupted: dead.pid, p1Restarted: fresh.pid,
      p1InterruptedStatus: dead.status, p1RestartStatus: fresh.status,
    }));
    assert.notEqual(fresh.pid, dead.pid);
    assert.equal(fresh.status, 0, fresh.stderr);
    const out = JSON.parse(fresh.stdout.trim().split('\n').at(-1)!) as {
      getCallsAtPush: number; setsFirstCount: number; setsTotalCount: number; getsCount: number; reconnectUnchanged: boolean;
    };
    assert.equal(out.setsFirstCount, 0);
    assert.equal(out.setsTotalCount, 0);
    if (startupMode === 'unsolicited-no-perm') {
      assert.equal(out.getCallsAtPush, 0);
    } else {
      assert.ok(out.getsCount >= 2);
      assert.equal(out.reconnectUnchanged, true);
    }
    const prefs = readPrefs(f), sources = readSources(f);
    assert.equal(adoptedMap(prefs)?.telegram, true);
    assert.equal(prefs.sharedOrigin?.alpha, 'telegram');
    const sharedAlpha = prefs.entries.find(e => e.channel === 'shared' && e.workspace === 'alpha')!;
    assert.deepEqual([sharedAlpha.model, sharedAlpha.effort, sharedAlpha.agentKind, sharedAlpha.permissionMode], ['tg-model', 'high', 'codex', perm]);
    const tgAlpha = prefs.entries.find(e => e.channel === 'telegram' && e.workspace === 'alpha')!;
    assert.deepEqual([tgAlpha.model, tgAlpha.effort, tgAlpha.agentKind, tgAlpha.permissionMode], ['tg-model', 'high', 'codex', perm]);
    assert.equal(sources.entries.some(e => e.channel === 'shared' && e.workspace === 'alpha' && e.providerId === 'tg-prov'), true);
    assert.equal(sources.entries.some(e => e.channel === 'shared' && e.workspace === 'other' && e.providerId === 'manual-other'), true);
    const savedPair = readPair(f);
    for (let i = 0; i < 2; i += 1) {
      const reread = await commitHostSharedProjectPrefs(null, { assertWritable: f.assertNotHeld, assertCurrent: f.assertNotHeld });
      assert.deepEqual(reread.adopted, []);
      assert.deepEqual(readPair(f), savedPair);
    }
  });
}

for (const failureMode of ['corrupt-source', 'eacces-prefs', 'hold', 'generation', 'pause'] as const) {
  test(`P1-failure-and-authority-control: ${failureMode} never falls back to legacy, falsely marks adopted, or clears model/agent`, async t => {
    const f = await createTelegramFixture(t);
    const [initialPrefs] = seedPair(f);
    if (failureMode === 'corrupt-source') {
      writeJson(f.sourceFile, '{corrupt-source');
      await startTelegramOnFixture(t, f, { getPrefs: () => [alphaServerRow] });
      // real-wait: Wait past microtask and mirror settle ticks to verify fail-closed silence.
      await delay(180);
      assert.equal(fs.readFileSync(f.sourceFile, 'utf8'), '{corrupt-source');
      assert.equal(fs.readFileSync(f.prefsFile, 'utf8'), initialPrefs);
      assert.equal(adoptedMap(readPrefs(f))?.telegram, undefined);
      assert.equal(f.frames.filter(m => m.type === 'provider.prefs.set').length, 0);
      return;
    }
    const off = getHostWorkspaceProviderSourceStore().onChanged(() => f.hold(true));
    await assert.rejects(() => commitHostSharedProjectPrefs(null, { assertWritable: f.assertNotHeld, assertCurrent: f.assertNotHeld }));
    off();
    f.hold(false);
    if (failureMode === 'eacces-prefs') {
      const rename = fs.renameSync;
      const deny = t.mock.method(fs, 'renameSync', (a: fs.PathLike, b: fs.PathLike) => {
        if (b === f.prefsFile) throw Object.assign(new Error('write denied'), { code: 'EACCES' });
        return rename(a, b);
      });
      const conn = await startTelegramOnFixture(t, f, { getPrefs: () => [alphaServerRow] });
      // real-wait: Allow startup recovery attempt to hit mocked EACCES and fail closed.
      await delay(200);
      deny.mock.restore();
      assert.equal(adoptedMap(readPrefs(f))?.telegram, undefined);
      assert.equal(readPrefs(f).entries.find(e => e.channel === 'telegram' && e.workspace === 'alpha')?.model, 'tg-model');
      assert.equal(f.frames.filter(m => m.type === 'provider.prefs.set').length, 0);
      await conn.pause();
      conn.start();
      await conn.preparation();
      await until(() => adoptedMap(readPrefs(f))?.telegram === true);
      assert.equal(readPrefs(f).entries.find(e => e.channel === 'shared' && e.workspace === 'alpha')?.model, 'tg-model');
      return;
    }
    let connRef: Awaited<ReturnType<typeof startTelegramOnFixture>> | null = null;
    await runUnderLock(
      `${f.prefsFile}.lock`,
      `p1-${failureMode}`,
      async () => {
        connRef = await startTelegramOnFixture(t, f, { getPrefs: () => [alphaServerRow], waitConfirmed: false });
      },
      {
        whileHeld: () => waitThenTrigger(() => {
          if (failureMode === 'hold') f.hold(true);
          else if (failureMode === 'generation') f.login('fixture');
          else void connRef?.pause();
        }, () => until(() => Boolean(connRef?.inboxScope()) && connRef?.status().bindingState === 'confirmed')),
      },
    );
    // real-wait: Allow rejected lock waiter and settle queue to drain before verifying no writes occurred.
    await delay(150);
    assert.equal(adoptedMap(readPrefs(f))?.telegram, undefined);
    assert.equal(readPrefs(f).entries.find(e => e.channel === 'telegram' && e.workspace === 'alpha')?.model, 'tg-model');
    assert.equal(readPrefs(f).entries.find(e => e.channel === 'telegram' && e.workspace === 'alpha')?.agentKind, 'codex');
    assert.equal(f.frames.filter(m => m.type === 'provider.prefs.set').length, 0);
  });
}

test('P1-preserves-adopted-absorption-dedupe-and-stale-binding-drop', async t => {
  const f = await createTelegramFixture(t);
  writePair(
    f,
    {
      version: 1,
      migrated: { telegram: true },
      sharedAdopted: { telegram: true },
      entries: [
        makePref('shared', 'alpha', 'tg-model', { effort: 'high', agentKind: 'codex', permissionMode: 'ask' }),
        makePref('telegram', 'alpha', 'tg-model', { effort: 'high', agentKind: 'codex', permissionMode: 'ask', dirty: false }),
      ],
    },
    { entries: [{ channel: 'shared', teamId: null, workspace: 'alpha', providerId: 'tg-prov' }] },
  );
  let ctrl!: SyntheticTransportControl;
  let remoteRows: ServerPrefRow[] = [alphaServerRow];
  const conn = await startTelegramOnFixture(t, f, { getPrefs: () => remoteRows, onReady: c => { ctrl = c; } });
  await until(() => f.frames.some(m => m.type === 'provider.prefs.get'));
  // real-wait: Wait for initial mirror settle pass before pushing remote change.
  await delay(120);
  const remoteChanged: ServerPrefRow = { ...alphaServerRow, model: 'remote-m2' };
  ctrl.pushPrefs([remoteChanged]);
  await until(() => hasPref(f, e => e.channel === 'shared' && e.workspace === 'alpha' && e.model === 'remote-m2'));
  assert.equal(hasSource(f, e => e.channel === 'shared' && e.workspace === 'alpha'), false);
  await commitHostSharedProviderSource({ teamId: null, workspace: 'alpha', providerId: 'provider-for-m2' }, { assertWritable: f.assertNotHeld, assertCurrent: f.assertNotHeld });
  ctrl.pushPrefs([remoteChanged]);
  ctrl.pushPrefs([{ ...remoteChanged, model: 'stale-binding-model' }], 'tg-binding-stale');
  // real-wait: Wait for duplicate and stale pushes to settle and verify neither alters route or model.
  await delay(150);
  assert.equal(readPrefs(f).entries.find(e => e.channel === 'shared' && e.workspace === 'alpha')?.model, 'remote-m2');
  assert.equal(hasSource(f, e => e.channel === 'shared' && e.workspace === 'alpha' && e.providerId === 'provider-for-m2'), true);
  remoteRows = [{ ...remoteChanged, model: 'remote-m3' }];
  await conn.pause();
  conn.start();
  await conn.preparation();
  await until(() => hasPref(f, e => e.channel === 'shared' && e.workspace === 'alpha' && e.model === 'remote-m3'));
  assert.equal(hasSource(f, e => e.channel === 'shared' && e.workspace === 'alpha'), false);
});

test('P1-preserves-manual-ownership-strict-permission-and-startup-rename', async t => {
  const f1 = await createTelegramFixture(t);
  writePair(
    f1,
    {
      version: 1,
      migrated: { telegram: true },
      entries: [
        makePref('telegram', 'alpha', 'tg-model', { effort: 'high', agentKind: 'codex', permissionMode: 'ask', dirty: false }),
        makePref('shared', 'alpha', 'manual-m', { permissionMode: 'bypassPermissions' }),
      ],
    },
    { entries: [routeRow, { channel: 'shared', teamId: null, workspace: 'alpha', providerId: 'user-choice' }] },
  );
  await startTelegramOnFixture(t, f1, { getPrefs: () => [alphaServerRow] });
  await until(() => adoptedMap(readPrefs(f1))?.telegram === true && hasPref(f1, e => e.channel === 'telegram' && e.workspace === 'alpha' && e.model === 'manual-m'));
  const sharedManual = readPrefs(f1).entries.find(e => e.channel === 'shared' && e.workspace === 'alpha')!;
  assert.equal(sharedManual.model, 'manual-m');
  assert.equal(sharedManual.permissionMode, 'ask');
  assert.equal(hasSource(f1, e => e.channel === 'shared' && e.workspace === 'alpha' && e.providerId === 'user-choice'), true);

  const f2 = await createTelegramFixture(t);
  writePair(
    f2,
    {
      version: 1,
      migrated: { telegram: true },
      entries: [makePref('telegram', 'old-alpha', 'tg-model', { effort: 'high', agentKind: 'codex', permissionMode: 'ask', dirty: false })],
    },
    { entries: [{ channel: 'telegram', teamId: null, workspace: 'old-alpha', providerId: 'tg-prov' }] },
  );
  const off = getHostWorkspaceProviderSourceStore().onChanged(() => f2.hold(true));
  await assert.rejects(() => commitHostSharedProjectPrefs(null, { assertWritable: f2.assertNotHeld, assertCurrent: f2.assertNotHeld }));
  off();
  f2.hold(false);
  assert.match(readSources(f2).entries.find(e => e.channel === 'shared' && e.workspace === 'old-alpha')?.adoptionProof ?? '', /^[a-f0-9]{64}$/);
  const renamedDir = path.join(f2.ownerRoot, 'new-alpha');
  await startTelegramOnFixture(t, f2, {
    getPrefs: () => [{ ...alphaServerRow, workspace: 'old-alpha' }],
    workspaces: { 'new-alpha': renamedDir },
    retiredWorkspaces: { 'old-alpha': renamedDir },
  });
  await until(() => adoptedMap(readPrefs(f2))?.telegram === true && hasPref(f2, e => e.channel === 'shared' && e.workspace === 'new-alpha' && e.model === 'tg-model'));
  assert.equal(readPrefs(f2).sharedOrigin?.['new-alpha'], 'telegram');
  assert.equal(hasSource(f2, e => e.channel === 'shared' && e.workspace === 'new-alpha' && e.providerId === 'tg-prov'), true);
});

test('P1-fast-path-negative-control: pending adoption, pending projection, or queued settle still enters lock-protected enqueueSettle', async t => {
  const f1 = await createTelegramFixture(t);
  seedTelegramOwnedWithPendingFeishu(f1);
  await startTelegramOnFixture(t, f1, { getPrefs: () => [alphaServerRow] });
  await until(() => adoptedMap(readPrefs(f1))?.feishu === true);
  assert.equal(readPrefs(f1).sharedOrigin?.alpha, 'feishu');
  assert.equal(readPrefs(f1).entries.find(e => e.channel === 'shared' && e.workspace === 'alpha')?.model, 'fs-model');

  const f2 = await createTelegramFixture(t);
  writePair(
    f2,
    {
      version: 1,
      migrated: { telegram: true },
      sharedAdopted: { telegram: true },
      entries: [
        makePref('shared', 'alpha', 'shared-pending', { effort: 'high', agentKind: 'codex', permissionMode: 'ask' }),
        makePref('telegram', 'alpha', 'tg-model', { effort: 'high', agentKind: 'codex', permissionMode: 'ask', dirty: false }),
      ],
    },
    { entries: [] },
  );
  await startTelegramOnFixture(t, f2, { getPrefs: () => [alphaServerRow] });
  await until(() => hasPref(f2, e => e.channel === 'telegram' && e.workspace === 'alpha' && e.model === 'shared-pending'));
  await until(() => f2.frames.some(frame => frame.type === 'provider.prefs.set' && frame.payload.workspace === 'alpha'));

  const f3 = await createTelegramFixture(t);
  writePair(
    f3,
    {
      version: 1,
      migrated: { telegram: true },
      sharedAdopted: { telegram: true },
      entries: [
        makePref('shared', 'alpha', 'tg-model', { effort: 'high', agentKind: 'codex', permissionMode: 'ask' }),
        makePref('telegram', 'alpha', 'tg-model', { effort: 'high', agentKind: 'codex', permissionMode: 'ask', dirty: false }),
      ],
    },
    { entries: [] },
  );
  let ctrl!: SyntheticTransportControl;
  await startTelegramOnFixture(t, f3, { getPrefs: () => [alphaServerRow], onReady: c => { ctrl = c; } });
  await until(() => f3.frames.some(m => m.type === 'provider.prefs.get'));
  // real-wait: Allow idle fast-path initial mirror to finish before testing queued settleInFlight > 0 path.
  await delay(80);
  f3.frames.length = 0;
  await runUnderLock(
    `${f3.prefsFile}.lock`,
    'p1-queued-settle',
    async () => {
      ctrl.pushPrefs([{ ...alphaServerRow, model: 'queued-m1' }]);
      ctrl.pushPrefs([{ ...alphaServerRow, model: 'queued-m2' }]);
    },
    {
      whileHeld: () => waitThenTrigger(
        () => f3.hold(true),
        () => until(() => hasPref(f3, e => e.channel === 'telegram' && e.workspace === 'alpha' && e.model === 'queued-m1')),
      ),
    },
  );
  // real-wait: Drain queued settle chain after lock release to verify hold aborted both queued tasks.
  await delay(120);
  assert.equal(readPrefs(f3).entries.find(e => e.channel === 'shared' && e.workspace === 'alpha')?.model, 'tg-model');
  assert.equal(readPrefs(f3).entries.find(e => e.channel === 'telegram' && e.workspace === 'alpha')?.model, 'queued-m1');
  assert.equal(f3.frames.filter(frame => frame.type === 'provider.prefs.set').length, 0);
});

test('WeCom-Hook-OTC-joint: guarded createTransport acceptsSharedFrame, getWecomUrl/explicitWecomBinding, wecom identity rejection, and zero Telegram enqueueSettle on WeCom events', async t => {
  const f = await createTelegramFixture(t);
  seedAdopted(f, [
    makePref('shared', 'alpha', 'tg-model', { effort: 'high', agentKind: 'codex', permissionMode: 'ask' }),
    makePref('telegram', 'alpha', 'tg-model', { effort: 'high', agentKind: 'codex', permissionMode: 'ask', dirty: false }),
  ]);
  const startupPrefs = readPrefs(f);
  const startupSources = readPair(f)[1];
  const accountFingerprint = dataOwnerStorageKey('fixture');
  const settingsFile = path.join(f.ownerRoot, OFFICIAL_SETTINGS_FILE);
  writeJson(settingsFile, {
    version: 2,
    accounts: { [accountFingerprint]: { telegram: { enabled: true }, wecom: { enabled: true } } },
    workspaces: {},
  });
  type GuardedOpts = Parameters<NonNullable<Parameters<typeof createHostOfficialTelegramConnection>[0]['createTransport']>>[0];
  let wecomOpts: GuardedOpts | null = null;
  let wecomSend: ((msg: HookMessage) => boolean) | null = null;
  const tgFrames: HookMessage[] = [];
  const tgFactory = createSyntheticTransport(tgFrames, { getPrefs: () => [alphaServerRow] });
  const conn = createHostOfficialTelegramConnection({
    ownerRoot: f.ownerRoot, settingsFile, admission: f.lease, accountFingerprint,
    isCurrent: f.current, assertWritable: f.assertWritable,
    getTelegramUrl: () => 'wss://synthetic.invalid/telegram',
    getFeishuUrl: () => '', getDiscordUrl: () => '',
    getWecomUrl: () => 'wss://synthetic.invalid/wecom',
    getAuthToken: async () => 'synthetic-token', refreshAuthToken: async () => false,
    deviceInfo: () => ({ deviceId: 'synthetic-device', deviceName: 'Synthetic Device' }),
    agents: ['codex'], listAgentModels: async () => [],
    createTransport: opts => {
      if (opts.url.includes('/wecom')) {
        wecomOpts = opts;
        const send = (_msg: HookMessage) => true;
        wecomSend = send;
        queueMicrotask(() => {
          opts.onWelcome?.({ serverName: 'synthetic-wecom', features: [HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_WECOM] });
          opts.onStatus('connected', null);
          opts.onMessage(makeProviderBindState({
            provider: 'wecom', replyTo: null, state: 'confirmed', attemptId: null, bindingId: 'wc-binding-1',
            principalId: 'wc-user-1', principalName: 'WeCom User', scopeId: 'wc-bot-1', scopeName: 'WeComBot',
            connectUrl: null, expiresAt: null, reason: null, remediationUrl: null, actions: ['revoke'],
          }), send);
        });
        return { send, dispose() {} };
      }
      return tgFactory(opts);
    },
  });
  t.after(async () => {
    f.hold(false);
    await conn.close();
  });
  conn.start();
  await conn.preparation();
  await until(() => Boolean(conn.inboxScope()) && conn.status().bindingState === 'confirmed');
  await until(() => conn.officialSettings().manager.snapshot().wecom.binding?.state === 'confirmed');
  await until(() => tgFrames.some(m => m.type === 'provider.prefs.get') &&
    hasPref(f, e => e.channel === 'telegram' && e.workspace === 'alpha' && 'rev' in e && e.rev === 0 && e.dirty === false));
  const snapBefore = conn.officialSettings().manager.snapshot();
  assert.equal(snapBefore.wecom.url, 'wss://synthetic.invalid/wecom');
  assert.equal(snapBefore.wecom.binding?.bindingId, 'wc-binding-1');
  assert.equal(tgFrames.filter(m => m.type === 'provider.prefs.set').length, 0);
  const prefsSnapshot = readPair(f);
  assert.deepEqual(readPrefs(f), {
    ...startupPrefs,
    entries: startupPrefs.entries.map(e => e.channel === 'telegram' ? { ...e, rev: 0 } : e),
  });
  assert.equal(prefsSnapshot[1], startupSources);
  const rejectIdentity = wecomOpts!.onIdentityRejected;
  assert.ok(rejectIdentity);
  rejectIdentity({ stage: 'hello', code: 4001 });
  // real-wait: Allow async rejection callbacks and microtasks to settle before asserting Telegram isolation.
  await delay(60);
  assert.equal(conn.status().bindingState, 'confirmed');
  assert.equal(tgFrames.filter(m => m.type === 'provider.prefs.set').length, 0);
  assert.deepEqual(readPair(f), prefsSnapshot);
  await conn.pause();
  wecomOpts!.onMessage(makeProviderBindState({
    provider: 'wecom', replyTo: null, state: 'revoked', attemptId: null, bindingId: 'wc-binding-1',
    principalId: 'wc-user-1', principalName: 'WeCom User', scopeId: 'wc-bot-1', scopeName: 'WeComBot',
    connectUrl: null, expiresAt: null, reason: 'late-after-pause', remediationUrl: null, actions: [],
  }), wecomSend!);
  // real-wait: Allow late WeCom frame after pause to drain and confirm acceptsSharedFrame() dropped it.
  await delay(60);
  assert.deepEqual(readPair(f), prefsSnapshot);
});

function gateLockReleaseRename(t: TestContext, lockPath: string) {
  let armed = true;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const originalRename = fs.promises.rename;
  const mock = t.mock.method(fs.promises, 'rename', async (from: fs.PathLike, to: fs.PathLike) => {
    if (armed && String(from) === lockPath) {
      armed = false;
      entered.resolve();
      await release.promise;
    }
    return originalRename(from, to);
  });
  const restore = () => {
    release.resolve();
    mock.mock.restore();
  };
  t.after(restore);
  return { entered: entered.promise, release: release.resolve, restore };
}

function lockArtifacts(dir: string): string[] {
  return fs.readdirSync(dir).filter(name => name.includes('.lock') || name.endsWith('.tmp'));
}

test('teardown-awaits-inflight-lock-cleanup-and-coalesces-repeated-close', async t => {
  const f = await createTelegramFixture(t);
  seedPair(f);
  const lockPath = `${f.prefsFile}.lock`;
  const gate = gateLockReleaseRename(t, lockPath);
  let ctrl!: SyntheticTransportControl;
  const conn = await startTelegramOnFixture(t, f, {
    getPrefs: () => [alphaServerRow],
    onReady: c => { ctrl = c; },
  });
  await gate.entered;
  assert.equal(fs.existsSync(lockPath), true);
  assert.equal(fs.existsSync(`${lockPath}.reclaim.d`), true);

  let pause1Done = false;
  let close1Done = false;
  let close2Done = false;
  let pause2Done = false;
  const p1 = conn.pause().then(() => { pause1Done = true; });
  const c1 = conn.close();
  const c2 = conn.close();
  const p2 = conn.pause();
  assert.equal(c1, c2);
  assert.equal(p2, c1);
  const c1Tracked = c1.then(() => { close1Done = true; });
  const c2Tracked = c2.then(() => { close2Done = true; });
  const p2Tracked = p2.then(() => { pause2Done = true; });

  assert.throws(() => conn.officialSettings(), /Official IM connection is closed/);
  await assert.rejects(() => conn.syncSharedPrefs(), /Official IM connection is closed/);
  ctrl.pushPrefs([{ ...alphaServerRow, model: 'late-after-close' }]);
  for (let i = 0; i < 4; i += 1) await setImmediate();
  assert.deepEqual([pause1Done, close1Done, close2Done, pause2Done], [false, false, false, false]);

  gate.release();
  await Promise.all([p1, c1Tracked, c2Tracked, p2Tracked]);
  gate.restore();
  assert.deepEqual([pause1Done, close1Done, close2Done, pause2Done], [true, true, true, true]);
  assert.deepEqual(lockArtifacts(f.ownerRoot), []);
  assert.equal(hasPref(f, e => e.channel === 'shared' && e.workspace === 'alpha' && e.model === 'late-after-close'), false);
  await fs.promises.rm(f.ownerRoot, { recursive: true });
  assert.equal(fs.existsSync(f.ownerRoot), false);
});

test('pause-blocks-stale-gen-late-write-and-resume-does-not-swallow-new-gen', async t => {
  const f = await createTelegramFixture(t);
  seedPair(f);
  const lockPath = `${f.prefsFile}.lock`;
  let openArmed = true;
  const openEntered = Promise.withResolvers<void>();
  const openRelease = Promise.withResolvers<void>();
  const originalOpen = fs.promises.open;
  const openMock = t.mock.method(fs.promises, 'open', async (target: fs.PathLike, flags?: string | number, mode?: fs.Mode) => {
    const handle = await originalOpen(target, flags, mode);
    if (openArmed && String(target) === lockPath && flags === 'wx') {
      openArmed = false;
      openEntered.resolve();
      await openRelease.promise;
    }
    return handle;
  });
  t.after(() => {
    openRelease.resolve();
    openMock.mock.restore();
  });
  let ctrl!: SyntheticTransportControl;
  let remoteRows: ServerPrefRow[] = [alphaServerRow];
  const conn = await startTelegramOnFixture(t, f, {
    getPrefs: () => remoteRows,
    onReady: c => { ctrl = c; },
  });
  await openEntered.promise;
  let pause1Done = false;
  const p1 = conn.pause().then(() => { pause1Done = true; });
  for (let i = 0; i < 4; i += 1) await setImmediate();
  assert.equal(pause1Done, false);
  openRelease.resolve();
  await p1;
  openMock.mock.restore();
  assert.equal(adoptedMap(readPrefs(f))?.telegram, undefined);
  assert.deepEqual(lockArtifacts(f.ownerRoot), []);

  conn.start();
  await conn.preparation();
  await until(() => adoptedMap(readPrefs(f))?.telegram === true && hasPref(f, e => e.channel === 'shared' && e.workspace === 'alpha' && e.model === 'tg-model'));

  const cleanupGate = gateLockReleaseRename(t, lockPath);
  const gen2Row: ServerPrefRow = { ...alphaServerRow, model: 'gen2-m2' };
  remoteRows = [gen2Row];
  ctrl.pushPrefs([gen2Row]);
  await cleanupGate.entered;
  let pause2Done = false;
  const p2 = conn.pause().then(() => { pause2Done = true; });
  conn.start();
  for (let i = 0; i < 4; i += 1) await setImmediate();
  assert.equal(pause2Done, false);
  cleanupGate.release();
  await p2;
  cleanupGate.restore();
  assert.equal(pause2Done, true);
  await until(() => Boolean(conn.inboxScope()) && conn.status().bindingState === 'confirmed');
  const gen3Row: ServerPrefRow = { ...alphaServerRow, model: 'gen3-m3' };
  remoteRows = [gen3Row];
  ctrl.pushPrefs([gen3Row]);
  await until(() => hasPref(f, e => e.channel === 'shared' && e.workspace === 'alpha' && e.model === 'gen3-m3'));

  await conn.pause();
  assert.deepEqual(lockArtifacts(f.ownerRoot), []);
  await Promise.all([conn.close(), conn.close()]);
  assert.deepEqual(lockArtifacts(f.ownerRoot), []);
  await fs.promises.rm(f.ownerRoot, { recursive: true });
  assert.equal(fs.existsSync(f.ownerRoot), false);
});

async function openTelegramRuntimeOnFixture(
  f: Awaited<ReturnType<typeof createTelegramFixture>>,
  opts: { getPrefs: () => ServerPrefRow[]; onReady?: (control: SyntheticTransportControl) => void },
) {
  const owner = getCurrentDbClientSnapshot()!;
  const credentials = await createPreparedLinuxCredentialStore({
    userDataDir: f.profile, keyPromise: Promise.resolve(randomBytes(16)),
  });
  const session = createSessionControlAdmission(
    f.lease, () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(), onAppSessionInvalidated,
  )!;
  f.t.after(() => session.dispose());
  const accountFingerprint = dataOwnerStorageKey('fixture');
  const settingsFile = path.join(f.ownerRoot, OFFICIAL_SETTINGS_FILE);
  writeJson(settingsFile, { version: 2, accounts: { [accountFingerprint]: { telegram: { enabled: true } } }, workspaces: {} });
  const unused = (): never => assert.fail('Unexpected external operation');
  const eventHub = createEventHub();
  const runtime = await createHostTelegramRuntime({
    profileDir: f.profile, ownerId: 'fixture', ownerRoot: f.ownerRoot, owner, credentials,
    maker: { listAvailableAgents: () => ['codex'], getSession: () => undefined },
    input: {
      profileHoldGeneration: f.profileHoldGeneration, profileHoldReason: () => null,
      canSettleTurnControls: () => true, isTurnRunning: () => false, hasPendingQueuedWork: () => false,
    },
    isCurrent: f.current, assertWritable: f.assertWritable,
    selection: { imSessionControl: {
      registerSwitchedSessionVendorOptionsResolver: () => () => {}, readPendingAgentSwitchRoute: () => undefined,
    } },
    autoReview: { oneShot: {} }, listProviders: async () => [], listPluginEngineViews: () => [],
    publish: eventHub.publish, fetch: unused, createMessage: unused, sessionCreated: unused,
    official: {
      admission: session.current(), isCurrent: f.current, accountFingerprint,
      getTelegramUrl: () => 'wss://synthetic.invalid/telegram', getFeishuUrl: () => '', getDiscordUrl: () => '',
      getAuthToken: async () => 'synthetic-token', refreshAuthToken: async () => false,
      deviceInfo: () => ({ deviceId: 'synthetic-device', deviceName: 'Synthetic Device' }),
      readHiddenProjects: () => [], createDraft: unused, isBusyForArchive: () => false, touchUserSendInDb: unused,
      createTransport: createSyntheticTransport(f.frames, { getPrefs: opts.getPrefs, onReady: opts.onReady }),
    },
  } as unknown as Parameters<typeof createHostTelegramRuntime>[0]);
  f.t.after(async () => {
    f.hold(false);
    await runtime.close();
  });
  return { runtime, session };
}

test('telegram-runtime-stopIngress-pause-resume-and-close-drain-official-locks', async t => {
  const f = await createTelegramFixture(t);
  seedPair(f);
  const lockPath = `${f.prefsFile}.lock`;
  let ctrl!: SyntheticTransportControl;
  let remoteRows: ServerPrefRow[] = [alphaServerRow];
  const { runtime, session } = await openTelegramRuntimeOnFixture(f, {
    getPrefs: () => remoteRows, onReady: c => { ctrl = c; },
  });

  const firstGate = gateLockReleaseRename(t, lockPath);
  await runtime.start();
  await until(() => Boolean(runtime.officialInboxScope()) && runtime.officialStatus()?.bindingState === 'confirmed');
  await firstGate.entered;
  runtime.stopIngress();
  assert.equal(runtime.captureOfficialConnection(session.current()), null);
  let pausedDone = false;
  const paused = runtime.pause().then(() => { pausedDone = true; });
  for (let i = 0; i < 4; i += 1) await setImmediate();
  assert.equal(pausedDone, false);
  firstGate.release();
  await paused;
  firstGate.restore();
  assert.equal(pausedDone, true);
  assert.deepEqual(lockArtifacts(f.ownerRoot), []);

  await runtime.start();
  await until(() => Boolean(runtime.officialInboxScope()) && runtime.officialStatus()?.bindingState === 'confirmed');
  await until(() => adoptedMap(readPrefs(f))?.telegram === true);

  const secondGate = gateLockReleaseRename(t, lockPath);
  const nextRow: ServerPrefRow = { ...alphaServerRow, model: 'runtime-gen2-m2' };
  remoteRows = [nextRow];
  ctrl.pushPrefs([nextRow]);
  await secondGate.entered;
  let close1Done = false;
  let close2Done = false;
  let postClosePauseDone = false;
  const c1 = runtime.close();
  const c2 = runtime.close();
  const p3 = runtime.pause();
  assert.equal(c1, c2);
  const c1Tracked = c1.then(() => { close1Done = true; });
  const c2Tracked = c2.then(() => { close2Done = true; });
  const p3Tracked = p3.then(() => { postClosePauseDone = true; });
  for (let i = 0; i < 4; i += 1) await setImmediate();
  assert.deepEqual([close1Done, close2Done, postClosePauseDone], [false, false, false]);
  secondGate.release();
  await Promise.all([c1Tracked, c2Tracked, p3Tracked]);
  secondGate.restore();
  assert.deepEqual([close1Done, close2Done, postClosePauseDone], [true, true, true]);
  assert.deepEqual(lockArtifacts(f.ownerRoot), []);
  await fs.promises.rm(f.ownerRoot, { recursive: true });
  assert.equal(fs.existsSync(f.ownerRoot), false);
});

test('telegram-runtime-already-paused-close-and-repeated-close-drain-cleanly', async t => {
  const f = await createTelegramFixture(t);
  seedPair(f);
  const lockPath = `${f.prefsFile}.lock`;
  const { runtime } = await openTelegramRuntimeOnFixture(f, { getPrefs: () => [alphaServerRow] });

  const gate = gateLockReleaseRename(t, lockPath);
  await runtime.start();
  await until(() => Boolean(runtime.officialInboxScope()) && runtime.officialStatus()?.bindingState === 'confirmed');
  await gate.entered;
  const pausePromise = runtime.pause();
  let closeWhilePausedDone = false;
  const c1 = runtime.close();
  const c2 = runtime.close();
  assert.equal(c1, c2);
  const cTracked = c1.then(() => { closeWhilePausedDone = true; });
  for (let i = 0; i < 4; i += 1) await setImmediate();
  assert.equal(closeWhilePausedDone, false);
  gate.release();
  await Promise.all([pausePromise, cTracked, c2]);
  gate.restore();
  assert.equal(closeWhilePausedDone, true);
  assert.equal(runtime.officialInboxScope(), null);
  assert.deepEqual(lockArtifacts(f.ownerRoot), []);
  await runtime.close();
  await fs.promises.rm(f.ownerRoot, { recursive: true });
  assert.equal(fs.existsSync(f.ownerRoot), false);
});
