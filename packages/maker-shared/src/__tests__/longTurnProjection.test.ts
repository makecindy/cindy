import { describe, expect, it } from 'vitest';
import { placeBotTaskCardsAfterIntroduction } from '../botCollaboration.js';
import { projectBotGroupProcess, type BotGroupProcessMessage } from '../botGroupChat.js';
import { HistoryViewHandoff } from '../historyViewHandoff.js';
import { placeAnsweredAsyncQuestionsAtReplies } from '../interaction.js';
import { foldSilentTurns, type SilentTurnRow } from '../silentTurnFold.js';
import { mergeWorkPhaseSummaries, projectWorkActivities, summarizeWorkPhase } from '../workActivityProjection.js';
import { groupTeammateProcess, groupWorkRuns } from '../workRunGrouping.js';

const ROW_COUNT = 150_000;
const rows = <T>(create: (index: number) => T): T[] => Array.from({ length: ROW_COUNT }, (_, index) => create(index));

describe('projections of more rows than a call can take as arguments', () => {
  it.each([true, false])('groups a turn whose rows all stay visible (streaming: %s)', (streaming) => {
    const items = rows((index) => ({ key: `row-${index}` }));
    const grouped = groupWorkRuns<{ key: string }, never>(items, streaming, {
      isUserBoundary: () => false,
      isAnswer: () => false,
      isSealedAnswer: () => false,
      isCompactBoundary: () => false,
      isActivity: (_item): _item is never => false,
      isArchivable: (_item): _item is never => false,
      startTimestamp: () => null,
      endTimestamp: () => null,
      boundaryTimestamp: () => null,
      userBoundaryEnd: () => null,
      createGroup: () => ({ key: 'group' }),
      createCompletedGroup: () => ({ key: 'completed' }),
    });
    expect(grouped).toEqual(items);
  });

  it('spans a companion process from its first to its last row', () => {
    const items = rows((index) => ({ key: `row-${index}`, at: index }));
    const created: Array<[number, number | null, number | null]> = [];
    groupTeammateProcess(items, {
      isProgress: () => true,
      isRecovery: () => false,
      children: () => undefined,
      start: (item) => item.at,
      end: (item) => item.at,
      streaming: () => false,
      create: (children, key, _streaming, start, end) => {
        created.push([children.length, start, end]);
        return { key, at: 0 };
      },
    });
    expect(created).toEqual([[ROW_COUNT, 0, ROW_COUNT - 1]]);
  });

  it('leaves an unfoldable turn intact', () => {
    const items = rows((index) => ({ key: `row-${index}`, row: { kind: 'process', running: false } as SilentTurnRow }));
    expect(foldSilentTurns(items, {
      describe: (item) => item.row,
      withoutTasks: (item) => item,
      create: (fold) => ({ key: fold.key, row: { kind: 'visible' } as SilentTurnRow }),
    })).toEqual(items);
  });

  it('folds a turn that handed off to every task', () => {
    const tasks = rows((index) => ({ sessionId: `task-${index}`, created: false }));
    const items: Array<{ key: string; row: SilentTurnRow }> = [
      { key: 'letter', row: { kind: 'trigger', turnId: 'letter', silenced: true } },
      { key: 'handoff', row: { kind: 'handoff', tasks } },
    ];
    const folded = foldSilentTurns(items, {
      describe: (item) => item.row,
      withoutTasks: (item) => item,
      create: (fold) => ({ key: fold.key, row: { kind: 'visible' } as SilentTurnRow, items: fold.items }),
    });
    expect(folded).toMatchObject([{ key: 'silent-turns-letter', items: [{ key: 'letter' }, { key: 'handoff' }] }]);
  });

  it('keeps a turn open when the last of its tasks was started there', () => {
    const tasks = rows((index) => ({ sessionId: `task-${index}`, created: index === ROW_COUNT - 1 }));
    const items: Array<{ key: string; row: SilentTurnRow }> = [
      { key: 'letter', row: { kind: 'trigger', turnId: 'letter', silenced: true } },
      { key: 'handoff', row: { kind: 'handoff', tasks } },
    ];
    expect(foldSilentTurns(items, {
      describe: (item) => item.row,
      withoutTasks: (item) => item,
      create: (fold) => ({ key: fold.key, row: { kind: 'visible' } as SilentTurnRow }),
    })).toEqual(items);
  });

  it('moves every optimistically answered question to the end', () => {
    const questions = rows((index) => `question-${index}`);
    expect(placeAnsweredAsyncQuestionsAtReplies([...questions, 'latest'], (row) =>
      row === 'latest' ? null : { kind: 'answered-ask', requestId: row, optimisticTail: true },
    )).toEqual(['latest', ...questions]);
  });

  it('moves every task card behind the introduction', () => {
    const cards = rows((index) => `card-${index}`);
    expect(placeBotTaskCardsAfterIntroduction([...cards, 'intro'], (message) =>
      message === 'intro' ? 'prose' : 'task')).toEqual(['intro', ...cards]);
  });

  it('merges phase summaries without dropping beats', () => {
    const { activities } = projectWorkActivities([{
      kind: 'tools',
      key: 'tools',
      toolCalls: rows((index) => ({ clientId: `tool-${index}`, content: '', toolName: 'Bash', toolInput: { command: 'pwd' } })),
    }], false);
    const summary = summarizeWorkPhase(activities);
    expect(mergeWorkPhaseSummaries([summary, summary]).beats).toHaveLength(ROW_COUNT * 2);
  });

  it('measures a group process across every row', () => {
    const start = Date.UTC(2026, 0, 1);
    const messages = rows((index): BotGroupProcessMessage => ({
      clientId: `note-${index}`,
      role: 'thinking',
      content: '',
      createdAt: new Date(start + index).toISOString(),
    }));
    expect(projectBotGroupProcess(messages, false)).toMatchObject({ startedAtMs: start, durationMs: ROW_COUNT - 1 });
  });

  it('hands off history whose expanded work holds every row', () => {
    const messages = rows((index) => ({
      id: String(index), clientId: `row-${index}`, role: 'tool_use', content: '', createdAt: '2026-01-01T00:00:00.000Z',
    }));
    const handoff = new HistoryViewHandoff<(typeof messages)[number]>(() => false);
    const snapshot = {
      ready: true, stale: false, hasMore: false, items: [], expanded: new Set(['work']),
      nextCursor: null, loading: false, error: null,
      details: new Map([['work', {
        messages, complete: true, loading: false, error: null, revision: 'v1', lastMessageId: messages.at(-1)!.id,
      }]]),
    };
    const liveCopy = { ...messages.at(-1)!, role: 'assistant' };
    const result = handoff.reconcile(snapshot, [liveCopy]);
    expect(result.pending.size).toBe(0);
    expect(result.messages).toHaveLength(ROW_COUNT);
    expect(result.messages[0]).toBe(messages[0]);
    expect(result.messages.at(-1)).toBe(messages.at(-1));
  });
});
