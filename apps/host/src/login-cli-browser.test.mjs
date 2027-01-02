import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { CindyAuthClient } from '@cindy/auth-client';
import { openInSystemBrowser } from './login-cli.mjs';

const AUTH_URL = `${new CindyAuthClient({
  region: 'global',
  baseUrl: 'https://auth.example.invalid',
  clientType: 'host',
  deviceId: 'device-win-01',
}).buildAuthorizeUrl({
  kind: 'social',
  providerOrConnectionId: 'google',
  redirectUri: 'http://127.0.0.1:54321/auth/callback',
  codeChallenge: 'challenge_ABC-123',
  state: 'state-xyz',
})}#step=1%20done`;

test('openInSystemBrowser uses rundll32.exe on Windows and passes full URL with &, %, # verbatim without cmd', async () => {
  const child = new EventEmitter();
  let unrefCalled = false;
  child.unref = () => { unrefCalled = true; };
  let invoked = null;
  const promise = openInSystemBrowser(AUTH_URL, {
    platform: 'win32',
    spawnProcess(command, args, options) {
      invoked = { command, args, options };
      return child;
    },
  });
  assert.ok(invoked);
  assert.equal(invoked.command, 'rundll32.exe');
  assert.doesNotMatch(invoked.command, /cmd/i);
  assert.deepEqual(invoked.args, ['url.dll,FileProtocolHandler', AUTH_URL]);
  assert.equal(invoked.args[1], AUTH_URL);
  assert.ok(invoked.args[1].includes('&') && invoked.args[1].includes('%') && invoked.args[1].includes('#'));
  assert.deepEqual(invoked.options, { detached: true, stdio: 'ignore' });
  assert.equal('windowsHide' in invoked.options, false);
  child.emit('spawn');
  await promise;
  assert.equal(unrefCalled, true);
});

for (const [platform, expectedCommand] of [['darwin', 'open'], ['linux', 'xdg-open']]) {
  test(`openInSystemBrowser keeps ${platform} command and resolves on spawn without waiting for close`, async () => {
    const child = new EventEmitter();
    let unrefCalled = false;
    child.unref = () => { unrefCalled = true; };
    let invoked = null;
    const promise = openInSystemBrowser(AUTH_URL, {
      platform,
      spawnProcess(command, args, options) {
        invoked = { command, args, options };
        return child;
      },
    });
    assert.ok(invoked);
    assert.equal(invoked.command, expectedCommand);
    assert.deepEqual(invoked.args, [AUTH_URL]);
    assert.deepEqual(invoked.options, { detached: true, stdio: 'ignore' });
    child.emit('spawn');
    await promise;
    assert.equal(unrefCalled, true);
  });
}

test('openInSystemBrowser rejects on spawn error without calling unref', async () => {
  const child = new EventEmitter();
  let unrefCalled = false;
  child.unref = () => { unrefCalled = true; };
  const failure = new Error('spawn ENOENT');
  const promise = openInSystemBrowser(AUTH_URL, {
    platform: 'win32',
    spawnProcess: () => child,
  });
  child.emit('error', failure);
  await assert.rejects(promise, error => error === failure);
  assert.equal(unrefCalled, false);
});
