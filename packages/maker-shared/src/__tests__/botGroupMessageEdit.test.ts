/**
 * 测试价值
 * - 生产入口与可观察结果：验证 `isBotGroupMessageEditable`、`buildEditedBotGroupContent` 与 `botGroupMessageHasActiveWork` 的可编辑门禁、块重组及群内活跃任务判定。
 * - Bug／规则依据：docs/product-rules/bot-group-chat.md（显式编辑按 revision 更新正文，不破坏非文本卡片/附件、不重跑执行）及 Chat Server `PATCH /conversations/:roomId/messages/:messageId` 64 KiB/blocks 契约。
 * - 现有覆盖缺口：此前客户端没有群消息编辑实现，无对应契约覆盖。
 * - 最小失败输入：带 `cindy.quote` 与 `media` 的消息编辑正文、含 `cindy.plan` 卡片的消息、纯文本清空、超长正文、挂着运行中 speaker 的消息。
 * - tier：unit（纯函数，进程内零 IO）。
 */
import { describe, expect, it } from 'vitest';
import {
  BOT_GROUP_EDIT_TEXT_MAX_CHARS,
  botGroupMessageHasActiveWork,
  buildBotGroupQuoteCard,
  buildEditedBotGroupContent,
  classifyBotGroupMessageActiveWork,
  hasEditableBotGroupContentBlocks,
  isBotGroupMessageEditable,
} from '../botGroupChat';

const quoteCard = buildBotGroupQuoteCard({
  messageId: '50000000-0000-4000-8000-000000000001',
  authorName: 'Alice',
  authorKind: 'user',
  excerpt: 'Original quote',
  attachmentCount: 0,
  attachmentName: null,
  sequence: 1,
});

const baseMessage = {
  kind: 'message' as const,
  authorKind: 'user' as const,
  isSelf: true,
  deleted: false,
  planId: null,
};

