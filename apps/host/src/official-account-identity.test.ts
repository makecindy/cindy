import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createHookBindingStore } from '../../desktop/src/main/hook-control/bindings.js';
import { officialAccountFingerprint } from '../../desktop/src/main/hook-control/accountFingerprint.js';
import {
  createHookRequestLedger, HOOK_REQUEST_LEDGER_LIMITS, type HookTerminalRecord,
} from '../../desktop/src/main/hook-control/requestLedger.js';
import { createSlackHookStore } from '../../desktop/src/main/hook-control/store.js';
import { hasOfficialCompanionAssignmentOnDisk } from './agent/companionImCleanupCore.js';
import { knownHostPackageRegion, type HostRegion } from './auth/region-policy.js';
import { adoptPreviousOfficialAccount, OFFICIAL_IDENTITY_FILE, resolveHostOfficialAccount } from './official-account-identity.js';
import { HOST_PREVIEW_OFFICIAL_SETTINGS_FILE, prepareOfficialSettingsFile } from './official-settings-file.js';

const OWNER = 'fixture-official-owner';
const log = { info() {}, warn() {} };
const { accountFingerprint: to, previousAccountFingerprint } = resolveHostOfficialAccount(OWNER, true, 'cn')!;
const from = previousAccountFingerprint!;
const lane = (fingerprint: string, provider = 'telegram') => `slack:${fingerprint}:${provider}`;
const FILES = ['slack-hook.json', 'hook-bindings.json', 'hook-request-ledger.json', OFFICIAL_IDENTITY_FILE] as const;

