// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TaskTagRequest } from '@cindy/maker-shared';
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runTaskTagsTransaction } from '../../../../main/localDb/worker/opHandlers/taskTagsTx';
import type { Session } from '@/lib/ccAgent.types';
import { TaskTagEditor, TaskTagMenuSection } from '../TaskTags';
import { resetTaskTagCatalogCache } from '../taskTagEvents';

vi.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string) => ({
    'taskTags.red': 'Red', 'taskTags.blue': 'Blue', 'taskTags.green': 'Green',
    'taskTags.more': 'More labels', 'taskTags.done': 'Done',
  } as Record<string, string>)[key] ?? key,
}) }));

const task = { id: 'task', title: 'Local task', tags: [] } as unknown as Session;
const nextTask = { ...task, id: 'next-task', title: 'Other task' };
const red = 'default:red';
const blue = 'default:blue';
const green = 'default:green';
let db: Database.Database;

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys=ON');
  db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY,status TEXT DEFAULT 'active',source TEXT DEFAULT 'desktop',updated_at INTEGER DEFAULT 1); CREATE TABLE bot_session_links(session_id TEXT); INSERT INTO sessions(id) VALUES('task'),('next-task');");
  for (const migration of ['0110_abandoned_scarlet_witch', '0111_messy_newton_destine', '0112_backfill_task_tag_order', '0113_grey_cannonball']) {
    db.exec(readFileSync(`drizzle/${migration}.sql`, 'utf8'));
  }
});
afterEach(() => {
  cleanup();
  resetTaskTagCatalogCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  db.close();
});

function ids(sessionId = task.id) {
  return runTaskTagsTransaction(db, { action: 'get', sessionIds: [sessionId] }).sessions[0]!.tags.map(tag => tag.id);
}

function selectTags(count: number) {
  const others = Array.from({ length: count - 1 }, (_, i) => `extra-${i}`);
  for (const id of others) {
    runTaskTagsTransaction(db, { action: 'create', newId: id, name: id, color: 'blue' });
  }
  runTaskTagsTransaction(db, { action: 'attach', sessionIds: [task.id], tagIds: [red, ...others] });
  return others;
}

function clickLabel(name: string, detail = 1) {
  fireEvent.click(screen.getByRole('button', { name }), { detail });
}

function done() {
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

function MenuThenEditor({ session, onClose }: { session: Session; onClose(): void }) {
  const [view, setView] = useState<'menu' | 'editor' | 'closed'>('menu');
  if (view === 'editor') return <TaskTagEditor session={session} onClose={() => { onClose(); setView('closed'); }} />;
  return view === 'menu' ? <TaskTagMenuSection session={session} onMore={() => setView('editor')} /> : null;
}

async function openEditor(beforeWrite?: (request: TaskTagRequest) => Promise<void>) {
  const execute = vi.fn(async (request: TaskTagRequest) => {
    if (request.action === 'attach' || request.action === 'detach') await beforeWrite?.(request);
    return runTaskTagsTransaction(db, request);
  });
  const onClose = vi.fn();
  vi.stubGlobal('electronAPI', { localDb: { taskTags: { execute } } });
  const view = render(<MenuThenEditor session={task} onClose={onClose} />);
  await screen.findByRole('button', { name: 'More labels' });
  vi.useFakeTimers();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'More labels' })); });
  await advance(0);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Red' }).disabled).toBe(false);
  return {
    writes: () => execute.mock.calls.map(([request]) => request).filter(request => request.action === 'attach' || request.action === 'detach'),
    onClose,
    switchTask: () => view.rerender(<MenuThenEditor session={nextTask} onClose={onClose} />),
    unmount: view.unmount,
  };
}

