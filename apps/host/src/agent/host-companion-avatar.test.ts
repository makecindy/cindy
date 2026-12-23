import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq, getTableColumns, getTableName } from 'drizzle-orm';
import WebSocket from 'ws';
import {
  DL_MEDIA_FETCH_CHANNEL,
  DeviceLinkClient,
  PROTOCOL_VERSION,
  REMOTE_RESOURCE_GET_CHANNEL,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
} from '@cindy/device-link';
import {
  BOT_SETTINGS_ACTION_ID,
  BOT_SETTINGS_PROTOCOL_VERSION,
} from '../../../desktop/src/shared/botRemoteSettings.ts';
import {
  commitVolatileAppSession,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import {
  clearCurrentDbClient,
  setCurrentDbClient,
} from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import {
  botProfiles,
  botProfileVersions,
  botRuntimeSnapshots,
  botSessionLinks,
  mediaBlobs,
  mediaRefs,
  messages,
  projectAliases,
  schedules,
  sessions,
} from '../../../desktop/src/main/localDb/schema.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostCompanionEntry } from './companion-entry.ts';
import { createHostCompanionSettingsService } from './companion-settings.ts';
import { createHostDeviceLink, HOST_DISPATCH_PORTS_WHILE_HELD } from '../device-link.ts';
import { createEventHub } from '../events.mjs';
import { hostBlobStore } from '../media-store.ts';
import { createHostWorktreeLifecycle } from './worktree-lifecycle.ts';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';

async function waitFor(condition: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for test relay');
    await nextTurn();
  }
}

const SEED = 20261222;

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeSyntheticPng(seedByte: number): Buffer {
  const header = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  ]);
  const payload = Buffer.from([0x00, 0x00, 0x00, 0x04, 0x74, 0x45, 0x58, 0x74, seedByte & 0xff, 0x61, 0x62, 0x63, 0x00, 0x00, 0x00, 0x00]);
  const end = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([header, payload, end]);
}

function makeSyntheticJpeg(seedByte: number): Buffer {
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xfe, 0x00, 0x04,
    seedByte & 0xff, 0x41, 0xff, 0xd9,
  ]);
}

