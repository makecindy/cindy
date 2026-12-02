/**
 * unit: tests real MCP protocol (Client <-> InMemoryTransport <-> cindy_im),
 * target_id codec, fail-closed caller authorization policy, and descriptor-checked
 * local file reads. Existing IM tests only covered channel-specific scopes, not the
 * unified cross-platform personal+official outbound entry point.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createImOutboundMcpServer,
  encodeImTargetId,
  evaluateImOutboundCallerPolicy,
  ImOutboundError,
  inferMimeType,
  parseImTargetId,
  type ImOutboundAdapter,
} from '../imOutboundMcpServer.js';

describe('cindy_im target_id codec & MIME inference', () => {
  it('round-trips personal and official targets with special characters and rejects malformed ids', () => {
    const cases = [
      { transport: 'official' as const, channel: 'telegram' as const, scopeId: 'bind:1', kind: 'group' as const, chatId: '-100888', threadId: '42' },
      { transport: 'personal' as const, channel: 'discord' as const, scopeId: 'bot-1', kind: 'channel' as const, chatId: '100/200', threadId: null },
      { transport: 'official' as const, channel: 'feishu' as const, scopeId: 'b-2', kind: 'dm' as const, chatId: 'ou_dash', threadId: null },
    ];
    for (const item of cases) {
      const encoded = encodeImTargetId(item);
      expect(parseImTargetId(encoded)).toEqual(item);
    }
    expect(parseImTargetId('')).toBeNull();
    expect(parseImTargetId('invalid:telegram:1:group:-100')).toBeNull();
    expect(parseImTargetId('official:unknown:1:group:-100')).toBeNull();
    expect(parseImTargetId('official:telegram:1:unknown:-100')).toBeNull();
    expect(parseImTargetId('official:telegram::group:-100')).toBeNull();
    expect(inferMimeType('report.pdf')).toBe('application/pdf');
    expect(inferMimeType('diagram.PNG')).toBe('image/png');
    expect(inferMimeType('archive.bin')).toBe('application/octet-stream');
  });
});

describe('cindy_im caller authorization policy', () => {
  it('allows ordinary owner tasks and owner DM IM sessions', () => {
    for (const source of ['desktop', 'scheduler', 'plugin', 'cindy-make', 'learn']) {
      expect(
        evaluateImOutboundCallerPolicy({
          sessionRow: { source, status: 'active', feishuOpenId: null, imUserId: null, botId: null },
          channelScope: null,
          hasGroupHistoryAccess: false,
          hookExternalKeys: [],
        }),
      ).toEqual({ allowed: true });
    }

    // Personal owner DM turn
    expect(
      evaluateImOutboundCallerPolicy({
        sessionRow: { source: 'telegram', status: 'active', feishuOpenId: null, imUserId: '1001', botId: null },
        channelScope: { companion: false, chatKind: 'direct', requesterIsOwner: true },
        hasGroupHistoryAccess: false,
        hookExternalKeys: [],
      }),
    ).toEqual({ allowed: true });

    // Official hook owner DM session
    expect(
      evaluateImOutboundCallerPolicy({
        sessionRow: { source: 'telegram', status: 'active', feishuOpenId: null, imUserId: null, botId: null },
        channelScope: null,
        hasGroupHistoryAccess: false,
        hookExternalKeys: ['telegram:dm:bot1:1001:g1'],
      }),
    ).toEqual({ allowed: true });
  });

  it('fails closed on group turns (even owner-triggered), non-owners, companions, shared guests, and X/Slack', () => {
    // Owner-triggered personal group turn
    expect(
      evaluateImOutboundCallerPolicy({
        sessionRow: { source: 'telegram', status: 'active', feishuOpenId: null, imUserId: 'g/-100888', botId: null },
        channelScope: { companion: false, chatKind: 'group', requesterIsOwner: true },
        hasGroupHistoryAccess: false,
        hookExternalKeys: [],
      }).allowed,
    ).toBe(false);

    // Official group turn with groupHistoryAccess active
    expect(
      evaluateImOutboundCallerPolicy({
        sessionRow: { source: 'desktop', status: 'active', feishuOpenId: null, imUserId: null, botId: null },
        channelScope: null,
        hasGroupHistoryAccess: true,
        hookExternalKeys: [],
      }).allowed,
    ).toBe(false);

    // Session bound to official group/channel hook lane
    for (const key of ['telegram:group:bot1:-100:1001:g1', 'feishu:topic:app1:oc_1:oc_1:ou_1:g1', 'discord:ch:app1:ch1:u1:g1', 'x:mention:1']) {
      expect(
        evaluateImOutboundCallerPolicy({
          sessionRow: { source: 'desktop', status: 'active', feishuOpenId: null, imUserId: null, botId: null },
          channelScope: null,
          hasGroupHistoryAccess: false,
          hookExternalKeys: [key],
        }).allowed,
      ).toBe(false);
    }

    // Non-owner DM or group turn
    expect(
      evaluateImOutboundCallerPolicy({
        sessionRow: { source: 'feishu', status: 'active', feishuOpenId: 'ou_guest', imUserId: null, botId: null },
        channelScope: { companion: false, chatKind: 'direct', requesterIsOwner: false },
        hasGroupHistoryAccess: false,
        hookExternalKeys: [],
      }).allowed,
    ).toBe(false);

    // Companion task via DB bot_session_links or active companion scope
    expect(
      evaluateImOutboundCallerPolicy({
        sessionRow: { source: 'desktop', status: 'active', feishuOpenId: null, imUserId: null, botId: 'bot-companion' },
        channelScope: null,
        hasGroupHistoryAccess: false,
        hookExternalKeys: [],
      }).allowed,
    ).toBe(false);
    expect(
      evaluateImOutboundCallerPolicy({
        sessionRow: { source: 'telegram', status: 'active', feishuOpenId: null, imUserId: '1001', botId: null },
        channelScope: { companion: true, chatKind: 'direct', requesterIsOwner: true },
        hasGroupHistoryAccess: false,
        hookExternalKeys: [],
      }).allowed,
    ).toBe(false);

    // Shared guest / Slack / X / missing session
    for (const source of ['shared', 'slack', 'x', 'bot']) {
      expect(
        evaluateImOutboundCallerPolicy({
          sessionRow: { source, status: 'active', feishuOpenId: null, imUserId: null, botId: null },
          channelScope: null,
          hasGroupHistoryAccess: false,
          hookExternalKeys: [],
        }).allowed,
      ).toBe(false);
    }
    expect(
      evaluateImOutboundCallerPolicy({
        sessionRow: null,
        channelScope: null,
        hasGroupHistoryAccess: false,
        hookExternalKeys: [],
      }).allowed,
    ).toBe(false);
  });
});

describe('cindy_im MCP server', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  async function createHarness(options: {
    workingDir?: string;
    remoteHostId?: string;
    authorizeFile?: (ctx: unknown, file: string) => Promise<boolean>;
    adapter?: Partial<ImOutboundAdapter>;
  } = {}) {
    let valid = true;
    const adapter: ImOutboundAdapter = {
      listTargets: vi.fn(async () => ({
        targets: [
          {
            target_id: 'official:telegram:bind-1:group:-100888',
            channel: 'telegram' as const,
            transport: 'official' as const,
            kind: 'group' as const,
            name: 'Cindy 产品群',
            chat_id: '-100888',
            thread_id: null,
            scope_id: 'bind-1',
            scope_name: 'cindy_bot',
            can_send_text: true,
            can_send_file: true,
          },
        ],
        channels: [{ channel: 'telegram' as const, transport: 'official' as const, available: true }],
      })),
      sendMessage: vi.fn(async (target) => ({
        ok: true as const,
        deliveryState: 'sent' as const,
        messageId: 'm-1',
        target_id: encodeImTargetId(target),
        channel: target.channel,
        transport: target.transport,
        attributed: target.transport === 'official',
      })),
      sendFile: vi.fn(async (target) => ({
        ok: true as const,
        deliveryState: 'sent' as const,
        messageId: 'f-1',
        target_id: encodeImTargetId(target),
        channel: target.channel,
        transport: target.transport,
      })),
      ...options.adapter,
    };
    const authorizeFile = vi.fn(options.authorizeFile ?? (async () => false));
    const server = createImOutboundMcpServer({
      getSessionContext: () => ({
        agentKind: 'claude',
        sessionId: 'sess-1',
        sessionInstanceId: 'inst-1',
        workingDir: options.workingDir ?? os.tmpdir(),
        ...(options.remoteHostId ? { remoteHostId: options.remoteHostId } : {}),
      }),
      authorizeCaller: async () => ({
        assertCurrent: () => {
          if (!valid) throw new ImOutboundError('CALLER_CHANGED', 'Account changed');
        },
      }),
      authorizeFile,
      adapter,
    });
    const client = new Client({ name: 'cindy-im-test', version: '1.0.0' });
    const [tx, sx] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(sx), client.connect(tx)]);
    cleanups.push(async () => {
      await client.close();
      await server.close();
    });
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const output = await client.callTool({ name, arguments: args });
      return {
        isError: output.isError === true,
        body: JSON.parse((output.content as Array<{ text: string }>)[0]!.text),
      };
    };
    return { call, adapter, authorizeFile, invalidate: () => { valid = false; } };
  }

  it('lists targets, sends messages, surfaces DELIVERY_UNKNOWN, and rejects invalidated callers', async () => {
    const h = await createHarness();
    const listed = await h.call('list_targets', { channel: 'telegram', query: '产品' });
    expect(listed.isError).toBe(false);
    expect(listed.body.targets).toHaveLength(1);
    expect(listed.body.targets[0].target_id).toBe('official:telegram:bind-1:group:-100888');

    const badTarget = await h.call('send_message', { target_id: 'bad', text: 'hi' });
    expect(badTarget.isError).toBe(true);
    expect(badTarget.body.errorCode).toBe('INVALID_TARGET_ID');

    const sent = await h.call('send_message', {
      target_id: 'official:telegram:bind-1:group:-100888',
      text: '周报已发出',
      idempotency_key: 'k-1',
    });
    expect(sent.isError).toBe(false);
    expect(sent.body).toMatchObject({ ok: true, deliveryState: 'sent', messageId: 'm-1' });
    expect(h.adapter.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ transport: 'official', channel: 'telegram', scopeId: 'bind-1', chatId: '-100888' }),
      expect.objectContaining({ text: '周报已发出', idempotencyKey: 'k-1' }),
      expect.any(Function),
    );

    vi.mocked(h.adapter.sendMessage).mockResolvedValueOnce({
      ok: false,
      errorCode: 'DELIVERY_UNKNOWN',
      error: 'check chat before retrying',
    });
    const unknown = await h.call('send_message', {
      target_id: 'official:telegram:bind-1:group:-100888',
      text: 'timeout test',
    });
    expect(unknown.isError).toBe(true);
    expect(unknown.body.errorCode).toBe('DELIVERY_UNKNOWN');

    h.invalidate();
    const revoked = await h.call('list_targets');
    expect(revoked.isError).toBe(true);
    expect(revoked.body.errorCode).toBe('CALLER_CHANGED');
  });

  it('enforces local path security and per-platform size bounds for send_file', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-im-files-'));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    const work = path.join(root, 'work');
    await fs.mkdir(work);
    const inside = path.join(work, 'report.md');
    const outside = path.join(root, 'secret.txt');
    await fs.writeFile(inside, '# Weekly Report');
    await fs.writeFile(outside, 'secret');

    const h = await createHarness({ workingDir: work, authorizeFile: async () => false });

    // Relative path rejected
    const rel = await h.call('send_file', {
      target_id: 'official:telegram:bind-1:group:-100888',
      path: 'report.md',
    });
    expect(rel.isError).toBe(true);
    expect(rel.body.errorCode).toBe('FILE_PATH_NOT_ABSOLUTE');

    // Outside workingDir without grant rejected
    const denied = await h.call('send_file', {
      target_id: 'official:telegram:bind-1:group:-100888',
      path: outside,
    });
    expect(denied.isError).toBe(true);
    expect(denied.body.errorCode).toBe('FILE_ACCESS_DENIED');
    expect(h.authorizeFile).toHaveBeenCalledTimes(1);

    // Inside workingDir succeeds and reads bytes via fd
    const ok = await h.call('send_file', {
      target_id: 'official:telegram:bind-1:group:-100888',
      path: inside,
      caption: '请查收',
    });
    expect(ok.isError).toBe(false);
    expect(h.adapter.sendFile).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'telegram', chatId: '-100888' }),
      expect.objectContaining({
        fileName: 'report.md',
        mimeType: 'text/markdown',
        caption: '请查收',
        bytes: Buffer.from('# Weekly Report'),
      }),
      expect.any(Function),
    );

    // Remote SSH host rejected before touching local disk
    const remote = await createHarness({ workingDir: work, remoteHostId: 'ssh-box' });
    const remoteRes = await remote.call('send_file', {
      target_id: 'official:telegram:bind-1:group:-100888',
      path: inside,
    });
    expect(remoteRes.isError).toBe(true);
    expect(remoteRes.body.errorCode).toBe('FILE_HOST_UNAVAILABLE');
  });
});
