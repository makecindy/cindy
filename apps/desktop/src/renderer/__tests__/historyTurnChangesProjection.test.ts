import { describe, expect, it } from 'vitest';
import { HistoryViewController } from '@cindy/maker-shared/message-window';
import {
  CONTINUE_AFTER_APP_EXIT_PROMPT,
  UI_ACTION_TRIGGER_PREFIX,
} from '@cindy/maker-shared/synthetic-trigger';
import {
  buildMessageStreamRenderProjection,
  buildRenderItems,
} from '../components/chat/MessageStream';
import {
  mapServerMessages,
  type ChatMessage,
  type HistoryChatMessage,
} from '../lib/makerChatStore';
import type { TurnChangeSetSummary } from '../../shared/turnChangeSet';

const changeSet: TurnChangeSetSummary = {
  id: 'changes-1', sessionId: 'session-1', anchorClientId: 'user-1', provider: 'codex',
  providerTurnId: 'turn-1', cwd: 'C:/fixture', state: 'complete', workspaceState: 'applied',
  isReversible: true, incompleteReasons: [], createdAt: 1, completedAt: 2,
  files: Array.from({ length: 5 }, (_, i) => ({ id: `file-${i}`, path: `note-${i}.txt`,
    oldPath: null, status: 'modified' as const, additions: 1, deletions: 1 })),
  fileCount: 5, additions: 5, deletions: 5,
};
async function render(rows: ChatMessage[], streaming = false) {
  const messages: HistoryChatMessage[] = rows.map((row, index) => ({
    ...row, id: row.clientId, createdAt: new Date(index * 1000).toISOString(),
  }));
  const view = new HistoryViewController<HistoryChatMessage>({
    page: async () => ({ version: 1, items: [{ type: 'messages', key: 'page', messages }],
      hasMore: false, nextCursor: null }),
    details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
    expanded: async () => undefined,
  });
  try {
    await view.refresh();
    return buildMessageStreamRenderProjection({
      historyView: view, historySnapshot: view.getSnapshot(), historyLiveMessages: [],
      isSessionStreaming: streaming, generatedFilesItemCache: new Map(),
      renderOptions: { workingDir: 'C:/fixture', turnChangeSets: [changeSet] },
      buildRaw: () => { throw new Error('Ready history must not build raw messages'); },
    }).items;
  } finally {
    view.setActive(false);
  }
}
describe('history-view changed files cards', () => {
  it('keeps the completed five-file card before the next streaming turn', async () => {
    const rows: ChatMessage[] = [
      { clientId: 'user-1', role: 'user', content: 'Edit five files' },
      { clientId: 'answer-1', role: 'assistant', content: 'Done' },
      { clientId: 'user-2', role: 'user', content: 'Continue' },
      { clientId: 'answer-2', role: 'assistant', content: 'Streaming', isStreaming: true },
    ];
    const items = await render(rows, true);
    const cards = items.filter(item => item.type === 'turn_changes');
    expect(cards).toHaveLength(1);
    expect(cards[0].changeSet.files).toHaveLength(5);
    expect(items.map(item => item.key)).toEqual([
      'msg-user-1', 'msg-answer-1', 'turnchanges-changes-1', 'msg-user-2', 'msg-answer-2',
    ]);
    expect((await render(rows.slice(0, 2))).filter(item => item.type === 'turn_changes')).toHaveLength(1);
  });
  it('keeps the review card after the reviewed turn and its changed-files card', async () => {
    const rows: ChatMessage[] = [
      { clientId: 'user-1', role: 'user', content: 'Edit five files' },
      { clientId: 'answer-1', role: 'assistant', content: 'Done' },
      { clientId: 'review:run-1', role: 'assistant', content: 'P1 finding', systemCardType: 'review' },
    ];
    expect((await render(rows)).map(item => item.key)).toEqual([
      'msg-user-1', 'msg-answer-1', 'turnchanges-changes-1', 'msg-review:run-1',
    ]);
  });
  it('does not pull a changed-files card from a turn outside the loaded history', async () => {
    expect((await render([{ clientId: 'user-2', role: 'user', content: 'Another page' }]))
      .filter(item => item.type === 'turn_changes')).toEqual([]);
  });

  const wakeChangeSet: TurnChangeSetSummary = {
    ...changeSet,
    id: 'changes-wake',
    anchorClientId: 'wake-1',
    providerTurnId: 'turn-wake',
    createdAt: 3,
    completedAt: 4,
  };

  async function renderBoth(
    rows: ChatMessage[],
    turnChangeSets: readonly TurnChangeSetSummary[] = [changeSet],
  ) {
    const live = buildRenderItems(rows, undefined, undefined, {
      workingDir: 'C:/fixture',
      turnChangeSets,
    }).items.map(item => item.key);
    const messages: HistoryChatMessage[] = rows.map((row, index) => ({
      ...row,
      id: row.clientId,
      createdAt: new Date(index * 1000).toISOString(),
    }));
    const view = new HistoryViewController<HistoryChatMessage>({
      page: async () => ({
        version: 1,
        items: [{ type: 'messages', key: 'page', messages }],
        hasMore: false,
        nextCursor: null,
      }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    try {
      await view.refresh();
      const history = buildMessageStreamRenderProjection({
        historyView: view,
        historySnapshot: view.getSnapshot(),
        historyLiveMessages: [],
        isSessionStreaming: false,
        generatedFilesItemCache: new Map(),
        renderOptions: { workingDir: 'C:/fixture', turnChangeSets },
        buildRaw: () => { throw new Error('Ready history must not build raw messages'); },
      }).items.map(item => item.key);
      return { live, history };
    } finally {
      view.setActive(false);
    }
  }

  it('flushes previous turn changes before an independent hidden background wake turn', async () => {
    const rows: ChatMessage[] = [
      { clientId: 'user-1', role: 'user', content: 'Edit five files' },
      { clientId: 'answer-1', role: 'assistant', content: 'Done' },
      { clientId: 'wake-1', role: 'user', content: '', isSyntheticTrigger: true, delivery: 'turn' },
      { clientId: 'answer-2', role: 'assistant', content: 'Background task finished' },
    ];
    const { live, history } = await renderBoth(rows);
    expect(live).toEqual([
      'msg-user-1', 'msg-answer-1', 'turnchanges-changes-1', 'msg-wake-1', 'msg-answer-2',
    ]);
    expect(history).toEqual(live);
  });

  it('keeps previous turn changes after its own reply across consecutive background wakes', async () => {
    const spaced: ChatMessage[] = [
      { clientId: 'user-1', role: 'user', content: 'Edit five files' },
      { clientId: 'answer-1', role: 'assistant', content: 'Done' },
      { clientId: 'wake-1', role: 'user', content: '', isSyntheticTrigger: true },
      { clientId: 'answer-2', role: 'assistant', content: 'Wake 1 reply' },
      { clientId: 'wake-2', role: 'user', content: '', isSyntheticTrigger: true },
      { clientId: 'answer-3', role: 'assistant', content: 'Wake 2 reply' },
    ];
    const spacedOut = await renderBoth(spaced);
    expect(spacedOut.live).toEqual([
      'msg-user-1', 'msg-answer-1', 'turnchanges-changes-1',
      'msg-wake-1', 'msg-answer-2', 'msg-wake-2', 'msg-answer-3',
    ]);
    expect(spacedOut.history).toEqual(spacedOut.live);

    const adjacent: ChatMessage[] = [
      { clientId: 'user-1', role: 'user', content: 'Edit five files' },
      { clientId: 'answer-1', role: 'assistant', content: 'Done' },
      { clientId: 'wake-1', role: 'user', content: '', isSyntheticTrigger: true },
      { clientId: 'wake-2', role: 'user', content: '', isSyntheticTrigger: true },
      { clientId: 'answer-3', role: 'assistant', content: 'Combined wake reply' },
    ];
    const adjacentOut = await renderBoth(adjacent);
    expect(adjacentOut.live).toEqual([
      'msg-user-1', 'msg-answer-1', 'turnchanges-changes-1',
      'msg-wake-1', 'msg-wake-2', 'msg-answer-3',
    ]);
    expect(adjacentOut.history).toEqual(adjacentOut.live);
  });

  it('renders a background wake turn own changed-files card after its own reply', async () => {
    const rows: ChatMessage[] = [
      { clientId: 'user-1', role: 'user', content: 'Edit five files' },
      { clientId: 'answer-1', role: 'assistant', content: 'Done' },
      { clientId: 'wake-1', role: 'user', content: '', isSyntheticTrigger: true },
      { clientId: 'answer-2', role: 'assistant', content: 'Edited more files on wake' },
    ];
    const { live, history } = await renderBoth(rows, [changeSet, wakeChangeSet]);
    expect(live).toEqual([
      'msg-user-1', 'msg-answer-1', 'turnchanges-changes-1',
      'msg-wake-1', 'msg-answer-2', 'turnchanges-changes-wake',
    ]);
    expect(history).toEqual(live);
  });

  it('flushes previous turn changes before a visible input-handoff completion card', async () => {
    const rows: ChatMessage[] = [
      { clientId: 'user-1', role: 'user', content: 'Edit five files' },
      { clientId: 'answer-1', role: 'assistant', content: 'Done' },
      {
        clientId: 'handoff-1',
        role: 'user',
        content: '',
        isSyntheticTrigger: true,
        systemCardType: 'input-handoff',
      },
      { clientId: 'answer-2', role: 'assistant', content: 'Resumed after handoff' },
    ];
    const { live, history } = await renderBoth(rows);
    expect(live).toEqual([
      'msg-user-1', 'msg-answer-1', 'turnchanges-changes-1', 'msg-handoff-1', 'msg-answer-2',
    ]);
    expect(history).toEqual(live);
  });

  it('does not split turn changes on continuation prompts, auto-resume cards, or steered wakes', async () => {
    const continuationRows: ChatMessage[] = [
      { clientId: 'user-1', role: 'user', content: 'Edit five files' },
      { clientId: 'answer-1', role: 'assistant', content: 'Partial' },
      { clientId: 'cont-1', role: 'user', content: '', isSyntheticTrigger: true, isContinuationTrigger: true },
      { clientId: 'answer-2', role: 'assistant', content: 'Continued and finished' },
    ];
    const contOut = await renderBoth(continuationRows);
    expect(contOut.live).toEqual([
      'msg-user-1', 'msg-answer-1', 'msg-cont-1', 'msg-answer-2', 'turnchanges-changes-1',
    ]);
    expect(contOut.history).toEqual([
      'msg-user-1', 'work-summary-answer-1', 'msg-cont-1', 'msg-answer-2', 'turnchanges-changes-1',
    ]);

    const autoResumeRows: ChatMessage[] = [
      { clientId: 'user-1', role: 'user', content: 'Edit five files' },
      { clientId: 'answer-1', role: 'assistant', content: 'Partial' },
      { clientId: 'resume-1', role: 'user', content: '', isSyntheticTrigger: true, systemCardType: 'auto-resume' },
      { clientId: 'answer-2', role: 'assistant', content: 'Resumed and finished' },
    ];
    const resumeOut = await renderBoth(autoResumeRows);
    expect(resumeOut.live).toEqual([
      'msg-user-1', 'msg-answer-1', 'msg-resume-1', 'msg-answer-2', 'turnchanges-changes-1',
    ]);
    expect(resumeOut.history).toEqual([
      'msg-user-1', 'work-summary-answer-1', 'msg-resume-1', 'msg-answer-2', 'turnchanges-changes-1',
    ]);

    const mapped = mapServerMessages([
      { id: '1', sessionId: 'session-1', clientId: 'user-1', role: 'user', content: 'Edit five files', createdAt: 1000 },
      { id: '2', sessionId: 'session-1', clientId: 'answer-1', role: 'assistant', content: 'Mid-turn', createdAt: 2000 },
      {
        id: '3',
        sessionId: 'session-1',
        clientId: 'wake-steer',
        role: 'user',
        content: `${UI_ACTION_TRIGGER_PREFIX} background task finished`,
        createdAt: 3000,
        agentMeta: { delivery: 'steer' },
      },
      { id: '4', sessionId: 'session-1', clientId: 'answer-2', role: 'assistant', content: 'Still same turn', createdAt: 4000 },
    ] as never);
    expect(mapped.find(row => row.clientId === 'wake-steer')?.delivery).toBe('steer');
    const steerOut = await renderBoth(mapped);
    expect(steerOut.live).toEqual([
      'msg-user-1', 'msg-answer-1', 'msg-wake-steer', 'msg-answer-2', 'turnchanges-changes-1',
    ]);
    expect(steerOut.history).toEqual([
      'msg-user-1', 'work-summary-answer-1', 'msg-wake-steer', 'msg-answer-2', 'turnchanges-changes-1',
    ]);

    const mappedContinuation = mapServerMessages([
      { id: '1', sessionId: 'session-1', clientId: 'user-1', role: 'user', content: 'Edit five files', createdAt: 1000 },
      { id: '2', sessionId: 'session-1', clientId: 'answer-1', role: 'assistant', content: 'Interrupted', createdAt: 2000 },
      {
        id: '3',
        sessionId: 'session-1',
        clientId: 'cont-raw',
        role: 'user',
        content: CONTINUE_AFTER_APP_EXIT_PROMPT,
        createdAt: 3000,
      },
      { id: '4', sessionId: 'session-1', clientId: 'answer-2', role: 'assistant', content: 'Recovered', createdAt: 4000 },
    ] as never);
    const mappedContOut = await renderBoth(mappedContinuation);
    expect(mappedContOut.live).toEqual([
      'msg-user-1', 'msg-answer-1', 'msg-cont-raw', 'msg-answer-2', 'turnchanges-changes-1',
    ]);
    expect(mappedContOut.history).toEqual([
      'msg-user-1', 'work-summary-answer-1', 'msg-cont-raw', 'msg-answer-2', 'turnchanges-changes-1',
    ]);
  });
});
