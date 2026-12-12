import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { configureUserDataDir } from '../userDataPath';
import * as store from '../worktree/worktreeStore';
import type { WorktreeMeta } from '../worktree/types';

const restoreLostAdmission = 'restore lost admission';
const registered: WorktreeMeta = {
  sessionId: 'session', name: 'old', baseRepo: '/synthetic', path: '/synthetic/worktree',
  branch: 'branch', sourceBranch: 'main', createdAt: '2026-12-08T00:00:00Z', generation: 'g1',
};
const backupText = `${JSON.stringify({ worktrees: { [registered.sessionId]: registered } })}\n`;
const refuse = () => { throw new Error(restoreLostAdmission); };

describe('a registry write refused inside the real registry lock', () => {
  let profile = '';
  let file = '';
  const files = () => ({
    main: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null,
    backup: fs.existsSync(`${file}.bak`) ? fs.readFileSync(`${file}.bak`, 'utf8') : null,
  });

  beforeEach(() => {
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-worktree-restore-admission-'));
    file = path.join(profile, 'worktrees.json');
    configureUserDataDir(profile);
    fs.writeFileSync(`${file}.bak`, backupText);
  });

  afterEach(() => {
    fs.rmSync(profile, { recursive: true, force: true });
  });

  it.each(['set', 'del'] as const)('leaves a lone backup in place when the restore guard refuses %s', async (operation) => {
    await expect(operation === 'set'
      ? store.set(registered.sessionId, { ...registered, name: 'new' }, refuse)
      : store.del(registered.sessionId, undefined, refuse)).rejects.toThrow(restoreLostAdmission);

    expect(files()).toEqual({ main: null, backup: backupText });
  });

  it.each([
    ['g1', restoreLostAdmission],
    ['g0', 'Worktree registration changed before publication'],
  ] as const)('checks expected generation %s against the lone backup without restoring it', async (expectedGeneration, refusal) => {
    await expect(store.set(registered.sessionId, { ...registered, name: 'new' }, refuse, {
      syncDb: false, expectedGeneration,
    })).rejects.toThrow(refusal);

    expect(files()).toEqual({ main: null, backup: backupText });
  });

  it('publishes over the restored backup once the guard admits the write', async () => {
    const next = { ...registered, name: 'new' };

    await store.set(registered.sessionId, next, () => {}, { syncDb: false, expectedGeneration: 'g1' });

    expect(JSON.parse(files().main ?? '{}').worktrees).toEqual({ [registered.sessionId]: next });
  });
});
