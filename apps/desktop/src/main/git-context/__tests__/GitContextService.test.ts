import { EventEmitter } from 'node:events';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const h = vi.hoisted(() => ({
  gitDir: '',
  headPath: '',
}));

vi.mock('../headReader', () => ({
  resolveHeadLocation: vi.fn(async () => ({ gitDir: h.gitDir, headPath: h.headPath })),
  readGitHead: vi.fn(async () => ({ kind: 'branch', branch: 'main', shortSha: 'abc1234' })),
}));

import { GitContextService } from '../GitContextService';
import { readGitHead } from '../headReader';
import { createGitWatchHandlers } from '../watchIpc';

function setup() {
  h.gitDir = path.resolve('/repo/.git');
  h.headPath = path.resolve('/repo/.git/HEAD');
  const unsubscribe = vi.fn(async () => undefined);
  const subscribeFn = vi.fn(async () => ({ unsubscribe }));
  const onChanged = vi.fn();
  const service = new GitContextService({ onChanged, subscribeFn });
  return { service, subscribeFn, unsubscribe, onChanged };
}

describe('GitContextService unwatch 宽限期', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('watch:向 host 订阅 gitDir 并带 ignore 预剪列表', async () => {
    const { service, subscribeFn } = setup();
    await service.watch('/repo', 'consumer');
    expect(subscribeFn).toHaveBeenCalledTimes(1);
    const [dir, ignore] = (subscribeFn as ReturnType<typeof vi.fn>).mock.calls[0] as [string, string[]];
    expect(dir).toBe(h.gitDir);
    expect(ignore).toContain(path.join(h.gitDir, 'objects'));
  });

  it('unwatch→宽限内 re-watch:零 native 操作(切 session 抖动回归)', async () => {
    const { service, subscribeFn, unsubscribe } = setup();
    await service.watch('/repo', 'consumer');
    await service.unwatch('/repo', 'consumer');
    await vi.advanceTimersByTimeAsync(10);
    await service.watch('/repo', 'consumer');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(subscribeFn).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();
  });

  it('rereads HEAD when the watcher reports that events were lost', async () => {
    const { service, subscribeFn } = setup();
    await service.watch('/repo', 'consumer');
    await vi.advanceTimersByTimeAsync(5_000);
    vi.mocked(readGitHead).mockClear();
    const call = (subscribeFn as ReturnType<typeof vi.fn>).mock.calls[0] as unknown[];
    (call[4] as () => void)();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(readGitHead).toHaveBeenCalledTimes(1);
  });

  it('unwatch 宽限过后真正 unsubscribe', async () => {
    const { service, unsubscribe } = setup();
    await service.watch('/repo', 'consumer');
    await service.unwatch('/repo', 'consumer');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('same-directory renewals preserve one reference per consumer until the last release', async () => {
    const { service, subscribeFn, unsubscribe } = setup();
    await service.watch('/repo', 'first');
    await service.watch('/repo', 'first');
    await service.watch('/repo', 'second');
    await service.watch('/repo', 'first');
    await service.unwatch('/repo', 'first');
    await service.unwatch('/repo', 'first');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(subscribeFn).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();
    await service.unwatch('/repo', 'second');
    expect(unsubscribe).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it.each(['destroyed', 'did-navigate', 'render-process-gone'])('%s releases only the retiring window and keeps the unwatch grace', async (lifecycle) => {
    const { service, subscribeFn, unsubscribe } = setup();
    const handlers = createGitWatchHandlers(service);
    const first = Object.assign(new EventEmitter(), { id: 1 });
    const second = Object.assign(new EventEmitter(), { id: 2 });
    const eventFor = (sender: typeof first) => ({ sender }) as unknown as IpcMainInvokeEvent;
    await handlers.watch(eventFor(first), '/repo', 'consumer');
    await handlers.watch(eventFor(second), '/repo', 'consumer');
    second.emit(lifecycle);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(subscribeFn).toHaveBeenCalledTimes(1);
    await handlers.unwatch(eventFor(first), '/repo', 'consumer');
    const entry = service['watches'].get(path.resolve('/repo'));
    expect(entry).toBeDefined();
    expect(entry?.consumers.size).toBe(0);
    expect(entry?.graceTimer).toBeTruthy();
    expect(unsubscribe).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    if (lifecycle === 'destroyed') return;
    await handlers.watch(eventFor(second), '/repo', 'consumer');
    await handlers.watch(eventFor(second), '/repo', 'consumer');
    expect(second.listenerCount(lifecycle)).toBe(1);
    second.emit('destroyed');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(unsubscribe).toHaveBeenCalledTimes(2);
  });

  it('dispose 无视宽限期立即清理', async () => {
    const { service, unsubscribe } = setup();
    await service.watch('/repo', 'consumer');
    await service.dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
