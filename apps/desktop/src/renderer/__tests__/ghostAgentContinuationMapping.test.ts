import { describe, expect, it } from 'vitest';

import { makerChatStore } from '@/lib/makerChatStore';
import type { Message } from '@/lib/ccAgent.types';
import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import { projectAnswersOnly, projectDensityStandard } from '../components/chat/answersOnlyProjection';

const SESSION_ID = 's-ghost-continuation';

function ghostEnvelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    ghostId: 'mail',
    ghostVersion: '1.0.0',
    mode: 'continue',
    trigger: 'user-action',
    promptTemplate: `${UI_ACTION_TRIGGER_PREFIX}{{user_message}}\n{{event_json}}`,
    userMessage: 'Sent',
    eventJson: '{}',
    ...overrides,
  };
}

function message(clientId: string, role: Message['role'], content: unknown, createdAt: string): Message {
  return {
    id: `row-${clientId}`,
    clientId,
    sessionId: SESSION_ID,
    role,
    content,
    agentMeta: null,
    createdAt,
  } as unknown as Message;
}

function renderItems(messages: Message[]) {
  return makerChatStore.__mapServerMessagesForTest(messages).map((mapped) => ({
    type: 'message' as const,
    key: mapped.clientId,
    message: mapped,
  }));
}

