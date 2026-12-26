import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { IMHost, IMMessageEvent } from '../types.js';
import { LocalWebhookReceiver } from '../localWebhook.js';
import { BlueBubblesApi, BLUEBUBBLES_MAX_BYTES, type BlueBubblesMessage } from './api.js';
import { BLUEBUBBLES_SECRET_KEYS, BlueBubblesIM } from './index.js';
import { UnsupportedInboundMediaError } from '../inboundKind.js';
import { BlueBubblesReceipts, type BlueBubblesState } from './state.js';

const connections: BlueBubblesIM[] = [];
afterEach(async () => { await Promise.all(connections.splice(0).map(im => im.dispose())); });
async function fixture(initialState: BlueBubblesState | null = null, media?: IMHost['media'], extraChat = false,
  files?: IMHost['files'], groups = false, api = new BlueBubblesApi('http://127.0.0.1:1', 'test-only')) {
  const secrets = new Map<string, string>();
  let saved: BlueBubblesState | null = initialState;
  let callbackUrl = '';
  let now = 1_000;
  const chat = { guid: groups ? 'any;+;example-group' : 'any;-;owner@example.test', participants: [{ address: 'owner@example.test', service: 'iMessage' }] };
  const otherChat = { guid: groups ? 'any;+;other-group' : 'any;-;other@example.test', participants: [{ address: 'other@example.test', service: 'iMessage' }] };
  const messages = new Map<string, BlueBubblesMessage>();
  vi.spyOn(api, 'info').mockResolvedValue({ server_version: '1.9.9' });
  vi.spyOn(api, 'chat').mockImplementation(async guid => guid === otherChat.guid ? otherChat : chat);
  vi.spyOn(api, 'history').mockImplementation(async (_chat, after, before) => [...messages.values()].filter(row => row.dateCreated >= after && row.dateCreated <= before));
  vi.spyOn(api, 'message').mockImplementation(async guid => {
    const message = messages.get(guid); if (!message) throw new Error('missing'); return message;
  });
  vi.spyOn(api, 'unregisterWebhook').mockResolvedValue(undefined);
  vi.spyOn(api, 'registerWebhook').mockImplementation(async url => { callbackUrl = url; });
  const send = vi.spyOn(api, 'sendText').mockResolvedValue({ guid: 'outbound' });
  const host: IMHost = {
    ...(media ? { media } : {}),
    ...(files ? { files } : {}),
    secrets: { read: key => secrets.get(key) ?? null, write: (key, value) => { secrets.set(key, value); return true; },
      readResult: key => secrets.has(key) ? { kind: 'value', value: secrets.get(key)! } : { kind: 'missing' },
      remove: key => { secrets.delete(key); }, isAvailable: () => true },
    ipc: { handle() {}, broadcast() {}, throwIpcError(_code, message): never { throw new Error(message); } },
    paths: { feishuMediaDir: 'unused' }, httpPostForm: async () => ({ status: 200, body: {} }),
  };
  const receiver = new LocalWebhookReceiver('127.0.0.1', 0);
  const storage = { read: () => saved, write: (state: BlueBubblesState) => { saved = structuredClone(state); } };
  const im = new BlueBubblesIM(host, { secretPrefix: 'test-', api: () => api,
    receiver: () => receiver, resolvePeers: async () => ['127.0.0.1'], now: () => now,
    storage });
  connections.push(im);
  const received: IMMessageEvent[] = [];
  im.onMessage(event => { received.push(event); });
  await im.saveCredentials({ serverUrl: api.origin, password: 'test-only', ownerAddress: 'owner@example.test',
    chatGuids: [chat.guid, ...(extraChat ? [otherChat.guid] : [])], listenHost: '127.0.0.1', listenPort: 18747 });
  const message = (guid: string, overrides: Partial<BlueBubblesMessage> = {}) => {
    now += 1;
    messages.set(guid, { guid, text: 'hello', isFromMe: false, dateCreated: now,
      chats: [chat], handle: { address: 'owner@example.test', service: 'iMessage' }, ...overrides });
  };
  const webhook = (guid: string, url = callbackUrl) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'new-message', data: { guid, text: 'forged payload', handle: { address: 'attacker' } } }) });
  return { im, api, host, storage, secrets, received, message, webhook, send, chat, otherChat, advance: (ms: number) => { now += ms; }, state: () => saved!, url: () => callbackUrl };
}