function ownerRoot(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-official-identity-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const settingsOf = (root: string, fingerprint: string) => createSlackHookStore({
  filePath: path.join(root, 'slack-hook.json'), defaultUrl: () => '', getAccountFingerprint: () => fingerprint, log,
});
const conversationsOf = (root: string) => createHookBindingStore({ filePath: path.join(root, 'hook-bindings.json'), log });
const requestsOf = (root: string) => createHookRequestLedger({ filePath: path.join(root, 'hook-request-ledger.json'), log });
const readJson = (root: string, file: string) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
const writeJson = (root: string, file: string, value: unknown) => fs.writeFileSync(path.join(root, file), JSON.stringify(value));
const snapshot = (root: string) => FILES.map(file => {
  const target = path.join(root, file);
  return fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
});
const adopt = (root: string, assertCurrent = () => {}) =>
  adoptPreviousOfficialAccount({ ownerRoot: root, settingsFile: path.join(root, 'slack-hook.json'), from, to, assertCurrent });

const finished = (
  fingerprint: string, requestId: string, delivery: 'sent' | 'pending' = 'sent', completedAt = Date.now(),
): HookTerminalRecord => ({
  connectionId: lane(fingerprint), requestId, delivery, completedAt,
  ack: { requestId, result: 'accepted', reason: null, sessionId: `task-${requestId}`, queuePosition: null },
  turnEnd: {
    requestId, externalKey: 'telegram:dm:9:g0', sessionId: `task-${requestId}`, status: 'ok',
    finalText: `reply ${requestId}`, errorMessage: null, usage: { durationMs: null },
  },
});

function seedPreviousHost(root: string) {
  settingsOf(root, from).setProviderEnabled('telegram', true);
  settingsOf(root, from).setCompanionBotId('feishu', 'fixture-companion');
  writeJson(root, 'hook-bindings.json', {
    [lane(from)]: {
      'telegram:dm:1:g0': { sessionId: 'host-only', updatedAt: 100 },
      'telegram:dm:2:g0': { sessionId: 'host-newer', updatedAt: 300 },
      'telegram:dm:3:g0': { sessionId: 'host-older', updatedAt: 100 },
    },
    [lane(to)]: {
      'telegram:dm:2:g0': { sessionId: 'desktop-older', updatedAt: 200 },
      'telegram:dm:3:g0': { sessionId: 'desktop-newer', updatedAt: 200 },
      'telegram:dm:4:g0': { sessionId: 'desktop-only', updatedAt: 200 },
    },
    [lane(from, 'feishu')]: { 'feishu:dm:app:1:g0': { sessionId: 'host-feishu', updatedAt: 100 } },
  });
  const ledger = requestsOf(root);
  for (const record of [
    finished(from, 'host-only'), finished(from, 'host-pending', 'pending'), finished(from, 'both', 'sent'),
    finished(to, 'both', 'pending'), finished(to, 'desktop-only'),
  ]) assert.equal(ledger.set(record), true);
}

function assertAdopted(root: string) {
  const conversations = conversationsOf(root);
  assert.deepEqual(['1', '2', '3', '4'].map(id => conversations.get(lane(to), `telegram:dm:${id}:g0`)),
    ['host-only', 'host-newer', 'desktop-newer', 'desktop-only']);
  assert.equal(conversations.get(lane(to, 'feishu'), 'feishu:dm:app:1:g0'), 'host-feishu');
  const requests = requestsOf(root);
  assert.deepEqual(['host-only', 'host-pending', 'both', 'desktop-only'].map(id => requests.get(lane(to), id)?.delivery),
    ['sent', 'pending', 'sent', 'sent']);
  assert.equal(settingsOf(root, to).get().telegramEnabled, true);
}

test('the account fingerprint keeps its published value for both editions', () => {
  assert.equal(officialAccountFingerprint('cn', OWNER), '_oPLeQ-q_rv3Y9BCvPgbbG');
  assert.equal(officialAccountFingerprint('global', OWNER), 'TmVvyr5T93kn5g1fStvJLF');
});

for (const [region, other] of [['cn', 'global'], ['global', 'cn']] as const) {
  test(`the ${region} Host reads the settings the ${region} Desktop saved, and not the ${other} account`, t => {
    const root = ownerRoot(t);
    settingsOf(root, officialAccountFingerprint(region, OWNER)).setProviderEnabled('telegram', true);
    const enabled = (value: HostRegion) =>
      settingsOf(root, resolveHostOfficialAccount(OWNER, true, value)!.accountFingerprint).get().telegramEnabled;
    assert.equal(enabled(region), true);
    assert.equal(enabled(other), false);
  });
}

test('an unknown package region leaves official IM unavailable instead of guessing', () => {
  assert.equal(knownHostPackageRegion('', null), null);
  assert.equal(knownHostPackageRegion('cn', null), 'cn');
  assert.equal(knownHostPackageRegion('', 'global'), 'global');
  assert.throws(() => knownHostPackageRegion('cn', 'global'), /HOST_REGION_MISMATCH/);
  assert.equal(resolveHostOfficialAccount(OWNER, true, null), null);
  assert.deepEqual(resolveHostOfficialAccount(OWNER, false, null), { accountFingerprint: from },
    'a Host that does not hold the profile keeps its own records and adopts nothing');
});

test('previous Host records join the Desktop account, keep the originals and stay readable by Desktop', t => {
  const root = ownerRoot(t);
  seedPreviousHost(root);
  const original = readJson(root, 'hook-bindings.json');
  assert.deepEqual(adopt(root), { settings: true, conversations: 3, requests: 3 });
  assertAdopted(root);
  assert.equal(settingsOf(root, from).get().telegramEnabled, true);
  assert.deepEqual(readJson(root, 'hook-bindings.json')[lane(from)], original[lane(from)]);
  assert.equal(requestsOf(root).get(lane(from), 'host-pending')?.delivery, 'pending');

  const published = snapshot(root);
  assert.deepEqual(adopt(root), { settings: false, conversations: 0, requests: 0 });
  assert.deepEqual(snapshot(root), published);
});

test('settings already saved by Desktop win over the previous Host settings', t => {
  const root = ownerRoot(t);
  settingsOf(root, from).setProviderEnabled('telegram', true);
  settingsOf(root, to).setProviderEnabled('discord', true);
  assert.equal(adopt(root).settings, false);
  const { telegramEnabled, discordEnabled } = settingsOf(root, to).get();
  assert.deepEqual({ telegramEnabled, discordEnabled }, { telegramEnabled: false, discordEnabled: true });
});

test('settings a Host saved before it held the profile are adopted only when Desktop has none for the account', async t => {
  for (const desktopHasAccount of [false, true]) {
    const root = ownerRoot(t);
    settingsOf(root, from).setProviderEnabled('telegram', true);
    fs.renameSync(path.join(root, 'slack-hook.json'), path.join(root, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE));
    settingsOf(root, desktopHasAccount ? to : 'another-account').setProviderEnabled('discord', true);
    settingsOf(root, to).setWorkspaces({ alpha: root });
    const desktop = readJson(root, 'slack-hook.json');
    if (!desktopHasAccount) delete desktop.accounts[to];
    writeJson(root, 'slack-hook.json', desktop);
    await prepareOfficialSettingsFile(root, { assertCurrent() {} }, log);
    assert.equal(adopt(root).settings, !desktopHasAccount);
    const { telegramEnabled, workspaces } = settingsOf(root, to).get();
    assert.deepEqual({ telegramEnabled, workspaces }, { telegramEnabled: !desktopHasAccount, workspaces: { alpha: root } });
    assert.equal(adopt(root).settings, false);
  }
});

test('unclaimed Desktop settings from an older version win over the previous Host settings', t => {
  const root = ownerRoot(t);
  settingsOf(root, from).setProviderEnabled('discord', true);
  const settings = readJson(root, 'slack-hook.json');
  writeJson(root, 'slack-hook.json', { ...settings, legacyAccount: { slack: { enabled: true, bindingsCache: [] } } });
  assert.equal(adopt(root).settings, false);
  const { enabled, discordEnabled } = settingsOf(root, to).get();
  assert.deepEqual({ enabled, discordEnabled }, { enabled: true, discordEnabled: false });
});

test('a conversation reset after adoption stays reset, while records written by an older Host later are adopted', t => {
  const root = ownerRoot(t);
  seedPreviousHost(root);
  adopt(root);
  conversationsOf(root).remove(lane(to), 'telegram:dm:1:g0');
  assert.equal(adopt(root).conversations, 0);
  assert.equal(conversationsOf(root).get(lane(to), 'telegram:dm:1:g0'), null);

  conversationsOf(root).set(lane(from), 'telegram:dm:3:g0', 'older-host-later');
  assert.equal(requestsOf(root).set(finished(from, 'older-host-later', 'sent', Date.now() + 1_000)), true);
  assert.deepEqual(adopt(root), { settings: false, conversations: 1, requests: 1 });
  assert.equal(conversationsOf(root).get(lane(to), 'telegram:dm:3:g0'), 'older-host-later');
  assert.equal(requestsOf(root).get(lane(to), 'older-host-later')?.delivery, 'sent');
});

test('losing the profile at any step stops the writes, and the next start finishes the same result', t => {
  const complete = ownerRoot(t);
  seedPreviousHost(complete);
  const seeded = snapshot(complete);
  let steps = 0;
  adopt(complete, () => { steps += 1; });
  assert.ok(steps > 8, `expected a check around every read and publish, saw ${steps}`);
  for (let lostAt = 1; lostAt <= steps; lostAt += 1) {
    const root = ownerRoot(t);
    seeded.forEach((contents, index) => { if (contents !== null) fs.writeFileSync(path.join(root, FILES[index]), contents); });
    let step = 0;
    let atLoss: ReturnType<typeof snapshot> | undefined;
    assert.throws(() => adopt(root, () => {
      if (++step < lostAt) return;
      atLoss ??= snapshot(root);
      throw new Error('profile lost');
    }), /profile lost/);
    assert.deepEqual(snapshot(root), atLoss, `no write after losing the profile at step ${lostAt}`);
    assert.deepEqual(fs.readdirSync(root).filter(name => !(FILES as readonly string[]).includes(name)), []);
    adopt(root);
    assert.deepEqual(snapshot(root), snapshot(complete), `resuming after step ${lostAt}`);
  }
});

test('the request ledger keeps every record under the current account and drops only the oldest old copies that do not fit', t => {
  const { entries: limit } = HOOK_REQUEST_LEDGER_LIMITS;
  const now = Date.now();
  for (const [records, kept] of [[limit / 2, limit / 2], [limit / 2 + 1, limit / 2 - 1], [limit, 0]] as const) {
    const root = ownerRoot(t);
    writeJson(root, 'hook-request-ledger.json', {
      version: 1, entries: Array.from({ length: records }, (_, index) => finished(from, `r${index}`, 'sent', now + index)),
    });
    assert.equal(adopt(root).requests, records);
    const entries: HookTerminalRecord[] = readJson(root, 'hook-request-ledger.json').entries;
    const idsOf = (fingerprint: string) => entries.filter(entry => entry.connectionId === lane(fingerprint)).map(entry => entry.requestId);
    assert.equal(new Set(idsOf(to)).size, records);
    assert.deepEqual(idsOf(from), Array.from({ length: kept }, (_, index) => `r${records - kept + index}`));
  }
});

test('a merged request ledger over the limit is cut to the limit even when only pending records remain', t => {
  const { entries: limit } = HOOK_REQUEST_LEDGER_LIMITS;
  const root = ownerRoot(t);
  const now = Date.now();
  writeJson(root, 'hook-request-ledger.json', {
    version: 1, entries: [
      ...Array.from({ length: 3 }, (_, index) => finished(from, `old${index}`, 'sent', now + index)),
      ...Array.from({ length: limit + 100 }, (_, index) => finished(to, `current${index}`, 'pending', now + index)),
    ],
  });
  adopt(root);
  const entries: HookTerminalRecord[] = readJson(root, 'hook-request-ledger.json').entries;
  assert.equal(entries.length, limit);
  assert.deepEqual(entries.filter(entry => entry.connectionId === lane(from)), []);
  assert.equal(entries.some(entry => entry.requestId === `current${limit + 99}`), true, 'the newest record survives');
  assert.equal(entries.some(entry => entry.requestId === 'current0'), false, 'the oldest record is the one that goes');
});

test('records the request ledger itself would discard neither count against the limit nor push out valid sent records', t => {
  const { entries: limit } = HOOK_REQUEST_LEDGER_LIMITS;
  const root = ownerRoot(t);
  const now = Date.now();
  const damaged = (index: number) => ({ ...finished(to, `damaged${index}`, 'sent', now + 1_000 + index), ack: null });
  writeJson(root, 'hook-request-ledger.json', {
    version: 1, entries: [
      finished(from, 'valid-old', 'sent', now),
      ...Array.from({ length: limit }, (_, index) => damaged(index)),
    ],
  });
  assert.equal(adopt(root).requests, 1);
  const ledger = requestsOf(root);
  assert.equal(ledger.get(lane(to), 'valid-old')?.delivery, 'sent');
  const entries: HookTerminalRecord[] = readJson(root, 'hook-request-ledger.json').entries;
  assert.equal(entries.some(entry => entry.requestId.startsWith('damaged')), false);
});

test('damaged or absent record files are left alone', t => {
  const root = ownerRoot(t);
  assert.deepEqual(adopt(root), { settings: false, conversations: 0, requests: 0 });
  assert.deepEqual(fs.readdirSync(root), []);
  for (const file of FILES) fs.writeFileSync(path.join(root, file), '{');
  const damaged = snapshot(root);
  assert.deepEqual(adopt(root), { settings: false, conversations: 0, requests: 0 });
  assert.deepEqual(snapshot(root), damaged);
});

test('the on-disk companion check follows the account in use', t => {
  process.env.CINDY_HOST_REGION = 'cn';
  t.after(() => { delete process.env.CINDY_HOST_REGION; });
  const root = ownerRoot(t);
  const assigned = () => hasOfficialCompanionAssignmentOnDisk(root, OWNER, 'fixture-companion');
  settingsOf(root, from).setCompanionBotId('feishu', 'fixture-companion');
  assert.equal(assigned(), true);
  adopt(root);
  settingsOf(root, to).setCompanionBotId('feishu', null);
  assert.equal(assigned(), false, 'the retained old copy must not keep a removed companion assigned');
  delete process.env.CINDY_HOST_REGION;
  assert.equal(assigned(), true, 'an unknown region cannot prove the companion is unassigned');
});