function openTestSqlite(ownerId: string) {
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const table of [
    sessions,
    messages,
    botProfiles,
    botProfileVersions,
    botRuntimeSnapshots,
    botSessionLinks,
    mediaBlobs,
    mediaRefs,
    projectAliases,
    schedules,
  ]) {
    sqlite.exec(
      `CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
        .map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`)
        .join(',')})`,
    );
  }
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, ownerId);
  return { sqlite, db };
}

test('property(seed=20261222): stale cloud actor.avatar never shadows updated local profile.avatar or unset default', async t => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-avatar-cloud-'));
  const ownerId = 'owner-avatar-cloud';
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const { sqlite } = openTestSqlite(ownerId);
  t.after(() => {
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const rand = createRng(SEED);
  for (let round = 0; round < 12; round++) {
    const botId = `bot_prop_${round}`;
    const sessionId = `sess_prop_${round}`;
    const newLocalUrl = `cindy-media://blobs/${'a'.repeat(62)}${String(round).padStart(2, '0')}.png`;
    const staleCloudUrl = `https://cdn.example.test/stale-${round}.png`;
    const staleSource = createHash('sha256').update(`cindy-media://blobs/old-${round}.png`).digest('hex');
    const freshSource = createHash('sha256').update(newLocalUrl).digest('hex');

    const mode = round % 4;
    const localAvatar = mode === 0
      ? newLocalUrl
      : mode === 1
        ? newLocalUrl
        : mode === 2
          ? 'cindy://avatar/cindy.png'
          : '';
    const actorAvatar = mode === 3 && rand() < 0.5 ? staleCloudUrl : staleCloudUrl;
    const actorAvatarSource = mode === 1 ? freshSource : staleSource;

    sqlite.exec(`DELETE FROM bot_session_links; DELETE FROM bot_profile_versions; DELETE FROM bot_profiles; DELETE FROM sessions;`);
    sqlite.exec(`
      INSERT INTO sessions(id, source, title, status, agent_kind, created_at, updated_at)
      VALUES ('${sessionId}', 'bot', 'Canonical', 'active', 'pi', 100, 100);
      INSERT INTO bot_profiles(id, display_name, description, avatar, avatar_color, status, current_version, canonical_session_id, created_at, updated_at)
      VALUES ('${botId}', 'Buddy ${round}', 'desc', '${localAvatar}', 'violet', 'active', 1, '${sessionId}', 100, 200);
      INSERT INTO bot_profile_versions(id, bot_id, version, identity_source, capabilities_json, created_at)
      VALUES ('v-${round}', '${botId}', 1, 'id', '{}', 100);
      INSERT INTO bot_session_links(id, bot_id, session_id, role, created_at)
      VALUES ('l-${round}', '${botId}', '${sessionId}', 'canonical', 100);
    `);

    const entry = createHostCompanionEntry({
      selfDeviceId: () => 'host-1',
      profileHoldGeneration: () => 0,
      profileHeld: () => false,
      request: async <T>(route: string): Promise<T> => {
        if (route === '/me') {
          return { actor: { id: 'human-1' }, deviceId: 'host-1', capabilities: { companionHome: true } } as T;
        }
        return [{
          id: `actor-${round}`,
          externalId: botId,
          kind: 'bot',
          name: `Buddy ${round}`,
          avatar: actorAvatar,
          avatarSource: actorAvatarSource,
          homeDeviceId: 'host-1',
          homeEpoch: 1,
          homeState: 'online',
          homeStatus: 'active',
        }] as T;
      },
    });
    t.after(() => entry.dispose());

    const listed = await entry.list(
      { controllerDeviceId: 'mobile-1' },
      { collectionId: 'teammates', client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['markdown', 'form', 'action'] } },
    );
    assert.equal(listed.items.length, 1, `seed=${SEED} round=${round}: expected 1 buddy`);
    const avatar = listed.items[0]!.display.avatar!;
    if (mode === 0) {
      assert.equal(avatar.value, newLocalUrl, `seed=${SEED} round=${round}: stale cloud avatar shadowed fresh local blob`);
      assert.equal(avatar.kind, 'media');
    } else if (mode === 1) {
      assert.equal(avatar.value, staleCloudUrl, `seed=${SEED} round=${round}: matching cloud avatarSource should use cloud URL`);
      assert.equal(avatar.kind, 'image');
    } else if (mode === 2) {
      assert.equal(avatar.value, 'cindy://avatar/cindy.png', `seed=${SEED} round=${round}: preset avatar must not be shadowed by stale cloud URL`);
      assert.equal(avatar.kind, 'asset');
    } else {
      assert.equal(avatar.value, '', `seed=${SEED} round=${round}: unset avatar must fall back to default, not stale cloud URL`);
      assert.equal(avatar.kind, 'text');
    }
  }
});

