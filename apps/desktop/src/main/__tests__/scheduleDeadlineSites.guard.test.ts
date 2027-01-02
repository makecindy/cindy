import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const sites: Array<{ file: string; helper: 'scheduleUnrefDeadline' | 'scheduleUnrefTimeout' }> = [
  { file: '../device-link/subscriptions.ts', helper: 'scheduleUnrefDeadline' },
  { file: '../device-link/offlinePushQueue.ts', helper: 'scheduleUnrefDeadline' },
  { file: '../device-link/chatThumbnail.ts', helper: 'scheduleUnrefDeadline' },
  { file: '../agent-island/service.ts', helper: 'scheduleUnrefDeadline' },
  { file: '../maker-ipc/chatWorkPolling.ts', helper: 'scheduleUnrefDeadline' },
  { file: '../maker-ipc/chatServerThreads.ts', helper: 'scheduleUnrefDeadline' },
  { file: '../maker-ipc/chatServer.ts', helper: 'scheduleUnrefDeadline' },
  { file: '../git-context/prFollowWatch.ts', helper: 'scheduleUnrefDeadline' },
  { file: '../scheduler-host/webhook/remote.ts', helper: 'scheduleUnrefDeadline' },
  { file: '../host-settings/snapshotPublisher.ts', helper: 'scheduleUnrefDeadline' },
  { file: '../local-network/index.ts', helper: 'scheduleUnrefDeadline' },
  { file: '../device-link/agentNetNode.ts', helper: 'scheduleUnrefTimeout' },
  { file: '../device-link/agentNetRuntime.ts', helper: 'scheduleUnrefTimeout' },
  { file: '../device-link/agentNetLinkedShares.ts', helper: 'scheduleUnrefTimeout' },
  { file: '../device-link/agentNetSharing.ts', helper: 'scheduleUnrefTimeout' },
  { file: '../authManager.ts', helper: 'scheduleUnrefTimeout' },
];

describe('main-process safe delay scheduling wiring', () => {
  it.each(sites)('$file routes its self-rescheduling timer through the shared deadline helper', ({ file, helper }) => {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    expect(source).toMatch(/from '[^']*utils\/scheduleDeadline(?:\.js)?'/);
    expect(source).toContain(`${helper}(`);
  });

  it('keeps the upstream-fixed worktree schedulers on the shared helper', () => {
    for (const file of ['../worktree/multiboxAutoUpdate.ts', '../worktree/recycleMaintenanceCore.ts']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
      expect(source).toMatch(/from '[^']*utils\/scheduleDeadline(?:\.js)?'/);
      expect(source).toContain('scheduleUnrefTimeout(');
    }
  });

  it('leaves no raw setTimeout in modules that only used wall-clock self-rescheduling timers', () => {
    for (const file of [
      '../device-link/subscriptions.ts',
      '../device-link/offlinePushQueue.ts',
      '../maker-ipc/chatWorkPolling.ts',
      '../maker-ipc/chatServerThreads.ts',
    ]) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
      expect(source).not.toMatch(/\bsetTimeout\s*\(/);
    }
  });
});
