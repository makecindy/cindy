import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { registerImOutboundBridge, unregisterImOutboundBridge, type ImOutboundBridge } from '../../hook-control/imOutboundBridge.js';
import {
  registerSlackToolBridge,
  unregisterSlackToolBridge,
  type SlackToolBridge,
} from '../../hook-control/slackToolBridge.js';
import { dingtalkIm, telegramIm, wechatIm } from '../../im/index.js';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../../maker-ipc/agent-input-coordinator.js';
import { readTaskActionInput } from '../../maker-ipc/taskActionInput.js';
import type { PeerOutboundPort } from '../../peer-inbox/peerInboxOutboundCore.js';
import { createDesktopImOutboundAdapter } from '../imOutboundAdapters.desktop.js';
import { hashPayload, PersonalIdempotencyCache, withTempFile } from '../imOutboundAdapters.js';
import {
  createImOutboundCallerAuthorizer,
  createImOutboundMcpServer,
  encodeImTargetId,
  evaluateImOutboundCallerPolicy,
  IM_CHANNEL_FORMATTING,
  officialChannelFormatting,
  ImOutboundError,
  inferMimeType,
  parseImTargetId,
  type FeishuOutboundPlacement,
  type ImOutboundAdapter,
} from '../imOutboundMcpServer.js';
import { createSlackImOutboundHelper } from '../imOutboundSlackAdapter.js';