describe('BlueBubbles local ingress', () => {
  it('renders Markdown as readable lines before sending to Messages', async () => {
    const f = await fixture();
    const url = 'https://example.test/a_(b)?a=1&b=2#part';
    const plain = 'user_id_v2 #42 | 2 * 3 * 4 > 1 + 2';
    const code = '  **raw** | a_b = `x`';
    await f.im.sendMarkdownText(f.chat.guid, [
      '## **进度**', '> *今天*', '- __更新__', '- [详情](' + url + ')', '',
      '| 项目 | 状态 |', '| :--- | ---: |', '| A\\|B | **完成** |', '',
      plain, '```ts', code, '```',
    ].join('\n'));
    expect(f.send.mock.calls[0]![1]).toBe([
      '进度', '今天', '• 更新', '• 详情 ' + url, '', '项目 · 状态', 'A|B · 完成', '', plain, code,
    ].join('\n'));
  });

  it('keeps first-column symbols while converting list markers outside tables', async () => {
    const f = await fixture();
    const text = '正极 | 负极\n--- | ---\n+ | -\n- | +\n* | *\n\n+ |一\n- |二\n* |三';
    await f.im.sendMarkdownText(f.chat.guid, text);
    expect(f.send.mock.calls[0]![1]).toBe('正极 · 负极\n+ · -\n- · +\n* · *\n\n• |一\n• |二\n• |三');
  });

  it('separates inline link destinations from adjacent Chinese text', async () => {
    const f = await fixture();
    const url = 'https://example.org/guide?a=1&b=2#part';
    const text = '请按[文档](' + url + ')操作';
    await f.im.commitFinal({ userId: f.chat.guid, terminal: 'done', text });
    const sent = f.send.mock.calls[0]![1];
    expect(sent.match(/https?:\/\/\S+/g)).toEqual([url]);
    expect(sent).toBe('请按文档 ' + url + ' 操作');
  });

  it('keeps rows of missing values in a table body', async () => {
    const f = await fixture();
    await f.im.sendMarkdownText(f.chat.guid, '| A | B |\n| --- | --- |\n| 1 | 2 |\n| - | - |\n| 3 | 4 |');
    expect(f.send.mock.calls[0]![1]).toBe('A · B\n1 · 2\n- · -\n3 · 4');
  });

  it('distinguishes short table delimiters and missing values from list markers', async () => {
    const f = await fixture();
    const text = 'A | B\n- | -\na | b\n- | -\n\n- next';
    await f.im.commitFinal({ userId: f.chat.guid, terminal: 'done', text });
    expect(f.send.mock.calls[0]![1]).toBe('A · B\na · b\n- · -\n\n• next');
  });

  it('preserves every fenced line after a multiline link', async () => {
    const f = await fixture();
    await f.im.sendMarkdownText(f.chat.guid, '[详情](\nhttps://example.org\n)\n```js\nfirst\nlast\n```\nend');
    expect(f.send.mock.calls[0]![1]).toBe('详情 https://example.org\nfirst\nlast\nend');
  });

  it('keeps literal pipes and backslashes in inline code inside and outside tables', async () => {
    const f = await fixture();
    const text = '`a\\|b`\n\n| code | value |\n| --- | --- |\n| `a\\|b` | A\\|B |';
    await f.im.commitFinal({ userId: f.chat.guid, terminal: 'done', text });
    expect(f.send.mock.calls[0]![1]).toBe('a\\|b\n\ncode · value\na\\|b · A|B');
  });

  it('formats final replies while leaving plain and direct deliveries intact', async () => {
    const f = await fixture();
    const raw = '# **Status** `a*b*`';
    for (const text of [' ', ' NO_REPLY ', '```\n```', raw]) {
      await f.im.commitFinal({ userId: f.chat.guid, terminal: 'done', text });
    }
    await f.im.sendText(f.chat.guid, raw);
    await f.im.sendDirectDelivery(f.chat.guid, raw, 'raw-document');
    expect(f.send.mock.calls.map(call => call[1])).toEqual(['Status a*b*', raw, raw]);
  });

  it('holds only the formatted echo when a Markdown send is uncertain', async () => {
    const f = await fixture();
    const config = f.im.getEditableConfig();
    await f.im.updateCredentials({ ...config, selfAccountAddresses: { [f.chat.guid]: config.ownerAddress } });
    f.send.mockRejectedValueOnce(new Error('response lost'));
    await expect(f.im.sendMarkdownText(f.chat.guid, '**hello**')).rejects.toThrow('BLUEBUBBLES_SEND_UNKNOWN');
    f.message('echo', { isFromMe: true, handle: undefined, text: 'hello' });
    f.message('manual', { isFromMe: true, handle: undefined, text: '**hello**' });
    await f.im.reconcile();
    expect(f.received.map(event => event.messageId)).toEqual(['manual']);
    expect(f.state().inbox.echo.state).toBe('pending');
  });

  it('reuses direct delivery receipts and leaves an uncertain send pending on retry', async () => {
    const f = await fixture(null, undefined, true);
    const text = 'QA morning report — 17°C';
    const send = (id: string) => f.im.sendDirectDelivery(f.chat.guid, text, id);
    await expect(send('first-document')).resolves.toEqual({ messageId: 'outbound' });
    await expect(send('first-document')).resolves.toEqual({ messageId: 'outbound' });
    await expect(f.im.sendDirectDelivery(f.otherChat.guid, text, 'first-document')).rejects.toThrow('BLUEBUBBLES_SEND_UNKNOWN');
    await expect(f.im.sendDirectDelivery('any;+;group', text, 'first-document')).rejects.toThrow('BLUEBUBBLES_DIRECT_CHAT_REQUIRED');
    f.send.mockRejectedValueOnce(new Error('lost response'));
    await expect(send('second-document')).rejects.toThrow('BLUEBUBBLES_SEND_UNKNOWN');
    const restored = await fixture(f.state(), undefined, true);
    await expect(restored.im.sendDirectDelivery(f.chat.guid, text, 'second-document')).rejects.toThrow('BLUEBUBBLES_SEND_UNKNOWN');
    expect(f.send.mock.calls.map(([chat]) => chat)).toEqual([f.chat.guid, f.chat.guid]);
    expect(restored.send).not.toHaveBeenCalled();
  });

  it('keeps confirmed parent lookups scoped through duplicate receipts and a failed echo', async () => {
    const f = await fixture(null, undefined, true, undefined, true);
    const receipts = new BlueBubblesReceipts(f.storage, 1_000);
    const sent = { chatId: f.chat.guid, state: 'sent' as const, messageId: 'confirmed-parent' };
    receipts.outgoing('first', sent);
    receipts.outgoing('second', sent);
    const restored = new BlueBubblesReceipts(f.storage, 1_000);
    expect(restored.hasSentMessage(f.chat.guid, sent.messageId)).toBe(true);
    expect(restored.hasSentMessage(f.otherChat.guid, sent.messageId)).toBe(false);
    restored.recordEcho(f.chat.guid, sent.messageId, 'first', true);
    expect(restored.hasSentMessage(f.chat.guid, sent.messageId)).toBe(true);
    restored.recordEcho(f.chat.guid, sent.messageId, 'second', true);
    expect(restored.hasSentMessage(f.chat.guid, sent.messageId)).toBe(false);
    expect(new BlueBubblesReceipts(f.storage, 1_000).hasSentMessage(f.chat.guid, sent.messageId)).toBe(false);
  });

  it('loads selected history and the inline reply from the connected chat, including image-only messages', async () => {
    const cacheImage = vi.fn(async ({ token }: { token: string }) => ({ absPath: `/media/${token}`, url: `cindy-media://${token}` }));
    const f = await fixture(null, { cacheImage, getCachedImage: async () => null, resolveMediaUrl: () => null }, true);
    const photo = (guid: string) => ({ guid, transferName: guid + '.png', mimeType: 'image/png' });
    f.message('a', { text: '', attachments: [photo('one'), photo('two')] });
    f.message('b', { attachments: [photo('two'), photo('missing'), photo('three')] });
    f.message('elsewhere', { chats: [f.otherChat], attachments: [photo('private')] });
    f.message('question', { threadOriginatorGuid: 'a' });
    const download = vi.spyOn(f.api, 'download').mockImplementation(async id => {
      if (id === 'missing') throw new Error('unavailable');
      return new Uint8Array([1]);
    });
    await f.webhook('question');
    await vi.waitFor(() => expect(f.received).toHaveLength(1));
    const event = f.received[0]!;
    expect(event.imessageReplyGuid).toBe('a');
    const result = await f.im.contextMedia(event, ['elsewhere', 'a', 'b']);
    expect(result.reply?.messageId).toBe('a');
    expect(result.attachments.map(file => [file.kind, file.originalName])).toEqual([
      ['image', 'one.png'], ['image', 'two.png'], ['image', 'three.png']]);
    expect(result.unavailable).toEqual(['missing.png', '原消息不可用']);
    expect(download.mock.calls.map(([id]) => id)).toEqual(['one', 'two', 'missing', 'three']);
  });

  it.each(['image', 'file'] as const)('counts only delivered %s history attachments toward the remaining slot', async kind => {
    const stored = (id: string) => ({ absPath: `/media/${id}`, url: `cindy-media://${id}`, mimeType: 'image/png', discard: async () => {} });
    const cacheImage = vi.fn(async ({ token }: { token: string }) => stored(token.endsWith(':duplicate') ? 'current' : 'new'));
    const f = await fixture(null, { cacheImage, getCachedImage: async () => null, resolveMediaUrl: () => null }, false,
      { stage: async ({ fileName }) => stored(fileName === 'duplicate.txt' ? 'current' : 'new') });
    const ext = kind === 'image' ? 'png' : 'txt';
    f.message('root', { attachments: ['duplicate', 'failed', 'new'].map(guid =>
      ({ guid, transferName: `${guid}.${ext}`, mimeType: kind === 'image' ? 'image/png' : 'text/plain' })) });
    f.message('question', { threadOriginatorGuid: 'root' });
    const download = vi.spyOn(f.api, 'download').mockImplementation(async guid => {
      if (guid === 'failed') throw new Error('temporary failure');
      return new Uint8Array([1]);
    });
    await f.webhook('question');
    await vi.waitFor(() => expect(f.received).toHaveLength(1));
    const event = { ...f.received[0]!, attachments: Array.from({ length: kind === 'image' ? 5 : 3 }, (_, index) =>
      ({ ...stored(index === 0 ? 'current' : `current-${index}`), kind, originalName: `current.${ext}` })) };
    const result = await f.im.contextMedia(event, []);
    expect(result.attachments.map(item => item.originalName)).toEqual([`new.${ext}`]);
    expect(result.unavailable).toEqual([`failed.${ext}`]);
    expect(download.mock.calls.map(([id]) => id)).toEqual(['duplicate', 'failed', 'new']);
  });

  it('reuses cached reply images after chat validation without pinning or downloading again', async () => {
    const cached = { absPath: '/media/cached.png', url: 'cindy-media://cached', mimeType: 'image/png' };
    const getCachedImage = vi.fn(async () => cached);
    const cacheImage = vi.fn();
    const f = await fixture(null, { getCachedImage, cacheImage, resolveMediaUrl: () => null }, true);
    const image = { guid: 'photo', transferName: 'cached.png', mimeType: 'image/png' };
    f.message('root', { attachments: [image] });
    f.message('private', { chats: [f.otherChat], attachments: [image] });
    f.message('question', { threadOriginatorGuid: 'root' });
    const download = vi.spyOn(f.api, 'download').mockRejectedValue(new Error('offline'));
    await f.webhook('question');
    await vi.waitFor(() => expect(f.received).toHaveLength(1));
    const result = await f.im.contextMedia(f.received[0]!, ['private']);
    expect(result.attachments).toEqual([{ ...cached, kind: 'image', originalName: 'cached.png' }]);
    expect(result.unavailable).toEqual(['原消息不可用']);
    expect(getCachedImage).toHaveBeenCalledOnce();
    expect(getCachedImage).toHaveBeenCalledWith('imessage', `${f.im.botContextId}:photo`,
      { staging: true, shouldReuse: expect.any(Function) });
    expect(download).not.toHaveBeenCalled();
    expect(cacheImage).not.toHaveBeenCalled();
  });

  it('invokes group replies only for a direct parent confirmed sent by this connection in this chat', async () => {
    const f = await fixture(null, undefined, true, undefined, true);
    f.im.onMessage(event => event.delivery?.accept());
    const another = await fixture(null, undefined, false, undefined, true);
    f.send.mockResolvedValueOnce({ guid: 'direct-parent' });
    await f.im.sendText(f.chat.guid, 'confirmed');
    another.send.mockResolvedValueOnce({ guid: 'other-connection-parent' });
    await another.im.sendText(another.chat.guid, 'other connection');
    const receipts = new BlueBubblesReceipts(f.storage, 1_000);
    receipts.outgoing('unknown-attempt', { chatId: f.chat.guid, state: 'unknown', messageId: 'unknown-parent' });
    receipts.outgoing('pending-attempt', { chatId: f.chat.guid, state: 'sending', messageId: 'pending-parent' });
    await f.im.init();

    f.message('direct', { replyToGuid: 'direct-parent' });
    f.message('both', { replyToGuid: 'direct-parent', text: '@Cindy help' });
    f.message('nested', { replyToGuid: 'other-member-parent', threadOriginatorGuid: 'direct-parent' });
    f.message('root-only', { threadOriginatorGuid: 'direct-parent' });
    f.message('cross-chat', { replyToGuid: 'direct-parent', chats: [f.otherChat] });
    f.message('other-connection', { replyToGuid: 'other-connection-parent' });
    f.message('unknown', { replyToGuid: 'unknown-parent' });
    f.message('pending', { replyToGuid: 'pending-parent' });
    f.message('plain-text', { text: '@Cindy help' });
    f.message('quote-text', { text: '> @Cindy help' });
    f.message('not-allowed', { replyToGuid: 'direct-parent', chats: [{ guid: 'any;+;not-allowed' }] });
    await Promise.all([f.webhook('direct'), f.webhook('both'), f.webhook('direct'), f.webhook('both')]);
    await f.im.reconcile();
    await f.im.reconcile();
    expect(f.received.filter(event => event.invoked).map(event => event.messageId).sort()).toEqual(['both', 'direct', 'plain-text']);
    expect(f.received.filter(event => event.ambient).map(event => event.messageId).sort()).toEqual([
      'cross-chat', 'nested', 'other-connection', 'pending', 'quote-text', 'root-only', 'unknown',
    ]);
    expect(f.state().inbox['not-allowed']?.state).toBe('ignored');
  });

  it('uses only the connected server’s verified address for native mentions and falls back safely when unavailable', async () => {
    const f = await fixture(null, undefined, false, undefined, true);
    f.im.onMessage(event => event.delivery?.accept());
    vi.mocked(f.api.info).mockResolvedValue({ private_api: true, helper_connected: true });
    const account = vi.spyOn(f.api, 'iMessageAccount').mockResolvedValue({ vetted_aliases: [
      { Alias: 'Partner@example.test' }, { Alias: '+15551234567' }, { Alias: 'Display Name' }, null,
    ] });
    const mention = (address: string) => [{ runs: [] }, { runs: [null, { attributes: {} }, {
      attributes: { __kIMMentionConfirmedMention: address },
    }] }];
    f.message('unconfigured-address', { attributedBody: mention('partner@example.test') });
    await f.im.reconcile();
    expect(f.received.at(-1)).toMatchObject({ messageId: 'unconfigured-address', ambient: true });
    expect(account).not.toHaveBeenCalled();
    await f.im.updateCredentials({ ...f.im.getEditableConfig(), mentionAddress: 'Partner@example.test' });
    f.message('right-address', { text: 'Partner help', attributedBody: mention('partner@example.test') });
    f.message('unbound-alias', { attributedBody: mention('+15551234567') });
    f.message('wrong-person', { text: 'Partner help', attributedBody: mention('another@example.test') });
    f.message('wrong-phone', { attributedBody: mention('+15551234568') });
    f.message('configured-owner', { attributedBody: mention('owner@example.test') });
    f.message('display-name', { attributedBody: mention('Display Name') });
    f.message('bold-text', { text: 'Partner help', attributedBody: [{ runs: [{ attributes: { bold: true } }] }] });
    await f.im.reconcile();
    expect(f.received.filter(event => event.invoked).map(event => event.messageId)).toEqual(['right-address']);
    expect(f.received.filter(event => event.ambient)).toHaveLength(7);

    await f.im.updateCredentials({ ...f.im.getEditableConfig(), mentionAddress: '+15551234567' });
    f.message('bound-phone', { attributedBody: mention('+15551234567') });
    await f.im.reconcile();
    expect(f.received.at(-1)).toMatchObject({ messageId: 'bound-phone', invoked: true });
    account.mockRejectedValue(new Error('helper unavailable'));
    f.message('unverified-address', { attributedBody: mention('+15551234567') });
    f.message('text-still-works', { text: '@Cindy help' });
    await f.im.reconcile();
    expect(f.received.at(-2)).toMatchObject({ messageId: 'unverified-address', ambient: true, invoked: false });
    expect(f.received.at(-1)).toMatchObject({ messageId: 'text-still-works', ambient: false, invoked: true });
  });

  it.each([false, true])('finalizes excluded pending receipts only after the edit commits (write fails: %s)', async failWrite => {
    const f = await fixture(null, undefined, true);
    const original = f.im.getEditableConfig();
    const originalCursor = f.state().cursors[f.chat.guid];
    f.message('excluded-pending', { chats: [f.otherChat], dateCreated: 1001 });
    f.message('included-pending', { dateCreated: 1002 });
    f.advance(100);
    f.state().inbox['excluded-pending'] = { receivedAt: 1001, state: 'pending' };
    f.state().inbox['included-pending'] = { receivedAt: 1002, state: 'pending' };
    const write = f.storage.write;
    let failed = false;
    vi.spyOn(f.storage, 'write').mockImplementation(state => {
      if (failWrite && !failed && state.cursors[f.chat.guid] > originalCursor) {
        failed = true;
        throw new Error('receipt disk failure');
      }
      write(state);
    });
    const update = f.im.updateCredentials({ ...original, chatGuids: [f.chat.guid] });
    if (failWrite) await expect(update).rejects.toThrow('BLUEBUBBLES_UPDATE_FAILED');
    else await update;
    await f.im.reconcile();
    expect(failed).toBe(failWrite);
    expect(f.im.getStatus().kind).toBe('connected');
    expect(f.im.getEditableConfig().chatGuids).toEqual(failWrite ? original.chatGuids : [f.chat.guid]);
    expect(f.state().inbox['excluded-pending'].state).toBe(failWrite ? 'accepted' : 'ignored');
    expect(f.received.map(event => event.messageId)).toEqual(failWrite ? ['excluded-pending', 'included-pending'] : ['included-pending']);
    await f.im.dispose(); await f.im.init();
    expect(f.received).toHaveLength(failWrite ? 2 : 1);
  });

  it.each([false, true])('dispatches owner commands only after the edit settles (recovery write fails: %s)', async failWrite => {
    const f = await fixture();
    const original = f.im.getEditableConfig();
    const originalCursor = f.state().cursors[f.chat.guid];
    for (const [id, time] of [['owner-new', 1001], ['owner-stop', 1002]] as const) {
      f.message(id, { text: id === 'owner-new' ? '/new' : '/stop', dateCreated: time });
      f.state().inbox[id] = { receivedAt: time, state: 'pending' };
    }
    f.advance(100);
    let inCandidate = false, failed = false;
    const candidateDeliveries: IMMessageEvent[] = [];
    f.im.onMessage(event => { if (inCandidate) candidateDeliveries.push(event); });
    const save = f.im.saveCredentials.bind(f.im);
    vi.spyOn(f.im, 'saveCredentials').mockImplementation(async input => {
      inCandidate = true;
      try { await save(input); } finally { inCandidate = false; }
    });
    const write = f.storage.write;
    vi.spyOn(f.storage, 'write').mockImplementation(state => {
      if (failWrite && !failed && state.cursors[f.chat.guid] > originalCursor) {
        failed = true; throw new Error('receipt disk failure');
      }
      write(state);
    });
    const update = f.im.updateCredentials({ ...original, ownerAddress: 'replacement@example.test' });
    if (failWrite) await expect(update).rejects.toThrow('BLUEBUBBLES_UPDATE_FAILED');
    else await update;
    await f.im.reconcile();
    expect(candidateDeliveries).toEqual([]);
    expect(failed).toBe(failWrite);
    expect(f.im.getStatus().kind).toBe('connected');
    expect(f.im.getEditableConfig().ownerAddress).toBe(failWrite ? original.ownerAddress : 'replacement@example.test');
    expect(f.received.map(event => [event.messageId, event.speaker?.isOwner])).toEqual([
      ['owner-new', failWrite], ['owner-stop', failWrite],
    ]);
    await f.im.dispose(); await f.im.init();
    expect(f.received).toHaveLength(2);
  });

  it('persists a new chat activation boundary without resetting existing history', async () => {
    const f = await fixture();
    const original = f.im.getEditableConfig();
    const oldCursor = f.state().cursors[f.chat.guid];
    f.message('existing-missed', { dateCreated: 2000 });
    f.message('new-chat-old-command', { chats: [f.otherChat], dateCreated: 2000, text: '/new' });
    f.advance(10_000);
    const history = vi.mocked(f.api.history).getMockImplementation()!;
    vi.mocked(f.api.history).mockImplementation(async (chat, after, before, offset) =>
      (await history(chat, after, before, offset)).filter(message => message.chats?.some(row => row.guid === chat)));
    await f.im.updateCredentials({ ...original, chatGuids: [...original.chatGuids, f.otherChat.guid] });
    expect(f.state().activatedAt).toBe(1000);
    expect(f.state().chatActivatedAt?.[f.otherChat.guid]).toBeGreaterThan(2000);
    expect(f.state().chatActivatedAt?.[f.chat.guid]).toBeUndefined();
    expect(f.state().cursors[f.chat.guid]).toBeGreaterThanOrEqual(oldCursor);
    expect(f.received.map(event => event.messageId)).toEqual(['existing-missed']);
    await f.webhook('new-chat-old-command');
    await f.im.reconcile();
    expect(f.state().inbox['new-chat-old-command'].state).toBe('ignored');
    const accepted = structuredClone(f.state().inbox['existing-missed']);
    const boundary = f.state().chatActivatedAt![f.otherChat.guid];
    await f.im.dispose(); await f.im.init();
    expect(f.state().chatActivatedAt![f.otherChat.guid]).toBe(boundary);
    expect(f.state().inbox['existing-missed']).toEqual(accepted);
    f.message('new-chat-current', { chats: [f.otherChat] });
    await f.webhook('new-chat-current'); await f.im.reconcile();
    expect(f.received.map(event => event.messageId)).toEqual(['existing-missed', 'new-chat-current']);
  });

  it.each([...BLUEBUBBLES_SECRET_KEYS, 'unsupported-host'])('keeps the live connection and secrets intact when snapshotting %s fails', async key => {
    const f = await fixture();
    const previous = new Map(f.secrets);
    const config = f.im.getEditableConfig();
    const dispose = vi.spyOn(f.im, 'dispose');
    const write = vi.spyOn(f.host.secrets, 'write');
    const remove = vi.spyOn(f.host.secrets, 'remove');
    if (key === 'unsupported-host') delete f.host.secrets.readResult;
    else {
      const read = f.host.secrets.readResult!;
      f.host.secrets.readResult = name => name === `test-${key}` ? { kind: 'error' } : read(name);
    }
    await expect(f.im.updateCredentials({ ...config, password: 'replacement-test-only' })).rejects.toThrow('BLUEBUBBLES_SECRET_UNAVAILABLE');
    expect(dispose).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(f.api.unregisterWebhook).not.toHaveBeenCalled();
    expect(f.secrets).toEqual(previous);
    expect(f.im.getStatus().kind).toBe('connected');
  });

  it('updates settings without resetting credentials or receipts, and restores settings on failure', async () => {
    const f = await fixture();
    const original = f.im.getEditableConfig();
    const receipt = structuredClone(f.state());
    await f.im.updateCredentials({ ...original, listenPort: 18748 });
    expect(f.im.getEditableConfig().listenPort).toBe(18748);
    expect(f.secrets.get('test-bluebubbles-password')).toBe('test-only');
    expect(f.state()).toEqual(receipt);
    expect(f.api.unregisterWebhook).toHaveBeenCalledTimes(1);
    vi.mocked(f.api.info).mockRejectedValueOnce(new Error('unreachable'));
    await expect(f.im.updateCredentials({ ...original, password: 'replacement-test-only' })).rejects.toThrow('BLUEBUBBLES_UPDATE_FAILED');
    expect(f.im.getEditableConfig().listenPort).toBe(18748);
    expect(f.secrets.get('test-bluebubbles-password')).toBe('test-only');
    expect(f.im.getStatus().kind).toBe('connected');
    expect(f.state()).toEqual(receipt);
    await f.im.updateCredentials({ ...original, password: 'replacement-test-only' });
    expect(f.secrets.get('test-bluebubbles-password')).toBe('replacement-test-only');
  });

  it('does not restore removed credentials when an edit is interrupted by disconnect', async () => {
    const f = await fixture();
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    vi.mocked(f.api.info).mockImplementationOnce(async () => {
      entered();
      await new Promise<void>(resolve => { release = resolve; });
      return { server_version: '1.9.9' };
    });
    const updating = f.im.updateCredentials({ ...f.im.getEditableConfig(), listenPort: 18748 });
    const rejected = expect(updating).rejects.toThrow('BLUEBUBBLES_CONNECTION_CHANGED');
    await started;
    await f.im.clearCredentials();
    release();
    await rejected;
    expect(f.secrets.size).toBe(0);
  });

  it('retains verified metadata for multiple attachments waiting behind a slow preparation', async () => {
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const preparing = new Promise<void>(resolve => { entered = resolve; });
    const f = await fixture(null, undefined, false, { stage: async ({ fileName }) => ({
      absPath: `/synthetic/${fileName}`, discard: async () => {},
    }) });
    const original = vi.mocked(f.api.message).getMockImplementation()!;
    const counts = new Map<string, number>();
    vi.mocked(f.api.message).mockImplementation(async guid => {
      const count = (counts.get(guid) ?? 0) + 1; counts.set(guid, count);
      if (count > 4) await held;
      return original(guid);
    });
    const download = vi.spyOn(f.api, 'download').mockImplementation(async guid => {
      if (guid === 'slot-first-file') { entered(); await held; }
      return new Uint8Array([1]);
    });
    try {
      f.message('slot-first', { attachments: [{ guid: 'slot-first-file', transferName: 'first.txt' }] });
      await f.webhook('slot-first'); await preparing;
      for (const id of ['slot-second', 'slot-third']) {
        f.message(id, { attachments: [{ guid: `${id}-file`, transferName: `${id}.txt` }] });
        await f.webhook(id);
      }
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(counts.get('slot-second')).toBe(1);
      expect(counts.get('slot-third')).toBe(1);
      expect(download.mock.calls.map(([guid]) => guid)).toEqual(['slot-first-file']);
      expect(f.received).toEqual([]);
    } finally { release(); await f.im.reconcile(); }
    expect(f.received.map(event => event.messageId)).toEqual(['slot-first', 'slot-second', 'slot-third']);
    for (const id of ['slot-first', 'slot-second', 'slot-third']) expect(f.state().inbox[id].state).toBe('accepted');
    expect(download).toHaveBeenCalledTimes(3);
  });

  it('preserves receipt order for equal-time inputs when the first lookup finishes last', async () => {
    const f = await fixture();
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const original = vi.mocked(f.api.message).getMockImplementation()!;
    vi.mocked(f.api.message).mockImplementation(async guid => {
      if (guid === 'equal-old') { entered(); await held; }
      return original(guid);
    });
    try {
      f.message('equal-old', { dateCreated: 1001 });
      await f.webhook('equal-old'); await waiting;
      f.message('equal-new', { dateCreated: 1001 }); await f.webhook('equal-new');
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.received).toEqual([]);
    } finally { release(); await f.im.reconcile(); }
    await f.im.reconcile();
    expect(f.received.map(event => event.messageId)).toEqual(['equal-old', 'equal-new']);
    for (const id of ['equal-old', 'equal-new']) expect(f.state().inbox[id].state).toBe('accepted');
  });

  it.each(['lookup', 'download'])('does not repeatedly wake an in-flight %s retry at its expired deadline', async phase => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const retryStarted = new Promise<void>(resolve => { entered = resolve; });
    let f: Awaited<ReturnType<typeof fixture>> | undefined;
    try {
      f = await fixture(null, undefined, false, { stage: async () => ({ absPath: '/synthetic/retry.txt', discard: async () => {} }) });
      const original = vi.mocked(f.api.message).getMockImplementation()!;
      let attempts = 0;
      const retry = async () => {
        if (++attempts === 1) throw new Error('temporary 503');
        entered(); await held;
      };
      vi.mocked(f.api.message).mockImplementation(async guid => {
        if (phase === 'lookup') await retry();
        return original(guid);
      });
      vi.spyOn(f.api, 'download').mockImplementation(async () => {
        if (phase === 'download') await retry();
        return new Uint8Array([1]);
      });
      f.message('active-retry', { attachments: phase === 'download' ? [{ guid: 'retry-file', transferName: 'retry.txt' }] : [] });
      await expect(f.im.reconcile()).rejects.toThrow('BLUEBUBBLES_RECEIVE_FAILED');
      const statuses = vi.fn(); f.im.onStatusChange(statuses);
      f.advance(30_000);
      await vi.advanceTimersByTimeAsync(30_000);
      await retryStarted;
      const before = statuses.mock.calls.length;
      await vi.advanceTimersByTimeAsync(25);
      expect(statuses).toHaveBeenCalledTimes(before);
      expect(attempts).toBe(2);
      expect(f.state().inbox['active-retry'].state).toBe('pending');
      release();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.state().inbox['active-retry'].state).toBe('accepted');
      expect(f.im.getStatus().kind).toBe('connected');
    } finally {
      release();
      await f?.im.dispose();
      vi.useRealTimers();
    }
  });

  it('answers and stops another chat while an older identity lookup remains unresolved', async () => {
    const f = await fixture(null, undefined, true);
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const original = vi.mocked(f.api.message).getMockImplementation()!;
    vi.mocked(f.api.message).mockImplementation(async guid => {
      if (guid === 'lookup-held') { entered(); await held; }
      return original(guid);
    });
    let answer: string | undefined;
    void f.im.requestTextReply(f.chat.guid, 'Confirm?', text => text === 'yes' ? text : null)
      .then(value => { answer = value; }, () => {});
    f.im.onMessage(event => {
      event.delivery!.awaitPersistence();
      if (event.text === '/stop') expect(event.delivery!.cancelPending!()).toBe(0);
      event.delivery!.accept();
    });
    try {
      f.message('lookup-held', { chats: [f.otherChat] });
      await f.webhook('lookup-held'); await waiting;
      f.message('after-unknown', { chats: [f.otherChat] }); await f.webhook('after-unknown');
      f.message('lookup-answer', { text: 'yes' }); await f.webhook('lookup-answer');
      f.message('lookup-stop', { text: '/stop' }); await f.webhook('lookup-stop');
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(answer).toBe('yes');
      expect(f.state().inbox['lookup-stop'].state).toBe('accepted');
      expect(f.state().inbox['after-unknown'].state).toBe('pending');
    } finally { release(); await f.im.reconcile(); }
    expect(f.received.filter(event => event.chatId === f.otherChat.guid).map(event => event.messageId))
      .toEqual(['lookup-held', 'after-unknown']);
    expect(vi.mocked(f.api.message).mock.calls.filter(([guid]) => guid === 'lookup-held')).toHaveLength(1);
  });

  it('releases recovery at a finite watermark despite continued live GUID arrivals', async () => {
    const f = await fixture();
    const original = vi.mocked(f.api.message).getMockImplementation()!;
    const limit = 12;
    let produced = 0, producedWhenStopped = -1;
    vi.mocked(f.api.message).mockImplementation(async guid => {
      if (produced < limit) {
        const next = `continuous-${++produced}`;
        f.message(next);
        expect((await f.webhook(next)).status).toBe(202);
      }
      return original(guid);
    });
    f.im.onMessage(event => {
      if (event.text !== '/stop') return;
      producedWhenStopped = produced;
      event.delivery!.cancelPending!();
      event.delivery!.accept();
    });
    f.message('watermark-stop', { text: '/stop' });
    await f.im.reconcile();
    expect(producedWhenStopped).toBeGreaterThanOrEqual(1);
    expect(producedWhenStopped).toBeLessThan(limit);
    expect(f.state().inbox['watermark-stop'].state).toBe('accepted');
    expect(f.received.filter(event => event.messageId === 'watermark-stop')).toHaveLength(1);
  });

  it.each(['download', 'stage'])('handles controls and other chats while %s is still in flight', async phase => {
    let started!: () => void, release!: () => void;
    const preparing = new Promise<void>(resolve => { started = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const f = await fixture(null, undefined, true, { stage: async () => {
      if (phase === 'stage') { started(); await held; }
      return { absPath: '/synthetic/held.txt', discard: async () => {} };
    } });
    vi.spyOn(f.api, 'download').mockImplementation(async () => {
      if (phase === 'download') { started(); await held; }
      return new Uint8Array([1]);
    });
    let answer: string | undefined;
    void f.im.requestTextReply(f.chat.guid, 'Confirm?', text => text === 'yes' ? text : null)
      .then(value => { answer = value; }, () => {});
    f.im.onMessage(event => {
      event.delivery!.awaitPersistence();
      if (event.text === '/stop') expect(event.delivery!.cancelPending!()).toBe(2);
      event.delivery!.accept();
    });
    try {
      f.message('slow-preparation', { attachments: [{ guid: 'held', transferName: 'held.txt' }] });
      await f.webhook('slow-preparation'); await preparing;
      f.message('same-chat-queued'); await f.webhook('same-chat-queued');
      f.message('other-chat-free', { chats: [f.otherChat] }); await f.webhook('other-chat-free');
      f.message('control-answer', { text: 'yes' }); await f.webhook('control-answer');
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(answer).toBe('yes');
      expect(f.state().inbox['other-chat-free'].state).toBe('accepted');
      expect(f.state().inbox['same-chat-queued'].state).toBe('pending');
      f.message('control-stop', { text: '/stop' });
      await f.webhook('control-stop');
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.state().inbox['control-stop'].state).toBe('accepted');
      expect(f.state().inbox['slow-preparation'].state).toBe('ignored');
      expect(f.state().inbox['same-chat-queued'].state).toBe('ignored');
      f.message('after-stop'); await f.webhook('after-stop');
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.state().inbox['after-stop'].state).toBe('accepted');
    } finally { release(); await f.im.reconcile(); }
    expect(f.received.some(event => ['slow-preparation', 'same-chat-queued'].includes(event.messageId!))).toBe(false);
    expect(f.api.download).toHaveBeenCalledTimes(1);
  });

  it('serializes same-chat attachments and resumes their original order after a slow download', async () => {
    let started!: () => void, release!: () => void;
    const preparing = new Promise<void>(resolve => { started = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const stage = vi.fn(async ({ fileName }: { fileName: string }) => ({ absPath: `/synthetic/${fileName}`, discard: async () => {} }));
    const f = await fixture(null, undefined, false, { stage });
    const download = vi.spyOn(f.api, 'download').mockImplementation(async guid => {
      if (guid === 'first-file') { started(); await held; }
      return new Uint8Array([1]);
    });
    try {
      f.message('slow-first', { attachments: [{ guid: 'first-file', transferName: 'first.txt' }] });
      await f.webhook('slow-first'); await preparing;
      f.message('queued-second', { attachments: [{ guid: 'second-file', transferName: 'second.txt' }] });
      await f.webhook('queued-second');
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(download.mock.calls.map(([guid]) => guid)).toEqual(['first-file']);
      expect(f.received).toEqual([]);
    } finally { release(); await f.im.reconcile(); }
    expect(f.received.map(event => event.messageId)).toEqual(['slow-first', 'queued-second']);
    expect(f.received.map(event => event.attachments[0].absPath)).toEqual(['/synthetic/first.txt', '/synthetic/second.txt']);
    expect(download.mock.calls.map(([guid]) => guid)).toEqual(['first-file', 'second-file']);
    expect(stage).toHaveBeenCalledTimes(2);
    for (const guid of ['slow-first', 'queued-second']) expect(f.state().inbox[guid].state).toBe('accepted');
  });

  it.each(['download', 'stage'])('does not retry a cancelled input whose in-flight %s fails later', async phase => {
    let started!: () => void, rejectPreparation!: (error: Error) => void;
    const preparing = new Promise<void>(resolve => { started = resolve; });
    const failed = new Promise<never>((_resolve, reject) => { rejectPreparation = reject; });
    const f = await fixture(null, undefined, false, phase === 'stage' ? {
      stage: async () => { started(); return failed; },
    } : undefined);
    vi.spyOn(f.api, 'download').mockImplementation(async () => {
      if (phase === 'download') { started(); return failed; }
      return new Uint8Array([1]);
    });
    let stop!: () => void, stopped!: () => void;
    const stopGate = new Promise<void>(resolve => { stop = resolve; });
    const stopDone = new Promise<void>(resolve => { stopped = resolve; });
    f.im.onMessage(async event => {
      if (event.text !== '/stop') return;
      event.delivery!.awaitPersistence();
      await stopGate;
      expect(event.delivery!.cancelPending!()).toBe(1);
      event.delivery!.accept();
      stopped();
    });
    f.advance(500);
    f.message('in-flight-old', { dateCreated: 1100, attachments: [{ guid: 'held-file', transferName: 'file.txt' }] });
    f.message('delayed-handler-stop', { dateCreated: 1200, text: '/stop' });
    await f.webhook('delayed-handler-stop');
    await f.webhook('in-flight-old');
    await preparing;
    stop(); await stopDone;
    expect(f.state().inbox['in-flight-old'].state).toBe('ignored');
    rejectPreparation(new Error('late preparation 503'));
    await new Promise<void>(resolve => setImmediate(resolve));
    await expect(f.im.reconcile()).resolves.toBeUndefined();
    f.advance(30_001);
    await expect(f.im.reconcile()).resolves.toBeUndefined();
    expect(f.im.getStatus().kind).toBe('connected');
    expect(f.api.download).toHaveBeenCalledTimes(1);
    expect(f.received.some(event => event.messageId === 'in-flight-old')).toBe(false);
  });

  it.each(['stop', 'reply'])('resumes a gated %s after history fails without another ingress event', async kind => {
    const f = await fixture();
    let answer: string | undefined;
    if (kind === 'reply') void f.im.requestTextReply(f.chat.guid, 'Confirm?', value => value === 'yes' ? value : null)
      .then(value => { answer = value; }, () => {});
    let release!: () => void, started!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(f.api.history).mockImplementationOnce(async () => { started(); await gate; throw new Error('history 503'); });
    f.im.onMessage(event => {
      if (event.text === '/stop') { event.delivery!.awaitPersistence(); event.delivery!.cancelPending!(); event.delivery!.accept(); }
    });
    const recovering = f.im.reconcile();
    const failure = expect(recovering).rejects.toThrow('history 503');
    try {
      await waiting;
      f.message('gated-control', { text: kind === 'stop' ? '/stop' : 'yes' });
      expect((await f.webhook('gated-control')).status).toBe(202);
      expect(f.state().inbox['gated-control'].state).toBe('pending');
    } finally { release(); await failure; }
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(f.state().inbox['gated-control'].state).toBe('accepted');
    if (kind === 'reply') expect(answer).toBe('yes');
    else expect(f.received.map(event => event.messageId)).toEqual(['gated-control']);
    expect(f.im.getStatus().kind).toBe('error');
  });

  it('runs recovered older work before a newer input already in the busy barrier', async () => {
    const f = await fixture();
    f.advance(500);
    let busy = true;
    const accepted: string[] = [];
    f.im.onMessage(event => {
      event.delivery!.awaitPersistence();
      if (busy) event.delivery!.defer();
      else { accepted.push(event.messageId!); event.delivery!.accept(); }
    });
    f.message('newer-prepared', { dateCreated: 1300 });
    await f.webhook('newer-prepared');
    await f.im.reconcile();
    expect(f.state().inbox['newer-prepared'].state).toBe('pending');
    f.message('older-recovered', { dateCreated: 1200 });
    await f.im.reconcile();
    expect(f.state().inbox['older-recovered'].state).toBe('pending');
    busy = false;
    await f.im.reconcile();
    expect(accepted).toEqual(['older-recovered', 'newer-prepared']);
    expect(f.state().inbox['older-recovered'].state).toBe('accepted');
    expect(f.state().inbox['newer-prepared'].state).toBe('accepted');
  });

  it('preserves later-sent work when its webhook arrives before a delayed stop', async () => {
    const f = await fixture();
    f.advance(500);
    let busy = true, unavailable = true;
    const original = vi.mocked(f.api.message).getMockImplementation()!;
    vi.mocked(f.api.message).mockImplementation(async guid => {
      if (guid === 'newer-unverified' && unavailable) throw new Error('lookup 503');
      return original(guid);
    });
    f.im.onMessage(event => {
      event.delivery!.awaitPersistence();
      if (event.text === '/stop') { event.delivery!.cancelPending!(); event.delivery!.accept(); }
      else if (busy) event.delivery!.defer();
      else event.delivery!.accept();
    });
    f.message('newer-known', { dateCreated: 1300 });
    await f.webhook('newer-known');
    await f.im.reconcile();
    f.message('newer-unverified', { dateCreated: 1301 });
    await expect(f.im.reconcile()).rejects.toThrow('BLUEBUBBLES_RECEIVE_FAILED');
    f.message('delayed-stop', { text: '/stop', dateCreated: 1200 });
    await f.webhook('delayed-stop');
    await expect(f.im.reconcile()).rejects.toThrow('BLUEBUBBLES_RECEIVE_FAILED');
    expect(f.state().inbox['delayed-stop'].state).toBe('accepted');
    expect(f.state().inbox['newer-known'].state).toBe('pending');
    expect(f.state().inbox['newer-unverified'].state).toBe('pending');
    await f.im.dispose();
    busy = false; unavailable = false;
    await f.im.init();
    expect(f.state().inbox['newer-known'].state).toBe('accepted');
    expect(f.state().inbox['newer-unverified'].state).toBe('accepted');
  });

  it('includes receipts arriving during recovery metadata lookup in dispatch ordering', async () => {
    const f = await fixture();
    f.message('old-in-lookup');
    let release!: () => void, started!: () => void, busy = true;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const original = vi.mocked(f.api.message).getMockImplementation()!;
    vi.mocked(f.api.message).mockImplementationOnce(async guid => { started(); await gate; return original(guid); });
    const accepted: string[] = [];
    f.im.onMessage(event => {
      event.delivery!.awaitPersistence();
      if (busy) event.delivery!.defer();
      else { accepted.push(event.messageId!); event.delivery!.accept(); }
    });
    const recovering = f.im.reconcile();
    try {
      await waiting;
      f.message('new-during-lookup');
      expect((await f.webhook('new-during-lookup')).status).toBe(202);
    } finally { release(); await recovering; }
    expect(f.received.map(event => event.messageId)).toEqual(['old-in-lookup']);
    expect(f.state().inbox['new-during-lookup'].state).toBe('pending');
    busy = false;
    await f.im.reconcile();
    expect(accepted).toEqual(['old-in-lookup', 'new-during-lookup']);
  });

  it('restores connected after local retry without clearing unrelated delivery faults', async () => {
    const f = await fixture();
    const original = vi.mocked(f.api.message).getMockImplementation()!;
    vi.mocked(f.api.message).mockRejectedValueOnce(new Error('lookup 503'));
    f.message('local-retry');
    await f.webhook('local-retry');
    await expect(f.im.reconcile()).rejects.toThrow('BLUEBUBBLES_RECEIVE_FAILED');
    expect(f.im.getStatus().kind).toBe('error');
    f.advance(30_000);
    vi.mocked(f.api.message).mockImplementation(original);
    const histories = vi.mocked(f.api.history).mock.calls.length;
    await f.webhook('local-retry');
    expect(f.state().inbox['local-retry'].state).toBe('accepted');
    expect(f.im.getStatus().kind).toBe('connected');
    expect(f.api.history).toHaveBeenCalledTimes(histories);
    f.im.onMessage(event => { if (event.messageId === 'handler-fault') throw new Error('delivery persistence failed'); });
    f.message('handler-fault'); await f.webhook('handler-fault');
    expect(f.im.getStatus().kind).toBe('error');
    f.message('healthy-after-handler-fault'); await f.webhook('healthy-after-handler-fault');
    expect(f.state().inbox['healthy-after-handler-fault'].state).toBe('accepted');
    expect(f.im.getStatus().kind).toBe('error');
  });

  it.each([true, false])('orders missed input before a live stop while history is blocked (startup=%s)', async startup => {
    const f = await fixture();
    if (startup) await f.im.dispose();
    f.message('offline-before-stop');
    const history = vi.mocked(f.api.history), original = history.getMockImplementation()!;
    let release!: () => void, started!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    history.mockImplementationOnce(async (...args) => { started(); await gate; return original(...args); });
    let cancelled = -1;
    f.im.onMessage(event => {
      event.delivery!.awaitPersistence();
      if (event.text === '/stop') { cancelled = event.delivery!.cancelPending!(); event.delivery!.accept(); }
      else event.delivery!.defer();
    });
    const initializing = startup ? f.im.init() : f.im.reconcile();
    try {
      await waiting;
      f.message('live-stop', { text: '/stop' });
      expect((await f.webhook('live-stop')).status).toBe(202);
      expect(f.state().inbox['live-stop'].state).toBe('pending');
      expect(f.received).toEqual([]);
    } finally { release(); await initializing; }
    await f.im.reconcile();
    expect(f.received.map(event => event.messageId)).toEqual(['offline-before-stop', 'live-stop']);
    expect(cancelled).toBe(1);
    expect(f.state().inbox['offline-before-stop'].state).toBe('ignored');
    expect(f.state().inbox['live-stop'].state).toBe('accepted');
    await f.im.dispose();
    const before = f.received.length;
    await f.im.init();
    expect(f.received).toHaveLength(before);
  });

  it.each(['lookup', 'download'])('keeps %s retries on their own deadline while other chats proceed', async failure => {
    const f = await fixture(null, undefined, true);
    const original = vi.mocked(f.api.message).getMockImplementation()!;
    let attempts = 0;
    if (failure === 'lookup') vi.mocked(f.api.message).mockImplementation(async guid => {
      if (guid === 'failed-guid') { attempts++; throw new Error('lookup 503'); }
      return original(guid);
    });
    else vi.spyOn(f.api, 'download').mockImplementation(async () => { attempts++; throw new Error('download 503'); });
    f.im.onMessage(event => {
      if (event.messageId === 'busy') { event.delivery!.awaitPersistence(); event.delivery!.defer(); }
    });
    f.message('failed-guid', { attachments: failure === 'download' ? [{ guid: 'failed-file' }] : [] });
    await expect(f.im.reconcile()).rejects.toThrow('BLUEBUBBLES_RECEIVE_FAILED');
    expect(attempts).toBe(1);
    f.message('busy');
    for (let i = 0; i < 3; i++) {
      f.message(`other-${i}`, { chats: [f.otherChat] });
      expect((await f.webhook(`other-${i}`)).status).toBe(202);
      f.advance(1001);
      await expect(f.im.reconcile()).rejects.toThrow('BLUEBUBBLES_RECEIVE_FAILED');
    }
    expect(f.received.filter(event => event.chatId === f.otherChat.guid)).toHaveLength(3);
    expect(attempts).toBe(1);
    f.advance(30_000);
    await expect(f.im.reconcile()).rejects.toThrow('BLUEBUBBLES_RECEIVE_FAILED');
    expect(attempts).toBe(2);
  });

  it('applies a persisted stop boundary after failed identity lookup recovers', async () => {
    const f = await fixture(null, undefined, true);
    const original = vi.mocked(f.api.message).getMockImplementation()!;
    let unavailable = true;
    vi.mocked(f.api.message).mockImplementation(async guid => {
      if (unavailable && ['unknown-owner', 'unknown-other'].includes(guid)) throw new Error('lookup 503');
      return original(guid);
    });
    f.im.onMessage(event => {
      if (event.text === '/stop') { event.delivery!.awaitPersistence(); event.delivery!.cancelPending!(); event.delivery!.accept(); }
    });
    f.message('unknown-owner');
    f.message('unknown-other', { chats: [f.otherChat] });
    await expect(f.im.reconcile()).rejects.toThrow('BLUEBUBBLES_RECEIVE_FAILED');
    f.message('stop-unknown', { text: '/stop' });
    f.message('work-after-unknown-stop', { dateCreated: 1003 });
    await f.webhook('stop-unknown');
    await expect(f.im.reconcile()).rejects.toThrow('BLUEBUBBLES_RECEIVE_FAILED');
    expect(f.state().inbox['stop-unknown'].state).toBe('accepted');
    await f.im.dispose();
    unavailable = false;
    await f.im.init();
    expect(f.state().inbox['unknown-owner'].state).toBe('ignored');
    expect(f.state().inbox['unknown-other'].state).toBe('accepted');
    expect(f.state().inbox['work-after-unknown-stop'].state).toBe('accepted');
    expect(f.received.some(event => event.messageId === 'unknown-owner')).toBe(false);
  });

  it('discards partially staged files before retries and retains only the successful attachments', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-bb-partial-'));
    let sequence = 0, available = false;
    try {
      const f = await fixture(null, undefined, false, { stage: async ({ buffer, fileName }) => {
        const absPath = path.join(directory, `${++sequence}-${fileName}`);
        await fs.writeFile(absPath, buffer);
        return { absPath, discard: async () => { await fs.rm(absPath, { force: true }); } };
      } });
      vi.spyOn(f.api, 'download').mockImplementation(async guid => {
        if (guid === 'second' && !available) throw new Error('second download 503');
        return new Uint8Array([1, 2, 3]);
      });
      f.message('multi-file', { attachments: [{ guid: 'first', transferName: 'first.txt' }, { guid: 'second', transferName: 'second.txt' }] });
      for (let i = 0; i < 2; i++) {
        await expect(f.im.reconcile()).rejects.toThrow('BLUEBUBBLES_RECEIVE_FAILED');
        expect(await fs.readdir(directory)).toEqual([]);
        f.advance(30_000);
      }
      available = true;
      await f.im.reconcile();
      expect(f.state().inbox['multi-file'].state).toBe('accepted');
      expect(f.received.at(-1)!.attachments).toHaveLength(2);
      expect(await fs.readdir(directory)).toHaveLength(2);
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
  });

  it('keeps the startup receiver reachable while a failed pending attachment awaits retry', async () => {
    const f = await fixture(null, undefined, true);
    const download = vi.spyOn(f.api, 'download').mockRejectedValue(new Error('temporary download 503'));
    f.message('startup-broken', { attachments: [{ guid: 'unavailable', transferName: 'file.txt' }] });
    await expect(f.im.reconcile()).rejects.toThrow('BLUEBUBBLES_RECEIVE_FAILED');
    await f.im.dispose();
    await f.im.init();
    expect(f.state().inbox['startup-broken'].state).toBe('pending');
    f.message('other-chat-live', { chats: [f.otherChat] });
    expect((await f.webhook('other-chat-live')).status).toBe(202);
    await expect(f.im.reconcile()).rejects.toThrow('BLUEBUBBLES_RECEIVE_FAILED');
    expect(f.received.map(event => event.messageId)).toContain('other-chat-live');
    const answer = f.im.requestTextReply(f.chat.guid, 'Reply while download is down?', value => value === 'yes' ? value : null);
    f.message('reply-during-failure', { text: 'yes' });
    expect((await f.webhook('reply-during-failure')).status).toBe(202);
    await expect(answer).resolves.toBe('yes');
    download.mockResolvedValue(new Uint8Array([1]));
    f.advance(30_000);
    await f.im.reconcile();
    expect(f.state().inbox['startup-broken'].state).toBe('accepted');
    expect(f.im.getStatus().kind).toBe('connected');
    expect(f.api.registerWebhook).toHaveBeenCalledTimes(2);
    expect(f.received.filter(event => event.messageId === 'startup-broken')).toHaveLength(1);
  });

  it('keeps text and the listener after the real downloader rejects oversized bytes', async () => {
    const f = await fixture();
    const fetcher = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(BLUEBUBBLES_MAX_BYTES));
        controller.enqueue(new Uint8Array([1]));
        controller.close();
      },
    })));
    const downloader = new BlueBubblesApi(f.api.origin, 'test-only', fetcher);
    vi.spyOn(f.api, 'download').mockImplementation(guid => downloader.download(guid));
    for (const [guid, size] of [['missing-size', undefined], ['zero-size', 0]] as const) {
      f.message(guid, { text: guid, attachments: [{ guid, transferName: 'large.bin', totalBytes: size }] });
      expect((await f.webhook(guid)).status).toBe(202);
    }
    await f.im.reconcile();
    expect(f.received.map(event => [event.text, event.unsupported])).toEqual([
      ['missing-size', [{ type: 'oversize', retrievable: true, label: 'large.bin（超过 64 MB，超过直接读取上限；message_id=missing-size，attachment_guid=missing-size；可用 cindy_imessage.fetch_attachment 取原件）' }]],
      ['zero-size', [{ type: 'oversize', retrievable: true, label: 'large.bin（超过 64 MB，超过直接读取上限；message_id=zero-size，attachment_guid=zero-size；可用 cindy_imessage.fetch_attachment 取原件）' }]],
    ]);
    expect(f.state().inbox['missing-size'].state).toBe('accepted');
    expect(f.state().inbox['zero-size'].state).toBe('accepted');
    await f.im.dispose();
    await f.im.init();
    expect(f.im.getStatus().kind).toBe('connected');
    expect(fetcher).toHaveBeenCalledTimes(2);
    f.message('after-oversize');
    expect((await f.webhook('after-oversize')).status).toBe(202);
    await f.im.reconcile();
    expect(f.received.map(event => event.messageId)).toEqual(['missing-size', 'zero-size', 'after-oversize']);
  });

  it('re-reads a short copy, then labels it as a preview of the original', async () => {
    const cacheImage = vi.fn(async (input: { token: string }) => ({ absPath: `/cache/${input.token}.jpg`, url: `cindy-media://${input.token}` }));
    const f = await fixture(null, { cacheImage, getCachedImage: async () => null, resolveMediaUrl: () => null });
    f.im.shortCopyRetryMs = 0;
    const download = vi.spyOn(f.api, 'download').mockResolvedValue(new Uint8Array(104_970));
    f.message('photo', { attachments: [{ guid: 'img-1', transferName: 'IMG_0106.jpeg', mimeType: 'image/jpeg', totalBytes: 894_420 }] });
    expect((await f.webhook('photo')).status).toBe(202);
    await f.im.reconcile();
    expect(download).toHaveBeenCalledTimes(3);
    const event = f.received.find(item => item.messageId === 'photo')!;
    expect(event.attachments).toHaveLength(1);
    expect(event.unsupported).toEqual([{ type: 'preview', retrievable: true, label:
      'IMG_0106.jpeg（本轮附件只有 103 KB，原件 873 KB；message_id=photo，attachment_guid=img-1；可用 cindy_imessage.fetch_attachment 取原件）' }]);
    expect(cacheImage.mock.calls[0][0].token).toMatch(/:img-1:preview$/);

    download.mockClear();
    download.mockResolvedValueOnce(new Uint8Array(10)).mockResolvedValueOnce(new Uint8Array(894_420));
    f.message('photo-2', { attachments: [{ guid: 'img-2', transferName: 'IMG_0107.jpeg', mimeType: 'image/jpeg', totalBytes: 894_420 }] });
    expect((await f.webhook('photo-2')).status).toBe(202);
    await f.im.reconcile();
    const complete = f.received.find(item => item.messageId === 'photo-2')!;
    expect(download).toHaveBeenCalledTimes(2);
    expect(complete.unsupported).toEqual([]);
    expect(cacheImage.mock.calls.at(-1)![0].token).toMatch(/:img-2$/);
    await f.im.dispose();
  });

  it('streams an original to its destination and stops at the byte limit', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-stream-'));
    try {
      const body = () => new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new Uint8Array(3)); controller.enqueue(new Uint8Array(4)); controller.close();
      } }));
      const api = new BlueBubblesApi('http://127.0.0.1:1', 'test-only', vi.fn<typeof fetch>(async () => body()));
      const dest = path.join(root, 'clip.mov');
      await expect(api.downloadToFile('g', dest)).resolves.toBe(7);
      expect((await fs.stat(dest)).size).toBe(7);
      const both = await Promise.all([api.downloadToFile('g', path.join(root, 'twice.mov')), api.downloadToFile('g', path.join(root, 'twice.mov'))]);
      expect(both).toEqual([7, 7]);
      expect((await fs.stat(path.join(root, 'twice.mov'))).size).toBe(7);
      await fs.rm(path.join(root, 'twice.mov'));
      const capped = path.join(root, 'capped.mov');
      await expect(api.downloadToFile('g', capped, 5)).rejects.toThrow('BLUEBUBBLES_RESPONSE_TOO_LARGE');
      expect(await fs.readdir(root)).toEqual(['clip.mov']);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  it('publishes an original after brief file locks without losing the old destination', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-rename-lock-'));
    const dest = path.join(root, 'original.mov');
    await fs.writeFile(dest, 'old');
    const rename = vi.spyOn(fs, 'rename');
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      rename.mockRejectedValueOnce(Object.assign(new Error('private-path'), { code }));
    }
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const api = new BlueBubblesApi('http://127.0.0.1:1', 'test-only', vi.fn<typeof fetch>(async () => new Response('original')));
      const result = api.downloadToFile('g', dest).then(value => ({ value }), error => ({ error }));
      await vi.waitFor(() => expect(rename).toHaveBeenCalled());
      expect(await fs.readFile(dest, 'utf8')).toBe('old');
      await vi.runAllTimersAsync();
      expect(await result).toEqual({ value: 8 });
      expect(await fs.readFile(dest, 'utf8')).toBe('original');
      expect(await fs.readdir(root)).toEqual(['original.mov']);
    } finally { vi.useRealTimers(); rename.mockRestore(); await fs.rm(root, { recursive: true, force: true }); }
  });

  it.each(['EPERM', 'EIO'])('cleans up a failed original without replacing the old file (%s)', async code => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-rename-fail-'));
    const dest = path.join(root, 'original.mov');
    await fs.writeFile(dest, 'old');
    const rename = vi.spyOn(fs, 'rename').mockRejectedValue(Object.assign(new Error('private-path'), { code }));
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const api = new BlueBubblesApi('http://127.0.0.1:1', 'test-only', vi.fn<typeof fetch>(async () => new Response('original')));
      const result = api.downloadToFile('g', dest).then(value => ({ value }), error => ({ error }));
      await vi.waitFor(() => expect(rename).toHaveBeenCalled());
      await vi.runAllTimersAsync();
      expect(await result).toMatchObject({ error: { code: 'BLUEBUBBLES_REQUEST_FAILED', message: 'BLUEBUBBLES_REQUEST_FAILED' } });
      expect(rename).toHaveBeenCalledTimes(code === 'EPERM' ? 6 : 1);
      expect(await fs.readFile(dest, 'utf8')).toBe('old');
      expect(await fs.readdir(root)).toEqual(['original.mov']);
    } finally { vi.useRealTimers(); rename.mockRestore(); await fs.rm(root, { recursive: true, force: true }); }
  });

  it('fetches an original only for an attachment of a message in that chat', async () => {
    const f = await fixture();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-original-'));
    try {
      f.message('clip', { attachments: [{ guid: 'mov-1', transferName: 'clip.MOV', totalBytes: 5 }] });
      const toFile = vi.spyOn(f.api, 'downloadToFile').mockImplementation(async (_guid, dest) => { await fs.writeFile(dest, 'hello'); return 5; });
      const chat = f.chat.guid;
      const result = await f.im.fetchAttachment(chat, 'clip', 'mov-1', root);
      expect(result).toMatchObject({ name: 'clip.MOV', bytes: 5, totalBytes: 5, complete: true });
      expect(result.path.startsWith(root)).toBe(true);
      await expect(f.im.fetchAttachment(chat, 'clip', 'other-attachment', root)).rejects.toThrow('BLUEBUBBLES_ATTACHMENT_NOT_IN_CHAT');
      expect(toFile).toHaveBeenCalledTimes(1);
      const real = new BlueBubblesApi('http://127.0.0.1:1', 'test-only', vi.fn<typeof fetch>(async () => new Response('hello')));
      toFile.mockImplementation((guid, dest) => real.downloadToFile(guid, dest));
      f.message('long', { attachments: [{ guid: 'mov-2', transferName: `${'a'.repeat(251)}.mov`, totalBytes: 5 }] });
      const long = await f.im.fetchAttachment(chat, 'long', 'mov-2', root);
      expect(long).toMatchObject({ bytes: 5, complete: true });
      expect(long.name.endsWith('.mov')).toBe(true);
      expect(await fs.readFile(long.path, 'utf8')).toBe('hello');
      f.message('pair', { attachments: [
        { guid: 'AAAAAAAA-1', transferName: 'budget?.pdf', totalBytes: 5 },
        { guid: 'AAAAAAAA-2', transferName: 'budget?.pdf', totalBytes: 5 },
      ] });
      const first = await f.im.fetchAttachment(chat, 'pair', 'AAAAAAAA-1', root);
      const second = await f.im.fetchAttachment(chat, 'pair', 'AAAAAAAA-2', root);
      expect(first.path).not.toBe(second.path);
      expect(path.basename(first.path)).not.toMatch(/[<>:"|?*]/);
      expect(first.name).toBe('budget_.pdf');
      const bodies = ['complete', 'pre'];
      const racing = new BlueBubblesApi('http://127.0.0.1:1', 'test-only', vi.fn<typeof fetch>(async () => new Response(bodies.shift())));
      toFile.mockImplementation((guid, dest) => racing.downloadToFile(guid, dest));
      f.message('race', { attachments: [{ guid: 'mov-3', transferName: 'clip.mov', totalBytes: 8 }] });
      const original = await f.im.fetchAttachment(chat, 'race', 'mov-3', root);
      const preview = await f.im.fetchAttachment(chat, 'race', 'mov-3', root);
      expect(original).toMatchObject({ bytes: 8, complete: true });
      expect(preview).toMatchObject({ bytes: 3, complete: false });
      expect(preview.path).not.toBe(original.path);
      expect(await fs.readFile(original.path, 'utf8')).toBe('complete');
      expect((await fs.readdir(root)).some((entry) => entry.endsWith('.download') || entry.endsWith('.partial'))).toBe(false);
    } finally { await fs.rm(root, { recursive: true, force: true }); await f.im.dispose(); }
  });

  it('withdraws old failed preparation on stop and preserves later and other-chat inputs on restart', async () => {
    const cacheImage = vi.fn(async (): Promise<{ absPath: string; url: string }> => { throw new Error('temporary staging failure'); });
    const f = await fixture(null, { cacheImage, getCachedImage: async () => null, resolveMediaUrl: () => null }, true);
    const download = vi.spyOn(f.api, 'download').mockImplementation(async guid => {
      if (guid !== 'staging') throw new Error('temporary download failure');
      return new Uint8Array([1]);
    });
    let cancelled = -1;
    f.im.onMessage(event => {
      if (event.text === '/stop') { cancelled = event.delivery!.cancelPending!(); event.delivery!.accept(); }
    });
    f.message('old-download', { attachments: [{ guid: 'download', transferName: 'old.bin' }] });
    f.message('old-staging', { attachments: [{ guid: 'staging', transferName: 'old.png' }] });
    await expect(f.im.reconcile()).rejects.toThrow('BLUEBUBBLES_RECEIVE_FAILED');
    f.message('stop-preparation', { text: '/stop' });
    f.message('later-preparation', { attachments: [{ guid: 'later', transferName: 'later.bin' }] });
    f.message('other-preparation', { chats: [f.otherChat], attachments: [{ guid: 'other', transferName: 'other.bin' }] });
    expect((await f.webhook('stop-preparation')).status).toBe(202);
    await expect(f.im.reconcile()).rejects.toThrow('BLUEBUBBLES_RECEIVE_FAILED');
    expect(cancelled).toBe(2);
    for (const guid of ['old-download', 'old-staging']) expect(f.state().inbox[guid].state).toBe('ignored');
    for (const guid of ['later-preparation', 'other-preparation']) expect(f.state().inbox[guid].state).toBe('pending');
    await f.im.dispose();
    download.mockClear().mockResolvedValue(new Uint8Array([1]));
    cacheImage.mockResolvedValue({ absPath: '/staging/image.png', url: 'cindy-media://image' });
    const before = f.received.length;
    await f.im.init();
    expect(f.im.getStatus().kind).toBe('connected');
    expect(f.received.slice(before).map(event => event.messageId)).toEqual(['later-preparation', 'other-preparation']);
    expect(download.mock.calls.map(([guid]) => guid)).toEqual(['later', 'other']);
  });

  it('delivers a verified preview or an original pointer for a mislabeled HEIC without text', async () => {
    const heic = await fs.readFile(new URL('./fixtures/split-colors.heic', import.meta.url));
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
    const preview = { absPath: '/cache/preview.png', url: 'cindy-media://preview.png', mimeType: 'image/png' };
    const cached = new Map<string, typeof preview>();
    const cacheImage: NonNullable<IMHost['media']>['cacheImage'] = async ({ buffer, token }) => {
      if (!Buffer.from(buffer).equals(png)) throw new UnsupportedInboundMediaError('image');
      cached.set(token, preview);
      return preview;
    };
    const api = new BlueBubblesApi('http://127.0.0.1:1', 'test-only', async input => {
      const url = new URL(String(input));
      if (url.pathname.includes('/missing-photo/')) return new Response(null, { status: 404 });
      const converted = url.searchParams.get('original') === 'false' && url.pathname.includes('/converted-photo/');
      return new Response(new Uint8Array(converted ? png : heic));
    });
    const f = await fixture(null, { cacheImage, getCachedImage: async (_, token) => cached.get(token) ?? null, resolveMediaUrl: () => null },
      false, undefined, false, api);
    for (const guid of ['converted', 'original-only']) {
      f.message(guid, { text: null, attachments: [{ guid: guid + '-photo', transferName: 'two.HEIC.jpeg',
        mimeType: 'image/jpeg', totalBytes: heic.length }] });
      await f.im.reconcile();
      const event = f.received.at(-1)!;
      expect(event.messageId).toBe(guid);
      expect(event.text).toBe('');
      expect(event.unsupported).toEqual([{ type: 'original', retrievable: true,
        label: expect.stringContaining(`message_id=${guid}，attachment_guid=${guid}-photo`) }]);
      expect(event.attachments).toEqual(guid === 'converted' ? [expect.objectContaining({
        kind: 'image', mimeType: 'image/png', absPath: '/cache/preview.png',
      })] : []);
    }
    const download = vi.spyOn(api, 'download').mockRejectedValue(new Error('offline'));
    const reply = { ...f.received.at(-1)!, imessageReplyGuid: 'converted' };
    const history = await f.im.contextMedia(reply, []);
    expect(history.attachments).toEqual([{ ...preview, kind: 'image', originalName: 'two.HEIC.jpeg' }]);
    expect(history.unavailable).toEqual([]);
    expect(download).not.toHaveBeenCalled();
    download.mockRestore();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-heic-'));
    try {
      const original = await f.im.fetchAttachment(f.chat.guid, 'converted', 'converted-photo', dir);
      expect(original.complete).toBe(true);
      expect(await fs.readFile(original.path)).toEqual(heic);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
    f.message('missing', { text: null, attachments: [{ guid: 'missing-photo', transferName: 'lost.jpeg' }] });
    await f.im.reconcile();
    expect(f.received.at(-1)?.unsupported).toEqual([{ type: 'unavailable', label: 'lost.jpeg' }]);
  });

  it('dispatches accompanying text after permanent media rejection and restarts without redownloading it', async () => {
    const cacheImage = vi.fn(async () => { throw new UnsupportedInboundMediaError('image'); });
    const f = await fixture(null, { cacheImage, getCachedImage: async () => null, resolveMediaUrl: () => null });
    const download = vi.spyOn(f.api, 'download').mockResolvedValue(new Uint8Array([1]));
    f.message('heic', { text: 'keep this text', attachments: [{ guid: 'photo', transferName: 'photo.heic', mimeType: 'image/heic' }] });
    await f.im.reconcile();
    expect(f.received[0]).toMatchObject({ text: 'keep this text', attachments: [],
      unsupported: [{ type: 'unsupported', label: 'photo.heic' }] });
    expect(f.state().inbox.heic.state).toBe('accepted');
    await f.im.dispose();
    await f.im.init();
    expect(f.im.getStatus().kind).toBe('connected');
    expect(download).toHaveBeenCalledTimes(1);
    expect(f.received).toHaveLength(1);
    cacheImage.mockRejectedValueOnce(new Error('temporary storage failure'));
    f.message('retryable-media', { attachments: [{ guid: 'second-photo', transferName: 'second.heic', mimeType: 'image/heic' }] });
    await expect(f.im.reconcile()).rejects.toThrow('BLUEBUBBLES_RECEIVE_FAILED');
    expect(f.state().inbox['retryable-media'].state).toBe('pending');
    f.advance(30_000);
    await f.im.reconcile();
    expect(f.state().inbox['retryable-media'].state).toBe('accepted');
  });

  it('retains busy inputs for restart and only acknowledges actual persistence', async () => {
    const f = await fixture();
    let busy = true;
    let persisted = true;
    let executions = 0;
    f.im.onMessage(event => {
      event.delivery?.awaitPersistence();
      if (busy) { event.delivery?.defer(); return; }
      executions++;
      if (persisted) f.im.acknowledgeIncoming(event.messageId);
    });
    f.message('queued');
    await f.webhook('queued');
    await f.im.reconcile();
    expect(f.state().inbox.queued.state).toBe('pending');
    expect(executions).toBe(0);
    await f.im.dispose();
    busy = false;
    await f.im.init();
    expect(f.state().inbox.queued.state).toBe('accepted');
    expect(executions).toBe(1);
    await f.im.reconcile();
    expect(executions).toBe(1);
    persisted = false;
    f.message('not-persisted');
    await f.webhook('not-persisted');
    await f.im.reconcile();
    expect(f.state().inbox['not-persisted'].state).toBe('dispatching');
    expect(f.im.health().uncertainInputs).toBe(1);
  });
  it('cancels deferred chat inputs durably without resurrecting late retries or stopping another chat', async () => {
    const f = await fixture(null, undefined, true);
    let busy = true;
    let stopped = 0;
    const queued: IMMessageEvent[] = [];
    f.im.onMessage(event => {
      event.delivery!.awaitPersistence();
      if (event.text === '/stop') { stopped = event.delivery!.cancelPending!(); event.delivery!.accept(); return; }
      if (busy) { queued.push(event); event.delivery!.defer(); }
      else f.im.acknowledgeIncoming(event.messageId);
    });
    f.message('queued-before-stop');
    f.message('other-chat', { chats: [f.otherChat] });
    await f.im.reconcile();
    expect(f.state().inbox['queued-before-stop'].state).toBe('pending');
    f.message('stop', { text: '/stop' });
    await f.im.reconcile();
    expect(stopped).toBe(1);
    expect(f.state().inbox['queued-before-stop'].state).toBe('ignored');
    expect(f.state().inbox['other-chat'].state).toBe('pending');
    const late = queued.find(event => event.messageId === 'queued-before-stop')!;
    expect(late.delivery!.isCancelled!()).toBe(true);
    late.delivery!.defer();
    late.delivery!.accept();
    expect(f.state().inbox['queued-before-stop'].state).toBe('ignored');
    await f.im.dispose();
    busy = false;
    const before = f.received.length;
    await f.im.init();
    expect(f.received.slice(before).map(event => event.messageId)).toEqual(['other-chat']);
    expect(f.state().inbox['other-chat'].state).toBe('accepted');
  });

  it('reports restored uncertain receipts without copying completed history', async () => {
    const initial: BlueBubblesState = { version: 1, activatedAt: 1000, cursors: {},
      inbox: { interrupted: { receivedAt: 1000, state: 'dispatching' } },
      outbox: { interrupted: { chatId: 'any;-;owner@example.test', state: 'sending' },
        unknown: { chatId: 'any;-;owner@example.test', state: 'unknown' } } };
    for (let i = 0; i < 10_000; i++) {
      initial.inbox[`old-${i}`] = { receivedAt: 1000, state: 'accepted' };
      initial.outbox[`old-${i}`] = { chatId: 'any;-;owner@example.test', state: 'sent' };
    }
    const f = await fixture(initial);
    const snapshot = vi.spyOn(BlueBubblesReceipts.prototype, 'snapshot').mockImplementation(() => {
      throw new Error('health must not copy permanent history');
    });
    try { expect(f.im.health()).toMatchObject({ uncertainInputs: 1, uncertainSends: 2 }); }
    finally { snapshot.mockRestore(); }
    f.send.mockImplementation(async () => {
      expect(f.im.health()).toMatchObject({ uncertainInputs: 1, uncertainSends: 2 });
      return { guid: 'completed-send' };
    });
    await f.im.sendText(f.chat.guid, 'new send');
    f.im.onMessage(() => {
      expect(f.im.health()).toMatchObject({ uncertainInputs: 1, uncertainSends: 2 });
    });
    f.message('new-input');
    await f.webhook('new-input');
    await f.im.reconcile();
    expect(f.im.health()).toMatchObject({ uncertainInputs: 1, uncertainSends: 2 });
  });
  it('recognizes explicit group mentions without treating quotes or similar names as invocations', async () => {
    const f = await fixture();
    expect(f.im.isGroupInvocation('@Cindy help')).toBe(true);
    expect(f.im.getOwnerUserId()).toBe(f.chat.guid);
    expect(f.im.isGroup('any;+;real-format-group')).toBe(true);
    expect(f.im.isGroupInvocation('> @Cindy help')).toBe(false);
    expect(f.im.isGroupInvocation('“@Cindy”')).toBe(false);
    expect(f.im.isGroupInvocation('@Cindyness')).toBe(false);
  });
  it('re-fetches identity, deduplicates webhook/history and catches a missed message after restart', async () => {
    const f = await fixture();
    f.message('incoming-1');
    expect((await f.webhook('incoming-1')).status).toBe(202);
    await f.im.reconcile();
    await f.webhook('incoming-1');
    await f.im.reconcile();
    expect(f.received).toHaveLength(1);
    expect(f.received[0]).toMatchObject({ text: 'hello', speaker: { id: 'owner@example.test', isOwner: true } });
    await f.im.dispose();
    f.message('missed-2');
    await f.im.init();
    await f.im.reconcile();
    expect(f.received.map(row => row.messageId)).toEqual(['incoming-1', 'missed-2']);
    expect(f.state().inbox['incoming-1']?.state).toBe('accepted');
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each([false, true])('correlates machine sends across chat associations (sending chat first: %s)', async sendingFirst => {
    const f = await fixture(null, undefined, true);
    const config = f.im.getEditableConfig();
    await f.im.updateCredentials({ ...config, selfAccountAddresses: { [f.chat.guid]: config.ownerAddress } });
    await f.im.sendText(f.otherChat.guid, 'machine');
    const chats = sendingFirst ? [f.otherChat, f.chat] : [f.chat, f.otherChat];
    f.message('outbound', { isFromMe: true, handle: undefined, chats });
    f.message('manual', { isFromMe: true, handle: undefined });
    f.message('elsewhere', { isFromMe: true, handle: undefined, chats: [f.otherChat] });
    await f.im.reconcile();
    expect(f.received.map(e => [e.messageId, e.speaker?.id])).toEqual([['manual',config.ownerAddress]]);
    await f.im.dispose(); await f.im.init();
    expect(f.received).toHaveLength(1);
  });

  it('keeps the connection healthy and rechecks parked input as soon as the send confirms', async () => {
    const f = await fixture(null, undefined, true);
    const config = f.im.getEditableConfig();
    await f.im.updateCredentials({ ...config, selfAccountAddresses: { [f.chat.guid]: config.ownerAddress } });
    const statuses: string[] = [];
    f.im.onStatusChange(status => statuses.push(status.kind));
    let finish!: (value: { guid: string }) => void;
    f.send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const sending = f.im.sendText(f.otherChat.guid, 'outgoing');
    for (const id of ['echo-without-id', 'manual-during-send']) f.message(id, { isFromMe: true, handle: undefined, chats: [f.chat, f.otherChat] });
    await f.im.reconcile();
    expect(f.im.getStatus().kind).toBe('connected');
    expect(f.received).toHaveLength(0);
    finish({ guid: 'echo-without-id' });
    await sending;
    await vi.waitFor(() => expect(f.state().inbox['manual-during-send']?.state).toBe('accepted'));
    expect(f.state().inbox['echo-without-id']?.state).toBe('ignored');
    expect(f.received.map(row => row.messageId)).toEqual(['manual-during-send']);
    expect(statuses).not.toContain('error');
  });

  it('recovers manual input after an unknown send without resending or claiming delivery', async () => {
    const f = await fixture();
    const config = f.im.getEditableConfig();
    await f.im.updateCredentials({ ...config, selfAccountAddresses: { [f.chat.guid]: config.ownerAddress } });
    f.send.mockRejectedValueOnce(new Error('response lost'));
    await expect(f.im.sendText(f.chat.guid, 'outgoing')).rejects.toThrow('BLUEBUBBLES_SEND_UNKNOWN');
    f.message('late-echo', { isFromMe: true, handle: undefined, text: 'outgoing' });
    f.message('manual', { isFromMe: true, handle: undefined });
    await f.webhook('manual');
    vi.mocked(f.api.history).mockRejectedValueOnce(new Error('history unavailable'));
    await expect(f.im.reconcile()).rejects.toThrow('history unavailable');
    expect(f.received).toHaveLength(0);
    await f.im.reconcile();
    expect(f.received.map(event => event.messageId)).toEqual(['manual']);
    expect(f.im.health().uncertainSends).toBe(1);

    await f.im.dispose();
    f.message('manual-after-restart', { isFromMe: true, handle: undefined });
    await f.im.init();
    expect(f.received.map(event => event.messageId)).toEqual(['manual', 'manual-after-restart']);
    expect(f.state().inbox['late-echo'].state).toBe('pending');
    f.message('same-text-manual', { isFromMe: true, handle: undefined, text: 'outgoing' });
    await f.im.reconcile();
    expect(f.state().inbox['same-text-manual'].state).toBe('pending');
    const row = await f.api.message('late-echo');
    vi.mocked(f.api.history).mockResolvedValueOnce([{ ...row, tempGuid: f.send.mock.calls[0]![2] }]);
    await f.im.reconcile();
    expect(f.state().inbox['late-echo'].state).toBe('ignored');
    await vi.waitFor(() => expect(f.received.map(event => event.messageId)).toEqual(['manual', 'manual-after-restart', 'same-text-manual']));
    expect(f.im.health().uncertainSends).toBe(0);
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('isolates a possible file echo while delivering verified plain text', async () => {
    const f = await fixture();
    const config = f.im.getEditableConfig();
    await f.im.updateCredentials({ ...config, selfAccountAddresses: { [f.chat.guid]: config.ownerAddress } });
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-bb-send-'));
    try {
      const file = path.join(dir, 'sample.txt');
      await fs.writeFile(file, 'sample');
      vi.spyOn(f.api, 'sendFile').mockRejectedValueOnce(new Error('no response'));
      expect((await f.im.sendFile(f.chat.guid, file)).ok).toBe(false);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
    const self = { isFromMe: true, handle: undefined };
    f.message('file-copy', { ...self, text: 'caption', attachments: [{ guid: 'attachment' }] });
    f.message('incomplete', { ...self, text: null });
    f.message('plain-text', { ...self, attachments: [] });
    await f.im.reconcile();
    expect(f.received.map(event => event.messageId)).toEqual(['plain-text']);
    expect(f.im.health().uncertainSends).toBe(1);
  });

  it.each(['legacy', 'rotated-key'])('keeps unidentifiable self input pending with a %s receipt', async scenario => {
    const f = await fixture();
    const config = f.im.getEditableConfig();
    await f.im.updateCredentials({ ...config, selfAccountAddresses: { [f.chat.guid]: config.ownerAddress } });
    f.send.mockRejectedValueOnce(new Error('no response'));
    await expect(f.im.sendText(f.chat.guid, 'sample text')).rejects.toThrow('BLUEBUBBLES_SEND_UNKNOWN');
    await f.im.dispose();
    if (scenario === 'legacy') delete Object.values(f.state().outbox)[0]!.echoSignature;
    else f.secrets.set('test-bluebubbles-echo-key', 'replacement-test-key');
    f.message('ambiguous', { isFromMe: true, handle: undefined });
    f.message('from-peer', { isFromMe: false });
    await f.im.init();
    expect(f.received.map(event => event.messageId)).toEqual(['from-peer']);
    expect(f.state().inbox.ambiguous.state).toBe('pending');
  });

  it.each(['lookup', 'callback'])('releases manual input on a correlated error echo from %s', async source => {
    const f = await fixture();
    const config = f.im.getEditableConfig();
    await f.im.updateCredentials({ ...config, selfAccountAddresses: { [f.chat.guid]: config.ownerAddress } });
    let reject!: (error: Error) => void;
    f.send.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    const sending = f.im.sendText(f.chat.guid, 'outgoing');
    const tempGuid = f.send.mock.calls[0]![2];
    f.message('manual', { isFromMe: true, handle: undefined });
    await f.im.reconcile();
    expect(f.received).toHaveLength(0);
    f.message('failed-echo', { isFromMe: true, ...(source === 'lookup' && { tempGuid, error: 1 }) });
    await fetch(f.url(), { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'new-message', data: { guid: 'failed-echo', ...(source === 'callback' && { tempGuid, error: 1 }) } }) });
    try {
      await vi.waitFor(() => expect(f.received.map(event => event.messageId)).toEqual(['manual']));
    } finally {
      reject(new Error('send failed'));
      await expect(sending).rejects.toThrow('BLUEBUBBLES_SEND_UNKNOWN');
    }
    expect(f.im.health().uncertainSends).toBe(0);
  });

  it('keeps an owner-scoped reply pending for the verified speaker', async () => {
    const f = await fixture();
    await f.im.updateCredentials({ ...f.im.getEditableConfig(),
      selfAccountAddresses: { [f.chat.guid]: 'member@example.test' } });
    const parse = vi.fn((text: string) => text);
    const answer = f.im.requestTextReply(f.chat.guid, 'Owner response?', parse, undefined, undefined, 'test', 'owner');
    f.message('member', { text: 'sample member reply', isFromMe: true, handle: undefined });
    await f.im.reconcile();
    expect(parse).not.toHaveBeenCalled();
    expect(f.received[0]?.speaker?.isOwner).toBe(false);
    f.message('owner', { text: 'sample owner reply' });
    await f.im.reconcile();
    await expect(answer).resolves.toBe('sample owner reply');
  });

  it.each(['SMS', undefined, 'iMessage'])('checks the verified service for handle-less self input (%s)', async service => {
    const f = await fixture();
    const config = f.im.getEditableConfig();
    vi.mocked(f.api.chat).mockResolvedValue({ ...f.chat, participants: [{ address: config.ownerAddress, service }] });
    await f.im.updateCredentials({ ...config, selfAccountAddresses: { [f.chat.guid]: config.ownerAddress } });
    f.message('mapped', { isFromMe: true, handle: undefined, chats: [{ guid: f.chat.guid }] });
    f.message('explicit-sms', { isFromMe: true, handle: undefined, service: 'SMS', chats: [{ guid: f.chat.guid }] });
    await f.im.reconcile();
    expect(f.received.map(event => event.messageId)).toEqual(service === 'iMessage' ? ['mapped'] : []);
  });

  it('retains a matching outgoing receipt after a late transport failure', async () => {
    const f = await fixture(null, undefined, true);
    f.send.mockImplementationOnce(async (_chat, _body, id) => {
      f.message('echo', { isFromMe: true, chats: [f.otherChat, f.chat] });
      await fetch(f.url(), { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'new-message', data: { guid: 'echo', tempGuid: id } }) });
      await f.im.reconcile();
      throw new Error('response lost');
    });
    await expect(f.im.sendText(f.chat.guid, 'one send')).resolves.toEqual({messageId:'echo'});
    expect(f.received).toHaveLength(0);
    expect(f.im.health().uncertainSends).toBe(0);
  });

  it('drops own echoes, unrelated chats, reactions and bad callback tokens', async () => {
    const f = await fixture();
    f.message('own', { isFromMe: true });
    f.message('other', { chats: [{ guid: 'unconfigured' }] });
    f.message('reaction', { associatedMessageType: 2001 });
    f.message('sms', { handle: { address: 'owner@example.test', service: 'SMS' } });
    for (const guid of ['own', 'other', 'reaction', 'sms']) await f.webhook(guid);
    await f.im.reconcile();
    expect(f.received).toHaveLength(0);
    expect((await f.webhook('other', f.url() + 'invalid')).status).toBe(404);
    await expect(f.im.sendText('unconfigured', 'no')).rejects.toThrow('CHAT_NOT_CONNECTED');
    expect(f.send).not.toHaveBeenCalled();
  });

  it('keeps receiving confirmation replies while a handler awaits them', async () => {
    const f = await fixture();
    let reply: string | undefined;
    f.im.onMessage(async event => {
      if (event.messageId === 'question') reply = await f.im.requestTextReply(f.chat.guid, 'Confirm?', text => text === 'yes' ? text : null);
    });
    f.message('question');
    await f.webhook('question');
    await f.im.reconcile();
    f.message('answer', { text: 'yes' });
    await f.webhook('answer');
    await f.im.reconcile();
    expect(reply).toBe('yes');
    expect(f.received.map(row => row.messageId)).toEqual(['question']);
  });

  it.each([[false, false], [true, false], [false, true]])('preserves an answered waiter before its prompt HTTP response (shared=%s, sendFails=%s)', async (useShared, sendFails) => {
    const f = await fixture();
    let finishSend!: (value: { guid: string }) => void;
    let failSend!: (error: Error) => void;
    f.send.mockImplementationOnce(() => new Promise((resolve, reject) => { finishSend = resolve; failSend = reject; }));
    const parse = vi.fn((text: string) => text.trim() || null);
    let finishShared!: (value: string) => void;
    const shared = useShared ? { result: new Promise<string>(resolve => { finishShared = resolve; }),
      decide: (value: string) => { finishShared(value); return true; } } : undefined;
    const reply = f.im.requestTextReply(f.chat.guid, 'What should I do?', parse, undefined, shared);
    try {
      f.message('first-answer', { text: 'answer' });
      await f.webhook('first-answer');
      await f.im.reconcile();
      f.message('new-work', { text: 'do another task' });
      await f.webhook('new-work');
      await f.im.reconcile();
      expect(f.received.map(event => event.messageId)).toEqual(['new-work']);
      expect(f.state().inbox['new-work'].state).toBe('accepted');
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      if (sendFails) failSend(new Error('response timed out after delivery'));
      else finishSend({ guid: 'delivered-prompt' });
      await expect(reply).resolves.toBe('answer');
      expect(f.state().inbox['first-answer'].state).toBe('accepted');
      if (sendFails) expect(f.im.health().uncertainSends).toBe(1);
    }
  });

  it('cancels work preceding stop without losing a later request after restart', async () => {
    const f = await fixture();
    let finishPreparation!: () => void;
    const preparing = new Promise<void>(resolve => { finishPreparation = resolve; });
    let tail = Promise.resolve(), dropped = 0;
    const executed: string[] = [];
    f.im.onMessage(event => {
      event.delivery!.awaitPersistence();
      tail = tail.then(async () => {
        if (event.messageId === 'old-work') {
          await preparing;
          event.delivery!.defer();
        } else if (event.text === '/stop') {
          dropped = event.delivery!.cancelPending!();
          event.delivery!.accept();
        } else {
          executed.push(event.messageId);
          f.im.acknowledgeIncoming(event.messageId);
        }
      });
      return tail;
    });
    f.message('old-work');
    f.message('stop-boundary', { text: '/stop' });
    f.message('work-after-stop');
    try { await f.im.reconcile(); }
    finally { finishPreparation(); await tail; }
    expect(dropped).toBe(1);
    expect(f.state().inbox['old-work'].state).toBe('ignored');
    expect(f.state().inbox['work-after-stop'].state).toBe('pending');
    await f.im.dispose();
    await f.im.init();
    await tail;
    expect(executed).toEqual(['work-after-stop']);
    expect(f.state().inbox['work-after-stop'].state).toBe('accepted');
  });

  it.each([false, true])('keeps newer chat inputs behind a deferred input (restart=%s)', async restart => {
    const f = await fixture(null, undefined, true);
    let busy = true;
    const executed: string[] = [];
    f.im.onMessage(event => {
      event.delivery!.awaitPersistence();
      if (event.messageId === 'older' && busy) {
        event.delivery!.defer();
        busy = false;
        return;
      }
      executed.push(event.messageId);
      f.im.acknowledgeIncoming(event.messageId);
    });
    f.message('older');
    f.message('newer');
    f.message('other-chat-progress', { chats: [f.otherChat] });
    await f.im.reconcile();
    expect(executed).toEqual(['other-chat-progress']);
    expect(f.state().inbox.older.state).toBe('pending');
    expect(f.state().inbox.newer.state).toBe('pending');
    if (restart) { await f.im.dispose(); await f.im.init(); }
    else await f.im.reconcile();
    await f.im.reconcile();
    expect(executed).toEqual(['other-chat-progress', 'older', 'newer']);
    expect(f.state().inbox.older.state).toBe('accepted');
    expect(f.state().inbox.newer.state).toBe('accepted');
  });

  it('does not consume a deferred yes as permission for a later request', async () => {
    const f = await fixture();
    f.im.onMessage(event => { event.delivery!.awaitPersistence(); event.delivery!.defer(); });
    f.message('old-yes', { text: 'yes' });
    await f.webhook('old-yes');
    await f.im.reconcile();
    expect(f.state().inbox['old-yes'].state).toBe('pending');
    let resolve!: (answer: string) => void;
    const shared = { result: new Promise<string>(done => { resolve = done; }),
      decide: vi.fn((answer: string) => { resolve(answer); return true; }) };
    const reply = f.im.requestTextReply(f.chat.guid, 'Allow this new action?', text => text === 'yes' ? text : null, undefined, shared);
    await f.im.reconcile();
    expect(shared.decide).not.toHaveBeenCalled();
    expect(f.state().inbox['old-yes'].state).toBe('pending');
    f.message('delayed-yes', { text: 'yes', dateCreated: 1000 });
    await f.webhook('delayed-yes');
    await f.im.reconcile();
    expect(shared.decide).not.toHaveBeenCalled();
    f.message('new-yes', { text: 'yes' });
    await f.webhook('new-yes');
    await expect(reply).resolves.toBe('yes');
    expect(shared.decide).toHaveBeenCalledOnce();
    expect(f.state().inbox['new-yes'].state).toBe('accepted');
  });

  it.each([2001, 'like'])('keeps tapback %s in context while waiting for a text answer', async associatedMessageType => {
    const f = await fixture();
    const answer = f.im.requestTextReply(f.chat.guid, 'Which one?', text => text.trim() || null);
    await vi.waitFor(() => expect(f.api.sendText).toHaveBeenCalled());
    f.advance(100);
    f.message('tapback', { associatedMessageType, associatedMessageGuid: 'outbound', text: 'Liked "Which one?"' });
    await f.webhook('tapback');
    await f.im.reconcile();
    f.message('answer', { text: 'the blue one' });
    await f.webhook('answer');
    await f.im.reconcile();
    await expect(answer).resolves.toBe('the blue one');
    expect(f.received.map(event => event.messageId)).toEqual(['tapback']);
  });

  it.each(['/stop', '!stop'])('passes owner %s to the handler and cancels its waiting question', async text => {
    const f = await fixture();
    const parse = vi.fn((value: string) => value.trim() || null);
    const reply = f.im.requestTextReply(f.chat.guid, 'What should I do?', parse);
    const rejected = expect(reply).rejects.toThrow('BLUEBUBBLES_INTERACTION_CANCELLED');
    f.message('stop-question', { text });
    await f.webhook('stop-question');
    await f.im.reconcile();
    await rejected;
    expect(parse).not.toHaveBeenCalled();
    expect(f.received.map(event => event.messageId)).toContain('stop-question');
    const next = f.im.requestTextReply(f.chat.guid, 'Next question?', value => value === 'fresh' ? value : null);
    f.message('fresh-answer', { text: 'fresh' });
    await f.webhook('fresh-answer');
    await expect(next).resolves.toBe('fresh');
  });

  it('releases a cancelled request before the next HTTP message without cancelling another request', async () => {
    const f = await fixture();
    const abandoned = f.im.requestTextReply(f.chat.guid, 'Old question?', text => text, undefined, undefined, 'old-request');
    const cancelled = expect(abandoned).rejects.toThrow('BLUEBUBBLES_INTERACTION_CANCELLED');
    expect(f.im.cancelTextReply('different-request')).toBe(false);
    expect(f.im.cancelTextReply('old-request')).toBe(true);
    await cancelled;
    f.message('ordinary-after-cancel', { text: 'new work' });
    await f.webhook('ordinary-after-cancel');
    await f.im.reconcile();
    expect(f.received.map(event => event.messageId)).toContain('ordinary-after-cancel');
    const fresh = f.im.requestTextReply(f.chat.guid, 'New question?', text => text, undefined, undefined, 'new-request');
    expect(f.im.cancelTextReply('old-request')).toBe(false);
    f.message('fresh-reply', { text: 'new answer' });
    await f.webhook('fresh-reply');
    await expect(fresh).resolves.toBe('new answer');
  });

  it('keeps an occupied owner slot on its original request while a second permission waits for Desktop', async () => {
    const f = await fixture();
    let finishFirst!: (value: string) => void, finishSecond!: (value: string) => void;
    const firstShared = { result: new Promise<string>(resolve => { finishFirst = resolve; }),
      decide: vi.fn((value: string) => { finishFirst(value); return true; }) };
    const secondShared = { result: new Promise<string>(resolve => { finishSecond = resolve; }),
      decide: vi.fn((value: string) => { finishSecond(value); return true; }) };
    const first = f.im.requestTextReply(f.chat.guid, 'First permission?', text => text, undefined, firstShared, 'first');
    const second = f.im.requestTextReply(f.chat.guid, 'Second permission?', text => text, undefined, secondShared, 'second');
    const secondDecision = expect(second).resolves.toBe('desktop allowed');
    expect(f.im.cancelTextReply('second')).toBe(false);
    finishSecond('desktop allowed');
    await secondDecision;
    f.message('first-reply', { text: 'first allowed' });
    await f.webhook('first-reply');
    await expect(first).resolves.toBe('first allowed');
    expect(firstShared.decide).toHaveBeenCalledOnce();
    expect(secondShared.decide).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('delivers later messages when an earlier download fails, then recovers that pending receipt', async () => {
    const f = await fixture();
    f.message('broken', { attachments: [{ guid: 'unavailable', transferName: 'file.txt' }] });
    f.message('later');
    vi.spyOn(f.api, 'download').mockRejectedValue(new Error('temporarily unavailable'));
    await expect(f.im.reconcile()).rejects.toThrow('BLUEBUBBLES_RECEIVE_FAILED');
    expect(f.received.map(row => row.messageId)).toEqual(['later']);
    expect(f.state().inbox.broken?.state).toBe('pending');
    f.message('broken', { attachments: [] });
    f.advance(30_000);
    await f.im.reconcile();
    expect(f.received.map(row => row.messageId)).toEqual(['later', 'broken']);
  });

  it('records unknown sends without retry and does not replay interrupted dispatches', async () => {
    const f = await fixture();
    f.send.mockRejectedValue(new Error('request failed with secret URL'));
    await expect(f.im.sendText(f.chat.guid, 'one send')).rejects.toThrow('BLUEBUBBLES_SEND_UNKNOWN');
    f.im.onMessage(async () => { throw new Error('interrupted dispatch'); });
    f.message('uncertain');
    await f.webhook('uncertain');
    await f.im.reconcile();
    await f.im.dispose();
    await f.im.init();
    expect(f.received).toHaveLength(1);
    expect(f.im.health()).toMatchObject({ uncertainInputs: 1, uncertainSends: 1 });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('exposes capabilities in health and skips enhanced operations when Private API is unavailable', async () => {
    const f = await fixture();
    expect(f.im.health().capabilities).toEqual({ privateApi: false, helperConnected: false, enhanced: false });
    const setTyping = vi.spyOn(f.api, 'setTyping');
    const react = vi.spyOn(f.api, 'react');
    await expect(f.im.setTyping(f.chat.guid, true)).resolves.toBeUndefined();
    await expect(f.im.react(f.chat.guid, 'target', 'like')).resolves.toBe(false);
    expect(setTyping).not.toHaveBeenCalled();
    expect(react).not.toHaveBeenCalled();
    await expect(f.im.sendText(f.chat.guid, 'hello', { replyToMessageId: 'target' })).resolves.toEqual({ messageId: 'outbound' });
    expect(f.send.mock.calls[0]).toHaveLength(3);

    vi.mocked(f.api.info).mockResolvedValue({ private_api: true, helper_connected: false });
    await f.im.reconcile();
    expect(f.im.health().capabilities).toEqual({ privateApi: true, helperConnected: false, enhanced: false });
    await f.im.setTyping(f.chat.guid, true);
    await expect(f.im.react(f.chat.guid, 'target', 'like')).resolves.toBe(false);
    expect(setTyping).not.toHaveBeenCalled();
    expect(react).not.toHaveBeenCalled();

    vi.mocked(f.api.info).mockResolvedValue({ private_api: true, helper_connected: true });
    await f.im.reconcile();
    expect(f.im.health().capabilities).toEqual({ privateApi: true, helperConnected: true, enhanced: true });
    setTyping.mockResolvedValue(true);
    react.mockResolvedValue(true);
    await f.im.setTyping(f.chat.guid, true);
    expect(setTyping).toHaveBeenLastCalledWith(f.chat.guid, true);
    await f.im.setTyping(f.chat.guid, false);
    expect(setTyping).toHaveBeenLastCalledWith(f.chat.guid, false);
    await expect(f.im.react(f.chat.guid, 'target', 'like')).resolves.toBe(true);
    expect(react).toHaveBeenLastCalledWith(f.chat.guid, 'target', 'like', false, expect.any(Function));
    await expect(f.im.react(f.chat.guid, 'target', 'like', true)).resolves.toBe(true);
    expect(react).toHaveBeenLastCalledWith(f.chat.guid, 'target', 'like', true, expect.any(Function));
    f.send.mockClear();
    await f.im.sendText(f.chat.guid, 'hello', { replyToMessageId: 'target' });
    expect(f.send).toHaveBeenLastCalledWith(f.chat.guid, 'hello', expect.any(String), { selectedMessageGuid: 'target' });
  });

  it('serializes typing stop after a delayed start and clears it on disconnect', async () => {
    const typingCalls: Array<{ method: string; afterPost: boolean }> = [];
    let postHandled = false;
    let releasePost!: () => void;
    let startedPost!: () => void;
    const postStarted = new Promise<void>(resolve => { startedPost = resolve; });
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      if (url.pathname.endsWith('/typing')) {
        if (method === 'POST') {
          startedPost();
          await new Promise<void>(resolve => { releasePost = resolve; });
          postHandled = true;
        }
        typingCalls.push({ method, afterPost: postHandled });
        return Response.json({ status: 200, message: 'ok' });
      }
      return Response.json({ status: 200, data: {} });
    });
    const api = new BlueBubblesApi('http://127.0.0.1:1', 'test-only', fetcher);
    const f = await fixture(null, undefined, false, undefined, false, api);
    vi.mocked(f.api.info).mockResolvedValue({ private_api: true, helper_connected: true });
    await f.im.reconcile();
    const start = f.im.setTyping(f.chat.guid, true);
    await postStarted;
    const stop = f.im.setTyping(f.chat.guid, false);
    const disposing = f.im.dispose();
    await Promise.resolve();
    expect(typingCalls).toEqual([]);
    releasePost();
    await Promise.all([start, stop, disposing]);
    expect(typingCalls).toEqual([
      { method: 'POST', afterPost: true },
      { method: 'DELETE', afterPost: true },
    ]);
  });

  it('keeps a chat tracked for disconnect cleanup when the stop request fails', async () => {
    const f = await fixture();
    vi.mocked(f.api.info).mockResolvedValue({ private_api: true, helper_connected: true });
    await f.im.reconcile();
    const setTyping = vi.spyOn(f.api, 'setTyping')
      .mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(true);
    await f.im.setTyping(f.chat.guid, true);
    await f.im.setTyping(f.chat.guid, false);
    await f.im.dispose();
    expect(setTyping.mock.calls).toEqual([[f.chat.guid, true], [f.chat.guid, false], [f.chat.guid, false]]);
  });

  it('clears a new typing round started during the previous stop on disconnect', async () => {
    const f = await fixture();
    vi.mocked(f.api.info).mockResolvedValue({ private_api: true, helper_connected: true });
    await f.im.reconcile();
    let release!: (ok: boolean) => void;
    const pending = new Promise<boolean>(resolve => { release = resolve; });
    const setTyping = vi.spyOn(f.api, 'setTyping')
      .mockResolvedValueOnce(true).mockReturnValueOnce(pending).mockResolvedValue(true);
    const chat = f.chat.guid;
    await f.im.setTyping(chat, true);
    const stop = f.im.setTyping(chat, false);
    const restart = f.im.setTyping(chat, true);
    expect(setTyping.mock.calls).toEqual([[chat, true], [chat, false]]);
    release(true);
    await Promise.all([stop, restart]);
    await f.im.dispose();
    expect(setTyping.mock.calls).toEqual([[chat, true], [chat, false], [chat, true], [chat, false]]);
  });

  it('retries a skipped typing stop after the helper reconnects', async () => {
    const f = await fixture();
    const info = vi.mocked(f.api.info).mockResolvedValue({ private_api: true, helper_connected: true });
    await f.im.reconcile();
    const setTyping = vi.spyOn(f.api, 'setTyping').mockResolvedValueOnce(true);
    const chat = f.chat.guid;
    await f.im.setTyping(chat, true);
    info.mockResolvedValueOnce({ private_api: true, helper_connected: false });
    await f.im.reconcile();
    await f.im.setTyping(chat, false);
    await expect(setTyping.mock.results[1].value).resolves.toBe(false);
    await f.im.reconcile();
    setTyping.mockResolvedValue(true);
    await f.im.dispose();
    expect(setTyping.mock.calls).toEqual([[chat, true], [chat, false], [chat, false]]);
  });

  it('clears typing on disconnect when Private API is available', async () => {
    const f = await fixture();
    vi.mocked(f.api.info).mockResolvedValue({ private_api: true, helper_connected: true });
    await f.im.reconcile();
    const setTyping = vi.spyOn(f.api, 'setTyping').mockResolvedValue(true);
    await f.im.setTyping(f.chat.guid, true);
    setTyping.mockClear();
    await f.im.dispose();
    expect(setTyping).toHaveBeenCalledWith(f.chat.guid, false);
  });

  it.each([
    [2001, 3000, 'target', 'target', undefined],
    ['like', '-love', 'target', 'target', 'Liked "report ready"'],
    [2001, 3000, 'p:0/target', 'bp:target', undefined],
    ['like', '-love', 'p:12/target', 'bp:target', 'Liked "report ready"'],
  ] as const)('delivers inbound reactions as ambient context without marking them ignored (%s, %s, %s)', async (add, remove, addTarget, removeTarget, text) => {
    const f = await fixture();
    f.message('target', { text: 'report ready' });
    await f.webhook('target');
    await vi.waitFor(() => expect(f.received).toHaveLength(1));
    f.received.length = 0;
    f.message('reaction-add', { associatedMessageType: add, associatedMessageGuid: addTarget, text });
    f.message('reaction-remove', { associatedMessageType: remove, associatedMessageGuid: removeTarget, text: undefined });
    await f.webhook('reaction-add');
    await f.webhook('reaction-remove');
    await vi.waitFor(() => expect(f.received).toHaveLength(2));
    expect(f.received.map(event => [event.messageId, event.ambient, event.invoked, event.imessageReaction])).toEqual([
      ['reaction-add', true, false, { targetMessageId: 'target', reaction: 'like', emoji: '👍', removed: false }],
      ['reaction-remove', true, false, { targetMessageId: 'target', reaction: 'love', emoji: '❤️', removed: true }],
    ]);
    expect(f.received.every(event => event.text.includes('target'))).toBe(true);
    expect(f.state().inbox['reaction-add']?.state).toBe('accepted');
    expect(f.state().inbox['reaction-remove']?.state).toBe('accepted');
  });

  it('ignores echoed own tapbacks in self-account chats while keeping user tapbacks', async () => {
    const f = await fixture();
    const config = f.im.getEditableConfig();
    await f.im.updateCredentials({ ...config, selfAccountAddresses: { [f.chat.guid]: config.ownerAddress } });
    vi.mocked(f.api.info).mockResolvedValue({ private_api: true, helper_connected: true });
    await f.im.reconcile();
    f.message('target', { text: 'hello' });
    await f.im.reconcile();
    await vi.waitFor(() => expect(f.received).toHaveLength(1));
    f.received.length = 0;

    const request = vi.spyOn(f.api, 'request')
      .mockResolvedValueOnce({ guid: 'own-tapback' })
      .mockResolvedValueOnce({ guid: 'own-remove-tapback' });
    await expect(f.im.react(f.chat.guid, 'target', 'like')).resolves.toBe(true);
    f.message('own-tapback', {
      isFromMe: true, handle: undefined, associatedMessageType: 2001, associatedMessageGuid: 'p:0/target',
    });
    f.message('user-tapback', {
      isFromMe: true, handle: undefined, associatedMessageType: 2000, associatedMessageGuid: 'p:0/target',
    });
    await f.im.reconcile();
    expect(f.state().inbox['own-tapback']?.state).toBe('ignored');
    expect(f.state().inbox['user-tapback']?.state).toBe('accepted');
    expect(f.received).toHaveLength(1);
    expect(f.received[0]).toMatchObject({
      messageId: 'user-tapback',
      ambient: true,
      invoked: false,
      speaker: { id: config.ownerAddress, isOwner: true },
      imessageReaction: { targetMessageId: 'target', reaction: 'love', emoji: '❤️', removed: false },
    });
    expect(f.im.health().uncertainSends).toBe(0);

    f.received.length = 0;
    await expect(f.im.react(f.chat.guid, 'target', 'like', true)).resolves.toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    await f.im.dispose();
    await f.im.init();
    vi.mocked(f.api.info).mockResolvedValue({ private_api: true, helper_connected: true });
    f.message('own-remove-tapback', {
      isFromMe: true, handle: undefined, associatedMessageType: 3001, associatedMessageGuid: 'p:0/target',
    });
    await f.im.reconcile();
    expect(f.state().inbox['own-remove-tapback']?.state).toBe('ignored');
    expect(f.received).toHaveLength(0);
    expect(f.im.health().uncertainSends).toBe(0);
  });

  it('parks a matching in-flight tapback echo until react settles and does not block unrelated self input', async () => {
    const f = await fixture();
    const config = f.im.getEditableConfig();
    await f.im.updateCredentials({ ...config, selfAccountAddresses: { [f.chat.guid]: config.ownerAddress } });
    vi.mocked(f.api.info).mockResolvedValue({ private_api: true, helper_connected: true });
    await f.im.reconcile();

    let resolveReact!: (value: { guid: string }) => void;
    vi.spyOn(f.api, 'request').mockImplementationOnce(() => new Promise(resolve => { resolveReact = resolve; }));
    const reacting = f.im.react(f.chat.guid, 'target', 'like');
    f.message('own-tapback', {
      isFromMe: true, handle: undefined, associatedMessageType: 2001, associatedMessageGuid: 'p:0/target',
    });
    f.message('other-reaction', {
      isFromMe: true, handle: undefined, associatedMessageType: 2000, associatedMessageGuid: 'p:0/target',
    });
    await f.im.reconcile();
    await vi.waitFor(() => expect(f.received.map(event => event.messageId)).toEqual(['other-reaction']));
    f.message('manual-text', { isFromMe: true, handle: undefined, text: 'still works' });
    await f.im.reconcile();
    await vi.waitFor(() => expect(f.received.map(event => event.messageId)).toEqual(['other-reaction', 'manual-text']));
    expect(f.state().inbox['own-tapback']?.state).toBe('pending');

    resolveReact({ guid: 'own-tapback' });
    await expect(reacting).resolves.toBe(true);
    await vi.waitFor(() => expect(f.state().inbox['own-tapback']?.state).toBe('ignored'));
    expect(f.received.map(event => event.messageId)).toEqual(['other-reaction', 'manual-text']);
  });

  it('releases a parked matching tapback if the in-flight react request fails', async () => {
    const f = await fixture();
    const config = f.im.getEditableConfig();
    await f.im.updateCredentials({ ...config, selfAccountAddresses: { [f.chat.guid]: config.ownerAddress } });
    vi.mocked(f.api.info).mockResolvedValue({ private_api: true, helper_connected: true });
    await f.im.reconcile();

    let rejectReact!: (error: Error) => void;
    vi.spyOn(f.api, 'request').mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectReact = reject; }));
    const reacting = f.im.react(f.chat.guid, 'target', 'like');
    f.message('user-like', {
      isFromMe: true, handle: undefined, associatedMessageType: 2001, associatedMessageGuid: 'p:0/target',
    });
    await f.im.reconcile();
    expect(f.received).toHaveLength(0);

    rejectReact(new Error('network error'));
    await expect(reacting).rejects.toThrow('network error');
    await vi.waitFor(() => expect(f.state().inbox['user-like']?.state).toBe('accepted'));
    expect(f.received.map(event => event.messageId)).toEqual(['user-like']);
    expect(f.im.health().uncertainSends).toBe(0);
  });
});

it('gates typing, reactions and quoted replies on Private API availability', async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  let info: { private_api?: boolean; helper_connected?: boolean } = { private_api: false, helper_connected: true };
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname, ...(body === undefined ? {} : { body }) });
    if (url.pathname === '/api/v1/server/info') return Response.json({ status: 200, data: info });
    if (url.pathname === '/api/v1/message/text') return Response.json({ status: 200, data: { guid: 'sent' } });
    if (url.pathname === '/api/v1/message/react') return Response.json({ status: 200, data: { guid: 'reacted' } });
    return Response.json({ status: 200, message: 'ok' });
  });
  const api = new BlueBubblesApi('http://127.0.0.1:1234', 'test-only', fetcher);
  const chat = 'any;-;owner@example.test';
  const typingPath = `/api/v1/chat/${encodeURIComponent(chat)}/typing`;
  await api.info();
  expect(api.capabilities).toEqual({ privateApi: false, helperConnected: true, enhanced: false });
  await expect(api.setTyping(chat, true)).resolves.toBe(false);
  await expect(api.react(chat, 'target', 'like')).resolves.toBe(false);
  await expect(api.sendText(chat, 'hello', 'temp', { selectedMessageGuid: 'target' })).resolves.toEqual({ guid: 'sent' });
  expect(calls).toEqual([
    { method: 'GET', path: '/api/v1/server/info' },
    { method: 'POST', path: '/api/v1/message/text', body: { chatGuid: chat, message: 'hello', tempGuid: 'temp', method: 'apple-script' } },
  ]);

  calls.length = 0;
  info = { private_api: true, helper_connected: false };
  await api.info();
  expect(api.capabilities).toEqual({ privateApi: true, helperConnected: false, enhanced: false });
  await expect(api.setTyping(chat, true)).resolves.toBe(false);
  await expect(api.react(chat, 'target', 'like')).resolves.toBe(false);
  expect(calls).toEqual([{ method: 'GET', path: '/api/v1/server/info' }]);

  calls.length = 0;
  info = { private_api: true, helper_connected: true };
  await api.info();
  expect(api.capabilities).toEqual({ privateApi: true, helperConnected: true, enhanced: true });
  await expect(api.setTyping(chat, true)).resolves.toBe(true);
  await expect(api.setTyping(chat, false)).resolves.toBe(true);
  await expect(api.react(chat, 'target', 'love')).resolves.toBe(true);
  await expect(api.react(chat, 'target', 'love', true)).resolves.toBe(true);
  await api.sendText(chat, 'hello', 'temp', { selectedMessageGuid: 'target' });
  await api.sendText(chat, 'plain', 'temp2');
  expect(calls).toEqual([
    { method: 'GET', path: '/api/v1/server/info' },
    { method: 'POST', path: typingPath },
    { method: 'DELETE', path: typingPath },
    { method: 'POST', path: '/api/v1/message/react', body: { chatGuid: chat, selectedMessageGuid: 'target', reaction: 'love' } },
    { method: 'POST', path: '/api/v1/message/react', body: { chatGuid: chat, selectedMessageGuid: 'target', reaction: '-love' } },
    { method: 'POST', path: '/api/v1/message/text', body: { chatGuid: chat, message: 'hello', tempGuid: 'temp', method: 'private-api', selectedMessageGuid: 'target' } },
    { method: 'POST', path: '/api/v1/message/text', body: { chatGuid: chat, message: 'plain', tempGuid: 'temp2', method: 'apple-script' } },
  ]);
});

