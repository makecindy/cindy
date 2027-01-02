import { describe, expect, it } from 'vitest';
import { groupTeammateProcess } from '../workRunGrouping';
import {
  createSilentTurnGate,
  foldSilentTurns,
  isFoldableSilentReply,
  isInternalTurnOrigin,
  reuseSilentTurnTopics,
  silentReplyPreview,
  silentTurnTimeGroupRows,
  unfoldSilentTurnContents,
  type SilentTurnFold,
  type SilentTurnRow,
} from '../silentTurnFold';

type Row = { key: string; row: SilentTurnRow; hidden?: boolean; plain?: true; fold?: SilentTurnFold<Row> };

function row(key: string, value: SilentTurnRow, hidden = false): Row {
  return { key, row: value, hidden };
}
const letter = (id: string, silenced = true) => row(id, { kind: 'trigger', turnId: id, silenced });
const work = (key: string, running = false) => row(key, { kind: 'process', running });
const reply = (key: string, text = 'Filed it.', completed = true) => row(key, { kind: 'reply', text, completed, tasks: [] });
const task = (sessionId: string, created = false) => ({ sessionId, created });
const handoff = (key: string, ...tasks: ReturnType<typeof task>[]) => row(key, { kind: 'handoff', tasks });
const ask = (id: string, topicSessionId?: string, silenced = true, batchId?: string) =>
  row(id, { kind: 'prompt', turnId: id, silenced, ...(topicSessionId ? { topicSessionId } : {}), ...(batchId ? { batchId } : {}) });
const entry = (key: string, topicSessionId?: string, opened: 'by-companion' | 'later' = 'by-companion', tasks = [] as ReturnType<typeof task>[]) =>
  row(key, { kind: 'topicEntry', opened, tasks, ...(topicSessionId ? { topicSessionId } : {}) });
const user = (key: string) => row(key, { kind: 'boundary' });
const card = (key: string) => row(key, { kind: 'visible' });

const fold = (rows: readonly Row[], keepOpen?: (turnId: string) => boolean) => foldSilentTurns(rows, {
  describe: item => item.row,
  withoutTasks: item => ({ ...item, plain: true as const }),
  startsHiddenTurn: item => item.hidden === true,
  keepOpen,
  create: (value): Row => ({ key: value.key, row: { kind: 'visible' }, fold: value }),
});
const keys = (rows: readonly Row[]) => rows.map(item => item.fold
  ? `[${item.fold.items.map(child => child.key).join(' ')}]` : item.plain ? `${item.key}-plain` : item.key);

describe('foldSilentTurns', () => {
  it('merges adjacent silenced turns into one row and keeps every original item in order', () => {
    const items = [
      user('ask'), work('w0'), reply('answer'),
      letter('l1'), work('w1'), reply('r1', 'First note.'), handoff('h1'),
      letter('l2'), work('w2'), reply('r2', '**Second** note.\nMore detail.'),
      user('next'), reply('answer2'),
    ];
    const result = fold(items);
    expect(keys(result)).toEqual(['ask', 'w0', 'answer', '[l1 w1 r1 h1 l2 w2 r2]', 'next', 'answer2']);
    expect(result.flatMap(item => item.fold?.items ?? [item])).toEqual(items);
    expect(result[3]!.fold).toMatchObject({ key: 'silent-turns-l1', turnIds: ['l1', 'l2'], preview: 'Second note.' });
  });

  it('folds silenced turns that never wrote a closing line', () => {
    const result = fold([letter('l1'), work('w1'), handoff('h1')]);
    expect(keys(result)).toEqual(['[l1 w1 h1]']);
    expect(result[0]!.fold!.preview).toBe('');
  });

  it.each([
    ['an unmarked turn', [letter('l', false), work('w'), reply('r')]],
    ['a turn started by the user', [user('l'), work('w'), reply('r')]],
    ['a turn that still runs', [letter('l'), work('w', true)]],
    ['a turn with a question, error, file or unknown card', [letter('l'), work('w'), card('c'), reply('r')]],
    ['a second completed answer without its own trigger', [letter('l'), work('w'), reply('r'), work('w2'), reply('r2')]],
    ['a rich answer', [letter('l'), reply('r', '```cindy-ui\n{"version":1}\n```')]],
    ['an image in the closing text', [letter('l'), reply('r', 'Done ![shot](cindy-media://a.png)')]],
  ])('leaves %s untouched', (_name, items) => {
    expect(fold(items)).toEqual(items);
  });

  it('keeps a turn behind a hidden trigger out of the silenced turn before it', () => {
    const items = [letter('l1'), work('w1'), reply('r1'), row('w2', { kind: 'process', running: false }, true), reply('r2')];
    expect(keys(fold(items))).toEqual(['[l1 w1 r1]', 'w2', 'r2']);
  });

  it('splits the row around a turn that has to stay visible', () => {
    const items = [letter('l1'), reply('r1'), letter('l2'), card('c2'), letter('l3'), reply('r3')];
    expect(keys(fold(items))).toEqual(['[l1 r1]', 'l2', 'c2', '[l3 r3]']);
  });

  it('leaves a turn open while the caller holds it, then folds it with its neighbours', () => {
    const items = [letter('l1'), reply('r1'), letter('l2'), reply('r2')];
    expect(keys(fold(items, id => id === 'l2'))).toEqual(['[l1 r1]', 'l2', 'r2']);
    expect(keys(fold(items))).toEqual(['[l1 r1 l2 r2]']);
  });

  it('shows the turn again when a late error arrives', () => {
    const items = [letter('l1'), work('w1'), reply('r1')];
    expect(keys(fold(items))).toEqual(['[l1 w1 r1]']);
    expect(keys(fold([...items, card('late-error')]))).toEqual(['l1', 'w1', 'r1', 'late-error']);
  });
});

