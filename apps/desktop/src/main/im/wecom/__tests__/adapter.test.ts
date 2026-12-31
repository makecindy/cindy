import fs from 'node:fs';
import { guestPolicySkipped } from '../../shared/__tests__/guestPolicyProbe';
import path from 'node:path';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { IMMessageEvent, WecomIM } from '@cindy/im';
import { encodeWecomGroupLane } from '@cindy/im';

const holder = vi.hoisted(() => ({ drizzle: null as unknown }));

vi.mock('../../../localDb/client/current', () => ({
  getDbClient: () => ({ drizzle: holder.drizzle }),
  tryGetDbClient: () => ({ drizzle: holder.drizzle }),
}));

import { receivedHistoryScope, recordReceivedImageMessage } from '../../shared/receivedImageHistory';
import { buildWecomAdapter } from '../adapter';
import type { WecomTextInteractions } from '../textInteractions';
import { WECOM_PERSONAL_GROUP_WINDOW } from '../../shared/channelGroupWindow';

const CONFIG = {
  agentKind: 'claude-code' as const,
  defaultModel: 'claude-opus-4-7',
  defaultPermissionMode: 'auto' as const,
  effortOverrides: { 'claude-opus-4-7': 'xhigh' as const },
};
const interactions = {} as unknown as WecomTextInteractions;

