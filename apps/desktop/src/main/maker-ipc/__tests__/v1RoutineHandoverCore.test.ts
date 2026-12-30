import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn() }) }));

import { todoCheckRoutineId } from '../../bot-autonomy/todoCheckRoutine.js';
import { buddiesWithUnconvertedRoutines, createRoutineHandoverGate, mayHaveUnconvertedRoutines, v1RoutinesFile } from '../v1RoutineHandoverCore.js';

let root: string;
const ada = { id: 'ada', name: 'Ada' }, ben = { id: 'ben', name: 'Ben' };
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-routine-handover-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

async function save(content: string | Array<Record<string, unknown>>) {
  await fs.mkdir(path.dirname(v1RoutinesFile(root)), { recursive: true });
  await fs.writeFile(v1RoutinesFile(root), typeof content === 'string' ? content : JSON.stringify({ routines: content, runs: [], next: {} }));
}
async function receipt(id: string) {
  await fs.mkdir(path.join(root, 'bots', id), { recursive: true });
  await fs.writeFile(path.join(root, 'bots', id, 'v2-migration.json'), '{}');
}
function gate(buddies = [ada, ben], handingOver = true) {
  const retire = vi.fn(), tell = vi.fn(), notify = vi.fn();
  const watchers = new Set<() => void>();
  const state = { root, busy: false, window: true, notifications: true };
  const waiting = vi.fn(async () => buddiesWithUnconvertedRoutines(root, buddies));
  return { retire, tell, notify, watchers, state, waiting, ...createRoutineHandoverGate({
    handingOver: () => handingOver, busy: () => state.busy, ownerRoot: () => state.root, waiting, retire,
    show(names) { if (state.window) tell(names); return state.window; },
    notify(names) { if (state.notifications) notify(names); return state.notifications; },
    onShowable(watcher) { watchers.add(watcher); return () => { watchers.delete(watcher); }; } }) };
}

it('hands over at sign-in when only retired built-in routines remain', async () => {
  const empty = gate();
  await empty.signedIn();
  expect(empty.retire).toHaveBeenCalledOnce();
  await save([{ id: 'a', botId: 'ada', builtin: 'nightly-learning' }, { id: 'b', botId: 'ada', builtin: 'follow-up' },
    { id: todoCheckRoutineId('ada'), botId: 'ada' }]);
  expect(await mayHaveUnconvertedRoutines(root)).toBe(false);
  const retired = gate();
  await retired.signedIn();
  expect(retired.retire).toHaveBeenCalledOnce();
  expect(await retired.blocked()).toBe(false);
  expect(retired.waiting).not.toHaveBeenCalled();
});

it('waits for the upgrade, then hands over once every routine is converted', async () => {
  await save([{ id: 'own', botId: 'ada' }]);
  const run = gate();
  await run.signedIn();
  expect(run.retire).not.toHaveBeenCalled();
  expect(await run.blocked()).toBe(true);
  await save([]);
  run.state.busy = true;
  await run.upgraded();
  expect(run.retire).not.toHaveBeenCalled();
  run.state.busy = false;
  await run.upgraded();
  expect(run.retire).toHaveBeenCalledOnce();
  expect(run.tell).not.toHaveBeenCalled();
  expect(await run.blocked()).toBe(false);
});

it('stays on Desktop and names the buddies whose routines could not be converted', async () => {
  await save([{ id: 'own', botId: 'ada' }, { id: 'orphan', botId: 'deleted' }]);
  const run = gate();
  await run.upgraded();
  expect(run.retire).not.toHaveBeenCalled();
  expect(run.tell).toHaveBeenCalledExactlyOnceWith(['Ada']);
  const ordinary = gate([ada], false);
  await ordinary.upgraded();
  expect(ordinary.retire).not.toHaveBeenCalled();
  expect(ordinary.tell).not.toHaveBeenCalled();
});

it('does not let routines of deleted buddies hold up the handover', async () => {
  await save([{ id: 'orphan', botId: 'deleted' }]);
  const run = gate();
  await run.upgraded();
  expect(run.retire).toHaveBeenCalledOnce();
  expect(await run.blocked()).toBe(false);
});

it('treats a damaged routines file as waiting only for buddies that were never upgraded', async () => {
  await save('{"routines": [');
  await receipt('ada');
  const run = gate();
  await run.signedIn();
  expect(run.retire).not.toHaveBeenCalled();
  await run.upgraded();
  expect(run.tell).toHaveBeenCalledExactlyOnceWith(['Ben']);
  await receipt('ben');
  await run.upgraded();
  expect(run.retire).toHaveBeenCalledOnce();
});

it('holds the handover when buddies cannot be read and ignores a changed account', async () => {
  await save([{ id: 'own', botId: 'ada' }]);
  const failed = gate();
  failed.waiting.mockRejectedValue(new Error('database closed'));
  expect(await failed.blocked()).toBe(true);
  await failed.upgraded();
  expect(failed.retire).not.toHaveBeenCalled();
  expect(failed.tell).toHaveBeenCalledExactlyOnceWith([]);
  const changed = gate();
  changed.waiting.mockImplementation(async () => { changed.state.root = 'another-account'; return []; });
  await changed.upgraded();
  expect(changed.retire).not.toHaveBeenCalled();
  expect(changed.tell).not.toHaveBeenCalled();
});

it('tells the user once a window can show it when notifications are off, unless the account changed', async () => {
  await save([{ id: 'own', botId: 'ada' }]);
  const run = gate();
  Object.assign(run.state, { window: false, notifications: false });
  await run.upgraded();
  for (const watcher of run.watchers) watcher();
  expect(run.tell).not.toHaveBeenCalled();
  run.state.window = true;
  for (const watcher of run.watchers) watcher();
  expect(run.tell).toHaveBeenCalledExactlyOnceWith(['Ada']);
  expect(run.watchers.size).toBe(0);
  const changed = gate();
  Object.assign(changed.state, { window: false, notifications: false });
  await changed.upgraded();
  Object.assign(changed.state, { root: 'another-account', window: true });
  for (const watcher of changed.watchers) watcher();
  expect(changed.tell).not.toHaveBeenCalled();
  expect(changed.watchers.size).toBe(0);
  const notified = gate();
  notified.state.window = false;
  await notified.upgraded();
  expect(notified.notify).toHaveBeenCalledExactlyOnceWith(['Ada']);
  expect(notified.watchers.size).toBe(0);
});
