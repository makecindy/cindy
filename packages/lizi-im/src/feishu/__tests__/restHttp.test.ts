/**
 * The real FeishuIM send path uses the SDK to acquire a token, then to send or read history.
 * Existing Host loopbacks replace FeishuIM and cannot observe SDK errors.
 * Minimal inputs are a rejected token exchange and a rejected group history read;
 * SDK HTTP uses an in-memory Axios adapter (unit tier, no network).
 */
import { inspect } from 'node:util';
import { defaultHttpInstance } from '@larksuiteoapi/node-sdk';
import { expect, it, vi } from 'vitest';
import { createFeishuIM } from '../index.js';
import { runInScope } from '../moduleScope.js';
import { bindClient } from '../outbound.js';

it('keeps the App Secret and bearer out of SDK logs and errors returned by the Host transport', async () => {
  const secret = 'synthetic_rest_app_secret_canary';
  const bearer = 'synthetic_rest_bearer_canary';
  const appendLog = vi.fn();
  const im = createFeishuIM({
    secrets: { read: () => null, write: () => false, remove() {}, isAvailable: () => true },
    ipc: { handle() {}, broadcast() {}, throwIpcError: () => { throw new Error('Unexpected IPC'); } },
    paths: { feishuMediaDir: '' },
    httpPostForm: async () => { throw new Error('Unexpected Host request'); },
    createLogger: () => ({
      trace: appendLog, debug: appendLog, info: appendLog,
      warn: appendLog, error: appendLog, fatal: appendLog,
    }),
  }, { ipc: false, redactRestErrors: true });

  let rejectToken = true;
  let rejectSend = true;
  const originalAdapter = defaultHttpInstance.defaults.adapter;
  defaultHttpInstance.defaults.adapter = async config => {
    const tokenRoute = config.url?.endsWith('/tenant_access_token/internal');
    if (tokenRoute) expect(config.data).toContain(secret);
    else expect(config.headers.get('Authorization')).toBe('Bearer ' + bearer);
    if (tokenRoute && rejectToken) {
      throw Object.assign(new Error(secret), {
        config,
        response: { status: 403, data: { code: 10001, msg: secret } },
      });
    }
    const data = tokenRoute
      ? { code: 0, tenant_access_token: bearer, expire: 3600 }
      : rejectSend
        ? { code: 230001, msg: bearer }
        : { code: 0, data: { message_id: 'om_safe' } };
    return { data, config, status: 200, statusText: 'OK', headers: {} };
  };
  try {
    runInScope(im.scope, () => bindClient({ appId: 'cli_host_rest_errors', appSecret: secret, service: 'lark' }));
    const exchangeError = await im.sendText('ou_receiver', 'test').catch((error: unknown) => error);
    expect(exchangeError).toMatchObject({
      message: 'Feishu platform request failed',
      response: { status: 403, data: { code: 10001 } },
    });
    expect(inspect(exchangeError, { depth: 8 })).not.toContain(secret);
    rejectToken = false;
    await expect(im.fetchChatHistoryPage({ chatId: 'oc_group' })).rejects.toThrow(
      'im.message.list failed: code=230001 msg=Feishu platform request failed',
    );
    rejectSend = false;
    await expect(im.sendText('ou_receiver', 'test')).resolves.toMatchObject({ messageId: 'om_safe' });
    const logs = inspect(appendLog.mock.calls, { depth: 8 });
    expect(logs).not.toContain(secret);
    expect(logs).not.toContain(bearer);
  } finally {
    defaultHttpInstance.defaults.adapter = originalAdapter;
    await im.dispose();
  }
});