it('does not follow credential-bearing redirects or expose failed request URLs', async () => {
  const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new Error('http://server?password=secret'));
  const api = new BlueBubblesApi('http://127.0.0.1:1234', 'secret', fetcher);
  await expect(api.info()).rejects.toThrow('BLUEBUBBLES_REQUEST_FAILED');
  expect(fetcher.mock.calls[0]?.[1]?.redirect).toBe('error');
});

it('sends the required attachment name and preserves the uploaded bytes', async () => {
  const bytes = new Uint8Array([0, 137, 80, 78, 71, 255]);
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const form = await request.formData();
    if (!form.get('name')) return new Response('{}', { status: 400 });
    expect(form.get('name')).toBe('original.png');
    expect(form.get('chatGuid')).toBe('any;-;owner@example.test');
    expect(form.get('tempGuid')).toBe('upload-once');
    const attachment = form.get('attachment') as File;
    expect(attachment.name).toBe('original.png');
    expect(new Uint8Array(await attachment.arrayBuffer())).toEqual(bytes);
    return Response.json({ status: 200, data: { guid: 'sent-attachment' } });
  };
  const api = new BlueBubblesApi('http://127.0.0.1:1234', 'test-only', fetcher);
  await expect(api.sendFile('any;-;owner@example.test', bytes, 'original.png', 'upload-once'))
    .resolves.toEqual({ guid: 'sent-attachment' });
});

