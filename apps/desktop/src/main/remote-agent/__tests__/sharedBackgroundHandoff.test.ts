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

it.each(['completed', 'stopped'])('publishes service status %s after failed startup only while held', async status => {
  const publish = vi.fn();
  const source = executor();
  const handoff = new SharedCommandHandoff('task', publish);
  const event = { type: 'agent_task_update' as const, data: { taskId: 'server', backgroundCommandKind: 'service', status } };
  expect(handoff.publishHeldUpdate(source, event)).toBe(false);
  handoff.hold(source, '/project');
  handoff.dispose();
  expect(handoff.publishHeldUpdate(executor(), event)).toBe(false);
  expect(handoff.publishHeldUpdate(source, event)).toBe(true);
  await discardHeldCommands('task');
  expect(handoff.publishHeldUpdate(source, event)).toBe(false);
  expect(publish).toHaveBeenCalledExactlyOnceWith(event);
});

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