describe('cindy_im target_id codec & MIME inference', () => {
  it('round-trips personal and official targets (including Slack) and rejects malformed ids', () => {
    const cases = [
      { transport: 'official' as const, channel: 'telegram' as const, scopeId: 'bind:1', kind: 'group' as const, chatId: '-100888', threadId: '42' },
      { transport: 'personal' as const, channel: 'discord' as const, scopeId: 'bot-1', kind: 'channel' as const, chatId: '100/200', threadId: null },
      { transport: 'official' as const, channel: 'feishu' as const, scopeId: 'b-2', kind: 'dm' as const, chatId: 'ou_dash', threadId: null },
      { transport: 'official' as const, channel: 'slack' as const, scopeId: 'T012345', kind: 'channel' as const, chatId: 'C09876543', threadId: null },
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
  it('allows ordinary user tasks, group-bound sessions operated by the user, and user-triggered IM DM/group turns', () => {
    for (const source of [
      'desktop',
      'scheduler',
      'plugin',
      'cindy-make',
      'learn',
      'telegram',
      'feishu',
      'discord',
      'discord-hook',
      'slack',
      'wecom',
      'wecom-hook',
      'dingtalk-hook',
      'taptap-hook',
      'dingtalk',
      'wechat',
      'imessage',
    ]) {
      expect(
        evaluateImOutboundCallerPolicy({
          sessionRow: { source, status: 'active', botId: null },
          channelScope: null,
          accountScopedInput: true,
        }),
      ).toEqual({ allowed: true, scope: 'full' });
    }

    for (const chatKind of ['direct', 'group'] as const) {
      expect(
        evaluateImOutboundCallerPolicy({
          sessionRow: { source: 'feishu', status: 'archived', botId: null },
          channelScope: { companion: false, chatKind, requesterIsOwner: true },
          accountScopedInput: false,
        }),
      ).toEqual({ allowed: true, scope: 'full' });
    }

    for (const source of ['desktop', 'bot', 'scheduler']) {
      expect(
        evaluateImOutboundCallerPolicy({
          sessionRow: { source, status: 'active', botId: 'bot-companion' },
          channelScope: null,
          accountScopedInput: true,
        }),
      ).toEqual({ allowed: true, scope: 'full' });
    }

    expect(
      evaluateImOutboundCallerPolicy({
        sessionRow: { source: 'telegram', status: 'active', botId: null },
        channelScope: { companion: true, chatKind: 'direct', requesterIsOwner: true },
        accountScopedInput: false,
      }),
    ).toEqual({ allowed: true, scope: 'full' });
  });

  it('fails closed on non-users, guest companion turns, shared guests, unscoped non-channel turns, and X/shared/bot sessions', () => {
    for (const chatKind of ['direct', 'group'] as const) {
      expect(
        evaluateImOutboundCallerPolicy({
          sessionRow: { source: 'feishu', status: 'active', botId: null },
          channelScope: { companion: false, chatKind, requesterIsOwner: false },
          accountScopedInput: false,
        }),
      ).toMatchObject({ allowed: false, code: 'PERMISSION_DENIED' });
    }

    expect(
      evaluateImOutboundCallerPolicy({
        sessionRow: { source: 'telegram', status: 'active', botId: 'bot-companion' },
        channelScope: { companion: true, chatKind: 'direct', requesterIsOwner: false },
        accountScopedInput: false,
      }),
    ).toMatchObject({ allowed: false, code: 'PERMISSION_DENIED' });

    expect(
      evaluateImOutboundCallerPolicy({
        sessionRow: { source: 'bot', status: 'active', botId: 'bot-companion' },
        channelScope: null,
        accountScopedInput: false,
      }),
    ).toMatchObject({ allowed: false, code: 'PERMISSION_DENIED' });

    expect(
      evaluateImOutboundCallerPolicy({
        sessionRow: { source: 'bot', status: 'active', botId: 'bot-companion' },
        channelScope: null,
        sharedGuestTurnActive: true,
        accountScopedInput: true,
      }),
    ).toMatchObject({ allowed: false, code: 'PERMISSION_DENIED' });

    expect(
      evaluateImOutboundCallerPolicy({
        sessionRow: { source: 'feishu', status: 'active', botId: null },
        channelScope: null,
        sharedGuestTurnActive: true,
        accountScopedInput: true,
      }),
    ).toMatchObject({ allowed: false, code: 'PERMISSION_DENIED' });

    expect(
      evaluateImOutboundCallerPolicy({
        sessionRow: { source: 'feishu', status: 'active', botId: null },
        channelScope: null,
        accountScopedInput: false,
      }),
    ).toMatchObject({ allowed: false, code: 'PERMISSION_DENIED' });

    expect(
      evaluateImOutboundCallerPolicy({
        sessionRow: { source: 'feishu', status: 'active', botId: null },
        channelScope: null,
      }),
    ).toMatchObject({ allowed: false, code: 'PERMISSION_DENIED' });

    expect(
      evaluateImOutboundCallerPolicy({
        sessionRow: { source: 'desktop', status: 'deleted', botId: null },
        channelScope: null,
        accountScopedInput: true,
      }),
    ).toMatchObject({ allowed: false, code: 'PERMISSION_DENIED' });

    for (const source of ['shared', 'x']) {
      expect(
        evaluateImOutboundCallerPolicy({
          sessionRow: { source, status: 'active', botId: null },
          channelScope: null,
          accountScopedInput: true,
        }),
      ).toMatchObject({ allowed: false, code: 'PERMISSION_DENIED' });
    }

    expect(
      evaluateImOutboundCallerPolicy({
        sessionRow: null,
        channelScope: null,
        accountScopedInput: true,
      }),
    ).toMatchObject({ allowed: false, code: 'CALLER_UNAVAILABLE' });

    const pluginHash = 'e'.repeat(64);
    for (const deniedRow of [
      { source: 'bot', status: 'active', botId: 'bot-1', botRole: 'group', botRouteKey: 'group:g1:access:chat:1' },
      { source: 'bot', status: 'active', botId: 'bot-1', botRole: 'group', botRouteKey: 'group:g1:access:tools:1:policy:ro' },
      { source: 'bot', status: 'active', botId: 'bot-1', botRole: 'group', botRouteKey: 'group:g1:access:tools:1:mask:u1:policy:auto' },
      { source: 'bot', status: 'active', botId: 'bot-1', botRole: 'channel', botRouteKey: `im:plugin:abcdef123456:guest:${pluginHash}` },
      { source: 'bot', status: 'active', botId: 'bot-1', botRole: 'canonical', botRouteKey: null, botArchivedAt: 1700000000000 },
      { source: 'bot', status: 'active', botId: 'bot-1', botRole: 'canonical', botRouteKey: null, botArchivedAt: null, botStatus: 'paused' },
      { source: 'bot', status: 'active', botId: 'bot-1', botRole: 'canonical', botRouteKey: null, botArchivedAt: null, botStatus: 'deleted' },
      { source: 'future-external-source', status: 'active', botId: null },
      { source: 'review', status: 'active', botId: null },
      { source: 'cindy-make-merge', status: 'active', botId: null },
    ]) {
      expect(
        evaluateImOutboundCallerPolicy({
          sessionRow: deniedRow,
          channelScope: null,
          accountScopedInput: true,
        }),
      ).toMatchObject({ allowed: false, code: 'PERMISSION_DENIED' });
    }

    for (const allowedRow of [
      { source: 'bot', status: 'active', botId: 'bot-1', botRole: 'canonical', botRouteKey: null, botArchivedAt: null },
      { source: 'bot', status: 'active', botId: 'bot-1', botRole: 'group', botRouteKey: 'group:g1:access:owner:2:thread:t1', botArchivedAt: null },
      { source: 'bot', status: 'active', botId: 'bot-1', botRole: 'channel', botRouteKey: `im:plugin:abcdef123456:owner:${pluginHash}`, botArchivedAt: null },
    ]) {
      expect(
        evaluateImOutboundCallerPolicy({
          sessionRow: allowedRow,
          channelScope: null,
          accountScopedInput: true,
        }),
      ).toEqual({ allowed: true, scope: 'full' });
    }
  });
});

describe('cindy_im caller authorizer lifecycle', () => {
  function createAuthorizerHarness(overrides?: {
    source?: string;
    status?: string;
    botId?: string | null;
    channelScope?: {
      companion: boolean;
      chatKind: 'direct' | 'group';
      requesterIsOwner: boolean;
      assertCurrent?: () => void;
    } | null;
    sharedGuestTurnActive?: boolean;
    accountScopedInput?: boolean;
    resolveFeishuPlacement?: NonNullable<Parameters<typeof createImOutboundCallerAuthorizer>[0]['resolveFeishuPlacement']>;
    onLoadSessionRow?: () => Promise<void> | void;
  }) {
    const dbToken = { id: 'db-1' };
    const state = {
      db: dbToken as { id: string } | null,
      accountScope: 'acct-1',
      boundaryPending: false,
      sessionInstanceId: 'inst-1' as string | undefined,
      inputBoundary: 'inst-1:1',
      inputKey: '{"input":{"clientId":"turn-1"},"executing":true}',
      channelScope: overrides?.channelScope ?? null,
      sharedGuestTurnActive: overrides?.sharedGuestTurnActive ?? false,
      accountScopedInput: overrides?.accountScopedInput ?? true,
      sessionRow: {
        source: overrides?.source ?? 'feishu',
        status: overrides?.status ?? 'active',
        botId: overrides?.botId ?? null,
      } as { source: string; status: string; botId: string | null } | null,
    };
    const authorizeCaller = createImOutboundCallerAuthorizer({
      getDb: () => state.db,
      getActiveAccountScopeKey: () => state.accountScope,
      isAppSessionBoundaryPending: () => state.boundaryPending,
      getSessionInstanceId: () => state.sessionInstanceId,
      getInputState: () => ({ boundary: state.inputBoundary, key: state.inputKey, groupInput: false }),
      readChannelScope: () => state.channelScope,
      resolveFeishuPlacement: overrides?.resolveFeishuPlacement,
      isSharedGuestTurnActive: () => state.sharedGuestTurnActive,
      isActiveInputAccountScoped: () => state.accountScopedInput,
      loadSessionRow: async () => {
        await overrides?.onLoadSessionRow?.();
        return state.sessionRow;
      },
    });
    return {
      state,
      authorize: () => authorizeCaller({
        sessionId: 'sess-1',
        sessionInstanceId: 'inst-1',
        agentKind: 'claude-code',
        workingDir: '/tmp',
      }),
    };
  }

  it('authorizes user client turns on IM/group-bound sessions and revalidates mid-flight boundaries', async () => {
    const { state, authorize } = createAuthorizerHarness({
      source: 'feishu',
      status: 'archived',
      channelScope: null,
      accountScopedInput: true,
    });
    const lease = await authorize();
    expect(() => lease.assertCurrent()).not.toThrow();

    state.sharedGuestTurnActive = true;
    expect(() => lease.assertCurrent()).toThrow(ImOutboundError);
    state.sharedGuestTurnActive = false;

    state.accountScopedInput = false;
    expect(() => lease.assertCurrent()).toThrow(ImOutboundError);
    state.accountScopedInput = true;

    state.inputKey = '{"input":{"clientId":"turn-2"},"executing":true}';
    expect(() => lease.assertCurrent()).toThrow(ImOutboundError);
    state.inputKey = '{"input":{"clientId":"turn-1"},"executing":true}';

    state.inputBoundary = 'inst-1:2';
    expect(() => lease.assertCurrent()).toThrow(ImOutboundError);
    state.inputBoundary = 'inst-1:1';

    state.boundaryPending = true;
    expect(() => lease.assertCurrent()).toThrow(ImOutboundError);
    state.boundaryPending = false;

    state.sessionInstanceId = 'inst-2';
    expect(() => lease.assertCurrent()).toThrow(ImOutboundError);
    state.sessionInstanceId = 'inst-1';

    state.accountScope = 'acct-2';
    expect(() => lease.assertCurrent()).toThrow(ImOutboundError);
    state.accountScope = 'acct-1';

    state.db = { id: 'db-2' };
    expect(() => lease.assertCurrent()).toThrow(ImOutboundError);
  });

  it('authorizes user IM DM and group turns when coordinator accountScopedInput is false and enforces scope/guest invalidation', async () => {
    for (const chatKind of ['direct', 'group'] as const) {
      let scopeValid = true;
      const scope = {
        companion: false,
        chatKind,
        requesterIsOwner: true,
        assertCurrent: () => {
          if (!scopeValid) throw new Error('DISCORD_IDENTITY_CHANGED');
        },
      };
      const { state, authorize } = createAuthorizerHarness({
        source: 'feishu',
        channelScope: scope,
        accountScopedInput: false,
      });
      const lease = await authorize();
      expect(() => lease.assertCurrent()).not.toThrow();

      state.sharedGuestTurnActive = true;
      expect(() => lease.assertCurrent()).toThrow(ImOutboundError);
      state.sharedGuestTurnActive = false;

      scopeValid = false;
      expect(() => lease.assertCurrent()).toThrow(ImOutboundError);
      scopeValid = true;

      state.inputKey = '{"input":{"clientId":"turn-2"},"executing":true}';
      expect(() => lease.assertCurrent()).toThrow(ImOutboundError);
      state.inputKey = '{"input":{"clientId":"turn-1"},"executing":true}';

      state.channelScope = { companion: false, chatKind, requesterIsOwner: true };
      expect(() => lease.assertCurrent()).toThrow(ImOutboundError);

      state.channelScope = null;
      expect(() => lease.assertCurrent()).toThrow(ImOutboundError);
    }
  });

  it('resolves Feishu placement only after authorizing the current turn', async () => {
    const placement = { appId: 'cli_app', openId: 'ou_user', chatId: 'oc_group', requestId: 'inbound-turn' };
    const resolveFeishuPlacement = vi.fn(() => placement);
    const { state, authorize } = createAuthorizerHarness({
      source: 'feishu',
      channelScope: { companion: false, chatKind: 'group', requesterIsOwner: true },
      resolveFeishuPlacement,
    });
    const lease = await authorize();
    expect(lease.feishuPlacement).toEqual(placement);
    expect(resolveFeishuPlacement).toHaveBeenCalledOnce();
    state.channelScope = { ...state.channelScope!, requesterIsOwner: false };
    expect(() => lease.assertCurrent()).toThrow(ImOutboundError);
    await expect(authorize()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(resolveFeishuPlacement).toHaveBeenCalledOnce();
  });

  it('rejects mid-authorization boundary changes while loadSessionRow is in flight', async () => {
    let mutateDuringLoad: (() => void) | undefined;
    const { state, authorize } = createAuthorizerHarness({
      source: 'feishu',
      channelScope: null,
      accountScopedInput: true,
      onLoadSessionRow: () => {
        mutateDuringLoad?.();
      },
    });
    mutateDuringLoad = () => {
      state.inputKey = '{"input":{"clientId":"turn-2"},"executing":true}';
    };
    await expect(authorize()).rejects.toMatchObject({ code: 'CALLER_CHANGED' });
  });

  it('rejects non-user IM turns, companion turns, shared guests, unscoped non-channel turns, and missing session context', async () => {
    const guestGroup = createAuthorizerHarness({
      source: 'feishu',
      channelScope: { companion: false, chatKind: 'group', requesterIsOwner: false },
      accountScopedInput: false,
    });
    await expect(guestGroup.authorize()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    const companionTurn = createAuthorizerHarness({
      source: 'wechat',
      channelScope: { companion: true, chatKind: 'direct', requesterIsOwner: true },
      accountScopedInput: false,
    });
    await expect(companionTurn.authorize()).resolves.toMatchObject({ scope: 'full' });

    const companionGuestTurn = createAuthorizerHarness({
      source: 'wechat',
      channelScope: { companion: true, chatKind: 'direct', requesterIsOwner: false },
      accountScopedInput: false,
    });
    await expect(companionGuestTurn.authorize()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    const sharedGuest = createAuthorizerHarness({
      source: 'desktop',
      sharedGuestTurnActive: true,
      accountScopedInput: true,
    });
    await expect(sharedGuest.authorize()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    const unscopedTurn = createAuthorizerHarness({
      source: 'feishu',
      channelScope: null,
      accountScopedInput: false,
    });
    await expect(unscopedTurn.authorize()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    const missingDb = createAuthorizerHarness();
    missingDb.state.db = null;
    await expect(missingDb.authorize()).rejects.toMatchObject({ code: 'CALLER_UNAVAILABLE' });
  });
});

describe('cindy_im MCP server (v2 full surface)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  async function createHarness(options: {
    authorizeCaller?: ReturnType<typeof createImOutboundCallerAuthorizer>;
    workingDir?: string;
    remoteHostId?: string;
    authorizeFile?: (ctx: unknown, file: string) => Promise<boolean>;
    adapter?: Partial<ImOutboundAdapter>;
    peer?: PeerOutboundPort;
    scope?: 'full' | 'peer_only';
    feishuPlacement?: FeishuOutboundPlacement;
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
            capabilities: {
              sendText: true,
              sendFile: true,
              editMessage: true,
              deleteMessage: true,
              replyMessage: true,
              reactions: true,
              pinMessage: true,
              readMessages: true,
              sendPoll: true,
            },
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
        renderedMode: 'rich_markdown' as const,
      })),
      sendFile: vi.fn(async (target) => ({
        ok: true as const,
        deliveryState: 'sent' as const,
        messageId: 'f-1',
        target_id: encodeImTargetId(target),
        channel: target.channel,
        transport: target.transport,
      })),
      editMessage: vi.fn(async (target, params) => ({
        ok: true as const,
        edited: true as const,
        messageId: params.messageId,
        target_id: encodeImTargetId(target),
        channel: target.channel,
        transport: target.transport,
        renderedMode: 'html_fallback' as const,
      })),
      deleteMessage: vi.fn(async (target, params) => ({
        ok: true as const,
        deleted: true as const,
        deletedIds: params.messageIds,
        target_id: encodeImTargetId(target),
        channel: target.channel,
        transport: target.transport,
      })),
      setReaction: vi.fn(async (target, params) => ({
        ok: true as const,
        messageId: params.messageId,
        emoji: params.remove ? null : (params.emoji ?? null),
        removed: params.remove === true,
        target_id: encodeImTargetId(target),
        channel: target.channel,
        transport: target.transport,
      })),
      pinMessage: vi.fn(async (target, params) => ({
        ok: true as const,
        pinned: params.unpin !== true,
        messageId: params.messageId,
        target_id: encodeImTargetId(target),
        channel: target.channel,
        transport: target.transport,
      })),
      readMessages: vi.fn(async (target) => ({
        ok: true as const,
        messages: [
          { messageId: '100', senderId: 'u1', senderName: 'Dash', isBot: false, text: 'hello', createdAt: 1700000000000 },
        ],
        source: 'local_cache' as const,
        target_id: encodeImTargetId(target),
        channel: target.channel,
        transport: target.transport,
      })),
      sendPoll: vi.fn(async (target) => ({
        ok: true as const,
        deliveryState: 'sent' as const,
        messageId: 'p-1',
        pollId: 'poll-1',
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
      authorizeCaller: options.authorizeCaller ?? (async () => ({
        assertCurrent: () => {
          if (!valid) throw new ImOutboundError('CALLER_CHANGED', 'Account changed');
        },
        ...(options.scope ? { scope: options.scope } : {}),
        ...(options.feishuPlacement ? { feishuPlacement: options.feishuPlacement } : {}),
      })),
      authorizeFile,
      adapter,
      ...(options.peer ? { peer: options.peer } : {}),
    });
    const client = new Client({ name: 'cindy-im-test', version: '2.0.0' });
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
    return { call, client, adapter, authorizeFile, invalidate: () => { valid = false; } };
  }

  it.each([
    ['bot-group:g1:t1:b1', undefined, 'cloud-group'],
    ['group-task:t1:1', undefined, 'cloud-group'],
    ['retry-1', 'bot-group:g1:t1:b1', 'cloud-group'],
    ['legacy', undefined, 'im-bot'],
  ] as const)('reports the guest source for %s on an owner route', async (clientId, supersedesUserClientId, surface) => {
    const coordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent: async () => { throw new Error('unexpected send'); },
      steerToAgent: async () => {},
      abortSession: async () => {},
      isTurnRunning: () => true,
      isLiveTurnRunning: () => true,
      hasPendingInteraction: () => false,
      getAgentKind: () => 'claude-code',
      getSdkSessionId: async () => 'sdk',
      createUserMessage: vi.fn<AgentInputCoordinatorDeps['createUserMessage']>(),
      touchUserSend: vi.fn<AgentInputCoordinatorDeps['touchUserSend']>(),
      emitProjection: () => {},
    });
    await coordinator.steer('sess-1', {
      clientId, supersedesUserClientId, channelGuestInput: true, autoReviewUserText: '',
      text: 'hello', persistedContent: 'hello', model: 'model', effort: '', permissionMode: 'ask',
      workingDir: os.tmpdir(),
      chatMessage: { clientId, role: 'user', content: 'hello' },
      createOpts: { agentKind: 'claude-code', workingDir: os.tmpdir(), model: 'model' },
    });
    const db = {};
    const getInputState = (id: string) => readTaskActionInput(id, () => undefined, coordinator);
    const authorizeCaller = createImOutboundCallerAuthorizer({
      getDb: () => db,
      getActiveAccountScopeKey: () => 'acct-1',
      isAppSessionBoundaryPending: () => false,
      getSessionInstanceId: () => 'inst-1',
      getInputState,
      readChannelScope: () => null,
      isSharedGuestTurnActive: () => false,
      isActiveInputAccountScoped: id => coordinator.isActiveInputAccountScoped(id),
      loadSessionRow: async () => ({
        source: 'bot', status: 'active', botId: 'b1', botRole: 'group', botRouteKey: 'group:g1:access:owner:1',
      }),
    });
    const h = await createHarness({ authorizeCaller });
    const denied = {
      isError: true,
      body: { ok: false, errorCode: 'PERMISSION_DENIED', error: `External surface "${surface}" does not allow capability "outboundIm".` },
    };
    expect(await h.call('list_targets')).toEqual(denied);
    expect(await h.call('send_message', { target_id: 'official:telegram:bind-1:group:-100888', text: 'test' })).toEqual(denied);
    expect(h.adapter.listTargets).not.toHaveBeenCalled();
    expect(h.adapter.sendMessage).not.toHaveBeenCalled();
  });

  it('reports send_file limits in MiB for adapter and fallback formatting', async () => {
    const h = await createHarness({
      adapter: {
        listTargets: async () => ({
          targets: [],
          channels: [
            { channel: 'feishu', transport: 'personal', available: true, formatting: IM_CHANNEL_FORMATTING.feishu },
            { channel: 'feishu', transport: 'official', available: true },
            { channel: 'telegram', transport: 'official', available: true },
            { channel: 'discord', transport: 'official', available: true },
            { channel: 'feishu', transport: 'official', available: true, formatting: officialChannelFormatting('feishu', true) },
            { channel: 'telegram', transport: 'official', available: true, formatting: officialChannelFormatting('telegram', true) },
            { channel: 'discord', transport: 'official', available: true, formatting: officialChannelFormatting('discord', true) },
            { channel: 'discord', transport: 'personal', available: true },
            { channel: 'discord', transport: 'official', available: true, formatting: officialChannelFormatting('discord', true, 25 * 1024 ** 2 - 1) },
            { channel: 'wecom', transport: 'personal', available: true },
            { channel: 'wechat', transport: 'personal', available: true },
            { channel: 'slack', transport: 'official', available: true },
            { channel: 'slack', transport: 'personal', available: true },
          ],
        }),
      },
    });
    const { body } = await h.call('list_targets');
    expect(body.channels.map((entry: { formatting: { max_file_mb: number } }) => entry.formatting.max_file_mb))
      .toEqual([30, 20, 20, 8, 30, 50, 20, 25, 25, 50, null, 1_000_000_000 / (1024 * 1024), 20]);
  });

  it('inherits the current Feishu placement only for unspecified sends to the same binding and group', async () => {
    const workingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-im-feishu-placement-'));
    cleanups.push(() => fs.rm(workingDir, { recursive: true, force: true }));
    const file = path.join(workingDir, 'report.txt');
    await fs.writeFile(file, 'test');
    const callTool = vi.fn<ImOutboundBridge['callTool']>(async () => ({ ok: true, result: { messageId: 'om_sent' } }));
    const availability = (provider: 'feishu' | 'telegram' | 'discord' | 'dingtalk' | 'wecom') => ({
      provider, enabled: true, connected: true, bound: true, serverSupportsOutbound: true, serverSupportsOutboundV2: true,
      bindings: [
        { bindingId: 'bind-1', principalId: 'ou_user', principalName: null, scopeId: 'cli_app', scopeName: null },
        { bindingId: 'bind-2', principalId: 'ou_other', principalName: null, scopeId: 'cli_app', scopeName: null },
      ],
    });
    registerImOutboundBridge({
      availability: () => ({
        feishu: availability('feishu'), telegram: availability('telegram'), discord: availability('discord'),
        dingtalk: availability('dingtalk'), wecom: availability('wecom'),
      }),
      callTool, listOfficialTelegramLocalGroups: async () => [], readOfficialTelegramLocalMessages: async () => [],
    });
    cleanups.push(unregisterImOutboundBridge);
    const h = await createHarness({
      workingDir,
      adapter: createDesktopImOutboundAdapter(vi.fn()),
      feishuPlacement: { appId: 'cli_app', openId: 'ou_user', chatId: 'oc_group', requestId: 'inbound-turn' },
    });
    const sameGroup = 'official:feishu:bind-1:group:oc_group';
    for (const [target_id, options, forwarded] of [
      [sameGroup, {}, { feishuPlacementRequestId: 'inbound-turn' }],
      [sameGroup + ':om_target_topic', {}, { threadId: 'om_target_topic' }],
      [sameGroup, { thread_id: 'om_explicit_topic' }, { threadId: 'om_explicit_topic' }],
      [sameGroup, { reply_to_message_id: 'om_explicit_reply' }, { replyToMessageId: 'om_explicit_reply' }],
      ['official:feishu:bind-1:group:oc_other', {}, {}],
      ['official:feishu:bind-2:group:oc_group', {}, {}],
    ] as const) {
      for (const [tool, input] of [['send_message', { text: 'Intermediate' }], ['send_file', { path: file }]] as const) {
        expect((await h.call(tool, { target_id, ...input, ...options })).isError).toBe(false);
        const args = callTool.mock.lastCall?.[2];
        expect(args).toMatchObject(forwarded);
        if (!('feishuPlacementRequestId' in forwarded)) expect(args).not.toHaveProperty('feishuPlacementRequestId');
      }
    }
  });

  it('registers all 9 tools, attaches per-channel formatting guidance, and handles v2 operations', async () => {
    const h = await createHarness();
    const { tools } = await h.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'delete_message',
      'edit_message',
      'list_targets',
      'pin_message',
      'read_messages',
      'send_file',
      'send_message',
      'send_poll',
      'set_reaction',
    ]);

    const listed = await h.call('list_targets', { channel: 'telegram', query: '产品' });
    expect(listed.isError).toBe(false);
    expect(listed.body.targets).toHaveLength(1);
    expect(listed.body.targets[0].capabilities.sendPoll).toBe(true);
    expect(listed.body.channels[0].formatting).toEqual({ ...IM_CHANNEL_FORMATTING.telegram, max_file_mb: 20 });
    expect(listed.body.channels[0].formatting.supports_tables).toBe(true);

    const targetId = 'official:telegram:bind-1:group:-100888';

    const sent = await h.call('send_message', {
      target_id: targetId,
      text: '| A | B |\n| --- | --- |\n| 1 | 2 |',
      reply_to_message_id: '50',
      silent: true,
      format: 'auto',
      idempotency_key: 'k-1',
    });
    expect(sent.isError).toBe(false);
    expect(sent.body).toMatchObject({ ok: true, deliveryState: 'sent', messageId: 'm-1', renderedMode: 'rich_markdown' });
    expect(h.adapter.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ transport: 'official', channel: 'telegram', scopeId: 'bind-1', chatId: '-100888' }),
      expect.objectContaining({ replyToMessageId: '50', silent: true, format: 'auto', idempotencyKey: 'k-1' }),
      expect.any(Function),
    );

    const plainSent = await h.call('send_message', {
      target_id: targetId,
      text: '  indented plain\n',
      format: 'plain',
    });
    expect(plainSent.isError).toBe(false);
    expect(h.adapter.sendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ chatId: '-100888' }),
      expect.objectContaining({ text: '  indented plain\n', format: 'plain' }),
      expect.any(Function),
    );

    const edited = await h.call('edit_message', {
      target_id: targetId,
      message_id: 'm-1',
      text: '  updated  ',
      format: 'plain',
    });
    expect(edited.isError).toBe(false);
    expect(edited.body).toMatchObject({ ok: true, edited: true, messageId: 'm-1', renderedMode: 'html_fallback' });
    expect(h.adapter.editMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ chatId: '-100888' }),
      expect.objectContaining({ messageId: 'm-1', text: '  updated  ', format: 'plain' }),
      expect.any(Function),
    );

    const emptyDel = await h.call('delete_message', { target_id: targetId });
    expect(emptyDel.isError).toBe(true);
    expect(emptyDel.body.errorCode).toBe('INVALID_ARGS');

    const batchDel = await h.call('delete_message', {
      target_id: targetId,
      message_id: 'm-1',
      message_ids: ['m-1', 'm-2', 'm-3'],
    });
    expect(batchDel.isError).toBe(false);
    expect(batchDel.body.deletedIds).toEqual(['m-1', 'm-2', 'm-3']);

    const missingEmoji = await h.call('set_reaction', { target_id: targetId, message_id: 'm-1' });
    expect(missingEmoji.isError).toBe(true);
    expect(missingEmoji.body.errorCode).toBe('INVALID_ARGS');

    const reacted = await h.call('set_reaction', { target_id: targetId, message_id: 'm-1', emoji: '👍' });
    expect(reacted.isError).toBe(false);
    expect(reacted.body).toMatchObject({ ok: true, emoji: '👍', removed: false });

    const unReacted = await h.call('set_reaction', { target_id: targetId, message_id: 'm-1', remove: true });
    expect(unReacted.isError).toBe(false);
    expect(unReacted.body.removed).toBe(true);

    const pinned = await h.call('pin_message', { target_id: targetId, message_id: 'm-1', silent: true });
    expect(pinned.isError).toBe(false);
    expect(pinned.body).toMatchObject({ ok: true, pinned: true });

    const history = await h.call('read_messages', { target_id: targetId, limit: 15 });
    expect(history.isError).toBe(false);
    expect(history.body.source).toBe('local_cache');
    expect(history.body.messages).toHaveLength(1);

    const poll = await h.call('send_poll', {
      target_id: targetId,
      question: 'Ship today?',
      options: ['Yes', 'Tomorrow'],
      allows_multiple_answers: false,
      silent: true,
    });
    expect(poll.isError).toBe(false);
    expect(poll.body).toMatchObject({ ok: true, deliveryState: 'sent', messageId: 'p-1', pollId: 'poll-1' });

    h.invalidate();
    const revoked = await h.call('list_targets');
    expect(revoked.isError).toBe(true);
    expect(revoked.body.errorCode).toBe('CALLER_CHANGED');
  });

  it('sends a large WeChat snapshot once and removes it after delivery', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'im-wechat-'));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'large.bin');
    const length = 20 * 1024 ** 2 + 1;
    await fs.writeFile(file, 'start');
    await fs.truncate(file, length);
    const connected = vi.spyOn(wechatIm, 'getStatus').mockReturnValue({ kind: 'connected', appId: 'wx' });
    const peer = vi.spyOn(wechatIm, 'getMostRecentPeerId').mockResolvedValue('peer');
    let snapshot = '';
    const send = vi.spyOn(wechatIm, 'sendFile').mockImplementation(async (_, temp) => {
      snapshot = temp;
      expect((await fs.stat(temp)).size).toBe(length);
      return { ok: true, messageId: 'file' };
    });
    try {
      const h = await createHarness({ workingDir: root, adapter: createDesktopImOutboundAdapter(fetch) });
      const args = { path: file, target_id: 'personal:wechat:default:dm:peer', idempotency_key: 'wechat-file' };
      expect((await h.call('send_file', args)).body).toMatchObject({ ok: true, messageId: 'file' });
      expect(snapshot).not.toBe(file);
      await expect(fs.stat(snapshot)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await h.call('send_file', args)).body.ok).toBe(true);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      send.mockRestore();
      peer.mockRestore();
      connected.mockRestore();
    }
  });

  it('accepts the WeCom boundary and rejects files beyond the channel request limit before sending', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'im-limit-'));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'test.bin');
    await fs.writeFile(file, 'x');
    const h = await createHarness({ workingDir: root });
    const args = { path: file, target_id: 'personal:wecom:bot:dm:peer' };
    await fs.truncate(file, 50 * 1024 ** 2);
    expect((await h.call('send_file', args)).body.ok).toBe(true);
    await fs.truncate(file, 50 * 1024 ** 2 + 1);
    expect((await h.call('send_file', args)).body.errorCode).toBe('FILE_EMPTY_OR_TOO_LARGE');
    await fs.truncate(file, 25 * 1024 ** 2);
    expect((await h.call('send_file', { ...args, target_id: 'personal:discord:bot:dm:123' })).body.errorCode).toBe('FILE_EMPTY_OR_TOO_LARGE');
    expect(h.adapter.sendFile).toHaveBeenCalledTimes(1);
  });

  it('applies the official connection limit negotiated for Discord before reading the file', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'im-official-limit-'));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'test.bin');
    await fs.writeFile(file, 'x');
    const avail = { connected: true, serverSupportsAttachmentUpload: true, attachmentMaxBytes: 20 * 1024 ** 2 };
    registerImOutboundBridge({ availability: () => ({ discord: avail }) } as unknown as ImOutboundBridge);
    cleanups.push(async () => unregisterImOutboundBridge());
    const h = await createHarness({ workingDir: root });
    h.adapter.maxFileBytes = createDesktopImOutboundAdapter(fetch).maxFileBytes;
    const args = { path: file, target_id: 'official:discord:bind:dm:123' };

    await fs.truncate(file, 20 * 1024 ** 2 + 1);
    expect((await h.call('send_file', args)).body.errorCode).toBe('FILE_EMPTY_OR_TOO_LARGE');
    avail.serverSupportsAttachmentUpload = false;
    await fs.truncate(file, 8 * 1024 ** 2 + 1);
    expect((await h.call('send_file', args)).body.errorCode).toBe('FILE_EMPTY_OR_TOO_LARGE');
    expect(h.adapter.sendFile).not.toHaveBeenCalled();
    await fs.truncate(file, 8 * 1024 ** 2);
    expect((await h.call('send_file', args)).body.ok).toBe(true);
  });

  it('streams the authorized Telegram handle only when a negotiated limit allows it', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'im-telegram-stream-'));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'test.bin');
    const length = 50 * 1024 ** 2 + 1;
    await fs.writeFile(file, 'start');
    await fs.truncate(file, length);
    let bytes = 0;
    let maximum = 50 * 1024 ** 2;
    const h = await createHarness({ workingDir: root, adapter: {
      maxFileBytes: () => maximum,
      async sendFile(target, params) {
        expect(params.bytes.length).toBe(0);
        const stream = params.fileStream!;
        for await (const part of stream.open()) {
          expect(part.length).toBeLessThanOrEqual(1024 ** 2);
          bytes += part.length;
        }
        stream.verify();
        return { ok: true, deliveryState: 'sent', channel: target.channel, transport: target.transport,
          messageId: 'file', target_id: encodeImTargetId(target) };
      },
    } });
    const args = { path: file, target_id: 'official:telegram:bind:dm:123' };
    expect((await h.call('send_file', args)).body.errorCode).toBe('FILE_EMPTY_OR_TOO_LARGE');
    maximum = 2_000_000_000;
    expect((await h.call('send_file', args)).body.ok).toBe(true);
    expect(bytes).toBe(length);
  });

  it('streams large Slack files from the authorized handle and rejects changed content before sharing', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'im-stream-'));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'large.bin');
    const length = 20 * 1024 * 1024 + 1;
    await fs.writeFile(file, 'start');
    await fs.truncate(file, length);
    let mutate = false;
    let lost = false;
    let received = 0;
    const h = await createHarness({ workingDir: root, adapter: {
      async sendFile(target, params) {
        if (lost) throw new Error('no acknowledgement');
        const stream = params.fileStream!;
        if (mutate) {
          const writable = await fs.open(file, 'r+');
          try { await writable.write('other', 0); } finally { await writable.close(); }
        }
        const reader = stream.open().getReader();
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          received += chunk.value.byteLength;
        }
        stream.verify();
        return { ok: true, deliveryState: 'sent', channel: target.channel, transport: target.transport,
          messageId: 'file', target_id: encodeImTargetId(target) };
      },
    } });
    const args = { path: file, target_id: 'official:slack:T01:channel:C01234567' };
    expect((await h.call('send_file', args)).isError).toBe(false);
    expect(received).toBe(length);
    mutate = true;
    expect((await h.call('send_file', args)).body.errorCode).toBe('FILE_READ_FAILED');
    lost = true;
    expect((await h.call('send_file', args)).body.errorCode).toBe('DELIVERY_UNKNOWN');
  });

  it('lists the Cindy channel next to IM targets and sends cindy targets through it only', async () => {
    const peerTarget = 'cindy:00000000-0000-4000-8000-000000000002';
    const peer: PeerOutboundPort = {
      list: vi.fn(async () => ({
        targets: [{
          target_id: peerTarget, channel: 'cindy' as const, transport: 'personal' as const, kind: 'dm' as const, name: 'Lin',
          chat_id: '00000000-0000-4000-8000-000000000002', thread_id: null, scope_id: 'cindy' as const, scope_name: null,
          can_send_text: true as const, can_send_file: false as const,
        }],
        channel: {
          channel: 'cindy' as const, transport: 'personal' as const, available: true,
          formatting: { format: 'plain_text' as const, supports_tables: false as const, max_chars_per_message: 8000, max_file_mb: 0 as const, guidance: 'to their Cindy' },
        },
      })) as unknown as PeerOutboundPort['list'],
      send: vi.fn(async () => ({
        ok: true as const, deliveryState: 'sent' as const, messageId: 'm-1', target_id: peerTarget, channel: 'cindy' as const, transport: 'personal' as const, note: 'reply comes back',
      })),
      readMessages: vi.fn(async () => ({
        ok: true as const,
        messages: [{
          messageId: 'm-1',
          senderId: '00000000-0000-4000-8000-000000000002',
          senderName: 'Lin',
          isBot: false,
          text: 'Shipped on Friday.',
          createdAt: 1766304000000,
          replyToMessageId: null,
          threadId: 't-1',
        }],
        source: 'live_api' as const,
        nextCursor: null,
        target_id: peerTarget,
        channel: 'cindy' as const,
        transport: 'personal' as const,
      })),
    };
    const h = await createHarness({ peer });

    const all = await h.call('list_targets', { query: 'lin' });
    expect(all.isError).toBe(false);
    expect(all.body.targets.map((target: { channel: string }) => target.channel)).toEqual(['telegram', 'cindy']);
    expect(all.body.channels.map((channel: { channel: string }) => channel.channel)).toContain('cindy');
    expect(peer.list).toHaveBeenCalledWith('lin');

    const only = await h.call('list_targets', { channel: 'cindy' });
    expect(only.body.targets.map((target: { target_id: string }) => target.target_id)).toEqual([peerTarget]);
    expect(h.adapter.listTargets).toHaveBeenCalledTimes(1);

    const official = await h.call('list_targets', { transport: 'official' });
    expect(official.body.targets.map((target: { channel: string }) => target.channel)).toEqual(['telegram']);

    const sent = await h.call('send_message', { target_id: peerTarget, text: '  when is the release?  ', idempotency_key: 'release-check' });
    expect(sent.isError).toBe(false);
    expect(sent.body).toMatchObject({ ok: true, deliveryState: 'sent', messageId: 'm-1', channel: 'cindy' });
    expect(peer.send).toHaveBeenCalledWith({ targetId: peerTarget, text: 'when is the release?', sessionId: 'sess-1', idempotencyKey: 'release-check' }, expect.any(Function));
    expect(h.adapter.sendMessage).not.toHaveBeenCalled();

    const read = await h.call('read_messages', { target_id: peerTarget, limit: 10 });
    expect(read.isError).toBe(false);
    expect(read.body).toMatchObject({ ok: true, channel: 'cindy', source: 'live_api' });
    expect(peer.readMessages).toHaveBeenCalledWith({ targetId: peerTarget, limit: 10 }, expect.any(Function));

    const bare = await createHarness();
    const missing = await bare.call('send_message', { target_id: peerTarget, text: 'hi' });
    expect(missing.isError).toBe(true);
    expect(missing.body.errorCode).toBe('CHANNEL_UNAVAILABLE');
  });

  it('restricts peer_only companion callers to Cindy messages and blocks external IM channels', async () => {
    const peerTarget = 'cindy:00000000-0000-4000-8000-000000000002';
    const peer: PeerOutboundPort = {
      list: vi.fn(async () => ({
        targets: [{
          target_id: peerTarget, channel: 'cindy' as const, transport: 'personal' as const, kind: 'dm' as const, name: 'Lin',
          chat_id: '00000000-0000-4000-8000-000000000002', thread_id: null, scope_id: 'cindy' as const, scope_name: 'Studio',
          can_send_text: true as const, can_send_file: false as const,
          capabilities: {
            sendText: true as const,
            sendFile: false as const,
            editMessage: false as const,
            deleteMessage: false as const,
            replyMessage: true as const,
            reactions: false as const,
            pinMessage: false as const,
            readMessages: true as const,
            sendPoll: false as const,
          },
        }],
        channel: {
          channel: 'cindy' as const, transport: 'personal' as const, available: true,
          formatting: {
            format: 'plain_text' as const,
            supports_tables: false as const,
            max_chars_per_message: 8000 as const,
            max_file_mb: 0 as const,
            guidance: 'Cindy messages work like a built-in cloud IM channel between Cindy accounts. Call list_targets(channel="cindy") to find colleagues or friends, read_messages to inspect recent conversation history, and send_message (optionally with reply_to_message_id) to send plain text. Replies return to the sending computer and session automatically.' as const,
          },
        },
      })),
      send: vi.fn(async ({ targetId }) => ({
        ok: true as const, deliveryState: 'sent' as const, messageId: 'm-peer', target_id: targetId, channel: 'cindy' as const, transport: 'personal' as const, note: 'Delivered.',
      })),
      readMessages: vi.fn(async ({ targetId }) => ({
        ok: true as const,
        messages: [{
          messageId: 'm-prev',
          senderId: '00000000-0000-4000-8000-000000000002',
          senderName: 'Lin',
          isBot: false,
          text: 'Previous note',
          createdAt: 1766304000000,
          replyToMessageId: null,
          threadId: 't-prev',
        }],
        source: 'live_api' as const,
        nextCursor: null,
        target_id: targetId,
        channel: 'cindy' as const,
        transport: 'personal' as const,
      })),
    };
    const h = await createHarness({ peer, scope: 'peer_only' });

    const listed = await h.call('list_targets', { query: 'lin' });
    expect(listed.isError).toBe(false);
    expect(listed.body.targets.map((target: { target_id: string }) => target.target_id)).toEqual([peerTarget]);
    expect(h.adapter.listTargets).not.toHaveBeenCalled();

    const blockedChannel = await h.call('list_targets', { channel: 'telegram' });
    expect(blockedChannel.isError).toBe(true);
    expect(blockedChannel.body.errorCode).toBe('PERMISSION_DENIED');

    const sentPeer = await h.call('send_message', { target_id: peerTarget, text: 'check status', reply_to_message_id: '10000000-0000-4000-8000-000000000001' });
    expect(sentPeer.isError).toBe(false);
    expect(peer.send).toHaveBeenCalledWith(
      expect.objectContaining({ targetId: peerTarget, text: 'check status', replyToMessageId: '10000000-0000-4000-8000-000000000001' }),
      expect.any(Function),
    );

    const readPeer = await h.call('read_messages', { target_id: peerTarget, limit: 5 });
    expect(readPeer.isError).toBe(false);
    expect(readPeer.body.messages).toHaveLength(1);
    expect(peer.readMessages).toHaveBeenCalledWith({ targetId: peerTarget, limit: 5 }, expect.any(Function));

    const blockedExternal = await h.call('send_message', { target_id: 'official:telegram:bind-1:group:-100888', text: 'hi' });
    expect(blockedExternal.isError).toBe(true);
    expect(blockedExternal.body.errorCode).toBe('PERMISSION_DENIED');
    expect(h.adapter.sendMessage).not.toHaveBeenCalled();

    const blockedRead = await h.call('read_messages', { target_id: 'official:telegram:bind-1:group:-100888' });
    expect(blockedRead.isError).toBe(true);
    expect(blockedRead.body.errorCode).toBe('PERMISSION_DENIED');
  });

  it('preserves the source media type across renames and filename truncation', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-media-'));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'clip.mp4');
    await fs.writeFile(file, 'video');
    const h = await createHarness({ workingDir: root });
    for (const name of ['年度回顾', 'x'.repeat(230), '视频'.repeat(110)]) {
      const result = await h.call('send_file', {
        target_id: 'official:telegram:bind-1:group:-100888', path: file, display_name: name,
      });
      expect(result.isError).toBe(false);
      const sent = vi.mocked(h.adapter.sendFile).mock.calls.at(-1)![1];
      expect(sent.mimeType).toBe('video/mp4');
      expect(sent.fileName.endsWith('.mp4')).toBe(true);
      expect(sent.fileName.length).toBeLessThanOrEqual(200);
      expect(Buffer.byteLength(sent.fileName)).toBeLessThanOrEqual(255);
    }
  });

  it('enforces local path security and forwards v2 send_file options', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-im-files-'));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    const work = path.join(root, 'work');
    await fs.mkdir(work);
    const inside = path.join(work, 'report.md');
    const outside = path.join(root, 'secret.txt');
    await fs.writeFile(inside, '# Weekly Report');
    await fs.writeFile(outside, 'secret');

    const h = await createHarness({ workingDir: work, authorizeFile: async () => false });

    const rel = await h.call('send_file', {
      target_id: 'official:telegram:bind-1:group:-100888',
      path: 'report.md',
    });
    expect(rel.isError).toBe(true);
    expect(rel.body.errorCode).toBe('FILE_PATH_NOT_ABSOLUTE');

    const denied = await h.call('send_file', {
      target_id: 'official:telegram:bind-1:group:-100888',
      path: outside,
    });
    expect(denied.isError).toBe(true);
    expect(denied.body.errorCode).toBe('FILE_ACCESS_DENIED');

    const ok = await h.call('send_file', {
      target_id: 'official:telegram:bind-1:group:-100888',
      path: inside,
      caption: '请查收',
      reply_to_message_id: '42',
      as_document: true,
      silent: true,
    });
    expect(ok.isError).toBe(false);
    expect(h.adapter.sendFile).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'telegram', chatId: '-100888' }),
      expect.objectContaining({
        fileName: 'report.md',
        mimeType: 'text/markdown',
        caption: '请查收',
        replyToMessageId: '42',
        asDocument: true,
        silent: true,
        bytes: Buffer.from('# Weekly Report'),
      }),
      expect.any(Function),
    );

    const realStat = await fs.stat(inside, { bigint: true });
    const statSpy = vi.spyOn(fs, 'stat').mockResolvedValueOnce({
      ...realStat,
      isFile: () => true,
      dev: 1n,
      ino: 9007199254740993n,
      size: realStat.size,
    } as never);
    const origOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementationOnce(async (...openArgs) => {
      const fh = await origOpen(...openArgs);
      vi.spyOn(fh, 'stat').mockResolvedValueOnce({
        ...realStat,
        isFile: () => true,
        dev: 1n,
        ino: 9007199254740992n,
        size: realStat.size,
      } as never);
      return fh;
    });
    cleanups.push(() => {
      statSpy.mockRestore();
      openSpy.mockRestore();
    });
    const sendFileCallsBefore = (h.adapter.sendFile as ReturnType<typeof vi.fn>).mock.calls.length;
    const swapped = await h.call('send_file', {
      target_id: 'official:telegram:bind-1:group:-100888',
      path: inside,
    });
    expect(swapped.isError).toBe(true);
    expect(swapped.body.errorCode).toBe('FILE_ACCESS_DENIED');
    expect(statSpy).toHaveBeenCalledWith(expect.any(String), { bigint: true });
    expect((h.adapter.sendFile as ReturnType<typeof vi.fn>).mock.calls.length).toBe(sendFileCallsBefore);

    const remote = await createHarness({ workingDir: work, remoteHostId: 'ssh-box' });
    const remoteRes = await remote.call('send_file', {
      target_id: 'official:telegram:bind-1:group:-100888',
      path: inside,
    });
    expect(remoteRes.isError).toBe(true);
    expect(remoteRes.body.errorCode).toBe('FILE_HOST_UNAVAILABLE');
  });
});