it('streams a local attachment above the inbound preview limit through the connected bridge', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-bb-send-large-'));
  try {
    const file = path.join(dir, 'large.bin');
    await fs.writeFile(file, '');
    await fs.truncate(file, BLUEBUBBLES_MAX_BYTES + 1);
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_, init) => {
      const form = init!.body as FormData;
      const attachment = form.get('attachment') as File;
      expect(attachment.name).toBe('report.bin');
      expect(attachment.size).toBe(BLUEBUBBLES_MAX_BYTES + 1);
      const reader = attachment.stream().getReader();
      try {
        const chunk = await reader.read();
        expect(chunk.value?.length).toBeGreaterThan(0);
        expect(chunk.value?.length).toBeLessThan(attachment.size);
      } finally { await reader.cancel(); }
      return Response.json({ status: 200, data: { guid: 'large-upload' } });
    });
    const api = new BlueBubblesApi('http://127.0.0.1:1234', 'test-only', fetcher);
    const f = await fixture(null, undefined, false, undefined, false, api);
    await expect(f.im.sendFile(f.chat.guid, file, 'report.bin')).resolves.toEqual({ ok: true, messageId: 'large-upload' });
    expect(fetcher).toHaveBeenCalledOnce();
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

it('uploads the original bytes when the source file is rewritten during the send', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-bb-send-rewrite-'));
  try {
    const file = path.join(dir, 'report.bin');
    await fs.writeFile(file, 'before');
    const uploaded: string[] = [];
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_, init) => {
      await fs.writeFile(file, 'after!');
      uploaded.push(await ((init!.body as FormData).get('attachment') as File).text());
      return Response.json({ status: 200, data: { guid: 'snapshot-upload' } });
    });
    const api = new BlueBubblesApi('http://127.0.0.1:1234', 'test-only', fetcher);
    const f = await fixture(null, undefined, false, undefined, false, api);
    await expect(f.im.sendFile(f.chat.guid, file)).resolves.toEqual({ ok: true, messageId: 'snapshot-upload' });
    expect(uploaded).toEqual(['before']);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

