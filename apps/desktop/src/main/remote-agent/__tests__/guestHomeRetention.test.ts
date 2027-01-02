import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_REMOTE_AGENT_LIMITS } from '../../../shared/remoteAgentLimits';
import { createGuestHomeRetentionSweeper, pruneExpiredGuestHomes } from '../host/guestHomeRetention';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);

async function writeAgedFile(filePath: string, content: string, ageDays: number): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, 'utf8');
  const mtime = new Date(NOW - ageDays * DAY_MS);
  await fs.utimes(filePath, mtime, mtime);
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

describe('guest-homes time-based retention', () => {
  let runsRoot = '';

  beforeEach(async () => {
    runsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-guest-retention-'));
  });

  afterEach(async () => {
    await fs.rm(runsRoot, { recursive: true, force: true });
  });

  it.each([
    { label: 'default disabled (-1)', limits: DEFAULT_REMOTE_AGENT_LIMITS },
    { label: 'disabled with positive days', limits: { guestHomeRetentionEnabled: false, guestHomeRetentionDays: 1 } },
    { label: 'enabled with -1 sentinel', limits: { guestHomeRetentionEnabled: true, guestHomeRetentionDays: -1 } },
    { label: 'enabled with 0 days', limits: { guestHomeRetentionEnabled: true, guestHomeRetentionDays: 0 } },
    { label: 'enabled with missing days', limits: { guestHomeRetentionEnabled: true } },
  ])('never deletes anything when $label', async ({ limits }) => {
    const oldFile = path.join(runsRoot, 'guest-homes', 'guest-stale-0001', 'codex', 'sessions', '2026', '01', '01', 'rollout-old.jsonl');
    await writeAgedFile(oldFile, '{"old":true}\n', 90);

    const result = await pruneExpiredGuestHomes({ runsRoot, limits, now: NOW });

    expect(result).toEqual({
      skipped: true,
      retentionDays: null,
      removedGuestDirs: 0,
      removedFiles: 0,
      removedBytes: 0,
      errors: 0,
    });
    expect(await exists(oldFile)).toBe(true);
  });

  it('removes completely stale inactive guest dirs while preserving recent or active guests', async () => {
    const staleGuest = path.join(runsRoot, 'guest-homes', 'guest-stale-aaaa');
    const recentGuest = path.join(runsRoot, 'guest-homes', 'guest-recent-bbb');
    const activeGuest = path.join(runsRoot, 'guest-homes', 'guest-active-ccc');

    await writeAgedFile(path.join(staleGuest, 'codex', 'sessions', '2026', '10', '01', 'rollout-1.jsonl'), 'stale-session', 20);
    await writeAgedFile(path.join(staleGuest, 'codex', 'state_5.sqlite'), 'db', 20);

    await writeAgedFile(path.join(recentGuest, 'codex', 'sessions', '2026', '11', '29', 'rollout-2.jsonl'), 'fresh-session', 1);
    await writeAgedFile(path.join(recentGuest, 'codex', 'state_5.sqlite'), 'db', 20);

    await writeAgedFile(path.join(activeGuest, 'codex', 'state_5.sqlite'), 'db', 20);
    await writeAgedFile(path.join(activeGuest, 'codex', 'logs_2.sqlite'), 'logs', 20);

    const result = await pruneExpiredGuestHomes({
      runsRoot,
      limits: { guestHomeRetentionEnabled: true, guestHomeRetentionDays: 7 },
      activeGuestDirs: new Set(['guest-active-ccc']),
      now: NOW,
    });

    expect(result.skipped).toBe(false);
    expect(result.removedGuestDirs).toBe(1);
    expect(result.errors).toBe(0);
    expect(await exists(staleGuest)).toBe(false);
    expect(await exists(recentGuest)).toBe(true);
    expect(await exists(activeGuest)).toBe(true);
    expect(await exists(path.join(activeGuest, 'codex', 'logs_2.sqlite'))).toBe(true);
  });

  it('prunes expired session rollouts and empty date folders inside active/recent guest dirs without touching active runs or state DBs', async () => {
    const guest = path.join(runsRoot, 'guest-homes', 'guest-daily-user');
    const expiredCodex = path.join(guest, 'codex', 'sessions', '2026', '10', '01', 'rollout-2026-10-01-expired-1111.jsonl');
    const activeOldCodex = path.join(guest, 'codex', 'sessions', '2026', '10', '02', 'rollout-2026-10-02-live-session-9999.jsonl');
    const freshCodex = path.join(guest, 'codex', 'sessions', '2026', '11', '29', 'rollout-2026-11-29-fresh-2222.jsonl');
    const expiredPi = path.join(guest, 'pi-sessions', 'project-a', 'old-pi-session.jsonl');
    const freshPi = path.join(guest, 'pi-sessions', 'project-b', 'fresh-pi-session.jsonl');
    const stateDb = path.join(guest, 'codex', 'state_5.sqlite');
    const threadDb = path.join(guest, 'codex', 'thread_history_1.sqlite');
    const logsDb = path.join(guest, 'codex', 'logs_2.sqlite');
    const logsWal = path.join(guest, 'codex', 'logs_2.sqlite-wal');

    await writeAgedFile(expiredCodex, 'old-rollout-data', 30);
    await writeAgedFile(activeOldCodex, 'still-open-session', 30);
    await writeAgedFile(freshCodex, 'today-rollout', 1);
    await writeAgedFile(expiredPi, 'old-pi', 30);
    await writeAgedFile(freshPi, 'fresh-pi', 1);
    await writeAgedFile(stateDb, 'state', 30);
    await writeAgedFile(threadDb, 'history', 30);
    await writeAgedFile(logsDb, 'logs', 30);
    await writeAgedFile(logsWal, 'wal', 30);

    const result = await pruneExpiredGuestHomes({
      runsRoot,
      limits: { guestHomeRetentionEnabled: true, guestHomeRetentionDays: 14 },
      activeGuestDirs: new Set(),
      activeNativeIds: new Set(['live-session-9999']),
      now: NOW,
    });

    expect(result.removedGuestDirs).toBe(0);
    expect(result.removedFiles).toBe(4);
    expect(result.errors).toBe(0);

    expect(await exists(expiredCodex)).toBe(false);
    expect(await exists(path.join(guest, 'codex', 'sessions', '2026', '10', '01'))).toBe(false);
    expect(await exists(activeOldCodex)).toBe(true);
    expect(await exists(freshCodex)).toBe(true);
    expect(await exists(expiredPi)).toBe(false);
    expect(await exists(path.join(guest, 'pi-sessions', 'project-a'))).toBe(false);
    expect(await exists(freshPi)).toBe(true);
    expect(await exists(stateDb)).toBe(true);
    expect(await exists(threadDb)).toBe(true);
    expect(await exists(logsDb)).toBe(false);
    expect(await exists(logsWal)).toBe(false);
  });

  it('never follows symlinks/junctions pointing outside guest-homes', async () => {
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-outside-target-'));
    try {
      const outsideFile = path.join(outsideDir, 'precious.jsonl');
      await writeAgedFile(outsideFile, 'do-not-delete', 100);

      const guestHomesRoot = path.join(runsRoot, 'guest-homes');
      await fs.mkdir(guestHomesRoot, { recursive: true });
      const linkedGuest = path.join(guestHomesRoot, 'linked-guest');
      await fs.symlink(outsideDir, linkedGuest, process.platform === 'win32' ? 'junction' : 'dir');

      const result = await pruneExpiredGuestHomes({
        runsRoot,
        limits: { guestHomeRetentionEnabled: true, guestHomeRetentionDays: 1 },
        now: NOW,
      });

      expect(result.removedGuestDirs).toBe(0);
      expect(result.removedFiles).toBe(0);
      expect(await exists(outsideFile)).toBe(true);
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('rejects symlinked/junction intermediate parent dirs (codex) to prevent deleting outside files', async () => {
    const outsideCodex = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-outside-codex-'));
    try {
      const outsideRollout = path.join(outsideCodex, 'sessions', '2026', '01', '01', 'rollout-outside.jsonl');
      const outsideLogDb = path.join(outsideCodex, 'logs_2.sqlite');
      await writeAgedFile(outsideRollout, 'outside-rollout', 100);
      await writeAgedFile(outsideLogDb, 'outside-logs', 100);

      const guestDir = path.join(runsRoot, 'guest-homes', 'guest-linked-parent');
      await writeAgedFile(path.join(guestDir, 'pi-sessions', 'proj', 'fresh.jsonl'), 'fresh', 1);
      await fs.symlink(outsideCodex, path.join(guestDir, 'codex'), process.platform === 'win32' ? 'junction' : 'dir');

      const result = await pruneExpiredGuestHomes({
        runsRoot,
        limits: { guestHomeRetentionEnabled: true, guestHomeRetentionDays: 7 },
        now: NOW,
      });

      expect(result.removedGuestDirs).toBe(0);
      expect(result.removedFiles).toBe(0);
      expect(await exists(outsideRollout)).toBe(true);
      expect(await exists(outsideLogDb)).toBe(true);
    } finally {
      await fs.rm(outsideCodex, { recursive: true, force: true });
    }
  });

  it('preserves active Pi session files when activeNativeIds contains full file paths', async () => {
    const guestDir = path.join(runsRoot, 'guest-homes', 'guest-pi-active');
    const activePiPath = path.join(guestDir, 'pi-sessions', 'workspace-1', 'pi-session-active.jsonl');
    const expiredPiPath = path.join(guestDir, 'pi-sessions', 'workspace-1', 'pi-session-old.jsonl');
    await writeAgedFile(activePiPath, 'active-pi-history', 45);
    await writeAgedFile(expiredPiPath, 'expired-pi-history', 45);

    const result = await pruneExpiredGuestHomes({
      runsRoot,
      limits: { guestHomeRetentionEnabled: true, guestHomeRetentionDays: 7 },
      activeGuestDirs: new Set(['guest-pi-active']),
      activeNativeIds: new Set([activePiPath]),
      now: NOW,
    });

    expect(result.removedGuestDirs).toBe(0);
    expect(result.removedFiles).toBe(1);
    expect(await exists(activePiPath)).toBe(true);
    expect(await exists(expiredPiPath)).toBe(false);
  });

  it('re-checks live active scopes inside the guest-home lock so a resuming task is never deleted mid-sweep', async () => {
    const guestName = 'guest-resuming-race';
    const guestDir = path.join(runsRoot, 'guest-homes', guestName);
    const resumingFile = path.join(guestDir, 'pi-sessions', 'ws', 'resumed-session.jsonl');
    const dbFile = path.join(guestDir, 'codex', 'state_5.sqlite');
    await writeAgedFile(resumingFile, 'resuming-history', 30);
    await writeAgedFile(dbFile, 'state', 30);

    const activeGuestDirs = new Set<string>();
    const activeNativeIds = new Set<string>();

    const result = await pruneExpiredGuestHomes({
      runsRoot,
      limits: { guestHomeRetentionEnabled: true, guestHomeRetentionDays: 7 },
      readActiveGuestScopes: () => ({ guestDirs: activeGuestDirs, nativeIds: activeNativeIds }),
      withGuestHomeLock: async (dirName, fn) => {
        if (dirName === guestName) {
          activeGuestDirs.add(guestName);
          activeNativeIds.add(resumingFile);
        }
        return fn();
      },
      now: NOW,
    });

    expect(result.removedGuestDirs).toBe(0);
    expect(result.removedFiles).toBe(0);
    expect(await exists(guestDir)).toBe(true);
    expect(await exists(resumingFile)).toBe(true);
    expect(await exists(dbFile)).toBe(true);
  });

  it('sweeper runs on trigger when enabled, coalesces concurrent triggers, and stops after dispose', async () => {
    const staleFile = path.join(runsRoot, 'guest-homes', 'guest-sweep-01', 'codex', 'sessions', '2026', '01', '01', 'rollout.jsonl');
    await writeAgedFile(staleFile, 'old', 40);

    let limits = { ...DEFAULT_REMOTE_AGENT_LIMITS };
    const log = { info: vi.fn(), warn: vi.fn() };
    const sweeper = createGuestHomeRetentionSweeper({
      runsRoot,
      readLimits: () => limits,
      activeGuestScopes: () => ({ guestDirs: new Set(), nativeIds: new Set() }),
      now: () => NOW,
      initialDelayMs: 60_000,
      intervalMs: 60_000,
      log,
    });

    try {
      expect(await sweeper.trigger()).toBeNull();
      expect(await exists(staleFile)).toBe(true);

      limits = { ...DEFAULT_REMOTE_AGENT_LIMITS, guestHomeRetentionEnabled: true, guestHomeRetentionDays: 7 };
      const [first, second] = await Promise.all([sweeper.trigger(), sweeper.trigger()]);
      expect(first?.removedGuestDirs).toBe(1);
      expect(second).toBe(first);
      expect(await exists(staleFile)).toBe(false);
      expect(log.info).toHaveBeenCalledTimes(1);
    } finally {
      sweeper.dispose();
    }

    expect(await sweeper.trigger()).toBeNull();
  });

  it('skips and warns when remote-agent itself is a symlink or Windows junction pointing outside', async () => {
    const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ret-linked-runs-'));
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ret-outside-runs-'));
    try {
      const outsideFile = path.join(outsideDir, 'guest-homes', 'project-a', 'codex', 'sessions', '2026', '01', 'old.jsonl');
      await writeAgedFile(outsideFile, 'keep-outside-runs', 100);
      const linkedRunsRoot = path.join(profileDir, 'remote-agent');
      await fs.symlink(outsideDir, linkedRunsRoot, process.platform === 'win32' ? 'junction' : 'dir');

      const log = { info: vi.fn(), warn: vi.fn() };
      const result = await pruneExpiredGuestHomes({
        runsRoot: linkedRunsRoot,
        limits: { guestHomeRetentionEnabled: true, guestHomeRetentionDays: 1 },
        now: NOW,
        log,
      });

      expect(result.skipped).toBe(true);
      expect(result.removedGuestDirs).toBe(0);
      expect(result.removedFiles).toBe(0);
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(await exists(outsideFile)).toBe(true);
    } finally {
      await fs.rm(profileDir, { recursive: true, force: true });
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('skips and warns when remote-agent/guest-homes is a symlink or Windows junction pointing outside', async () => {
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ret-outside-gh-'));
    try {
      const outsideFile = path.join(outsideDir, 'project-b', 'codex', 'sessions', '2026', '01', 'old.jsonl');
      await writeAgedFile(outsideFile, 'keep-outside-guest-homes', 100);
      const linkedGuestHomes = path.join(runsRoot, 'guest-homes');
      await fs.symlink(outsideDir, linkedGuestHomes, process.platform === 'win32' ? 'junction' : 'dir');

      const log = { info: vi.fn(), warn: vi.fn() };
      const result = await pruneExpiredGuestHomes({
        runsRoot,
        limits: { guestHomeRetentionEnabled: true, guestHomeRetentionDays: 1 },
        now: NOW,
        log,
      });

      expect(result.skipped).toBe(true);
      expect(result.removedGuestDirs).toBe(0);
      expect(result.removedFiles).toBe(0);
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(await exists(outsideFile)).toBe(true);
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('re-checks owned roots before deleting each guest dir so a mid-sweep link swap never deletes outside files', async () => {
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ret-swap-outside-'));
    const backupDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ret-swap-backup-'));
    try {
      const guestHomesRoot = path.join(runsRoot, 'guest-homes');
      const localFile = path.join(guestHomesRoot, 'guest-swap', 'codex', 'sessions', '2026', '01', 'old.jsonl');
      const outsideFile = path.join(outsideDir, 'guest-swap', 'codex', 'sessions', '2026', '01', 'old.jsonl');
      await writeAgedFile(localFile, 'local-old', 100);
      await writeAgedFile(outsideFile, 'precious-outside', 100);

      const log = { info: vi.fn(), warn: vi.fn() };
      let swapped = false;
      const result = await pruneExpiredGuestHomes({
        runsRoot,
        limits: { guestHomeRetentionEnabled: true, guestHomeRetentionDays: 1 },
        now: NOW,
        log,
        withGuestHomeLock: async (_name, fn) => {
          if (!swapped) {
            swapped = true;
            await fs.rename(guestHomesRoot, path.join(backupDir, 'orig-guest-homes'));
            await fs.symlink(outsideDir, guestHomesRoot, process.platform === 'win32' ? 'junction' : 'dir');
          }
          return fn();
        },
      });

      expect(swapped).toBe(true);
      expect(result.removedGuestDirs).toBe(0);
      expect(result.removedFiles).toBe(0);
      expect(log.warn).toHaveBeenCalled();
      expect(await exists(outsideFile)).toBe(true);
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
      await fs.rm(backupDir, { recursive: true, force: true });
    }
  });

  it('stops mid-inspection when canContinue turns false, leaves all files intact with zero errors, and cleans on next run', async () => {
    const guestDir = path.join(runsRoot, 'guest-homes', 'guest-inspect-stop');
    const fileA = path.join(guestDir, 'a.jsonl');
    const fileB = path.join(guestDir, 'b.jsonl');
    await writeAgedFile(fileA, 'old-a', 30);
    await writeAgedFile(fileB, 'old-b', 30);

    let keepGoing = true;
    const inspectedChildren: string[] = [];
    const stoppedResult = await pruneExpiredGuestHomes({
      runsRoot,
      limits: { guestHomeRetentionEnabled: true, guestHomeRetentionDays: 7 },
      now: NOW,
      canContinue: () => keepGoing,
      inspectLstat: async targetPath => {
        if (targetPath.startsWith(`${guestDir}${path.sep}`)) {
          inspectedChildren.push(targetPath);
          if (inspectedChildren.length === 1) keepGoing = false;
        }
        return fs.lstat(targetPath);
      },
    });

    expect(inspectedChildren).toHaveLength(1);
    expect(stoppedResult.removedGuestDirs).toBe(0);
    expect(stoppedResult.removedFiles).toBe(0);
    expect(stoppedResult.errors).toBe(0);
    expect(await exists(fileA)).toBe(true);
    expect(await exists(fileB)).toBe(true);

    const resumedResult = await pruneExpiredGuestHomes({
      runsRoot,
      limits: { guestHomeRetentionEnabled: true, guestHomeRetentionDays: 7 },
      now: NOW,
    });

    expect(resumedResult.removedGuestDirs).toBe(1);
    expect(resumedResult.errors).toBe(0);
    expect(await exists(guestDir)).toBe(false);
  });

  it('preserves fresh empty subdirectories while removing expired empty ones during subtree pruning', async () => {
    const guestDir = path.join(runsRoot, 'guest-homes', 'guest-empty-dirs');
    const freshEmptyDir = path.join(guestDir, 'codex', 'sessions', '2026', '05');
    const expiredEmptyDir = path.join(guestDir, 'codex', 'sessions', '2025', '01');
    const freshFile = path.join(guestDir, 'codex', 'sessions', '2026', '05-keep', 'live.jsonl');
    await writeAgedFile(freshFile, 'live', 0);
    await fs.mkdir(freshEmptyDir, { recursive: true });
    await fs.mkdir(expiredEmptyDir, { recursive: true });
    const freshMtime = new Date(NOW);
    const expiredMtime = new Date(NOW - 30 * 24 * 60 * 60 * 1000);
    await fs.utimes(freshEmptyDir, freshMtime, freshMtime);
    await fs.utimes(expiredEmptyDir, expiredMtime, expiredMtime);

    const result = await pruneExpiredGuestHomes({
      runsRoot,
      limits: { guestHomeRetentionEnabled: true, guestHomeRetentionDays: 7 },
      now: NOW,
    });

    expect(result.errors).toBe(0);
    expect(await exists(freshEmptyDir)).toBe(true);
    expect(await exists(expiredEmptyDir)).toBe(false);
    expect(await exists(freshFile)).toBe(true);
  });
});
