import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ScheduleReplyOrigins, withoutScheduleReplyOrigin, withScheduleReplyOrigin } from '../replyOrigin';
vi.mock('../../appSessionState', () => ({
  activeOwnerScopeKey: () => { throw new Error('live owner access forbidden'); },
  isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: () => { throw new Error('live path access forbidden'); },
}));
vi.mock('../../im/feishu/notificationOrigin', () => ({
  hasFeishuOutputAssociation: vi.fn(), readFeishuReplyInput: vi.fn(),
}));
import { hasFeishuOutputAssociation, readFeishuReplyInput } from '../../im/feishu/notificationOrigin';
import { ChannelReplyUnavailableError } from '../../maker-ipc/channelReplyRequest';
import { createScheduleReplyOriginFiles, scheduledReplyRequest, scheduleReplyOrigins, shouldSendScheduleOwnerNotification } from '../replyOrigin.desktop';
import type { Scheduler, SchedulerInflightRunAttribution } from '@cindy/maker-scheduler';

function fixture() {
  const records = new Map<string, string>();
  let current = true;
  const capture = () => ({
    assertCurrent() { if (!current) throw new Error('owner changed'); },
    async read(id: string) { return records.get(id) ?? null; },
    async write(id: string, value: string) { records.set(id, value); },
  });
  return { capture, store: new ScheduleReplyOrigins(capture), records, revoke: () => { current = false; } };
}
async function persistDetachedOrigin(h: ReturnType<typeof fixture>, id = 'schedule') {
  const request = { sessionId: 'A', clientId: 'input-A' };
  await withScheduleReplyOrigin({ targetSessionId: 'A', request }, async () => {
    await (await h.store.prepare(id, 'A'))();
  });
  await (await h.store.prepare(id, undefined, true))();
}
function attributionScheduler(
  patch: Partial<SchedulerInflightRunAttribution> = {},
  resolvedRunId = 'run',
): Pick<Scheduler, 'resolveInflightRunForSession' | 'getInflightRunAttributions'> {
  return {
    resolveInflightRunForSession: sessionId => sessionId === 'ephemeral' ? resolvedRunId : undefined,
    getInflightRunAttributions: () => [{
      scheduleId: 'schedule', runId: 'run', phase: 'running', scheduleAttributed: true, ...patch,
    }],
  };
}
describe('scheduled reply provenance', () => {
  it('lets missing legacy provenance reach dispatch without granting a reply request', async () => {
    const read = vi.spyOn(scheduleReplyOrigins, 'read').mockResolvedValue(null);
    try {
      expect(await scheduledReplyRequest({ id: 'old', targetSessionId: 'task' })).toBeUndefined();
      expect(read).toHaveBeenCalledWith('old', 'task');
      read.mockRejectedValueOnce(new Error('CHANNEL_REPLY_SOURCE_UNAVAILABLE'));
      await expect(scheduledReplyRequest({ id: 'interrupted', targetSessionId: 'task' }))
        .rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    } finally { read.mockRestore(); }
  });
  it.each(['feishu', 'lark'])('keeps accepted %s provenance at scheduler admission', async (im) => {
    const request = { sessionId: 'task', clientId: 'input' };
    const read = vi.spyOn(scheduleReplyOrigins, 'read').mockResolvedValue(request);
    vi.mocked(readFeishuReplyInput).mockResolvedValue({ im });
    try {
      expect(await scheduledReplyRequest({ id: 'schedule', targetSessionId: 'task' })).toEqual(request);
    } finally { read.mockRestore(); }
  });
  it.each([undefined, 'current-topic-input'])('rejects missing or historical topic provenance (%s)', async (clientId) => {
    const work = vi.fn(async () => undefined);
    const origin = { targetSessionId: 'task', request: { sessionId: 'task', clientId: 'old-group-input' } };
    expect(() => withScheduleReplyOrigin(origin, work, { clientId })).toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    expect(work).not.toHaveBeenCalled();
  });
  it('persists only the matching current topic input', async () => {
    const h = fixture();
    const request = { sessionId: 'task', clientId: 'current-topic-input' };
    await withScheduleReplyOrigin({ targetSessionId: 'task', request }, async () => {
      await (await h.store.prepare('schedule', 'task'))();
    }, { clientId: request.clientId });
    expect(await h.store.read('schedule', 'task')).toEqual(request);
  });
  it.each([false, true])('handles missing scheduled inputs with Feishu association=%s', async (associated) => {
    const read = vi.spyOn(scheduleReplyOrigins, 'read').mockResolvedValue({ sessionId: 'task', clientId: 'rewound' });
    vi.mocked(readFeishuReplyInput).mockRejectedValue(new ChannelReplyUnavailableError());
    vi.mocked(hasFeishuOutputAssociation).mockResolvedValue(associated);
    try {
      const result = scheduledReplyRequest({ id: 'schedule', targetSessionId: 'task' });
      if (associated) await expect(result).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
      else await expect(result).resolves.toBeUndefined();
    } finally { read.mockRestore(); }
  });
  it('keeps owner notifications for local runs but not for schedules bound to a Feishu reply', async () => {
    const read = vi.spyOn(scheduleReplyOrigins, 'read').mockResolvedValue(null);
    vi.mocked(hasFeishuOutputAssociation).mockResolvedValue(false);
    const schedule = { id: 'daily', targetSessionId: 'task' };
    try {
      expect(await shouldSendScheduleOwnerNotification(schedule)).toBe(true);
      read.mockResolvedValue({ sessionId: 'task', clientId: 'saved-input' });
      vi.mocked(readFeishuReplyInput).mockResolvedValue(null);
      expect(await shouldSendScheduleOwnerNotification(schedule)).toBe(true);
      vi.mocked(readFeishuReplyInput).mockResolvedValue({ im: 'feishu' });
      expect(await shouldSendScheduleOwnerNotification(schedule)).toBe(false);
    } finally { read.mockRestore(); }
  });
  it('lets a past notification receipt block only schedules whose saved input is gone', async () => {
    const read = vi.spyOn(scheduleReplyOrigins, 'read').mockResolvedValue({ sessionId: 'task', clientId: 'desktop-input' });
    vi.mocked(hasFeishuOutputAssociation).mockImplementation(async (_id, options) => options?.includeNotifications === true);
    try {
      vi.mocked(readFeishuReplyInput).mockResolvedValue(null);
      await expect(scheduledReplyRequest({ id: 'daily', targetSessionId: 'task' })).resolves.toBeUndefined();
      await expect(shouldSendScheduleOwnerNotification({ id: 'daily', targetSessionId: 'task' })).resolves.toBe(true);
      vi.mocked(readFeishuReplyInput).mockRejectedValue(new ChannelReplyUnavailableError());
      await expect(scheduledReplyRequest({ id: 'daily', targetSessionId: 'task' })).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    } finally { read.mockRestore(); vi.mocked(hasFeishuOutputAssociation).mockReset(); }
  });
  it('does not mask storage or owner failures as missing local inputs', async () => {
    const read = vi.spyOn(scheduleReplyOrigins, 'read').mockResolvedValue({ sessionId: 'task', clientId: 'input' });
    vi.mocked(readFeishuReplyInput).mockRejectedValue(new Error('owner changed'));
    vi.mocked(hasFeishuOutputAssociation).mockResolvedValue(false);
    try {
      await expect(scheduledReplyRequest({ id: 'schedule', targetSessionId: 'task' })).rejects.toThrow('owner changed');
    } finally { read.mockRestore(); }
  });
  it('invalidates the old input on editor retarget, preserving unrelated edits and interrupted-write protection', async () => {
    const h = fixture();
    const request = { sessionId: 'A', clientId: 'input' };
    await withScheduleReplyOrigin({ targetSessionId: 'A', request }, async () => {
      await (await h.store.prepare('schedule', 'A'))();
    });
    await (await h.store.prepare('schedule', undefined))();
    await (await h.store.prepare('schedule', 'A'))();
    expect(await h.store.read('schedule', 'A')).toEqual(request);
    const commit = await h.store.prepare('schedule', 'B');
    await expect(h.store.read('schedule', 'B')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    await commit();
    expect(await h.store.read('schedule', 'B')).toBeNull();
    await expect(h.store.read('schedule', 'A')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    await (await h.store.prepare('schedule', undefined, true))();
    expect(JSON.parse(h.records.get('schedule')!).targetSessionId).toBeNull();
    await (await h.store.prepare('schedule', 'A'))();
    expect(await h.store.read('schedule', 'A')).toBeNull();
  });
  it('persists sources across reconstruction and rejects redirected or revoked storage', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-schedule-origin-'));
    try {
      const root = path.join(dir, 'owner');
      let current = true;
      const assertCurrent = () => { if (!current) throw new Error('revoked'); };
      const files = createScheduleReplyOriginFiles(root, assertCurrent);
      expect(await files.read('schedule')).toBeNull();
      await files.write('schedule', 'source-A');
      expect(await createScheduleReplyOriginFiles(root, assertCurrent).read('schedule')).toBe('source-A');
      expect(await fs.readdir(root)).toHaveLength(1);
      const record = path.join(root, (await fs.readdir(root))[0]!);
      await fs.link(record, path.join(dir, 'hardlink'));
      await expect(files.read('schedule')).rejects.toThrow('CHANNEL_REPLY_SOURCE_INVALID');
      await fs.unlink(path.join(dir, 'hardlink'));
      await fs.writeFile(record, 'x'.repeat(8193));
      await expect(files.read('schedule')).rejects.toThrow('CHANNEL_REPLY_SOURCE_INVALID');
      await fs.unlink(record);
      const outside = path.join(dir, 'other-owner');
      await fs.writeFile(outside, 'must-not-read');
      await fs.symlink(outside, record);
      await expect(files.read('schedule')).rejects.toThrow('CHANNEL_REPLY_SOURCE_INVALID');
      const alias = path.join(dir, 'alias');
      await fs.symlink(root, alias, 'dir');
      await expect(createScheduleReplyOriginFiles(alias, assertCurrent).write('schedule', 'new')).rejects.toThrow('CHANNEL_REPLY_SOURCE_INVALID');
      current = false;
      await expect(files.read('schedule')).rejects.toThrow('revoked');
      await expect(files.write('schedule', 'new')).rejects.toThrow('revoked');
      expect(await fs.readFile(outside, 'utf8')).toBe('must-not-read');
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
  it('keeps concurrent topic origins separate across reconstruction', async () => {
    const h = fixture();
    await Promise.all(['A', 'B'].map(clientId => withScheduleReplyOrigin({
      targetSessionId: 'shared-task', request: { sessionId: 'shared-task', clientId },
    }, async () => {
      const commit = await h.store.prepare('schedule-' + clientId, 'shared-task');
      await commit();
    })));
    const restarted = new ScheduleReplyOrigins(h.capture);
    expect(await restarted.read('schedule-A', 'shared-task')).toEqual({ sessionId: 'shared-task', clientId: 'A' });
    expect(await restarted.read('schedule-B', 'shared-task')).toEqual({ sessionId: 'shared-task', clientId: 'B' });
    await expect(restarted.read('schedule-A', 'different-task')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
  });
  it('commits a retried editor retarget after an optimistic SQL conflict', async () => {
    const h = fixture();
    await withScheduleReplyOrigin({ targetSessionId: 'A', request: { sessionId: 'A', clientId: 'origin-A' } }, async () => {
      await (await h.store.prepare('schedule', 'A'))();
    });
    await h.store.prepare('schedule', 'B');
    await expect(h.store.read('schedule', 'B')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    const retry = await h.store.prepare('schedule', 'B');
    await retry();
    expect(await h.store.read('schedule', 'B')).toBeNull();
    await expect(h.store.read('schedule', 'A')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
  });

  it('blocks an interrupted rebind rather than reusing the old topic', async () => {
    const h = fixture();
    await withScheduleReplyOrigin({ targetSessionId: 'task', request: { sessionId: 'task', clientId: 'A' } }, async () => {
      await (await h.store.prepare('schedule', 'task'))();
    });
    await withScheduleReplyOrigin({ targetSessionId: 'task', request: { sessionId: 'task', clientId: 'B' } }, async () => {
      await h.store.prepare('schedule', 'task');
    });
    await expect(new ScheduleReplyOrigins(h.capture).read('schedule', 'task')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
  });
  it('blocks conflicting bindings when an older SQL mutation commits late', async () => {
    const h = fixture();
    const prepare = (clientId: string) => withScheduleReplyOrigin({
      targetSessionId: 'task', request: { sessionId: 'task', clientId },
    }, () => h.store.prepare('same-schedule', 'task'));
    const older = await prepare('A');
    const newer = await prepare('B');
    await newer();
    await expect(older()).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    await expect(h.store.read('same-schedule', 'task')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
  });
  it('does not write or grant another task or changed account', async () => {
    const h = fixture();
    await withScheduleReplyOrigin({ targetSessionId: 'task', request: { sessionId: 'other', clientId: 'A' } }, async () => {
      await expect(h.store.prepare('schedule', 'task')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    });
    expect(h.records.size).toBe(0);
    await withScheduleReplyOrigin({ targetSessionId: 'task', request: { sessionId: 'task', clientId: 'A' } }, async () => {
      const commit = await h.store.prepare('schedule', 'task');
      h.revoke();
      await expect(commit()).rejects.toThrow('owner changed');
    });
    expect(JSON.parse(h.records.get('schedule')!).state).toBe('pending');
  });
  it('leaves source-free desktop schedules for host channel classification', async () => {
    const h = fixture();
    expect(await h.store.read('legacy', 'task')).toBeNull();
    await withScheduleReplyOrigin({ targetSessionId: 'task' }, async () => {
      await (await h.store.prepare('schedule', 'task'))();
    });
    expect(await h.store.read('schedule', 'task')).toBeNull();
    await (await h.store.prepare('unrelated', 'task'))();
    expect(h.records.has('unrelated')).toBe(false);
  });
  it('only reads an explicit detached schedule through its own live ephemeral run', async () => {
    const h = fixture();
    const request = { sessionId: 'A', clientId: 'input-A' };
    await withScheduleReplyOrigin({ targetSessionId: 'A', request }, async () => {
      await (await h.store.prepare('schedule', 'A'))();
    });

    const scheduler = attributionScheduler();
    await expect(h.store.read('schedule', 'ephemeral', { runId: 'run', scheduler }))
      .rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');

    const commit = await h.store.prepare('schedule', undefined, true);
    await expect(h.store.read('schedule', 'ephemeral', { runId: 'run', scheduler }))
      .rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    await commit();

    const restarted = new ScheduleReplyOrigins(h.capture);
    await expect(restarted.read('schedule', 'ephemeral')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    await expect(restarted.read('schedule', 'ephemeral', { runId: 'run', scheduler: null }))
      .rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    await expect(restarted.read('schedule', 'ephemeral', { runId: 'run', scheduler })).resolves.toBeNull();
  });

  it.each([
    ['another source session', 'different-session', 'run', {}],
    ['another run', 'ephemeral', 'other-run', {}],
    ['another schedule', 'ephemeral', 'run', { scheduleId: 'other-schedule' }],
    ['a non-running run', 'ephemeral', 'run', { phase: 'queued' }],
    ['an unattributed run', 'ephemeral', 'run', { scheduleAttributed: false }],
    ['a task-bound run', 'ephemeral', 'run', { targetSessionId: 'A' }],
  ] as const)('rejects detached origin with %s', async (_label, sourceSessionId, resolvedRunId, patch) => {
    const h = fixture();
    await persistDetachedOrigin(h);
    const scheduler = attributionScheduler(patch, resolvedRunId);
    await expect(h.store.read('schedule', sourceSessionId, { runId: 'run', scheduler }))
      .rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
  });

  it('rejects detached origin records with a residual reply request', async () => {
    const h = fixture();
    await persistDetachedOrigin(h);
    const raw = JSON.parse(h.records.get('schedule')!);
    h.records.set('schedule', JSON.stringify({ ...raw, request: { sessionId: 'A', clientId: 'old-input' } }));
    const scheduler = attributionScheduler();
    await expect(h.store.read('schedule', 'ephemeral', { runId: 'run', scheduler }))
      .rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
  });
  it('exits reply-origin context synchronously for detached work and restores it afterward', async () => {
    const h = fixture();
    await withScheduleReplyOrigin({ targetSessionId: 'task-A', request: { sessionId: 'task-A', clientId: 'client-A' } }, async () => {
      const detached = withoutScheduleReplyOrigin(() => h.store.prepare('other-schedule', undefined, false));
      await (await detached)();
      await expect(h.store.prepare('other-schedule', undefined, false)).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
      await expect(h.store.prepare('other-schedule', 'task-B')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
      await (await h.store.prepare('schedule-A', 'task-A'))();
    });
    expect(await h.store.read('schedule-A', 'task-A')).toEqual({ sessionId: 'task-A', clientId: 'client-A' });
  });
});