describe('a turn the user started and the companion answered in a topic', () => {
  it('keeps the user message with its topic entry and folds only what follows', () => {
    const items = [ask('u', 'topic'), work('w'), handoff('h', task('topic', true)), letter('l'), reply('r')];
    expect(keys(fold(items))).toEqual(['u', '[w h l r]']);
  });

  it('keeps the entry the companion posted, without its duplicate task card', () => {
    expect(keys(fold([ask('u'), work('w'), entry('e', 'topic', 'by-companion', [task('topic')]), work('w2')])))
      .toEqual(['u', '[w w2]', 'e-plain']);
  });

  it('folds after two messages sent together, whichever one holds the topic', () => {
    const sent = (first?: string, second?: string) => fold([ask('u1', first, true, 'u1'), ask('u2', second, true, 'u1'), work('w'), handoff('h', task('topic'))]);
    expect(keys(sent('topic'))).toEqual(['u1', 'u2', '[w h]']);
    expect(keys(sent(undefined, 'topic'))).toEqual(['u1', 'u2', '[w h]']);
  });

  it.each<[string, Row[]]>([
    ['the turn was not silenced', [ask('u', 'topic', false), work('w'), handoff('h', task('topic'))]],
    ['the companion also answered here', [ask('u', 'topic'), work('w'), handoff('h', task('topic')), reply('r')]],
    ['nothing was handed off', [ask('u', 'topic'), work('w')]],
    ['the topic entry is not on screen', [ask('u'), work('w'), handoff('h', task('topic'))]],
    ['the topic entry is not known yet', [ask('u'), entry('e'), handoff('h', task('topic'))]],
    ['the topic belongs to an earlier message', [ask('u0', 'topic'), reply('r0'), ask('u'), work('w'), handoff('h', task('topic'))]],
    ['the topic belongs to a separate message right before it', [ask('u0', 'topic'), ask('u'), work('w'), handoff('h', task('topic'))]],
    ['a task was handed off as well', [ask('u', 'topic'), handoff('h', task('topic'), task('other'))]],
    ['the user opened the topic on an answer', [ask('u', 'topic'), entry('e', 'topic2', 'later'), handoff('h', task('topic'))]],
    ['something failed', [ask('u', 'topic'), work('w'), handoff('h', task('topic')), card('error')]],
    ['it still runs', [ask('u', 'topic'), work('w', true), handoff('h', task('topic'))]],
  ])('changes nothing when %s', (_name, items) => {
    expect(fold(items)).toEqual(items);
  });
});

describe('entries inside a silenced background turn', () => {
  it('keeps every topic entry on screen and folds the rest behind it', () => {
    const items = [letter('l1'), reply('r1'), letter('l2'), work('w2'), entry('e2', 'topic', 'later'), letter('l3'), reply('r3')];
    expect(keys(fold(items))).toEqual(['[l1 r1 l2 w2]', 'e2-plain', '[l3 r3]']);
    expect(unfoldSilentTurnContents(fold(items), item => item.fold?.turns ?? null)).toEqual(items);
  });

  it('keeps time stamps where the messages were sent, even when an entry sits inside the turn', () => {
    const items = [letter('l'), work('w'), entry('e', 'topic'), work('w2'), user('next')];
    const shown = fold(items);
    expect(keys(shown)).toEqual(['[l w w2]', 'e-plain', 'next']);
    const groups = (stamps: [string, number][]) => [...silentTurnTimeGroupRows(shown, new Map(stamps),
      item => item.fold?.turns ?? null, () => '2026-12-01T09:20:00.000Z')];
    expect(groups([['l', 1], ['e', 2]])).toEqual([['e', 2], ['silent-turns-l', 1]]);
    expect(groups([['w2', 3]])).toEqual([['w2', 3], ['next', Date.parse('2026-12-01T09:20:00.000Z')]]);
  });

  it('shows the turn when it started a new task, but not when it only passed a message on', () => {
    const started = [letter('l'), work('w'), handoff('h', task('new', true))];
    expect(fold(started)).toEqual(started);
    expect(keys(fold([letter('l'), work('w'), handoff('h', task('existing'))]))).toEqual(['[l w h]']);
  });
});

