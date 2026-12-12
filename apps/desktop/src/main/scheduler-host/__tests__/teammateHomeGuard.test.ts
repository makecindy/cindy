import { expect, it, vi } from 'vitest';
import type { FireContext, Schedule } from '@cindy/maker-scheduler';

import { withTeammateHomeGuard } from '../teammateHomeGuard.js';

const project = (folder: string) => `/Users/me/Library/Application Support/Cindy/owners/o1/bots/${folder}/workspace`;
const schedule = (workingDir: string) => ({ id: 's1', source: 'project', workingDir }) as unknown as Schedule;
const ctx = { runId: 'r1' } as unknown as FireContext;

it('skips the automations of a teammate that runs on another computer, and runs them again once it is back', async () => {
  const runner = { fire: vi.fn(async () => ({ sessionId: 'task-1' })) };
  let demoted = ['bot_mia'];
  const guarded = withTeammateHomeGuard(runner, () => demoted);

  expect(await guarded.fire(schedule(project('bot_mia')), ctx)).toEqual({ sessionId: '', skipped: true, resultText: expect.any(String) });
  expect(runner.fire).not.toHaveBeenCalled();
  expect(await guarded.fire(schedule(project('bot_leo')), ctx)).toEqual({ sessionId: 'task-1' });
  expect(await guarded.fire(schedule('/Users/me/code/app'), ctx)).toEqual({ sessionId: 'task-1' });

  demoted = [];
  expect(await guarded.fire(schedule(project('bot_mia')), ctx)).toEqual({ sessionId: 'task-1' });
  expect(runner.fire).toHaveBeenCalledTimes(3);
});

it('skips the automations of a paused or deleted teammate', async () => {
  const runner = { fire: vi.fn(async () => ({ sessionId: 'task-1' })) };
  const states: Record<string, 'active' | 'stopped' | 'deleted'> = {
    [project('bot_mia')]: 'stopped', [project('bot_old')]: 'deleted', [project('bot_leo')]: 'active',
  };
  const guarded = withTeammateHomeGuard(runner, () => [], async (dir) => states[dir ?? ''] ?? null);

  expect(await guarded.fire(schedule(project('bot_mia')), ctx)).toMatchObject({ skipped: true });
  expect(await guarded.fire(schedule(project('bot_old')), ctx)).toMatchObject({ skipped: true });
  expect(runner.fire).not.toHaveBeenCalled();
  expect(await guarded.fire(schedule(project('bot_leo')), ctx)).toEqual({ sessionId: 'task-1' });
});