it('registers and removes only its exact callback while preserving an existing bridge', async () => {
  const rows = [{ id: 1, url: 'http://bridge.local/production', events: ['new-message'] }];
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const pathname = new URL(String(input)).pathname;
    if (init?.method === 'POST') rows.push({ id: 2, ...JSON.parse(String(init.body)) });
    if (init?.method === 'DELETE') {
      const index = rows.findIndex(row => pathname === `/api/v1/webhook/${row.id}`);
      expect(index).toBe(1);
      rows.splice(index, 1);
      return Response.json({ status: 200, message: 'deleted' });
    }
    return Response.json({ status: 200, data: rows });
  });
  const api = new BlueBubblesApi('http://127.0.0.1:1234', 'test-only', fetcher);
  const callback = 'http://127.0.0.1:18747/im/events/test';
  await api.registerWebhook(callback);
  await api.registerWebhook(callback);
  expect(rows).toHaveLength(2);
  await api.unregisterWebhook(callback);
  expect(rows.map(row => row.id)).toEqual([1]);
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});

it.each(['text', 'attachment'] as const)('reports a denied Apple event during final %s delivery without replay', async kind => {
  const f = await fixture();
  const fetcher = vi.fn(async () => Response.json({ status: 500, message: kind === 'text' ? 'Message Send Error' : 'Attachment Send Error',
    error: { type: 'iMessage Error', message: 'Command failed: osascript (synthetic)\n12:19: execution error: Not authorized to send Apple events to Messages. (-1743)\n' } }, { status: 500 }));
  const api = new BlueBubblesApi(f.api.origin, 'test-only', fetcher);
  f.send.mockImplementation(api.sendText.bind(api));
  vi.spyOn(f.api, 'sendFile').mockImplementation(api.sendFile.bind(api));
  const output = { userId: f.chat.guid, terminal: 'done' as const, text: kind === 'text' ? 'sample' : '',
    mediaAbsPaths: kind === 'attachment' ? [fileURLToPath(new URL('./api.ts', import.meta.url))] : [] };
  await expect(f.im.commitFinal(output)).rejects.toThrow('BLUEBUBBLES_AUTOMATION_DENIED');
  expect(fetcher).toHaveBeenCalledTimes(1);
  const reopened = await fixture(f.state());
  expect(reopened.im.health()).toMatchObject({ uncertainSends: 1, automationDenied: true });
  expect(reopened.send).not.toHaveBeenCalled();
});

it('keeps a generic attachment failure uncertain even when the command quotes a denial', async () => {
  const f = await fixture();
  const response = { status: 500, error: { type: 'iMessage Error',
    message: 'Command failed: osascript -e "execution error: sample (-1743)"\nexecution error: timed out (-1712)' } };
  const fetcher = vi.fn(async () => Response.json(response, { status: 500 }));
  const api = new BlueBubblesApi(f.api.origin, 'test-only', fetcher);
  vi.spyOn(f.api, 'sendFile').mockImplementation(api.sendFile.bind(api));
  await expect(f.im.commitFinal({ userId: f.chat.guid, terminal: 'done', text: 'sample',
    mediaAbsPaths: [fileURLToPath(new URL('./api.ts', import.meta.url))] })).rejects.toThrow('BLUEBUBBLES_SEND_UNKNOWN');
  expect(f.im.health().automationDenied).toBeUndefined();
  expect(f.im.health().uncertainSends).toBe(1);
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
