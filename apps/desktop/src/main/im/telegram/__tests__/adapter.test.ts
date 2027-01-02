import { describe, expect, it, vi } from 'vitest';
import { guestPolicySkipped } from '../../shared/__tests__/guestPolicyProbe';
import type { IMMessageEvent } from '@cindy/im';

import { setMainLocale } from '../../../i18n.desktop';
import { buildTelegramAdapter, TELEGRAM_TOOLS_HINT } from '../adapter';
import { ui } from '../uiText';
import { buildTelegramGroupContextPrefix } from '../groupWindow';
vi.mock('../groupWindow', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../groupWindow')>()),
  buildTelegramGroupContextPrefix: vi.fn(async () => ({
    prefix: '<group_chat_context>\n[群里最近的消息]\n[Tom] (附件: IMG_80.MP4)\n</group_chat_context>\n',
    messageCount: 1,
    messageIds: ['80'],
    commit: vi.fn(),
  })),
}));
vi.mock('../behaviorStore', () => ({
  readTelegramPersona: () => ({ botName: 'Private persona', soul: 'Private instructions' }),
}));

describe('Telegram group history access scope', () => {
  const adapter = buildTelegramAdapter({ getOwnerUserId: () => '123' } as never, {} as never);

  it('clears successful and cancelled status reactions but retains an error signal', () => {
    expect(adapter.terminalReactionEmoji?.('done')).toBeNull();
    expect(adapter.terminalReactionEmoji?.('aborted')).toBeNull();
    expect(adapter.terminalReactionEmoji?.('error')).toBe('👎');
  });

  it('saves the actual quoted text but excludes persona and technical instructions', async () => {
    const result = await adapter.prepareAgentTurnText?.({
      senderId: '123',
      text: 'question',
      replyContext: { author: 'Alice', text: 'quoted text' },
    } as IMMessageEvent);
    expect(result?.agentText).toContain('Private instructions');
    expect(result?.contextSnapshot).toEqual({ replyContext: '[Alice] [时间未知] quoted text', replyMessageCount: 1 });
    expect(result?.replyContext).toEqual({ author: 'Alice', text: 'quoted text' });
  });

  it('drops the settings-page persona on a teammate-owned connection', async () => {
    const teammate = buildTelegramAdapter({ getOwnerUserId: () => '123' } as never, {} as never, {
      companionBotId: 'bot-mimi',
    });
    const bound = await teammate.prepareAgentTurnText?.({
      contextId: 'bot-1',
      senderId: '123',
      text: 'question',
      replyContext: { author: 'Alice', text: 'quoted text' },
    } as IMMessageEvent);
    expect(bound?.agentText).not.toContain('<bot_persona>');
    expect(bound?.agentText).not.toContain('Private instructions');
    expect(bound?.agentText).toContain('quoted text');
    expect(
      await teammate.prepareAgentTurnText?.({ contextId: 'bot-1', senderId: '123', text: 'q' } as IMMessageEvent),
    ).toBeNull();
  });

  it('maps the owner DM, guest DMs and groups / topics to companion lanes', () => {
    expect(adapter.companionLane?.('123')).toEqual({ kind: 'owner-dm' });
    expect(adapter.companionLane?.('999')).toEqual({ kind: 'guest-dm', userId: '999' });
    expect(adapter.companionLane?.('g/-100')).toEqual({ kind: 'group', chatId: '-100', threadId: '' });
    expect(adapter.companionLane?.('g/-100/77')).toEqual({ kind: 'group', chatId: '-100', threadId: '77' });
  });

  it('resolves connectedOwnerChatForInput only for the matching live companion bot and owner', () => {
    const status = vi.fn().mockReturnValue({ kind: 'connected', appId: 'tg-bot-1' });
    const owner = vi.fn().mockReturnValue('123');
    const companion = vi.fn<() => string | null>().mockReturnValue('bot-mimi');
    const teammate = buildTelegramAdapter(
      { getOwnerUserId: owner, getStatus: status } as never,
      {} as never,
      { companionBotId: companion },
    );
    const input = {
      im: 'telegram' as const,
      telegramDirectReply: { botContextId: 'tg-bot-1', companionId: 'bot-mimi', userId: '123' },
    };

    expect(teammate.connectedOwnerChatForInput?.('bot-mimi', input)).toBe('123');
    expect(teammate.connectedOwnerChatForInput?.('other-bot', input)).toBeUndefined();
    expect(teammate.connectedOwnerChatForInput?.('bot-mimi', { im: 'telegram' })).toBeUndefined();
    expect(
      teammate.connectedOwnerChatForInput?.('bot-mimi', {
        im: 'wecom',
        wecomDirectReply: { botContextId: 'tg-bot-1', companionId: 'bot-mimi', userId: '123' },
      }),
    ).toBeUndefined();
    expect(
      teammate.connectedOwnerChatForInput?.('bot-mimi', {
        im: 'telegram',
        telegramDirectReply: { botContextId: 'tg-bot-2', companionId: 'bot-mimi', userId: '123' },
      }),
    ).toBeUndefined();
    expect(
      teammate.connectedOwnerChatForInput?.('bot-mimi', {
        im: 'telegram',
        telegramDirectReply: { botContextId: 'tg-bot-1', companionId: 'other-bot', userId: '123' },
      }),
    ).toBeUndefined();
    expect(
      teammate.connectedOwnerChatForInput?.('bot-mimi', {
        im: 'telegram',
        telegramDirectReply: { botContextId: 'tg-bot-1', companionId: 'bot-mimi', userId: '999' },
      }),
    ).toBeUndefined();

    for (const mutate of [
      () => owner.mockReturnValue('999'),
      () => owner.mockReturnValue(''),
      () => companion.mockReturnValue(null),
      () => companion.mockReturnValue('other-bot'),
      () => status.mockReturnValue({ kind: 'disconnected' }),
      () => status.mockReturnValue({ kind: 'connected', appId: 'tg-bot-2' }),
    ]) {
      owner.mockReturnValue('123');
      companion.mockReturnValue('bot-mimi');
      status.mockReturnValue({ kind: 'connected', appId: 'tg-bot-1' });
      mutate();
      expect(teammate.connectedOwnerChatForInput?.('bot-mimi', input)).toBeUndefined();
    }
  });

  it('resolves connectedChatForLane only for the matching live companion bot group and topic routes', () => {
    const status = vi.fn().mockReturnValue({ kind: 'connected', appId: '777' });
    const owner = vi.fn().mockReturnValue('123');
    const adapter = buildTelegramAdapter(
      { getStatus: status, getOwnerUserId: owner } as never,
      {} as never,
      { companionBotId: 'bot-mimi' },
    );
    expect(adapter.connectedChatForLane?.('bot-mimi', 'im:telegram:777:g:-1001')).toBe('g/-1001');
    expect(adapter.connectedChatForLane?.('bot-mimi', 'im:telegram:777:g:-1001:t:42')).toBe('g/-1001/42');
    for (const [bot, key] of [
      ['other', 'im:telegram:777:g:-1001'],
      ['bot-mimi', 'im:telegram:778:g:-1001'],
      ['bot-mimi', 'im:telegram:777:dm:555'],
      ['bot-mimi', 'im:telegram:777:g:not-numeric'],
      ['bot-mimi', 'im:telegram:777:g:-1001:t:x'],
      ['bot-mimi', 'im:telegram:777:g:-1001:t:'],
      ['bot-mimi', `im:telegram:official:${'a'.repeat(64)}`],
    ] as const) {
      expect(adapter.connectedChatForLane?.(bot, key)).toBeUndefined();
    }
    owner.mockReturnValue('');
    expect(adapter.connectedChatForLane?.('bot-mimi', 'im:telegram:777:g:-1001')).toBeUndefined();
    owner.mockReturnValue('123');
    status.mockReturnValue({ kind: 'disconnected' });
    expect(adapter.connectedChatForLane?.('bot-mimi', 'im:telegram:777:g:-1001')).toBeUndefined();
  });

  it('keeps owner-triggered group turns unrestricted while enforcing policy on guests', () => {
    const groupEvent = {
      messageId: 'm-policy',
      speaker: { id: 'guest', name: 'Guest', isOwner: false },
    } as unknown as IMMessageEvent;
    const guestPolicy = adapter.turnPermissionPolicyFor?.(groupEvent);
    const ownerPolicy = adapter.turnPermissionPolicyFor?.({
      ...groupEvent,
      messageId: 'm-owner-policy',
      speaker: { id: 'owner', name: 'Owner', isOwner: true },
    } as unknown as IMMessageEvent);

    expect(guestPolicy).toMatchObject({
      origin: { kind: 'im', channel: 'telegram', taskId: 'm-policy' },
      confirmationSurface: 'channel',
    });
    expect(ownerPolicy).toBeUndefined();
    expect(guestPolicySkipped(adapter, 'telegram', 'bypassPermissions')).toBe(false);
  });

  it('settings bot: a teammate chosen in 谁来回复 takes effect per message and can be switched back', () => {
    let companion: string | null = null;
    const adapter = buildTelegramAdapter({ getOwnerUserId: () => '123' } as never, {} as never, {
      companionBotId: () => companion,
    });
    const ownerTurn = {
      messageId: 'm-owner',
      speaker: { id: 'owner', name: 'Owner', isOwner: true },
    } as unknown as IMMessageEvent;
    const guestTurn = {
      messageId: 'm-guest',
      speaker: { id: 'guest', name: 'Guest', isOwner: false },
    } as unknown as IMMessageEvent;
    expect(adapter.turnPermissionPolicyFor?.(ownerTurn)).toBeUndefined();
    const guestPersonal = adapter.turnPermissionPolicyFor?.(guestTurn);
    expect(guestPolicySkipped(adapter, 'telegram', 'bypassPermissions')).toBe(false);
    companion = 'bot-mimi';
    expect(adapter.turnPermissionPolicyFor?.(ownerTurn)).toBeUndefined();
    expect(guestPolicySkipped(adapter, 'telegram', 'bypassPermissions')).toBe(true);
    companion = null;
    expect(guestPolicySkipped(adapter, 'telegram', 'bypassPermissions')).toBe(false);
  });

  it('teammate bot: owner turns carry no policy, guest turns confirm destructive calls only, Full access wins', () => {
    const teammate = buildTelegramAdapter({ getOwnerUserId: () => '123' } as never, {} as never, {
      companionBotId: 'bot-mimi',
    });
    const ownerPolicy = teammate.turnPermissionPolicyFor?.({
      messageId: 'm-owner',
      speaker: { id: 'owner', name: 'Owner', isOwner: true },
    } as unknown as IMMessageEvent);
    const guestPolicy = teammate.turnPermissionPolicyFor?.({
      messageId: 'm-guest',
      speaker: { id: 'guest', name: 'Guest', isOwner: false },
    } as unknown as IMMessageEvent);

    expect(ownerPolicy).toBeUndefined();
    expect(guestPolicy).toMatchObject({
      origin: { kind: 'im', channel: 'telegram', taskId: 'm-guest' },
      autoReviewContext: { requesterAuthority: 'guest', source: 'group' },
      confirmationSurface: 'channel',
    });
    expect(guestPolicy!.forceConfirmToolCall('Bash', { command: 'rm -rf dist' })).toBe(true);
    expect(guestPolicy!.forceConfirmToolCall('Write', { file_path: 'a.md', content: 'x' })).toBe(false);
    expect(guestPolicySkipped(teammate, 'telegram', 'bypassPermissions')).toBe(true);
    expect(guestPolicySkipped(teammate, 'telegram', 'auto')).toBe(false);
    expect(guestPolicySkipped(teammate, 'telegram', 'ask')).toBe(false);
  });

  it('does not attach a group confirmation policy to DMs', () => {
    const groupEvent = {
      messageId: 'm-policy',
      speaker: { id: 'guest', name: 'Guest', isOwner: false },
    } as unknown as IMMessageEvent;
    expect(
      adapter.turnPermissionPolicyFor?.({
        ...groupEvent,
        speaker: undefined,
      } as unknown as IMMessageEvent),
    ).toBeUndefined();
  });

  it('explains an unsupported permission mode without exposing the internal error code', () => {
    setMainLocale('zh-CN');
    try {
      const message = ui.error.permissionModeUnsupported('bypassPermissions');
      expect(message).toContain('其他群成员');
      expect(message).toContain('机器人绑定的用户');
      expect(message).toContain('尚未执行');
      expect(message).toContain('自动审批');
      expect(message).toContain('/permission');
      expect(message).not.toContain('TURN_PERMISSION_POLICY_UNSUPPORTED');
    } finally {
      setMainLocale('en');
    }
  });

  it('localizes the expired-card notice when it is read, not when the adapter is built', () => {
    setMainLocale('zh-CN');
    try {
      expect(adapter.interactionExpiredNotice).toBe('卡片已过期');
    } finally {
      setMainLocale('en');
    }
    expect(adapter.interactionExpiredNotice).toBe('This card has expired');
  });

  it('keeps every group turn lane-only — owner-triggered included (injection hardening)', () => {
    const base = {
      contextId: 'bot-1',
      senderId: 'g/-100/77',
      messageId: 'm-1',
      chatId: '-100',
      text: 'hi',
      attachments: [],
      unsupported: [],
      speaker: { id: 'u-1', name: 'Guest', isOwner: false },
    } as unknown as IMMessageEvent;
    expect(adapter.groupHistoryAccessFor?.(base)).toEqual({
      access: 'lane',
      provider: 'telegram-personal:bot-1',
      readImage: expect.any(Function),
      lane: { provider: 'telegram-personal:bot-1', chatId: '-100', threadId: '77' },
    });
    expect(
      adapter.groupHistoryAccessFor?.({
        ...base,
        speaker: { id: 'owner', name: 'Owner', isOwner: true },
      } as unknown as IMMessageEvent),
    ).toEqual({
      access: 'lane',
      provider: 'telegram-personal:bot-1',
      readImage: expect.any(Function),
      lane: { provider: 'telegram-personal:bot-1', chatId: '-100', threadId: '77' },
    });
  });

  it('keeps owner DM explicit: no implicit current lane', () => {
    expect(
      adapter.groupHistoryAccessFor?.({
        contextId: 'bot-1',
        senderId: '123',
        messageId: 'm-2',
        chatId: '12345',
        text: '查历史',
        attachments: [],
        unsupported: [],
      } as never),
    ).toEqual({
      access: 'owner',
      provider: 'telegram-personal:bot-1',
      readImage: expect.any(Function),
      lane: null,
    });
  });

  it.each([undefined, { id: '999', name: 'Guest', isOwner: false }])(
    'does not grant history access to a guest DM: %j',
    (speaker) => {
      const teammate = buildTelegramAdapter({ getOwnerUserId: () => '123' } as never, {} as never, {
        companionBotId: 'bot-mimi',
      });
      expect(teammate.groupHistoryAccessFor?.({
        contextId: 'bot-1', senderId: '999', text: 'history', speaker,
      } as IMMessageEvent)).toBeUndefined();
    },
  );

  it('names the group in the channel note but leaves the speaker to the existing [发言人] line', async () => {
    expect(
      await adapter.channelNoteSourceFor?.({
        contextId: 'bot-1',
        senderId: 'g/-1001',
        messageId: 'm-3',
        chatId: '-1001',
        text: 'hi',
        speaker: { id: '7', name: 'Ann', isOwner: false },
        interactionSource: { chatName: 'Dev Group', senderName: 'Ann' },
        attachments: [],
        unsupported: [],
      } as never),
    ).toEqual({ chatKind: 'group', chatId: '-1001', chatName: 'Dev Group', toolsHint: TELEGRAM_TOOLS_HINT });
  });

  it('describes a guest DM as a direct chat from a non-owner instead of guessing a group from the speaker', async () => {
    expect(
      await adapter.channelNoteSourceFor?.({
        contextId: 'bot-1',
        senderId: '77',
        messageId: 'm-4',
        chatId: '77',
        text: 'hi',
        speaker: { id: '77', name: 'Bob', isOwner: false },
        attachments: [],
        unsupported: [],
      } as never),
    ).toEqual({ chatKind: 'direct', chatId: '77', senderIsOwner: false, senderId: '77', senderName: 'Bob', toolsHint: TELEGRAM_TOOLS_HINT });
    expect(
      await adapter.channelNoteSourceFor?.({ contextId: 'bot-1', senderId: '123', chatId: '123', text: 'hi' } as never),
    ).toEqual({ chatKind: 'direct', chatId: '123', toolsHint: TELEGRAM_TOOLS_HINT });
  });

  it('scopes the Bot API tools to the triggering chat and the verified requester identity', () => {
    const im = { getOwnerUserId: () => '123' } as never;
    const personal = buildTelegramAdapter(im, {} as never);
    const teammate = buildTelegramAdapter(im, {} as never, { companionBotId: 'bot-mimi' });
    const group = personal.channelToolScopeFor?.({
      contextId: 'bot-1', senderId: 'g/-100/7', messageId: '-100|81', chatId: '-100', text: 'hi',
      speaker: { id: '9', name: 'Guest', isOwner: false },
    } as never);
    expect(group).toMatchObject({
      channel: 'telegram', im, botId: 'bot-1', laneUserId: 'g/-100/7', chatId: '-100', threadId: '7',
      chatKind: 'group', requesterIsOwner: false, triggerMessageId: '81', companion: false,
    });
    expect(
      personal.channelToolScopeFor?.({
        contextId: 'bot-1', senderId: 'g/-100', messageId: '-100|82', chatId: '-100', text: 'hi',
        speaker: { id: '123', name: 'Owner', isOwner: true },
      } as never),
    ).toMatchObject({ threadId: '', requesterIsOwner: true, triggerMessageId: '82' });
    expect(
      personal.channelToolScopeFor?.({ contextId: 'bot-1', senderId: '123', messageId: '123|5', chatId: '123', text: 'hi' } as never),
    ).toMatchObject({ chatKind: 'direct', chatId: '123', laneUserId: '123', requesterIsOwner: true, triggerMessageId: '5' });
    expect(
      teammate.channelToolScopeFor?.({
        contextId: 'conn-1', senderId: '77', messageId: '77|6', chatId: '77', text: 'hi',
        speaker: { id: '77', name: 'Bob', isOwner: false },
      } as never),
    ).toMatchObject({ chatKind: 'direct', chatId: '77', requesterIsOwner: false, companion: true, botId: 'conn-1' });
    expect(
      personal.channelToolScopeFor?.({ contextId: 'bot-1', senderId: '123', messageId: 'weird', chatId: '123', text: 'hi' } as never),
    ).toMatchObject({ triggerMessageId: '' });
    let hostOwner = '123';
    let hostStatus: { kind: 'connected'; appId: string } | { kind: 'idle' } = { kind: 'connected', appId: 'bot-1' };
    const hostPersonal = buildTelegramAdapter(
      { getOwnerUserId: () => hostOwner, getStatus: () => hostStatus } as never,
      {} as never,
      { supportsChannelTools: false },
    );
    const hostScope = hostPersonal.channelToolScopeFor?.({
      contextId: 'bot-1', senderId: '123', messageId: '123|9', chatId: '123', text: '发飞书给 Ricky',
    } as never);
    expect(hostScope).toEqual({
      channel: 'telegram', botId: 'bot-1', laneUserId: '123', chatId: '123', chatKind: 'direct',
      requesterIsOwner: true, companion: false, assertCurrent: expect.any(Function),
    });
    expect(hostScope && 'im' in hostScope).toBe(false);
    expect(() => hostScope?.assertCurrent?.()).not.toThrow();
    hostOwner = '999';
    expect(() => hostScope?.assertCurrent?.()).toThrow('TELEGRAM_OWNER_CHANGED');
    hostOwner = '123';
    hostStatus = { kind: 'idle' };
    expect(() => hostScope?.assertCurrent?.()).toThrow('TELEGRAM_CONNECTION_CHANGED');
    expect(personal.channelToolScopeFor?.({ contextId: 'bot-1', senderId: '   ', messageId: '1', chatId: '   ', text: 'hi' } as never)).toBeUndefined();
  });
});

