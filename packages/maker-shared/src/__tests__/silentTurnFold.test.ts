import { describe, expect, it } from 'vitest';
import { groupTeammateProcess } from '../workRunGrouping';
import {
  createSilentTurnGate,
  foldSilentTurns,
  isFoldableSilentReply,
  isInternalTurnOrigin,
  silentReplyPreview,
  type SilentTurnFold,
  type SilentTurnRow,
} from '../silentTurnFold';

type Row = { key: string; row: SilentTurnRow; hidden?: boolean; fold?: SilentTurnFold<Row> };

function row(key: string, value: SilentTurnRow, hidden = false): Row {
  return { key, row: value, hidden };
}
const letter = (id: string, silenced = true) => row(id, { kind: 'trigger', turnId: id, silenced });
const work = (key: string, running = false) => row(key, { kind: 'process', running });
const reply = (key: string, text = 'Filed it.', completed = true) => row(key, { kind: 'reply', text, completed });
const handoff = (key: string) => row(key, { kind: 'handoff' });
const user = (key: string) => row(key, { kind: 'boundary' });
const card = (key: string) => row(key, { kind: 'visible' });

const fold = (rows: readonly Row[], keepOpen?: (turnId: string) => boolean) => foldSilentTurns(rows, {
  describe: item => item.row,
  startsHiddenTurn: item => item.hidden === true,
  keepOpen,
  create: (value): Row => ({ key: value.key, row: { kind: 'visible' }, fold: value }),
});
const keys = (rows: readonly Row[]) => rows.map(item => item.fold
  ? `[${item.fold.items.map(child => child.key).join(' ')}]` : item.key);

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
  ['## Result\nAll filed.', 'Result'],
  ['\n- [x] **Sent** to `design`', 'Sent to design'],
  ['See [the report](https://example.com/a_b) first.', 'See the report first.'],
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
