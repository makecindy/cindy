import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiscordIM, DiscordOperationError, type DiscordIMOptions, type IMHost } from '@cindy/im';
import { createDiscordMcpServer } from '../discordMcpServer';
import { beginChannelToolScope, resetChannelToolScopeForTests } from '../../im/shared/channelToolScope';

afterEach(() => resetChannelToolScopeForTests());
type DiscordGatewayFactory = NonNullable<DiscordIMOptions['gatewayFactory']>;
async function setup(scope: 'owner' | 'group' | 'companion' | 'missing' = 'owner', workingDir = os.tmpdir()) {
  let allowed = true;
  let originCurrent = true;
  let release = () => {};
  let afterFetch = () => {};
  const secrets = new Map([['discord-bot-token', 'fake-not-a-token'], ['discord-owner-user-id', '1'], ['discord-bot-lifecycle-announcement', 'false']]);
  const rest = { get: vi.fn(async () => []), post: vi.fn(async () => ({ id: '90' })), put: vi.fn(), delete: vi.fn(), patch: vi.fn() };
  const channel = { id: '30', guildId: '10', parentId: '20', parent: { id: '20', guildId: '10', type: 0 }, type: 11, name: 'thread', isTextBased: () => true, isSendable: () => true, messages: {}, permissionsFor: () => ({ has: () => true }), send: vi.fn<(payload: unknown) => Promise<{ id: string }>>(async () => ({ id: '91' })) };
  const forum = { id: '40', guildId: '10', type: 15, name: 'dokii', isTextBased: () => false, permissionsFor: () => ({ has: () => true }) };
  const parent = { id: '20', guildId: '10', type: 0, name: 'general', isTextBased: () => true, messages: {}, permissionsFor: () => ({ has: () => true }) };
  const senderId = 'abcdef123456';
  const sdk = { user: { id: '2' }, rest, channels: { fetch: vi.fn(async (id: string) => { afterFetch(); return id === '40' ? forum : id === '20' ? parent : channel; }), cache: new Map([['20', parent], ['30', channel], ['40', forum]]) } };
  const host: IMHost = {
    secrets: { read: key => secrets.get(key) ?? null, write: (key, value) => { secrets.set(key, value); return true; }, remove: key => { secrets.delete(key); }, isAvailable: () => true },
    ipc: { handle() {}, broadcast() {}, throwIpcError() { throw new Error('invalid'); } },
    paths: { feishuMediaDir: os.tmpdir() }, httpPostForm: async () => ({ status: 200, body: {} }),
  };
  const im = new DiscordIM(host, { gatewayFactory: (ev: Parameters<DiscordGatewayFactory>[0]) => ({
    appId: '2', botTag: 'fake', client: sdk, connect: async () => ev.onStatus({ kind: 'connected', appId: 'fake' }), destroy: async () => {},
    }) as unknown as ReturnType<DiscordGatewayFactory>, channelAccess: { read: () => ({ channels: [{ guildId: '10', channelId: '20', allowMembers: true }, { guildId: '10', channelId: '40', allowMembers: true }] }) } });
  await im.init();
  const personalAccess = vi.fn(async (...args: unknown[]) => {
    if (scope !== 'owner') throw new DiscordOperationError('DISCORD_TRIGGER_TRANSPORT_REQUIRED');
    const selectedSender = args[1];
    if (typeof selectedSender === 'string' && selectedSender !== senderId) throw new DiscordOperationError('DISCORD_SENDER_UNAVAILABLE');
    return { im, assertCurrent: () => { if (!allowed) throw new DiscordOperationError('DISCORD_CALLER_CHANGED'); } };
  });
  if (scope === 'group' || scope === 'companion') release = beginChannelToolScope({ sessionId: 's', sessionInstanceId: 'i', scope: {
    channel: 'discord', im, botId: '2', laneUserId: 'g/10/20/30', chatId: '30', chatKind: 'group', requesterIsOwner: scope === 'companion', companion: scope === 'companion', triggerMessageId: '8',
    assertCurrent: () => { if (!originCurrent) throw new DiscordOperationError('DISCORD_SCOPE_ACCOUNT_CHANGED'); },
  } });
  const authorizeFile = vi.fn(async () => true);
  const server = createDiscordMcpServer({ getSessionContext: () => ({ agentKind: 'codex', sessionId: 's', sessionInstanceId: 'i', workingDir }), personalAccess,
    listSenders: () => [{ senderId, botId: 'emberville-bug-reporter', botContextId: '2' }], authorizeFile });
  const client = new Client({ name: 'discord-test', version: '1' }); const [tx, sx] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(sx), client.connect(tx)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const output = await client.callTool({ name, arguments: args });
    return { error: output.isError, body: JSON.parse((output.content as Array<{ text: string }>)[0].text) };
  };
  return { call, rest, channel, forum, senderId, personalAccess, authorizeFile, expire: () => release(), afterFetch: (fn: () => void) => { afterFetch = fn; }, revokeOrigin: () => { originCurrent = false; }, revokeAccount: () => { allowed = false; }, close: async () => { release(); await client.close(); await server.close(); await im.dispose(); } };
}
describe('Discord MCP host bridge', () => {
  it('lets an ordinary owner task discover schemas and actively send through the existing personal bot', async () => {
    const h = await setup();
    try {
      expect((await h.call('list_tools')).body.data.map((t: { name: string }) => t.name)).toContain('search');
      expect((await h.call('list_tools', { name: 'history' })).body.data.inputSchema.properties.limit.maximum).toBe(50);
      expect((await h.call('list_tools', { name: 'list_threads' })).body.data.inputSchema.properties.before.description).toContain('nextBefore');
      expect((await h.call('call_tool', { name: 'send_message', args: { lane: 'g/10/20/30', text: 'hello' } })).error).not.toBe(true);
      expect(h.rest.post).toHaveBeenCalledTimes(1);
      h.revokeAccount(); expect((await h.call('status')).error).toBe(true);
    } finally { await h.close(); }
  });
  it('lists connected partner senders and uses only an enumerated sender id for channel operations', async () => {
    const h = await setup();
    try {
      const listed = await h.call('list_senders');
      expect(listed.body.data.senders).toEqual([{ senderId: h.senderId, botId: 'emberville-bug-reporter', botContextId: '2' }]);
      const channels = await h.call('call_tool', { name: 'list_channels', args: { sender_id: h.senderId } });
      expect(channels.error).not.toBe(true);
      expect(channels.body.data.lanes).toContainEqual(expect.objectContaining({ laneId: 'g/10/40', type: 'forum' }));
      expect(h.personalAccess).toHaveBeenLastCalledWith(expect.anything(), h.senderId);
      const denied = await h.call('call_tool', { name: 'send_message', args: { sender_id: '111111111111', lane: 'g/10/20/30', text: 'no' } });
      expect(denied.body.errorCode).toBe('DISCORD_SENDER_UNAVAILABLE');
      expect(h.rest.post).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });
  it('creates and reads back one Forum post through the selected sender and rejects direct messages', async () => {
    const h = await setup();
    const title = 'Controller pages test'; const body = 'Shoulder buttons do not turn pages.';
    h.rest.get.mockResolvedValueOnce({ id: '90', name: title, parent_id: '40', guild_id: '10', type: 11 } as never)
      .mockResolvedValueOnce([{ id: '91', channel_id: '90', author: { id: '2' }, content: body, attachments: [] }] as never);
    try {
      const created = await h.call('call_tool', { name: 'create_forum_post', args: { sender_id: h.senderId, lane: 'g/10/40', title, body } });
      expect(created.error).not.toBe(true);
      expect(created.body.data).toMatchObject({ channelId: '40', channelName: 'dokii', guildId: '10', threadId: '90', title, body, messageId: '91', url: 'https://discord.com/channels/10/90/91' });
      expect(h.rest.post).toHaveBeenCalledWith('/channels/40/threads', expect.objectContaining({ body: { name: title, message: { content: body, allowed_mentions: { parse: [] } } } }));
      const dm = await h.call('call_tool', { name: 'create_forum_post', args: { sender_id: h.senderId, lane: '1', title, body } });
      expect(dm.body.errorCode).toBe('DISCORD_GUILD_LANE_REQUIRED');
      expect(h.rest.post).toHaveBeenCalledTimes(1);
    } finally { await h.close(); }
  });
  it('attaches an authorized task file to the initial Forum post and verifies the returned attachment', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-discord-forum-file-'));
    const work = path.join(root, 'work'); await fs.mkdir(work);
    const file = path.join(work, 'evidence.txt'); await fs.writeFile(file, 'proof');
    const h = await setup('owner', work);
    h.rest.get.mockResolvedValueOnce({ id: '90', name: 'File-backed Forum post', parent_id: '40', guild_id: '10', type: 11 } as never)
      .mockResolvedValueOnce([{ id: '91', channel_id: '90', author: { id: '2' }, content: 'Body with file', attachments: [
        { id: 'a1', filename: 'evidence.txt', url: 'https://cdn.invalid/evidence.txt', size: 5 },
      ] }] as never);
    try {
      const result = await h.call('call_tool', { name: 'create_forum_post', args: { sender_id: h.senderId, lane: 'g/10/40',
        title: 'File-backed Forum post', body: 'Body with file', path: file } });
      expect(result.error).not.toBe(true);
      expect(h.rest.post).toHaveBeenCalledWith('/channels/40/threads', expect.objectContaining({ files: [{ name: 'evidence.txt', data: Buffer.from('proof') }] }));
      expect(result.body.data.attachments).toEqual([{ id: 'a1', name: 'evidence.txt', url: 'https://cdn.invalid/evidence.txt', size: 5 }]);
      expect(h.authorizeFile).not.toHaveBeenCalled();
    } finally { await h.close(); await fs.rm(root, { recursive: true, force: true }); }
  });
  it('does not allow a trigger-lane task to select a different Discord sender', async () => {
    const h = await setup('companion');
    try {
      expect((await h.call('list_senders')).body.errorCode).toBe('DISCORD_SENDER_SCOPE_LOCKED');
      expect((await h.call('call_tool', { name: 'list_channels', args: { sender_id: h.senderId } })).body.errorCode).toBe('DISCORD_SENDER_SCOPE_LOCKED');
    } finally { await h.close(); }
  });
  it('keeps public/member turns inside their lane and prevents member edits/deletes', async () => {
    const h = await setup('group');
    try {
      expect((await h.call('call_tool', { name: 'history', args: { lane: '1' } })).body.errorCode).toBe('DISCORD_LANE_DENIED');
      expect((await h.call('call_tool', { name: 'edit_message', args: { message_id: '7', text: 'edit' } })).body.errorCode).toBe('DISCORD_OWNER_REQUIRED');
      expect((await h.call('call_tool', { name: 'send_message', args: { text: 'in lane' } })).error).not.toBe(true);
      expect(h.personalAccess).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });
  it('rejects a lease lost during fetch and never falls back from a companion to the personal bot', async () => {
    const h = await setup('companion');
    try {
      h.afterFetch(() => h.expire());
      expect((await h.call('call_tool', { name: 'send_message', args: { text: 'late' } })).body.errorCode).toBe('DISCORD_SCOPE_EXPIRED');
      expect(h.rest.post).not.toHaveBeenCalled();
      expect((await h.call('call_tool', { name: 'send_message', args: { lane: 'g/10/20/30', text: 'fallback' } })).body.errorCode).toBe('DISCORD_TRIGGER_TRANSPORT_REQUIRED');
      expect(h.rest.post).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });
  it('rejects an origin-account change even while the old scope object is still registered', async () => {
    const h = await setup('companion');
    try {
      h.afterFetch(() => h.revokeOrigin());
      expect((await h.call('call_tool', { name: 'send_message', args: { text: 'stale account' } })).body.errorCode).toBe('DISCORD_SCOPE_ACCOUNT_CHANGED');
      expect(h.rest.post).not.toHaveBeenCalled(); expect(h.personalAccess).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });
  it('sends current-workdir files through the existing attachment path; members cannot borrow an owner outside-path grant', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-discord-files-')); const work = path.join(root, 'work'); await fs.mkdir(work);
    const inside = path.join(work, 'answer.txt'); const outside = path.join(root, 'private.txt'); await fs.writeFile(inside, 'answer'); await fs.writeFile(outside, 'private');
    const h = await setup('group', work);
    try {
      expect((await h.call('call_tool', { name: 'send_file', args: { path: outside } })).body.errorCode).toBe('FILE_ACCESS_DENIED');
      expect(h.authorizeFile).not.toHaveBeenCalled(); expect(h.channel.send).not.toHaveBeenCalled();
      expect((await h.call('call_tool', { name: 'send_file', args: { path: inside } })).error).not.toBe(true); expect(h.channel.send).toHaveBeenCalledTimes(1);
    } finally { await h.close(); await fs.rm(root, { recursive: true, force: true }); }
  });

  it('tries files above 8 MiB and reports a lower Discord target limit without retrying', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-discord-size-'));
    const file = path.join(root, 'attachment.bin');
    const h = await setup('group', root);
    try {
      await fs.writeFile(file, '');
      await fs.truncate(file, 8 * 1024 * 1024 + 1);
      h.channel.send.mockRejectedValueOnce({ status: 400, code: 40005 });
      const send = () => h.call('call_tool', { name: 'send_file', args: { path: file } });
      expect((await send()).body.errorCode).toBe('FILE_EMPTY_OR_TOO_LARGE');
      expect(h.channel.send).toHaveBeenCalledOnce();
      await fs.truncate(file, 25 * 1024 * 1024);
      expect((await send()).body.errorCode).toBe('FILE_EMPTY_OR_TOO_LARGE');
      expect(h.channel.send).toHaveBeenCalledOnce();
    } finally { await h.close(); await fs.rm(root, { recursive: true, force: true }); }
  });

  it('uploads checked bytes when the path becomes an outside symlink during channel fetch', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-discord-swap-'));
    const work = path.join(root, 'work'); await fs.mkdir(work);
    const file = path.join(work, 'answer.txt'); const outside = path.join(root, 'private.txt');
    await fs.writeFile(file, 'answer'); await fs.writeFile(outside, 'private');
    const h = await setup('group', work);
    h.afterFetch(() => {
      fsSync.unlinkSync(file); fsSync.symlinkSync(outside, file);
    });
    try {
      expect((await h.call('call_tool', { name: 'send_file', args: { path: file } })).error).not.toBe(true);
      const payload = h.channel.send.mock.calls[0]?.[0] as unknown as { files: Array<{ attachment: unknown; name: string }> };
      expect(payload.files[0]).toEqual({ attachment: Buffer.from('answer'), name: 'answer.txt' });
    } finally { await h.close(); await fs.rm(root, { recursive: true, force: true }); }
  });

  describe('send_file local preflight', () => {
    const workingDir = path.join(os.tmpdir(), 'cindy-discord-preflight');
    const file = path.join(workingDir, 'answer.txt');
    const mockMetadata = () => ({
      open: vi.spyOn(fs, 'open').mockImplementation(async () => ({
        stat: () => fs.stat(file),
        read: async (buffer: Buffer) => { buffer.write('answer'); return { bytesRead: 6, buffer }; },
        close: vi.fn(async () => {}),
      }) as unknown as Awaited<ReturnType<typeof fs.open>>),
      realpath: vi.spyOn(fs, 'realpath').mockImplementation(async candidate => String(candidate)),
      stat: vi.spyOn(fs, 'stat').mockResolvedValue({ isFile: () => true, size: 6 } as Awaited<ReturnType<typeof fs.stat>>),
    });
    afterEach(() => vi.restoreAllMocks());

    it.each([
      { boundary: 'file', code: 'ENOENT', expected: 'FILE_NOT_FOUND' },
      { boundary: 'workingDir', code: 'ENOENT', expected: 'FILE_NOT_FOUND' },
      { boundary: 'stat', code: 'ENOENT', expected: 'FILE_NOT_FOUND' },
      { boundary: 'file', code: 'ENOTDIR', expected: 'FILE_NOT_FOUND' },
      { boundary: 'file', code: 'EACCES', expected: 'FILE_ACCESS_DENIED' },
      { boundary: 'workingDir', code: 'EPERM', expected: 'FILE_ACCESS_DENIED' },
      { boundary: 'stat', code: 'EIO', expected: 'FILE_READ_FAILED' },
    ])('returns $expected for $code at $boundary without sending', async ({ boundary, code, expected }) => {
      const h = await setup('owner', workingDir);
      const metadata = mockMetadata();
      const error = Object.assign(new Error(`private FS details: ${file}`), { code });
      if (boundary === 'stat') metadata.stat.mockRejectedValueOnce(error);
      else if (boundary === 'workingDir') metadata.realpath.mockResolvedValueOnce(file).mockRejectedValueOnce(error);
      else metadata.realpath.mockRejectedValueOnce(error);
      try {
        const output = await h.call('call_tool', { name: 'send_file', args: { lane: 'g/10/20/30', path: file } });
        expect(output.error).toBe(true);
        expect(output.body).toEqual({ ok: false, errorCode: expected });
        expect(h.channel.send).not.toHaveBeenCalled();
        expect(h.authorizeFile).not.toHaveBeenCalled();
      } finally { await h.close(); }
    });

    it('keeps an upload Abort unconfirmed with its tool boundary and calls the SDK only once', async () => {
      const h = await setup('owner', workingDir);
      mockMetadata();
      h.channel.send.mockRejectedValueOnce(Object.assign(new Error('private transport details'), { name: 'AbortError' }));
      try {
        const output = await h.call('call_tool', { name: 'send_file', args: { lane: 'g/10/20/30', path: file } });
        expect(output.body).toEqual({ ok: false, errorCode: 'DISCORD_OPERATION_UNCONFIRMED', diagnostic: { stage: 'send_file_call', name: 'AbortError' } });
        expect(h.channel.send).toHaveBeenCalledTimes(1);
      } finally { await h.close(); }
    });

    it('rebuilds only closed diagnostic fields and never reads sensitive fields or a second cause', async () => {
      const h = await setup('owner', workingDir);
      mockMetadata();
      const sensitiveRead = vi.fn(() => { throw new Error('sensitive getter'); });
      const secondCauseRead = vi.fn(() => { throw new Error('second cause'); });
      const cause = { name: 'SocketError', code: 'UND_ERR_SOCKET', status: 503 };
      const error = { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE', status: 400, cause };
      for (const value of [error, cause]) {
        for (const field of ['message', 'stack', 'path', 'URL', 'url', 'headers', 'request', 'body', 'requestBody', 'rawError', 'toJSON', 'toString']) {
          Object.defineProperty(value, field, { get: sensitiveRead });
        }
      }
      Object.defineProperty(cause, 'cause', { get: secondCauseRead });
      h.channel.send.mockRejectedValueOnce(error);
      try {
        const output = await h.call('call_tool', { name: 'send_file', args: { lane: 'g/10/20/30', path: file } });
        expect(output.body).toEqual({ ok: false, errorCode: 'DISCORD_OPERATION_UNCONFIRMED', diagnostic: {
          stage: 'send_file_call', name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE', status: 400,
          causeName: 'SocketError', causeCode: 'UND_ERR_SOCKET', causeStatus: 503,
        } });
        expect(sensitiveRead).not.toHaveBeenCalled(); expect(secondCauseRead).not.toHaveBeenCalled();
        expect(h.channel.send).toHaveBeenCalledTimes(1);
      } finally { await h.close(); }
    });

    it.each([
      { name: 'AbortError-private', code: 'UND_ERR_SOCKET_private', status: '503', cause: { name: 'DiscordAPIError[123456]', code: 123456, status: 418 } },
      { name: { toString: () => { throw new Error('do not coerce'); } }, code: ['ABORT_ERR'], status: [503], cause: 'SocketError' },
    ])('omits unknown or non-scalar diagnostic values without coercion', async error => {
      const h = await setup('owner', workingDir);
      mockMetadata(); h.channel.send.mockRejectedValueOnce(error);
      try {
        const output = await h.call('call_tool', { name: 'send_file', args: { lane: 'g/10/20/30', path: file } });
        expect(output.body).toEqual({ ok: false, errorCode: 'DISCORD_OPERATION_UNCONFIRMED', diagnostic: { stage: 'send_file_call' } });
      } finally { await h.close(); }
    });

    it('normalizes only an exact known Discord API error name', async () => {
      const h = await setup('owner', workingDir);
      mockMetadata(); h.channel.send.mockRejectedValueOnce({ name: 'DiscordAPIError[50035]', code: 50035, status: 400 });
      try {
        const output = await h.call('call_tool', { name: 'send_file', args: { lane: 'g/10/20/30', path: file } });
        expect(output.body).toEqual({ ok: false, errorCode: 'DISCORD_OPERATION_UNCONFIRMED', diagnostic: { stage: 'send_file_call', name: 'DiscordAPIError', code: 50035, status: 400 } });
      } finally { await h.close(); }
    });

    it('summarizes a cyclic cause once without traversing it', async () => {
      const h = await setup('owner', workingDir);
      mockMetadata();
      const error = { name: 'AbortError', code: 'ABORT_ERR' };
      const causeRead = vi.fn(() => error);
      Object.defineProperty(error, 'cause', { get: causeRead });
      h.channel.send.mockRejectedValueOnce(error);
      try {
        const output = await h.call('call_tool', { name: 'send_file', args: { lane: 'g/10/20/30', path: file } });
        expect(output.body).toEqual({ ok: false, errorCode: 'DISCORD_OPERATION_UNCONFIRMED', diagnostic: { stage: 'send_file_call', name: 'AbortError', code: 'ABORT_ERR', causeName: 'AbortError', causeCode: 'ABORT_ERR' } });
        expect(causeRead).toHaveBeenCalledTimes(1);
      } finally { await h.close(); }
    });

    it.each(['name', 'cause'])('does not replace the original failure when its %s getter throws', async field => {
      const h = await setup('owner', workingDir);
      mockMetadata();
      const error = { code: 'ABORT_ERR' };
      Object.defineProperty(error, field, { get: () => { throw new Error('unreadable diagnostic'); } });
      h.channel.send.mockRejectedValueOnce(error);
      try {
        const output = await h.call('call_tool', { name: 'send_file', args: { lane: 'g/10/20/30', path: file } });
        expect(output.body).toEqual({ ok: false, errorCode: 'DISCORD_OPERATION_UNCONFIRMED', diagnostic: { stage: 'send_file_call', code: 'ABORT_ERR' } });
      } finally { await h.close(); }
    });

    it('keeps concurrent file-call stages separate while one authorization is pending', async () => {
      const h = await setup('owner', workingDir);
      mockMetadata();
      let entered!: () => void; const authorizationEntered = new Promise<void>(resolve => { entered = resolve; });
      let reject!: (error: unknown) => void; const authorization = new Promise<boolean>((_, rejectPromise) => { reject = rejectPromise; });
      h.authorizeFile.mockImplementationOnce(() => { entered(); return authorization; });
      h.channel.send.mockRejectedValueOnce({ name: 'AbortError' });
      try {
        const pending = h.call('call_tool', { name: 'send_file', args: { lane: 'g/10/20/30', path: path.join(os.tmpdir(), 'outside.txt') } });
        await authorizationEntered;
        const send = await h.call('call_tool', { name: 'send_file', args: { lane: 'g/10/20/30', path: file } });
        reject({ name: 'TypeError' });
        expect((await pending).body).toEqual({ ok: false, errorCode: 'DISCORD_OPERATION_UNCONFIRMED', diagnostic: { stage: 'file_authorization', name: 'TypeError' } });
        expect(send.body).toEqual({ ok: false, errorCode: 'DISCORD_OPERATION_UNCONFIRMED', diagnostic: { stage: 'send_file_call', name: 'AbortError' } });
        expect(h.channel.send).toHaveBeenCalledTimes(1);
      } finally { await h.close(); }
    });

    it.each([
      { scope: 'owner' as const, revoke: 'account', expected: 'DISCORD_CALLER_CHANGED' },
      { scope: 'companion' as const, revoke: 'origin', expected: 'DISCORD_SCOPE_ACCOUNT_CHANGED' },
      { scope: 'companion' as const, revoke: 'lease', expected: 'DISCORD_SCOPE_EXPIRED' },
    ])('prioritizes $revoke invalidation over a rejected SDK send without reading diagnostics', async ({ scope, revoke, expected }) => {
      const h = await setup(scope, workingDir);
      mockMetadata();
      const diagnosticRead = vi.fn(() => 'AbortError');
      const error = Object.defineProperties({}, { name: { get: diagnosticRead }, cause: { get: diagnosticRead } });
      h.channel.send.mockImplementationOnce(async () => {
        if (revoke === 'account') h.revokeAccount(); else if (revoke === 'origin') h.revokeOrigin(); else h.expire();
        throw error;
      });
      try {
        const output = await h.call('call_tool', { name: 'send_file', args: { lane: 'g/10/20/30', path: file } });
        expect(output.body).toEqual({ ok: false, errorCode: expected });
        expect(diagnosticRead).not.toHaveBeenCalled(); expect(h.channel.send).toHaveBeenCalledTimes(1);
      } finally { await h.close(); }
    });

    it('leaves non-file failures and confirmed permission errors without diagnostics', async () => {
      const h = await setup('owner', workingDir);
      mockMetadata();
      const diagnosticRead = vi.fn(() => 'AbortError');
      h.rest.post.mockRejectedValueOnce(Object.defineProperty({}, 'name', { get: diagnosticRead }));
      h.channel.send.mockRejectedValueOnce({ status: 403, name: 'HTTPError' });
      try {
        const text = await h.call('call_tool', { name: 'send_message', args: { lane: 'g/10/20/30', text: 'hello' } });
        expect(text.body).toEqual({ ok: false, errorCode: 'DISCORD_OPERATION_UNCONFIRMED' });
        const fileOutput = await h.call('call_tool', { name: 'send_file', args: { lane: 'g/10/20/30', path: file } });
        expect(fileOutput.body).toEqual({ ok: false, errorCode: 'DISCORD_PERMISSION_DENIED' });
        expect(diagnosticRead).not.toHaveBeenCalled();
      } finally { await h.close(); }
    });

    it.each([
      { scope: 'owner' as const, expected: 'DISCORD_CALLER_CHANGED' },
      { scope: 'companion' as const, expected: 'DISCORD_SCOPE_ACCOUNT_CHANGED' },
    ])('preserves the $scope identity error when FS rejects after revocation', async ({ scope, expected }) => {
      const h = await setup(scope, workingDir);
      const metadata = mockMetadata();
      metadata.realpath.mockImplementationOnce(async () => {
        if (scope === 'owner') h.revokeAccount(); else h.revokeOrigin();
        throw Object.assign(new Error(`private FS details: ${file}`), { code: 'ENOENT' });
      });
      try {
        const output = await h.call('call_tool', { name: 'send_file', args: { lane: 'g/10/20/30', path: file } });
        expect(output.body).toEqual({ ok: false, errorCode: expected });
        expect(h.channel.send).not.toHaveBeenCalled();
      } finally { await h.close(); }
    });
  });
});
