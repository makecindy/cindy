import test from 'node:test';
import assert from 'node:assert/strict';
import { CODEX_PROVIDER_OAUTH_PLACEHOLDER_KEY } from '../../../desktop/src/main/maker-host/codex-gateway-config.ts';
import { CODEX_PROXY_TOKEN_ENV, CODEX_PROXY_TOKEN_HEADER, createCodexProxyInbound } from './codex-proxy-inbound.ts';

const ctx = headers => ({ method: 'POST', url: '/responses', headers });

test('only the runtime token is admitted, and it is removed before forwarding', () => {
  let current = true;
  const inbound = createCodexProxyInbound(() => current);
  const token = inbound.token();
  assert.ok(Buffer.from(token, 'base64url').length >= 32);
  assert.notEqual(createCodexProxyInbound(() => true).token(), token, 'each runtime has its own token');

  const admitted = { [CODEX_PROXY_TOKEN_HEADER]: token, authorization: 'Bearer synthetic-oauth-token' };
  assert.equal(inbound.authorizeInbound(ctx(admitted)), null);
  assert.deepEqual(admitted, { authorization: 'Bearer synthetic-oauth-token' }, 'the token header is gone, nothing else changed');

  for (const headers of [
    {},
    { [CODEX_PROXY_TOKEN_HEADER]: `${token}x` },
    { [CODEX_PROXY_TOKEN_HEADER]: token.slice(1) },
    { [CODEX_PROXY_TOKEN_HEADER]: '' },
    { authorization: 'Bearer synthetic-gateway-key' },
    { authorization: 'Bearer synthetic-oauth-token', 'chatgpt-account-id': 'synthetic-workspace' },
    { authorization: `Bearer ${CODEX_PROVIDER_OAUTH_PLACEHOLDER_KEY}` },
    { authorization: `Bearer ${token}` },
    { 'x-api-key': token },
  ]) {
    const rejection = inbound.authorizeInbound(ctx({ ...headers }));
    assert.equal(rejection?.status, 403, JSON.stringify(headers));
    assert.equal(rejection?.code, 'inbound_credentials_required');
  }
  const hostile = new Proxy({}, { get() { throw new Error('hostile headers'); } });
  assert.equal(inbound.authorizeInbound(ctx(hostile))?.status, 403);
  current = false;
  assert.equal(inbound.authorizeInbound(ctx({ [CODEX_PROXY_TOKEN_HEADER]: token }))?.status, 403);
});

test('only providers pointing at a running proxy of this runtime carry the header, by environment variable name', () => {
  const inbound = createCodexProxyInbound(() => true);
  const proxy = 'http://127.0.0.1:41001';
  const controlPlane = 'http://127.0.0.1:41002';
  const fallbackGateway = 'https://gateway.example.test/v1';
  const notRunning = 'http://127.0.0.1:41003';
  assert.equal(inbound.track(proxy, true), proxy);
  inbound.track(controlPlane, true);
  inbound.track(fallbackGateway, false);
  inbound.track(notRunning, false);
  const spawn = {
    extraArgs: [
      '-c', 'features.code_mode_only=true',
      '-c', `model_providers.cindy_gateway.base_url="${proxy}"`,
      '-c', `model_providers.cindy_openai.base_url="${proxy}"`,
      '-c', `model_providers.cprov-a.base_url="${proxy}/custom/route-a"`,
      '-c', `model_providers.cindy_summary.base_url="${controlPlane}"`,
      '-c', `model_providers.direct.base_url="${fallbackGateway}"`,
      '-c', `model_providers.elsewhere.base_url="${notRunning}"`,
      '-c', `model_providers.lookalike.base_url="${proxy}0"`,
    ],
    extraEnv: { EXISTING: '1' },
    other: 'kept',
  };
  const out = inbound.withToken(spawn);
  const added = out.extraArgs.slice(spawn.extraArgs.length);
  assert.deepEqual(added, ['cindy_gateway', 'cindy_openai', 'cprov-a', 'cindy_summary'].flatMap(id =>
    ['-c', `model_providers.${id}.env_http_headers.${CODEX_PROXY_TOKEN_HEADER}="${CODEX_PROXY_TOKEN_ENV}"`]));
  assert.deepEqual(out.extraEnv, { EXISTING: '1', [CODEX_PROXY_TOKEN_ENV]: inbound.token() });
  assert.equal(out.other, 'kept');
  assert.ok(out.extraArgs.every(arg => !arg.includes(inbound.token())), 'the token is never on the command line');
  const direct = { extraArgs: ['-c', `model_providers.cindy_gateway.base_url="${fallbackGateway}"`], extraEnv: {} };
  assert.equal(inbound.withToken(direct), direct);
});
