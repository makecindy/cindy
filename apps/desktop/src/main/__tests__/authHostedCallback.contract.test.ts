import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('openSystemBrowserAuthorization 分流', () => {
  const source = readFileSync(resolve(process.cwd(), 'src/main/authManager.ts'), 'utf8').replace(
    /\r\n/g,
    '\n',
  );

  it('按本次登录区域的端点清单分流,空值回落 loopback(默认关闭)', () => {
    const start = source.indexOf('async function openSystemBrowserAuthorization(');
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start, source.indexOf('\n}', start));

    expect(body).toContain('client: CindyAuthClient');
    expect(body).toContain('loginRealm: AuthRegion');
    expect(body).not.toContain('pendingAuthRealm ?? activeAuthRealm');
    expect(body).toContain(
      "getClientEndpointForRealm(loginRealm, 'authDesktopCallbackUrl')",
    );
    expect(body).toContain('? openHostedBrowserAuthorization(');
    expect(body).toContain(': openLoopbackBrowserAuthorization(');
  });

  it('authorize、callback 与轮询复用 action 冻结的 auth client', () => {
    const hostedStart = source.indexOf('async function openHostedBrowserAuthorization(');
    const hostedBody = source.slice(hostedStart, source.indexOf('\n}\n', hostedStart));
    const loopbackStart = source.indexOf('async function openLoopbackBrowserAuthorization(');
    const loopbackEnd = source.indexOf('\n}\n\nfunction scheduleRefresh(', loopbackStart);
    expect(loopbackStart).toBeGreaterThan(-1);
    expect(loopbackEnd).toBeGreaterThan(loopbackStart);
    const loopbackBody = source.slice(loopbackStart, loopbackEnd);
    const actionStart = source.indexOf('async function runLoginAction(');
    const actionEnd = source.indexOf('\n}\n\nexport async function dispatchLoginAction', actionStart);
    expect(actionStart).toBeGreaterThan(-1);
    expect(actionEnd).toBeGreaterThan(actionStart);
    const actionBody = source.slice(actionStart, actionEnd);

    expect(hostedBody).toContain('client: CindyAuthClient');
    expect(hostedBody).toContain('client.buildAuthorizeUrl(');
    expect(hostedBody).not.toContain('createAuthClient()');
    expect(loopbackBody).toContain('client: CindyAuthClient');
    expect(loopbackBody).toContain('client.buildAuthorizeUrl(');
    expect(loopbackBody).not.toContain('createAuthClient()');
    expect(actionBody).toContain('const client = createAuthClient(loginRealm);');
    expect(actionBody).toContain(
      'openSystemBrowserAuthorization(\n          client,\n          loginRealm,',
    );
    expect(actionBody).toContain('client.exchangeAuthorizationCode(');
  });

  it('唤起浏览器与取消/超时竞速,并从同一份预算里扣时间', () => {
    const hostedStart = source.indexOf('async function openHostedBrowserAuthorization(');
    const hostedBody = source.slice(hostedStart, source.indexOf('\n}\n', hostedStart));

    expect(hostedBody).toContain('launchAuthBrowser(() => shell.openExternal(authUrl), signal)');
    expect(hostedBody).toContain('if (!launched.opened) return { error: launched.error };');
    const loopbackStart = source.indexOf('async function openLoopbackBrowserAuthorization(');
    const loopbackBody = source.slice(loopbackStart, source.indexOf('\n}\n', loopbackStart));
    expect(loopbackBody).toContain('launchAuthBrowser(() => shell.openExternal(authUrl), launchCancellation.signal)');
    expect(loopbackBody).toContain('launchCancellation.abort();');
    expect(hostedBody).not.toMatch(/await shell\.openExternal\(authUrl\);/);
    expect(hostedBody).toContain('deadline - Date.now()');
  });

  it('轮询用的是 pollSecret,不是会进浏览器的 state', () => {
    const hostedStart = source.indexOf('async function openHostedBrowserAuthorization(');
    const hostedBody = source.slice(hostedStart, source.indexOf('\n}\n', hostedStart));

    expect(hostedBody).toContain('createDesktopPollCredentials()');
    expect(hostedBody).toContain('pollDesktopAuthorization(pollSecret');
    expect(hostedBody).toContain('state: clientState');
    expect(hostedBody).not.toContain('pollDesktopAuthorization(input.state');
  });

  it('托管链路不落地本地监听,loopback 链路保持原样', () => {
    const hostedStart = source.indexOf('async function openHostedBrowserAuthorization(');
    expect(hostedStart).toBeGreaterThan(-1);
    const hostedBody = source.slice(hostedStart, source.indexOf('\n}\n', hostedStart));
    expect(hostedBody).toContain('runHostedCallbackPolling({');
    expect(hostedBody).toContain('shell.openExternal(authUrl)');
    expect(hostedBody).not.toContain('createServer(');
    expect(hostedBody).not.toContain('127.0.0.1');

    const loopbackStart = source.indexOf('async function openLoopbackBrowserAuthorization(');
    expect(loopbackStart).toBeGreaterThan(-1);
    const loopbackBody = source.slice(loopbackStart);
    expect(loopbackBody).toContain("server.listen(0, '127.0.0.1'");
    expect(loopbackBody).toContain('http://127.0.0.1:${address.port}/auth/callback');
  });
});
