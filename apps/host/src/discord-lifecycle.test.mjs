import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createMainI18n } from '../../desktop/src/main/i18n.ts';
import { createCredentialStore } from './credentials/store.mjs';
import { createHostDiscord } from './discord.ts';
import { createDiscordPlatformFixture } from './test-support/discord-platform.mjs';
import { until } from './test-support/hook-shared-prefs-fixture.ts';

const { t: translate } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
const notice = phase => translate(`settings.discordBot.ownerNotice.${phase}`);

async function fixture(t, { switchOn = false } = {}) {
  const profileDir = await mkdtemp(path.join(tmpdir(), 'cindy-discord-lifecycle-'));
  t.after(() => rm(profileDir, { recursive: true, force: true }));
  const ownerRoot = path.join(profileDir, 'owner');
  await mkdir(ownerRoot);
  const credentials = await createCredentialStore({
    userDataDir: profileDir, platform: 'linux', keyPromise: Promise.resolve(Buffer.alloc(16, 29)),
  });
  const platform = await createDiscordPlatformFixture();
  t.after(platform.close);
  const host = createHostDiscord({
    profileDir, ownerRoot, ownerId: 'discord-lifecycle-fixture', credentials,
    isCurrent: () => true,
    assertWritable() {},
    media: {}, files: {}, resolveImageUrl: () => null,
    makeRequest: platform.makeRequest,
    attach: () => ({ async drain() {}, unregister() {} }),
  });
  t.after(() => host.close());
  const scope = { nativeClient: true, assertWritable() {}, assertDelivery() {} };
  const control = input => host.control(input, scope);
  const connected = () => until(() => host.readStatus().status.kind === 'connected');
  const sent = () => platform.dmTexts();
  await host.start();
  if (switchOn) assert.equal((await control({ action: 'set-lifecycle-announcement', enabled: true })).lifecycleAnnouncement, true);
  assert.equal((await control({ action: 'connect', token: platform.token, ownerUserId: platform.ownerUserId })).configured, true);
  await connected();
  assert.deepEqual(sent(), [notice('linked')]);
  async function restartAutomatically() {
    await host.pause();
    await host.start();
    await connected();
    const regional = host.regionalPersonal(() => {}, () => false);
    await regional.stop();
    await regional.start();
    await connected();
  }
  return { control, connected, sent, restartAutomatically };
}

test('with the switch on, Host restarts and handovers stay silent while a manual reconnect and removal still notify', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  assert.equal((await f.control({ action: 'list' })).lifecycleAnnouncement, false);
  assert.deepEqual(await f.control({ action: 'set-lifecycle-announcement', enabled: true }), { ok: true, lifecycleAnnouncement: true });
  assert.equal((await f.control({ action: 'list' })).lifecycleAnnouncement, true);

  await f.restartAutomatically();
  await f.control({ action: 'reconnect' });
  await until(() => f.sent().length === 2);
  assert.deepEqual(f.sent(), [notice('linked'), notice('online')]);

  await f.restartAutomatically();
  await f.control({ action: 'remove' });
  assert.deepEqual(f.sent(), [notice('linked'), notice('online'), notice('disconnected')]);
});

test('with the switch off, no start or stop sends an online or offline message', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.restartAutomatically();
  await f.control({ action: 'reconnect' });
  await f.connected();
  await f.restartAutomatically();
  await f.control({ action: 'remove' });
  assert.deepEqual(f.sent(), [notice('linked'), notice('disconnected')]);
});

test('turning the switch off after a manual reconnect silences the next manual reconnect too', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  await f.control({ action: 'set-lifecycle-announcement', enabled: true });
  await f.control({ action: 'reconnect' });
  await until(() => f.sent().length === 2);
  assert.deepEqual(await f.control({ action: 'set-lifecycle-announcement', enabled: false }), { ok: true, lifecycleAnnouncement: false });
  await f.control({ action: 'reconnect' });
  await f.connected();
  await f.control({ action: 'remove' });
  assert.deepEqual(f.sent(), [notice('linked'), notice('online'), notice('disconnected')]);
  await assert.rejects(f.control({ action: 'set-lifecycle-announcement', enabled: 'yes' }), { code: 'INVALID_PARAMS' });
});

test('with the switch on before connecting, the first manual reconnect still says it is back online', { timeout: 20_000 }, async t => {
  const f = await fixture(t, { switchOn: true });
  await f.control({ action: 'reconnect' });
  await until(() => f.sent().length === 2);
  await f.restartAutomatically();
  await f.control({ action: 'remove' });
  assert.deepEqual(f.sent(), [notice('linked'), notice('online'), notice('disconnected')]);
});
