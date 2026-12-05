// Unit tier: real settings persistence for project-level Do-Not-Disturb must preserve
// other projects, isolate account owners, normalize worktrees, and exclude dialogue sessions.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ root: '', owner: 'a' }));
vi.mock('../appSessionState.js', () => ({
  activeOwnerScopeKey: () => h.owner,
  ownerScopedUserDataPath: (file: string) => path.join(h.root, h.owner, file),
}));
vi.mock('../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import {
  isProjectKeyMutedSync,
  isSessionProjectMutedSync,
  readMutedProjects,
  sessionHostProjectKey,
  setProjectNotificationsMuted,
} from '../projectNotificationMuteStore';

beforeAll(() => {
  h.root = mkdtempSync(path.join(os.tmpdir(), 'cindy-project-mutes-'));
});
afterAll(() => rmSync(h.root, { recursive: true, force: true }));

it('persists owner-scoped muted projects, matches worktrees and SSH hosts, and excludes dialogue', async () => {
  await setProjectNotificationsMuted('local:/repo/one', true);
  await setProjectNotificationsMuted('remote:ssh-a:/srv/app', true);

  expect(readMutedProjects()).toEqual(['local:/repo/one', 'remote:ssh-a:/srv/app']);
  expect(isProjectKeyMutedSync('local:/repo/one')).toBe(true);
  expect(isProjectKeyMutedSync('local:/repo/one/.cindy-worktrees/branch')).toBe(true);
  expect(isProjectKeyMutedSync('local:/repo/two')).toBe(false);

  expect(isSessionProjectMutedSync({ workingDir: '/repo/one' })).toBe(true);
  expect(isSessionProjectMutedSync({ workingDir: '/repo/one/.worktrees/t1' })).toBe(true);
  expect(isSessionProjectMutedSync({ workingDir: '/srv/app', remoteHostId: 'ssh-a' })).toBe(true);
  expect(isSessionProjectMutedSync({ workingDir: '/srv/app', remoteHostId: 'ssh-b' })).toBe(false);
  expect(isSessionProjectMutedSync({ workingDir: '/repo/one', workspaceKind: 'dialogue' })).toBe(false);
  expect(sessionHostProjectKey({ workingDir: '/repo/one', workspaceKind: 'dialogue' })).toBeNull();

  // Unmute only the selected project.
  await setProjectNotificationsMuted('local:/repo/one', false);
  expect(readMutedProjects()).toEqual(['remote:ssh-a:/srv/app']);
  expect(isProjectKeyMutedSync('local:/repo/one')).toBe(false);
  expect(isProjectKeyMutedSync('remote:ssh-a:/srv/app')).toBe(true);

  // Isolate across account owners.
  h.owner = 'b';
  expect(readMutedProjects()).toEqual([]);
  expect(isProjectKeyMutedSync('remote:ssh-a:/srv/app')).toBe(false);
  await setProjectNotificationsMuted('local:/owner-b', true);
  h.owner = 'a';
  expect(readMutedProjects()).toEqual(['remote:ssh-a:/srv/app']);
});

it('rejects controller-local or malformed project keys before persisting', async () => {
  await expect(setProjectNotificationsMuted('device:other:/repo', true)).rejects.toThrow('INVALID_PARAMS');
  await expect(setProjectNotificationsMuted('not-a-key', true)).rejects.toThrow('INVALID_PARAMS');
});