it('reuses the known topics until a message gains or loses one', () => {
  const known = new Map([['u', { sessionId: 'topic', replyCount: 1 }]]);
  expect(reuseSilentTurnTopics(known, new Map([['u', { sessionId: 'topic', replyCount: 2 }]]))).toBe(known);
  expect(reuseSilentTurnTopics(known, new Map([['u', { sessionId: 'other', replyCount: 2 }]]))).not.toBe(known);
  expect(reuseSilentTurnTopics(known, undefined).size).toBe(0);
});

it('accepts only teammate and worker origins as internal triggers', () => {
  expect(isInternalTurnOrigin({ kind: 'session', senderSessionId: 's' })).toBe(true);
  expect(isInternalTurnOrigin({ kind: 'orca' })).toBe(true);
  expect(isInternalTurnOrigin({ kind: 'scheduler', scheduleId: 's' })).toBe(false);
  expect(isInternalTurnOrigin({ kind: 'session', groupRequest: { roomId: 'r' } })).toBe(false);
  expect(isInternalTurnOrigin(undefined)).toBe(false);
});

it('treats plain prose as foldable', () => {
  expect(isFoldableSilentReply('Passed along, nothing needed from you.')).toBe(true);
});

it.each([
  ['See [notes](report) and ![]()', false],
  ['![draft] then ![final\nchart](plot.png)', false],
  ['<IMG alt="chart">', false],
  ['<imgPreview> and [notes](report)', true],
  ['![draft] and ![chart](pending', true],
])('checks image visibility in %j', (text, foldable) => {
  expect(isFoldableSilentReply(text)).toBe(foldable);
});

it('keeps long unfinished annotations intact in a folded reply', () => {
  const text = 'Review ' + '![draft '.repeat(10_000);
  expect(fold([letter('l'), reply('r', text)])[0]!.fold?.preview).toBe(text.trimEnd());
});

it.each([
  ['## Result\nAll filed.', 'Result'],
  ['\n- [x] **Sent** to `design`', 'Sent to design'],
  ['See [the report](https://example.com/a_b) first.', 'See the report first.'],
  ['[draft] [**one**](a)[two]() and [](empty)', '[draft] onetwo and [](empty)'],
  ['[outer [label](file) [pending](url', 'outer [label [pending](url'],
  ['---\n> Nothing to do', 'Nothing to do'],
  ['   ', ''],
])('previews %j as one plain line', (text, expected) => {
  expect(silentReplyPreview(text)).toBe(expected);
});

describe('createSilentTurnGate', () => {
  it('folds turns that were never on screen and holds the ones that were until released', () => {
    const gate = createSilentTurnGate();
    expect(gate.keepOpen('old')).toBe(false);
    gate.noteShown(['live', 'away']);
    expect(gate.keepOpen('live')).toBe(true);
    gate.release(['live'], true);
    gate.release(['away', 'old'], false);
    expect([gate.keepOpen('live'), gate.keepOpen('away')]).toEqual([false, false]);
    expect([gate.isEntering('live'), gate.isEntering('away'), gate.isEntering('old')]).toEqual([true, false, false]);
  });
});

it('reports the first visible row of a turn behind a hidden trigger', () => {
  type Item = { key: string; kind: 'work' | 'reply' | 'hidden' };
  const starts: string[] = [];
  const rows: Item[] = [{ key: 'r1', kind: 'reply' }, { key: 'h', kind: 'hidden' }, { key: 'w', kind: 'work' }, { key: 'r2', kind: 'reply' }];
  const grouped = groupTeammateProcess(rows, {
    isProgress: item => item.kind === 'work',
    isRecovery: () => false,
    children: () => undefined,
    start: () => null,
    end: () => null,
    streaming: () => false,
    isHiddenBoundary: item => item.kind === 'hidden',
    onHiddenTurnStart: first => starts.push(first.key),
    create: (_children, key): Item => ({ key, kind: 'work' }),
  });
  expect(grouped.map(item => item.key)).toEqual(['r1', 'work-journal-h', 'r2']);
  expect(starts).toEqual(['work-journal-h']);
});
