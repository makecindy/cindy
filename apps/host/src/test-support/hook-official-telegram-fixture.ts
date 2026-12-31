import assert from 'node:assert/strict';
import path from 'node:path';
import type { TestContext } from 'node:test';
import {
  HOOK_FEATURE_PROVIDER_BEHAVIOR, HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS,
  HOOK_FEATURE_PROVIDER_TELEGRAM, HOOK_FEATURE_SESSION_NEW, HOOK_FEATURE_SESSION_PICKER,
  makeProviderBindState, makeProviderPrefsState, type HookMessage,
} from '@cindy/slack-hook-protocol';
import { getActiveDataOwnerPushStamp, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.ts';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.ts';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.ts';
import { createSessionControlAdmission } from '../assembly/wiring/services.ts';
import { OFFICIAL_SETTINGS_FILE } from '../official-settings-file.ts';
import { createHostOfficialTelegramConnection } from '../official-telegram-connection.ts';
import { createOfficialConnectionProjection } from '../telegram-runtime.ts';
import {
  adoptedMap, createHookStorageFixture, hasPref, makePref, readJson, runUnderLock, seedAdopted, until,
  waitThenTrigger, writeJson, type HookStorageFixture, type PrefRow, type PrefsDoc,
} from './hook-shared-prefs-fixture.ts';

export const OFFICIAL_FEATURES = [
  HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_BEHAVIOR, HOOK_FEATURE_PROVIDER_PREFS,
  HOOK_FEATURE_PROVIDER_TELEGRAM, HOOK_FEATURE_SESSION_PICKER, HOOK_FEATURE_SESSION_NEW,
];

export function waitTelegramClean(prefsFile: string, workspace: string, requireMigrated = false) {
  return until(() => {
    try {
      const parsed = readJson<PrefsDoc>(prefsFile);
      const ready = !requireMigrated || (parsed.migrated?.telegram === true && adoptedMap(parsed)?.telegram === true);
      return ready && parsed.entries.some(e => e.channel === 'telegram' && e.workspace === workspace && e.dirty === false);
    } catch { return false; }
  });
}

export type ServerPrefRow = Parameters<typeof makeProviderPrefsState>[0]['prefs'][number];
export type SyntheticTransportControl = { pushPrefs: (prefs: ServerPrefRow[], bindingId?: string) => void };

export function createSyntheticTransport(
  frames: HookMessage[],
  config: {
    getPrefs?: () => ServerPrefRow[];
    bindingId?: string;
    onReady?: (control: SyntheticTransportControl) => void;
  } = {},
) {
  const defaultBindingId = config.bindingId ?? 'tg-binding-1';
  return (opts: Parameters<NonNullable<Parameters<typeof createHostOfficialTelegramConnection>[0]['createTransport']>>[0]) => {
    const reply = (replyTo: string | null, prefs: ServerPrefRow[], bindingId = defaultBindingId) =>
      makeProviderPrefsState({ replyTo, provider: 'telegram', bindingId, scopeId: 'bot-1', bound: true, prefs });
    const send = (msg: HookMessage) => {
      frames.push(msg);
      if (msg.type === 'provider.prefs.get') queueMicrotask(() => opts.onMessage(reply(msg.payload.requestId, config.getPrefs?.() ?? []), send));
      else if (msg.type === 'provider.prefs.set') queueMicrotask(() => opts.onMessage(reply(msg.payload.requestId, [{
        workspace: msg.payload.workspace, model: msg.payload.model ?? null, effort: msg.payload.effort ?? null,
        agentKind: msg.payload.agentKind ?? null, permissionMode: msg.payload.permissionMode ?? null,
      }]), send));
      return true;
    };
    config.onReady?.({ pushPrefs: (prefs, bindingId) => opts.onMessage(reply(null, prefs, bindingId), send) });
    queueMicrotask(() => {
      opts.onWelcome?.({ serverName: 'synthetic-relay', features: OFFICIAL_FEATURES });
      opts.onStatus('connected', null);
      opts.onMessage(makeProviderBindState({
        provider: 'telegram', replyTo: null, state: 'confirmed', attemptId: null, bindingId: defaultBindingId,
        principalId: 'user-1', principalName: 'User One', scopeId: 'bot-1', scopeName: 'testbot',
        connectUrl: null, expiresAt: null, reason: null, remediationUrl: null, actions: ['revoke'],
      }), send);
    });
    return { send, dispose() {} };
  };
}

export const alphaServerRow: ServerPrefRow = {
  workspace: 'alpha', model: 'tg-model', effort: 'high', agentKind: 'codex', permissionMode: 'ask',
};

export async function startTelegramOnFixture(
  t: TestContext,
  f: HookStorageFixture & { frames: HookMessage[] },
  opts: {
    getPrefs?: () => ServerPrefRow[];
    bindingId?: string;
    workspaces?: Record<string, unknown>;
    retiredWorkspaces?: Record<string, string>;
    onReady?: (control: SyntheticTransportControl) => void;
    waitConfirmed?: boolean;
  } = {},
) {
  const accountFingerprint = dataOwnerStorageKey('fixture');
  const settingsFile = path.join(f.ownerRoot, OFFICIAL_SETTINGS_FILE);
  writeJson(settingsFile, {
    version: 2,
    accounts: { [accountFingerprint]: { telegram: { enabled: true } } },
    workspaces: opts.workspaces ?? {},
    ...(opts.retiredWorkspaces ? { retiredAliases: opts.retiredWorkspaces } : {}),
  });
  const conn = createHostOfficialTelegramConnection({
    ownerRoot: f.ownerRoot, settingsFile, admission: f.lease, accountFingerprint,
    isCurrent: f.current, assertWritable: f.assertWritable,
    getTelegramUrl: () => 'wss://synthetic.invalid/telegram', getFeishuUrl: () => '', getDiscordUrl: () => '',
    getAuthToken: async () => 'synthetic-token', refreshAuthToken: async () => false,
    deviceInfo: () => ({ deviceId: 'synthetic-device', deviceName: 'Synthetic Device' }),
    agents: ['codex'], listAgentModels: async () => [],
    createTransport: createSyntheticTransport(f.frames, {
      getPrefs: opts.getPrefs, bindingId: opts.bindingId, onReady: opts.onReady,
    }),
  });
  t.after(async () => {
    f.hold(false);
    await conn.close();
  });
  conn.start();
  await conn.preparation();
  if (opts.waitConfirmed !== false) {
    await until(() => Boolean(conn.inboxScope()) && conn.status().bindingState === 'confirmed');
  }
  return conn;
}

export async function createRealOfficialFixture(context: TestContext) {
  const base = await createHookStorageFixture(context);
  const session = createSessionControlAdmission(base.lease, getActiveDataOwnerPushStamp, onAppSessionInvalidated)!;
  base.t.after(session.dispose);
  const frames: HookMessage[] = [];
  writeJson(base.prefsFile, { version: 1, migrated: {}, entries: [makePref('shared', 'warmup', 'warmup-m')] });
  const accountFingerprint = dataOwnerStorageKey('fixture');
  const settingsFile = path.join(base.ownerRoot, OFFICIAL_SETTINGS_FILE);
  writeJson(settingsFile, { version: 2, accounts: { [accountFingerprint]: { telegram: { enabled: true } } }, workspaces: {} });
  const conn = createHostOfficialTelegramConnection({
    ownerRoot: base.ownerRoot, settingsFile, admission: base.lease, accountFingerprint, isCurrent: base.current, assertWritable: base.assertWritable,
    getTelegramUrl: () => 'wss://synthetic.invalid/telegram', getFeishuUrl: () => '', getDiscordUrl: () => '',
    getAuthToken: async () => 'synthetic-token', refreshAuthToken: async () => false,
    deviceInfo: () => ({ deviceId: 'synthetic-device', deviceName: 'Synthetic Device' }),
    agents: ['codex'], listAgentModels: async () => [], createTransport: createSyntheticTransport(frames),
  });
  base.t.after(async () => {
    base.hold(false);
    await conn.close();
  });
  conn.start();
  await conn.preparation();
  await until(() => Boolean(conn.inboxScope()) && conn.status().bindingState === 'confirmed');
  await until(() => frames.some(frame => frame.type === 'provider.prefs.set' && frame.payload.workspace === 'warmup'));
  await waitTelegramClean(base.prefsFile, 'warmup', true);
  await withCrossProcessLock(`${base.prefsFile}.lock`, { label: 'startup-quiesce', waitMs: 5000 }, async () => {});
  frames.length = 0;
  const projection = createOfficialConnectionProjection(Object.assign(conn, { async setProjectRemoved() {} }), base.profile, () => {
    if (!base.current()) throw new Error('[NOT_FOUND] Account changed');
  }, base.profileHoldGeneration);
  projection.start();
  base.t.after(() => projection.stop());
  return { ...base, frames, session, projection, conn };
}

export type RealOfficialFixture = Awaited<ReturnType<typeof createRealOfficialFixture>>;
export type ProjectedOfficial = NonNullable<ReturnType<RealOfficialFixture['projection']['connection']>>;

export async function openRealOfficial(t: TestContext, rows: PrefRow[] = []) {
  const f = await createRealOfficialFixture(t);
  seedAdopted(f, rows);
  return f;
}

export const settleSync = (projected: ProjectedOfficial) =>
  projected.syncSharedPrefs().then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }));

export async function assertRealSyncAborts(
  f: RealOfficialFixture, projected: ProjectedOfficial, workspace: string, model: string, label: string, trigger: () => void,
) {
  seedAdopted(f, [makePref('shared', workspace, model)]);
  f.frames.length = 0;
  const outcome = await runUnderLock(`${f.prefsFile}.lock`, label, () => settleSync(projected), { whileHeld: () => waitThenTrigger(trigger) });
  assert.equal(outcome.ok, false);
  assert.equal(hasPref(f, e => e.channel === 'telegram' && e.workspace === workspace), false);
  assert.equal(f.frames.filter(frame => frame.type === 'provider.prefs.set').length, 0);
}