describe('closing the task tag editor', () => {
  it.each(['attach', 'detach'] as const)('saves a single %s before Done closes the dialog', async action => {
    if (action === 'detach') runTaskTagsTransaction(db, { action: 'attach', sessionIds: [task.id], tagIds: [red] });
    const form = await openEditor();
    clickLabel('Red');
    await advance(200);
    done();
    await advance(400);

    expect(form.writes()).toEqual([{ action, sessionIds: [task.id], tagIds: [red] }]);
    expect(ids()).toEqual(action === 'attach' ? [red] : []);
    expect(form.onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('groups two additions and one removal into at most two requests before closing', async () => {
    runTaskTagsTransaction(db, { action: 'attach', sessionIds: [task.id], tagIds: [green] });
    const firstWrite = Promise.withResolvers<void>();
    const form = await openEditor(async request => {
      if (request.action === 'attach') await firstWrite.promise;
    });
    clickLabel('Red');
    await advance(80);
    clickLabel('Green');
    await advance(80);
    clickLabel('Blue');
    done();
    await advance(400);

    const attach = { action: 'attach', sessionIds: [task.id], tagIds: [red, blue] };
    const detach = { action: 'detach', sessionIds: [task.id], tagIds: [green] };
    expect(form.writes()).toEqual([attach]);
    expect(form.onClose).not.toHaveBeenCalled();
    expect(ids()).toEqual([green]);

    await act(async () => { firstWrite.resolve(); });
    await advance(400);
    expect(form.writes()).toEqual([attach, detach]);
    expect(ids()).toEqual([red, blue]);
    expect(form.onClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    { count: 31, additions: [blue], detachFirst: false },
    { count: 31, additions: [blue, green], detachFirst: true },
    { count: 32, additions: [blue], detachFirst: true },
  ])('replaces a label with $additions at $count selected labels', async ({ count, additions, detachFirst }) => {
    const others = selectTags(count);
    const form = await openEditor();
    clickLabel('Red');
    await advance(100);
    clickLabel('Blue');
    if (additions.includes(green)) clickLabel('Green');
    done();
    await advance(400);

    const attach = { action: 'attach', sessionIds: [task.id], tagIds: additions };
    const detach = { action: 'detach', sessionIds: [task.id], tagIds: [red] };
    expect(form.writes()).toEqual(detachFirst ? [detach, attach] : [attach, detach]);
    expect(new Set(ids())).toEqual(new Set([...others, ...additions]));
    expect(form.onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('leaves the original selection intact when the replacement would still exceed the limit', async () => {
    const others = selectTags(32);
    const form = await openEditor();
    clickLabel('Red');
    clickLabel('Blue');
    clickLabel('Green');
    done();
    await advance(400);

    expect(form.writes()).toEqual([{ action: 'attach', sessionIds: [task.id], tagIds: [blue, green] }]);
    expect(new Set(ids())).toEqual(new Set([red, ...others]));
    expect(form.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('taskTags.failed');
  });

  it('can retry just the addition after making room at the limit', async () => {
    const others = selectTags(32);
    let attempts = 0;
    const form = await openEditor(async request => {
      if (request.action === 'attach' && attempts++ === 0) throw new Error('offline');
    });
    clickLabel('Red');
    clickLabel('Blue');
    done();
    await advance(400);

    expect(new Set(ids())).toEqual(new Set(others));
    expect(form.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('taskTags.offline');

    clickLabel('Blue');
    done();
    await advance(400);
    expect(form.writes().map(write => write.action)).toEqual(['detach', 'attach', 'attach']);
    expect(new Set(ids())).toEqual(new Set([...others, blue]));
    expect(form.onClose).toHaveBeenCalledTimes(1);
  });

  it('does not add or close after switching tasks while making room at the limit', async () => {
    const others = selectTags(32);
    const gate = Promise.withResolvers<void>();
    const form = await openEditor(() => gate.promise);
    clickLabel('Red');
    clickLabel('Blue');
    done();
    await advance(0);
    form.switchTask();
    await advance(0);
    await act(async () => { gate.resolve(); });
    await advance(400);

    expect(form.writes()).toEqual([{ action: 'detach', sessionIds: [task.id], tagIds: [red] }]);
    expect(new Set(ids())).toEqual(new Set(others));
    expect(ids(nextTask.id)).toEqual([]);
    expect(form.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog').textContent).toContain('Other task');
  });

  it('does not replay a single click that already saved after 300 ms', async () => {
    const form = await openEditor();
    clickLabel('Red');
    await advance(300);
    expect(ids()).toEqual([red]);
    expect(form.onClose).not.toHaveBeenCalled();

    clickLabel('Blue');
    done();
    await advance(400);
    expect(form.writes()).toEqual([
      { action: 'attach', sessionIds: [task.id], tagIds: [red] },
      { action: 'attach', sessionIds: [task.id], tagIds: [blue] },
    ]);
    expect(ids()).toEqual([red, blue]);
    expect(form.onClose).toHaveBeenCalledTimes(1);
  });

  it('opens the edit form on double-click without changing the task labels', async () => {
    const form = await openEditor();
    clickLabel('Red');
    await advance(200);
    clickLabel('Red', 2);
    fireEvent.doubleClick(screen.getByRole('button', { name: 'Red' }), { detail: 2 });
    expect(screen.getByRole<HTMLInputElement>('textbox').value).toBe('Red');
    const back = screen.getByRole('button', { name: 'taskTags.back' });
    fireEvent.click(back);
    done();
    await advance(400);
    expect(form.writes()).toEqual([]);
    expect(ids()).toEqual([]);
    expect(form.onClose).toHaveBeenCalledTimes(1);
  });

  it('toggles immediately when the focused label button is activated with Enter', async () => {
    const form = await openEditor();
    vi.useRealTimers();
    const user = userEvent.setup();
    act(() => screen.getByRole('button', { name: 'Red' }).focus());
    await user.keyboard('{Enter}');
    expect(form.writes()).toEqual([{ action: 'attach', sessionIds: [task.id], tagIds: [red] }]);
    expect(ids()).toEqual([red]);
    expect(form.onClose).not.toHaveBeenCalled();
  });

  it('ignores repeated Done and Escape while saving a pending click', async () => {
    const gate = Promise.withResolvers<void>();
    const form = await openEditor(() => gate.promise);
    clickLabel('Red');
    done();
    if (screen.queryByRole('dialog')) {
      done();
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    }
    await advance(400);

    expect(form.writes()).toHaveLength(1);
    expect(form.onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeNull();
    await act(async () => { gate.resolve(); });
    await advance(400);
    expect(ids()).toEqual([red]);
    expect(form.writes()).toHaveLength(1);
    expect(form.onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps a successful addition and lets the user click again after a failed removal', async () => {
    runTaskTagsTransaction(db, { action: 'attach', sessionIds: [task.id], tagIds: [blue] });
    let attempts = 0;
    const form = await openEditor(async request => {
      if (request.action === 'detach' && attempts++ === 0) throw new Error('offline');
    });
    clickLabel('Red');
    await advance(100);
    clickLabel('Blue');
    done();
    await advance(500);

    const attach = { action: 'attach', sessionIds: [task.id], tagIds: [red] };
    const detach = { action: 'detach', sessionIds: [task.id], tagIds: [blue] };
    expect(form.writes()).toEqual([attach, detach]);
    expect(form.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('taskTags.offline');
    expect(new Set(ids())).toEqual(new Set([red, blue]));

    clickLabel('Blue');
    done();
    await advance(500);
    expect(form.writes()).toEqual([attach, detach, detach]);
    expect(ids()).toEqual([red]);
    expect(form.onClose).toHaveBeenCalledTimes(1);
  });

  it('saves a pending change before closing with Escape', async () => {
    const form = await openEditor();
    clickLabel('Red');
    await advance(200);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await advance(500);

    expect(form.writes()).toEqual([{ action: 'attach', sessionIds: [task.id], tagIds: [red] }]);
    expect(ids()).toEqual([red]);
    expect(form.onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the dialog open on an outside click and saves on the normal timer', async () => {
    const form = await openEditor();
    clickLabel('Red');
    await advance(200);
    fireEvent.pointerDown(document.querySelector('.modal-scrim')!, { pointerType: 'mouse', button: 0 });
    expect(form.onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeNull();
    expect(form.writes()).toEqual([]);

    await advance(500);
    expect(form.writes()).toEqual([{ action: 'attach', sessionIds: [task.id], tagIds: [red] }]);
    expect(ids()).toEqual([red]);
    expect(form.onClose).not.toHaveBeenCalled();
  });

  it('drops a delayed click if the editor switches tasks before it saves', async () => {
    const form = await openEditor();
    clickLabel('Red');
    await advance(100);
    form.switchTask();
    await advance(400);

    expect(screen.getByRole('dialog').textContent).toContain('Other task');
    expect(form.writes()).toEqual([]);
    expect(ids()).toEqual([]);
    expect(ids(nextTask.id)).toEqual([]);
    expect(form.onClose).not.toHaveBeenCalled();
  });

  it('does not retarget a late write or keep a close request after switching tasks', async () => {
    const gate = Promise.withResolvers<void>();
    const form = await openEditor(() => gate.promise);
    clickLabel('Red');
    await advance(320);
    expect(form.writes()).toEqual([{ action: 'attach', sessionIds: [task.id], tagIds: [red] }]);

    form.switchTask();
    await advance(0);
    await act(async () => { gate.resolve(); });
    await advance(400);

    expect(screen.getByRole('dialog').textContent).toContain('Other task');
    expect(form.onClose).not.toHaveBeenCalled();
    expect(ids(nextTask.id)).toEqual([]);
    expect(form.writes()).toHaveLength(1);
  });

  it('does not start the second queued write if the editor is torn down mid-drain', async () => {
    const gate = Promise.withResolvers<void>();
    runTaskTagsTransaction(db, { action: 'attach', sessionIds: [task.id], tagIds: [blue] });
    const form = await openEditor(() => gate.promise);
    clickLabel('Red');
    await advance(100);
    clickLabel('Blue');
    done();
    await advance(400);

    const first = { action: 'attach', sessionIds: [task.id], tagIds: [red] };
    expect(form.writes()).toEqual([first]);
    form.unmount();
    await act(async () => { gate.resolve(); });
    await advance(400);
    expect(form.writes()).toEqual([first]);
    expect(new Set(ids())).toEqual(new Set([red, blue]));
    expect(ids(nextTask.id)).toEqual([]);
    expect(form.onClose).not.toHaveBeenCalled();
  });

  it('rejects a late write to a deleted task and leaves another task untouched', async () => {
    const gate = Promise.withResolvers<void>();
    const form = await openEditor(() => gate.promise);
    clickLabel('Red');
    done();
    await advance(0);
    expect(form.writes()).toHaveLength(1);
    db.prepare("UPDATE sessions SET status='deleted' WHERE id=?").run(task.id);
    await act(async () => { gate.resolve(); });
    await advance(400);

    expect(form.writes()).toEqual([{ action: 'attach', sessionIds: [task.id], tagIds: [red] }]);
    expect(form.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('taskTags.');
    expect(ids(nextTask.id)).toEqual([]);
  });
});