describe('wecom teammate-owned connection', () => {
  it('maps the TOFU owner DM, other DMs and group chats to companion lanes', () => {
    const im = { getOwnerUserId: () => 'zhangsan' } as unknown as WecomIM;
    const adapter = buildWecomAdapter(im, interactions, CONFIG, { companionBotId: 'bot-mia' });
    expect(adapter.companionLane?.('zhangsan')).toEqual({ kind: 'owner-dm' });
    expect(adapter.companionLane?.('lisi')).toEqual({ kind: 'guest-dm', userId: 'lisi' });
    expect(adapter.companionLane?.(encodeWecomGroupLane('wrk-chat-1'))).toEqual({
      kind: 'group',
      chatId: 'wrk-chat-1',
      threadId: '',
    });
    expect(adapter.companionLane?.('group/!!')).toEqual({ kind: 'guest-dm', userId: 'group/!!' });
    const unbound = buildWecomAdapter({ getOwnerUserId: () => '' } as unknown as WecomIM, interactions, CONFIG, {
      companionBotId: 'bot-mia',
    });
    expect(unbound.companionLane?.('zhangsan')).toEqual({ kind: 'guest-dm', userId: 'zhangsan' });
  });

  it('rejects stale connections, other recipients and malformed group routes', () => {
    const status = vi.fn().mockReturnValue({ kind: 'connected', appId: 'aibot-1' });
    const owner = vi.fn().mockReturnValue('user-1');
    const bot = vi.fn().mockReturnValue('buddy');
    const adapter = buildWecomAdapter({ getOwnerUserId: owner, getStatus: status } as unknown as WecomIM,
      interactions, CONFIG, { companionBotId: bot });
    const input = { im: 'wecom', wecomDirectReply: { botContextId: 'aibot-1', companionId: 'buddy', userId: 'user-1' } };
    const key = 'im:wecom:aibot-1:g:wrk-group';
    expect(adapter.connectedOwnerChatForInput?.('buddy', input)).toBe('user-1');
    expect(adapter.connectedChatForLane?.('buddy', key)).toBe(encodeWecomGroupLane('wrk-group'));
    for (const invalid of ['im:feishu:aibot-1:g:wrk-group', 'im:wecom:other:g:wrk-group',
      'im:wecom:aibot-1:g:', key + ':t:x', key + '/x', 'im:wecom:aibot-1:dm:user-1']) {
      expect(adapter.connectedChatForLane?.('buddy', invalid)).toBeUndefined();
    }
    owner.mockReturnValue('new-user');
    expect(adapter.connectedOwnerChatForInput?.('buddy', input)).toBeUndefined();
    for (const change of [() => owner.mockReturnValue(''), () => bot.mockReturnValue('other'), () => status.mockReturnValue({ kind: 'disconnected' })]) {
      owner.mockReturnValue('user-1'); bot.mockReturnValue('buddy');
      change();
      expect(adapter.connectedChatForLane?.('buddy', key)).toBeUndefined();
      expect(adapter.connectedOwnerChatForInput?.('buddy', input)).toBeUndefined();
    }
  });

  it('keeps guest group approval policy intact under bypassPermissions while owner turns stay unrestricted', () => {
    const im = { getOwnerUserId: () => 'zhangsan' } as unknown as WecomIM;
    const adapter = buildWecomAdapter(im, interactions, CONFIG, { companionBotId: 'bot-mia' });
    const ownerEvent = { messageId: 'm1', speaker: { id: 'zhangsan', name: 'Owner', isOwner: true } } as unknown as IMMessageEvent;
    const guestEvent = { messageId: 'm2', speaker: { id: 'lisi', name: 'Guest', isOwner: false } } as unknown as IMMessageEvent;
    expect(adapter.turnPermissionPolicyFor?.(ownerEvent)).toBeUndefined();
    const guestPolicy = adapter.turnPermissionPolicyFor?.(guestEvent);
    expect(guestPolicy).toBeDefined();
    expect(guestPolicySkipped(adapter, 'wecom', 'bypassPermissions')).toBe(false);
  });

  it('scopes channelToolScopeFor to verified owner identity and invalidates on connection or owner changes', () => {
    let owner = 'zhangsan';
    let status: { kind: 'connected'; appId: string } | { kind: 'idle' } = { kind: 'connected', appId: 'aibot-1' };
    let companion: string | null = null;
    let eventCurrent = true;
    const adapter = buildWecomAdapter(
      { getOwnerUserId: () => owner, getStatus: () => status } as unknown as WecomIM,
      interactions,
      CONFIG,
      { companionBotId: () => companion },
    );
    const dmOwner = adapter.channelToolScopeFor?.({
      channelName: 'wecom', senderId: 'zhangsan', chatId: 'zhangsan', contextId: 'aibot-1', messageId: 'm1',
      text: 'hi', attachments: [], unsupported: [],
      assertCurrent: () => { if (!eventCurrent) throw new Error('STALE'); },
    });
    expect(dmOwner).toEqual({
      channel: 'wecom', botId: 'aibot-1', laneUserId: 'zhangsan', chatId: 'zhangsan', chatKind: 'direct',
      requesterIsOwner: true, companion: false, assertCurrent: expect.any(Function),
    });
    expect(adapter.channelToolScopeFor?.({
      channelName: 'wecom', senderId: 'lisi', chatId: 'lisi', contextId: 'aibot-1', messageId: 'm2',
      text: 'hi', attachments: [], unsupported: [],
    })).toMatchObject({ chatKind: 'direct', requesterIsOwner: false });
    expect(adapter.channelToolScopeFor?.({
      channelName: 'wecom', senderId: encodeWecomGroupLane('wrk-1'), chatId: 'wrk-1', contextId: 'aibot-1', messageId: 'm3',
      text: 'hi', attachments: [], unsupported: [],
    })).toMatchObject({ chatKind: 'group', requesterIsOwner: false });
    expect(adapter.channelToolScopeFor?.({
      channelName: 'wecom', senderId: encodeWecomGroupLane('wrk-1'), chatId: 'wrk-1', contextId: 'aibot-1', messageId: 'm4',
      text: 'hi', attachments: [], unsupported: [], speaker: { id: 'zhangsan', name: 'Owner', isOwner: true },
    })).toMatchObject({ chatKind: 'group', requesterIsOwner: true });
    expect(adapter.channelToolScopeFor?.({
      channelName: 'wecom', senderId: encodeWecomGroupLane('wrk-1'), chatId: 'wrk-1', contextId: 'aibot-1', messageId: 'm5',
      text: 'hi', attachments: [], unsupported: [], speaker: { id: 'stale-owner', name: 'Old', isOwner: true },
    })).toMatchObject({ chatKind: 'group', requesterIsOwner: false });
    expect(adapter.channelToolScopeFor?.({
      channelName: 'wecom', senderId: '   ', chatId: '   ', contextId: 'aibot-1', messageId: 'm6',
      text: 'hi', attachments: [], unsupported: [],
    })).toBeUndefined();

    expect(() => dmOwner?.assertCurrent?.()).not.toThrow();
    owner = 'other';
    expect(() => dmOwner?.assertCurrent?.()).toThrow('WECOM_OWNER_CHANGED');
    owner = 'zhangsan';
    status = { kind: 'idle' };
    expect(() => dmOwner?.assertCurrent?.()).toThrow('WECOM_CONNECTION_CHANGED');
    status = { kind: 'connected', appId: 'aibot-1' };
    companion = 'bot-mia';
    expect(() => dmOwner?.assertCurrent?.()).toThrow('WECOM_SCOPE_COMPANION_CHANGED');
    companion = null;
    eventCurrent = false;
    expect(() => dmOwner?.assertCurrent?.()).toThrow('STALE');
  });
});

