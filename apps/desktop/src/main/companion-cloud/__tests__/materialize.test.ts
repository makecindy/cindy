import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_MEMORY_CONFIG, MemoryError, MemoryStorage, type MakerMemoryStore } from '@cindy/maker-core';
import { mergeCompanionWorkbench, readCompanionWorkbench } from '../../maker-ipc/botLinkedProjectStoreCore.js';
import { createBotMemoryService } from '../../maker-ipc/botMemoryService.js';
import { isSeparateSkillDirectory } from '../../maker-ipc/botSkillDirectoryIdentity.js';
import { applyBotSkillFiles, botSkillsDir, deleteBotSkill, importBotSkillDirectory, inspectSkillRestoreNames, listBotSkillSources, readBotSkillSource, saveBotSkillSource, setBotProjectSkillsDir } from '../../maker-ipc/botSkillStore.js';
import { describe, expect, it, vi } from 'vitest';
import { CompanionRestoreBlockedError, importCloudHistoryDetailed, importCloudHistoryMessages, materializeCompanion } from '../materialize.js';
import { createCompanionMirror, type CompanionMirrorCursor } from '../mirror.js';
import { createCompanionCloudState } from '../state.js';
import { createCompanionStore, storedValueHash } from '../store.js';
import { COMPANION_SESSION_CLEAR_KEY, COMPANION_WORKBENCH_KEY, createCompanionUploader, valueHash } from '../uploader.js';
import { BotSkillMigrationAdmissionError } from '../../maker-ipc/botSkillMigrationAdmission.js';
import { BotSkillStoreError } from '../../maker-ipc/botSkillStore.js';
import { fakeApi, fakeLocal, memoryState } from './fakes.js';

const ROOM = '10000000-0000-4000-8000-000000000001';
const actor = { id: 'actor-1', externalId: 'bot_mia', name: 'Mia', avatar: '🦊' };
const iso = (ms: number) => new Date(ms).toISOString();

const roomMessage = (id: string, seq: number, authorId: string, text: string, createdAt: number) =>
  ({ id, seq: String(seq), authorId, origin: 'chat', deleted: false, threadRootId: null, createdAt: iso(createdAt), content: [{ type: 'text', text }] });

function cloud(prefs: Array<{ key: string; value: unknown }>, room: unknown[] = []) {
  return fakeApi((route, method) => {
    if (route === '/preferences' && method === 'GET') return prefs.map((p, i) => ({ ...p, revision: i + 1 }));
    if (route.startsWith(`/conversations/${ROOM}/messages?`)) return room;
    throw new Error(`unexpected ${method} ${route}`);
  });
}

const profilePref = { key: 'companion.profile.v1', value: { name: 'Mia', description: 'helper', soul: 'I am Mia', systemPrompt: 'custom', user: 'Owner likes tea' } };

