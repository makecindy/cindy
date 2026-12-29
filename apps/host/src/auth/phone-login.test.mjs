import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { withPhoneInput } from './phone-login.mjs';
import { runHostLogin } from './login.mjs';

const number = '13800000000';
const digits = '038429';

function fixture(answers = [number, digits]) {
  const input = new PassThrough();
  const output = new PassThrough();
  const calls = [];
  const warnings = [];
  let transcript = '';
  input.isTTY = output.isTTY = true;
  input.setRawMode = enabled => { input.isRaw = enabled; };
  output.on('data', chunk => {
    transcript += chunk;
    if (!chunk.toString().endsWith(': ')) return;
    const next = answers.shift();
    queueMicrotask(() => next === undefined ? input.end() : input.write(next + '\r'));
  });
  const client = {
    async getProviders() { return { phone: true, social: ['wechat'] }; },
    async requestCode(...args) { calls.push(args); },
    async verifyCode(...args) {
      calls.push(args);
      return { status: 'ok', accessToken: 'fixture-access', refreshToken: 'fixture-refresh', membership: { id: 'member' } };
    },
  };
  const saved = new Map();
  const login = (options = {}) => runHostLogin({
    region: 'cn', packageRegion: 'cn', deviceId: 'test-host', method: 'phone', client,
    withPhoneInput: read => withPhoneInput(input, output, read),
    warn: line => warnings.push(line),
    authApiBaseUrl: 'https://auth.invalid',
    showChallenge() {},
    store: { write: (key, value) => saved.set(key, value) },
    ...options,
  });
  return { input, output, client, login, saved, calls, warnings, transcript: () => transcript };
}

test('SMS preserves leading zeros, avoids browser authorization and restores terminal echo', async () => {
  const f = fixture();
  assert.deepEqual(await f.login(), { authenticated: true, realm: 'cn', method: 'phone' });
  const signal = f.calls[0][2].signal;
  assert.ok(signal instanceof AbortSignal);
  assert.equal(signal.aborted, false);
  assert.deepEqual(f.calls, [['phone', number, { captchaToken: undefined, signal }], ['phone', number, digits]]);
  assert.equal(f.input.isRaw, false);
  assert.doesNotMatch(f.transcript(), /13800000000|038429|fixture-/);
  const record = JSON.parse([...f.saved.values()][0]);
  assert.equal(record.hostDeviceId, 'test-host');
  assert.equal(record.refreshToken, 'fixture-refresh');
  assert.doesNotMatch(JSON.stringify(record), /13800000000|038429|fixture-access/);
});

test('cancelling a completed challenge in the same read prevents the SMS request', async () => {
  const f = fixture([number, 'https://auth.invalid/captcha/turnstile#cindy-captcha=ok.private-token\r\x03']);
  f.client.getProviders = async () => ({ phone: true, captcha: { requiredFor: ['phone_request_code'] } });
  await assert.rejects(f.login(), /cancelled/);
  assert.match(f.transcript(), /Verification URL/);
  assert.doesNotMatch(f.transcript(), /private-token/);
  assert.equal(f.calls.length + f.saved.size, 0);
  assert.equal(f.input.isRaw, false);
});

test('SMS refuses pipes and aborts cleanly on EOF, interrupt or empty input', async () => {
  for (const [answers, reason, sent] of [
    [[], /cancelled/, 0], [['\x03'], /cancelled/, 0], [[number, '\x03'], /cancelled/, 1],
    [[''], /cancelled/, 0], [[number, ''], /cancelled/, 1],
  ]) {
    const f = fixture(answers);
    await assert.rejects(f.login(), reason);
    assert.equal(f.input.isRaw, false);
    assert.equal(f.calls.length, sent);
    assert.equal(f.saved.size, 0);
  }
  for (const stream of ['input', 'output']) {
    const f = fixture();
    f[stream].isTTY = false;
    await assert.rejects(f.login(), /interactive terminal/);
    assert.equal(f.calls.length, 0);
  }
});

