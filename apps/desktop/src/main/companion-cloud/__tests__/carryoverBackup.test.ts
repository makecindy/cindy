import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { teammateWorkspaceDir } from '../../maker-ipc/botProjectMemory.js';
import { createCompanionCloudHostCore, type CompanionCloudHostPorts } from '../hostCore.js';
import { materializeCompanion } from '../materialize.js';
import { readProjectValues } from '../project.js';
import { createCompanionProjectIo } from '../projectHostCore.js';
import { COMPANION_PROJECT_CARRYOVER_KEY as key } from '../uploader.js';
import { fakeApi, fakeLocal, memoryState } from './fakes.js';

const owner = vi.hoisted(() => ({ root: '' }));
vi.mock('../../appSessionState.js', async original => ({
  ...await original<typeof import('../../appSessionState.js')>(),
  ownerScopedUserDataPath: (...parts: string[]) => path.join(owner.root, ...parts),
}));
vi.mock('../../localDb/botProjectMode.js', () => ({ readTeammateProjectMode: async () => true }));

const actor = { id: 'actor-1', externalId: 'bot_mia', name: 'Mia', avatar: null };
const backupName = 'project-CARRYOVER.md';
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'carryover-'));
  roots.push(root);
  owner.root = root;
  const workspace = teammateWorkspaceDir(root, actor.externalId);
  await fs.mkdir(workspace, { recursive: true });
  const projectIo = createCompanionProjectIo({
    prepareProject: async () => workspace,
    loader: () => { throw new Error('unexpected loader'); },
    scheduler: () => { throw new Error('unexpected scheduler'); },
  });
  const { backupHome, applyProjectCarryover } = createCompanionCloudHostCore({ projectIo } as CompanionCloudHostPorts).materializer!;
  const local = fakeLocal({ backupHome, applyProjectCarryover });
  local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
  const { state } = memoryState();
  const restore = (content: string | null) => {
    const { api } = fakeApi(route => route === '/preferences' ? [
      { key: 'companion.profile.v1', value: { name: 'Mia', description: 'helper', soul: 'I am Mia', systemPrompt: 'custom', user: 'Me' }, revision: 1 },
      { key, value: content === null ? null : { content }, revision: 2 },
    ] : []);
    return materializeCompanion({ api, actor, host: local.host, state, roomId: async () => '10000000-0000-4000-8000-000000000001',
      fence: { assertCurrent() { if (owner.root !== root) throw new Error('OWNER_CHANGED'); } } });
  };
  return { root, workspace, projectIo, restore, file: path.join(workspace, 'CARRYOVER.md') };
}

it('backs up only the local carryover bytes before replacing them', async () => {
  const f = await fixture();
  const old = Buffer.from('旧稿\r\n\r\n');
  await fs.writeFile(f.file, old);
  await fs.writeFile(path.join(f.workspace, 'unrelated'), 'private');
  const { backup } = await f.restore('cloud');
  expect(await fs.readFile(f.file, 'utf8')).toBe('cloud');
  expect(await fs.readdir(backup!)).toEqual([backupName]);
  expect(await fs.readFile(path.join(backup!, backupName))).toEqual(old);
  expect(await readProjectValues(actor.externalId, f.projectIo, null)).toEqual([{ key, value: { content: 'cloud' } }]);
});

it('stops on a failed copy, allows retry and accepts a missing first draft', async () => {
  const f = await fixture();
  await fs.writeFile(f.file, 'local');
  vi.spyOn(fs, 'copyFile').mockRejectedValueOnce(Object.assign(new Error('copy failed'), { code: 'EIO' }));
  await expect(f.restore('cloud')).rejects.toThrow('copy failed');
  expect(await fs.readFile(f.file, 'utf8')).toBe('local');
  const { backup } = await f.restore('cloud');
  expect(await fs.readFile(path.join(backup!, backupName), 'utf8')).toBe('local');
  const first = await fixture();
  await first.restore('first');
  expect(await fs.readFile(first.file, 'utf8')).toBe('first');
});

it('does not copy from a switched owner and preserves unchanged or tombstoned drafts on retry', async () => {
  const b = await fixture();
  const a = await fixture();
  await fs.writeFile(a.file, 'A');
  await fs.writeFile(b.file, 'B');
  await fs.writeFile(path.join(b.workspace, 'AGENTS.md'), 'B rules');
  const cp = fs.cp;
  vi.spyOn(fs, 'cp').mockImplementationOnce(async (...args) => {
    await cp(...args);
    owner.root = b.root;
  });
  await expect(a.restore('cloud')).rejects.toThrow('OWNER_CHANGED');
  expect(await fs.readFile(b.file, 'utf8')).toBe('B');
  expect(await fs.readFile(a.file, 'utf8')).toBe('A');
  const backups = path.join(a.root, 'companion-cloud-backups');
  for (const dir of await fs.readdir(backups)) expect(await fs.readdir(path.join(backups, dir))).toEqual([]);
  owner.root = a.root;
  const write = vi.spyOn(a.projectIo, 'writeCarryover');
  const { backup } = await a.restore('A');
  expect(await fs.readFile(path.join(backup!, backupName), 'utf8')).toBe('A');
  await a.restore(null);
  expect(write).not.toHaveBeenCalled();
  expect(await fs.readFile(a.file, 'utf8')).toBe('A');
});
