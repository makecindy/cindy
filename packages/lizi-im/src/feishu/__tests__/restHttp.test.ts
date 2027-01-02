import { inspect } from 'node:util';
import { defaultHttpInstance } from '@larksuiteoapi/node-sdk';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { loadFeishuSdk } from '../sdk.js';

import { createFeishuIM } from '../index.js';
import { runInScope } from '../moduleScope.js';
import { bindClient, openThread, pushReplyAnchor } from '../outbound.js';
import { clear, tryClaimOwner } from '../ownerGuard.js';
import { rememberTopicRoot } from '../storage.js';

beforeAll(async () => {
  await loadFeishuSdk();
});

it('keeps the App Secret and bearer out of SDK logs and errors returned by the Host transport', async () => {
  const secret = 'synthetic_rest_app_secret_canary';
  const bearer = 'synthetic_rest_bearer_canary';
  const appendLog = vi.fn();
  const im = createRestTestIM(true, appendLog);

  let permissionDenial: { status: number; code: number; scopes?: readonly string[] } | undefined;
  let rejectToken = true;
  let rejectSend = true;
  const replyUuids: string[] = [];
  const originalAdapter = defaultHttpInstance.defaults.adapter;
  defaultHttpInstance.defaults.adapter = async config => {
    const tokenRoute = config.url?.endsWith('/tenant_access_token/internal');
    if (tokenRoute) expect(config.data).toContain(secret);
    else expect(config.headers.get('Authorization')).toBe('Bearer ' + bearer);
    if (!tokenRoute && permissionDenial) {
      const { code, status, scopes } = permissionDenial;
      const data = { code, msg: secret, ...(scopes && { error: { permission_violations: [
        ...scopes.map(subject => ({ subject, description: secret })), { subject: scopes[0] }, { subject: 'https://untrusted.example' },
      ] } }) };
      if (status !== 200) throw Object.assign(new Error(secret), { config, response: { status, data } });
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
    await expect(runInScope(im.scope, () => openThread('om_uncertain'))).resolves.toEqual({ kind: 'unconfirmed' });
    expect(replyUuids).toEqual(['om_uncertain', 'om_uncertain', 'om_uncertain']);
    const timeout = await im.replyText('om_uncertain', 'test').catch((error: unknown) => error);
    expect(timeout).toMatchObject({ code: 'ECONNABORTED', message: 'Feishu platform request failed' });
    expect(timeout).not.toHaveProperty('config');
    expect(timeout).not.toHaveProperty('response');
    expect(inspect(timeout, { depth: 8 })).not.toContain(bearer);
    const cardPath = '/open-apis/cardkit/v1/cards';
    const preflightPath = '/open-apis/im/v1/chats/oc_group/members/is_in_chat';
    for (const [status, code, scopes, path] of [
      [403, 99991672, ['cardkit:card:write'], cardPath],
      [200, 99991672, ['cardkit:card:write', 'im:message:send_as_bot'], cardPath],
      [403, 99991672, ['im:message', 'im:chat:readonly'], cardPath],
      [403, 99991672, undefined, cardPath], [200, 99991672, undefined, cardPath],
      [400, 99991672, ['im:chat', 'im:chat:readonly', 'im:chat.group_info:readonly', 'im:chat.members:read'], preflightPath],
      [200, 230001, ['cardkit:card:write'], cardPath],
    ] as const) {
      permissionDenial = { status, code, scopes };
      const refusal = im.callApi({ method: path === preflightPath ? 'GET' : 'POST', path });
      await expect(refusal).rejects.toMatchObject({ code, httpStatus: status, missingPermissions: code === 99991672 ? scopes ?? [] : [] });
      const diagnostic = inspect(await refusal.catch(err => err));
      expect(diagnostic).not.toContain(secret);
      expect(diagnostic).not.toContain('untrusted.example');
    }
    const logs = inspect(appendLog.mock.calls, { depth: 8 });
    expect(logs).not.toContain(secret);
    expect(logs).not.toContain(bearer);
  } finally {
    defaultHttpInstance.defaults.adapter = originalAdapter;
    await im.dispose();
  }
});


function createRestTestIM(redactRestErrors: boolean, log = vi.fn(), stored?: Map<string, string>) {
  return createFeishuIM({
    secrets: {
      read: key => stored?.get(key) ?? null,
      write: (key, value) => Boolean(stored?.set(key, value)),
      remove: key => { stored?.delete(key); },
      isAvailable: () => true,
    },
    ipc: { handle() {}, broadcast() {}, throwIpcError: () => { throw new Error('Unexpected IPC'); } },
    paths: { feishuMediaDir: '' },
    httpPostForm: async () => { throw new Error('Unexpected form request'); },
    createLogger: () => ({ trace: log, debug: log, info: log, warn: log, error: log, fatal: log }),
  }, { ipc: false, redactRestErrors });
}

const credentials = { appId: 'cli_0000000000000001', appSecret: 'fixture-only', service: 'feishu' } as const;
const originalAdapter = defaultHttpInstance.defaults.adapter;

afterEach(() => {
  defaultHttpInstance.defaults.adapter = originalAdapter;
});

it('checks each direct reply again after SDK authentication without blocking the current owner', async () => {
  const im = createRestTestIM(true);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const recipients: string[] = [];
  let owner = 'ou_old';
  defaultHttpInstance.defaults.adapter = async config => {
    const token = config.url?.endsWith('/tenant_access_token/internal');
    if (token) {
      entered.resolve();
      await resume.promise;
    } else {
      recipients.push(JSON.parse(config.data).receive_id);
    }
    const data = token ? { code: 0, tenant_access_token: crypto.randomUUID(), expire: 7200 }
      : { code: 0, data: { message_id: 'om_card' } };
    return { config, data, status: 200, statusText: 'OK', headers: {} };
  };
  await runInScope(im.scope, async () => {
    bindClient(credentials);
    const open = (id: string) => im.startStreamingText(id, 'working', { verifyDirectReply: async () => id === owner });
    const stale = open(owner);
    await entered.promise;
    expect(recipients).toEqual([]);
    owner = 'ou_current';
    const current = open(owner);
    resume.resolve();
    await expect(stale).rejects.toThrow();
    (await current).close();
    expect(recipients).toEqual(['ou_current']);
  });
});

it('keeps the four permission subjects from a refused group membership check', async () => {
  const im = createRestTestIM(true);
  const subjects = ['im:chat:readonly', 'im:chat', 'im:chat.group_info:readonly', 'im:chat.members:read'];
  defaultHttpInstance.defaults.adapter = async config => {
    if (config.url?.endsWith('/tenant_access_token/internal')) {
      return { config, data: { code: 0, tenant_access_token: 'fixture-token', expire: 3600 }, status: 200, statusText: 'OK', headers: {} };
    }
    expect(config.method).toBe('get');
    expect(config.url).toContain('/open-apis/im/v1/chats/oc_fixture/members/is_in_chat');
    const data = {
      code: 99991672,
      msg: 'One of these scopes is required. https://untrusted.example',
      error: { permission_violations: subjects.map(subject => ({ type: 'action_scope_required', subject })) },
    };
    throw Object.assign(new Error('permission denied'), { response: { status: 400, data } });
  };
  try {
    runInScope(im.scope, () => bindClient(credentials));
    const request = im.callApi({ method: 'GET', path: '/open-apis/im/v1/chats/oc_fixture/members/is_in_chat' });
    await expect(request).rejects.toMatchObject({
      code: 99991672, httpStatus: 400, missingPermissions: subjects,
      permissionApp: { service: 'feishu', appId: credentials.appId },
    });
    expect(inspect(await request.catch(error => error))).not.toContain('untrusted.example');
  } finally {
    await im.dispose();
  }
});

it.each([
  { service: 'feishu', status: 200, redact: false },
  { service: 'lark', status: 401, redact: false },
  { service: 'feishu', status: 200, redact: true },
  { service: 'lark', status: 401, redact: true },
] as const)('refreshes a rejected history token once ($service HTTP $status, redact=$redact)', async ({ service, status, redact }) => {
  const im = createRestTestIM(redact);
  const used: string[] = [];
  let exchanges = 0;
  let rejectThrough = 0;
  let failureCode = 99991663;
  let failureStatus: number = status;
  defaultHttpInstance.defaults.adapter = async config => {
    const url = new URL(config.url!);
    expect(url.hostname).toBe(service === 'feishu' ? 'open.feishu.cn' : 'open.larksuite.com');
    const ok = (data: object) => ({ config, data, status: 200, statusText: 'OK', headers: {} });
    if (url.pathname.endsWith('/tenant_access_token/internal')) {
      return ok({ code: 0, tenant_access_token: 'fixture-token-' + ++exchanges, expire: 3600 });
    }
    expect(config.method).toBe('get');
    if (url.pathname.endsWith('/chats/oc_fixture')) return ok({ code: 99991663 });
    expect(url.pathname).toBe('/open-apis/im/v1/messages');
    const bearer = config.headers.get('Authorization');
    used.push(String(bearer));
    if (Number(String(bearer).split('-').at(-1)) <= rejectThrough) {
      const data = { code: failureCode, msg: 'synthetic failure' };
      if (failureStatus === 200) return ok(data);
      throw Object.assign(new Error('synthetic HTTP failure'), { response: { status: failureStatus, data } });
    }
    return ok({ code: 0, data: { items: [] } });
  };
  const read = () => im.fetchChatHistoryPage({ chatId: 'oc_fixture' });
  try {
    runInScope(im.scope, () => bindClient({ ...credentials, service }));
    await read();
    await read();
    expect(exchanges).toBe(1);
    rejectThrough = 1;
    await expect(read()).resolves.toMatchObject({ messages: [] });
    expect(used.map(bearer => bearer.at(-1))).toEqual(['1', '1', '1', '2']);
    rejectThrough = 3;
    await expect(read()).rejects.toThrow();
    expect(exchanges).toBe(3);
    expect(used.map(bearer => bearer.at(-1))).toEqual(['1', '1', '1', '2', '2', '3']);
    await expect(read()).resolves.toMatchObject({ messages: [] });
    expect(exchanges).toBe(4);
    rejectThrough = 4;
    for (const [code, status] of [[99991668, 401], [99991672, 403], [99991663, 403]]) {
      failureCode = code;
      failureStatus = status;
      await expect(read()).rejects.toMatchObject({ response: { status, data: { code } } });
    }
    expect(exchanges).toBe(4);
    expect(used.slice(-3)).toEqual(Array(3).fill('Bearer fixture-token-4'));
    await expect(im.getChatName('oc_fixture')).resolves.toBeNull();
    rejectThrough = 0;
    await read();
    expect(exchanges).toBe(4);
  } finally {
    await im.dispose();
  }
});

it('retries a rejected token only at the next legacy topic delivery', async () => {
  const im = createRestTestIM(true, vi.fn(), new Map());
  im.enableScheduledTopicUpgrade();
  const lookup = vi.fn();
  defaultHttpInstance.defaults.adapter = async config => {
    const url = new URL(config.url!);
    const ok = (data: object) => ({ config, data, status: 200, statusText: 'OK', headers: {} });
    if (url.pathname.endsWith('/tenant_access_token/internal'))
      return ok({ code: 0, tenant_access_token: 'fixture-token', expire: 3600 });
    expect(url.pathname).toBe('/open-apis/im/v1/messages');
    lookup(config.params);
    if (lookup.mock.calls.length === 1) return ok({ code: 99991663 });
    return ok({ code: 0, data: { items: [{ message_id: 'om_reply', thread_id: 'omt_topic', chat_id: 'oc_fixture' }] } });
  };
  try {
    runInScope(im.scope, () => bindClient(credentials));
    const resolve = () => im.resolveGroupTopicReplyAnchor('g/oc_fixture/omt_topic', undefined, async () => 1);
    await expect(resolve()).resolves.toBeUndefined();
    expect(lookup).toHaveBeenCalledTimes(1);
    await expect(resolve()).resolves.toBe('om_reply');
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(lookup).toHaveBeenNthCalledWith(2, {
      container_id_type: 'thread', container_id: 'omt_topic', page_size: 1,
    });
  } finally {
    await im.dispose();
  }
});

it.each([200, 401])('discards a rejected topic detail token for the next delivery (HTTP %s)', async status => {
  const im = createRestTestIM(true, vi.fn(), new Map());
  const lane = 'g/oc_fixture/omt_topic';
  const message = { message_id: 'om_root', thread_id: 'omt_topic', chat_id: 'oc_fixture' };
  const used: string[] = [];
  let exchanges = 0;
  defaultHttpInstance.defaults.adapter = async config => {
    const url = new URL(config.url!);
    const ok = (data: object) => ({ config, data, status: 200, statusText: 'OK', headers: {} });
    if (url.pathname.endsWith('/tenant_access_token/internal'))
      return ok({ code: 0, tenant_access_token: 'fixture-token-' + ++exchanges, expire: 3600 });
    expect(config.method).toBe('get');
    expect(url.pathname).toBe('/open-apis/im/v1/messages/om_root');
    const bearer = String(config.headers.get('Authorization'));
    used.push(bearer);
    if (bearer === 'Bearer fixture-token-1') {
      const data = { code: 99991663 };
      if (status === 200) return ok(data);
      throw Object.assign(new Error('token rejected'), { response: { status, data } });
    }
    return ok({ code: 0, data: { items: [message] } });
  };
  try {
    runInScope(im.scope, () => {
      bindClient(credentials);
      rememberTopicRoot(lane, message.message_id);
    });
    await expect(im.resolveGroupTopicReplyAnchor(lane)).resolves.toBeUndefined();
    expect(used).toEqual(['Bearer fixture-token-1']);
    expect(exchanges).toBe(1);
    await expect(im.resolveGroupTopicReplyAnchor(lane)).resolves.toBe(message.message_id);
    expect(used).toEqual(['Bearer fixture-token-1', 'Bearer fixture-token-2']);
    expect(exchanges).toBe(2);
  } finally {
    await im.dispose();
  }
});

it('shares one token exchange for overlapping rejections and keeps the newer binding after a late response', async () => {
  const im = createRestTestIM(true);
  const firstTwoStarted = Promise.withResolvers<void>();
  const releaseFirstTwo = Promise.withResolvers<void>();
  const late = [0, 1].map(() => ({
    started: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  }));
  const exchanges: string[] = [];
  const requests: string[] = [];
  let simultaneous = 0;
  let reject = false;
  defaultHttpInstance.defaults.adapter = async config => {
    const url = new URL(config.url!);
    const ok = (data: object) => ({ config, data, status: 200, statusText: 'OK', headers: {} });
    if (url.pathname.endsWith('/tenant_access_token/internal')) {
      exchanges.push(url.hostname + ':' + JSON.parse(config.data).app_secret);
      return ok({ code: 0, tenant_access_token: 'fixture-token-' + exchanges.length, expire: 3600 });
    }
    const bearer = String(config.headers.get('Authorization'));
    requests.push(bearer);
    const delayed = config.params.container_id === 'oc_late_same' ? late[0]
      : config.params.container_id === 'oc_late_old' ? late[1] : undefined;
    if (delayed && bearer.endsWith(delayed === late[0] ? '-1' : '-2')) {
      delayed.started.resolve();
      await delayed.release.promise;
      return ok({ code: 99991663 });
    }
    if (reject && bearer.endsWith('-1')) {
      if (++simultaneous === 2) firstTwoStarted.resolve();
      await releaseFirstTwo.promise;
      return ok({ code: 99991663 });
    }
    return ok({ code: 0, data: { items: [] } });
  };
  const read = (chatId = 'oc_fixture') => im.fetchChatHistoryPage({ chatId });
  try {
    runInScope(im.scope, () => bindClient(credentials));
    await read();
    const lateSame = read('oc_late_same');
    await late[0].started.promise;
    reject = true;
    const overlapped = Promise.all([read(), read()]);
    await firstTwoStarted.promise;
    releaseFirstTwo.resolve();
    await overlapped;
    expect(exchanges).toEqual(['open.feishu.cn:fixture-only', 'open.feishu.cn:fixture-only']);
    late[0].release.resolve();
    await lateSame;
    expect(requests.map(bearer => bearer.at(-1))).toEqual(['1', '1', '1', '1', '2', '2', '2']);
    const lateOld = expect(read('oc_late_old')).rejects.toThrow('99991663');
    await late[1].started.promise;
    runInScope(im.scope, () => bindClient({ ...credentials, appSecret: 'rotated-fixture', service: 'lark' }));
    await read();
    late[1].release.resolve();
    await lateOld;
    await read();
    expect(exchanges).toEqual([
      'open.feishu.cn:fixture-only', 'open.feishu.cn:fixture-only', 'open.larksuite.com:rotated-fixture',
    ]);
    expect(requests.slice(-3).map(bearer => bearer.at(-1))).toEqual(['2', '3', '3']);
  } finally {
    releaseFirstTwo.resolve();
    for (const delayed of late) delayed.release.resolve();
    await im.dispose();
  }
});

it.each(['sendText', 'replyText'] as const)('invalidates a rejected %s token without replaying the write', async method => {
  const im = createRestTestIM(true);
  let exchanges = 0;
  const writes: string[] = [];
  defaultHttpInstance.defaults.adapter = async config => {
    const url = new URL(config.url!);
    const ok = (data: object) => ({ config, data, status: 200, statusText: 'OK', headers: {} });
    if (url.pathname.endsWith('/tenant_access_token/internal')) {
      return ok({ code: 0, tenant_access_token: 'fixture-token-' + ++exchanges, expire: 3600 });
    }
    const bearer = String(config.headers.get('Authorization'));
    const { content } = JSON.parse(config.data);
    writes.push(bearer + ':' + JSON.parse(content).text);
    if (writes.length === 1) {
      const data = { code: 99991663, msg: 'synthetic rejection' };
      if (method === 'sendText') return ok(data);
      throw Object.assign(new Error('synthetic HTTP failure'), { response: { status: 401, data } });
    }
    return ok({ code: 0, data: { message_id: 'om_sent' } });
  };
  try {
    runInScope(im.scope, () => bindClient(credentials));
    const target = method === 'sendText' ? 'ou_receiver' : 'om_source';
    await expect(im[method](target, 'first')).rejects.toThrow(
      method === 'sendText' ? 'no message_id' : 'Feishu platform request failed',
    );
    expect(exchanges).toBe(1);
    expect(writes).toEqual(['Bearer fixture-token-1:first']);
    await expect(im[method](target, 'second')).resolves.toMatchObject({ messageId: 'om_sent' });
    expect(exchanges).toBe(2);
    expect(writes).toEqual(['Bearer fixture-token-1:first', 'Bearer fixture-token-2:second']);
  } finally {
    await im.dispose();
  }
});

it.each([
  { service: 'feishu', status: 200, code: 99991663, terminal: 'answer' },
  { service: 'lark', status: 401, code: 99991663, terminal: 'error' },
  { service: 'feishu', status: 400, code: 230002, terminal: 'answer' },
  { service: 'lark', status: 200, code: 230002, terminal: 'error' },
  { service: 'feishu', status: 200, code: 99991663, terminal: 'process' },
  { service: 'lark', status: 400, code: 230002, terminal: 'plan' },
  { service: 'feishu', status: 401, code: 99991663, terminal: 'revoked-plan' },
  { service: 'lark', status: 200, code: 230002, terminal: 'closed-plan' },
  { service: 'feishu', status: 200, code: 99991663, terminal: 'revoked' },
  { service: 'lark', status: 401, code: 99991663, terminal: 'rebound' },
] as const)('guards final delivery after a rejected placeholder ($service $status $terminal)', async ({ service, status, code, terminal }) => {
  const im = createRestTestIM(true, vi.fn(), new Map());
  let current = true;
  let exchanges = 0;
  const posts: Array<{ receive_id: string; content: string }> = [];
  defaultHttpInstance.defaults.adapter = async config => {
    const url = new URL(config.url!);
    const ok = (data: object) => ({ config, data, status: 200, statusText: 'OK', headers: {} });
    if (url.pathname.endsWith('/tenant_access_token/internal')) {
      exchanges++;
      if ((terminal === 'revoked' || terminal === 'revoked-plan') && exchanges === 2) current = false;
      return ok({ code: 0, tenant_access_token: crypto.randomUUID(), expire: 3600 });
    }
    expect(url.pathname).toBe('/open-apis/im/v1/messages');
    expect(config.method).toBe('post');
    posts.push(JSON.parse(config.data));
    if (posts.length === 1) {
      if (status === 200) return ok({ code });
      throw Object.assign(new Error('rejected'), { response: { status, data: { code } } });
    }
    return ok({ code: 0, data: { message_id: 'om_final' } });
  };
  try {
    await runInScope(im.scope, async () => {
      bindClient({ ...credentials, service });
      expect(tryClaimOwner('ou_receiver')).toBe(true);
      const handle = await im.startStreamingText('ou_receiver', 'waiting', { verifyDirectReply: async () => current });
      vi.useFakeTimers();
      try {
        handle.append('intermediate-draft');
        await vi.advanceTimersByTimeAsync(2000);
        handle.replace('intermediate');
        await vi.advanceTimersByTimeAsync(2000);
      } finally {
        vi.useRealTimers();
      }
      expect(posts).toHaveLength(1);
      if (terminal === 'rebound') {
        clear();
        expect(tryClaimOwner('ou_receiver')).toBe(true);
      }
      if (terminal === 'closed-plan') handle.close();
      const valid = terminal === 'answer' || terminal === 'error' || terminal === 'plan' || terminal === 'process';
      const body = 'terminal-' + terminal;
      const plan = { title: 'Steps', items: [{ content: body, status: 'completed' }] } as const;
      const options = terminal === 'process' ? { process: { title: 'Summary', lines: [], plan } }
        : terminal.endsWith('plan') ? { plan } : undefined;
      const finalText = options ? '' : body;
      expect(await handle.finalizeDelivered!(finalText, options)).toBe(valid);
      expect(await handle.finalizeDelivered!(finalText, options)).toBe(false);
      expect(posts.map(p => p.receive_id)).toEqual(valid ? ['ou_receiver', 'ou_receiver'] : ['ou_receiver']);
      expect(posts.filter(p => p.content.includes(body))).toHaveLength(valid ? 1 : 0);
      if (terminal === 'process') expect(posts[1]?.content).toContain('Summary');
      expect(posts.every(p => !p.content.includes('intermediate'))).toBe(true);
      expect(exchanges).toBe(code === 99991663 && terminal !== 'rebound' ? 2 : 1);
    });
  } finally {
    await im.dispose();
  }
});

it.each([
  { status: 503, data: { code: 99991663 } },
  { status: 400, data: { code: 230002, data: { message_id: 'om_possible' } } },
  { status: 200, data: { code: 99991672, data: { message_id: 'om_possible' } } },
  { status: 200, data: { code: 0 } },
  { status: 400, data: {} },
] as const)('never retries an ambiguous placeholder ($status, $data)', async ({ status, data }) => {
  const im = createRestTestIM(true, vi.fn(), new Map());
  let posts = 0;
  defaultHttpInstance.defaults.adapter = async config => {
    const ok = (payload: object) => ({ config, data: payload, status: 200, statusText: 'OK', headers: {} });
    if (config.url?.endsWith('/tenant_access_token/internal')) {
      return ok({ code: 0, tenant_access_token: crypto.randomUUID(), expire: 3600 });
    }
    posts++;
    if (status === 200) return ok(data);
    throw Object.assign(new Error('unknown'), { response: { status, data } });
  };
  try {
    await runInScope(im.scope, async () => {
      bindClient(credentials);
      expect(tryClaimOwner('ou_receiver')).toBe(true);
      await expect(im.startStreamingText('ou_receiver', 'waiting', { verifyDirectReply: async () => true })).rejects.toThrow();
      expect(posts).toBe(1);
    });
  } finally {
    await im.dispose();
  }
});

it.each([
  { status: 400, hasReceipt: false, expectedAnswers: 1 },
  { status: 400, hasReceipt: true, expectedAnswers: 0 },
  { status: 503, hasReceipt: false, expectedAnswers: 0 },
])('rebuilds a group answer only after a definitive reply rejection (HTTP $status, receipt=$hasReceipt)', async ({
  status, hasReceipt, expectedAnswers,
}) => {
  const log = vi.fn();
  const im = createRestTestIM(true, log);
  const lane = 'g/oc_group';
  const marker = 'om_redacted_receipt';
  const creates: string[] = [];
  let replies = 0;
  defaultHttpInstance.defaults.adapter = async config => {
    const path = new URL(config.url!).pathname;
    const ok = (data: object) => ({ config, data, status: 200, statusText: 'OK', headers: {} });
    if (path.endsWith('/tenant_access_token/internal')) return ok({ code: 0, tenant_access_token: 'fixture', expire: 3600 });
    if (config.method === 'patch') return ok({ code: 230110 });
    if (path.endsWith('/om_question/reply')) {
      if (++replies === 1) return ok({ code: 0, data: { message_id: 'om_progress' } });
      const data = { code: 230011, data: hasReceipt ? { message_id: marker } : {} };
      throw { response: { status, data } };
    }
    const { receive_id, content } = JSON.parse(config.data);
    if (content.includes('group answer')) creates.push(receive_id);
    return ok({ code: 0, data: { message_id: 'om_created' } });
  };
  try {
    runInScope(im.scope, () => {
      bindClient(credentials);
      pushReplyAnchor(lane, 'om_question');
    });
    const turn = im.beginOutboundTurn(lane, 'om_question');
    const handle = await im.startStreamingText(lane, undefined, { turn });
    await handle.finalize('group answer');
    im.endOutboundTurn(turn);
    expect(replies).toBe(2);
    expect(creates).toEqual(expectedAnswers ? ['oc_group'] : []);
    expect(inspect(log.mock.calls, { depth: null })).not.toContain(marker);
  } finally {
    await im.dispose();
  }
});

it('rejects a malformed token before reading history and recovers on the next read', async () => {
  const appendLog = vi.fn();
  const im = createRestTestIM(true, appendLog);
  const secret = 'synthetic_malformed_app_secret';
  const rawBody = 'synthetic_malformed_response';
  const token = 'synthetic_recovered_bearer';
  let exchanges = 0;
  const historyBearers: unknown[] = [];
  defaultHttpInstance.defaults.adapter = async config => {
    const ok = (data: object) => ({ config, data, status: 200, statusText: 'OK', headers: {} });
    if (config.url?.endsWith('/tenant_access_token/internal')) {
      expect(JSON.parse(config.data).app_secret).toBe(secret);
      return ok(++exchanges === 1
        ? { code: 0, tenant_access_token: { rawBody }, msg: rawBody, expire: 3600 }
        : { code: 0, tenant_access_token: token, expire: 3600 });
    }
    expect(config.method).toBe('get');
    expect(config.url).toContain('/open-apis/im/v1/messages');
    const bearer = config.headers.get('Authorization');
    historyBearers.push(bearer);
    return ok(bearer === 'Bearer ' + token
      ? { code: 0, data: { items: [] } }
      : { code: 230001, msg: rawBody });
  };
  const read = () => im.fetchChatHistoryPage({ chatId: 'oc_fixture' });
  try {
    runInScope(im.scope, () => bindClient({ ...credentials, appSecret: secret }));
    const error = await read().catch((failure: unknown) => failure);
    expect({ exchanges, historyRequests: historyBearers.length }).toEqual({ exchanges: 1, historyRequests: 0 });
    expect(error).toMatchObject({ message: 'Feishu platform request failed' });
    expect(error).not.toHaveProperty('response');
    expect(error).not.toHaveProperty('config');
    await expect(read()).resolves.toMatchObject({ messages: [] });
    expect(exchanges).toBe(2);
    expect(historyBearers).toEqual(['Bearer ' + token]);
    await expect(read()).resolves.toMatchObject({ messages: [] });
    expect(exchanges).toBe(2);
    expect(historyBearers).toEqual(['Bearer ' + token, 'Bearer ' + token]);
    const diagnostics = inspect({ error, logs: appendLog.mock.calls }, { depth: null });
    for (const canary of [secret, rawBody, token]) expect(diagnostics).not.toContain(canary);
  } finally {
    await im.dispose();
  }
});

it('enforces requestGuard assertCurrent and propagates abort signal to Feishu HTTP requests', async () => {
  let valid = true;
  const controller = new AbortController();
  const secret = 'synthetic_guard_secret_canary';
  const im = createFeishuIM({
    secrets: { read: () => null, write: () => false, remove() {}, isAvailable: () => true },
    ipc: { handle() {}, broadcast() {}, throwIpcError: () => { throw new Error('Unexpected IPC'); } },
    paths: { feishuMediaDir: '' },
    httpPostForm: async () => { throw new Error('Unexpected form request'); },
  }, {
    ipc: false,
    redactRestErrors: true,
    requestGuard: {
      signal: controller.signal,
      assertCurrent() {
        controller.signal.throwIfAborted();
        if (!valid) throw new Error('FEISHU_GUARD_EXPIRED');
      },
    },
  });
  let messages = 0;
  let observedSignal: AbortSignal | undefined;
  const inflightEntered = Promise.withResolvers<void>();
  defaultHttpInstance.defaults.adapter = async config => {
    const ok = (data: object) => ({ config, data, status: 200, statusText: 'OK', headers: {} });
    const signal = config.signal as AbortSignal | undefined;
    expect(signal).toBeDefined();
    if (config.url?.endsWith('/tenant_access_token/internal')) {
      return ok({ code: 0, tenant_access_token: 'fixture-guard-token', expire: 3600 });
    }
    messages += 1;
    if (messages === 1) return ok({ code: 0, data: { message_id: 'om_first' } });
    observedSignal = signal;
    inflightEntered.resolve();
    return new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('canceled: ' + secret), { name: 'CanceledError', code: 'ERR_CANCELED', config }));
      }, { once: true });
    });
  };
  try {
    runInScope(im.scope, () => bindClient({ ...credentials, appSecret: secret }));
    await expect(im.sendText('ou_receiver', 'first')).resolves.toMatchObject({ messageId: 'om_first' });
    valid = false;
    await expect(im.sendText('ou_receiver', 'blocked')).rejects.toThrow('FEISHU_GUARD_EXPIRED');
    expect(messages).toBe(1);
    valid = true;
    const inflight = im.sendText('ou_receiver', 'inflight');
    await inflightEntered.promise;
    controller.abort();
    const abortError = await inflight.catch((err: unknown) => err);
    expect(observedSignal?.aborted).toBe(true);
    expect(abortError).toMatchObject({ code: 'ERR_CANCELED', message: 'Feishu platform request failed' });
    expect(inspect(abortError, { depth: 8 })).not.toContain(secret);
    await expect(im.sendText('ou_receiver', 'after-abort')).rejects.toThrow();
    expect(messages).toBe(2);
  } finally {
    await im.dispose();
  }
});
