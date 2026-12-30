import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHostServer } from './server.mjs';
import { createHostTelegram } from './telegram.ts';
import { createHostDiscord } from './discord.ts';
import { createDiscordPlatformFixture } from './test-support/discord-platform.mjs';
import { until } from './test-support/hook-shared-prefs-fixture.ts';
import { createCredentialStore } from './credentials/store.mjs';
import { dataOwnerStorageKey } from '../../desktop/src/main/appSessionState.ts';
import { writeImChatSettings } from '../../desktop/src/main/im/shared/chatSettingsStore.ts';
import { writePersonalChannelChoice } from '../../desktop/src/main/im/shared/personalChannelStore.ts';
import { createOwnerScopedImSecretStore } from '../../desktop/src/main/im/ownerScopedSecretStore.ts';
import { createHostClient } from '../../desktop/src/main/host-delegation.ts';
import { createClientImControl } from '../../desktop/src/main/im/clientImControl.ts';
import { createIpcError } from '../../desktop/src/shared/ipc-errors.ts';

const ownerId = 'binding-fixture-owner';
const nativeHost = { token: 'fixture-local-bearer', instanceId: 'fixture-binding-host' };

async function fixture(t, provider, phase, fault, { savedState, legacyBackup, oldPair } = {}) {
  const retrying = savedState === 'retrying';
  const offline = savedState === 'offline';
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-im-binding-matrix-'));
  const credentials = await createCredentialStore({
    userDataDir: profileDir, platform: 'linux', keyPromise: Promise.resolve(Buffer.alloc(16, 21)),
  });
  const { secrets, revision } = createOwnerScopedImSecretStore({
    ...credentials, userDataDir: () => profileDir, ownerStorageKey: () => dataOwnerStorageKey(ownerId),
    isAvailable: () => true, readOnlyRecovery: true,
  });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const transportReady = { next: null };
  const keys = [provider + '-bot-token', provider + '-owner-user-id'];
  const pair = () => keys.map(key => secrets.read(key));
  const connectedPairs = [];
  let paused;
  let replacing = false;
  let held = false;
  let generation = 1;
  let owner = { dataOwnerId: ownerId, ownerGeneration: 1 };
  let storageFailure = false;
  const observedCommits = [];
  const pauseAt = async point => {
    if (!replacing || phase !== point) return false;
    entered.resolve();
    await release.promise;
    return fault === 'unauthorized';
  };
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (src, dest) => {
    if (provider === 'discord' && replacing && /_discord-(bot-token|owner-user-id)\.enc$/.test(String(dest))) {
      observedCommits.push(pair());
      if (storageFailure && (fault === 'storage' || observedCommits.length > 1)) {
        throw Object.assign(new Error('Fixture persistent rename failure'), { code: 'EIO' });
      }
    }
    if (provider === 'telegram' && storageFailure && String(dest).endsWith('_telegram-bot-binding.enc')) {
      storageFailure = false;
      throw Object.assign(new Error('Fixture failed atomic rename'), { code: 'EIO' });
    }
    return rename(src, dest);
  });
  const ports = {
    profileDir, ownerRoot: profileDir, ownerId, credentials, isCurrent: () => owner.dataOwnerId === ownerId,
    assertWritable() { if (held) throw createIpcError('PRECONDITION_FAILED', 'Fixture hold'); },
    attach(im) {
      const unregister = im.onStatusChange(status => {
        if (status.kind !== 'connected') return;
        const visible = pair();
        connectedPairs.push(visible);
        if (provider === 'discord') transportReady.next?.resolve();
        if (replacing && fault === 'after-commit-hold' && visible[0] === candidate.token && !paused) {
          queueMicrotask(() => {
            held = true;
            generation++;
            paused = transport.pause();
          });
        }
      });
      return { async drain() {}, unregister };
    },
  };

  let transport, saved, candidate, platform, recreateDiscord;
  const observedPolls = [];
  const activePolls = new Map();
  let peakPolls = 0;
  let oldHandshakes = 0;
  if (provider === 'telegram') {
    saved = { token: '123456:fixture_old', ownerUserId: '34567' };
    candidate = { token: '234567:fixture_candidate', ownerUserId: '45678' };
    transport = createHostTelegram({
      ...ports,
      async fetch(input, init) {
        const [, prefixed, method] = new URL(String(input)).pathname.split('/');
        const token = prefixed.slice(3);
        if (token === saved.token && method === 'getWebhookInfo') {
          oldHandshakes++;
          if (retrying && oldHandshakes === 1) {
            return Response.json({
              ok: false, error_code: 429, parameters: { retry_after: 1 },
            }, { status: 429 });
          }
        }
        if (method === 'getUpdates') return new Promise((resolve, reject) => {
          if (init.signal.aborted) return reject(init.signal.reason);
          observedPolls.push(token);
          activePolls.set(token, (activePolls.get(token) ?? 0) + 1);
          peakPolls = Math.max(peakPolls, [...activePolls.values()].reduce((a, b) => a + b, 0));
          transportReady.next?.resolve();
          init.signal.addEventListener('abort', async () => {
            const denied = token === saved.token && await pauseAt('drain');
            activePolls.set(token, activePolls.get(token) - 1);
            if (denied) resolve(Response.json({ ok: false, error_code: 401 }, { status: 401 }));
            else reject(init.signal.reason);
          }, { once: true });
        });
        if (token === candidate.token
          && await pauseAt(method === 'getWebhookInfo' ? 'webhook' : method === 'getMe' ? 'identity' : 'notice')) {
          return Response.json({ ok: false, error_code: 401 }, { status: 401 });
        }
        const result = method === 'getWebhookInfo' ? { url: '' } : method === 'getMe'
          ? { id: Number(token.split(':')[0]), username: 'fixtureBot', is_bot: true } : true;
        return Response.json({ ok: true, result });
      },
    });
  } else {
    candidate = { token: 'fixture.candidate.discord', ownerUserId: '444444444444444444' };
    platform = await createDiscordPlatformFixture({
      additionalToken: candidate.token,
      async beforeReady(token) {
        if (token === candidate.token && await pauseAt('gateway')) return 4004;
      },
    });
    saved = { token: platform.token, ownerUserId: platform.ownerUserId };
    recreateDiscord = () => createHostDiscord({
      ...ports,
      async makeRequest(url, init, original) {
        if (new Headers(init.headers).get('authorization') === 'Bot ' + candidate.token
          && new URL(url).pathname.endsWith('/gateway/bot') && await pauseAt('rest')) {
          return Response.json({ message: 'Fixture unauthorized' }, { status: 401 });
        }
        return platform.makeRequest(url, init, original);
      },
    });
    transport = recreateDiscord();
  }

  const server = createHostServer({
    ...nativeHost, readOwnerStamp: () => owner, isOwnerReady: () => true,
    profileHoldGeneration: () => generation, profileHold: () => held ? 'Fixture hold' : null,
    [provider + 'Control']: (input, scope) => transport.control(input, scope),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    replacing = held = false;
    release.resolve();
    owner = { dataOwnerId: ownerId, ownerGeneration: 20 };
    try { await transport.close(); }
    finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await platform?.close();
      fs.rmSync(profileDir, { recursive: true, force: true });
    }
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const control = createClientImControl(createHostClient({ ...nativeHost, baseUrl }), () => owner);
  const replace = config => control(provider, provider + 'Bot:set-config', config);

  const legacy = oldPair || legacyBackup !== undefined || retrying || offline
    || (provider === 'telegram' && phase === 'identity' && fault === 'success');
  if (legacy) {
    assert.equal(secrets.write(keys[0], saved.token), true);
    assert.equal(secrets.write(keys[1], saved.ownerUserId), true);
  }
  if (offline) assert.equal(secrets.write('telegram-bot-offline', '1'), true);
  if (retrying) t.mock.timers.enable({ apis: ['setTimeout'] });
  transportReady.next = Promise.withResolvers();
  transport.start();
  if (!legacy) assert.equal((await replace(saved)).saveErrorStatus, undefined);
  if (!savedState) await transportReady.next.promise;
  assert.deepEqual(pair(), [saved.token, saved.ownerUserId]);
  let assertBackupUntouched = () => {};
  if (legacyBackup !== undefined) {
    const target = path.join(profileDir, 'safe-storage', 'im_owner_' + dataOwnerStorageKey(ownerId) + '_discord-bot-token.enc');
    const backup = target + '.bak';
    if (legacyBackup) fs.writeFileSync(target, credentials.encrypt(saved.token));
    fs.renameSync(target, backup);
    const bytes = fs.readFileSync(backup);
    assertBackupUntouched = () => {
      assert.equal(fs.existsSync(target), false, 'a rejected candidate must not restore the backup file');
      assert.deepEqual(fs.readFileSync(backup), bytes);
    };
  }
  const before = legacyBackup ? null : keys.map(revision);
  const seenBefore = connectedPairs.length;
  replacing = true;
  const pending = replace(candidate).then(result => ({ result }), error => ({ error: error.code }));
  const reachedPhase = await Promise.race([entered.promise.then(() => true), pending.then(() => false)]);
  assert.equal(reachedPhase, true, 'the candidate must reach its handshake or drain gate');
  assertBackupUntouched();
  if (savedState) {
    assert.equal(oldHandshakes, retrying ? 1 : 0);
    assert.equal(observedPolls.length, 0);
    if (retrying) t.mock.timers.tick(600);
  }
  assert.deepEqual(pair(), [saved.token, saved.ownerUserId], 'the candidate must remain in memory while suspended');
  if (provider === 'telegram') assert.equal(activePolls.get(candidate.token) ?? 0, 0);
  if (fault === 'hold' || fault === 'expired-hold') {
    held = true;
    generation++;
    if (fault === 'expired-hold') held = false;
    else paused = transport.pause();
  } else if (fault === 'owner') {
    owner = { dataOwnerId: 'different-owner', ownerGeneration: 2 };
    paused = transport.pause();
  } else if (fault === 'storage' || fault === 'storage-after-first') storageFailure = true;
  release.resolve();

  const outcome = await pending;
  const accepted = fault === 'success' || fault === 'after-commit-hold' || fault === 'storage-after-first'
    || (fault === 'unauthorized' && phase === 'drain');
  const expected = accepted ? candidate : saved;
  assert.deepEqual(pair(), [expected.token, expected.ownerUserId]);
  if (fault === 'hold' || fault === 'owner' || fault === 'expired-hold') {
    assert.equal(outcome.error, fault === 'owner' ? 'OWNER_CHANGED' : 'PRECONDITION_FAILED');
  } else if (!accepted) {
    assert.equal(outcome.error, undefined);
    assert.equal(outcome.result.saveErrorStatus?.kind, 'error');
  } else {
    assert.equal(outcome.error, undefined);
    assert.equal(outcome.result.saveErrorStatus, undefined);
  }
  if (provider === 'discord') {
    assert.equal(observedCommits.length, accepted || fault === 'storage' ? 1 : 0);
    for (const visible of observedCommits) assert.deepEqual(visible, [saved.token, saved.ownerUserId]);
    if (accepted) {
      const tokenFile = path.join(profileDir, 'safe-storage', 'im_owner_' + dataOwnerStorageKey(ownerId) + '_discord-bot-token.enc');
      const record = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
      assert.equal(record.version, 2, 'the parent must be able to read the revision envelope');
      assert.match(record.revision, /^[0-9a-f-]{36}$/);
      assert.throws(() => credentials.decrypt(record.encrypted), /safeStorage payload prefix/);
    }
  } else assert.equal(storageFailure, false, 'the selected write must fail once');
  assertBackupUntouched();
  if (!accepted && before && (provider === 'telegram' || fault !== 'storage')) assert.deepEqual(keys.map(revision), before);
  const published = connectedPairs.slice(seenBefore);
  if (accepted) assert.ok(published.length > 0);
  for (const shown of published) assert.deepEqual(shown, [expected.token, expected.ownerUserId]);
  if (retrying) {
    t.mock.timers.tick(399);
    assert.equal(oldHandshakes, 1, 'the original backoff must not be shortened');
    t.mock.timers.tick(1);
    assert.equal(oldHandshakes, 2, 'the original retry must fire at its original deadline');
    await transportReady.next.promise;
  }
  if (offline) {
    assert.equal(oldHandshakes, 0);
    assert.deepEqual(observedPolls, []);
    assert.equal(secrets.read('telegram-bot-offline'), '1');
    assert.equal(outcome.result.status.kind, 'offline');
    return;
  }
  if (provider === 'telegram' && !paused) {
    assert.equal(activePolls.get(expected.token), 1, 'a valid binding must continue receiving');
  }

  await (paused ?? transport.pause());
  if (recreateDiscord) {
    await transport.close();
    transport = recreateDiscord();
  }
  if (provider === 'telegram') assert.ok([...activePolls.values()].every(count => count === 0));
  replacing = held = false;
  owner = { dataOwnerId: ownerId, ownerGeneration: 3 };
  transportReady.next = Promise.withResolvers();
  transport.start();
  await transportReady.next.promise;
  assert.equal((platform?.identifiedTokens ?? observedPolls).at(-1), expected.token);
  const state = await control(provider, provider + 'Bot:get-status');
  assert.equal(state.ownerUserId, expected.ownerUserId);
  assert.deepEqual(pair(), [expected.token, expected.ownerUserId]);
  assertBackupUntouched();
  if (provider === 'telegram') assert.equal(peakPolls, 1);
}