describe('PersonalIdempotencyCache & withTempFile hardening', () => {
  it('reuses unknown WeChat text and file outcomes without repeating either send', async () => {
    const adapter = createDesktopImOutboundAdapter(vi.fn());
    const target = { channel: 'wechat', transport: 'personal', kind: 'dm', scopeId: 'default',
      chatId: 'peer', threadId: null } as const;
    const status = vi.spyOn(wechatIm, 'getStatus').mockReturnValue({ kind: 'connected', appId: 'fixture' });
    const peer = vi.spyOn(wechatIm, 'getMostRecentPeerId').mockResolvedValue('peer');
    const text = vi.spyOn(wechatIm, 'sendText').mockRejectedValue(Object.assign(new Error(), { code: 'DELIVERY_UNKNOWN' }));
    const file = vi.spyOn(wechatIm, 'sendFile').mockImplementation(async () => {
      status.mockReturnValue({ kind: 'offline', appId: 'fixture' });
      return { ok: false, reason: 'DELIVERY_UNKNOWN' };
    });
    try {
      const params = { idempotencyKey: 'same', threadId: null };
      const unknown = { ok: false, errorCode: 'DELIVERY_UNKNOWN' };
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(adapter.sendMessage(target, { ...params, text: 'hello' }, vi.fn())).resolves.toMatchObject(unknown);
        await expect(adapter.sendFile(target, { ...params, bytes: Buffer.from('report'),
          fileName: 'report.txt', mimeType: 'text/plain' }, vi.fn())).resolves.toMatchObject(unknown);
      }
      expect(text).toHaveBeenCalledOnce();
      expect(file).toHaveBeenCalledOnce();
    } finally {
      for (const spy of [status, peer, text, file]) spy.mockRestore();
    }
  });

  it('replays identical retries, rejects conflicting payloads, and retries only definite failures', async () => {
    const cache = new PersonalIdempotencyCache(60_000, 16);
    let calls = 0;

    const fp1 = hashPayload({ text: 'hello' });
    const fp2 = hashPayload({ text: 'different' });

    const first = await cache.run('k1', fp1, async () => {
      calls += 1;
      return { ok: true as const, id: 'm1' };
    });
    const replay = await cache.run('k1', fp1, async () => {
      calls += 1;
      return { ok: true as const, id: 'm2' };
    });
    expect(first).toEqual({ ok: true, id: 'm1' });
    expect(replay).toEqual({ ok: true, id: 'm1' });
    expect(calls).toBe(1);

    const conflict = await cache.run('k1', fp2, async () => {
      calls += 1;
      return { ok: true as const, id: 'm3' };
    });
    expect(conflict).toMatchObject({ ok: false, errorCode: 'IDEMPOTENCY_CONFLICT' });
    expect(calls).toBe(1);

    const uncertain = vi.fn(async () => ({ ok: false, errorCode: 'DELIVERY_UNKNOWN' }));
    await cache.run('uncertain', fp1, uncertain);
    expect(await cache.run('uncertain', fp1, uncertain)).toMatchObject({ errorCode: 'DELIVERY_UNKNOWN' });
    expect(uncertain).toHaveBeenCalledTimes(1);

    const failed = await cache.run('k2', fp1, async () => ({ ok: false as const, errorCode: 'NET' }));
    expect(failed).toEqual({ ok: false, errorCode: 'NET' });
    const retried = await cache.run('k2', fp1, async () => ({ ok: true as const, id: 'm4' }));
    expect(retried).toEqual({ ok: true, id: 'm4' });
  });

  it('aborts before sending when beforeUse detects caller/bot invalidation after temp file write', async () => {
    const work = vi.fn(async () => 'sent');
    await expect(
      withTempFile(
        Buffer.from('payload'),
        'a.txt',
        () => {
          throw new ImOutboundError('CALLER_CHANGED', 'revoked during disk write');
        },
        work,
      ),
    ).rejects.toThrow('revoked during disk write');
    expect(work).not.toHaveBeenCalled();
  });
});

