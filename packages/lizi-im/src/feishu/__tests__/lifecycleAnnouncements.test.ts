import { afterEach, describe, expect, it, vi } from 'vitest';
import { reactToMessageAutomatically } from '../../channelIM.js';
import type { IMHost } from '../../types.js';
import { createFeishuIM, type FeishuIM } from '../index.js';
import * as outbound from '../outbound.js';
import { messages } from '../messages.js';
import { runInScope } from '../moduleScope.js';
import { stop } from '../wsClient.js';

type Handlers = Record<string, (data: unknown) => Promise<unknown>>;

const sdk = vi.hoisted(() => ({
  sockets: [] as Array<{ handlers: Handlers; close: ReturnType<typeof vi.fn> }>,
  create: vi.fn<(request: { data: { content: string; receive_id: string } }, appId: string) => Promise<{ data: { message_id: string } }>>(async () => ({
    data: { message_id: 'om_sent' },
  })),
}));

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Domain: { Feishu: 'feishu', Lark: 'lark' },
  LoggerLevel: { info: 'info' },
  Client: class {
    constructor(private options: { appId: string }) {}
    im = { v1: { message: { create: (request: Parameters<typeof sdk.create>[0]) => sdk.create(request, this.options.appId) } } };
  },
  EventDispatcher: class {
    handlers: Handlers = {};
    register(handlers: Handlers) {
      this.handlers = handlers;
      return this;
    }
  },
  WSClient: class {
    close = vi.fn();
    constructor(private options: { onReady(): void }) {}
    getConnectionStatus() {
      return { state: 'connected' };
    }
    async start({ eventDispatcher }: { eventDispatcher: { handlers: Handlers } }) {
      sdk.sockets.push({ handlers: eventDispatcher.handlers, close: this.close });
      this.options.onReady();
    }
  },
}));

const instances: FeishuIM[] = [];

function makeHost(prefix: string, enabled = true): IMHost {
  const values = new Map([
    [prefix + 'feishu_bot_app_id', 'cli_shared_bot'],
    [prefix + 'feishu_bot_app_secret', 'test-secret'],
    [prefix + 'feishu_bot_owner_open_id', 'ou_owner'],
    [prefix + 'feishu_bot_lifecycle_announcement', String(enabled)],
  ]);
  return {
    secrets: {
      read: (key) => values.get(key) ?? null,
      write: vi.fn((key, value) => {
        values.set(key, value);
        return true;
      }),
      remove: vi.fn((key) => { values.delete(key); }),
      isAvailable: () => true,
    },
    ipc: {
      handle: vi.fn(),
      broadcast: vi.fn(),
      throwIpcError: () => { throw new Error('invalid'); },
    },
    paths: { feishuMediaDir: '' },
    httpPostForm: vi.fn(async () => { throw new Error('Unexpected host HTTP request'); }),
    createLogger: () => ({
      trace: vi.fn(), debug: vi.fn(), info: vi.fn(),
      warn: vi.fn(), error: vi.fn(), fatal: vi.fn(),
    }),
  };
}

async function connect(host: IMHost, options: Parameters<typeof createFeishuIM>[1]) {
  const im = createFeishuIM(host, options);
  instances.push(im);
  await im.init();
  expect(im.getStatus().kind).toBe('connected');
  return im;
}

function sentTexts() {
  return sdk.create.mock.calls.map(([request]) => JSON.parse(request.data.content).text);
}

async function receive(socket: number, messageId: string, sender = 'ou_owner') {
  await sdk.sockets[socket].handlers['im.message.receive_v1']({
    sender: { sender_id: { open_id: sender } },
    message: {
      message_id: messageId,
      chat_id: 'oc_dm',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: 'hihi' }),
    },
  });
}

afterEach(async () => {
  for (const im of instances.splice(0)) await im.dispose();
  sdk.sockets.length = 0;
  sdk.create.mockClear();
});

