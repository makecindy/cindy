import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { dataOwnerStorageKey } from '../../desktop/src/main/appSessionState.ts';
import { createOwnerScopedImSecretStore } from '../../desktop/src/main/im/ownerScopedSecretStore.ts';
import { createCredentialStore } from './credentials/store.mjs';
import { createHostDiscord } from './discord.ts';
import { createHostFeishu } from './feishu.ts';
import { createHostTelegram } from './telegram.ts';

const factories = { discord: createHostDiscord, feishu: createHostFeishu, telegram: createHostTelegram };
const channels = [
  ['discordBot:disconnect', 'remove', 'waitForRuntimeOnlineNotice'],
  ['discordBot:reconnect', 'reconnect', 'destroyGateway'],
  ['discordBot:set-config', 'connect', 'candidate-login'],
  ['feishuBot:clear', 'remove', 'clearCredentials'],
  ['telegramBot:disconnect', 'remove', 'disconnect'],
  ['telegramBot:set-config', 'connect', 'stopPolling'],
  ['telegramBot:set-online', 'online', 'stopPolling'],
];

for (const [channel, action, breakpoint] of channels) {
  const scenarios = {
    revoked: 'stops at the original lease boundary',
    valid: 'completes with its original lease',
    expired: 'rejects an expired request with a writable profile',
  };
  for (const [scenario, label] of Object.entries(scenarios)) {
    const revoked = scenario === 'revoked';
    const expired = scenario === 'expired';
    test(channel + ' ' + label, { timeout: 15000 }, async t => {
      const provider = channel.split('Bot:')[0];
      const profileDir = await mkdtemp(path.join(os.tmpdir(), 'im-guard-'));
      const choice = path.join(profileDir, 'personal-choice');
      await writeFile(choice, 'retained');
      const ownerId = 'isolated-owner';
      const credentials = await createCredentialStore({ userDataDir: profileDir, platform: 'linux', keyPromise: Promise.resolve(Buffer.alloc(16, 21)) });
      const { secrets, revision } = createOwnerScopedImSecretStore({
        ...credentials, userDataDir: () => profileDir, ownerStorageKey: () => dataOwnerStorageKey(ownerId), isAvailable: () => true,
      });
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const barrier = () => { entered.resolve(); return release.promise; };
      const token = provider === 'discord' ? 'saved.fixture.token' : '123456:saved_fixture';
      const next = provider === 'discord' ? 'next.fixture.token' : '654321:next_fixture';
      const tokenKey = provider === 'feishu' ? 'feishu_bot_app_secret' : provider + '-bot-token';
      const effects = [];
      const { admission } = await acquireHostAdmission(profileDir, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
      assert.ok(admission);
      const pollTokens = [];
      let requestCurrent = true;
      const scope = { nativeClient: true, assertWritable() {
        admission.assertCurrent();
        if (!requestCurrent) throw Error('expired request');
      } };
      let im;
      let choiceWrite;
      const runtime = factories[provider]({
        ownerId, profileDir, ownerRoot: profileDir, credentials, isCurrent: () => true, assertWritable: admission.assertCurrent,
        attach(transport) { im = transport; return { async drain() {}, unregister() {} }; },
        onDisconnect() { effects.push('clear-choice'); choiceWrite = writeFile(choice, 'cleared'); },
        resolveImageUrl: url => url, async makeRequest() { throw Error('Unexpected SDK request'); },
        async fetch(url, init) {
          const method = new URL(String(url)).pathname.split('/').at(-1);
          effects.push(method);
          if (method === 'getUpdates') pollTokens.push(new URL(String(url)).pathname.split('/')[1].slice(3));
          if (method === 'getUpdates') return new Promise((_, reject) => {
            if (init.signal.aborted) reject(init.signal.reason);
            else init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
          });
          return Response.json({ ok: true, result: method === 'getWebhookInfo' ? { url: '' }
            : method === 'getMe' ? { id: 123456, username: 'fixture_bot', is_bot: true } : true });
        },
      });
      t.after(async () => {
        release.resolve();
        try { await runtime.close(); await choiceWrite; } finally { admission.release(); await rm(profileDir, { recursive: true, force: true }); }
      });
      const initialized = Promise.withResolvers();
      const init = im.init.bind(im);
      t.mock.method(im, 'init', () => {
        const started = init();
        initialized.resolve(started);
        return started;
      }, { times: 1 });
      runtime.start();
      await initialized.promise;
      if (provider === 'telegram' && action !== 'online') {
        await runtime.control({ action: 'connect', token, ownerUserId: '123456' }, scope);
      } else {
        assert.equal(secrets.write(tokenKey, token), true);
      }
      if (provider === 'discord') {
        t.mock.method(im.gateway, 'connect', async value => {
          effects.push(value === token ? 'saved-login' : 'candidate-login');
          if (value === next) { await barrier(); throw Error('candidate login failed'); }
        });
      }
      if (breakpoint !== 'candidate-login') {
        const original = im[breakpoint].bind(im);
        t.mock.method(im, breakpoint, async (...args) => { const result = await original(...args); await barrier(); return result; });
      }
      const pending = runtime.control({ action, token: next, ownerUserId: '123456789012345678' }, scope);
      await Promise.race([entered.promise, pending.then(() => { throw Error('Breakpoint missed'); })]);
      const original = revision(tokenKey);
      effects.length = 0;
      pollTokens.length = 0;
      if (revoked) admission.release();
      if (expired) requestCurrent = false;
      release.resolve();
      const failure = await pending.then(() => null, error => error.code ?? error.message);
      await choiceWrite;
      if (revoked || expired) {
        const restore = expired && action === 'connect';
        assert.deepEqual(effects, restore ? [provider === 'discord' ? 'saved-login' : 'getUpdates'] : []);
        assert.deepEqual(pollTokens, restore && provider === 'telegram' ? [token] : []);
        assert.equal(revision(tokenKey), original);
        assert.equal(await readFile(choice, 'utf8'), 'retained');
        assert.equal(failure, revoked ? 'HANDOVER_UNVERIFIED' : 'expired request');
      } else {
        assert.equal(failure, null);
        if (action === 'remove') {
          assert.deepEqual(effects.filter(x => x === 'clear-choice'), ['clear-choice']);
          assert.equal(secrets.read(tokenKey), null);
          assert.equal(await readFile(choice, 'utf8'), 'cleared');
        } else if (provider === 'discord') {
          assert.deepEqual(effects, ['saved-login']);
          assert.equal(secrets.read(tokenKey), token);
        } else {
          assert.deepEqual(pollTokens, [action === 'connect' ? next : token]);
          assert.equal(secrets.read(tokenKey), action === 'connect' ? next : token);
        }
      }
    });
  }
}