test('Ctrl+C in the same read as Enter cancels before sending or verifying a code', async () => {
  for (const answers of [[number + '\r\x03'], [number, digits + '\r\x03']]) {
    const expectedCalls = answers.length - 1;
    const f = fixture(answers);
    await assert.rejects(f.login(), /cancelled/);
    assert.equal(f.calls.length, expectedCalls);
    assert.equal(f.saved.size, 0);
    assert.equal(f.input.isRaw, false);
    assert.deepEqual(f.warnings, []);
    assert.doesNotMatch(f.transcript(), /13800000000|038429/);
  }
});

test('Ctrl+C restores echo before a pending SMS request settles and ignores its late reply', async () => {
  const f = fixture();
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  f.client.requestCode = (_kind, _phone, { signal }) => {
    started.resolve(signal);
    return pending.promise;
  };
  const login = f.login();
  const signal = await started.promise;
  assert.equal(f.input.isRaw, true);
  f.input.write('\x03');
  await assert.rejects(login, /cancelled/);
  assert.equal(signal.aborted, true);
  assert.equal(f.input.isRaw, false);
  pending.resolve();
  await pending.promise;
  assert.doesNotMatch(f.transcript(), /SMS code|13800000000/);
  assert.equal(f.saved.size + f.calls.length, 0);
  assert.deepEqual(f.warnings, []);
});

test('provider discovery warns once with a controlled code and never exposes the cause', async () => {
  for (const code of ['REGION_MISMATCH', 'INVALID_RESPONSE', 'NETWORK_ERROR', 'untrusted-' + number]) {
    const f = fixture();
    const warnings = [];
    f.client.getProviders = async () => { throw Object.assign(new Error(number), { code }); };
    await assert.rejects(f.login({ warn: line => warnings.push(line) }), error => {
      assert.match(error.message, /Cannot load sign-in methods/);
      assert.doesNotMatch(error.message, /13800000000/);
      assert.equal(error.cause, undefined);
      return true;
    });
    const expected = code.startsWith('untrusted') ? 'AUTH_REQUEST_FAILED' : code;
    assert.deepEqual(warnings, [`cindy-host login: provider discovery failed [${expected}]`]);
  }
});

test('SMS failures report only a fixed stage and controlled diagnostic once', async () => {
  for (const [method, stage] of [['requestCode', 'request'], ['verifyCode', 'verification']]) {
    for (const [code, expected] of [
      ['INVALID_RESPONSE', 'INVALID_RESPONSE'], ['REQUEST_TIMEOUT', 'REQUEST_TIMEOUT'],
      ['NETWORK_ERROR', 'NETWORK_ERROR'], ['RATE_LIMITED', 'RATE_LIMITED'],
      ['INVALID_RESPONSE\n' + number, 'AUTH_REQUEST_FAILED'], [undefined, 'AUTH_REQUEST_FAILED'],
    ]) {
      const f = fixture();
      f.client[method] = async () => {
        throw Object.assign(new Error(number + digits), { code, cause: new Error('fixture-token') });
      };
      await assert.rejects(f.login(), error => {
        assert.equal(error.cause, undefined);
        assert.doesNotMatch(error.message + f.transcript(), /13800000000|038429|fixture-token/);
        return true;
      });
      assert.deepEqual(f.warnings, ['cindy-host login: SMS ' + stage + ' failed [' + expected + ']']);
      assert.equal(f.input.isRaw, false);
      assert.equal(f.saved.size, 0);
    }
  }
});

test('SMS never saves an incomplete sign-in and revokes a rejected session', async () => {
  const pending = fixture();
  pending.client.verifyCode = async () => ({ status: 'binding_required', bindType: 'email', bindTicket: 'sensitive' });
  await assert.rejects(pending.login(), /must bind an email/);
  assert.equal(pending.saved.size, 0);
  const f = fixture();
  const ended = [];
  f.client.logout = async token => ended.push(token);
  await assert.rejects(f.login({ admitAccount() { throw new Error('busy'); } }), /busy/);
  assert.deepEqual(ended, ['fixture-access']);
  assert.equal(f.saved.size, 0);
});