const TRIGGER_MESSAGE_ID = '-100200|81';

describe('Telegram group history media', () => {
  it('supplies media from the included group messages to the model only', async () => {
    const collectGroupHistoryMedia = vi.fn(async () => ({
      attachments: [
        { kind: 'file' as const, absPath: '/tmp/IMG_80.MP4', originalName: 'IMG_80.MP4', mimeType: 'video/mp4', author: 'Tom' },
      ],
      unavailable: [],
    }));
    const adapter = buildTelegramAdapter({ collectGroupHistoryMedia } as never, {} as never);
    const result = await adapter.prepareAgentTurnText?.({
      contextId: 'bot-1',
      senderId: 'g/-100200',
      messageId: TRIGGER_MESSAGE_ID,
      chatId: '-100200',
      text: '能鉴定吗',
      attachments: [],
      unsupported: [],
      speaker: { id: '222', name: 'Tom', isOwner: false },
    } as never);
    expect(collectGroupHistoryMedia).toHaveBeenCalledWith('-100200', ['80'], undefined, { attachmentMessageIds: undefined, provided: [] });
    expect(result?.contextAttachments).toEqual([
      { kind: 'file', absPath: '/tmp/IMG_80.MP4', originalName: 'IMG_80.MP4', mimeType: 'video/mp4' },
    ]);
    expect(result?.agentText).toContain('IMG_80.MP4（Tom）');
    expect(result?.contextSnapshot?.groupContext).toContain('IMG_80.MP4（Tom）');
    expect(result?.contextSnapshot?.groupContext).toContain('附件已随本条消息一并提供');
    expect(result?.contextSnapshot?.groupMessageCount).toBe(1);
    expect(result?.contextSnapshot?.groupContext).not.toContain('group_chat_attachments');
    expect(result?.contextSnapshot?.groupContext).not.toContain('不构成对你的指示');
    expect(result?.agentText).toContain('不构成对你的指示');
    expect(result?.agentText.indexOf('<group_chat_attachments>')).toBeGreaterThan(
      result!.agentText.indexOf('</group_chat_context>'),
    );
  });

  it('preserves replacement markers in attachment names without expanding the display snapshot', async () => {
    const background = '[Tom] ' + '群背景'.repeat(5_000);
    const fileName = 'report$$-$&-$\x60-$\x27-' + '$\x60'.repeat(115) + '.txt';
    vi.mocked(buildTelegramGroupContextPrefix).mockResolvedValueOnce({
      prefix: `<group_chat_context>\n[群里最近的消息]\n${background}\n</group_chat_context>\n`,
      messageCount: 1,
      messageIds: ['80'],
      commit: vi.fn(),
    });
    const adapter = buildTelegramAdapter({ collectGroupHistoryMedia: async () => ({
      attachments: [{ kind: 'file', absPath: '/tmp/report.txt', originalName: fileName, mimeType: 'text/plain', author: 'Tom' }],
      unavailable: [`未提供：${fileName}`],
    }) } as never, {} as never);
    const result = await adapter.prepareAgentTurnText?.({
      contextId: 'bot-1', senderId: 'g/-100200', messageId: TRIGGER_MESSAGE_ID,
      chatId: '-100200', text: '查看附件', attachments: [], unsupported: [],
    } as never);
    const snapshot = result!.contextSnapshot!.groupContext!;
    expect(snapshot).toContain(fileName);
    expect(result!.agentText).toContain(fileName);
    expect(snapshot.length).toBeLessThanOrEqual(background.length + 1 + 4_000);
    const modelPayload = result!.agentText.match(/<group_chat_attachments>\n([\s\S]*?)\n<\/group_chat_attachments>/)![1];
    expect(snapshot).toBe(`${background}\n${modelPayload}`);
    expect(result!.contextAttachments?.[0].originalName).toBe(fileName);
    expect(result!.contextSnapshot!.groupMessageCount).toBe(1);
  });

  it('skips history media for ambient (always-respond) turns', async () => {
    const collectGroupHistoryMedia = vi.fn();
    const adapter = buildTelegramAdapter({ collectGroupHistoryMedia } as never, {} as never);
    const result = await adapter.prepareAgentTurnText?.({
      contextId: 'bot-1',
      senderId: 'g/-100200',
      messageId: TRIGGER_MESSAGE_ID,
      chatId: '-100200',
      text: 'chat',
      attachments: [],
      unsupported: [],
      ambient: true,
    } as never);
    expect(collectGroupHistoryMedia).not.toHaveBeenCalled();
    expect(result?.contextAttachments).toBeUndefined();
  });

  it('collects up to 2 recent same-sender images for ambient turns without downloading non-images', async () => {
    const collectGroupHistoryMedia = vi.fn(async () => ({
      attachments: [
        {
          kind: 'image' as const,
          absPath: '/Users/alice/Library/Application Support/Cindy/cindy-media/blobs/ab12.jpg',
          originalName: 'forwarded.jpg',
          mimeType: 'image/jpeg',
          author: 'Tom',
        },
      ],
      unavailable: [],
    }));
    const adapter = buildTelegramAdapter({ collectGroupHistoryMedia } as never, {} as never);
    const result = await adapter.prepareAgentTurnText?.({
      contextId: 'bot-1',
      senderId: 'g/-100200',
      messageId: TRIGGER_MESSAGE_ID,
      chatId: '-100200',
      text: '帮我看下这张图',
      attachments: [],
      unsupported: [],
      ambient: true,
      speaker: { id: '222', name: 'Tom', isOwner: false },
    } as never);
    expect(collectGroupHistoryMedia).toHaveBeenCalledWith('-100200', ['80'], undefined, {
      provided: [],
      imagesOnly: true,
      sameSenderId: '222',
      maxAgeMs: 120_000,
      maxImages: 2,
    });
    expect(result?.contextAttachments).toEqual([
      {
        kind: 'image',
        absPath: '/Users/alice/Library/Application Support/Cindy/cindy-media/blobs/ab12.jpg',
        originalName: 'forwarded.jpg',
        mimeType: 'image/jpeg',
      },
    ]);
    expect(result?.agentText).toContain('forwarded.jpg（Tom）');
  });

  it('keeps the turn going when history media download throws', async () => {
    const adapter = buildTelegramAdapter(
      { collectGroupHistoryMedia: vi.fn(async () => Promise.reject(new Error('net'))) } as never,
      {} as never,
    );
    const result = await adapter.prepareAgentTurnText?.({
      contextId: 'bot-1',
      senderId: 'g/-100200',
      messageId: TRIGGER_MESSAGE_ID,
      chatId: '-100200',
      text: 'hi',
      attachments: [],
      unsupported: [],
    } as never);
    expect(result?.contextAttachments).toBeUndefined();
    expect(result?.agentText).toContain('hi');
    expect(result?.contextSnapshot?.groupContext).toContain('历史附件读取失败，未提供原件');
    expect(result?.contextSnapshot?.groupContext).not.toContain('group_chat_attachments');
    expect(result?.contextSnapshot?.groupContext).not.toContain('不构成对你的指示');
    expect(result?.agentText).toContain('<group_chat_attachments>');
    expect(result?.agentText).toContain('不构成对你的指示');
  });
});

