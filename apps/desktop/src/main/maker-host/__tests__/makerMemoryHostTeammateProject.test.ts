import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ userData: '', maker: true }));
vi.mock('electron', () => ({ app: { getPath: () => h.userData } }));
vi.mock('../logger-adapter.js', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { desktopMakerLogger: logger };
});
vi.mock('../model-route-guard-live.js', () => ({ isAgentOneShotRouteDisabled: async () => false }));
vi.mock('../memory-settings-store.js', () => ({ readMemorySettings: () => ({ maker: h.maker }) }));
vi.mock('../../localDb/betterSqliteFactory.js', () => ({ createBetterSqliteDatabase: (file: string) => new Database(file) }));
vi.mock('../../appSessionState.js', () => ({
  dataOwnerStorageKey: () => 'owner-a',
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: 'user-1', generation: 1 }),
  isAppSessionBoundaryPending: () => false,
}));

import type { MakerMemoryManager } from '@cindy/maker-core';
import { createDesktopMakerMemoryManager } from '../maker-memory-host.js';
import { teammateWorkspaceDir } from '../../maker-ipc/botProjectMemory.js';

let manager: MakerMemoryManager | null = null;
beforeEach(async () => {
  h.userData = await mkdtemp(path.join(os.tmpdir(), 'teammate-memory-host-'));
  h.maker = true;
});
afterEach(async () => {
  manager?.dispose();
  manager = null;
  await rm(h.userData, { recursive: true, force: true });
});

const record = { type: 'user' as const, name: 'tea', title: 'Tea', description: 'Likes green tea', body: 'Green tea, no sugar.' };

it('keeps a teammate project\'s memory inside the project, an ordinary project\'s outside, on the teammate\'s own switch', async () => {
  const ownerRoot = path.join(h.userData, 'owners', 'owner-a');
  const teammate = teammateWorkspaceDir(ownerRoot, 'bot_mia');
  const ordinary = path.join(h.userData, 'code', 'app');
  await mkdir(teammate, { recursive: true });
  await mkdir(ordinary, { recursive: true });
  manager = createDesktopMakerMemoryManager();

  await (await manager.getStore(teammate)).write(record);
  await (await manager.getStore(ordinary)).write(record);
  expect(await readdir(path.join(teammate, '.cindy', 'memory'))).toContain('user_tea.md');
  const external = await readdir(path.join(ownerRoot, 'maker-memory'));
  expect(external).toHaveLength(1);
  expect(await readdir(path.join(ownerRoot, 'maker-memory', external[0]!))).toContain('user_tea.md');
  expect(existsSync(path.join(ordinary, '.cindy'))).toBe(false);

  manager.dispose();
  h.maker = false;
  manager = createDesktopMakerMemoryManager();
  expect((await (await manager.getStore(teammate)).list()).map(item => item.filename)).toEqual(['user_tea.md']);
  await expect(manager.getStore(ordinary)).rejects.toThrow(/disabled/);
});

it('refuses a teammate memory folder that is a link', async () => {
  const ownerRoot = path.join(h.userData, 'owners', 'owner-a');
  const teammate = teammateWorkspaceDir(ownerRoot, 'bot_mia');
  const elsewhere = path.join(h.userData, 'elsewhere');
  await mkdir(path.join(teammate, '.cindy'), { recursive: true });
  await mkdir(elsewhere, { recursive: true });
  await symlink(elsewhere, path.join(teammate, '.cindy', 'memory'), 'junction');
  manager = createDesktopMakerMemoryManager();

  await expect(manager.getStore(teammate)).rejects.toThrow(/link/);
  expect(await readdir(elsewhere)).toEqual([]);
});