for (const [provider, phases] of [['telegram', ['webhook', 'identity', 'drain']], ['discord', ['rest', 'gateway']]]) {
  for (const phase of phases) {
    for (const fault of ['hold', 'owner', 'unauthorized', 'storage', 'success']) {
      test(`${provider} binding matches the resumed receiver at ${phase} with ${fault}`, { timeout: 8000 },
        t => fixture(t, provider, phase, fault));
    }
  }
}

test('Telegram keeps the committed response through a hold after publication', { timeout: 8000 },
  t => fixture(t, 'telegram', 'drain', 'after-commit-hold'));

test('Telegram rejects an expired hold epoch and resumes the saved poll without lifecycle restart', { timeout: 8000 },
  t => fixture(t, 'telegram', 'drain', 'expired-hold'));

test('Discord keeps the committed response through a hold after publication', { timeout: 8000 },
  t => fixture(t, 'discord', 'gateway', 'after-commit-hold'));

test('Discord replaces an old pair when storage permits only one credential rename', { timeout: 8000 },
  t => fixture(t, 'discord', 'gateway', 'storage-after-first', { oldPair: true }));

test('Telegram replacement failure preserves the old handshake retry deadline', { timeout: 8000 },
  t => fixture(t, 'telegram', 'identity', 'storage', { savedState: 'retrying' }));