describe('Slack adapter for cindy_im', () => {
  it('discovers Slack tools dynamically, lists channels, sends/reads messages, and blocks untrusted upload hosts', async () => {
    let reservation: { upload_url: string; file_id: string } | { result: string } = {
      upload_url: 'https://evil.example.com/upload', file_id: 'F1',
    };
    const callTool = vi.fn(async (tool: string, args?: Record<string, unknown>) => {
      if (tool === 'listTools') {
        return {
          ok: true as const,
          result: {
            tools: [
              { name: 'slack_search_channels', inputSchema: { properties: { query: { type: 'string' }, limit: { type: 'number' } } } },
              { name: 'slack_send_message', inputSchema: { properties: { channel_id: { type: 'string' }, message: { type: 'string' }, thread_ts: { type: 'string' } } } },
              { name: 'slack_read_channel', inputSchema: { properties: { channel_id: { type: 'string' }, limit: { type: 'number' } } } },
              { name: 'slack_add_reaction', inputSchema: { properties: { channel_id: { type: 'string' }, timestamp: { type: 'string' }, name: { type: 'string' } } } },
              { name: 'slack_get_file_upload_url', inputSchema: { properties: { filename: { type: 'string' }, content_length: { type: 'integer' } } } },
              { name: 'slack_complete_file_upload', inputSchema: { properties: { channel_id: { type: 'string' }, file_id: { type: 'string' } } } },
            ],
          },
        };
      }
      if (tool === 'callTool' && args?.name === 'slack_search_channels') {
        return {
          ok: true as const,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ channels: [{ id: 'C01234567', name: 'eng-alerts', is_im: false }] }) }],
          },
        };
      }
      if (tool === 'callTool' && args?.name === 'slack_send_message') {
        return {
          ok: true as const,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, ts: '1700000001.000100' }) }] },
        };
      }
      if (tool === 'callTool' && args?.name === 'slack_read_channel') {
        return {
          ok: true as const,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  messages: [{ ts: '1700000001.000100', user: 'U1', text: 'deploy ok' }],
                }),
              },
            ],
          },
        };
      }
      if (tool === 'callTool' && args?.name === 'slack_add_reaction') {
        return { ok: true as const, result: { content: [{ type: 'text', text: '{"ok":true}' }] } };
      }
      if (tool === 'callTool' && args?.name === 'slack_get_file_upload_url') {
        expect(args.arguments).toEqual({ filename: 'a.txt', content_length: 3 });
        return {
          ok: true as const,
          result: {
            content: [{ type: 'text', text: JSON.stringify(reservation) }],
          },
        };
      }
      if (tool === 'callTool' && args?.name === 'slack_complete_file_upload') {
        expect(args.arguments).toEqual({ channel_id: 'C01234567', file_id: 'F1' });
        return { ok: true as const, result: { structuredContent: { ok: true, file_id: 'F1' } } };
      }
      return { ok: false as const, error: { code: 'UNKNOWN', message: 'unexpected' } };
    });

    const bridge: SlackToolBridge = {
      authorizeUpload: vi.fn(async () => 'authorized' as const),
      availability: () => ({
        connected: true,
        bound: true,
        serverSupportsTools: true,
        binding: null,
        multiTeam: true,
        bindings: [{ teamId: 'T01', teamName: 'XD Inc' }],
      }),
      callTool,
    };
    const fakeFetch = vi.fn();
    const helper = createSlackImOutboundHelper({ getBridge: () => bridge, outboundFetch: fakeFetch });
    const noop = () => {};

    const targets: Parameters<typeof helper.listTargets>[0] = [];
    const channels: Parameters<typeof helper.listTargets>[1] = [];
    await helper.listTargets(targets, channels, { query: 'eng' }, true, noop);

    expect(channels[0]).toMatchObject({ channel: 'slack', transport: 'official', available: true });
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      target_id: 'official:slack:T01:channel:C01234567',
      name: '#eng-alerts',
      scope_name: 'XD Inc',
      capabilities: {
        sendText: true,
        sendFile: true,
        editMessage: false,
        deleteMessage: false,
        reactions: true,
        readMessages: true,
        sendPoll: false,
      },
    });

    const target = parseImTargetId(targets[0]!.target_id)!;
    const sent = await helper.sendMessage(target, { text: '*deploy* complete', threadId: null }, noop);
    expect(sent).toMatchObject({ ok: true, messageId: '1700000001.000100', renderedMode: 'markdown' });

    const history = await helper.readMessages(target, { threadId: null, limit: 10 }, noop);
    expect(history).toMatchObject({ ok: true, source: 'live_api' });
    expect(history.ok && history.messages[0]?.text).toBe('deploy ok');

    callTool.mockClear();
    const threadHistory = await helper.readMessages(target, { threadId: '1700000001.000100', limit: 10 }, noop);
    expect(threadHistory).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED' });
    expect(callTool.mock.calls.some(([operation]) => operation === 'callTool')).toBe(false);

    const reacted = await helper.setReaction(target, { messageId: '1700000001.000100', emoji: ':thumbsup:' }, noop);
    expect(reacted).toMatchObject({ ok: true, emoji: 'thumbsup', removed: false });

    const badUpload = await helper.sendFile(
      target,
      { bytes: Buffer.from('abc'), fileName: 'a.txt', mimeType: 'text/plain', threadId: null },
      noop,
    );
    expect(badUpload).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(fakeFetch).not.toHaveBeenCalled();
    const uploadUrl = 'https://files.slack.com/upload/v1/test';
    fakeFetch.mockResolvedValue(new Response(null, { status: 200 }));
    for (const payload of [
      { upload_url: uploadUrl, file_id: 'F1' },
      { result: 'Upload URL generated successfully!\n\nFile ID: F1\nUpload URL: ' + uploadUrl + '\n' },
    ]) {
      reservation = payload;
      expect(await helper.sendFile(target, { bytes: Buffer.from('abc'), fileName: 'a.txt', mimeType: 'text/plain', threadId: null }, noop))
        .toMatchObject({ ok: true, messageId: 'F1' });
    }
    expect(fakeFetch).toHaveBeenCalledTimes(2);
    expect(fakeFetch).toHaveBeenLastCalledWith(uploadUrl, expect.objectContaining({
      method: 'POST', redirect: 'error', credentials: 'omit', body: new Uint8Array(Buffer.from('abc')),
    }));
  });

  it('uses valid Slack MCP search limits and channel_types, discovers DM users, and parses JSON-wrapped markdown', async () => {
    const seenChannelArgs: Array<Record<string, unknown>> = [];
    const seenUserArgs: Array<Record<string, unknown>> = [];
    const callTool = vi.fn(async (tool: string, args?: Record<string, unknown>) => {
      if (tool === 'listTools') {
        return {
          ok: true as const,
          result: {
            tools: [
              {
                name: 'slack_search_channels',
                inputSchema: {
                  properties: {
                    query: { type: 'string' },
                    limit: { type: 'integer' },
                    channel_types: { type: 'string' },
                  },
                  required: ['query'],
                },
              },
              {
                name: 'slack_search_users',
                inputSchema: {
                  properties: {
                    query: { type: 'string' },
                    limit: { type: 'integer', maximum: 15 },
                  },
                  required: ['query'],
                },
              },
              { name: 'slack_send_message', inputSchema: { properties: { channel_id: { type: 'string' }, message: { type: 'string' } } } },
              { name: 'slack_read_channel', inputSchema: { properties: { channel_id: { type: 'string' }, limit: { type: 'integer' } } } },
              { name: 'slack_add_reaction', inputSchema: { properties: { channel_id: { type: 'string' }, timestamp: { type: 'string' }, name: { type: 'string' } } } },
              { name: 'slack_get_file_upload_url', inputSchema: { properties: { filename: { type: 'string' }, content_length: { type: 'integer' } } } },
              { name: 'slack_complete_file_upload', inputSchema: { properties: { channel_id: { type: 'string' }, file_id: { type: 'string' } } } },
            ],
          },
        };
      }
      if (tool === 'callTool' && args?.name === 'slack_search_channels') {
        const callArgs = (args.arguments ?? {}) as Record<string, unknown>;
        seenChannelArgs.push(callArgs);
        if (callArgs.query === 'cindy-private') {
          return {
            ok: true as const,
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  results: '### 1. #cindy-private\n- **Channel ID:** `C0BEVD4N13R`\n- **Status:** CONNECTED\n',
                }),
              }],
            },
          };
        }
        return { ok: true as const, result: { content: [{ type: 'text', text: JSON.stringify({ results: 'No channels found.' }) }] } };
      }
      if (tool === 'callTool' && args?.name === 'slack_search_users') {
        const callArgs = (args.arguments ?? {}) as Record<string, unknown>;
        seenUserArgs.push(callArgs);
        if (callArgs.query === '郭智鹏') {
          return {
            ok: true as const,
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  results: '### 1. 郭智鹏\n- **User ID:** `U02PL6UB7UJ`\n- **Email:** guozhipeng@xd.com\n',
                }),
              }],
            },
          };
        }
        return { ok: true as const, result: { content: [{ type: 'text', text: JSON.stringify({ results: 'No users found.' }) }] } };
      }
      if (tool === 'callTool' && args?.name === 'slack_send_message') {
        expect(args.arguments).toEqual({ channel_id: 'U02PL6UB7UJ', message: 'hello dm' });
        return {
          ok: true as const,
          result: {
            content: [{
              type: 'text',
              text: JSON.stringify({
                message_link: 'https://xindong.slack.com/archives/D0D15BGU680/p1798339708467689',
                message_context: { message_ts: '1798339708.467689', channel_id: 'D0D15BGU680' },
              }),
            }],
          },
        };
      }
      return { ok: false as const, error: { code: 'UNKNOWN', message: 'unexpected' } };
    });

    const bridge: SlackToolBridge = {
      authorizeUpload: vi.fn(async () => 'authorized' as const),
      availability: () => ({
        connected: true,
        bound: true,
        serverSupportsTools: true,
        binding: null,
        multiTeam: true,
        bindings: [{ teamId: 'T02AYQYFS', teamName: 'XD Inc.' }],
      }),
      callTool,
    };
    const helper = createSlackImOutboundHelper({ getBridge: () => bridge, outboundFetch: vi.fn() });
    const noop = () => {};

    const channelTargets: Parameters<typeof helper.listTargets>[0] = [];
    const channelStatuses: Parameters<typeof helper.listTargets>[1] = [];
    await helper.listTargets(channelTargets, channelStatuses, { query: '#cindy-private' }, true, noop);

    expect(seenChannelArgs[0]).toEqual({
      query: 'cindy-private',
      limit: 20,
      channel_types: 'public_channel,private_channel',
    });
    expect(seenUserArgs).toHaveLength(0);
    expect(channelTargets).toHaveLength(1);
    expect(channelTargets[0]).toMatchObject({
      target_id: 'official:slack:T02AYQYFS:channel:C0BEVD4N13R',
      kind: 'channel',
      name: '#cindy-private',
      can_send_text: true,
      can_send_file: true,
    });

    const dmTargets: Parameters<typeof helper.listTargets>[0] = [];
    const dmStatuses: Parameters<typeof helper.listTargets>[1] = [];
    await helper.listTargets(dmTargets, dmStatuses, { query: '郭智鹏' }, true, noop);

    expect(seenUserArgs[0]).toEqual({ query: '郭智鹏', limit: 15 });
    expect(dmTargets).toHaveLength(1);
    expect(dmTargets[0]).toMatchObject({
      target_id: 'official:slack:T02AYQYFS:dm:U02PL6UB7UJ',
      kind: 'dm',
      chat_id: 'U02PL6UB7UJ',
      name: '郭智鹏',
      can_send_text: true,
      can_send_file: false,
      capabilities: {
        sendText: true,
        sendFile: false,
        editMessage: false,
        deleteMessage: false,
        replyMessage: true,
        reactions: false,
        pinMessage: false,
        readMessages: true,
        sendPoll: false,
      },
    });

    const dmTarget = parseImTargetId(dmTargets[0]!.target_id)!;
    const sent = await helper.sendMessage(dmTarget, { text: 'hello dm', threadId: null }, noop);
    expect(sent).toMatchObject({ ok: true, messageId: '1798339708.467689' });
  });

  it('skips blank queries on search-only Slack catalogs and surfaces upstream search errors', async () => {
    const callTool = vi.fn(async (tool: string, args?: Record<string, unknown>) => {
      if (tool === 'listTools') {
        return {
          ok: true as const,
          result: {
            tools: [
              {
                name: 'slack_search_channels',
                inputSchema: {
                  properties: {
                    query: { type: 'string' },
                    limit: { type: 'integer', maximum: 20 },
                    channel_types: { type: 'array', items: { type: 'string', enum: ['public_channel', 'private_channel'] } },
                  },
                  required: ['query'],
                },
              },
              { name: 'slack_send_message', inputSchema: { properties: { channel_id: { type: 'string' }, message: { type: 'string' } } } },
            ],
          },
        };
      }
      if (tool === 'callTool' && args?.name === 'slack_search_channels') {
        const callArgs = (args.arguments ?? {}) as Record<string, unknown>;
        if (callArgs.query === 'recover') {
          if (callArgs.channel_types !== undefined) {
            expect(callArgs.channel_types).toEqual(['public_channel', 'private_channel']);
            return {
              ok: true as const,
              result: { isError: true, content: [{ type: 'text', text: 'invalid channel_types' }] },
            };
          }
          return {
            ok: true as const,
            result: { content: [{ type: 'text', text: JSON.stringify({ channels: [{ id: 'C09999999', name: 'recover' }] }) }] },
          };
        }
        return {
          ok: true as const,
          result: { isError: true, content: [{ type: 'text', text: 'invalid_arguments: search failed' }] },
        };
      }
      return { ok: false as const, error: { code: 'UNKNOWN', message: 'unexpected' } };
    });

    const bridge: SlackToolBridge = {
      authorizeUpload: vi.fn(async () => 'authorized' as const),
      availability: () => ({
        connected: true,
        bound: true,
        serverSupportsTools: true,
        binding: null,
        multiTeam: true,
        bindings: [{ teamId: 'T01', teamName: 'XD Inc' }],
      }),
      callTool,
    };
    const helper = createSlackImOutboundHelper({ getBridge: () => bridge, outboundFetch: vi.fn() });
    const noop = () => {};

    const emptyTargets: Parameters<typeof helper.listTargets>[0] = [];
    const emptyChannels: Parameters<typeof helper.listTargets>[1] = [];
    await helper.listTargets(emptyTargets, emptyChannels, {}, true, noop);
    expect(callTool.mock.calls.some(([op]) => op === 'callTool')).toBe(false);
    expect(emptyTargets).toHaveLength(0);
    expect(emptyChannels[0]).toMatchObject({ available: true, incomplete: true });
    expect(emptyChannels[0]?.note).toContain('non-empty query');

    const recoveredTargets: Parameters<typeof helper.listTargets>[0] = [];
    const recoveredChannels: Parameters<typeof helper.listTargets>[1] = [];
    await helper.listTargets(recoveredTargets, recoveredChannels, { query: 'recover' }, true, noop);
    expect(recoveredTargets).toHaveLength(1);
    expect(recoveredTargets[0]).toMatchObject({ target_id: 'official:slack:T01:channel:C09999999', name: '#recover' });

    const failedTargets: Parameters<typeof helper.listTargets>[0] = [];
    const failedChannels: Parameters<typeof helper.listTargets>[1] = [];
    await helper.listTargets(failedTargets, failedChannels, { query: 'broken' }, true, noop);
    expect(failedTargets).toHaveLength(0);
    expect(failedChannels[0]?.note).toContain('invalid_arguments: search failed');
  });

  it('uses slack_list_user_channels when query is omitted and retries without optional types on scope error', async () => {
    const callTool = vi.fn(async (tool: string, args?: Record<string, unknown>) => {
      if (tool === 'listTools') {
        return {
          ok: true as const,
          result: {
            tools: [
              {
                name: 'slack_list_user_channels',
                inputSchema: {
                  properties: {
                    types: { type: 'string' },
                    limit: { type: 'integer' },
                  },
                },
              },
              { name: 'slack_send_message', inputSchema: { properties: { channel_id: { type: 'string' }, message: { type: 'string' } } } },
            ],
          },
        };
      }
      if (tool === 'callTool' && args?.name === 'slack_list_user_channels') {
        const callArgs = (args.arguments ?? {}) as Record<string, unknown>;
        if (callArgs.types) {
          return { ok: true as const, result: { isError: true, content: [{ type: 'text', text: 'missing_scope: im:read' }] } };
        }
        return {
          ok: true as const,
          result: {
            content: [{
              type: 'text',
              text: JSON.stringify({
                channels: [
                  { id: 'C01111111', name: 'general', is_im: false },
                  { id: 'C02222222', name: 'cindy-private', is_private: true },
                ],
              }),
            }],
          },
        };
      }
      return { ok: false as const, error: { code: 'UNKNOWN', message: 'unexpected' } };
    });

    const bridge: SlackToolBridge = {
      authorizeUpload: vi.fn(async () => 'authorized' as const),
      availability: () => ({
        connected: true,
        bound: true,
        serverSupportsTools: true,
        binding: null,
        multiTeam: true,
        bindings: [{ teamId: 'T01', teamName: 'XD Inc' }],
      }),
      callTool,
    };
    const helper = createSlackImOutboundHelper({ getBridge: () => bridge, outboundFetch: vi.fn() });
    const noop = () => {};

    const allTargets: Parameters<typeof helper.listTargets>[0] = [];
    const allChannels: Parameters<typeof helper.listTargets>[1] = [];
    await helper.listTargets(allTargets, allChannels, {}, true, noop);
    expect(allTargets.map((t) => t.chat_id)).toEqual(['C01111111', 'C02222222']);

    const filteredTargets: Parameters<typeof helper.listTargets>[0] = [];
    const filteredChannels: Parameters<typeof helper.listTargets>[1] = [];
    await helper.listTargets(filteredTargets, filteredChannels, { query: 'private' }, true, noop);
    expect(filteredTargets.map((t) => t.chat_id)).toEqual(['C02222222']);
  });

  it('preserves channel and user names across blank lines and passes @mention/email matches through outer listTargets', async () => {
    const callTool = vi.fn(async (tool: string, args?: Record<string, unknown>) => {
      if (tool === 'listTools') {
        return {
          ok: true as const,
          result: {
            tools: [
              {
                name: 'slack_search_channels',
                inputSchema: {
                  properties: {
                    query: { type: 'string' },
                    limit: { type: 'integer', maximum: 20 },
                  },
                  required: ['query'],
                },
              },
              {
                name: 'slack_search_users',
                inputSchema: {
                  properties: {
                    query: { type: 'string' },
                    limit: { type: 'integer', maximum: 20 },
                  },
                  required: ['query'],
                },
              },
              { name: 'slack_send_message', inputSchema: { properties: { channel_id: { type: 'string' }, message: { type: 'string' } } } },
            ],
          },
        };
      }
      if (tool === 'callTool' && args?.name === 'slack_search_channels') {
        const q = (args.arguments as Record<string, unknown> | undefined)?.query;
        if (q === 'eng') {
          return {
            ok: true as const,
            result: {
              content: [{
                type: 'text',
                text: 'Channel Name: #eng-alerts\n\nChannel ID: C01234567\n\n### 2. #eng-ops\n\n- **Channel ID:** `C07654321`\n',
              }],
            },
          };
        }
        return { ok: true as const, result: { content: [{ type: 'text', text: 'No channels found.' }] } };
      }
      if (tool === 'callTool' && args?.name === 'slack_search_users') {
        const q = (args.arguments as Record<string, unknown> | undefined)?.query;
        if (q === '郭智鹏') {
          return {
            ok: true as const,
            result: {
              content: [{
                type: 'text',
                text: '### 1. 郭智鹏\n\n- **User ID:** `U02PL6UB7UJ`\n',
              }],
            },
          };
        }
        if (q === 'guozhipeng@xd.com') {
          return {
            ok: true as const,
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  users: [{
                    id: 'U02PL6UB7UJ',
                    name: 'guozhipeng',
                    real_name: '郭智鹏',
                    profile: { email: 'guozhipeng@xd.com' },
                  }],
                }),
              }],
            },
          };
        }
        return { ok: true as const, result: { content: [{ type: 'text', text: 'No users found.' }] } };
      }
      return { ok: false as const, error: { code: 'UNKNOWN', message: 'unexpected' } };
    });

    const bridge: SlackToolBridge = {
      authorizeUpload: vi.fn(async () => 'authorized' as const),
      availability: () => ({
        connected: true,
        bound: true,
        serverSupportsTools: true,
        binding: null,
        multiTeam: true,
        bindings: [{ teamId: 'T02AYQYFS', teamName: 'XD Inc.' }],
      }),
      callTool,
    };

    registerSlackToolBridge(bridge);
    try {
      const adapter = createDesktopImOutboundAdapter(vi.fn());
      const noop = () => {};

      const channelsRes = await adapter.listTargets({ channel: 'slack', query: 'eng' }, noop);
      expect(channelsRes.targets.map((t) => ({ id: t.chat_id, name: t.name }))).toEqual([
        { id: 'C01234567', name: '#eng-alerts' },
        { id: 'C07654321', name: '#eng-ops' },
      ]);

      const mentionRes = await adapter.listTargets({ channel: 'slack', query: '@郭智鹏' }, noop);
      expect(mentionRes.targets).toHaveLength(1);
      expect(mentionRes.targets[0]).toMatchObject({
        target_id: 'official:slack:T02AYQYFS:dm:U02PL6UB7UJ',
        name: '郭智鹏',
      });

      const emailRes = await adapter.listTargets({ channel: 'slack', query: 'guozhipeng@xd.com' }, noop);
      expect(emailRes.targets).toHaveLength(1);
      expect(emailRes.targets[0]).toMatchObject({
        target_id: 'official:slack:T02AYQYFS:dm:U02PL6UB7UJ',
        name: '郭智鹏 (@guozhipeng)',
      });
    } finally {
      unregisterSlackToolBridge();
    }
  });

  it('preserves underscores in structured channel names and keeps deleted-only user lists empty', async () => {
    const callTool = vi.fn(async (tool: string, args?: Record<string, unknown>) => {
      if (tool === 'listTools') {
        return {
          ok: true as const,
          result: {
            tools: [
              {
                name: 'slack_list_channels',
                inputSchema: { properties: { limit: { type: 'integer' } } },
              },
              {
                name: 'slack_search_users',
                inputSchema: { properties: { query: { type: 'string' }, limit: { type: 'integer' } } },
              },
              { name: 'slack_send_message', inputSchema: { properties: { channel_id: { type: 'string' }, message: { type: 'string' } } } },
            ],
          },
        };
      }
      if (tool === 'callTool' && args?.name === 'slack_list_channels') {
        return {
          ok: true as const,
          result: {
            content: [{
              type: 'text',
              text: JSON.stringify({
                channels: [
                  { id: 'C03333333', name: 'eng_', is_im: false },
                  { id: 'C04444444', name: '_ops_', is_im: false },
                ],
              }),
            }],
          },
        };
      }
      if (tool === 'callTool' && args?.name === 'slack_search_users') {
        return {
          ok: true as const,
          result: {
            content: [{
              type: 'text',
              text: JSON.stringify({
                users: [{ id: 'U01234567', name: 'former', real_name: 'Former User', deleted: true }],
              }),
            }],
          },
        };
      }
      return { ok: false as const, error: { code: 'UNKNOWN', message: 'unexpected' } };
    });

    const bridge: SlackToolBridge = {
      authorizeUpload: vi.fn(async () => 'authorized' as const),
      availability: () => ({
        connected: true,
        bound: true,
        serverSupportsTools: true,
        binding: null,
        multiTeam: true,
        bindings: [{ teamId: 'T01', teamName: 'XD Inc' }],
      }),
      callTool,
    };
    const helper = createSlackImOutboundHelper({ getBridge: () => bridge, outboundFetch: vi.fn() });
    const noop = () => {};

    const targets: Parameters<typeof helper.listTargets>[0] = [];
    const channels: Parameters<typeof helper.listTargets>[1] = [];
    await helper.listTargets(targets, channels, { query: 'eng_' }, true, noop);
    expect(targets.map((t) => ({ id: t.chat_id, name: t.name }))).toEqual([
      { id: 'C03333333', name: '#eng_' },
    ]);

    const deletedOnlyTargets: Parameters<typeof helper.listTargets>[0] = [];
    const deletedOnlyChannels: Parameters<typeof helper.listTargets>[1] = [];
    await helper.listTargets(deletedOnlyTargets, deletedOnlyChannels, { query: '@former' }, true, noop);
    expect(deletedOnlyTargets).toHaveLength(0);
  });

  it('handles textual JSON arrays, backtick-formatted inline entries, and ID-first secondary name fields without cross-record leakage', async () => {
    const callTool = vi.fn(async (tool: string, args?: Record<string, unknown>) => {
      if (tool === 'listTools') {
        return {
          ok: true as const,
          result: {
            tools: [
              { name: 'slack_list_channels', inputSchema: { properties: { limit: { type: 'integer' } } } },
              { name: 'slack_search_users', inputSchema: { properties: { query: { type: 'string' }, limit: { type: 'integer' } } } },
              { name: 'slack_send_message', inputSchema: { properties: { channel_id: { type: 'string' }, message: { type: 'string' } } } },
            ],
          },
        };
      }
      if (tool === 'callTool' && args?.name === 'slack_list_channels') {
        return {
          ok: true as const,
          result: {
            content: [{
              type: 'text',
              text: JSON.stringify({
                results: [
                  '`#eng-alerts` (C01234567)',
                  'Channel ID: C02345678\nChannel Name: #ops-primary\nName: ops-alias\n\nChannel ID: C03456789\nChannel Name: #ops-secondary',
                ],
              }),
            }],
          },
        };
      }
      if (tool === 'callTool' && args?.name === 'slack_search_users') {
        return {
          ok: true as const,
          result: {
            content: [{
              type: 'text',
              text: JSON.stringify({
                results: [
                  'User ID: U01234567\nReal Name: Alex Smith\nUsername: asmith\n\nUser ID: U02345678\nReal Name: Alex Jones',
                  'Real Name: Ada Lovelace\nUser ID: U04567890',
                  '`Grace Hopper` (`U03456789`)',
                ],
              }),
            }],
          },
        };
      }
      return { ok: false as const, error: { code: 'UNKNOWN', message: 'unexpected' } };
    });

    const bridge: SlackToolBridge = {
      authorizeUpload: vi.fn(async () => 'authorized' as const),
      availability: () => ({
        connected: true,
        bound: true,
        serverSupportsTools: true,
        binding: null,
        multiTeam: true,
        bindings: [{ teamId: 'T01', teamName: 'XD Inc' }],
      }),
      callTool,
    };
    const helper = createSlackImOutboundHelper({ getBridge: () => bridge, outboundFetch: vi.fn() });
    const noop = () => {};

    const channelTargets: Parameters<typeof helper.listTargets>[0] = [];
    const channelStatuses: Parameters<typeof helper.listTargets>[1] = [];
    await helper.listTargets(channelTargets, channelStatuses, { query: '#eng' }, true, noop);
    expect(channelTargets.map((t) => ({ id: t.chat_id, name: t.name }))).toEqual([
      { id: 'C01234567', name: '#eng-alerts' },
    ]);

    const allChannels: Parameters<typeof helper.listTargets>[0] = [];
    await helper.listTargets(allChannels, [], {}, true, noop);
    expect(allChannels.map((t) => ({ id: t.chat_id, name: t.name }))).toEqual([
      { id: 'C01234567', name: '#eng-alerts' },
      { id: 'C02345678', name: '#ops-primary' },
      { id: 'C03456789', name: '#ops-secondary' },
    ]);

    const userTargets: Parameters<typeof helper.listTargets>[0] = [];
    await helper.listTargets(userTargets, [], { query: '@alex' }, true, noop);
    expect(userTargets.map((t) => ({ id: t.chat_id, name: t.name }))).toEqual([
      { id: 'U01234567', name: 'Alex Smith' },
      { id: 'U02345678', name: 'Alex Jones' },
      { id: 'U04567890', name: 'Ada Lovelace' },
      { id: 'U03456789', name: 'Grace Hopper' },
    ]);
  });

  it('parses adjacent name-first, mixed-order, and secondary-field Slack records without blank separators', async () => {
    const callTool = vi.fn(async (tool: string, args?: Record<string, unknown>) => {
      if (tool === 'listTools') {
        return {
          ok: true as const,
          result: {
            tools: [
              { name: 'slack_list_channels', inputSchema: { properties: { limit: { type: 'integer' } } } },
              { name: 'slack_search_users', inputSchema: { properties: { query: { type: 'string' }, limit: { type: 'integer' } } } },
              { name: 'slack_send_message', inputSchema: { properties: { channel_id: { type: 'string' }, message: { type: 'string' } } } },
            ],
          },
        };
      }
      if (tool === 'callTool' && args?.name === 'slack_list_channels') {
        return {
          ok: true as const,
          result: {
            content: [{
              type: 'text',
              text: [
                'Channel Name: #eng-primary',
                'Channel ID: C01234567',
                'Channel Name: #eng-secondary',
                'Channel ID: C02345678',
                '',
                'Name: #eng-tertiary',
                'Channel ID: C03456789',
                'Channel ID: C04567890 | Channel Name: #eng-inline',
                'Channel ID: C05678901',
                'Channel Name: #eng-id-first',
                'Name: eng-alias',
                'Channel ID: C06789012',
                'Channel Name: #eng-after-id-first',
                'Channel ID: C07890123',
                '',
                'Channel Name: #eng-blank-after-id',
                'Channel ID: C08901234',
                'Link: https://workspace.slack.com/archives/C08901234',
                'Channel Name: #eng-dup-url',
              ].join('\n'),
            }],
          },
        };
      }
      if (tool === 'callTool' && args?.name === 'slack_search_users') {
        const searchQuery = String((args.arguments as Record<string, unknown> | undefined)?.query ?? '');
        if (searchQuery === 'secondary') {
          return {
            ok: true as const,
            result: { content: [{ type: 'text', text: JSON.stringify({ results: [] }) }] },
          };
        }
        return {
          ok: true as const,
          result: {
            content: [{
              type: 'text',
              text: [
                'Real Name: Alex Smith',
                'User ID: U01234567',
                'Username: asmith',
                'Real Name: Alex Jones',
                'User ID: U02345678',
                'User ID: U03456789',
                'Username: alovelace',
                'Real Name: Ada Lovelace',
                'User ID: U04567890',
                'Real Name: Grace Hopper',
                'Username: ghopper',
                'Real Name: Alan Turing',
                'User ID: U05678901',
                'User ID: U06789012',
                '',
                'Real Name: Blank Separated',
                '',
                '### Will Jones (william1)',
                'User ID: U07890123',
                '',
                'Will Jones (william1)',
                'User ID: U08901234',
                'Real Name: Will Jones',
                '',
                'Username: bkerninghan',
                'User ID: U09012345',
                'Real Name: Brian Kernighan',
                'User ID: U09123456',
                'Profile: https://workspace.slack.com/team/U09123456',
                'Real Name: Dennis Ritchie',
                'User ID: U09234567',
                'Real Name: Ken Thompson',
                '',
                'Real Name: Smith, Alex',
                'User ID: U09345678',
                'Display Name: Alex',
                'Real Name: Smith, Brian',
                'User ID: U09456789',
                'Display Name: Brian',
              ].join('\n'),
            }],
          },
        };
      }
      return { ok: false as const, error: { code: 'UNKNOWN', message: 'unexpected' } };
    });

    const bridge: SlackToolBridge = {
      authorizeUpload: vi.fn(async () => 'authorized' as const),
      availability: () => ({
        connected: true,
        bound: true,
        serverSupportsTools: true,
        binding: null,
        multiTeam: true,
        bindings: [{ teamId: 'T01', teamName: 'XD Inc' }],
      }),
      callTool,
    };
    const helper = createSlackImOutboundHelper({ getBridge: () => bridge, outboundFetch: vi.fn() });
    const noop = () => {};

    const secondaryChannel: Parameters<typeof helper.listTargets>[0] = [];
    await helper.listTargets(secondaryChannel, [], { query: 'secondary' }, true, noop);
    expect(secondaryChannel.map((t) => ({ id: t.chat_id, name: t.name }))).toEqual([
      { id: 'C02345678', name: '#eng-secondary' },
    ]);

    const allChannels: Parameters<typeof helper.listTargets>[0] = [];
    await helper.listTargets(allChannels, [], {}, true, noop);
    expect(allChannels.map((t) => ({ id: t.chat_id, name: t.name }))).toEqual([
      { id: 'C01234567', name: '#eng-primary' },
      { id: 'C02345678', name: '#eng-secondary' },
      { id: 'C03456789', name: '#eng-tertiary' },
      { id: 'C04567890', name: '#eng-inline' },
      { id: 'C05678901', name: '#eng-id-first' },
      { id: 'C06789012', name: '#eng-after-id-first' },
      { id: 'C07890123', name: '#eng-blank-after-id' },
      { id: 'C08901234', name: '#eng-dup-url' },
    ]);

    const userTargets: Parameters<typeof helper.listTargets>[0] = [];
    await helper.listTargets(userTargets, [], { query: '@alex' }, true, noop);
    expect(userTargets.map((t) => ({ id: t.chat_id, name: t.name }))).toEqual([
      { id: 'U01234567', name: 'Alex Smith' },
      { id: 'U02345678', name: 'Alex Jones' },
      { id: 'U03456789', name: 'Ada Lovelace' },
      { id: 'U04567890', name: 'Grace Hopper' },
      { id: 'U05678901', name: 'Alan Turing' },
      { id: 'U06789012', name: 'Blank Separated' },
      { id: 'U07890123', name: 'Will Jones (william1)' },
      { id: 'U08901234', name: 'Will Jones' },
      { id: 'U09012345', name: 'Brian Kernighan' },
      { id: 'U09123456', name: 'Dennis Ritchie' },
      { id: 'U09234567', name: 'Ken Thompson' },
      { id: 'U09345678', name: 'Smith, Alex' },
      { id: 'U09456789', name: 'Smith, Brian' },
    ]);
  });
});