describe('wecom group window', () => {
  let sqlite: InstanceType<typeof Database>;

  beforeEach(async () => {
    const dir = path.resolve(__dirname, '../../../../../drizzle');
    const sql = ['0083_', '0086_', '0087_', '0088_', '0136_']
      .map((prefix) => {
        const file = fs.readdirSync(dir).find((name) => name.startsWith(prefix));
        if (!file) throw new Error(`${prefix} migration not found`);
        return fs.readFileSync(path.join(dir, file), 'utf8');
      })
      .join('\n')
      .replaceAll('--> statement-breakpoint', ';');
    sqlite = new Database(':memory:');
    sqlite.exec(sql);
    holder.drizzle = drizzle(sqlite);
    await WECOM_PERSONAL_GROUP_WINDOW.resetCursors();
  });

  afterEach(() => {
    sqlite.close();
  });

  const lane = encodeWecomGroupLane('wrk-chat-1');
  const groupEvent = (messageId: string, text: string): IMMessageEvent => ({
    channelName: 'wecom',
    senderId: lane,
    chatId: 'wrk-chat-1',
    contextId: 'aibot-1',
    messageId,
    text,
    invoked: true,
    speaker: { id: 'zhangsan', name: 'zhangsan', isOwner: true },
    attachments: [],
    unsupported: [],
  });

  it('makes a previously received managed image addressable in the next group turn', async () => {
    const adapter = buildWecomAdapter({ getOwnerUserId: () => 'zhangsan' } as unknown as WecomIM, interactions, CONFIG);
    const turn = groupEvent('ask', '看看图');
    await recordReceivedImageMessage({
      scope: receivedHistoryScope('wecom', turn.contextId, turn.chatId),
      messageId: 'photo-id', text: '', attachments: [{
        kind: 'image', originalName: 'photo.jpg', mimeType: 'image/jpeg', absPath: '/photo.jpg',
        url: `cindy-media://blobs/${'a'.repeat(64)}.jpg`,
      }],
    });
    const next = await adapter.prepareAgentTurnText?.(turn);
    expect(next?.agentText).toContain('[图片消息 #photo-id]');
    expect(next?.agentText).toContain('get_images');
  });

  it('records group triggers and the bot reply, and feeds them back as the next turn prefix', async () => {
    const commitFinal = vi.fn(async () => undefined);
    const im = {
      getOwnerUserId: () => 'zhangsan',
      getStatus: () => ({ kind: 'connected', appId: 'aibot-1' }),
      commitFinal,
    } as unknown as WecomIM;
    const adapter = buildWecomAdapter(im, interactions, CONFIG);
    if (adapter.output.kind !== 'rich-card' || !adapter.output.commitFinal) {
      throw new Error('expected rich-card output with commitFinal');
    }
    expect(adapter.projectSwitching).toBe(true);
    expect(adapter.groupHistoryAccessFor?.(groupEvent('m-0', 'hi'))).toEqual(
      receivedHistoryScope('wecom', 'aibot-1', 'wrk-chat-1', ''),
    );

    const first = await adapter.prepareAgentTurnText?.(groupEvent('m-1', '昨天的部署怎么样'));
    expect(first?.agentText).toBe('昨天的部署怎么样');
    await first?.commit?.();
    await adapter.output.commitFinal({
      userId: lane,
      text: '部署已回滚',
      terminal: 'done',
      inputMessageId: 'm-1',
    });
    expect(commitFinal).toHaveBeenCalledTimes(1);

    const rows = sqlite
      .prepare('SELECT provider, chat_id, author, is_bot, text FROM hook_group_messages ORDER BY id')
      .all();
    expect(rows).toEqual([
      { provider: 'wecom-personal:aibot-1', chat_id: 'wrk-chat-1', author: 'zhangsan', is_bot: 0, text: '昨天的部署怎么样' },
      { provider: 'wecom-personal:aibot-1', chat_id: 'wrk-chat-1', author: 'bot', is_bot: 1, text: '部署已回滚' },
    ]);

    const second = await adapter.prepareAgentTurnText?.(groupEvent('m-2', '那今天再试一次'));
    expect(second?.agentText).toContain('<group_chat_context>');
    expect(second?.agentText).toContain('部署已回滚');
    expect(second?.agentText).not.toContain('昨天的部署怎么样');
    expect(second?.agentText.endsWith('那今天再试一次')).toBe(true);
  });

  it('keeps the quoted-reply block for direct messages without touching the window', async () => {
    const im = { getOwnerUserId: () => 'zhangsan' } as unknown as WecomIM;
    const adapter = buildWecomAdapter(im, interactions, CONFIG);
    const prepared = await adapter.prepareAgentTurnText?.({
      channelName: 'wecom',
      senderId: 'zhangsan',
      chatId: 'zhangsan',
      contextId: 'aibot-1',
      messageId: 'dm-1',
      text: '这个呢',
      replyContext: { author: 'lisi', text: '原消息' },
      attachments: [],
      unsupported: [],
    });
    expect(prepared?.agentText).toContain('<reply_context>');
    expect(prepared?.agentText.endsWith('这个呢')).toBe(true);
    expect(prepared?.replyContext).toEqual({ author: 'lisi', text: '原消息' });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM hook_group_messages').get()).toEqual({ n: 0 });
  });
});
