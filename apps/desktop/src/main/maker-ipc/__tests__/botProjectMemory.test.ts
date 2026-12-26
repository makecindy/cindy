import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, expect, it } from 'vitest';

import { memoryScopeDirName, resolveMemoryScopeKey } from '@cindy/maker-core';

import { botProfileDir, botProfileMemoryDir } from '../botProfileFolder.js';
import {
  TEAMMATE_MEMORY_MOVE_RECEIPT_FILE,
  TEAMMATE_V2_RECEIPT_FILE,
  readTeammateMemories,
  readTeammateMemory,
  teammateMemoryDirs,
  teammateProjectMemoryDir,
  teammateWorkspaceDir,
  teammateProjectMemoryStorageDir,
} from '../botProjectMemory.js';

let root = '';
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = ''; });

async function put(dir: string, name: string, content: string) {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, name), content, 'utf8');
}

it('uploads a V2 teammate\'s project memories, with not-yet-copied earlier ones only until the move and upgrade finished', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'teammate-memory-'));
  const workspace = teammateWorkspaceDir(root, 'bot_mia');
  await mkdir(workspace, { recursive: true });
  const project = teammateProjectMemoryDir(workspace);
  expect(project).toBe(path.join(workspace, '.cindy', 'memory'));
  await put(project, 'user_tea.md', 'project version');
  await put(project, 'MEMORY.md', 'index');
  await put(project, 'README.md', 'portable memory format guide');
  const outside = path.join(root, 'maker-memory', memoryScopeDirName(await resolveMemoryScopeKey(workspace)));
  await put(outside, 'meta.json', JSON.stringify({ absPath: workspace }));
  await put(outside, 'user_tea.md', 'outside version');
  await put(outside, 'feedback_tone.md', 'not moved yet');
  await put(botProfileMemoryDir(root, 'bot_mia'), 'user_tea.md', 'old version');
  await put(botProfileMemoryDir(root, 'bot_mia'), 'project_launch.md', 'not copied yet');
  await put(botProfileMemoryDir(root, 'bot_mia'), 'USER.md', 'profile');
  const read = async (projectMode: boolean) =>
    Object.fromEntries((await readTeammateMemories(await teammateMemoryDirs(root, 'bot_mia', projectMode))).map(m => [m.filename, m.content]));

  expect(await read(false)).toEqual({ 'user_tea.md': 'old version', 'project_launch.md': 'not copied yet' });
  expect(await read(true)).toEqual({
    'MEMORY.md': 'index', 'user_tea.md': 'project version', 'feedback_tone.md': 'not moved yet', 'project_launch.md': 'not copied yet',
  });
  await writeFile(path.join(botProfileDir(root, 'bot_mia'), TEAMMATE_V2_RECEIPT_FILE), '{}');
  expect(await read(true)).toEqual({ 'MEMORY.md': 'index', 'user_tea.md': 'project version', 'feedback_tone.md': 'not moved yet' });
  await writeFile(path.join(botProfileDir(root, 'bot_mia'), TEAMMATE_MEMORY_MOVE_RECEIPT_FILE), '{}');
  expect(await read(true)).toEqual({ 'MEMORY.md': 'index', 'user_tea.md': 'project version' });
});

it('retains the teammate’s own notes when the legacy directory has no owner', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'teammate-memory-'));
  const workspace = teammateWorkspaceDir(root, 'bot_mia');
  const outside = path.join(root, 'maker-memory', memoryScopeDirName(await resolveMemoryScopeKey(workspace)));
  await put(teammateProjectMemoryDir(workspace), 'user_tea.md', 'own');
  await put(outside, 'project_foreign.md', 'unverified');
  const dirs = await teammateMemoryDirs(root, 'bot_mia', true);
  expect(await readTeammateMemories(dirs)).toEqual([{ filename: 'user_tea.md', content: 'own' }]);
});

it('does not import a different project through the legacy workspace directory', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'teammate-memory-'));
  const workspace = teammateWorkspaceDir(root, 'bot_mia');
  const pendingDirs = await teammateMemoryDirs(root, 'bot_mia', true);
  const outside = path.join(root, 'maker-memory', memoryScopeDirName(await resolveMemoryScopeKey(workspace)));
  await put(outside, 'meta.json', JSON.stringify({ absPath: workspace }));
  await put(outside, 'project_foreign.md', 'original');
  const existing = await teammateMemoryDirs(root, 'bot_mia', true);
  expect(await readTeammateMemory(existing, 'project_foreign.md')).toBe('original');
  await rm(outside, { recursive: true });
  const other = path.join(root, 'bots-bot_mia-workspace');
  await put(outside, 'meta.json', JSON.stringify({ absPath: other }));
  await put(outside, 'project_foreign.md', 'another project');
  expect(await readTeammateMemories(pendingDirs)).toEqual([]);
  expect(await readTeammateMemory(existing, 'project_foreign.md')).toBeNull();
  expect(await readTeammateMemories(existing)).toEqual([]);
  expect(await readTeammateMemories(await teammateMemoryDirs(root, 'bot_mia', true))).toEqual([]);
});

it('refuses to read a project memory folder that is a link', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'teammate-memory-link-'));
  const workspace = teammateWorkspaceDir(root, 'bot_mia');
  const outside = path.join(root, 'outside');
  await put(outside, 'user_notes.md', 'private');
  await mkdir(path.join(workspace, '.cindy'), { recursive: true });
  await symlink(outside, teammateProjectMemoryDir(workspace), process.platform === 'win32' ? 'junction' : 'dir');
  await expect(teammateMemoryDirs(root, 'bot_mia', true)).rejects.toThrow('link');
});

it('reads and writes V2 project memory through a relocated workspace root', async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'teammate-memory-moved-'));
  const owner = path.join(root, 'owners', 'owner');
  const workspace = teammateWorkspaceDir(owner, 'bot_mia');
  const target = path.join(root, 'data-disk');
  await put(path.join(target, '.cindy', 'memory'), 'project_notes.md', 'moved memory');
  await mkdir(path.dirname(workspace), { recursive: true });
  await symlink(target, workspace, process.platform === 'win32' ? 'junction' : 'dir');
  const memory = teammateProjectMemoryStorageDir(workspace, owner);
  expect(memory).toBe(teammateProjectMemoryDir(workspace));
  expect(await readTeammateMemories([memory!])).toEqual([{ filename: 'project_notes.md', content: 'moved memory' }]);
  await put(memory!, 'project_later.md', 'after restart');
  expect(await readTeammateMemories([path.join(target, '.cindy', 'memory')])).toEqual([
    { filename: 'project_later.md', content: 'after restart' }, { filename: 'project_notes.md', content: 'moved memory' },
  ]);
});
