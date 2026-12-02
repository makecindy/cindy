/**
 * The real FeishuIM send path uses the SDK to acquire a token, then to send or read history.
 * Existing Host loopbacks replace FeishuIM and cannot observe SDK errors.
 * Minimal inputs are a rejected token exchange, a rejected history read and
 * an uncertain thread opener;
 * SDK HTTP uses an in-memory Axios adapter (unit tier, no network).
 */
import { inspect } from 'node:util';
import { defaultHttpInstance } from '@larksuiteoapi/node-sdk';
import { expect, it, vi } from 'vitest';
import { createFeishuIM } from '../index.js';
import { runInScope } from '../moduleScope.js';
import { bindClient, openThread } from '../outbound.js';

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

  let cardDenied: { status: number; code: number; subject: string } | undefined;
  let rejectToken = true;
  let rejectSend = true;
  const replyUuids: string[] = [];
  const originalAdapter = defaultHttpInstance.defaults.adapter;
  defaultHttpInstance.defaults.adapter = async config => {
    const tokenRoute = config.url?.endsWith('/tenant_access_token/internal');
    if (tokenRoute) expect(config.data).toContain(secret);
    else expect(config.headers.get('Authorization')).toBe('Bearer ' + bearer);
    if (!tokenRoute && cardDenied) {
      const { code, status, subject } = cardDenied;
      const data = { code, msg: secret, error: { permission_violations: [{ subject, description: secret }] } };
      if (status === 403) throw Object.assign(new Error(secret), { config, response: { status, data } });
      return { data, config, status, statusText: 'OK', headers: {} };
    }
    if (tokenRoute && rejectToken) {
      throw Object.assign(new Error(secret), {
        config,
        response: { status: 403, data: { code: 10001, msg: secret } },
      });
    }
    if (config.url?.endsWith('/reply')) {
      const { uuid, reply_in_thread: replyInThread } = JSON.parse(config.data);
      if (replyInThread) replyUuids.push(uuid);
      throw Object.assign(new Error('timeout of 1000ms exceeded: ' + bearer), {
        code: 'ECONNABORTED', config,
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
    // The SDK may have sent the opener before timing out. Do not fall back
    // into the group channel while the outcome of that write is unknown.
    await expect(runInScope(im.scope, () => openThread('om_uncertain'))).resolves.toEqual({ kind: 'unconfirmed' });
    expect(replyUuids).toEqual(['om_uncertain', 'om_uncertain', 'om_uncertain']);
    const timeout = await im.replyText('om_uncertain', 'test').catch((error: unknown) => error);
    expect(timeout).toMatchObject({ code: 'ECONNABORTED', message: 'Feishu platform request failed' });
    expect(timeout).not.toHaveProperty('config');
    expect(timeout).not.toHaveProperty('response');
    expect(inspect(timeout, { depth: 8 })).not.toContain(bearer);
    // Unit: transport redaction must preserve only the confirmed CardKit denial, for HTTP and business errors.
    for (const [status, code, subject, missing] of [
      [403, 99991672, 'cardkit:card:write', true], [200, 99991672, 'cardkit:card:write', true],
      [403, 99991672, 'im:message', false], [200, 230001, 'cardkit:card:write', false],
    ] as const) {
      cardDenied = { status, code, subject };
      const refusal = im.callApi({ method: 'POST', path: '/open-apis/cardkit/v1/cards' });
      await expect(refusal).rejects.toMatchObject({ code, missingCardWritePermission: missing });
      expect(inspect(await refusal.catch(err => err))).not.toContain(secret);
    }
    const logs = inspect(appendLog.mock.calls, { depth: 8 });
    expect(logs).not.toContain(secret);
    expect(logs).not.toContain(bearer);
  } finally {
    defaultHttpInstance.defaults.adapter = originalAdapter;
    await im.dispose();
  }
});
