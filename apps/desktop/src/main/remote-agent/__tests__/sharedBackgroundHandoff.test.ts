import { afterEach, expect, it, vi } from 'vitest';
import type { RemoteExecutor } from '../executor/executor.js';
import {
  SharedCommandHandoff, clearHeldCommandsForOwnerBoundary, discardHeldCommands, getHeldCommands, retryHeldCommands,
} from '../controller/sharedBackgroundHandoff.js';

const executor = () => ({
  close: vi.fn(async () => {}),
  transferBackgroundJobsTo: vi.fn(),
}) as unknown as RemoteExecutor;

afterEach(clearHeldCommandsForOwnerBoundary);

it('keeps commands after a failed startup and only hands them to the same task, workspace and share', () => {
  const source = executor();
  const first = new SharedCommandHandoff('task');
  expect(first.hold(source, '/project', undefined, 'share:a')).toBe(true);
  first.prepare(executor(), '/project', 'share:a', vi.fn());
  first.dispose();
  first.commit();
  expect(source.close).not.toHaveBeenCalled();
  expect(source.transferBackgroundJobsTo).not.toHaveBeenCalled();
  expect(retryHeldCommands('task', '/project', 'share:b')).toBeUndefined();
  expect(retryHeldCommands('task', '/other', 'share:a')).toBeUndefined();
  expect(retryHeldCommands('other', '/project', 'share:a')).toBeUndefined();
  const retry = retryHeldCommands('task', '/project', 'share:a')!;
  const next = executor();
  retry.prepare(next, '/project', 'share:a', vi.fn());
  retry.commit();
  expect(source.transferBackgroundJobsTo).toHaveBeenCalledExactlyOnceWith(next);
  expect(getHeldCommands('task')).toBeUndefined();
});

it('honors explicit stop during a handoff and clears pending commands when the user signs out', async () => {
  const source = executor();
  const pending = new SharedCommandHandoff('pending');
  const current = new SharedCommandHandoff('task');
  current.hold(source, '/project');
  current.prepare(executor(), '/project', undefined, vi.fn());
  await discardHeldCommands('task');
  current.commit();
  expect(source.close).toHaveBeenCalledOnce();
  expect(source.transferBackgroundJobsTo).not.toHaveBeenCalled();
  const other = executor();
  new SharedCommandHandoff('other').hold(other, '/project');
  await clearHeldCommandsForOwnerBoundary();
  expect(other.close).toHaveBeenCalledOnce();
  expect(getHeldCommands('other')).toBeUndefined();
  expect(pending.hold(executor(), '/project')).toBe(false);
});