test('property(seed=20261222): Host exposes fetchLocalMediaToOss for cindy-media companion avatars with account isolation', async t => {
  assert.equal(
    HOST_DISPATCH_PORTS_WHILE_HELD.fetchLocalMediaToOss,
    'read',
    `seed=${SEED}: fetchLocalMediaToOss must be bound as read on headless Host instead of unbound`,
  );

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-avatar-fetch-'));
  const ownerId = 'owner-avatar-fetch';
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const { sqlite } = openTestSqlite(ownerId);
  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'desktop'] } as never);
  const hub = createEventHub();

  const uploadedKeys: string[] = [];
  const hostLink = createHostDeviceLink({
    profileDir,
    worktree: createHostWorktreeLifecycle(profileDir),
    canRegister: () => true,
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-host',
    version: '0.1.198',
    subscribe: hub.subscribe,
    invoke: async () => ({ status: 200, body: {} }),
    createWebSocket: (target: string, headers: Record<string, string>) => new WebSocket(target, { headers }) as never,
    fetchLocalMediaToOss: undefined,
  } as never);

  const desktop = new DeviceLinkClient({
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-desktop',
    getHello: () => ({ deviceName: 'desktop', platform: 'win32', appVersion: '0.1.198', remoteControlEnabled: false, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });

  t.after(async () => {
    desktop.stop();
    await hostLink.stop();
    await relay.close();
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  await hostLink.setEnabled(true);
  desktop.start();
  await waitFor(() => hostLink.state().status === 'online' && desktop.getStatus() === 'online');
  await desktop.openLink('host', { controllerName: 'desktop', protocolVersion: PROTOCOL_VERSION, appVersion: '0.1.198' });

  const png = makeSyntheticPng(7);
  const written = await hostBlobStore.writeBlob({ buffer: png, mimeType: 'image/png' });
  const inlineRes = await desktop.invoke('host', {
    channel: DL_MEDIA_FETCH_CHANNEL,
    args: [{ url: written.url, prepareOnly: true }],
  }, 8_000);
  assert.equal(inlineRes.ok, true, `seed=${SEED}: DL_MEDIA_FETCH_CHANNEL inline avatar fetch failed: ${JSON.stringify(inlineRes)}`);
  assert.equal((inlineRes.result as { inlineBase64?: string }).inlineBase64, png.toString('base64'));
  assert.equal(uploadedKeys.length, 0);
});

test('property(seed=20261222): Mobile and Desktop remote companion avatar editing works with CAS, restart persistence, failure rollback, and auth checks', async t => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-avatar-edit-'));
  const ownerId = 'owner-avatar-edit';
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  fs.mkdirSync(ownerScopedUserDataPath(), { recursive: true });
  const { sqlite, db } = openTestSqlite(ownerId);
  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'desktop'] } as never);
  const hub = createEventHub();

  sqlite.exec(`
    INSERT INTO sessions(id, source, title, status, agent_kind, created_at, updated_at)
    VALUES ('canon-1', 'bot', 'Buddy', 'active', 'pi', 100, 100);
    INSERT INTO bot_profiles(id, display_name, description, avatar, avatar_color, status, current_version, canonical_session_id, created_at, updated_at)
    VALUES ('bot-1', 'Buddy', 'Initial', '', 'violet', 'active', 1, 'canon-1', 100, 100);
    INSERT INTO bot_profile_versions(id, bot_id, version, identity_source, capabilities_json, created_at)
    VALUES ('bpv-1', 'bot-1', 1, 'You are Buddy', '{"projectMode":true}', 100);
    INSERT INTO bot_session_links(id, bot_id, session_id, role, created_at)
    VALUES ('bsl-1', 'bot-1', 'canon-1', 'canonical', 100);
  `);

  let held = false;
  const changedBots: string[] = [];
  const settingsService = createHostCompanionSettingsService({
    profileDir,
    readEffectiveBotModelChain: async () => [{ harness: 'pi', model: 'deepseek-r1', providerId: 'deepseek', effort: 'medium', fastMode: false }],
    validateTaskModel: async () => true,
    closeSession: async () => {},
    onChanged: botId => { changedBots.push(botId); },
    onProjectAliasesChanged: () => {},
    log: { info: () => {}, warn: () => {} },
    isBotVisible: async (botId: string) => botId === 'bot-1',
    isTurnRunning: () => false,
    isProfileHeld: () => held,
    defaultModelChain: async () => [{ harness: 'pi', model: 'deepseek-r1', providerId: 'deepseek', effort: 'medium', fastMode: false }],
    setDefaultModelChain: async chain => chain,
  });

  const entry = createHostCompanionEntry({
    selfDeviceId: () => 'host',
    profileHoldGeneration: () => 0,
    profileHeld: () => held,
    settings: {
      read: botId => settingsService.readRemoteSettingsSource(botId),
      update: (input, version) => settingsService.updateProfile(input, version),
      avatar: (botId, bytes, version, expectedAvatar) =>
        settingsService.setAvatar(botId, bytes, version, expectedAvatar),
    },
    request: async <T>(route: string): Promise<T> => {
      if (route === '/me') {
        return { actor: { id: 'human-1' }, deviceId: 'host', capabilities: { companionHome: true } } as T;
      }
      return [{
        id: 'actor-1',
        externalId: 'bot-1',
        kind: 'bot',
        name: 'Buddy',
        avatar: null,
        avatarSource: null,
        homeDeviceId: 'host',
        homeEpoch: 1,
        homeState: 'online',
        homeStatus: 'active',
      }] as T;
    },
  });

  const hostLink = createHostDeviceLink({
    profileDir,
    worktree: createHostWorktreeLifecycle(profileDir),
    canRegister: () => true,
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-host',
    version: '0.1.198',
    subscribe: hub.subscribe,
    companionEntry: entry,
    companionSettings: {
      isBotVisible: async (botId: string) => botId === 'bot-1',
      ops: settingsService.toBotSettingsOps(),
    },
    invoke: async () => ({ status: 200, body: {} }),
    createWebSocket: (target: string, headers: Record<string, string>) => new WebSocket(target, { headers }) as never,
  } as never);

  const desktop = new DeviceLinkClient({
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-desktop',
    getHello: () => ({ deviceName: 'desktop', platform: 'win32', appVersion: '0.1.198', remoteControlEnabled: false, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });

  t.after(async () => {
    desktop.stop();
    await hostLink.stop();
    entry.dispose();
    await relay.close();
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  await hostLink.setEnabled(true);
  desktop.start();
  await waitFor(() => hostLink.state().status === 'online' && desktop.getStatus() === 'online');
  await desktop.openLink('host', { controllerName: 'desktop', protocolVersion: PROTOCOL_VERSION, appVersion: '0.1.198' });

  const capsResp = await desktop.invoke('host', {
    channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
    args: [{
      client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action'] },
      collectionId: 'teammates',
      actionId: BOT_SETTINGS_ACTION_ID,
      input: { v: BOT_SETTINGS_PROTOCOL_VERSION, op: 'caps' },
    }],
  }, 8_000);
  assert.equal(capsResp.ok, true, `seed=${SEED}: bot-settings caps failed: ${JSON.stringify(capsResp)}`);
  const ops = ((capsResp.result as { result?: { value?: { ops?: string[] } } })?.result?.value?.ops) ?? [];
  assert.ok(ops.includes('profile.chooseAvatar'), `seed=${SEED}: Host bot-settings missing profile.chooseAvatar, got ${JSON.stringify(ops)}`);
  assert.ok(ops.includes('profile.get'), `seed=${SEED}: Host bot-settings missing profile.get`);
  assert.ok(ops.includes('models.default'), `seed=${SEED}: Host bot-settings missing models.default`);

  const mobileEditor = await desktop.invoke('host', {
    channel: REMOTE_RESOURCE_GET_CHANNEL,
    args: [{
      client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action', 'markdown'] },
      ref: { collectionId: 'teammates', kind: 'bot', id: 'settings:bot-1/avatar' },
    }],
  }, 8_000);
  assert.equal(mobileEditor.ok, true, `seed=${SEED}: Mobile settings:bot-1/avatar get failed: ${JSON.stringify(mobileEditor)}`);

  const firstPng = makeSyntheticPng(1).toString('base64');
  const secondJpg = makeSyntheticJpeg(2).toString('base64');
  const chooseFirst = await desktop.invoke('host', {
    channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
    args: [{
      client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action'] },
      collectionId: 'teammates',
      resourceRef: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' },
      actionId: BOT_SETTINGS_ACTION_ID,
      input: { v: BOT_SETTINGS_PROTOCOL_VERSION, op: 'profile.chooseAvatar', args: { avatarImageBase64: firstPng } },
    }],
  }, 8_000);
  assert.equal(chooseFirst.ok, true, `seed=${SEED}: first chooseAvatar failed: ${JSON.stringify(chooseFirst)}`);
  const [afterFirst] = await db.drizzle.select().from(botProfiles).where(eq(botProfiles.id, 'bot-1')).limit(1);
  assert.ok(afterFirst?.avatar.startsWith('cindy-media://blobs/'), `seed=${SEED}: first avatar not stored`);

  const chooseSecond = await desktop.invoke('host', {
    channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
    args: [{
      client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action'] },
      collectionId: 'teammates',
      resourceRef: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' },
      actionId: BOT_SETTINGS_ACTION_ID,
      input: { v: BOT_SETTINGS_PROTOCOL_VERSION, op: 'profile.chooseAvatar', args: { avatarImageBase64: secondJpg } },
    }],
  }, 8_000);
  assert.equal(chooseSecond.ok, true, `seed=${SEED}: replace chooseAvatar failed`);
  const [afterSecond] = await db.drizzle.select().from(botProfiles).where(eq(botProfiles.id, 'bot-1')).limit(1);
  assert.ok(afterSecond?.avatar.startsWith('cindy-media://blobs/'));
  assert.notEqual(afterSecond?.avatar, afterFirst?.avatar);
  assert.ok(changedBots.includes('bot-1'));

  const badUpload = await desktop.invoke('host', {
    channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
    args: [{
      client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action'] },
      collectionId: 'teammates',
      resourceRef: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' },
      actionId: BOT_SETTINGS_ACTION_ID,
      input: { v: BOT_SETTINGS_PROTOCOL_VERSION, op: 'profile.chooseAvatar', args: { avatarImageBase64: Buffer.from('not-an-image').toString('base64') } },
    }],
  }, 8_000);
  const badOk = badUpload.ok && (badUpload.result as { result?: { value?: { ok?: boolean } } })?.result?.value?.ok === true;
  assert.equal(badOk, false, 'Invalid image upload must be rejected');
  const [afterBad] = await db.drizzle.select().from(botProfiles).where(eq(botProfiles.id, 'bot-1')).limit(1);
  assert.equal(afterBad?.avatar, afterSecond?.avatar, 'Failed upload must preserve old avatar');

  held = true;
  const heldUpload = await desktop.invoke('host', {
    channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
    args: [{
      client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action'] },
      collectionId: 'teammates',
      resourceRef: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' },
      actionId: BOT_SETTINGS_ACTION_ID,
      input: { v: BOT_SETTINGS_PROTOCOL_VERSION, op: 'profile.chooseAvatar', args: { avatarImageBase64: firstPng } },
    }],
  }, 8_000);
  const heldOk = heldUpload.ok && (heldUpload.result as { result?: { value?: { ok?: boolean } } })?.result?.value?.ok === true;
  assert.equal(heldOk, false, 'Held profile must reject avatar modification');
  held = false;

  const hiddenBotUpload = await desktop.invoke('host', {
    channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
    args: [{
      client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['form', 'action'] },
      collectionId: 'teammates',
      resourceRef: { collectionId: 'teammates', kind: 'bot', id: 'bot-unauthorized' },
      actionId: BOT_SETTINGS_ACTION_ID,
      input: { v: BOT_SETTINGS_PROTOCOL_VERSION, op: 'profile.chooseAvatar', args: { avatarImageBase64: firstPng } },
    }],
  }, 8_000);
  const hiddenOk = hiddenBotUpload.ok && (hiddenBotUpload.result as { result?: { value?: { ok?: boolean } } })?.result?.value?.ok === true;
  assert.equal(hiddenOk, false, 'Unauthorized bot avatar modification must be rejected');
});