describe('Feishu automatic replies', () => {
  it('keeps interactive cards available when minimal progress is enabled', async () => {
    const im = await connect(makeHost(''), { minimalProgressReplies: () => true });
    const sendInteractive = vi.spyOn(outbound, 'sendInteractive').mockResolvedValue({ messageId: 'om_approval' });
    const spec = { title: 'Confirmation', body: 'Approve this action?', buttons: [{ id: 'approve', label: 'Approve' }] };
    try {
      await im.sendInteractiveCard('ou_owner', spec);
      expect(sendInteractive).toHaveBeenCalledExactlyOnceWith('ou_owner', spec, undefined);
    } finally {
      sendInteractive.mockRestore();
    }
  });

  it.each([[true, true], [true, false], [false, true], [false, false]])(
    'keeps reactions=%s independent of progressCard=%s',
    async (reactions, progressCard) => {
      const im = await connect(makeHost(''), {
        reactionsEnabled: () => reactions,
        resultOnlyReplies: () => !progressCard,
        minimalProgressReplies: () => true,
        shouldAnnounceLifecycle: () => false,
      });
      const add = vi.spyOn(outbound, 'addReaction').mockResolvedValue('reaction-id');
      const send = vi.spyOn(outbound, 'sendCardRaw').mockResolvedValue({ messageId: 'om_new' });
      const patch = vi.spyOn(outbound, 'patchCardRaw').mockResolvedValue(undefined);
      try {
        const token = await reactToMessageAutomatically(im, 'om_question', 'Typing');
        expect(token).toBe(reactions ? 'reaction-id' : null);
        const stream = await im.startStreamingText('ou_owner');
        stream.replace('progress');
        expect(send).toHaveBeenCalledTimes(progressCard ? 1 : 0);
        await stream.finalize('answer');
        expect(send).toHaveBeenCalledTimes(1);
        expect(patch).toHaveBeenCalledTimes(progressCard ? 1 : 0);
        expect(add).toHaveBeenCalledTimes(reactions ? 1 : 0);
        expect(await im.reactToMessage('om_question', 'THUMBSUP')).toBe('reaction-id');
        expect(add).toHaveBeenLastCalledWith('om_question', 'THUMBSUP');
      } finally {
        add.mockRestore();
        send.mockRestore();
        patch.mockRestore();
      }
    },
  );
});

