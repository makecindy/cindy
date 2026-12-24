import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it, vi } from 'vitest';
import { createIMessageMcpServer } from '../imessageMcpServer';
import { beginChannelToolScope } from '../../im/shared/channelToolScope';

it('rejects stale scopes, cross-chat guest sends and files outside the guest working directory', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-imessage-tools-'));
  const work = path.join(root, 'work'); await fs.mkdir(work);
  const outside = path.join(root, 'private.txt'); await fs.writeFile(outside, 'private');
  const inside = path.join(work, 'answer.txt'); await fs.writeFile(inside, 'answer');
  const im = { sendText: vi.fn(async () => ({ messageId: 'sent' })), sendFile: vi.fn(async () => ({ ok: true as const, messageId: 'file' })),
    readHistory: vi.fn(async () => []), listChats: () => [{ guid: 'current' }, { guid: 'other' }],
    fetchAttachment: vi.fn(async (_chat: string, _message: string, guid: string, dir: string) =>
      ({ path: path.join(dir, `${guid}.mov`), name: 'clip.mov', bytes: 96_000_000, totalBytes: 96_000_000, complete: true })),
    health: () => ({ lastCatchUpAt: null, lastWebhookAt: null, uncertainInputs: 0, uncertainSends: 0, capabilities: { privateApi: false, helperConnected: false, enhanced: false } }) };
  const server = createIMessageMcpServer({ getSessionContext: () => ({ agentKind: 'codex', sessionId: 's', sessionInstanceId: 'i', workingDir: work }) });
  const client = new Client({ name: 'imessage-test', version: '1' });
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  let release = () => {};
  try {
    expect((await client.callTool({ name: 'send_text', arguments: { text: 'no scope' } })).isError).toBe(true);
    release = beginChannelToolScope({ sessionId: 's', sessionInstanceId: 'i', scope: {
      channel: 'imessage', im, botId: 'b', laneUserId: 'current', chatId: 'current', chatKind: 'group', requesterIsOwner: false, companion: true,
    } });
    expect((await client.callTool({ name: 'send_text', arguments: { text: 'hello', chat_id: 'other' } })).isError).toBe(true);
    expect((await client.callTool({ name: 'send_file', arguments: { path: outside } })).isError).toBe(true);
    expect(im.sendText).not.toHaveBeenCalled();
    expect(im.sendFile).not.toHaveBeenCalled();
    expect((await client.callTool({ name: 'send_file', arguments: { path: inside } })).isError).not.toBe(true);
    expect(im.sendFile).toHaveBeenCalledWith('current', await fs.realpath(inside), undefined);
    expect((await client.callTool({ name: 'fetch_attachment', arguments: { message_id: 'm1', attachment_guid: 'a1' } })).isError).not.toBe(true);
    expect(im.fetchAttachment).toHaveBeenCalledWith('current', 'm1', 'a1', path.join(await fs.realpath(work), 'imessage-attachments'));
    await fs.rm(path.join(work, 'imessage-attachments'), { recursive: true });
    await fs.mkdir(path.join(root, 'elsewhere'));
    await fs.symlink(path.join(root, 'elsewhere'), path.join(work, 'imessage-attachments'), 'junction');
    expect((await client.callTool({ name: 'fetch_attachment', arguments: { message_id: 'm1', attachment_guid: 'a1' } })).isError).toBe(true);
    expect(im.fetchAttachment).toHaveBeenCalledTimes(1);
    release();
    expect((await client.callTool({ name: 'send_text', arguments: { text: 'late' } })).isError).toBe(true);
    expect((await client.callTool({ name: 'fetch_attachment', arguments: { message_id: 'm1', attachment_guid: 'a1' } })).isError).toBe(true);
    expect(im.fetchAttachment).toHaveBeenCalledTimes(1);
    expect(im.sendText).not.toHaveBeenCalled();
  } finally { release(); await client.close(); await server.close(); await fs.rm(root, { recursive: true, force: true }); }
});