describe('botGroupMessageEdit', () => {
  it('allows editing only self-authored ordinary committed user messages', () => {
    expect(isBotGroupMessageEditable(baseMessage)).toBe(true);
    expect(isBotGroupMessageEditable({ ...baseMessage, isSelf: false })).toBe(false);
    expect(isBotGroupMessageEditable({ ...baseMessage, authorKind: 'bot' })).toBe(false);
    expect(isBotGroupMessageEditable({ ...baseMessage, authorKind: 'system' })).toBe(false);
    expect(isBotGroupMessageEditable({ ...baseMessage, kind: 'plan' })).toBe(false);
    expect(isBotGroupMessageEditable({ ...baseMessage, kind: 'notice' })).toBe(false);
    expect(isBotGroupMessageEditable({ ...baseMessage, deleted: true })).toBe(false);
    expect(isBotGroupMessageEditable({ ...baseMessage, pending: true })).toBe(false);
    expect(isBotGroupMessageEditable({ ...baseMessage, outbox: { status: 'queued' } })).toBe(false);
    expect(isBotGroupMessageEditable({ ...baseMessage, planId: 'plan-1' })).toBe(false);
    expect(isBotGroupMessageEditable({ ...baseMessage, threadShare: { status: 'loading', messageId: 'm1', threadRootId: 'r1', authorKind: 'user', authorBotId: null, authorName: '', sharedByAuthor: true, content: '', attachments: [], createdAt: null, edited: false } })).toBe(false);
    expect(isBotGroupMessageEditable({ ...baseMessage, task: { meta: { v: 1, role: 'delegation-request', delegationId: 'd1', fromBotId: 'b1', fromBotName: 'Bot', toBotId: null, toBotName: '', parentSessionId: 's1', childSessionId: 's2', objective: 'obj' }, title: 'T', state: 'started' } })).toBe(false);
    expect(isBotGroupMessageEditable({ ...baseMessage, liveTask: { taskId: 't1', title: 'T', state: 'running', deviceId: null, requesterName: 'Me', botName: 'Mia' } })).toBe(false);
    expect(isBotGroupMessageEditable({ ...baseMessage, maskAttribution: { self: { id: 'u1', name: 'A', avatarUrl: null }, companion: { id: 'b1', name: 'B', avatarUrl: null }, sourceMessageId: 'm0' } })).toBe(false);
  });

  it('preserves quote card and media blocks while replacing text, and allows clearing caption when media exists', () => {
    const media = { type: 'media', mediaId: '60000000-0000-4000-8000-000000000001', caption: 'shot.png' };
    const original = [quoteCard, { type: 'text', text: 'old text' }, media];

    const updated = buildEditedBotGroupContent(original, '  new text  ');
    expect(updated).toEqual({
      ok: true,
      unchanged: false,
      content: [quoteCard, { type: 'text', text: 'new text' }, media],
    });

    const clearedCaption = buildEditedBotGroupContent(original, '   ');
    expect(clearedCaption).toEqual({
      ok: true,
      unchanged: false,
      content: [quoteCard, media],
    });

    const unchanged = buildEditedBotGroupContent(original, 'old text');
    expect(unchanged).toEqual({
      ok: true,
      unchanged: true,
      content: original,
    });
  });

  it('rejects empty text-only edits, oversized text, and non-editable structured blocks', () => {
    expect(buildEditedBotGroupContent([{ type: 'text', text: 'hello' }], '   ')).toEqual({
      ok: false,
      errorCode: 'EMPTY_MESSAGE',
    });
    expect(buildEditedBotGroupContent([{ type: 'text', text: 'hello' }], 'a'.repeat(BOT_GROUP_EDIT_TEXT_MAX_CHARS + 1))).toEqual({
      ok: false,
      errorCode: 'MESSAGE_TOO_LONG',
    });
    const planBlocks = [{ type: 'card', namespace: 'cindy.plan', schemaRevision: 1, fallback: 'plan', data: { planId: 'p1' } }];
    expect(hasEditableBotGroupContentBlocks(planBlocks)).toBe(false);
    expect(buildEditedBotGroupContent(planBlocks, 'hijack')).toEqual({
      ok: false,
      errorCode: 'MESSAGE_NOT_EDITABLE',
    });
    expect(hasEditableBotGroupContentBlocks([{ type: 'code', text: 'const x = 1;' }])).toBe(false);
  });

  it('classifies active group work into rerun, stop_only, or none (excluding stopping speakers)', () => {
    const id = '50000000-0000-4000-8000-000000000010';
    expect(classifyBotGroupMessageActiveWork(id, { speakers: [], assistantDeviceWaits: [] })).toBe('none');
    expect(classifyBotGroupMessageActiveWork(id, { speakers: [{ sourceMessageId: id }] })).toBe('rerun');
    expect(classifyBotGroupMessageActiveWork(id, { speakers: [{ sourceMessageId: id, stopping: true }] })).toBe('none');
    expect(classifyBotGroupMessageActiveWork(id, { speakers: [{ sourceMessageId: id, executionStatus: 'stopping' }] })).toBe('none');
    expect(classifyBotGroupMessageActiveWork(id, { speakers: [{ sourceMessageId: id }], hasOpenPlan: true })).toBe('stop_only');
    expect(classifyBotGroupMessageActiveWork(id, { assistantDeviceWaits: [{ sourceMessageId: id }] })).toBe('stop_only');
    expect(botGroupMessageHasActiveWork(id, { speakers: [], assistantDeviceWaits: [] })).toBe(false);
    expect(botGroupMessageHasActiveWork(id, { speakers: [{ sourceMessageId: id }] })).toBe(true);
    expect(botGroupMessageHasActiveWork(id, { speakers: [{ sourceMessageId: id, stopping: true }] })).toBe(false);
    expect(botGroupMessageHasActiveWork(id, { assistantDeviceWaits: [{ sourceMessageId: id }] })).toBe(true);
    expect(botGroupMessageHasActiveWork(id, { speakers: [{ sourceMessageId: 'other' }] })).toBe(false);
  });
});