describe('Feishu lifecycle announcements across shared-profile instances', () => {
  it('announces a committed clear, but not a clear rejected by admission', async () => {
    const host = makeHost('');
    const im = await connect(host, { ipc: false });
    const refusal = new Error('fixture hold');
    await expect(im.clearCredentials(() => { throw refusal; })).rejects.toBe(refusal);
    expect(sdk.sockets[0].close).not.toHaveBeenCalled();
    expect(sentTexts()).toEqual([messages.lifecycle.online]);
    await im.clearCredentials(() => undefined);
    expect(sdk.sockets[0].close).toHaveBeenCalledOnce();
    expect(host.secrets.read('feishu_bot_app_id')).toBeNull();
    expect(sentTexts()).toEqual([messages.lifecycle.online, messages.lifecycle.offline]);
  });

  it.each(['cli_replacement', 'cli_shared_bot'])('sends replacement offline text only via the old client (app=%s)', async (appId) => {
    const host = makeHost('');
    const im = await connect(host, { ipc: false });
    const notice = Promise.withResolvers<{ data: { message_id: string } }>();
    sdk.create.mockReturnValueOnce(notice.promise);
    await expect(im.saveCredentials({
      appId, appSecret: 'fixture-replacement-secret', service: 'feishu', ownerOpenId: 'ou_replacement',
    }, () => undefined)).resolves.toEqual({ verdict: 'connected' });
    expect(sdk.sockets[0].close).toHaveBeenCalledOnce();
    expect(sdk.create).toHaveBeenNthCalledWith(2, expect.objectContaining({
      data: expect.objectContaining({ receive_id: 'ou_owner', content: JSON.stringify({ text: messages.lifecycle.offline }) }),
    }), 'cli_shared_bot');
    notice.reject(new Error('fixture offline delivery failed'));
    await receive(1, 'om_new_owner', 'ou_replacement');
    expect(sentTexts()).toEqual([messages.lifecycle.online, messages.lifecycle.offline, messages.lifecycle.online]);
  });

  it('pauses a configured connection without an offline notice and resumes it', async () => {
    const host = makeHost('', true);
    const im = await connect(host, { ipc: false, shouldAnnounceLifecycle: () => true });
    const onMessage = vi.fn();
    im.onMessage(onMessage);
    await im.pause();
    expect(sdk.sockets[0].close).toHaveBeenCalledOnce();
    expect(im.getStatus().kind).toBe('idle');
    expect(sentTexts()).toEqual([messages.lifecycle.online]);
    await im.reconnect();
    await receive(1, 'om_after_host_release');
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'hihi' }));
    expect(sentTexts()).not.toContain(messages.lifecycle.offlineNotice);
    expect(host.secrets.write).not.toHaveBeenCalled();
  });

  it.each(['', 'companion:'])('secondary exit keeps primary online without a false notice (prefix=%s)', async (secretKeyPrefix) => {
    const host = makeHost(secretKeyPrefix);
    const options = { secretKeyPrefix, ipc: false };
    const primary = await connect(host, options);
    const secondary = await connect(host, { ...options, shouldAnnounceLifecycle: () => false });
    await secondary.dispose();
    expect(sdk.sockets[1].close).toHaveBeenCalledOnce();
    expect(primary.getStatus().kind).toBe('connected');
    expect(sentTexts()).toEqual([messages.lifecycle.online]);

    const onMessage = vi.fn();
    primary.onMessage(onMessage);
    await receive(0, 'om_after_secondary_exit');
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'hihi' }));
    await primary.sendText('ou_owner', 'reply');
    await primary.dispose();
    expect(sentTexts()).toEqual([messages.lifecycle.online, 'reply', messages.lifecycle.offline]);
    expect(host.secrets.write).not.toHaveBeenCalled();
  });

  it.each(['', 'companion:'])('secondary logical stop and reconnect do not leave an offline-history warning (prefix=%s)', async (secretKeyPrefix) => {
    const host = makeHost(secretKeyPrefix);
    const secondary = await connect(host, { secretKeyPrefix, ipc: false, shouldAnnounceLifecycle: () => false });
    const onMessage = vi.fn();
    secondary.onMessage(onMessage);
    await receive(0, 'om_secondary');
    await secondary.sendText('ou_owner', 'secondary reply');
    await runInScope(secondary.scope, () => stop({ reason: 'test-logical-stop' }));
    expect(sdk.sockets[0].close).toHaveBeenCalledOnce();
    expect(secondary.getStatus().kind).toBe('idle');
    await secondary.reconnect();
    await receive(1, 'om_secondary_reconnected');
    expect(onMessage).toHaveBeenCalledTimes(2);
    expect(sentTexts()).not.toContain(messages.lifecycle.offlineNotice);
    await secondary.dispose();
    expect(sentTexts()).toEqual(['secondary reply']);
    expect(host.secrets.write).not.toHaveBeenCalled();
  });

  it.each([
    ['disabled before stop', false],
    ['disabled after stop', true],
  ] as const)('does not send the offline-history notice once announcements are off (%s)', async (_case, enabledAtStop) => {
    const host = makeHost('', enabledAtStop);
    const primary = await connect(host, { ipc: false, shouldAnnounceLifecycle: () => true });
    await runInScope(primary.scope, () => stop({ reason: 'test-logical-stop' }));
    if (enabledAtStop) primary.setLifecycleAnnouncement(false);
    await primary.reconnect();
    await receive(1, 'om_after_disabled_reconnect');
    expect(sentTexts()).not.toContain(messages.lifecycle.offlineNotice);
  });

  it('primary still respects a saved disabled announcement preference', async () => {
    const host = makeHost('', false);
    const primary = await connect(host, { ipc: false, shouldAnnounceLifecycle: () => true });
    await primary.dispose();
    expect(sentTexts()).toEqual([]);
    expect(host.secrets.write).not.toHaveBeenCalled();
  });
});