it('falls back to the lane scope only when no inbound turn is active', async () => {
  const im = { sendText: vi.fn(async () => ({ messageId: 'sent' })), sendFile: vi.fn(async () => ({ ok: true as const, messageId: 'file' })),
    readHistory: vi.fn(async () => []), listChats: () => [{ guid: 'lane' }, { guid: 'inbound' }],
    fetchAttachment: vi.fn(async (_chat: string, _message: string, guid: string, dir: string) =>
      ({ path: path.join(dir, `${guid}.mov`), name: 'clip.mov', bytes: 96_000_000, totalBytes: 96_000_000, complete: true })),
    health: () => ({ lastCatchUpAt: null, lastWebhookAt: null, uncertainInputs: 0, uncertainSends: 0, capabilities: { privateApi: false, helperConnected: false, enhanced: false } }) };
  let lane: Parameters<typeof beginChannelToolScope>[0]['scope'] | null = null;
  const laneScope = vi.fn(async () => lane as never);
  const server = createIMessageMcpServer({ getSessionContext: () => ({ agentKind: 'codex', sessionId: 's', sessionInstanceId: 'i', workingDir: '' }), laneScope });
  const client = new Client({ name: 'imessage-lane-test', version: '1' });
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  let release = () => {};
  try {
    expect((await client.callTool({ name: 'send_text', arguments: { text: 'nothing' } })).isError).toBe(true);
    lane = { channel: 'imessage', im, botId: 'b', laneUserId: 'lane', chatId: 'lane', chatKind: 'direct', requesterIsOwner: true, companion: true };
    expect((await client.callTool({ name: 'send_text', arguments: { text: 'sample ready' } })).isError).not.toBe(true);
    expect(im.sendText).toHaveBeenLastCalledWith('lane', 'sample ready');
    lane = { ...lane, assertCurrent: () => { throw new Error('IMESSAGE_LANE_TURN_CHANGED'); } };
    expect((await client.callTool({ name: 'send_text', arguments: { text: 'stale' } })).isError).toBe(true);
    expect(im.sendText).not.toHaveBeenCalledWith('lane', 'stale');
    release = beginChannelToolScope({ sessionId: 's', sessionInstanceId: 'i', scope: {
      channel: 'imessage', im, botId: 'b', laneUserId: 'inbound', chatId: 'inbound', chatKind: 'group', requesterIsOwner: false, companion: true,
    } });
    laneScope.mockClear();
    await client.callTool({ name: 'send_text', arguments: { text: 'reply' } });
    expect(im.sendText).toHaveBeenLastCalledWith('inbound', 'reply');
    expect(laneScope).not.toHaveBeenCalled();
  } finally { release(); await client.close(); await server.close(); }
});

it('passes quoted reply targets and tapback reactions through scoped tools', async () => {
  const im = {
    sendText: vi.fn(async () => ({ messageId: 'sent' })),
    sendFile: vi.fn(async () => ({ ok: true as const, messageId: 'file' })),
    readHistory: vi.fn(async () => []),
    listChats: () => [{ guid: 'current' }],
    fetchAttachment: vi.fn(),
    react: vi.fn(async () => true),
    health: () => ({ lastCatchUpAt: null, lastWebhookAt: null, uncertainInputs: 0, uncertainSends: 0,
      capabilities: { privateApi: true, helperConnected: true, enhanced: true } }),
  };
  const server = createIMessageMcpServer({ getSessionContext: () => ({ agentKind: 'codex', sessionId: 's', sessionInstanceId: 'i', workingDir: '' }) });
  const client = new Client({ name: 'imessage-reaction-test', version: '1' });
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  const release = beginChannelToolScope({ sessionId: 's', sessionInstanceId: 'i', scope: {
    channel: 'imessage', im, botId: 'b', laneUserId: 'current', chatId: 'current', chatKind: 'direct', requesterIsOwner: true, companion: true,
  } });
  try {
    expect((await client.callTool({ name: 'send_text', arguments: { text: 'reply', reply_to_message_id: 'target' } })).isError).not.toBe(true);
    expect(im.sendText).toHaveBeenLastCalledWith('current', 'reply', { replyToMessageId: 'target' });
    expect((await client.callTool({ name: 'set_reaction', arguments: { message_id: 'target', reaction: 'like' } })).isError).not.toBe(true);
    expect(im.react).toHaveBeenLastCalledWith('current', 'target', 'like', false);
    im.react.mockResolvedValueOnce(false);
    const skipped = await client.callTool({ name: 'set_reaction', arguments: { message_id: 'target', reaction: 'love', remove: true } });
    expect(skipped.isError).not.toBe(true);
    expect(JSON.parse((skipped.content as Array<{ text: string }>)[0]!.text)).toEqual({ sent: false });
    expect(im.react).toHaveBeenLastCalledWith('current', 'target', 'love', true);
  } finally { release(); await client.close(); await server.close(); }
});