describe('personal Telegram MP4 delivery', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    { asDocument: false, kind: 'video', fileName: 'clip.mp4', mimeType: 'video/mp4' },
    { asDocument: true, kind: 'document', fileName: 'clip.mp4', mimeType: 'video/mp4' },
    { asDocument: undefined, kind: 'document', fileName: 'notes.txt', mimeType: 'text/plain' },
  ])('uses $kind for $fileName and rechecks the topic before posting', async ({ asDocument, kind, fileName, mimeType }) => {
    vi.spyOn(telegramIm, 'getStatus').mockReturnValue({ kind: 'connected', appId: '123' });
    vi.spyOn(telegramIm, 'botContextId', 'get').mockReturnValue('123');
    vi.spyOn(telegramIm, 'getOwnerUserId').mockReturnValue('111');
    const send = vi.spyOn(telegramIm, 'sendMedia').mockResolvedValue({ messageId: '7' });
    const adapter = createDesktopImOutboundAdapter(fetch);
    const target = {
      transport: 'personal' as const, channel: 'telegram' as const, scopeId: '123',
      kind: 'group' as const, chatId: '-100888', threadId: '42',
    };
    const params = {
      bytes: Buffer.from('video'), fileName, mimeType,
      threadId: '42', idempotencyKey: 'clip', asDocument,
    };
    expect(await adapter.sendFile(target, params, vi.fn())).toMatchObject({ ok: true, messageId: '7' });
    expect(send).toHaveBeenCalledExactlyOnceWith('g/-100888/42', expect.objectContaining({ kind, assertCurrent: expect.any(Function) }));
    await adapter.sendFile(target, {
      ...params, caption: '成片', replyToMessageId: '6', silent: true, idempotencyKey: 'clip-with-caption',
    }, vi.fn());
    expect(send).toHaveBeenLastCalledWith('g/-100888/42', expect.objectContaining({
      kind, caption: '成片', replyToMessageId: '6', disableNotification: true,
    }));
  });
});

