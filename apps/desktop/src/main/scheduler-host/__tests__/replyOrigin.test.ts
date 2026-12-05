import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ScheduleReplyOrigins, withScheduleReplyOrigin } from '../replyOrigin';
vi.mock('../../appSessionState', () => ({
  activeOwnerScopeKey: () => { throw new Error('live owner access forbidden'); },
  isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: () => { throw new Error('live path access forbidden'); },
}));
vi.mock('../../im/feishu/notificationOrigin', () => ({
  hasFeishuOutputAssociation: vi.fn(), readFeishuReplyInput: vi.fn(),
}));
import { readFeishuReplyInput } from '../../im/feishu/notificationOrigin';
import { createScheduleReplyOriginFiles, scheduledReplyRequest, scheduleReplyOrigins } from '../replyOrigin.desktop';

// Unit: scheduler storage admission persists the accepted input before a rule becomes
// runnable. Existing scheduler tests have no topic provenance. Minimal failures are two
// topics in one task, interrupted rebinding and an account switch; no disk or live profile.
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
describe('scheduled reply provenance', () => {
  // PR #14217 review, unit: old schedule admission must not invoke the live owner
  // store or reject text generation merely because its newer source record is absent.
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
  // Unit, #14217: accepted Lark inputs must reach the same scheduler dispatch as Feishu.
  // Existing missing-source tests never supplied an accepted international-service input.
  it.each(['feishu', 'lark'])('keeps accepted %s provenance at scheduler admission', async (im) => {
    const request = { sessionId: 'task', clientId: 'input' };
    const read = vi.spyOn(scheduleReplyOrigins, 'read').mockResolvedValue(request);
    vi.mocked(readFeishuReplyInput).mockResolvedValue({ im });
    try {
      expect(await scheduledReplyRequest({ id: 'schedule', targetSessionId: 'task' })).toEqual(request);
    } finally { read.mockRestore(); }
  });
  // Unit, #14217: editor retargeting lacks tool AsyncLocalStorage provenance.
  // Existing tests only rebind through withScheduleReplyOrigin; old A must not block B.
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
  // Filesystem integration: exercise the actual persisted-source store after reconstruction.
  // In-memory tests cannot expose symlink/hardlink escapes, oversize files or owner revocation.
  // Unique temporary directory only; never read the running profile or application database.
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
  it('blocks an interrupted rebind rather than reusing the old topic', async () => {
    const h = fixture();
    await withScheduleReplyOrigin({ targetSessionId: 'task', request: { sessionId: 'task', clientId: 'A' } }, async () => {
      await (await h.store.prepare('schedule', 'task'))();
    });
    await withScheduleReplyOrigin({ targetSessionId: 'task', request: { sessionId: 'task', clientId: 'B' } }, async () => {
      await h.store.prepare('schedule', 'task'); // DB mutation fails or process exits before commit.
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
});