describe('mapServerMessages — ghost agent continuation metadata', () => {
  it('marks validated user-action continuations as continuation triggers', () => {
    const text = `${UI_ACTION_TRIGGER_PREFIX}Sent`;
    const rows = [
      message('ghost-string', 'user', JSON.stringify({ text, ghostAgent: ghostEnvelope() }), '2026-01-01T00:00:01.000Z'),
      message('ghost-object', 'user', { text, ghostAgent: ghostEnvelope() }, '2026-01-01T00:00:02.000Z'),
      message('ghost-plain', 'user', { text: 'Continue from the receipt', ghostAgent: ghostEnvelope() }, '2026-01-01T00:00:03.000Z'),
    ];
    const mapped = makerChatStore.__mapServerMessagesForTest(rows);
    expect(mapped.find((m) => m.clientId === 'ghost-string')).toMatchObject({
      isSyntheticTrigger: true,
      isContinuationTrigger: true,
    });
    expect(mapped.find((m) => m.clientId === 'ghost-object')).toMatchObject({
      isSyntheticTrigger: true,
      isContinuationTrigger: true,
    });
    expect(mapped.find((m) => m.clientId === 'ghost-plain')).toMatchObject({
      isContinuationTrigger: true,
    });
  });

  it.each([
    { mode: 'new' },
    { mode: 'fork' },
    { trigger: 'background' },
    { schemaVersion: 2 },
    { ghostId: '' },
  ])('does not mark rejected ghost metadata as a continuation: %j', (overrides) => {
    const text = `${UI_ACTION_TRIGGER_PREFIX}Sent`;
    const mapped = makerChatStore.__mapServerMessagesForTest([
      message('ghost-rejected', 'user', { text, ghostAgent: ghostEnvelope(overrides) }, '2026-01-01T00:00:01.000Z'),
    ]);
    expect(mapped.find((m) => m.clientId === 'ghost-rejected')).toMatchObject({
      isSyntheticTrigger: true,
      isContinuationTrigger: false,
    });
  });

  it.each(['new', 'fork'] as const)('keeps user-action %s ghost task answers across both densities', (mode) => {
    const ghost = message(`ghost-${mode}`, 'user', {
      text: `${UI_ACTION_TRIGGER_PREFIX}Sent`,
      ghostAgent: ghostEnvelope({ mode }),
    }, '2026-01-01T00:00:01.000Z');
    const answer = message(`ghost-${mode}-answer`, 'assistant', 'Task complete', '2026-01-01T00:00:02.000Z');
    const answerWithMeta = {
      ...answer,
      agentMeta: { replyToClientId: `ghost-${mode}`, turnCompleted: true, assistantPhase: 'final_answer' },
    } as Message;
    const mapped = makerChatStore.__mapServerMessagesForTest([ghost]);
    expect(mapped.find((m) => m.clientId === `ghost-${mode}`)).toMatchObject({
      isSyntheticTrigger: true,
      isContinuationTrigger: false,
      isGhostAgentUserAction: true,
    });
    const items = renderItems([ghost, answerWithMeta]);
    expect(projectAnswersOnly(items, false).map((item) => item.type === 'message' && item.message.clientId))
      .toEqual([`ghost-${mode}-answer`]);
    expect(projectDensityStandard(items, false).map((item) => item.type === 'message' && item.message.clientId))
      .toEqual([`ghost-${mode}-answer`]);
  });

  it.each(['new', 'fork'] as const)('keeps plain-prompt user-action %s ghost task answers visible', (mode) => {
    const ghost = message(`ghost-plain-${mode}`, 'user', 'Run the task', '2026-01-01T00:00:01.000Z');
    const ghostWithMeta = {
      ...ghost,
      content: { text: 'Run the task', ghostAgent: ghostEnvelope({ mode }) },
      agentMeta: { sourcePlugin: { pluginId: 'mail' } },
    } as Message;
    const answer = {
      ...message(`ghost-plain-${mode}-answer`, 'assistant', 'Task complete', '2026-01-01T00:00:02.000Z'),
      agentMeta: { replyToClientId: `ghost-plain-${mode}`, turnCompleted: true, assistantPhase: 'final_answer' },
    } as Message;
    const mapped = makerChatStore.__mapServerMessagesForTest([ghostWithMeta]);
    expect(mapped.find((m) => m.clientId === `ghost-plain-${mode}`)).toMatchObject({
      isGhostAgentUserAction: true,
    });
    const items = renderItems([ghostWithMeta, answer]);
    expect(projectAnswersOnly(items, false).map((item) => item.type === 'message' && item.message.clientId))
      .toEqual([`ghost-plain-${mode}`, `ghost-plain-${mode}-answer`]);
    expect(projectDensityStandard(items, false).map((item) => item.type === 'message' && item.message.clientId))
      .toEqual([`ghost-plain-${mode}`, `ghost-plain-${mode}-answer`]);
  });

  it.each(['new', 'fork'] as const)('keeps background %s ghost tasks machine-origin', (mode) => {
    const ghost = message(`ghost-bg-${mode}`, 'user', {
      text: `${UI_ACTION_TRIGGER_PREFIX}Sent`,
      ghostAgent: ghostEnvelope({ mode, trigger: 'background' }),
    }, '2026-01-01T00:00:01.000Z');
    const answer = {
      ...message(`ghost-bg-${mode}-answer`, 'assistant', 'Background done', '2026-01-01T00:00:02.000Z'),
      agentMeta: { replyToClientId: `ghost-bg-${mode}`, turnCompleted: true, assistantPhase: 'final_answer' },
    } as Message;
    const mapped = makerChatStore.__mapServerMessagesForTest([ghost]);
    expect(mapped.find((m) => m.clientId === `ghost-bg-${mode}`)?.isGhostAgentUserAction).toBeUndefined();
    const items = renderItems([ghost, answer]);
    expect(projectAnswersOnly(items, false)).toEqual([]);
    expect(projectDensityStandard(items, false)).toEqual([]);
  });

  it('keeps the follow-up answer in a personal task across both densities', () => {
    const owner = message('owner-question', 'user', 'Send the draft', '2026-01-01T00:00:00.000Z');
    const ghost = message('ghost-continue', 'user', {
      text: `${UI_ACTION_TRIGGER_PREFIX}Sent`,
      ghostAgent: ghostEnvelope(),
    }, '2026-01-01T00:00:01.000Z');
    const answer = message('ghost-answer', 'assistant', 'Follow-up complete', '2026-01-01T00:00:02.000Z');
    const answerWithMeta = {
      ...answer,
      agentMeta: { replyToClientId: 'ghost-continue', turnCompleted: true, assistantPhase: 'final_answer' },
    } as Message;
    const items = renderItems([owner, ghost, answerWithMeta]);
    expect(projectAnswersOnly(items, false).map((item) => item.type === 'message' && item.message.clientId))
      .toEqual(['owner-question', 'ghost-answer']);
    expect(projectDensityStandard(items, false).map((item) => item.type === 'message' && item.message.clientId))
      .toEqual(['owner-question', 'ghost-answer']);
  });
});