describe('personal DingTalk Markdown and file delivery', () => {
  afterEach(() => vi.restoreAllMocks());

  const connect = (owner = 'owner-1') => {
    vi.spyOn(dingtalkIm, 'getStatus').mockReturnValue({ kind: 'connected', appId: 'ding-app' });
    vi.spyOn(dingtalkIm, 'getPublicState').mockReturnValue({ appKey: 'ding-app' } as ReturnType<typeof dingtalkIm.getPublicState>);
    return vi.spyOn(dingtalkIm, 'getOwnerUserId').mockReturnValue(owner);
  };
  const dm = { transport: 'personal' as const, channel: 'dingtalk' as const, scopeId: 'ding-app', kind: 'dm' as const, chatId: 'owner-1', threadId: null };
  const group = { ...dm, kind: 'group' as const, chatId: 'cid/1' };

  it('renders Markdown unless plain text is requested and keeps DMs owner-only', async () => {
    connect();
    const markdown = vi.spyOn(dingtalkIm, 'sendMarkdownText').mockResolvedValue({ messageId: 'md' });
    const plain = vi.spyOn(dingtalkIm, 'sendText').mockResolvedValue({ messageId: 'plain' });
    const adapter = createDesktopImOutboundAdapter(fetch);
    expect(await adapter.sendMessage(group, { text: '**hi**', threadId: null, idempotencyKey: 'a' }, vi.fn()))
      .toMatchObject({ ok: true, messageId: 'md', renderedMode: 'markdown' });
    expect(markdown).toHaveBeenCalledExactlyOnceWith('g/cid%2F1', '**hi**', { assertCurrent: expect.any(Function) });
    expect(await adapter.sendMessage(dm, { text: '**hi**', threadId: null, idempotencyKey: 'b', format: 'plain' }, vi.fn()))
      .toMatchObject({ ok: true, messageId: 'plain', renderedMode: 'plain_text' });
    expect(plain).toHaveBeenCalledExactlyOnceWith('owner-1', '**hi**', { assertCurrent: expect.any(Function) });
    expect(await adapter.sendMessage({ ...dm, chatId: 'someone-else' }, { text: 'x', threadId: null, idempotencyKey: 'c' }, vi.fn()))
      .toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  });

  it('sends files with a caption and rechecks the owner before delivery', async () => {
    const owner = connect();
    let seenBytes = '';
    const sendFile = vi.spyOn(dingtalkIm, 'sendFile').mockImplementation(async (_lane, absPath, _name, opts) => {
      seenBytes = await fs.readFile(absPath, 'utf8');
      expect(opts?.deliveryCurrent?.()).toBe(true);
      return { ok: true, messageId: 'file-1' };
    });
    const caption = vi.spyOn(dingtalkIm, 'sendMarkdownText').mockResolvedValue({ messageId: 'caption' });
    const adapter = createDesktopImOutboundAdapter(fetch);
    const params = { bytes: Buffer.from('report'), fileName: 'report.pdf', mimeType: 'application/pdf', threadId: null };
    expect(await adapter.sendFile(dm, { ...params, caption: '**Q4**', idempotencyKey: 'f1' }, vi.fn()))
      .toMatchObject({ ok: true, messageId: 'file-1', channel: 'dingtalk', captionDelivered: true });
    expect(seenBytes).toBe('report');
    expect(sendFile).toHaveBeenCalledExactlyOnceWith('owner-1', expect.stringMatching(/report\.pdf$/), 'report.pdf', {
      deliveryCurrent: expect.any(Function),
    });
    expect(caption).toHaveBeenCalledExactlyOnceWith('owner-1', '**Q4**', { assertCurrent: expect.any(Function) });

    sendFile.mockImplementationOnce(async (_lane, _absPath, _name, opts) => {
      owner.mockReturnValue('owner-2');
      opts?.deliveryCurrent?.();
      return { ok: true, messageId: 'never' };
    });
    owner.mockReturnValue('owner-1');
    const changed = await adapter.sendFile(dm, { ...params, idempotencyKey: 'f2' }, vi.fn());
    expect(changed).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });

    owner.mockReturnValue('owner-1');
    sendFile.mockResolvedValueOnce({ ok: false, reason: 'TOO_LARGE' });
    const tooLarge = await adapter.sendFile(group, { ...params, idempotencyKey: 'f3' }, vi.fn());
    expect(tooLarge).toMatchObject({ ok: false, errorCode: 'SEND_FAILED', error: expect.stringContaining('TOO_LARGE') });
  });
});
