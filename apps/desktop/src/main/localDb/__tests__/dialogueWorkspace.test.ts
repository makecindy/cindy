import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({
  directory: '',
  isCustomized: false,
}));

vi.mock('../../dialogue-workspace-settings.js', () => ({
  dialogueWorkspaceRoots: () => (settings.directory ? [settings.directory] : []),
  readDialogueWorkspaceSettings: () => ({ ...settings }),
}));

import { dialogueWorkspaceDayKey, ensureDialogueWorkspaceDirAsync } from '../dialogueWorkspace.js';

describe('ensureDialogueWorkspaceDirAsync', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-dialogue-ws-'));
    settings.directory = path.join(tmpRoot, 'dialogues');
    settings.isCustomized = false;
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('creates day and leaf directories, reports leaf identity on creation, and reuses real directories', async () => {
    const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
    const created: Array<{ dir: string; ino: bigint }> = [];
    const dir = await ensureDialogueWorkspaceDirAsync('sess-1', nowMs, (leaf, identity) => {
      created.push({ dir: leaf, ino: identity.ino });
    });
    expect(dir).toBe(path.join(settings.directory, dialogueWorkspaceDayKey(nowMs), 'sess-1'));
    expect(fs.lstatSync(dir).isDirectory()).toBe(true);
    expect(created).toHaveLength(1);
    expect(created[0]?.dir).toBe(dir);

    const reused = await ensureDialogueWorkspaceDirAsync('sess-1', nowMs, (leaf, identity) => {
      created.push({ dir: leaf, ino: identity.ino });
    });
    expect(reused).toBe(dir);
    expect(created).toHaveLength(1);
  });

  it('rejects symbolic links at the leaf or day directory instead of reusing linked targets', async () => {
    const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
    const dayKey = dialogueWorkspaceDayKey(nowMs);
    const targetDir = path.join(tmpRoot, 'external-target');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.mkdirSync(path.join(settings.directory, dayKey), { recursive: true });
    fs.symlinkSync(targetDir, path.join(settings.directory, dayKey, 'linked-leaf'), 'dir');

    await expect(ensureDialogueWorkspaceDirAsync('linked-leaf', nowMs)).rejects.toMatchObject({ code: 'EEXIST' });

    const linkedDayRoot = path.join(tmpRoot, 'linked-root');
    fs.mkdirSync(linkedDayRoot, { recursive: true });
    fs.symlinkSync(targetDir, path.join(linkedDayRoot, dayKey), 'dir');
    settings.directory = linkedDayRoot;
    settings.isCustomized = true;

    await expect(ensureDialogueWorkspaceDirAsync('sess-under-link', nowMs)).rejects.toMatchObject({ code: 'EEXIST' });
  });

  it('rechecks authorization before each mkdir and stops creating subsequent directories when revoked', async () => {
    const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
    const dayKey = dialogueWorkspaceDayKey(nowMs);
    const dayDir = path.join(settings.directory, dayKey);
    const leafDir = path.join(dayDir, 'sess-revoked');
    let checks = 0;
    const assertAuthorized = () => {
      checks += 1;
      if (checks === 4) {
        throw Object.assign(new Error('account switched'), { code: 'OWNER_CHANGED' });
      }
    };

    await expect(ensureDialogueWorkspaceDirAsync('sess-revoked', nowMs, undefined, assertAuthorized))
      .rejects.toMatchObject({ code: 'OWNER_CHANGED' });

    expect(fs.existsSync(dayDir)).toBe(true);
    expect(fs.existsSync(leafDir)).toBe(false);
  });
});
