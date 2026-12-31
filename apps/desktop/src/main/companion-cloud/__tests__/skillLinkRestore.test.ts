import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { botSkillsDir, saveBotSkillSource } from '../../maker-ipc/botSkillStore.js';
import { createCompanionCloudHostCore } from '../hostCore.js';
import { materializeCompanion } from '../materialize.js';
import { fakeApi, fakeLocal, memoryState } from './fakes.js';
import { createCompanionUploader, valueHash } from '../uploader.js';

let root: string;
vi.mock('../../appSessionState.js', () => ({
  isAppSessionBoundaryPending: () => false,
  activeOwnerScopeKey: () => 'test',
  ownerScopedUserDataPath: (...parts: string[]) => path.join(root, ...parts),
}));
vi.mock('../../maker-ipc/botProfileFolder.js', () => ({ migrateBotSkillsIntoProfileFolder: async () => {} }));
vi.mock('../../maker-ipc/botWorkspaceRuntime.js', () => ({ readTeammateProjectMode: async () => false }));
vi.mock('../../userDataPath.js', () => ({ getUserDataDir: () => root }));

it.each(['directory', 'manual', 'source link', 'attachment', 'broken', 'rename', 'broken rename', 'ordinary rename', 'backup failure', 'write failure', 'ordinary'])(
  'restores a companion without changing linked files (%s)', async mode => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'skill-restore-'));
    const bot = 'bot_mia';
    const skills = botSkillsDir(root, bot);
    const slot = path.join(skills, 'brew');
    const outside = path.join(root, 'target');
    const target = mode.startsWith('broken') ? path.join(root, 'missing') : outside;
    const snapshot = async () => Promise.all((await fs.readdir(outside)).sort().map(async name =>
      [name, await fs.readFile(path.join(outside, name))]));
    try {
      await fs.mkdir(skills, { recursive: true });
      await fs.mkdir(outside);
      await fs.writeFile(path.join(outside, 'SKILL.md'), '---\nname: brew\ndescription: test\nupdatedAt: now\n---\noriginal');
      await fs.writeFile(path.join(outside, 'extra.txt'), 'keep');
      await fs.writeFile(path.join(outside, 'notes.txt'), Buffer.from([0, 255, 10]));
      const before = await snapshot();
      if (mode === 'source link') {
        await fs.mkdir(slot);
        await fs.symlink(path.join(outside, 'SKILL.md'), path.join(slot, 'SKILL.md'), 'file');
      } else if (mode === 'attachment' || mode.startsWith('ordinary')) {
        await saveBotSkillSource(root, bot, 'brew', 'local');
        if (mode === 'attachment') await fs.symlink(path.join(outside, 'notes.txt'), path.join(slot, 'notes.txt'));
        else await fs.writeFile(path.join(slot, 'extra.txt'), 'obsolete');
      } else await fs.symlink(target, slot, process.platform === 'win32' ? 'junction' : 'dir');
      const key = 'companion.skill.v1:brew';
      const remove = mode.endsWith('rename') || mode === 'backup failure';
      const prefs = [
        { key: 'companion.profile.v1', value: { name: 'Mia', description: 'helper', soul: 'Mia', systemPrompt: 'custom', user: 'owner' } },
        { key, value: remove ? null : { slug: 'brew', content: 'cloud' } },
        { key: 'companion.skill-files.v1:brew', value: remove ? null : { files: [
          { path: 'notes.txt', mediaId: 'test', size: 0, sha256: createHash('sha256').update('').digest('hex') },
        ] } },
        { key: 'companion.skill.v1:new', value: { slug: 'new', content: 'new source' } },
      ];
      const { api } = fakeApi(route => route === '/preferences' ? prefs.map((p, i) => ({ ...p, revision: i + 1 })) : []);
      const { state } = memoryState();
      const { readSkill, saveSkill, removeSkill, applySkillFiles } = createCompanionCloudHostCore({} as never).materializer!;
      if (mode === 'directory') {
        await readSkill(bot, 'brew');
        expect(await snapshot()).toEqual(before);
      }
      const { host } = fakeLocal({ readSkill, saveSkill, removeSkill, applySkillFiles });
      const backups = path.join(root, 'companion-cloud-backups');
      if (mode === 'backup failure') await fs.writeFile(backups, 'not a directory');
      if (mode === 'write failure') {
        const write = fs.writeFile;
        vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
          if (data === 'cloud') throw new Error('disk full');
          return write(file, data, options);
        });
      }
      const restore = materializeCompanion({ api, host, state, actor: { id: 'actor', externalId: bot, name: 'Mia', avatar: null },
        roomId: async () => 'room', resilient: mode === 'manual', download: vi.fn() });
      if (mode.endsWith('failure')) await expect(restore).rejects.toThrow('RESTORE_INCOMPLETE');
      else await restore;
      expect(await snapshot()).toEqual(before);
      if (mode === 'backup failure') {
        expect(await fs.readlink(slot)).toBe(target);
        expect(state.bot(bot)?.prefs[key]).toBeUndefined();
        return;
      }
      if (!mode.startsWith('ordinary') && mode !== 'attachment') {
        const [file] = await fs.readdir(backups);
        expect(JSON.parse(await fs.readFile(path.join(backups, file!), 'utf8'))).toMatchObject({ target: mode === 'source link' ? path.join(outside, 'SKILL.md') : target });
      }
      if (mode === 'write failure') return;
      expect(await fs.readFile(path.join(skills, 'new', 'SKILL.md'), 'utf8')).toBe('new source');
      if (remove) await expect(fs.lstat(slot)).rejects.toMatchObject({ code: 'ENOENT' });
      else {
        expect((await fs.lstat(slot)).isDirectory()).toBe(true);
        expect((await fs.readdir(slot)).sort()).toEqual(['SKILL.md', 'notes.txt']);
        expect(await fs.readFile(path.join(slot, 'SKILL.md'), 'utf8')).toBe('cloud');
        expect((await fs.lstat(path.join(slot, 'notes.txt'))).isFile()).toBe(true);
      }
    } finally {
      vi.restoreAllMocks();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

it.each(['backup', 'source', 'files', 'prior local'])('keeps both cloud keys through a failed %s restore and upload', async failure => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'skill-retry-'));
  const bot = 'bot_mia';
  const actor = { id: 'actor', externalId: bot, name: 'Mia', avatar: null };
  const slot = path.join(botSkillsDir(root, bot), 'brew');
  const target = path.join(root, 'original');
  const original = '---\nname: Brew\ndescription: Coffee\nupdatedAt: now\n---\nrecipe';
  const source = 'companion.skill.v1:brew';
  const files = 'companion.skill-files.v1:brew';
  const manifest = { files: [{ path: 'notes.txt', mediaId: 'note', size: 0, sha256: createHash('sha256').update('').digest('hex') }] };
  const cloud = new Map<string, unknown>([
    ['companion.profile.v1', { name: 'Mia', description: 'helper', soul: 'Mia', systemPrompt: 'custom', user: 'owner' }],
    [source, { slug: 'brew', content: 'cloud' }], [files, manifest],
  ]);
  const { api } = fakeApi((route, method, data) => {
    if (route !== '/preferences') return [];
    if (method === 'GET') return [...cloud].map(([key, value]) => ({ key, value, revision: 1 }));
    const row = data as { key: string; value: unknown };
    cloud.set(row.key, row.value);
    return { revision: 2 };
  });
  const { state } = memoryState();
  state.update(bot, actor.id, entry => {
    for (const key of [source, files]) entry.prefs[key] = { local: true, hash: valueHash(cloud.get(key)), revision: 1 };
  });
  try {
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'SKILL.md'), original);
    const backup = path.join(root, 'companion-cloud-backups');
    if (failure === 'backup') {
      await fs.mkdir(slot, { recursive: true });
      await fs.symlink(path.join(target, 'SKILL.md'), path.join(slot, 'SKILL.md'), 'file');
      await fs.writeFile(backup, 'unavailable');
    } else {
      await fs.mkdir(path.dirname(slot), { recursive: true });
      await fs.symlink(target, slot, process.platform === 'win32' ? 'junction' : 'dir');
    }
    const core = createCompanionCloudHostCore({} as never);
    const { readSkill, saveSkill, applySkillFiles } = core.materializer!;
    const apply = vi.fn(applySkillFiles!);
    if (failure === 'files') apply.mockRejectedValueOnce(new Error('busy'));
    const { host } = fakeLocal({ readSkill, saveSkill, applySkillFiles: apply });
    const write = fs.writeFile;
    const spy = vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
      if ((failure === 'source' || failure === 'prior local') && data === 'cloud') throw new Error('disk full');
      return write(file, data, options);
    });
    const restore = () => materializeCompanion({ api, host, state, actor, roomId: async () => 'room', resilient: true, download: vi.fn() });
    if (failure === 'prior local') cloud.delete(files);
    await expect(restore()).resolves.toMatchObject({ notices: expect.arrayContaining(['partial_content']) });
    spy.mockRestore();
    const upload = createCompanionUploader({ api, state, readValues: async () => [
      { key: 'companion.profile.v1', value: cloud.get('companion.profile.v1') }, ...await core.readValues(bot, 'skills'),
    ] });
    await upload.syncBot(bot, actor.id);
    expect(await fs.readFile(path.join(target, 'SKILL.md'), 'utf8')).toBe(original);
    if (failure === 'prior local') {
      expect(cloud.has(files)).toBe(false);
      cloud.set(files, manifest);
    } else expect(cloud.get(files)).toEqual(manifest);
    expect(cloud.get(source)).toEqual({ slug: 'brew', content: 'cloud' });
    expect(state.bot(bot)?.restoreBlockedKeys?.sort()).toEqual([source, files].sort());
    if (failure !== 'files') expect(apply).not.toHaveBeenCalled();
    if (failure === 'backup') await fs.unlink(backup);
    if (failure === 'source') {
      cloud.delete(files);
      await restore();
      expect(state.bot(bot)?.restoreBlockedKeys?.sort()).toEqual([source, files].sort());
      cloud.set(files, manifest);
    }
    await restore();
    expect(state.bot(bot)?.restoreBlockedKeys).toBeUndefined();
    expect(await fs.readFile(path.join(slot, 'notes.txt'), 'utf8')).toBe('');
    expect(await fs.readFile(path.join(slot, 'SKILL.md'), 'utf8')).toBe('cloud');
  } finally {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  }
});
