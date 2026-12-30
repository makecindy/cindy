import { describe, expect, it } from 'vitest';
import {
  BOT_GROUP_EDIT_TEXT_MAX_CHARS,
  botGroupMessageHasActiveWork,
  buildBotGroupPluginCard,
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

    const reorderedKeys = [quoteCard, { text: 'old text', type: 'text' }, media];
    const unchangedReordered = buildEditedBotGroupContent(reorderedKeys, 'old text');
    expect(unchangedReordered).toEqual({
      ok: true,
      unchanged: true,
      content: [quoteCard, { type: 'text', text: 'old text' }, media],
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

    const localHistoryUserMeta = {
      type: 'card',
      namespace: 'cindy.local-history',
      schemaRevision: 1,
      fallback: '历史消息',
      data: { kind: 'message', authorKind: 'user', authorName: 'Me', noticeCode: null, files: [], planId: null },
    };
    expect(hasEditableBotGroupContentBlocks([{ type: 'text', text: 'migrated' }, localHistoryUserMeta])).toBe(true);
    expect(buildEditedBotGroupContent([{ type: 'text', text: 'migrated' }, localHistoryUserMeta], 'edited migrated')).toEqual({
      ok: true,
      unchanged: false,
      content: [{ type: 'text', text: 'edited migrated' }, localHistoryUserMeta],
    });
    const localHistoryActivity = {
      type: 'card',
      namespace: 'cindy.local-history',
      schemaRevision: 1,
      fallback: '群活动',
      data: { kind: 'message', authorKind: 'user', activity: true },
    };
    expect(hasEditableBotGroupContentBlocks([{ type: 'text', text: 'activity' }, localHistoryActivity])).toBe(false);
  });

  it('classifies active group work into rerun, stop_only, or none (excluding stopping speakers)', () => {
    const id = '50000000-0000-4000-8000-000000000010';
    expect(classifyBotGroupMessageActiveWork(id, { speakers: [], assistantDeviceWaits: [] })).toBe('none');
    expect(classifyBotGroupMessageActiveWork(id, { speakers: [{ sourceMessageId: id }] })).toBe('rerun');
    expect(classifyBotGroupMessageActiveWork(id, { speakers: [{ sourceMessageId: id, stopping: true }] })).toBe('none');
    expect(classifyBotGroupMessageActiveWork(id, { speakers: [{ sourceMessageId: id, executionStatus: 'stopping' }] })).toBe('none');
    expect(classifyBotGroupMessageActiveWork(id, { speakers: [{ sourceMessageId: id, executionStatus: 'needs_input' }] })).toBe('stop_only');
    expect(classifyBotGroupMessageActiveWork(id, { speakers: [{ sourceMessageId: id, executionStatus: 'needs_input' }, { sourceMessageId: id, executionStatus: 'running' }] })).toBe('rerun');
    expect(classifyBotGroupMessageActiveWork(id, { speakers: [{ sourceMessageId: id }], hasOpenPlan: true })).toBe('stop_only');
    expect(classifyBotGroupMessageActiveWork(id, { assistantDeviceWaits: [{ sourceMessageId: id }] })).toBe('stop_only');
    expect(botGroupMessageHasActiveWork(id, { speakers: [], assistantDeviceWaits: [] })).toBe(false);
    expect(botGroupMessageHasActiveWork(id, { speakers: [{ sourceMessageId: id }] })).toBe(true);
    expect(botGroupMessageHasActiveWork(id, { speakers: [{ sourceMessageId: id, stopping: true }] })).toBe(false);
    expect(botGroupMessageHasActiveWork(id, { assistantDeviceWaits: [{ sourceMessageId: id }] })).toBe(true);
    expect(botGroupMessageHasActiveWork(id, { speakers: [{ sourceMessageId: 'other' }] })).toBe(false);
  });
});

it('preserves the plugin when editing or clearing its caption', () => {
  const card = buildBotGroupPluginCard('c' + '1'.repeat(24), 'public', 'GitHub');
  const original = [quoteCard, { type: 'text', text: 'Try' }, card];
  expect(buildEditedBotGroupContent(original, 'Updated')).toMatchObject({ ok: true, content: [quoteCard, { type: 'text', text: 'Updated' }, card] });
  expect(buildEditedBotGroupContent(original, '')).toMatchObject({ ok: true, content: [quoteCard, card] });
});