describe('materializeCompanion', () => {
  it.each(['Brew', 'brew_tea', 'brew-tea'])('restores the original directory %s on handoff and retry', async slug => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-slug-handoff-'));
    const target = path.join(dir, 'target');
    try {
      const src = path.join(dir, 'source');
      const folder = path.join(botSkillsDir(src, actor.externalId), slug);
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(path.join(folder, 'SKILL.md'), '---\nname: tea\ndescription: Make tea\n---\n\nBrew tea.\n');
      const [skill] = await listBotSkillSources(src, actor.externalId);
      expect(skill?.slug).toBe(slug);
      const value = { slug, content: skill!.source, enabled: slug !== 'brew_tea' };
      const { api } = cloud([profilePref, { key: 'companion.skill.v1:' + slug, value }]);
      const { host } = fakeLocal({
        checkSkillRestore: (id, live, tombstones) => inspectSkillRestoreNames(target, id, live, tombstones),
        readSkill: (id, name) => readBotSkillSource(target, id, name),
        saveSkill: (id, name, content, enabled, _fence, restore) =>
          saveBotSkillSource(target, id, name, content, { enabled, restore }),
      });
      const { state } = memoryState();
      for (let i = 0; i < 2; i++) {
        await materializeCompanion({ api, state, host, actor, roomId: async () => ROOM });
        expect(state.isDemoted(actor.externalId)).toBe(false);
        expect(state.bot(actor.externalId)?.restoreReport).toMatchObject({
          profile: true, skills: 1, restoredSkills: 1, missingAttachments: 0, incomplete: false,
        });
        expect(await listBotSkillSources(target, actor.externalId)).toEqual([{ ...skill, enabled: value.enabled }]);
      }
      if (slug !== 'brew-tea') {
        await expect(saveBotSkillSource(target, actor.externalId, slug, 'replace')).rejects.toThrow('Invalid skill slug');
      }
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });

  it.each(['aux', 'con', 'nul', 'prn', 'com1'])('preserves normalized lowercase skill name %s on non-Windows restore', async slug => {
    if (process.platform === 'win32') return;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-slug-reserved-'));
    const target = path.join(dir, 'target');
    try {
      const content = '---\nname: tea\ndescription: Make tea\n---\n\nBrew tea.\n';
      const { api } = cloud([profilePref, { key: 'companion.skill.v1:' + slug, value: { slug, content } }]);
      const { host } = fakeLocal({
        checkSkillRestore: (id, live, tombstones) => inspectSkillRestoreNames(target, id, live, tombstones),
        readSkill: (id, name) => readBotSkillSource(target, id, name),
        saveSkill: (id, name, raw, enabled, _fence, restore) =>
          saveBotSkillSource(target, id, name, raw, { enabled, restore }),
      });
      const { state } = memoryState();
      await materializeCompanion({ api, state, host, actor, roomId: async () => ROOM });
      expect(state.isDemoted(actor.externalId)).toBe(false);
      expect((await listBotSkillSources(target, actor.externalId)).map(item => item.slug)).toEqual([slug]);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });

  it.each(['tombstone-first', 'tombstone-last'] as const)(
    'handles case-only skill rename (%s) without conflict or deleting the renamed skill',
    async order => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-slug-rename-'));
      const target = path.join(dir, 'target');
      try {
        const content = '---\nname: tea\ndescription: Make tea\n---\n\nBrew tea.\n';
        const tombstone = { key: 'companion.skill.v1:Brew', value: null };
        const filesTombstone = { key: 'companion.skill-files.v1:Brew', value: null };
        const live = { key: 'companion.skill.v1:brew', value: { slug: 'brew', content } };
        const rows = order === 'tombstone-first'
          ? [tombstone, filesTombstone, live]
          : [live, tombstone, filesTombstone];
        const applySkillFiles = vi.fn(async () => []);
        const restoreMemory = vi.fn(async () => {});
        const { host } = fakeLocal({
          restoreMemory,
          applySkillFiles,
          checkSkillRestore: (id, liveNames, tombstones, fileTombstones) => inspectSkillRestoreNames(target, id, liveNames, tombstones, 'darwin', fileTombstones),
          readSkill: (id, name) => readBotSkillSource(target, id, name),
          saveSkill: (id, name, raw, enabled, _fence, restore) =>
            saveBotSkillSource(target, id, name, raw, { enabled, restore }),
          removeSkill: async (id, name) => { await deleteBotSkill(target, id, name); },
        });
        const { state } = memoryState();
        await materializeCompanion({
          api: cloud([profilePref, { key: 'companion.memory.v1:a.md', value: { filename: 'a.md', content: 'm' } }, ...rows]).api,
          state, host, actor, roomId: async () => ROOM, download: vi.fn(),
        });
        expect(restoreMemory).toHaveBeenCalledTimes(1);
        expect(applySkillFiles).not.toHaveBeenCalled();
        expect((await listBotSkillSources(target, actor.externalId)).map(item => item.slug)).toEqual(['brew']);
        expect(await readBotSkillSource(target, actor.externalId, 'brew')).toBe(content);
      } finally { await fs.rm(dir, { recursive: true, force: true }); }
    },
  );

  it('skips deleting a local skill whose directory name differs only by case from a cloud tombstone', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-slug-local-tombstone-'));
    const target = path.join(dir, 'target');
    try {
      await saveBotSkillSource(target, actor.externalId, 'brew', 'local', { enabled: true });
      const { host } = fakeLocal({
        checkSkillRestore: (id, liveNames, tombstones, fileTombstones) => inspectSkillRestoreNames(target, id, liveNames, tombstones, 'darwin', fileTombstones),
        readSkill: (id, name) => readBotSkillSource(target, id, name),
        removeSkill: async (id, name) => { await deleteBotSkill(target, id, name); },
      });
      await materializeCompanion({
        api: cloud([profilePref, { key: 'companion.skill.v1:Brew', value: null }]).api,
        state: memoryState().state, host, actor, roomId: async () => ROOM,
      });
      expect(await readBotSkillSource(target, actor.externalId, 'brew')).toBe('local');
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });

  it.each(['tombstone-first', 'tombstone-last'] as const)(
    'replaces an existing local old-case skill directory (%s) and keeps new skill-files intact with real applyBotSkillFiles',
    async order => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-slug-existing-rename-'));
      const target = path.join(dir, 'target');
      const downloadDir = path.join(dir, 'downloads');
      try {
        const oldDir = path.join(botSkillsDir(target, actor.externalId), 'Brew');
        await fs.mkdir(oldDir, { recursive: true });
        await fs.writeFile(path.join(oldDir, 'SKILL.md'), '---\nname: tea\ndescription: Old\n---\n\nOld.\n');
        await fs.writeFile(path.join(oldDir, 'old.txt'), 'obsolete');

        const helperBody = 'fresh helper content';
        const helperSha = createHash('sha256').update(helperBody).digest('hex');
        await fs.mkdir(downloadDir, { recursive: true });
        const downloadedFile = path.join(downloadDir, 'helper.txt');
        await fs.writeFile(downloadedFile, helperBody);

        const nextContent = '---\nname: tea\ndescription: New\n---\n\nNew brew.\n';
        const tombstone = { key: 'companion.skill.v1:Brew', value: null };
        const live = { key: 'companion.skill.v1:brew', value: { slug: 'brew', content: nextContent } };
        const liveFiles = {
          key: 'companion.skill-files.v1:brew',
          value: {
            files: [{ path: 'helper.txt', sha256: helperSha, size: Buffer.byteLength(helperBody), mediaId: 'media-helper' }],
            omitted: [],
          },
        };
        const filesTombstone = { key: 'companion.skill-files.v1:Brew', value: null };
        const rows = order === 'tombstone-first'
          ? [tombstone, live, liveFiles, filesTombstone]
          : [live, tombstone, liveFiles, filesTombstone];

        const makeHost = () => fakeLocal({
          checkSkillRestore: (id, liveNames, tombstones, fileTombstones) =>
            inspectSkillRestoreNames(target, id, liveNames, tombstones, 'darwin', fileTombstones),
          readSkill: (id, name) => readBotSkillSource(target, id, name),
          saveSkill: (id, name, raw, enabled, _fence, restore) =>
            saveBotSkillSource(target, id, name, raw, { enabled, restore }),
          removeSkill: async (id, name) => { await deleteBotSkill(target, id, name); },
          applySkillFiles: (id, slug, files, fetch, options) =>
            applyBotSkillFiles(target, id, slug, files, fetch, options),
        });
        const download = vi.fn(async () => ({
          id: 'media-helper',
          name: 'helper.txt',
          category: 'file' as const,
          mimeType: 'text/plain',
          size: Buffer.byteLength(helperBody),
          url: 'cindy-media://blobs/helper',
          path: downloadedFile,
        }));

        const { state } = memoryState();
        await materializeCompanion({
          api: cloud([profilePref, ...rows]).api,
          state,
          host: makeHost().host,
          actor,
          roomId: async () => ROOM,
          download,
        });
        expect(state.bot(actor.externalId)?.restoreBlockedKeys ?? []).toEqual([]);
        expect((await fs.readdir(botSkillsDir(target, actor.externalId))).filter(name => !name.startsWith('.'))).toEqual(['brew']);
        expect(await readBotSkillSource(target, actor.externalId, 'brew')).toBe(nextContent);
        expect(await fs.readFile(path.join(botSkillsDir(target, actor.externalId), 'brew', 'helper.txt'), 'utf8')).toBe(helperBody);
        await expect(fs.stat(path.join(botSkillsDir(target, actor.externalId), 'brew', 'old.txt'))).rejects.toThrow();

        await fs.rm(path.join(botSkillsDir(target, actor.externalId), 'brew'), { recursive: true, force: true });
        await fs.mkdir(oldDir, { recursive: true });
        await fs.writeFile(path.join(oldDir, 'SKILL.md'), '---\nname: tea\ndescription: Old\n---\n\nOld.\n');
        const resilientState = memoryState().state;
        await materializeCompanion({
          api: cloud([profilePref, ...rows]).api,
          state: resilientState,
          host: makeHost().host,
          actor,
          roomId: async () => ROOM,
          resilient: true,
          download,
        });
        expect(resilientState.bot(actor.externalId)?.restoreBlockedKeys ?? []).toEqual([]);
        expect((await fs.readdir(botSkillsDir(target, actor.externalId))).filter(name => !name.startsWith('.'))).toEqual(['brew']);
        expect(await readBotSkillSource(target, actor.externalId, 'brew')).toBe(nextContent);
        expect(await fs.readFile(path.join(botSkillsDir(target, actor.externalId), 'brew', 'helper.txt'), 'utf8')).toBe(helperBody);
      } finally { await fs.rm(dir, { recursive: true, force: true }); }
    },
  );

  it.each(['darwin', 'win32'] as const)('isolates live case conflicts before writing skills on %s and preserves resilient takeover', async platform => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-skill-conflict-'));
    try {
      const warn = vi.fn();
      const restoreMemory = vi.fn(async () => {});
      const { host } = fakeLocal({
        restoreMemory,
        checkSkillRestore: (id, liveNames, tombstones, fileTombstones) => inspectSkillRestoreNames(dir, id, liveNames, tombstones, platform, fileTombstones),
      });
      const skill = { key: 'companion.skill.v1:Brew', value: { content: 'replacement' } };
      const memory = { key: 'companion.memory.v1:a.md', value: { filename: 'a.md', content: 'm' } };
      const liveFiles = { key: 'companion.skill-files.v1:brew', value: { files: [{ path: 'note.txt', sha256: 'a'.repeat(64), size: 1 }], omitted: [] } };
      const restore = (rows: Array<{ key: string; value: unknown }>, resilient = false) => {
        const { state } = memoryState();
        return materializeCompanion({
          api: cloud([profilePref, memory, ...rows]).api, state, host, actor, roomId: async () => ROOM,
          resilient, download: vi.fn(), log: { info: vi.fn(), warn },
        }).then(() => state);
      };
      await expect(restore([skill, { key: 'companion.skill.v1:brew', value: { content: 'other' } }]))
        .rejects.toThrow('RESTORE_INCOMPLETE');
      expect(warn).toHaveBeenCalledWith('Companion content could not be restored', expect.objectContaining({ code: 'SKILL_DIRECTORY_CASE_CONFLICT' }));
      await expect(restore([skill, liveFiles])).rejects.toThrow('RESTORE_INCOMPLETE');
      const resilientCloud = await restore([skill, { key: 'companion.skill.v1:brew', value: { content: 'other' } }], true);
      expect(resilientCloud.bot(actor.externalId)?.restoreBlockedKeys).toEqual(['companion.skill.v1:Brew', 'companion.skill.v1:brew']);
      expect(resilientCloud.bot(actor.externalId)?.arrivalNotices).toContain('partial_content');
      expect(resilientCloud.bot(actor.externalId)?.restoreReport).toMatchObject({
        skills: 2, restoredSkills: 0, incomplete: true,
      });
      for (const enabled of [true, false]) {
        await saveBotSkillSource(dir, actor.externalId, 'brew', 'local', { enabled });
        await expect(restore([skill])).rejects.toThrow('RESTORE_INCOMPLETE');
        const resilientLocal = await restore([skill], true);
        expect(resilientLocal.bot(actor.externalId)?.restoreBlockedKeys).toEqual(['companion.skill.v1:Brew']);
        expect(await readBotSkillSource(dir, actor.externalId, 'brew')).toBe('local');
      }
      expect(restoreMemory).toHaveBeenCalled();
      expect(host.readSkill).not.toHaveBeenCalled();
      expect(host.saveSkill).not.toHaveBeenCalled();
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });

  it('keeps distinct spellings on Linux and skips unsafe resource paths on partial restore', async () => {
    const applySkillFiles = vi.fn(async () => []);
    const { host } = fakeLocal({
      applySkillFiles,
      checkSkillRestore: (id, liveNames, tombstones) => inspectSkillRestoreNames(os.tmpdir(), id, liveNames, tombstones, 'linux'),
    });
    const { api } = cloud([profilePref,
      { key: 'companion.skill.v1:Tea', value: { content: 'first' } },
      { key: 'companion.skill.v1:tea', value: { content: 'second' } },
      { key: 'companion.skill-files.v1:../tea', value: null },
    ]);
    const { state } = memoryState();
    await materializeCompanion({ api, state, host, actor, roomId: async () => ROOM, resilient: true, download: vi.fn() });
    expect(host.saveSkill).toHaveBeenCalledTimes(2);
    expect(applySkillFiles).not.toHaveBeenCalled();
    expect(state.bot(actor.externalId)?.restoreBlockedKeys).toEqual(['companion.skill-files.v1:../tea']);
  });

  it.each(['..', '../brew', 'a/b', 'a\\b', 'C:brew', 'NUL', 'PrN', 'LPT9', 'brew.', 'brew '])(
    'rejects an unsafe restore name %s before accessing the skill', async slug => {
      const { host } = fakeLocal();
      const { api } = cloud([profilePref, { key: 'companion.skill.v1:' + slug, value: { content: 'bad' } }]);
      await expect(materializeCompanion({ api, state: memoryState().state, host, actor, roomId: async () => ROOM }))
        .rejects.toThrow('RESTORE_INCOMPLETE');
      expect(host.readSkill).not.toHaveBeenCalled();
    },
  );

  it('defers takeover while the receiving clock is behind the confirmed clear', async () => {
    const { api } = cloud([profilePref, { key: COMPANION_SESSION_CLEAR_KEY, value: { clearedAtMs: Date.now() + 60_000 } }],
      [roomMessage('old', 1, 'human', 'old', 200)]);
    const local = fakeLocal();
    const { state } = memoryState();
    await expect(materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM }))
      .rejects.toThrow('COMPANION_STILL_CHANGING');
    expect(state.isDemoted(actor.externalId)).toBe(true);
    expect(local.host.applySessionClearedAt).not.toHaveBeenCalled();
    expect(local.host.insertHistory).not.toHaveBeenCalled();
  });

  it('keeps a pending context rebuild through a failed import and a restart after the clear was saved', async () => {
    const { api } = cloud([profilePref, { key: COMPANION_SESSION_CLEAR_KEY, value: { clearedAtMs: 150 } }]);
    const local = fakeLocal();
    local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    const { state, files } = memoryState();
    await expect(materializeCompanion({ api, host: local.host, actor, state,
      roomId: async () => { throw new Error('OFFLINE'); } })).rejects.toThrow('OFFLINE');
    expect(state.isDemoted(actor.externalId)).toBe(true);
    const restored = memoryState(files.get('state.json')).state;
    const result = await materializeCompanion({ api, host: local.host, actor, state: restored, roomId: async () => ROOM });
    expect(result).toMatchObject({ inserted: 0, rebuild: 'rebuilt' });
    expect(local.host.applySessionClearedAt).toHaveBeenCalledOnce();
    expect(restored.bot(actor.externalId)?.pendingRebuild).toBeUndefined();
  });

  it.each([undefined, null, -1, '500', 150, Number.MAX_SAFE_INTEGER])('preserves a newer local clear with cloud time %s', async clearedAt => {
    const { api } = cloud([profilePref, ...(clearedAt === undefined ? [] : [{ key: COMPANION_SESSION_CLEAR_KEY, value: { clearedAtMs: clearedAt } }])],
      [roomMessage('old', 1, 'human', 'old', 200), roomMessage('new', 2, actor.id, 'new', 201)]);
    const local = fakeLocal({ sessionClearedAt: async () => 200 });
    await materializeCompanion({ api, host: local.host, actor, state: memoryState().state, roomId: async () => ROOM });
    expect(local.host.applySessionClearedAt).not.toHaveBeenCalled();
    expect(local.rows.map(row => row.content)).toEqual(['new']);
  });

  it('counts a missing attachment even when the text of its message survives takeover', async () => {
    const { state } = memoryState();
    const local = fakeLocal();
    const { api } = cloud([profilePref], [{
      ...roomMessage('with-file', 1, 'human', '', Date.now() - 10),
      content: [{ type: 'text', text: 'message' }, { type: 'media', mediaId: 'unavailable', caption: 'sample.png' }],
    }]);
    await materializeCompanion({
      api, state, host: local.host, actor, roomId: async () => ROOM,
      download: async () => { throw new Error('ATTACHMENT_DOWNLOAD_FAILED'); },
    });
    expect(state.bot(actor.externalId)?.restoreReport).toMatchObject({
      inserted: 1, missingAttachments: 1, hasMoreOlder: false, incomplete: true,
    });
    expect(local.rows[0].content).toContain('message');
  });

  it('carries a clear across homes before downloading attachments, including the exact boundary', async () => {
    const at = Date.now() - 100;
    const room = [-1, 0, 1].map((offset, index) => ({
      ...roomMessage(`m${index}`, index + 1, 'human', '', at + offset),
      content: [{ type: 'text', text: `text ${offset}` }, { type: 'media', mediaId: `image-${index}`, caption: 'sample.png' }],
    }));
    const { api } = cloud([profilePref, { key: COMPANION_SESSION_CLEAR_KEY, value: { clearedAtMs: at } }], room);
    const local = fakeLocal();
    const download = vi.fn(async (_room: string, mediaId: string) =>
      ({ name: 'sample.png', category: 'image', mimeType: 'image/png', size: 3, url: mediaId, path: null }));
    const result = await materializeCompanion({ api, state: memoryState().state, host: local.host, actor, roomId: async () => ROOM, download });
    expect(result.inserted).toBe(1);
    expect(download.mock.calls).toEqual([[ROOM, 'image-2']]);
    expect(local.rows.map(row => row.content)).toEqual(['text 1']);
    expect(local.host.rebuildContext).toHaveBeenCalledOnce();
  });

  it.each([
    ['cindy-default', null, 'cindy://avatar/preset/cindy'],
    ['cindy-default', '🦊', '🦊'],
    ['bot_mia', null, null],
  ] as const)('restores the avatar of %s with cloud avatar %s during takeover', async (externalId, avatar, expected) => {
    const local = fakeLocal();
    const restore = () => materializeCompanion({
      api: cloud([profilePref]).api, state: memoryState().state, host: local.host,
      actor: { ...actor, externalId, avatar }, roomId: async () => ROOM,
    });
    await restore();
    await restore();
    expect(local.host.createProfile).toHaveBeenCalledWith(expect.objectContaining({ avatar: expected }), expect.anything());
    expect(local.host.updateProfile).toHaveBeenCalledWith(expect.objectContaining({ avatar: expected }), expect.anything());
  });

  it.each([false, true])('recovers a failed takeover with an imported oversized skill (project=%s)', async project => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-skill-takeover-'));
    const sourceDir = path.join(dir, 'source');
    const targetDir = path.join(dir, 'target');
    const raw = `---\r\nname: brew\r\ndescription: Imported skill\r\nallowed-tools: Bash\r\n---\r\n\r\n${'x'.repeat(71_560)}\r\n`;
    try {
      setBotProjectSkillsDir(targetDir, actor.externalId, project);
      const importInto = (root: string) => importBotSkillDirectory(root, actor.externalId, 'brew',
        temporary => fs.writeFile(path.join(temporary, 'SKILL.md'), raw), () => {});
      await importInto(sourceDir);
      if (project) await importInto(targetDir);
      const [skill] = await listBotSkillSources(sourceDir, actor.externalId);
      const key = 'companion.skill.v1:brew';
      const value = { slug: skill!.slug, content: skill!.source, enabled: false };
      const { api } = fakeApi((route, method) => {
        if (route === '/preferences' && method === 'GET') return [{ ...profilePref, revision: 1 }];
        if (route.startsWith('/companion-store/changes')) return { entries: [{ key, revision: 1, cursor: '1', hash: valueHash(value), size: Buffer.byteLength(raw), deleted: false, value }], cursor: '1', hasMore: false };
        if (route.startsWith(`/conversations/${ROOM}/messages?`)) return [];
        throw new Error(`unexpected ${method} ${route}`);
      });
      const local = fakeLocal({
        backupHome: vi.fn(async () => '/backup'),
        readSkill: (id, slug) => readBotSkillSource(targetDir, id, slug),
        saveSkill: (id, slug, content, enabled) => saveBotSkillSource(targetDir, id, slug, content, { enabled }),
      });
      local.setProfile({ status: 'active', displayName: 'Mia', description: 'helper' });
      const saved = memoryState();
      saved.state.update(actor.externalId, actor.id, entry => { entry.demoted = true; entry.backedUp = true; });
      const { state } = memoryState(saved.files.get('state.json'));
      expect(state.isDemoted(actor.externalId)).toBe(true);
      const store = createCompanionStore(api, { enabled: () => true });
      const retry = () => materializeCompanion({ api, store, state, host: local.host, actor, roomId: async () => ROOM });
      await retry();
      expect(state.isDemoted(actor.externalId)).toBe(false);
      expect(await listBotSkillSources(targetDir, actor.externalId)).toEqual([{ ...skill, enabled: false }]);
      expect(await readBotSkillSource(targetDir, actor.externalId, 'brew')).toBe(raw);
      expect(local.host.backupHome).not.toHaveBeenCalled();
      await retry();
      expect(state.isDemoted(actor.externalId)).toBe(false);
      expect(await listBotSkillSources(targetDir, actor.externalId)).toEqual([{ ...skill, enabled: false }]);
    } finally {
      setBotProjectSkillsDir(targetDir, actor.externalId, false);
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('fences a local identity check that finishes after the account changed', async () => {
    let current = true;
    const { api } = cloud([{ ...profilePref, value: { ...profilePref.value, templateId: 'cindy' } }]);
    const local = fakeLocal({
      findConflictingCindy: async () => { current = false; return null; },
      backupHome: vi.fn(async () => '/backup'),
    });
    local.setProfile({ status: 'active', displayName: 'Old Cindy', description: '' });
    const { state } = memoryState();
    await expect(materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM,
      fence: { assertCurrent: () => { if (!current) throw new Error('OWNER_CHANGED'); } },
    })).rejects.toThrow('OWNER_CHANGED');
    expect(local.host.backupHome).not.toHaveBeenCalled();
    expect(local.host.updateProfile).not.toHaveBeenCalled();
    expect(local.host.insertHistory).not.toHaveBeenCalled();
    expect(state.isDemoted(actor.externalId)).toBe(true);
  });

  it('creates a missing companion from its cloud profile, memories and skills', async () => {
    const { api, calls } = cloud([profilePref,
      { key: 'companion.memory.v1:user_tea.md', value: { filename: 'user_tea.md', content: '---\ntitle: Tea\n---\nlikes tea' } },
      { key: 'companion.skill.v1:brew', value: { slug: 'brew', content: '---\nname: brew\n---\n\nsteps' } }]);
    const local = fakeLocal();
    const { state } = memoryState();
    state.update('bot_mia', 'actor-1', entry => { entry.demoted = true; });
    const result = await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM });
    expect(calls[0]).toMatchObject({ route: '/preferences', method: 'GET', actorId: 'actor-1' });
    expect(local.host.createProfile).toHaveBeenCalledWith({ id: 'bot_mia', name: 'Mia', description: 'helper',
      identitySource: 'I am Mia', userContextSource: 'Owner likes tea', avatar: '🦊' }, expect.anything());
    expect(local.host.updateProfile).not.toHaveBeenCalled();
    expect(local.host.writeSystemPrompt).toHaveBeenCalledWith('bot_mia', 'custom', expect.anything());
    expect(local.memories.get('user_tea.md')).toContain('likes tea');
    expect(local.skills.get('brew')).toContain('steps');
    expect(result).toEqual({ created: true, inserted: 0, rebuild: 'skipped', notices: ['permissions'] });
    expect(state.bot('bot_mia')?.demoted).toBeUndefined();
    expect(local.host.rebuildContext).not.toHaveBeenCalled();
  });

  it('completes takeover with a storage-generated digest and a curated memory', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-digest-takeover-'));
    try {
      const source = new MemoryStorage(path.join(dir, 'source'), DEFAULT_MEMORY_CONFIG);
      const destination = new MemoryStorage(path.join(dir, 'destination'), DEFAULT_MEMORY_CONFIG);
      await source.init(dir);
      await destination.init(dir);
      const prefs: Array<{ key: string; value: unknown }> = [profilePref];
      for (const type of ['digest', 'user'] as const) {
        await source.write({ type, name: 'takeover', title: type, description: 'takeover fixture', body: `${type} body` });
        const filename = `${type}_takeover.md`;
        prefs.push({ key: `companion.memory.v1:${filename}`, value: {
          filename, content: await fs.readFile(path.join(dir, 'source', filename), 'utf8'),
        } });
      }
      const service = createBotMemoryService({
        getStore: async () => destination as unknown as MakerMemoryStore,
        readBot: async () => ({ canonicalSessionId: null }),
        requestRefresh: async () => undefined,
      });
      const local = fakeLocal({
        readMemory: (_id, filename) => fs.readFile(path.join(dir, 'destination', filename), 'utf8').catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        }),
        restoreMemory: (id, filename, raw) => service.restoreRaw(id, filename, raw),
        removeMemory: (id, filename) => service.removeRaw(id, filename),
      });
      const { api } = cloud(prefs);
      const { state } = memoryState();
      state.update(actor.externalId, actor.id, entry => { entry.demoted = true; });
      const run = () => materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM });
      await run();
      expect(state.isDemoted(actor.externalId)).toBe(false);
      expect((await destination.read('digest_takeover.md')).body).toBe('digest body');
      expect((await destination.read('user_takeover.md')).body).toBe('user body');
      expect(await destination.getIndex()).not.toContain('digest_takeover.md');
      expect(await destination.getIndex()).toContain('user_takeover.md');
      await run();
      expect(state.isDemoted(actor.externalId)).toBe(false);
      expect((await destination.read('digest_takeover.md')).body).toBe('digest body');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('completes V2 take-over when target project_*.md files lack required frontmatter or cloud contains legacy frontmatter', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-cloud-v2-memory-'));
    try {
      const destinationDir = path.join(dir, 'destination');
      const destination = new MemoryStorage(destinationDir, DEFAULT_MEMORY_CONFIG, undefined, true);
      await destination.init(dir);
      await fs.writeFile(path.join(destinationDir, 'project_plan.md'), '---\ntitle: Local draft\n---\nold local content\n', 'utf8');
      await fs.writeFile(path.join(destinationDir, 'project_notes.md'), '# Unstructured local note\nlocal text\n', 'utf8');

      const cloudPlan = '---\ntitle: Project Plan\ndescription: Active plan\ntype: project\nupdatedAt: "2026-12-24T00:00:00.000Z"\n---\nSynced plan from computer A\n';
      const cloudNotes = '---\ntitle: Project Notes\ndescription: Active notes\ntype: project\nupdatedAt: "2026-12-24T00:00:00.000Z"\n---\nSynced notes from computer A\n';
      const cloudLegacy = '---\ntitle: Legacy Entry\n---\nHistorical cloud memory without description or type\n';
      const prefs: Array<{ key: string; value: unknown }> = [
        profilePref,
        { key: 'companion.memory.v1:project_plan.md', value: { filename: 'project_plan.md', content: cloudPlan } },
        { key: 'companion.memory.v1:project_notes.md', value: { filename: 'project_notes.md', content: cloudNotes } },
        { key: 'companion.memory.v1:project_legacy.md', value: { filename: 'project_legacy.md', content: cloudLegacy } },
      ];
      const service = createBotMemoryService({
        getStore: async () => destination as unknown as MakerMemoryStore,
        readBot: async () => ({ scopeKey: 'proj:bot_mia', canonicalSessionId: null }),
        requestRefresh: async () => undefined,
      });
      const restoreMemory = vi.fn((id: string, filename: string, raw: string) => service.restoreRaw(id, filename, raw));
      const local = fakeLocal({
        readMemory: (_id, filename) => fs.readFile(path.join(destinationDir, filename), 'utf8').catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        }),
        restoreMemory,
        removeMemory: (id, filename) => service.removeRaw(id, filename),
      });
      const log = { warn: vi.fn(), info: vi.fn() };
      const { api } = cloud(prefs);
      const { state } = memoryState();
      state.update(actor.externalId, actor.id, entry => { entry.demoted = true; });

      await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM, log });
      expect(state.isDemoted(actor.externalId)).toBe(false);
      expect(log.warn).not.toHaveBeenCalledWith('Companion content could not be restored', expect.anything());
      expect(await fs.readFile(path.join(destinationDir, 'project_plan.md'), 'utf8')).toBe(cloudPlan);
      expect(await fs.readFile(path.join(destinationDir, 'project_notes.md'), 'utf8')).toBe(cloudNotes);
      expect(await fs.readFile(path.join(destinationDir, 'project_legacy.md'), 'utf8')).toBe(cloudLegacy);

      restoreMemory.mockClear();
      await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM, log });
      expect(restoreMemory).not.toHaveBeenCalled();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('updates an existing companion from the cloud; a tombstone deletes the local file whatever it holds', async () => {
    const { api } = cloud([profilePref,
      { key: 'companion.memory.v1:user_old.md', value: null },
      { key: 'companion.memory.v1:user_edited.md', value: null },
      { key: 'companion.memory.v1:user_never.md', value: null },
      { key: 'companion.memory.v1:user_same.md', value: { filename: 'user_same.md', content: 'same' } },
      { key: 'companion.skill.v1:gone', value: null }]);
    const local = fakeLocal();
    local.setProfile({ status: 'paused', displayName: 'Old', description: '' });
    local.memories.set('user_old.md', 'old'); local.memories.set('user_edited.md', 'edited here');
    local.memories.set('user_never.md', 'only here'); local.memories.set('user_same.md', 'same');
    local.skills.set('gone', 'x');
    const { state } = memoryState();
    state.update('bot_mia', 'actor-1', entry => {
      entry.prefs['companion.memory.v1:user_old.md'] = { hash: valueHash({ filename: 'user_old.md', content: 'old' }), revision: 1, local: true };
      entry.prefs['companion.memory.v1:user_edited.md'] = { hash: valueHash({ filename: 'user_edited.md', content: 'original' }), revision: 1, local: true };
    });
    const backupHome = vi.fn(async () => '/backup');
    local.host.backupHome = backupHome;
    const result = await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM });
    expect(local.host.createProfile).not.toHaveBeenCalled();
    expect(local.host.updateProfile).toHaveBeenCalledWith({ id: 'bot_mia', name: 'Mia', description: 'helper', identitySource: 'I am Mia', userContextSource: 'Owner likes tea', avatar: '🦊' }, expect.anything());
    expect(vi.mocked(local.host.removeMemory).mock.calls.map(call => call[1]).sort()).toEqual(['user_edited.md', 'user_never.md', 'user_old.md']);
    expect([...local.memories.keys()].sort()).toEqual(['user_same.md']);
    expect(local.host.restoreMemory).not.toHaveBeenCalled();
    expect(local.host.removeSkill).toHaveBeenCalledWith('bot_mia', 'gone', expect.anything());
    expect(backupHome).toHaveBeenCalledOnce();
    expect(result.backup).toBe('/backup');
    expect(state.bot('bot_mia')?.prefs['companion.memory.v1:user_never.md']).toMatchObject({ local: true });
    expect(state.bot('bot_mia')?.backedUp).toBeUndefined();
    expect(state.bot('bot_mia')?.prefs['companion.memory.v1:user_same.md']).toMatchObject({ local: true });
  });

  it('forgets what this computer last uploaded to the preferences when the value now comes from the store', async () => {
    const big = { slug: 'brew', content: 'x'.repeat(70_000) };
    const { api } = fakeApi((route, method) => {
      if (route === '/preferences' && method === 'GET') return [{ ...profilePref, revision: 1 }, { key: 'companion.skill.v1:brew', value: { slug: 'brew', content: 's2' }, revision: 3 }];
      if (route.startsWith('/companion-store/changes')) return { entries: [{ key: 'companion.skill.v1:brew', revision: 2, cursor: '2', hash: valueHash(big), size: 70_000, deleted: false, value: big }], cursor: '2', hasMore: false };
      if (route.startsWith(`/conversations/${ROOM}/messages?`)) return [];
      throw new Error(`unexpected ${method} ${route}`);
    });
    const { state } = memoryState();
    state.update('bot_mia', 'actor-1', entry => { entry.prefs['companion.skill.v1:brew'] = { hash: valueHash({ slug: 'brew', content: 's1' }), revision: 1, local: true }; });
    const store = createCompanionStore(api, { enabled: () => true });
    await materializeCompanion({ api, store, state, host: fakeLocal().host, actor, roomId: async () => ROOM });
    expect(state.bot('bot_mia')?.prefs['companion.skill.v1:brew']).toBeUndefined();
    expect(state.bot('bot_mia')?.stored?.['companion.skill.v1:brew']).toEqual({ hash: storedValueHash(big, 0), revision: 2, local: true });
  });

  it('backs up a local copy that never synced before overwriting it', async () => {
    const { api } = cloud([profilePref]);
    const local = fakeLocal({ backupHome: vi.fn(async () => '/backups/bot_mia-1') });
    local.setProfile({ status: 'active', displayName: 'Cindy', description: '' });
    const log = { warn: vi.fn(), info: vi.fn() };
    const result = await materializeCompanion({ api, state: memoryState().state, host: local.host, actor, roomId: async () => ROOM, log });
    expect(result.backup).toBe('/backups/bot_mia-1');
    expect(local.host.backupHome).toHaveBeenCalledBefore(local.host.updateProfile as never);
    expect(log.info).toHaveBeenCalledWith('Companion local copy backed up before take-over', { actorId: 'actor-1', backup: '/backups/bot_mia-1' });
  });

  it('stops at the first step after the account changed', async () => {
    const { api } = cloud([profilePref, { key: 'companion.memory.v1:user_tea.md', value: { filename: 'user_tea.md', content: 'tea' } }],
      [roomMessage('m1', 1, 'human', 'hello', 1_700_000_000_000)]);
    let current = true;
    const local = fakeLocal({ createProfile: vi.fn(async () => { current = false; }) });
    await expect(materializeCompanion({ api, state: memoryState().state, host: local.host, actor, roomId: async () => ROOM,
      fence: { assertCurrent: () => { if (!current) throw new Error('OWNER_CHANGED'); } } })).rejects.toThrow('OWNER_CHANGED');
    expect(local.host.restoreMemory).not.toHaveBeenCalled();
    expect(local.host.writeSystemPrompt).not.toHaveBeenCalled();
    expect(local.host.insertHistory).not.toHaveBeenCalled();
    expect(local.host.rebuildContext).not.toHaveBeenCalled();
  });

  it('applies the cloud skill\'s enabled state even when the body is unchanged', async () => {
    const { api } = cloud([profilePref,
      { key: 'companion.skill.v1:brew', value: { slug: 'brew', content: 'same', enabled: false } },
      { key: 'companion.skill.v1:tea', value: { slug: 'tea', content: 'same' } }]);
    const local = fakeLocal();
    local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    local.skills.set('brew', 'same'); local.skills.set('tea', 'same'); local.disabledSkills.add('tea');
    await materializeCompanion({ api, state: memoryState().state, host: local.host, actor, roomId: async () => ROOM });
    expect([...local.disabledSkills]).toEqual(['brew']);
  });

  it('publishes the demotion before the first local write', async () => {
    const { api } = cloud([profilePref]);
    const local = fakeLocal();
    const { state } = memoryState();
    const onDemoted = vi.fn(() => {
      expect(state.isDemoted('bot_mia')).toBe(true);
      expect(local.host.createProfile).not.toHaveBeenCalled();
    });
    await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM, onDemoted });
    expect(onDemoted).toHaveBeenCalledOnce();
  });

  it('retries history by room message id, so parts sharing a timestamp are not skipped', async () => {
    const at = 1_700_000_000_000;
    const { api } = cloud([profilePref], [roomMessage('m2', 2, 'actor-1', 'part two', at), roomMessage('m1', 1, 'actor-1', 'part one', at)]);
    const local = fakeLocal();
    local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    local.rows.push({ id: 'p1', clientId: 'cloud-history:m1', role: 'assistant', content: 'part one', agentMeta: null, createdAt: at });
    const result = await materializeCompanion({ api, state: memoryState().state, host: local.host, actor, roomId: async () => ROOM });
    expect(result.inserted).toBe(1);
    expect(vi.mocked(local.host.insertHistory).mock.calls.map(call => call[1].clientId)).toEqual(['cloud-history:m2']);
  });

  it('does not bring back a message that was rewound or deleted here', async () => {
    const at = 1_700_000_000_000;
    const { api } = cloud([profilePref], [roomMessage('m1', 1, 'human', 'regretted', at)]);
    const local = fakeLocal({ localMessageTimes: vi.fn(async () => [{ role: 'message_tombstone', createdAt: at, clientId: 'c1', removed: true }]) });
    local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    const result = await materializeCompanion({ api, state: memoryState().state, host: local.host, actor, roomId: async () => ROOM });
    expect(result.inserted).toBe(0);
  });

  it('inserts the room history that is not local yet, then rebuilds the context once', async () => {
    const mirroredAt = 1_700_000_000_000;
    const room = [
      roomMessage('m3', 3, 'actor-1', 'reply from laptop', mirroredAt + 2000),
      roomMessage('m2', 2, 'human', 'question on laptop', mirroredAt + 1000),
      roomMessage('m1', 1, 'human', 'mirrored from here', mirroredAt),
    ];
    const { api } = cloud([profilePref], room);
    const local = fakeLocal();
    local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    local.rows.push({ id: 'own', clientId: 'c-own', role: 'user', content: 'mirrored from here', agentMeta: null, createdAt: mirroredAt });
    const { state } = memoryState();
    const result = await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM });
    expect(vi.mocked(local.host.insertHistory).mock.calls.map(call => call[1])).toEqual([
      { clientId: 'cloud-history:m2', role: 'user', text: 'question on laptop', createdAt: mirroredAt + 1000, expectedClearBoundaryMs: null },
      { clientId: 'cloud-history:m3', role: 'assistant', text: 'reply from laptop', createdAt: mirroredAt + 2000, expectedClearBoundaryMs: null },
    ]);
    expect(result).toMatchObject({ inserted: 2, rebuild: 'rebuilt' });
    expect(local.host.rebuildContext).toHaveBeenCalledOnce();
    expect(state.bot('bot_mia')).toMatchObject({ mirror: { sessionId: 'session-1', createdAt: mirroredAt, id: 'own' } });
    expect(state.bot('bot_mia')?.pendingRebuild).toBeUndefined();
    const again = await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM });
    expect(again).toMatchObject({ inserted: 0, rebuild: 'skipped' });
    expect(local.host.rebuildContext).toHaveBeenCalledOnce();
  });

  it('does not re-insert a room message that was already delivered here as a direct-room input', async () => {
    const room = [roomMessage('m9', 9, 'human', 'from the phone', 1_700_000_000_000)];
    const { api } = cloud([profilePref], room);
    const local = fakeLocal();
    local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    local.rows.push({ id: 'd', clientId: 'chat-direct:exec-1:m9', role: 'user', content: 'from the phone', agentMeta: null, createdAt: 1_700_000_005_000 });
    const result = await materializeCompanion({ api, state: memoryState().state, host: local.host, actor, roomId: async () => ROOM });
    expect(result.inserted).toBe(0);
    expect(local.host.insertHistory).not.toHaveBeenCalled();
  });

  it('stays demoted while the Session is busy, and completes once a retry can rebuild', async () => {
    const { api } = cloud([profilePref], [roomMessage('m1', 1, 'human', 'hello', 1_700_000_000_000)]);
    const local = fakeLocal({ rebuildContext: vi.fn(async (): Promise<'rebuilt' | 'busy'> => 'busy') });
    local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    const { state } = memoryState();
    await expect(materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM })).rejects.toThrow('CONTEXT_REBUILD_PENDING');
    expect(state.bot('bot_mia')).toMatchObject({ demoted: true, pendingRebuild: true });
    vi.mocked(local.host.rebuildContext).mockResolvedValue('rebuilt');
    expect((await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM })).rebuild).toBe('rebuilt');
    expect(state.bot('bot_mia')?.demoted).toBeUndefined();
  });

  it('stays demoted until every memory is restored, then the retry completes the take-over', async () => {
    const { api } = cloud([profilePref,
      { key: 'companion.memory.v1:user_ok.md', value: { filename: 'user_ok.md', content: 'ok' } },
      { key: 'companion.memory.v1:user_bad.md', value: { filename: 'user_bad.md', content: 'x' } }]);
    let broken = true;
    const backupHome = vi.fn(async () => '/backup');
    const local = fakeLocal({ backupHome });
    vi.mocked(local.host.restoreMemory).mockImplementation(async (_bot: string, filename: string, raw: string) => {
      if (broken && filename === 'user_bad.md') throw new Error('EBUSY');
      local.memories.set(filename, raw);
    });
    local.setProfile({ status: 'active', displayName: 'Old', description: '' });
    local.memories.set('user_bad.md', 'stale');
    const log = { warn: vi.fn(), info: vi.fn() };
    const { state } = memoryState();
    await expect(materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM, log })).rejects.toThrow('RESTORE_INCOMPLETE');
    expect(log.warn).toHaveBeenCalledWith('Companion content could not be restored', { actorId: 'actor-1', kind: 'memory', code: 'EBUSY' });
    expect(state.bot('bot_mia')?.demoted).toBe(true);
    expect(state.bot('bot_mia')?.prefs['companion.memory.v1:user_ok.md']?.local).toBe(true);
    expect(state.bot('bot_mia')?.prefs['companion.memory.v1:user_bad.md']).toBeUndefined();
    expect(local.host.ensureCanonicalSession).not.toHaveBeenCalled();

    broken = false;
    await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM, log });
    expect(local.memories.get('user_bad.md')).toBe('x');
    expect(state.bot('bot_mia')?.demoted).toBeUndefined();
    expect(backupHome).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['memory error', new MemoryError('shard-too-large', 'body exceeds the limit')],
    ['plain memory tag', new Error('memory:shard-too-large body exceeds the limit')],
    ['serialized IPC wrapper', new Error('[INVALID_PARAMS] memory:shard-too-large body exceeds the limit')],
  ] as const)('blocks strict restore and protects upload keys for a genuine oversized memory (%s)', async (_shape, oversize) => {
    const oversizedKey = 'companion.memory.v1:project_big.md';
    const { api } = cloud([profilePref,
      { key: 'companion.memory.v1:user_ok.md', value: { filename: 'user_ok.md', content: 'ok' } },
      { key: oversizedKey, value: { filename: 'project_big.md', content: 'x'.repeat(9032) } }]);
    const local = fakeLocal();
    vi.mocked(local.host.restoreMemory).mockImplementation(async (_bot: string, filename: string, raw: string) => {
      if (filename === 'project_big.md') throw oversize;
      local.memories.set(filename, raw);
    });
    const { state } = memoryState();
    let caught: unknown;
    try {
      await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CompanionRestoreBlockedError);
    expect((caught as CompanionRestoreBlockedError).versions.get(oversizedKey)).toEqual({ prefRevision: 3, storeRevision: 0 });
    expect(state.bot('bot_mia')?.demoted).toBe(true);
    expect(state.bot('bot_mia')?.restoreBlockedKeys).toContain(oversizedKey);
    expect(state.bot('bot_mia')?.prefs['companion.memory.v1:user_ok.md']?.local).toBe(true);
  });

  it('still throws RESTORE_INCOMPLETE when oversized memory fails alongside a transient failure', async () => {
    const oversizedKey = 'companion.memory.v1:project_big.md';
    const { api } = cloud([profilePref,
      { key: oversizedKey, value: { filename: 'project_big.md', content: 'x'.repeat(9032) } },
      { key: 'companion.memory.v1:user_busy.md', value: { filename: 'user_busy.md', content: 'busy' } }]);
    const local = fakeLocal();
    vi.mocked(local.host.restoreMemory).mockImplementation(async (_bot: string, filename: string, raw: string) => {
      if (filename === 'project_big.md') throw new Error('[INVALID_PARAMS] memory:shard-too-large body 9032 bytes > 硬上限 8192');
      if (filename === 'user_busy.md') throw new Error('EBUSY');
      local.memories.set(filename, raw);
    });
    const { state } = memoryState();
    await expect(materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM })).rejects.toThrow('RESTORE_INCOMPLETE');
    expect(state.bot('bot_mia')?.restoreBlockedKeys).toContain(oversizedKey);
    expect(state.bot('bot_mia')?.demoted).toBe(true);
  });

  it('stays demoted when the cloud avatar cannot be restored, and backs the copy up only once', async () => {
    const { api } = cloud([profilePref]);
    const backupHome = vi.fn(async () => '/backup');
    const local = fakeLocal({ backupHome, updateProfile: vi.fn(async () => { throw new Error('AVATAR_UNAVAILABLE'); }) });
    local.setProfile({ status: 'active', displayName: 'Old', description: '' });
    const { state } = memoryState();
    const run = () => materializeCompanion({ api, state, host: local.host, actor: { ...actor, avatar: 'https://cdn/a.png' }, roomId: async () => ROOM });
    await expect(run()).rejects.toThrow('AVATAR_UNAVAILABLE');
    await expect(run()).rejects.toThrow('AVATAR_UNAVAILABLE');
    expect(state.bot('bot_mia')?.demoted).toBe(true);
    expect(backupHome).toHaveBeenCalledTimes(1);
  });

  it('stays demoted until the home has uploaded a profile snapshot', async () => {
    const { api } = cloud([{ key: 'companion.memory.v1:user_tea.md', value: { filename: 'user_tea.md', content: 'tea' } }]);
    const local = fakeLocal();
    local.setProfile({ status: 'active', displayName: 'Mine', description: 'local only' });
    const { state } = memoryState();
    await expect(materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM })).rejects.toThrow('PROFILE_SNAPSHOT_MISSING');
    expect(state.bot('bot_mia')?.demoted).toBe(true);
    expect(local.host.updateProfile).not.toHaveBeenCalled();
    expect(local.host.createProfile).not.toHaveBeenCalled();
  });

  it('still blocks incomplete project handovers when only missing models are allowed', async () => {
    const { api } = cloud([
      profilePref,
      { key: 'companion.memory.v1:user_bad.md', value: { filename: 'user_bad.md', content: 'test' } },
    ], []);
    const local = fakeLocal({
      restoreMemory: vi.fn(async () => { throw new Error('EBUSY'); }),
    });
    const { state } = memoryState();
    state.update('bot_mia', 'actor-1', entry => { entry.demoted = true; });
    await expect(materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM,
      allowMissingModel: true })).rejects.toThrow('RESTORE_INCOMPLETE');
    expect(state.isDemoted('bot_mia')).toBe(true);
    expect(state.bot('bot_mia')?.restoreReport).toBeUndefined();
    expect(local.host.ensureCanonicalSession).not.toHaveBeenCalled();
  });

  it('completes resilient take-over without a cloud profile snapshot, tolerating partial content failures and missing models', async () => {
    const { api } = cloud([
      { key: 'companion.memory.v1:user_ok.md', value: { filename: 'user_ok.md', content: 'ok' } },
      { key: 'companion.memory.v1:user_bad.md', value: { filename: 'user_bad.md', content: 'bad' } },
    ], [roomMessage('m1', 1, 'human', 'saved msg', 1_700_000_000_000)]);
    const local = fakeLocal({
      restoreMemory: vi.fn(async (_bot: string, filename: string, raw: string) => {
        if (filename === 'user_bad.md') throw new Error('EBUSY');
        local.memories.set(filename, raw);
      }),
      ensureCanonicalSession: vi.fn(async (_bot, _fence, opts) =>
        opts?.allowMissingModel ? { sessionId: 'session-1', missingModel: true } : 'session-1'),
    });
    const log = { warn: vi.fn(), info: vi.fn() };
    const { state } = memoryState();
    const result = await materializeCompanion({
      api, state, host: local.host,
      actor: { id: 'actor-cindy', externalId: 'cindy-default', name: 'Cindy', avatar: null },
      roomId: async () => ROOM, log, allowMissingProfile: true, resilient: true,
    });
    expect(result.created).toBe(true);
    expect(result.inserted).toBe(1);
    expect(result.notices).toEqual(expect.arrayContaining(['permissions', 'partial_content', 'model_setup']));
    expect(state.bot('cindy-default')?.demoted).toBeUndefined();
    expect(state.bot('cindy-default')?.restoreReport).toMatchObject({
      missingModelAtArrival: true, inserted: 1, memories: 2, restoredMemories: 1, incomplete: true,
    });
    expect(state.bot('cindy-default')?.prefs['companion.memory.v1:user_ok.md']?.local).toBe(true);
    expect(state.bot('cindy-default')?.prefs['companion.memory.v1:user_bad.md']).toBeUndefined();
    expect(state.bot('cindy-default')?.prefs['companion.profile.v1']).toBeUndefined();
    expect(local.host.createProfile).toHaveBeenCalledWith(expect.objectContaining({
      id: 'cindy-default', templateId: 'cindy', fallbackOnTransient: true,
    }), expect.anything());
  });

  it.each(['transient', 'oversized'] as const)('persists partial restore and upload protection before a resilient session failure (%s memory)', async failure => {
    const okKey = 'companion.memory.v1:user_ok.md';
    const badKey = 'companion.memory.v1:user_bad.md';
    const content = failure === 'oversized' ? 'x'.repeat(9032) : 'bad';
    const restoreError = failure === 'oversized'
      ? new MemoryError('shard-too-large', 'body 9032 bytes exceeds 8192') : new Error('EBUSY');
    const { api } = cloud([
      profilePref,
      { key: okKey, value: { filename: 'user_ok.md', content: 'ok' } },
      { key: badKey, value: { filename: 'user_bad.md', content } },
    ]);
    let sessionBroken = true;
    const local = fakeLocal({
      restoreMemory: vi.fn(async (_bot: string, filename: string, raw: string) => {
        if (filename === 'user_bad.md') throw restoreError;
        local.memories.set(filename, raw);
      }),
      ensureCanonicalSession: vi.fn(async () => {
        if (sessionBroken) throw new Error('SESSION_MODEL_UNAVAILABLE');
        return 'session-1';
      }),
    });
    const saved = memoryState();
    await expect(materializeCompanion({
      api, state: saved.state, host: local.host, actor, roomId: async () => ROOM, resilient: true,
    })).rejects.toThrow('SESSION_MODEL_UNAVAILABLE');

    const raw = saved.files.get('state.json');
    expect(raw).toBeDefined();
    const { state } = memoryState(raw);
    const persisted = state.bot('bot_mia');
    expect(persisted?.demoted).toBe(true);
    expect(persisted?.prefs[okKey]?.local).toBe(true);
    expect(persisted?.prefs[badKey]).toBeUndefined();
    expect(persisted?.restoreBlockedKeys).toContain(badKey);
    expect(persisted?.arrivalNotices).toEqual(expect.arrayContaining(['permissions', 'partial_content']));

    sessionBroken = false;
    await materializeCompanion({
      api, state, host: local.host, actor, roomId: async () => ROOM, resilient: true,
    });
    expect(state.bot('bot_mia')?.demoted).toBeUndefined();
    expect(state.bot('bot_mia')?.restoreBlockedKeys).toContain(badKey);
    expect(state.bot('bot_mia')?.prefs[okKey]?.local).toBe(true);
  });

  it.each([
    { stage: 'session', fromStore: false },
    { stage: 'history', fromStore: true },
  ])('preserves an unsynced local workbench after a restart and $stage retry', async ({ stage, fromStore }) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-workbench-retry-'));
    const { externalId: botId } = actor;
    const self = 'desk';
    const localPath = path.join(dir, 'local-project');
    const remotePath = '/cloud-project';
    const remote = { directories: [{ path: remotePath, deviceId: 'laptop' }], tasks: { 'pr:remote': { title: 'Cloud task' } } };
    let failing = true;
    const { api } = fakeApi((route, method) => {
      if (route === '/preferences' && method === 'GET') {
        return [{ ...profilePref, revision: 1 }, ...(!fromStore ? [{ key: COMPANION_WORKBENCH_KEY, value: remote, revision: 2 }] : [])];
      }
      if (route.startsWith('/companion-store/changes') && fromStore) return {
        entries: [{ key: COMPANION_WORKBENCH_KEY, revision: 2, cursor: '1', hash: valueHash(remote), size: 100, deleted: false, value: remote }],
        cursor: '1', hasMore: false,
      };
      if (route.startsWith(`/conversations/${ROOM}/messages?`)) {
        if (failing && stage === 'history') throw new Error('HISTORY_OFFLINE');
        return [];
      }
      throw new Error(`unexpected ${method} ${route}`);
    });
    const local = fakeLocal({
      ensureCanonicalSession: async () => {
        if (failing && stage === 'session') throw new Error('SESSION_MODEL_UNAVAILABLE');
        return 'session-1';
      },
      applyWorkbench: (id, value, fence, options) =>
        mergeCompanionWorkbench(dir, id, self, value, { ...options, assertCurrent: () => fence.assertCurrent() }),
    });
    local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    const saved = memoryState();
    const restore = (state: typeof saved.state) => materializeCompanion({
      api, state, host: local.host, actor, roomId: async () => ROOM, resilient: true,
      ...(fromStore ? { store: createCompanionStore(api, { enabled: () => true }) } : {}),
    });
    const expectBothWorkbenches = async () => {
      const current = await readCompanionWorkbench(dir, botId, self);
      expect(current.directories.map(row => row.path)).toEqual([localPath, remotePath]);
      expect(Object.keys(current.tasks)).toEqual(['pr:local', 'pr:remote']);
    };
    try {
      await mergeCompanionWorkbench(dir, botId, self, {
        directories: [{ path: localPath, deviceId: self }], tasks: { 'pr:local': { title: 'Local task' } },
      });
      await expect(restore(saved.state)).rejects.toThrow(stage === 'session' ? 'SESSION_MODEL_UNAVAILABLE' : 'HISTORY_OFFLINE');
      await expectBothWorkbenches();

      const raw = saved.files.get('state.json');
      expect(raw).toBeDefined();
      const { state } = memoryState(raw);
      expect(state.isDemoted(botId)).toBe(true);
      failing = false;
      await restore(state);
      await expectBothWorkbenches();
      expect(state.isDemoted(botId)).toBe(false);
      const completed = state.bot(botId);
      expect((fromStore ? completed?.stored : completed?.prefs)?.[COMPANION_WORKBENCH_KEY]).toMatchObject({ revision: 2, local: true });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it.each([false, true])('keeps failed restore keys off the wire after restart (cloud deleted: %s)', async deleted => {
    const filename = 'user_failed.md';
    const key = `companion.memory.v1:${filename}`;
    const value = (content: string) => ({ filename, content });
    const { api, calls } = fakeApi((route, method) => {
      if (route === '/preferences') return method === 'GET'
        ? [{ ...profilePref, revision: 1 }, { key, value: deleted ? null : value('cloud'), revision: 2 }]
        : { revision: 3 };
      if (route.startsWith(`/conversations/${ROOM}/messages?`)) return [];
      throw new Error(`unexpected ${method} ${route}`);
    });
    let fail = true;
    const local = fakeLocal({
      async restoreMemory(_bot, file, raw) {
        if (fail) throw new Error('EBUSY');
        local.memories.set(file, raw);
      },
      async removeMemory(_bot, file) {
        if (fail) throw new Error('EBUSY');
        local.memories.delete(file);
      },
    });
    local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    if (deleted) local.memories.set(filename, 'stale');
    const saved = memoryState();
    if (!deleted) saved.state.update(actor.externalId, actor.id, entry => {
      entry.prefs[key] = { hash: valueHash(value('old')), revision: 1, local: true };
    });
    const restore = (state: typeof saved.state) => materializeCompanion({ api, state, host: local.host,
      actor, roomId: async () => ROOM, resilient: true });
    await expect(restore(saved.state)).resolves.toMatchObject({ notices: ['partial_content'] });
    const { state } = memoryState(saved.files.get('state.json'));
    const uploader = createCompanionUploader({ api, state, readValues: async () => {
      const content = local.memories.get(filename);
      return content === undefined ? [] : [{ key, value: value(content) }];
    } });
    const upload = () => uploader.syncBot(actor.externalId, actor.id);
    const writes = () => calls.filter(call => call.method === 'POST' && (call.data as { key?: string }).key === key);
    await upload();
    expect(writes()).toEqual([]);
    fail = false;
    await restore(state);
    local.memories.set(filename, 'edited after restore');
    await upload();
    expect(writes()).toMatchObject([{ data: { value: value('edited after restore') } }]);
  });

  it('seeds the mirror cursor at the newest own row even under many newer imported history rows', async () => {
    const room = Array.from({ length: 60 }, (_, i) => roomMessage(`m${i}`, i + 1, i % 2 ? 'actor-1' : 'human', `cloud ${i}`, 1_700_000_100_000 + i * 1000));
    const { api } = cloud([profilePref], room);
    const local = fakeLocal();
    local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    local.rows.push({ id: 'own-last', clientId: 'c-own', role: 'assistant', content: 'old local reply', agentMeta: null, createdAt: 1_600_000_000_000 });
    const { state } = memoryState();
    const result = await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM });
    expect(result.inserted).toBe(60);
    expect(state.bot('bot_mia')?.mirror).toMatchObject({ id: 'own-last', createdAt: 1_600_000_000_000 });
  });

  describe('messages written here while another computer ran the companion', () => {
    const HOUR = 60 * 60_000;
    const sentAt = 1_700_000_000_000;
    const own = (id: string, createdAt: number) => ({ id, clientId: `c-${id}`, role: 'user', content: id, agentMeta: null, createdAt });

    async function takeBack(prefs: Array<{ key: string; value: unknown }> = [], clearedHereAt?: number) {
      const imported: string[] = [];
      const { api } = fakeApi((route, method, data) => {
        if (route === '/preferences' && method === 'GET') return [profilePref, ...prefs].map((p, i) => ({ ...p, revision: i + 1 }));
        if (route.startsWith(`/conversations/${ROOM}/messages?`)) {
          return [roomMessage('elsewhere', 2, 'actor-1', 'reply from laptop', sentAt + 9 * HOUR), roomMessage('sent-copy', 1, 'human', 'sent', sentAt)];
        }
        if (route === `/conversations/${ROOM}/import`) {
          imported.push(...(data as { messages: Array<{ sourceId: string }> }).messages.map(message => message.sourceId));
          return {};
        }
        throw new Error(`unexpected ${method} ${route}`);
      });
      const local = fakeLocal();
      local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
      local.rows.push(own('sent', sentAt), own('offline-1', sentAt + HOUR), own('offline-2', sentAt + 2 * HOUR), own('offline-3', sentAt + 8 * HOUR));
      if (clearedHereAt !== undefined) await local.host.applySessionClearedAt('session-1', clearedHereAt, { assertCurrent: () => undefined });
      const { state } = memoryState();
      state.update('bot_mia', actor.id, entry => {
        entry.roomId = ROOM;
        entry.demoted = true;
        entry.mirror = { sessionId: 'session-1', createdAt: sentAt, id: 'sent', recent: ['sent'] };
        entry.backfill = { sessionId: 'session-1', createdAt: sentAt, id: 'sent', done: true };
      });
      const materialize = () => materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM });
      await materialize();
      const ordered = () => [...local.rows].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      const mirror = createCompanionMirror({ api, state, humanActorId: () => 'human', canonicalSession: async () => 'session-1',
        rowsAfter: async (_sessionId, cursor: CompanionMirrorCursor, limit) => ordered()
          .filter(row => row.createdAt > cursor.createdAt || (row.createdAt === cursor.createdAt && row.id > cursor.id)).slice(0, limit),
        latestRows: async (sessionId, limit) => local.host.latestRows(sessionId, limit),
        sessionClearedAt: async sessionId => local.host.sessionClearedAt(sessionId) });
      const sync = () => mirror.syncBot('bot_mia', actor.id, 'Mia');
      return { imported, local, state, materialize, sync };
    }

    it('uploads every one of them exactly once after the companion comes back', async () => {
      const t = await takeBack();
      expect(t.local.rows.some(row => row.clientId === 'cloud-history:elsewhere')).toBe(true);
      await t.sync();
      expect(t.imported).toEqual(['cindy:session-1:offline-1', 'cindy:session-1:offline-2', 'cindy:session-1:offline-3']);
      await t.sync();
      await t.materialize();
      await t.sync();
      expect(t.imported).toHaveLength(3);
    });

    it.each([
      ['on the other computer', [{ key: COMPANION_SESSION_CLEAR_KEY, value: { clearedAtMs: sentAt + 2 * HOUR } }], undefined],
      ['on this computer', [], sentAt + 2 * HOUR],
    ] as const)('does not upload the ones the owner had cleared %s', async (_where, prefs, clearedHereAt) => {
      const t = await takeBack([...prefs], clearedHereAt);
      await t.sync();
      expect(t.imported).toEqual(['cindy:session-1:offline-3']);
    });
  });

  describe('offline messages uploaded after newer room messages', () => {
    const DAY = 24 * 60 * 60_000;
    type RoomRow = ReturnType<typeof roomMessage>;

    function statefulRoom(room: RoomRow[]) {
      const imported: string[] = [];
      const { api } = fakeApi((route, method, data) => {
        if (route === '/preferences' && method === 'GET') return [{ ...profilePref, revision: 1 }];
        if (route === `/conversations/${ROOM}/import`) {
          for (const message of (data as { messages: Array<{ sourceId: string; authorId: string; createdAt: string; content: Array<{ text: string }> }> }).messages) {
            imported.push(message.sourceId);
            const seq = room.length + 1;
            room.push(roomMessage(`copy-${seq}`, seq, message.authorId, message.content[0]!.text, Date.parse(message.createdAt)));
          }
          return {};
        }
        if (route.startsWith(`/conversations/${ROOM}/messages?`)) {
          const query = new URLSearchParams(route.split('?')[1]);
          const before = Number(query.get('before') ?? Number.POSITIVE_INFINITY);
          return room.filter(message => Number(message.seq) < before).slice(-Number(query.get('limit')));
        }
        throw new Error(`unexpected ${method} ${route}`);
      });
      return { api, imported };
    }

    function computer(api: ReturnType<typeof fakeApi>['api']) {
      const local = fakeLocal();
      local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
      const { state } = memoryState();
      const mirror = createCompanionMirror({ api, state, humanActorId: () => 'human', canonicalSession: async () => 'session-1',
        rowsAfter: async (_sessionId, cursor: CompanionMirrorCursor, limit) => [...local.rows]
          .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
          .filter(row => row.createdAt > cursor.createdAt || (row.createdAt === cursor.createdAt && row.id > cursor.id)).slice(0, limit),
        latestRows: async (sessionId, limit) => local.host.latestRows(sessionId, limit) });
      return { local, state,
        comeHome: async () => {
          state.update('bot_mia', actor.id, entry => { entry.roomId = ROOM; entry.demoted = true; });
          await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM });
        },
        sync: () => mirror.syncBot('bot_mia', actor.id, 'Mia') };
    }

    const recent = (count: number, now: number) => Array.from({ length: count }, (_, i) =>
      roomMessage(`away-${i}`, i + 1, 'human', `away ${i}`, now - 10 * DAY + i * 60_000));
    const offline = (count: number, now: number) => Array.from({ length: count }, (_, i) => ({ id: `offline-${String(i).padStart(4, '0')}`,
      clientId: `c-offline-${i}`, role: 'user', content: `offline ${i}`, agentMeta: null, createdAt: now - 40 * DAY + i * 60_000 }));

    it('uploads them once and never brings them back as copies when the companion returns again', async () => {
      const now = Date.now();
      const { api, imported } = statefulRoom(recent(400, now));
      const t = computer(api);
      t.local.rows.push(...offline(60, now));
      t.state.update('bot_mia', actor.id, entry => {
        entry.mirror = { sessionId: 'session-1', createdAt: now - 41 * DAY, id: 'sent' };
        entry.backfill = { sessionId: 'session-1', createdAt: now - 41 * DAY, id: 'sent', done: true };
      });
      await t.comeHome();
      await t.sync();
      expect(imported).toEqual(Array.from({ length: 60 }, (_, i) => `cindy:session-1:offline-${String(i).padStart(4, '0')}`));
      await t.comeHome();
      await t.sync();
      expect(imported).toHaveLength(60);
      expect(t.local.rows.filter(row => row.content.startsWith('offline'))).toHaveLength(60);
      expect(new Set(t.local.rows.map(row => row.content)).size).toBe(t.local.rows.length);
    });

    it('uploads an offline message that sits behind more imported history than one pass reads', async () => {
      const now = Date.now();
      const away = recent(3_000, now);
      const room = away.slice(0, 1_000);
      const { api, imported } = statefulRoom(room);
      const t = computer(api);
      t.local.rows.push({ ...offline(1, now)[0]!, createdAt: now - 60_000 });
      t.state.update('bot_mia', actor.id, entry => {
        entry.mirror = { sessionId: 'session-1', createdAt: now - 41 * DAY, id: 'sent' };
        entry.backfill = { sessionId: 'session-1', createdAt: now - 41 * DAY, id: 'sent', done: true };
      });
      await t.comeHome();
      for (const end of [2_000, 3_000]) {
        room.push(...away.slice(end - 1_000, end));
        await t.comeHome();
      }
      expect(t.local.rows).toHaveLength(3_001);
      await t.sync();
      await t.sync();
      expect(imported).toEqual(['cindy:session-1:offline-0000']);
    });

    it('leaves no gap in the recent history of the next computer', async () => {
      const now = Date.now();
      const room = recent(500, now);
      for (const row of offline(60, now)) room.push(roomMessage(`copy-${row.id}`, room.length + 1, 'human', row.content, row.createdAt));
      const { api } = statefulRoom(room);
      const next = computer(api);
      await next.comeHome();
      const boundary = next.state.bot('bot_mia')?.localPrunedBefore ?? 0;
      const here = new Set(next.local.rows.map(row => row.content));
      const missing = room.filter(message => Date.parse(message.createdAt) >= boundary && !here.has(message.content[0]!.text));
      expect(missing.map(message => message.id)).toEqual([]);
    });
  });

  it('stays demoted when the context rebuild fails, until a retry rebuilds it', async () => {
    const { api } = cloud([profilePref], [roomMessage('m1', 1, 'human', 'hello', 1_700_000_000_000)]);
    const local = fakeLocal({ rebuildContext: vi.fn(async (): Promise<'rebuilt' | 'busy'> => { throw new Error('RECOVERY_FAILED'); }) });
    local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    const { state } = memoryState();
    await expect(materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM })).rejects.toThrow('RECOVERY_FAILED');
    expect(state.bot('bot_mia')).toMatchObject({ demoted: true, pendingRebuild: true });
    vi.mocked(local.host.rebuildContext).mockResolvedValue('rebuilt');
    const retried = await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM });
    expect(retried.rebuild).toBe('rebuilt');
    expect(state.bot('bot_mia')?.demoted).toBeUndefined();
    expect(state.bot('bot_mia')?.pendingRebuild).toBeUndefined();
  });

  it('refuses a profile that is being deleted', async () => {
    const { api } = cloud([profilePref]);
    const local = fakeLocal();
    local.setProfile({ status: 'deleting', displayName: 'Mia', description: '' });
    await expect(materializeCompanion({ api, state: memoryState().state, host: local.host, actor, roomId: async () => ROOM })).rejects.toThrow('PROFILE_DELETING');
  });

  it('brings the room\'s files along with the history, and keeps a name for one that cannot come', async () => {
    const withFiles = { ...roomMessage('m1', 1, 'human', 'look', 1_000), content: [{ type: 'text', text: 'look' },
      { type: 'media', mediaId: 'media-1', caption: 'cat.png' }, { type: 'media', mediaId: 'media-2', caption: 'gone.pdf' }] };
    const { api } = cloud([profilePref], [withFiles]);
    const local = fakeLocal();
    const { state } = memoryState();
    const download = vi.fn(async (_room: string, mediaId: string) => {
      if (mediaId === 'media-2') throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
      return { name: 'cat.png', category: 'image', mimeType: 'image/png', size: 3, url: 'cindy-media://blobs/x.png', path: null };
    });
    await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM, download });
    expect(download).toHaveBeenCalledWith(ROOM, 'media-1');
    expect(local.host.insertHistory).toHaveBeenCalledWith('session-1', expect.objectContaining({
      text: 'look\n[附件: gone.pdf]', attachments: [expect.objectContaining({ url: 'cindy-media://blobs/x.png' })] }), expect.anything());
  });

  it('fails the take-over while a file may still come, and brings it on the retry', async () => {
    const withFile = { ...roomMessage('m1', 1, 'human', 'look', 1_000), content: [{ type: 'text', text: 'look' },
      { type: 'media', mediaId: 'media-1', caption: 'cat.png' }] };
    const { api } = cloud([profilePref], [withFile]);
    const local = fakeLocal();
    const { state } = memoryState();
    let online = false;
    const download = vi.fn(async () => {
      if (!online) throw new Error('MEDIA_DOWNLOAD_FAILED');
      return { name: 'cat.png', category: 'image', mimeType: 'image/png', size: 3, url: 'cindy-media://blobs/x.png', path: null };
    });
    await expect(materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM, download })).rejects.toThrow('MEDIA_DOWNLOAD_FAILED');
    expect(local.host.insertHistory).not.toHaveBeenCalled();
    expect(state.bot('bot_mia')?.demoted).toBe(true);
    online = true;
    await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM, download });
    expect(local.host.insertHistory).toHaveBeenCalledWith('session-1', expect.objectContaining({
      text: 'look', attachments: [expect.objectContaining({ url: 'cindy-media://blobs/x.png' })] }), expect.anything());
  });

  it('imports the whole room, in message-time order', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => roomMessage(`n${i}`, 300 - i, 'human', `new ${i}`, 50_000 - i));
    const page2 = [roomMessage('old', 100, 'human', 'oldest', 1_000)];
    const { api } = fakeApi((route, method) => {
      if (route === '/preferences' && method === 'GET') return [{ ...profilePref, revision: 1 }];
      if (route.startsWith(`/conversations/${ROOM}/messages?`)) return route.includes('before=') ? page2 : page1;
      throw new Error(`unexpected ${method} ${route}`);
    });
    const local = fakeLocal();
    const { state } = memoryState();
    const result = await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM });
    expect(result.inserted).toBe(101);
    expect(local.rows[0]!.content).toBe('oldest');
  });

  it('brings routines and the workbench along in one batch each, ignoring an older computer\'s todo rows', async () => {
    const todo = { id: 'todo:1', title: 'Compare quotes', history: [] };
    const routine = { id: 'routine-1', input: { name: 'Daily', prompt: 'p', enabled: true, triggers: [] }, originDeviceId: 'laptop' };
    const workbench = { directories: [{ path: '/projects/game', addedAt: 'x', deviceId: 'laptop' }], tasks: {} };
    const { api } = cloud([profilePref, { key: 'companion.todo.v1:todo:1', value: todo }, { key: 'companion.todo.v1:todo:gone', value: null },
      { key: 'companion.routine.v1:routine-1', value: routine }, { key: 'companion.routine.v1:routine-gone', value: null },
      { key: 'companion.workbench.v1', value: workbench }]);
    const applyRoutines = vi.fn(async () => undefined);
    const applyWorkbench = vi.fn(async () => undefined);
    const local = fakeLocal({ applyRoutines, applyWorkbench });
    const { state } = memoryState();
    await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM });
    expect(applyRoutines).toHaveBeenCalledWith('bot_mia', [routine], ['routine-gone'], expect.anything());
    expect(applyWorkbench).toHaveBeenCalledWith('bot_mia', workbench, expect.anything(), { replace: false });
    expect(state.bot('bot_mia')?.prefs['companion.todo.v1:todo:1']).toBeUndefined();
  });

  it('lets the cloud workbench replace one this computer synced before, a tombstone included; an unsynced one joins', async () => {
    const { api } = cloud([profilePref, { key: 'companion.workbench.v1', value: null }]);
    const applyWorkbench = vi.fn(async () => undefined);
    const synced = memoryState();
    synced.state.update('bot_mia', actor.id, entry => { entry.prefs['companion.workbench.v1'] = { hash: 'old', revision: 2, local: true }; });
    await materializeCompanion({ api, state: synced.state, host: fakeLocal({ applyWorkbench }).host, actor, roomId: async () => ROOM });
    expect(applyWorkbench).toHaveBeenCalledWith('bot_mia', null, expect.anything(), { replace: true });
    expect(synced.state.bot('bot_mia')?.prefs['companion.workbench.v1']?.hash).not.toBe('old');
    applyWorkbench.mockClear();
    await materializeCompanion({ api, state: memoryState().state, host: fakeLocal({ applyWorkbench }).host, actor, roomId: async () => ROOM });
    expect(applyWorkbench).not.toHaveBeenCalled();
  });

  it('hands a V2 teammate\'s rules and automations to the project, and stays demoted when they fail', async () => {
    const automation = { config: { id: 'daily', name: 'Daily', prompt: 'p', cronExpr: '0 9 * * *' }, paused: true, originDeviceId: 'laptop' };
    const prefs = [profilePref, { key: 'companion.project-rules.v1', value: { content: '# rules' } },
      { key: 'companion.automation.v1:daily', value: automation }, { key: 'companion.automation.v1:gone', value: null }];
    const applyProjectRules = vi.fn(async () => undefined);
    const applyAutomations = vi.fn(async () => undefined);
    const { state } = memoryState();
    await materializeCompanion({ api: cloud(prefs).api, state, host: fakeLocal({ applyProjectRules, applyAutomations }).host, actor, roomId: async () => ROOM });
    expect(applyProjectRules).toHaveBeenCalledWith('bot_mia', '# rules', expect.anything());
    expect(applyAutomations).toHaveBeenCalledWith('bot_mia', [{ id: 'daily', value: automation }, { id: 'gone', value: null }], expect.anything());
    expect(state.bot('bot_mia')?.prefs['companion.automation.v1:daily']).toMatchObject({ hash: valueHash(automation), local: true });
    expect(state.bot('bot_mia')?.prefs['companion.project-rules.v1']).toMatchObject({ hash: valueHash({ content: '# rules' }), local: true });
    const failing = memoryState();
    await expect(materializeCompanion({ api: cloud(prefs).api, state: failing.state, actor, roomId: async () => ROOM,
      host: fakeLocal({ applyProjectRules, applyAutomations: vi.fn(async () => { throw new Error('SCHEDULER_NOT_READY'); }) }).host }))
      .rejects.toThrow('RESTORE_INCOMPLETE');
    expect(failing.state.bot('bot_mia')?.demoted).toBe(true);
  });

  it('stays demoted and retries when the routines cannot be restored', async () => {
    const { api } = cloud([profilePref, { key: 'companion.routine.v1:r', value: { id: 'r', input: { triggers: [] } } }]);
    const local = fakeLocal({ applyRoutines: vi.fn(async () => { throw new Error('ROUTINES_UNAVAILABLE'); }) });
    const { state } = memoryState();
    await expect(materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM })).rejects.toThrow('RESTORE_INCOMPLETE');
    expect(state.bot('bot_mia')?.demoted).toBe(true);
  });

  it('keeps an unsupported automation in the cloud when its sibling is installed', async () => {
    const readyKey = 'companion.automation.v1:daily';
    const unsupportedKey = 'companion.automation.v1:other-device';
    const value = (id: string) => ({ config: { id, name: id, prompt: 'p', cronExpr: '0 9 * * *' }, paused: false });
    const { api } = cloud([profilePref, { key: readyKey, value: value('daily') },
      { key: unsupportedKey, value: value('other-device') }]);
    const { state } = memoryState();
    const { host } = fakeLocal({ applyAutomations: vi.fn(async () => new Map([['other-device', 'agent-location' as const]])) });
    await materializeCompanion({ api, state, host, actor, roomId: async () => ROOM });
    const entry = state.bot('bot_mia');
    expect(entry?.demoted).toBeUndefined();
    expect(entry?.prefs[readyKey]).toMatchObject({ local: true });
    expect(entry?.prefs[unsupportedKey]?.local).not.toBe(true);
    expect(entry?.restoreBlockedKeys).toEqual([unsupportedKey]);
    expect(entry?.automationRestoreIssues).toEqual({ [unsupportedKey]: 'agent-location' });
    const updated = fakeLocal({ applyAutomations: vi.fn(async () => new Map()) });
    await materializeCompanion({ api, state, host: updated.host, actor, roomId: async () => ROOM });
    expect(state.bot('bot_mia')?.automationRestoreIssues).toBeUndefined();
    expect(state.bot('bot_mia')?.restoreBlockedKeys).toBeUndefined();
  });

  describe('capability setup', () => {
    const capabilitiesPref = (value: unknown) => ({ key: 'companion.capabilities.v1', value });
    const setup = (overrides: Parameters<typeof fakeLocal>[0] = {}) => {
      const local = fakeLocal({ applyCapabilities: vi.fn(async () => []), ...overrides });
      return { local, state: memoryState().state };
    };

    it('applies the cloud setup to a new copy, which gets the default permission level and says so', async () => {
      const { api } = cloud([{ ...profilePref, value: { ...profilePref.value, templateId: 'cindy' } },
        capabilitiesPref({ skills: ['a'], skillMode: 'allowlist', mcpServers: ['gone-here'], mcpMode: 'allowlist', memory: false, permissions: 'trusted' })]);
      const { local, state } = setup();
      const result = await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM });
      expect(local.host.createProfile).toHaveBeenCalledWith(expect.objectContaining({ templateId: 'cindy' }), expect.anything());
      expect(local.host.applyCapabilities).toHaveBeenCalledWith('bot_mia',
        { skills: ['a'], skillMode: 'allowlist', mcpServers: ['gone-here'], mcpMode: 'allowlist', memory: false }, expect.anything());
      expect(result.notices).toEqual(['permissions']);
      expect(state.bot('bot_mia')?.arrivalNotices).toEqual(['permissions']);
      expect(state.bot('bot_mia')?.prefs['companion.capabilities.v1']).toMatchObject({ local: true });
    });

    it('also tells when a saved model could not be kept, but not about permissions of a copy that already existed', async () => {
      const { api } = cloud([profilePref, capabilitiesPref({ modelChain: [{ harness: 'codex', model: 'gpt-x', providerId: 'p', effort: '', fastMode: false }] })]);
      const { local, state } = setup({ applyCapabilities: vi.fn(async () => ['model' as const]) });
      local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
      const result = await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM });
      expect(result.notices).toEqual(['model']);
      expect(state.bot('bot_mia')?.arrivalNotices).toEqual(['model']);
    });

    it('keeps the copy as it is when the home predates the setup (no key), or the value is not an object', async () => {
      for (const prefs of [[profilePref], [profilePref, capabilitiesPref('nope')], [profilePref, capabilitiesPref(null)]]) {
        const { api } = cloud(prefs);
        const { local, state } = setup();
        local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
        const result = await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM });
        expect(local.host.applyCapabilities).not.toHaveBeenCalled();
        expect(result.notices).toEqual([]);
        expect(state.bot('bot_mia')?.arrivalNotices).toBeUndefined();
      }
    });

    it('stays demoted when the setup cannot be applied, and still remembers the permission reset on the retry', async () => {
      const { api } = cloud([profilePref, capabilitiesPref({ memory: true })]);
      let fail = true;
      const { local, state } = setup({ applyCapabilities: vi.fn(async () => { if (fail) throw new Error('DB_BUSY'); return []; }) });
      await expect(materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM })).rejects.toThrow('RESTORE_INCOMPLETE');
      expect(state.bot('bot_mia')?.demoted).toBe(true);
      fail = false;
      const result = await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM });
      expect(result.notices).toEqual(['permissions']);
      expect(state.bot('bot_mia')?.demoted).toBeUndefined();
    });
  });

  it('brings the files a companion reply refers to, written into the reply on this computer', async () => {
    const answer = { ...roomMessage('m2', 2, 'actor-1', '做好了 documents/report.docx', 2_000), content: [{ type: 'text', text: '做好了 documents/report.docx' },
      { type: 'media', mediaId: 'media-9', caption: 'report.docx' }] };
    const { api } = cloud([profilePref], [answer]);
    const local = fakeLocal();
    const download = vi.fn(async () => ({ name: 'report.docx', category: 'file', mimeType: 'application/octet-stream', size: 3, url: null, path: '/attachments/media-9/report.docx' }));
    await materializeCompanion({ api, state: memoryState().state, host: local.host, actor, roomId: async () => ROOM, download });
    expect(local.host.insertHistory).toHaveBeenCalledWith('session-1', expect.objectContaining({
      role: 'assistant', attachments: [expect.objectContaining({ path: '/attachments/media-9/report.docx' })] }), expect.anything());
  });
});

