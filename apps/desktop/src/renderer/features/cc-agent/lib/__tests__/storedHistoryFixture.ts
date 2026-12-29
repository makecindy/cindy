import { vi } from 'vitest';
import { HistoryViewController, mapHistoryViewMessages, type HistoryViewAfterOptions, type HistoryWorkReference } from '@cindy/maker-shared/message-window';
import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import { createHistoryViewReader } from '../../../../../main/localDb/ipc/historyViewReader';
import { mapServerMessages, type HistoryChatMessage } from '@/lib/makerChatStore';
import type { Message } from '@/lib/ccAgent.types';

export function storedSubagentHistory(sessionId: string, longDetails = false) {
  const rows: Message[] = [];
  const add = (role: Message['role'], content: unknown, agentMeta: Message['agentMeta'] = null, toolUseId: string | null = null) => {
    const rowid = rows.length + 1;
    const row: Message = { sessionId, id: `stored-${rowid}`, clientId: `client-${rowid}`,
      rowid, createdAt: new Date(rowid).toISOString(), role, content, agentMeta, toolUseId };
    rows.push(row);
    return row;
  };
  const root = 'toolu_root_agent';
  const nested = 'toolu_nested_agent';
  add('user', 'Launch an agent');
  add('tool_use', { toolName: 'Agent', input: { description: 'Inspect history' } }, null, root);
  add('tool_use', { toolName: 'Agent', input: { description: 'Read the transcript' } }, { parentUuid: root }, nested);
  const notes = add('assistant', longDetails ? 'a'.repeat(170 * 1024) : 'Earlier notes', { parentUuid: nested });
  add('assistant', longDetails ? 'b'.repeat(170 * 1024) : 'More notes', { parentUuid: nested });
  const user = add('user', 'A question inside the nested agent', { parentUuid: nested });
  const assistant = add('assistant', 'The nested agent answer', { parentUuid: nested });
  add('tool_result', 'Nested agent completed', { parentUuid: root }, nested);
  add('tool_result', 'Root agent completed', null, root);
  add('assistant', 'Completed the work', { turnCompleted: true });
  add('user', 'Review the next steps');
  const askUser = add('ask_user', { requestId: 'target-question', status: 'answered', question: 'Choose a target', answers: { target: 'prod' } });
  const planReview = add('plan_review', { requestId: 'next-plan', status: 'approved', plan: 'Review this plan' });
  add('assistant', 'Moving on', { turnCompleted: true });
  const syntheticTrigger = add('user', `${UI_ACTION_TRIGGER_PREFIX} Apply the reviewed plan`);
  const privateReply = add('assistant', 'Private bot reply', { turnCompleted: true, botPrivateReply: true });
  for (let turn = 0; turn < 40; turn++) {
    add('user', `Question ${turn}`);
    add('assistant', `Answer ${turn}`, { turnCompleted: true });
  }
  return { rows, user, assistant, root, notes, askUser, planReview, syntheticTrigger, privateReply };
}

export async function storedHistoryFixture(sessionId: string, rows: Message[], forwardError?: Error) {
  const list = async (_session: string, { limit, before, after }: { limit: number; before?: string; after?: string }) => (after
    ? rows.slice(rows.findIndex(row => row.id === after) + 1).slice(0, limit)
    : rows.slice(0, before ? rows.findIndex(row => row.id === before) : rows.length).slice(-limit)).reverse();
  const anchor = (row: Message | undefined) => {
    if (!row) throw new Error('[NOT_FOUND] History range changed');
    return row;
  };
  const reader = createHistoryViewReader({ list, outline: list, running: () => false,
    anchor: async (_session, id) => anchor(rows.find(row => row.id === id)),
    anchorByClientId: async (_session, clientId) => anchor(rows.find(row => row.clientId === clientId)),
    hydrate: async (_session, ids) => rows.filter(row => ids.includes(row.id)),
  });
  const mapRows = (stored: Message[]): HistoryChatMessage[] => mapServerMessages(stored).map(row => ({
    ...row, id: row.id ?? row.clientId, createdAt: row.createdAt ?? '',
  }));
  const page = vi.fn(async (before?: string) => {
    const result = await reader.page(sessionId, before, true);
    return { ...result, items: mapHistoryViewMessages(result.items, mapRows) };
  });
  const pageAfter = vi.fn(async (opts: HistoryViewAfterOptions) => {
    if (forwardError) throw forwardError;
    const result = await reader.pageAfter(sessionId, opts);
    return { ...result, items: mapHistoryViewMessages(result.items, mapRows) };
  });
  const details = vi.fn(async (ref: HistoryWorkReference, after?: string) => {
    const result = await reader.details(sessionId, ref, after);
    return { ...result, messages: mapRows(result.messages) };
  });
  const around = async (session: string, clientId: string, opts?: { radius?: number }) => {
    const index = rows.findIndex(row => row.sessionId === session && row.clientId === clientId);
    const radius = opts?.radius ?? 0;
    return index < 0 ? [] : rows.slice(Math.max(0, index - radius), index + radius + 1);
  };
  const tail = new HistoryViewController({ page, pageAfter, details, expanded: async () => {} });
  await tail.refresh();
  return { tail, page, pageAfter, details, around };
}