test('Telegram replacement failure leaves an offline binding offline', { timeout: 8000 },
  t => fixture(t, 'telegram', 'identity', 'storage', { savedState: 'offline' }));

for (const legacyBackup of [false, true]) {
  test(`Discord candidate validation reads the ${legacyBackup ? 'legacy' : 'versioned'} backup without repair`, { timeout: 8000 },
    t => fixture(t, 'discord', 'rest', 'hold', { legacyBackup }));
}

test('Discord Host group members follow the selected companion member settings', { timeout: 20000 }, async t => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-discord-companion-'));
  const ownerRoot = path.join(profileDir, 'owner');
  fs.mkdirSync(ownerRoot, { recursive: true });
  const credentials = await createCredentialStore({
    userDataDir: profileDir, platform: 'linux', keyPromise: Promise.resolve(Buffer.alloc(16, 33)),
  });
  const platform = await createDiscordPlatformFixture();
  t.after(platform.close);
  fs.writeFileSync(path.join(ownerRoot, 'discord-channel-access.json'), JSON.stringify({
    channels: [{ guildId: platform.guildId, channelId: platform.allowedChannelId }],
  }));
  const events = [];
  let unregister = () => {};
  const host = createHostDiscord({
    profileDir, ownerRoot, ownerId: 'discord-companion-owner', credentials,
    isCurrent: () => true,
    assertWritable() {},
    media: {}, files: {}, resolveImageUrl: () => null,
    makeRequest: platform.makeRequest,
    attach(im) {
      unregister = im.onMessage(event => events.push(event));
      return { async drain() {}, unregister: () => unregister() };
    },
  });
  t.after(async () => {
    await host.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });
  const scope = { nativeClient: true, assertWritable() {}, assertDelivery() {} };
  await host.start();
  await host.control({ action: 'connect', token: platform.token, ownerUserId: platform.ownerUserId }, scope);
  await until(() => host.readStatus().status.kind === 'connected' && platform.connected > 0);
  const botId = platform.appId;
  const chatId = `${platform.guildId}/${platform.allowedChannelId}`;
  const settingsKey = buddy => `companion.${createHash('sha256').update(JSON.stringify([botId, buddy])).digest('hex')}`;
  const member = { id: '555555555555555555', username: 'member', globalName: 'Member', discriminator: '0000' };
  let seq = 0;
  const sendMember = async (label, admitted) => {
    platform.mention(platform.allowedChannelId, label, member);
    const sentinel = `sentinel-${++seq}`;
    platform.mention(platform.allowedChannelId, sentinel);
    await until(() => events.some(event => event.text === sentinel));
    const memberTexts = events.filter(event => event.speaker?.isOwner === false).map(event => event.text);
    assert.equal(memberTexts.includes(label), admitted, label);
  };

  writePersonalChannelChoice('discord', { companionBotId: 'buddy-a' }, ownerRoot);
  writeImChatSettings('discord', settingsKey('buddy-a'), chatId, { members: true }, null, ownerRoot);
  await sendMember('member-a', true);
  assert.ok(events.some(event => event.text === 'member-a' && event.speaker?.isOwner === false));

  writeImChatSettings('discord', settingsKey('buddy-a'), chatId, { members: false }, null, ownerRoot);
  await sendMember('member-off', false);

  writeImChatSettings('discord', settingsKey('buddy-a'), chatId, { members: true }, null, ownerRoot);
  writePersonalChannelChoice('discord', { companionBotId: 'buddy-b' }, ownerRoot);
  await sendMember('member-other-buddy', false);

  writeImChatSettings('discord', settingsKey('buddy-b'), chatId, { members: true }, null, ownerRoot);
  await sendMember('member-b', true);

  writePersonalChannelChoice('discord', { companionBotId: null }, ownerRoot);
  await sendMember('member-cleared', false);
});