describe('cloud skill deletions on take-over', () => {
  const tombstones = (name: string) => [
    profilePref,
    { key: 'companion.skill.v1:' + name, value: null },
    { key: 'companion.skill-files.v1:' + name, value: null },
  ];
  async function deletionCase(platform: NodeJS.Platform = process.platform) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-skill-delete-'));
    const target = path.join(dir, 'target');
    const folder = (name: string) => path.join(botSkillsDir(target, actor.externalId), name);
    const writeLocal = async (name: string) => {
      await fs.mkdir(folder(name), { recursive: true });
      await fs.writeFile(path.join(folder(name), 'SKILL.md'), 'local ' + name);
    };
    await writeLocal('brew');
    const { host } = fakeLocal({
      checkSkillRestore: (id, live, deleted, deletedFiles) => inspectSkillRestoreNames(target, id, live, deleted, platform, deletedFiles),
      checkSkillSeparate: (id, deleted, live) => isSeparateSkillDirectory(target, id, deleted, live),
    });
    const readSkill = vi.fn((id: string, name: string) => readBotSkillSource(target, id, name));
    const removeSkill = vi.fn(async (id: string, name: string) => { await deleteBotSkill(target, id, name); });
    const applySkillFiles = vi.fn((id: string, name: string, files: Parameters<typeof applyBotSkillFiles>[3],
      fetch: Parameters<typeof applyBotSkillFiles>[4], options: Parameters<typeof applyBotSkillFiles>[5]) =>
      applyBotSkillFiles(target, id, name, files, fetch, options));
    Object.assign(host, { readSkill, removeSkill, applySkillFiles });
    const { state } = memoryState();
    const restore = (rows: Array<{ key: string; value: unknown }>) => materializeCompanion({
      api: cloud(rows).api, state, host, actor, roomId: async () => ROOM, download: vi.fn(),
    });
    const names = async () => (await fs.readdir(botSkillsDir(target, actor.externalId))).filter(name => !name.startsWith('.')).sort();
    return { dir, target, host, state, folder, writeLocal, restore, names, readSkill, removeSkill, applySkillFiles };
  }

  it.each(['中文技能', 'make tea', 'v1.2', 'tea-'.repeat(17)])('deletes the local skill %s named by a cloud deletion', async name => {
    const run = await deletionCase();
    try {
      await run.writeLocal(name);
      await run.restore(tombstones(name));
      expect(run.state.isDemoted(actor.externalId)).toBe(false);
      expect(await run.names()).toEqual(['brew']);
    } finally { await fs.rm(run.dir, { recursive: true, force: true }); }
  });

  it.each(['', '.', '..', 'a/b', 'a\\b', '../brew'])('refuses the cloud deletion of %j without touching disk', async name => {
    const run = await deletionCase();
    try {
      await expect(run.restore(tombstones(name))).rejects.toThrow('RESTORE_INCOMPLETE');
      expect(run.removeSkill).not.toHaveBeenCalled();
      expect(await run.names()).toEqual(['brew']);
      expect(await fs.readFile(path.join(run.folder('brew'), 'SKILL.md'), 'utf8')).toBe('local brew');
    } finally { await fs.rm(run.dir, { recursive: true, force: true }); }
  });

  it.each(['brew.', 'brew ', 'C:brew', 'brew:stream'])('treats the cloud deletion of %j as handled on Windows without touching disk', async name => {
    const run = await deletionCase('win32');
    try {
      await run.restore(tombstones(name));
      expect(await run.names()).toEqual(['brew']);
      expect(await fs.readFile(path.join(run.folder('brew'), 'SKILL.md'), 'utf8')).toBe('local brew');
      expect(run.state.isDemoted(actor.externalId)).toBe(false);
      expect(run.readSkill).not.toHaveBeenCalled();
      expect(run.removeSkill).not.toHaveBeenCalled();
      expect(run.applySkillFiles).not.toHaveBeenCalled();
    } finally { await fs.rm(run.dir, { recursive: true, force: true }); }
  });

  it.each(['con', 'nul', 'CON', 'aux', 'com1', 'lpt9'])('handles the cloud deletion of reserved name %s without touching other skills', async name => {
    for (const present of [false, true]) {
      const run = await deletionCase();
      try {
        if (present) await run.writeLocal(name);
        expect(await run.names()).toEqual(present ? ['brew', name].sort() : ['brew']);
        await run.restore(tombstones(name));
        expect(run.state.isDemoted(actor.externalId)).toBe(false);
        expect(await run.names()).toEqual(['brew']);
        expect(await fs.readFile(path.join(run.folder('brew'), 'SKILL.md'), 'utf8')).toBe('local brew');
      } finally { await fs.rm(run.dir, { recursive: true, force: true }); }
    }
  });

  it.each(['a?b', 'a*b', 'a|b', '<brew>', '"brew"'])('handles the cloud deletion of %j when such a skill is not here', async name => {
    const run = await deletionCase();
    try {
      await run.restore(tombstones(name));
      expect(run.state.isDemoted(actor.externalId)).toBe(false);
      expect(await run.names()).toEqual(['brew']);
    } finally { await fs.rm(run.dir, { recursive: true, force: true }); }
  });

  it('restores memory when the skill directories cannot be inspected, and lets the manual take-over finish', async () => {
    const { host, memories } = fakeLocal({
      checkSkillRestore: async () => { throw Object.assign(new Error('EPERM: operation not permitted, scandir'), { code: 'EPERM' }); },
    });
    const { api } = cloud([profilePref,
      { key: 'companion.memory.v1:a.md', value: { filename: 'a.md', content: 'm' } },
      { key: 'companion.skill.v1:gone', value: null },
      { key: 'companion.skill.v1:brew', value: { content: 'cloud' } },
      { key: 'companion.skill-files.v1:gone', value: null },
    ]);
    const applySkillFiles = vi.fn(async () => []);
    Object.assign(host, { applySkillFiles });
    const { state } = memoryState();
    const restore = (resilient: boolean) => materializeCompanion({
      api, state, host, actor, roomId: async () => ROOM, resilient, download: vi.fn(),
    });
    await expect(restore(false)).rejects.toThrow('RESTORE_INCOMPLETE');
    expect(memories.get('a.md')).toBe('m');
    expect(state.isDemoted(actor.externalId)).toBe(true);
    expect((await restore(true)).notices).toContain('partial_content');
    expect(state.isDemoted(actor.externalId)).toBe(false);
    expect(state.bot(actor.externalId)?.restoreBlockedKeys?.sort()).toEqual(
      ['companion.skill-files.v1:gone', 'companion.skill.v1:brew', 'companion.skill.v1:gone']);
    expect(host.saveSkill).not.toHaveBeenCalled();
    expect(host.removeSkill).not.toHaveBeenCalled();
    expect(applySkillFiles).not.toHaveBeenCalled();
  });

  it('logs an unreadable skill directory once, without its path', async () => {
    const failure = Object.assign(new Error("EPERM: operation not permitted, scandir '/fake-root/fake-person/skills'"), { code: 'EPERM' });
    const { host } = fakeLocal({ checkSkillRestore: async () => { throw failure; } });
    Object.assign(host, { applySkillFiles: vi.fn(async () => []) });
    const { api } = cloud([profilePref,
      { key: 'companion.skill.v1:gone', value: null },
      { key: 'companion.skill.v1:brew', value: { content: 'cloud' } },
      { key: 'companion.skill.v1:tea', value: { content: 'cloud' } },
      { key: 'companion.skill-files.v1:gone', value: null },
    ]);
    const { state } = memoryState();
    const warn = vi.fn();
    await materializeCompanion({ api, state, host, actor, roomId: async () => ROOM, resilient: true, download: vi.fn(), log: { warn } });
    expect(warn.mock.calls).toEqual([['Companion skill directories could not be checked', { actorId: actor.id, code: 'EPERM' }]]);
    expect(state.bot(actor.externalId)?.restoreBlockedKeys?.sort()).toEqual(
      ['companion.skill-files.v1:gone', 'companion.skill.v1:brew', 'companion.skill.v1:gone', 'companion.skill.v1:tea']);
  });

  const bothKeys = ['companion.skill-files.v1:brew', 'companion.skill.v1:Brew', 'companion.skill.v1:brew'];
  async function casedPair() {
    const run = await deletionCase();
    await fs.rm(run.folder('brew'), { recursive: true });
    await run.writeLocal('Brew');
    await fs.writeFile(path.join(run.folder('Brew'), 'note.txt'), 'local note');
    const sensitive = await fs.lstat(run.folder('brew')).then(() => false, () => true);
    run.removeSkill.mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    Object.assign(run.host, {
      saveSkill: (id: string, name: string, raw: string, enabled: boolean, _fence: unknown, restore?: boolean) =>
        saveBotSkillSource(run.target, id, name, raw, { enabled, restore }),
    });
    const cloudNote = path.join(run.dir, 'cloud-note.txt');
    await fs.writeFile(cloudNote, 'cloud note');
    const sha256 = createHash('sha256').update('cloud note').digest('hex');
    const { api } = cloud([profilePref,
      { key: 'companion.skill.v1:Brew', value: null },
      { key: 'companion.skill.v1:brew', value: { content: 'cloud' } },
      { key: 'companion.skill-files.v1:brew', value: { files: [{ path: 'note.txt', sha256, size: 10, mediaId: 'media-note' }], omitted: [] } },
    ]);
    const warn = vi.fn();
    const take = () => materializeCompanion({
      api, state: run.state, host: run.host, actor, roomId: async () => ROOM, resilient: true, log: { warn },
      download: async () => ({ name: 'note.txt', category: 'file', mimeType: 'text/plain', size: 10, url: null, path: cloudNote }),
    });
    const blocked = () => run.state.bot(actor.externalId)?.restoreBlockedKeys?.sort() ?? [];
    const local = async (folder: string) => Promise.all(['SKILL.md', 'note.txt'].map(file => fs.readFile(path.join(folder, file), 'utf8')));
    const checkWarnings = () => warn.mock.calls.filter(call => call[0] === 'Companion skill directories could not be checked');
    return { ...run, sensitive, take, blocked, local, warn, checkWarnings };
  }

  it.each(['renamed away while the new name is read', 'recreated after the new name read misses it', 'recreated between the two reads'] as const)(
    'writes nothing after a failed deletion when the old folder is %s',
    async change => {
      const run = await casedPair();
      const brew = run.folder('Brew');
      const recreate = async () => {
        await fs.mkdir(brew, { recursive: true });
        await fs.writeFile(path.join(brew, 'SKILL.md'), 'local Brew');
        await fs.writeFile(path.join(brew, 'note.txt'), 'local note');
      };
      const lstat = fs.lstat.bind(fs);
      let changed = false;
      const spelledAsAsked = change === 'recreated between the two reads'
        ? vi.spyOn(fs, 'realpath').mockImplementation((async (file: string) => file) as typeof fs.realpath)
        : null;
      const spy = vi.spyOn(fs, 'lstat').mockImplementation((async (file: string, options?: never) => {
        if (file !== run.folder('brew')) return lstat(file, options);
        changed = true;
        if (change === 'recreated between the two reads') {
          await fs.rm(brew, { recursive: true });
          await recreate();
          return lstat(file, options);
        }
        if (change === 'renamed away while the new name is read') await fs.rename(brew, run.folder('held'));
        else await fs.rm(brew, { recursive: true });
        try { return await lstat(file, options); }
        finally {
          if (change === 'renamed away while the new name is read') await fs.rename(run.folder('held'), brew);
          else await recreate();
        }
      }) as typeof fs.lstat);
      try {
        await run.take();
        expect(changed).toBe(true);
        expect(await run.local(brew)).toEqual(['local Brew', 'local note']);
        expect(await run.names()).toEqual(['Brew']);
        expect(run.blocked()).toEqual(bothKeys);
      } finally { spy.mockRestore(); spelledAsAsked?.mockRestore(); await fs.rm(run.dir, { recursive: true, force: true }); }
    },
  );

  describe.each(['junction', 'dir'] as const)('with %s links', type => {
    it.skipIf(type === 'dir' && process.platform === 'win32').each(['both names link to one folder', 'the old name is a link'] as const)(
      'writes nothing after a failed deletion when %s',
      async layout => {
        const run = await casedPair();
        try {
          const shared = path.join(run.dir, 'shared');
          await fs.rename(run.folder('Brew'), shared);
          await fs.symlink(shared, run.folder('Brew'), type);
          if (run.sensitive) await fs.symlink(layout === 'the old name is a link' ? run.folder('Brew') : shared, run.folder('brew'), type);
          await run.take();
          expect(await run.local(shared)).toEqual(['local Brew', 'local note']);
          expect(run.blocked()).toEqual(bothKeys);
        } finally { await fs.rm(run.dir, { recursive: true, force: true }); }
      },
    );
  });

  it('restores a second skill after a failed deletion only when both folders are really separate', async () => {
    const run = await casedPair();
    try {
      if (run.sensitive) {
        await run.writeLocal('brew');
        await run.take();
        expect(run.blocked()).toEqual(['companion.skill.v1:Brew']);
        expect(await run.local(run.folder('brew'))).toEqual(['cloud', 'cloud note']);
      } else {
        await run.take();
        expect(run.blocked()).toEqual(bothKeys);
      }
      expect(await run.local(run.folder('Brew'))).toEqual(['local Brew', 'local note']);
      expect(run.checkWarnings()).toEqual([]);
    } finally { await fs.rm(run.dir, { recursive: true, force: true }); }
  });

  it('logs once without paths or contents when the folders cannot be checked after a failed deletion', async () => {
    const run = await casedPair();
    const lstat = fs.lstat.bind(fs);
    const spy = vi.spyOn(fs, 'lstat').mockImplementation((async (file: string, options?: never) => {
      if (file === run.folder('brew')) throw Object.assign(new Error(`EPERM: operation not permitted, lstat '${file}' local Brew`), { code: 'EPERM' });
      return lstat(file, options);
    }) as typeof fs.lstat);
    try {
      await run.take();
      expect(run.checkWarnings()).toEqual([['Companion skill directories could not be checked', { actorId: actor.id, code: 'EPERM' }]]);
      expect(JSON.stringify(run.warn.mock.calls)).not.toContain(run.dir);
      expect(JSON.stringify(run.warn.mock.calls)).not.toContain('local Brew');
      expect(await run.local(run.folder('Brew'))).toEqual(['local Brew', 'local note']);
      expect(run.blocked()).toEqual(bothKeys);
    } finally { spy.mockRestore(); await fs.rm(run.dir, { recursive: true, force: true }); }
  });

  const olderFormat = (body: string) => `---\nname: Brew\ndescription: demo\nupdatedAt: 2026-01-01T00:00:00.000Z\n---\n\n${body}\n`;
  const conflictWarnings = (first: string) => ['skill', 'skill', 'skill-files'].map((kind, index) =>
    ['Companion content could not be restored', { actorId: actor.id, kind, code: index ? 'SKILL_DIRECTORY_CASE_CONFLICT' : first }]);

  it.each(['would succeed', 'would fail'] as const)(
    'does not read the other spelling after the old folder could not be read, when that read %s',
    async outcome => {
      const run = await casedPair();
      const file = path.join(run.folder('Brew'), 'SKILL.md');
      try {
        await fs.writeFile(file, olderFormat('old body'));
        const read = run.readSkill.getMockImplementation()!;
        run.readSkill.mockImplementation(async (id, name) => {
          if (name === 'Brew') throw new Error('EBUSY');
          if (outcome === 'would fail') throw new Error(`EBUSY: resource busy, open '${file}'`);
          return read(id, name);
        });
        await run.take();
        expect(run.readSkill.mock.calls.map(call => call[1])).toEqual(['Brew']);
        expect(await run.local(run.folder('Brew'))).toEqual([olderFormat('old body'), 'local note']);
        expect(run.warn.mock.calls).toEqual(conflictWarnings('EBUSY'));
        expect(run.blocked()).toEqual(bothKeys);
      } finally { await fs.rm(run.dir, { recursive: true, force: true }); }
    },
  );

  it('leaves a save made during the take-over alone after a failed deletion', async () => {
    const run = await casedPair();
    const file = path.join(run.folder('Brew'), 'SKILL.md');
    const readFile = fs.readFile.bind(fs);
    let deletionFailed = false;
    let savedDuringRead = false;
    run.removeSkill.mockImplementation(async () => {
      await fs.writeFile(file, olderFormat('old body'));
      deletionFailed = true;
      throw new Error('EACCES');
    });
    const spy = vi.spyOn(fs, 'readFile').mockImplementation((async (target: string, options?: never) => {
      const content = await readFile(target, options);
      if (deletionFailed && !savedDuringRead && String(target).toLowerCase() === file.toLowerCase()) {
        savedDuringRead = true;
        await fs.writeFile(file, olderFormat('new local changes'));
      }
      return content;
    }) as typeof fs.readFile);
    try {
      await run.take();
      spy.mockRestore();
      expect(run.readSkill.mock.calls.map(call => call[1])).toEqual(['Brew']);
      expect(savedDuringRead).toBe(false);
      expect(await fs.readFile(file, 'utf8')).toBe(olderFormat('old body'));
      expect(run.warn.mock.calls).toEqual(conflictWarnings('EACCES'));
      expect(run.blocked()).toEqual(bothKeys);
    } finally { spy.mockRestore(); await fs.rm(run.dir, { recursive: true, force: true }); }
  });

  it('writes nothing when the folders stop being separate while the other spelling is read', async () => {
    const run = await casedPair();
    try {
      let readDone = false;
      run.host.checkSkillSeparate = async () => !readDone;
      run.readSkill.mockImplementation(async (_id, name) => {
        if (name === 'brew') readDone = true;
        return 'local Brew';
      });
      await run.take();
      expect(readDone).toBe(true);
      expect(await run.local(run.folder('Brew'))).toEqual(['local Brew', 'local note']);
      expect(await run.names()).toEqual(['Brew']);
      expect(run.blocked()).toEqual(bothKeys);
    } finally { await fs.rm(run.dir, { recursive: true, force: true }); }
  });

  it('restores the differently cased skill after the old one is deleted', async () => {
    const run = await casedPair();
    try {
      run.removeSkill.mockImplementation(async (id, name) => { await deleteBotSkill(run.target, id, name); });
      const separate = vi.fn(run.host.checkSkillSeparate!);
      run.host.checkSkillSeparate = separate;
      await run.take();
      expect(run.blocked()).toEqual([]);
      expect(await run.names()).toEqual(['brew']);
      expect(await run.local(run.folder('brew'))).toEqual(['cloud', 'cloud note']);
      expect(separate).not.toHaveBeenCalled();
    } finally { await fs.rm(run.dir, { recursive: true, force: true }); }
  });

  it.each([
    ['skill service account switch', new BotSkillStoreError('OWNER_SCOPE_CHANGED', '账号已切换，请重试')],
    ['skill migration account switch', new BotSkillMigrationAdmissionError('MIGRATION_OWNER_CHANGED')],
    ['take-over fence', new Error('OWNER_CHANGED')],
  ])('stops the take-over at once when the skill check reports a %s', async (_label, failure) => {
    const { host } = fakeLocal({ checkSkillRestore: async () => { throw failure; } });
    const applySkillFiles = vi.fn(async () => []);
    Object.assign(host, { applySkillFiles });
    const { api } = cloud([profilePref,
      { key: 'companion.memory.v1:a.md', value: { filename: 'a.md', content: 'm' } },
      { key: 'companion.memory.v1:b.md', value: null },
      { key: 'companion.skill.v1:gone', value: null },
      { key: 'companion.skill.v1:brew', value: { content: 'cloud' } },
      { key: 'companion.skill-files.v1:gone', value: null },
    ]);
    const { state } = memoryState();
    await expect(materializeCompanion({ api, state, host, actor, roomId: async () => ROOM, resilient: true, download: vi.fn() }))
      .rejects.toBe(failure);
    for (const write of [host.restoreMemory, host.removeMemory, host.saveSkill, host.removeSkill, applySkillFiles])
      expect(write).not.toHaveBeenCalled();
    const entry = state.bot(actor.externalId);
    expect(entry?.demoted).toBe(true);
    expect(entry?.prefs).toEqual({});
    expect(entry?.stored).toBeUndefined();
    expect(entry?.restoreBlockedKeys).toBeUndefined();
  });

  it('keeps a differently cased local skill when the cloud name has no matching deletion', async () => {
    const run = await deletionCase('win32');
    try {
      await fs.rm(run.folder('brew'), { recursive: true });
      await run.writeLocal('Brew');
      const rows = [profilePref, { key: 'companion.skill.v1:brew', value: { content: 'cloud' } }];
      const { host } = fakeLocal({
        checkSkillRestore: (id, live, deleted, deletedFiles) => inspectSkillRestoreNames(path.join(run.dir, 'target'), id, live, deleted, 'win32', deletedFiles),
      });
      const { state } = memoryState();
      const restore = (resilient: boolean) => materializeCompanion({ api: cloud(rows).api, state, host, actor, roomId: async () => ROOM, resilient });
      await expect(restore(false)).rejects.toThrow('RESTORE_INCOMPLETE');
      expect(state.isDemoted(actor.externalId)).toBe(true);
      await restore(true);
      expect(state.isDemoted(actor.externalId)).toBe(false);
      expect(state.bot(actor.externalId)?.restoreBlockedKeys).toEqual(['companion.skill.v1:brew']);
      expect(host.saveSkill).not.toHaveBeenCalled();
      expect(await run.names()).toEqual(['Brew']);
      expect(await fs.readFile(path.join(run.folder('Brew'), 'SKILL.md'), 'utf8')).toBe('local Brew');
    } finally { await fs.rm(run.dir, { recursive: true, force: true }); }
  });
});