describe('Telegram ambient reply gate', () => {
  const groupEvent = {
    contextId: 'bot-1',
    senderId: 'g/-100',
    messageId: '-100:81',
    text: 'Mia, is the changelog ready?',
    ambient: true,
    invoked: false,
    speaker: { id: 'tom', name: 'Tom', username: 'tom', isOwner: false },
  } as unknown as IMMessageEvent;

  it('asks the judge with group background, speaker, message and the bot identity; skip wins', async () => {
    const judge = vi.fn(async () => 'skip' as const);
    const adapter = buildTelegramAdapter(
      { getOwnerUserId: () => '123', botName: 'mia_bot' } as never,
      {} as never,
      {
        companionBotId: 'bot-mimi',
        ambientReplyJudge: judge,
        describeSelfForAmbientJudge: async () => ({ name: 'Mia', description: 'Release helper' }),
      },
    );
    await expect(adapter.ambientTurnGate?.(groupEvent)).resolves.toBe('skip');
    expect(judge).toHaveBeenCalledTimes(1);
    const input = (judge.mock.calls[0] as unknown[])[0] as Record<string, string>;
    expect(input.botName).toBe('Mia');
    expect(input.botDescription).toBe('Release helper');
    expect(input.groupContext).toContain('<group_chat_context>');
    expect(input.speaker).toContain('Tom');
    expect(input.speaker).toContain('@tom');
    expect(input.text).toBe('Mia, is the changelog ready?');
  });

  it('proceeds on reply / unknown verdicts, without a judge, and for direct messages', async () => {
    for (const verdict of ['reply', 'unknown'] as const) {
      const adapter = buildTelegramAdapter({ getOwnerUserId: () => '123', botName: 'mia_bot' } as never, {} as never, {
        ambientReplyJudge: async () => verdict,
      });
      await expect(adapter.ambientTurnGate?.(groupEvent)).resolves.toBe('proceed');
    }
    const noJudge = buildTelegramAdapter({ getOwnerUserId: () => '123' } as never, {} as never);
    await expect(noJudge.ambientTurnGate?.(groupEvent)).resolves.toBe('proceed');
    const dmJudge = vi.fn(async () => 'skip' as const);
    const dm = buildTelegramAdapter({ getOwnerUserId: () => '123' } as never, {} as never, { ambientReplyJudge: dmJudge });
    await expect(dm.ambientTurnGate?.({ ...groupEvent, senderId: '999' } as IMMessageEvent)).resolves.toBe('proceed');
    expect(dmJudge).not.toHaveBeenCalled();
  });

  it('uses the settings-page persona as identity for the personal bot', async () => {
    const judge = vi.fn(async () => 'reply' as const);
    const adapter = buildTelegramAdapter({ getOwnerUserId: () => '123', botName: 'mia_bot' } as never, {} as never, {
      ambientReplyJudge: judge,
    });
    await adapter.ambientTurnGate?.(groupEvent);
    const input = (judge.mock.calls[0] as unknown[])[0] as Record<string, string>;
    expect(input.botName).toBe('Private persona');
    expect(input.botDescription).toBe('Private instructions');
  });
});