describe('skill files on take-over', () => {
  const skill = { key: 'companion.skill.v1:brew', value: { slug: 'brew', content: 'steps' } };
  const file = { path: 'run.sh', size: 2, sha256: 'abc', mediaId: 'media-1', executable: true };
  const take = async (prefs: Array<{ key: string; value: unknown }>, download = vi.fn(async () => ({ name: 'run.sh', category: 'file', mimeType: 'application/octet-stream', size: 2, url: null, path: '/downloads/run.sh' })), localFiles: Array<{ path: string; sha256: string }> = []) => {
    const { api } = cloud([profilePref, ...prefs]);
    const local = fakeLocal();
    const order: string[] = [];
    const fetched: Array<string | null> = [];
    const applySkillFiles = vi.fn(async (_bot: string, _slug: string, files: Array<{ path: string }>, fetch: (f: never) => Promise<string | null>, _options: { removeOthers: boolean }, _fence: unknown) => {
      order.push('files');
      for (const entry of files) fetched.push(await fetch(entry as never));
      return fetched.flatMap((value, index) => (value === null ? [files[index]!.path] : []));
    });
    const { state } = memoryState();
    const run = materializeCompanion({ api, state, host: { ...local.host, applySkillFiles, saveSkill: async () => { order.push('skill'); }, readSkillFiles: async () => localFiles } as never, actor, roomId: async () => ROOM, download });
    return { run, state, applySkillFiles, order, fetched, download };
  };

  it('fills the folder after SKILL.md and remembers the upload, so the new home does not send it again', async () => {
    const list = { key: 'companion.skill-files.v1:brew', value: { slug: 'brew', files: [file] } };
    const { run, state, applySkillFiles, order, fetched, download } = await take([list, skill]);
    await run;
    expect(order).toEqual(['skill', 'files']);
    expect(applySkillFiles).toHaveBeenCalledWith('bot_mia', 'brew', [file], expect.any(Function), { removeOthers: true, keep: [] }, expect.anything());
    expect(download).toHaveBeenCalledWith(ROOM, 'media-1');
    expect(fetched).toEqual(['/downloads/run.sh']);
    expect(state.bot('bot_mia')?.skillFileMedia).toEqual({ abc: 'media-1' });
    expect(state.bot('bot_mia')?.prefs['companion.skill-files.v1:brew']).toMatchObject({ hash: valueHash(list.value), local: true });
  });

  it('removes nothing on an incomplete list, and empties the folder on a tombstone', async () => {
    const partial = await take([skill, { key: 'companion.skill-files.v1:brew', value: { slug: 'brew', files: [file], omitted: ['big.bin'] } }]);
    await partial.run;
    expect(partial.applySkillFiles.mock.calls[0]?.[4]).toEqual({ removeOthers: true, keep: ['big.bin'] });
    expect(partial.state.bot('bot_mia')?.skillFileGaps).toEqual({ brew: { omitted: ['big.bin'] } });
    const cut = await take([skill, { key: 'companion.skill-files.v1:brew', value: { slug: 'brew', files: [file], truncated: true } }]);
    await cut.run;
    expect(cut.applySkillFiles.mock.calls[0]?.[4]).toEqual({ removeOthers: false, keep: [] });
    const removed = await take([skill, { key: 'companion.skill-files.v1:brew', value: null }]);
    await removed.run;
    expect(removed.applySkillFiles.mock.calls[0]?.slice(2, 3)).toEqual([[]]);
    expect(removed.applySkillFiles.mock.calls[0]?.[4]).toEqual({ removeOthers: true, keep: [] });
  });

  it('leaves a skill alone when an older home sent no list', async () => {
    const { run, applySkillFiles } = await take([skill]);
    await run;
    expect(applySkillFiles).not.toHaveBeenCalled();
  });

  it('retries a download that may still work, and takes over without one that never will', async () => {
    const list = { key: 'companion.skill-files.v1:brew', value: { slug: 'brew', files: [file] } };
    const failing = await take([skill, list], vi.fn(async () => { throw new Error('ECONNRESET'); }));
    await expect(failing.run).rejects.toThrow('RESTORE_INCOMPLETE');
    expect(failing.state.bot('bot_mia')?.demoted).toBe(true);
    const gone = await take([skill, list], vi.fn(async () => { throw Object.assign(new Error('MEDIA_NOT_FOUND'), { status: 404 }); }));
    await gone.run;
    expect(gone.fetched).toEqual([null]);
    expect(gone.state.bot('bot_mia')?.demoted).toBeUndefined();
    expect(gone.state.bot('bot_mia')?.skillFileGaps).toEqual({ brew: { omitted: ['run.sh'] } });
    const older = await take([skill, list], vi.fn(async () => { throw Object.assign(new Error('MEDIA_NOT_FOUND'), { status: 404 }); }), [{ path: 'run.sh', sha256: 'old' }]);
    await older.run;
    expect(older.state.bot('bot_mia')?.skillFileGaps).toEqual({ brew: { omitted: ['run.sh'], stale: { 'run.sh': 'old' } } });
  });

  it('imports only the hot window on take-over of a large room and records localPrunedBefore', async () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const room = Array.from({ length: 500 }, (_, i) => {
      const seq = 500 - i;
      const ageDays = i < 150 ? 2 : 35 + i;
      return roomMessage(`m${seq}`, seq, i % 2 ? 'actor-1' : 'human', `msg ${seq}`, now - ageDays * dayMs);
    });
    const { api } = fakeApi((route, method) => {
      if (route === '/preferences' && method === 'GET') return [{ ...profilePref, revision: 1 }];
      if (route.startsWith(`/conversations/${ROOM}/messages?`)) {
        const before = /before=(\d+)/.exec(route)?.[1];
        return room.filter(row => !before || BigInt(row.seq) < BigInt(before)).slice(0, 100);
      }
      throw new Error(`unexpected ${method} ${route}`);
    });
    const local = fakeLocal();
    const { state } = memoryState();
    const result = await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM });
    expect(result.inserted).toBe(300);
    expect(state.bot('bot_mia')?.localPrunedBefore).toBe(Date.parse(room[299]!.createdAt));

    const full = await importCloudHistoryDetailed({
      api,
      host: local.host,
      sessionId: 'session-1',
      botActorId: actor.id,
      roomId: ROOM,
      mode: 'full',
    });
    expect(full.inserted).toBe(200);
    expect(full.hasMoreOlder).toBe(false);
  });

  it('selects the hot window by message time when older backfilled history is at newer cloud sequences', async () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const recent = Array.from({ length: 200 }, (_, index) => {
      const seq = index + 1;
      return roomMessage(`recent-${seq}`, seq, 'human', `recent ${seq}`, now - (200 - seq) * 10 * 60_000);
    });
    const backfilled = Array.from({ length: 300 }, (_, index) => {
      const seq = 201 + index;
      return roomMessage(`old-${seq}`, seq, 'human', `old ${seq}`, now - (400 - index) * dayMs);
    });
    const room = [...backfilled, ...recent].sort((a, b) => Number(b.seq) - Number(a.seq));
    const { api } = fakeApi((route, method) => {
      if (route === '/preferences' && method === 'GET') return [{ ...profilePref, revision: 1 }];
      if (route.startsWith(`/conversations/${ROOM}/messages?`)) {
        const before = /before=(\d+)/.exec(route)?.[1];
        return room.filter(row => !before || BigInt(row.seq) < BigInt(before)).slice(0, 100);
      }
      throw new Error(`unexpected ${method} ${route}`);
    });
    const local = fakeLocal();
    const { state } = memoryState();
    const result = await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => ROOM });
    expect(result.inserted).toBe(300);
    expect(local.rows.some(row => row.clientId === 'cloud-history:recent-200')).toBe(true);
    expect(local.rows.some(row => row.clientId === 'cloud-history:recent-1')).toBe(true);
    expect(local.rows.some(row => row.clientId === 'cloud-history:old-201')).toBe(false);
    expect(state.bot('bot_mia')?.localPrunedBefore).toBe(Date.parse(backfilled[200]!.createdAt));
  });

  it('imports only messages after sinceCreatedAt in incremental mode without resurrecting older pruned rows', async () => {
    const now = 1_800_000_000_000;
    const room = [
      roomMessage('m3', 3, 'actor-1', 'new report', now),
      roomMessage('m2', 2, 'human', 'recent', now - 120_000),
      roomMessage('m1', 1, 'human', 'pruned old', now - 86_400_000),
    ];
    const { api } = cloud([profilePref], room);
    const local = fakeLocal();
    const outcome = await importCloudHistoryDetailed({
      api,
      host: local.host,
      sessionId: 'session-1',
      botActorId: actor.id,
      roomId: ROOM,
      mode: 'incremental',
      sinceCreatedAt: now - 600_000,
    });
    expect(outcome.inserted).toBe(2);
    expect(vi.mocked(local.host.insertHistory).mock.calls.map(call => call[1].clientId)).toEqual([
      'cloud-history:m2',
      'cloud-history:m3',
    ]);
  });

  it('does not advance local history if the truncation marker cannot be saved', async () => {
    const now = 1_800_000_000_000;
    const room = Array.from({ length: 100 }, (_, index) =>
      roomMessage(`m${100 - index}`, 100 - index, actor.id, 'report', now - index * 1_000));
    const { api } = cloud([], room);
    const local = fakeLocal();
    const write = vi.fn(() => { throw new Error('ENOSPC'); });
    const state = createCompanionCloudState({ filePath: 'state.json', io: { read: () => null, write } });

    await expect(importCloudHistoryDetailed({
      api, host: local.host, sessionId: 'session-1', botActorId: actor.id, roomId: ROOM,
      mode: 'incremental', sinceCreatedAt: now - 600_000, maxPages: 1, historyState: { state, botId: actor.externalId },
    })).rejects.toThrow('ENOSPC');
    expect(write).toHaveBeenCalledOnce();
    expect(local.host.insertHistory).not.toHaveBeenCalled();
    expect(state.bot(actor.externalId)).toBeNull();
  });

  it('rechecks a clear that completes during attachment download and preserves later messages', async () => {
    const now = 1_800_000_000_000;
    const { api } = cloud([], [
      roomMessage('after-clear', 2, 'actor-1', 'keep', now + 1),
      { ...roomMessage('old', 1, 'human', 'old attachment', now - 1),
        content: [{ type: 'media', mediaId: 'old-photo', caption: 'old photo' }] },
    ]);
    const enteredDownload = Promise.withResolvers<void>();
    const resumeDownload = Promise.withResolvers<void>();
    let clearedAt: number | null = null;
    const local = fakeLocal({ sessionClearedAt: async () => clearedAt });
    const pending = importCloudHistoryDetailed({
      api, host: local.host, sessionId: 'session-1', botActorId: actor.id, roomId: ROOM, mode: 'full',
      download: async () => {
        enteredDownload.resolve();
        await resumeDownload.promise;
        return { name: 'old.jpg', category: 'image', mimeType: 'image/jpeg', size: 10, url: 'cindy-media://old', path: null };
      },
    });
    await enteredDownload.promise;
    clearedAt = now;
    resumeDownload.resolve();
    expect(await pending).toEqual({ inserted: 1, hasMoreOlder: false, maxInsertedCreatedAt: now + 1 });
    expect(local.host.insertHistory).toHaveBeenCalledOnce();
    expect(local.host.insertHistory).toHaveBeenCalledWith('session-1', expect.objectContaining({
      clientId: 'cloud-history:after-clear', expectedClearBoundaryMs: now,
    }), expect.anything());
  });

  it('does not count a historical insert rejected by a newer clear boundary at commit', async () => {
    const now = 1_800_000_000_000;
    const { api } = cloud([], [roomMessage('old', 1, 'human', 'before clear', now - 1)]);
    let clearedAt: number | null = null;
    const insert = vi.fn(async () => {
      clearedAt = now;
      throw Object.assign(new Error('clear boundary changed'), { code: 'REMOTE_OPTIMISTIC_INPUT_CLEARED' });
    });
    const local = fakeLocal({ sessionClearedAt: async () => clearedAt, insertHistory: insert });
    const outcome = await importCloudHistoryDetailed({
      api, host: local.host, sessionId: 'session-1', botActorId: actor.id, roomId: ROOM, mode: 'full',
    });
    expect(outcome).toEqual({ inserted: 0, hasMoreOlder: false, maxInsertedCreatedAt: null });
    expect(insert).toHaveBeenCalledWith('session-1', expect.objectContaining({ expectedClearBoundaryMs: null }), expect.anything());
  });

  it('skips messages at or before sessionClearedAt and reports maxInsertedCreatedAt in full import mode', async () => {
    const now = 1_800_000_000_000;
    const room = [
      roomMessage('m3', 3, 'actor-1', 'after clear', now),
      roomMessage('m2', 2, 'human', 'at clear boundary', now - 10_000),
      roomMessage('m1', 1, 'human', 'before clear', now - 20_000),
    ];
    const { api } = cloud([], room);
    const local = fakeLocal();
    const outcome = await importCloudHistoryDetailed({
      api,
      host: {
        ...local.host,
        sessionClearedAt: async () => now - 10_000,
      },
      sessionId: 'session-1',
      botActorId: actor.id,
      roomId: ROOM,
      mode: 'full',
    });
    expect(outcome).toEqual({
      inserted: 1,
      hasMoreOlder: false,
      maxInsertedCreatedAt: now,
    });
    expect(vi.mocked(local.host.insertHistory).mock.calls.map(call => call[1].clientId)).toEqual([
      'cloud-history:m3',
    ]);
  });

  it('retries a post-clear message with the refreshed clear boundary after a concurrent clear race', async () => {
    const now = 1_800_000_000_000;
    const { api } = cloud([], [
      roomMessage('after-clear', 2, 'actor-1', 'new message after clear', now + 5_000),
      roomMessage('before-clear', 1, 'human', 'old message before clear', now - 5_000),
    ]);
    let clearedAt: number | null = null;
    const seenBoundaries: Array<number | null | undefined> = [];
    const insert = vi.fn(async (_sessionId: string, entry: { clientId: string; expectedClearBoundaryMs?: number | null }) => {
      seenBoundaries.push(entry.expectedClearBoundaryMs);
      if (entry.expectedClearBoundaryMs === null) {
        clearedAt = now;
        throw Object.assign(new Error('clear boundary changed'), { code: 'REMOTE_OPTIMISTIC_INPUT_CLEARED' });
      }
    });
    const local = fakeLocal({ sessionClearedAt: async () => clearedAt, insertHistory: insert });
    const outcome = await importCloudHistoryDetailed({
      api,
      host: local.host,
      sessionId: 'session-1',
      botActorId: actor.id,
      roomId: ROOM,
      mode: 'full',
    });
    expect(outcome).toEqual({
      inserted: 1,
      hasMoreOlder: false,
      maxInsertedCreatedAt: now + 5_000,
    });
    expect(seenBoundaries).toEqual([null, now]);
    expect(insert).toHaveBeenCalledTimes(2);
    expect(insert).toHaveBeenLastCalledWith('session-1', expect.objectContaining({
      clientId: 'cloud-history:after-clear',
      expectedClearBoundaryMs: now,
    }), expect.anything());
  });

  it('applies cloud clear boundary before importing history on cross-device takeover, skips pre-clear images, and drops stale localPrunedBefore', async () => {
    const now = Date.now();
    const clearAt = now - 5_000;
    const order: string[] = [];
    let localClearedAt: number | null = null;
    const download = vi.fn(async () => ({
      id: 'media-old',
      name: 'old.png',
      category: 'image' as const,
      mimeType: 'image/png',
      size: 3,
      url: 'cindy-media://blobs/old',
      path: null,
    }));
    const preClearWithImage = {
      id: 'pre-img',
      seq: '1',
      authorId: 'human',
      origin: 'chat',
      deleted: false,
      threadRootId: null,
      createdAt: iso(now - 20_000),
      content: [
        { type: 'text', text: 'old prompt' },
        { type: 'image', mediaId: 'media-old', mime: 'image/png', filename: 'old.png' },
      ],
    };
    const atClear = roomMessage('at-clear', 2, 'actor-1', 'old reply', clearAt);
    const postClearUser = roomMessage('post-user', 3, 'human', 'after clear prompt', now - 2_000);
    const postClearReply = roomMessage('post-reply', 4, 'actor-1', 'after clear reply', now);
    const { api } = cloud(
      [profilePref, { key: COMPANION_SESSION_CLEAR_KEY, value: { clearedAtMs: clearAt } }],
      [postClearReply, postClearUser, atClear, preClearWithImage],
    );
    const { state } = memoryState();
    state.update(actor.externalId, actor.id, entry => { entry.localPrunedBefore = clearAt - 1_000; });
    const local = fakeLocal({
      sessionClearedAt: async () => localClearedAt,
      applySessionClearedAt: vi.fn(async (_sessionId: string, ms: number) => {
        order.push(`clear:${ms}`);
        localClearedAt = ms;
        return true;
      }),
      insertHistory: vi.fn(async (_sessionId: string, entry: { clientId: string; expectedClearBoundaryMs?: number | null }) => {
        order.push(`insert:${entry.clientId}:${entry.expectedClearBoundaryMs}`);
      }),
    });

    const result = await materializeCompanion({
      api,
      state,
      host: local.host,
      actor,
      roomId: async () => ROOM,
      download,
    });

    expect(result.inserted).toBe(2);
    expect(result.rebuild).toBe('rebuilt');
    expect(order).toEqual([
      `clear:${clearAt}`,
      `insert:cloud-history:post-user:${clearAt}`,
      `insert:cloud-history:post-reply:${clearAt}`,
    ]);
    expect(download).not.toHaveBeenCalled();
    expect(state.bot(actor.externalId)?.localPrunedBefore).toBeUndefined();
    expect(state.bot(actor.externalId)?.prefs[COMPANION_SESSION_CLEAR_KEY]).toMatchObject({
      local: true,
      clearedAtMs: clearAt,
    });
  });

  it('triggers context rebuild and drops stale localPrunedBefore when cloud clear advances with zero post-clear messages', async () => {
    const now = Date.now();
    const clearAt = now - 1_000;
    let localClearedAt: number | null = null;
    const { api } = cloud(
      [profilePref, { key: COMPANION_SESSION_CLEAR_KEY, value: { clearedAtMs: clearAt } }],
      [roomMessage('old-1', 1, 'human', 'before clear', now - 10_000)],
    );
    const { state } = memoryState();
    state.update(actor.externalId, actor.id, entry => { entry.localPrunedBefore = clearAt; });
    const local = fakeLocal({
      sessionClearedAt: async () => localClearedAt,
      applySessionClearedAt: vi.fn(async (_sessionId: string, ms: number) => {
        localClearedAt = ms;
        return true;
      }),
    });

    const result = await materializeCompanion({
      api,
      state,
      host: local.host,
      actor,
      roomId: async () => ROOM,
    });

    expect(result.inserted).toBe(0);
    expect(result.rebuild).toBe('rebuilt');
    expect(local.host.insertHistory).not.toHaveBeenCalled();
    expect(local.host.rebuildContext).toHaveBeenCalledTimes(1);
    expect(state.bot(actor.externalId)?.localPrunedBefore).toBeUndefined();
  });

  it('skips spurious rebuild on idempotent re-takeover when local clear boundary already covers cloud clear', async () => {
    const clearAt = 1_800_000_000_000;
    const { api } = cloud(
      [profilePref, { key: COMPANION_SESSION_CLEAR_KEY, value: { clearedAtMs: clearAt } }],
      [roomMessage('old-1', 1, 'human', 'before clear', clearAt - 5_000)],
    );
    const { state } = memoryState();
    const local = fakeLocal({
      sessionClearedAt: async () => clearAt + 5_000,
      applySessionClearedAt: vi.fn(async () => false),
    });

    const result = await materializeCompanion({
      api,
      state,
      host: local.host,
      actor,
      roomId: async () => ROOM,
    });

    expect(result.inserted).toBe(0);
    expect(result.rebuild).toBe('skipped');
    expect(local.host.rebuildContext).not.toHaveBeenCalled();
  });

  it('aborts takeover before importing any cloud history if applySessionClearedAt fails', async () => {
    const clearAt = Date.now();
    const { api } = cloud(
      [profilePref, { key: COMPANION_SESSION_CLEAR_KEY, value: { clearedAtMs: clearAt } }],
      [roomMessage('old-1', 1, 'human', 'before clear', clearAt - 5_000)],
    );
    const local = fakeLocal({
      applySessionClearedAt: vi.fn(async () => { throw new Error('CLEAR_DB_FAILED'); }),
    });

    await expect(materializeCompanion({
      api,
      state: memoryState().state,
      host: local.host,
      actor,
      roomId: async () => ROOM,
    })).rejects.toThrow('CLEAR_DB_FAILED');
    expect(local.host.insertHistory).not.toHaveBeenCalled();
  });

  it('imports newer incremental messages even when preceded by a full page of backfilled older rows', async () => {
    const now = 1_800_000_000_000;
    const backfilled = Array.from({ length: 100 }, (_, i) =>
      roomMessage(`old-${200 - i}`, 200 - i, 'human', 'backfilled old', now - (90 + i) * 86_400_000));
    const fresh = [
      roomMessage('report-new', 100, actor.id, 'private report', now - 30_000),
      roomMessage('recent-user', 99, 'human', 'recent question', now - 60_000),
    ];
    const room = [...backfilled, ...fresh];
    const { api, calls } = fakeApi((route, method) => {
      if (route === '/preferences' && method === 'GET') return [{ ...profilePref, revision: 1 }];
      if (route.startsWith(`/conversations/${ROOM}/messages?`)) {
        const before = /before=(\d+)/.exec(route)?.[1];
        return room.filter(row => !before || BigInt(row.seq) < BigInt(before)).slice(0, 100);
      }
      throw new Error(`unexpected ${method} ${route}`);
    });
    const local = fakeLocal();
    const outcome = await importCloudHistoryDetailed({
      api,
      host: local.host,
      sessionId: 'session-1',
      botActorId: actor.id,
      roomId: ROOM,
      mode: 'incremental',
      sinceCreatedAt: now - 600_000,
    });
    expect(calls.map(call => call.route)).toEqual([
      `/conversations/${ROOM}/messages?limit=100`,
      `/conversations/${ROOM}/messages?limit=100&before=101`,
    ]);
    expect(outcome.inserted).toBe(2);
    expect(outcome.hasMoreOlder).toBe(false);
    expect(vi.mocked(local.host.insertHistory).mock.calls.map(call => call[1].clientId)).toEqual([
      'cloud-history:recent-user',
      'cloud-history:report-new',
    ]);
  });

  it('logs only controlled error codes when attachment download fails during history import', async () => {
    const now = 1_800_000_000_000;
    const local = fakeLocal();
    const log = { warn: vi.fn(), info: vi.fn() };
    const inserted = await importCloudHistoryMessages({
      host: local.host,
      sessionId: 'session-1',
      roomId: ROOM,
      messages: [{
        id: 'm-att-1',
        role: 'assistant',
        text: 'hello',
        createdAt: now,
        attachments: [
          { mediaId: 'med-1', name: 'a.png' },
          { mediaId: 'med-2', name: 'b.png' },
        ],
      }],
      download: async (_roomId, mediaId) => {
        if (mediaId === 'med-1') {
          throw Object.assign(new Error('ENOSPC: no space left on /Users/secret/blob'), { code: 'ENOSPC' });
        }
        throw new Error('failed writing /Users/secret/other.png');
      },
      log,
    });
    expect(inserted).toBe(1);
    expect(log.warn).toHaveBeenNthCalledWith(1, 'Companion history attachment not brought over', { code: 'ENOSPC' });
    expect(log.warn).toHaveBeenNthCalledWith(2, 'Companion history attachment not brought over', { code: 'ATTACHMENT_DOWNLOAD_FAILED' });
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('/Users/secret');
  });
});
