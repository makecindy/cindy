import { spawnSync } from 'node:child_process';
import { promises as fs, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROJECT_ALIASES_CHANGED_CHANNEL } from '@cindy/maker-shared/project-alias-sync';
import type { ProjectScheduleConfig } from '../../scheduler-host/project-automation-loader.js';

import { MEMORY_STORAGE_MIGRATION_RECEIPT, memoryScopeDirName, resolveMemoryScopeKey } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loader = vi.hoisted(() => ({
  loadProjectSchedules: vi.fn<(dir: string) => Promise<Array<Partial<ProjectScheduleConfig> & { id: string }> | null>>(async () => null),
  upsertSchedule: vi.fn(async (_dir: string, _config: ProjectScheduleConfig, _options?: unknown) => ({})),
  removeSchedule: vi.fn(async () => ({})),
}));
const aliases = vi.hoisted(() => ({
  rows: [] as Array<{ projectKey: string; alias: string }>,
  upsert: vi.fn(async (projectKey: string, alias: string) => ({ projectKey, alias })),
  send: vi.fn(),
  tap: vi.fn(),
  ownerStamp: { dataOwnerId: 'fixture', ownerGeneration: 1 },
}));

const snapshot = vi.hoisted(() => vi.fn(async () => ({})));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp' },
  BrowserWindow: { getAllWindows: () => [{ webContents: { send: aliases.send } }] } }));
vi.mock('../../git-snapshot/gitSnapshotService.js', () => ({ createSnapshotDetailed: snapshot }));
vi.mock('../../scheduler-host/index.desktop.js', () => ({ getProjectAutomationLoader: () => loader }));
vi.mock('../../i18n.desktop.js', () => ({ t: () => '{{name}} · Review memory' }));
vi.mock('../../localDb/ipc/projectAliasesCore.js', () => ({
  listProjectAliases: async () => aliases.rows,
  upsertProjectAlias: aliases.upsert,
}));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({}) }));
vi.mock('../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => ({ ownerStamp: aliases.ownerStamp }),
  isDataOwnerBroadcastScopeCurrent: () => true,
  tapWindowBroadcast: aliases.tap,
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({ isTrustedAppRendererWindow: () => true }));
vi.mock('../../localDb/ipc/recentWorkdirs.js', () => ({ normalizeRecentWorkdirPath: (p: string) => p, upsertRecentWorkdir: async () => false }));
vi.mock('../../worktree/WorktreeManager.js', () => ({ detectCwd: async () => ({ gitInstalled: false }) }));

import { BOT_PROJECT_LOCAL_GITIGNORE, BOT_PROJECT_MEMORY_GITIGNORE, createBotDefaultProjectSchedule, ensureBotProjectAutomations, ensureTeammateProjectIgnored, moveTeammateMemoryIntoProject } from '../botProjectMode.js';
import { nameBotProject, prepareBotProjectWorkspace } from '../botProjectMode.desktop.js';
import { teammateProjectMemoryDir, teammateWorkspaceDir } from '../botProjectMemory.js';
import { importBotSkillFiles } from '../botSkillStore.js';
import { OWN_RULES_HEADING, importedStandardSkill } from '../botProjectTemplate.js';

it('gives a new default task model inheritance while retaining every existing model preference', () => {
  const defaults = { id: 'future-default-task', name: 'Future default', prompt: 'Do useful work', cronExpr: '0 9 * * *' };
  expect(createBotDefaultProjectSchedule(defaults)).toMatchObject({ ...defaults, followTeammateModel: true });
  const chosen = { ...defaults, model: 'chosen-c', providerId: 'custom', fastMode: 'ultrafast' as const };
  expect(createBotDefaultProjectSchedule(defaults, chosen)).toMatchObject(chosen);
  expect(createBotDefaultProjectSchedule(defaults, chosen).followTeammateModel).toBeUndefined();
  expect(createBotDefaultProjectSchedule(defaults, { ...defaults, followTeammateModel: false }).followTeammateModel).toBe(false);
  expect(createBotDefaultProjectSchedule(defaults, { ...defaults, followTeammateModel: true }).followTeammateModel).toBe(true);
});

describe('ensureBotProjectAutomations', () => {
  let root = '';
  let workingDir = '';
  beforeEach(async () => {
    vi.clearAllMocks();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'teammate-review-'));
    workingDir = path.join(root, 'workspace');
    await fs.mkdir(workingDir);
  });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  it('is retired and no longer creates per-teammate memory review schedules or check scripts', async () => {
    const route = { harness: 'pi' as const, model: 'm1', providerId: 'p1', effort: 'medium', fastMode: false };
    await expect(ensureBotProjectAutomations({ botId: 'bot-1', displayName: 'Mimi', workingDir, route })).resolves.toBe(false);
    expect(loader.upsertSchedule).not.toHaveBeenCalled();
    await expect(fs.stat(path.join(root, '.memory-review-check-v1.cjs'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('nameBotProject', () => {
  beforeEach(() => { vi.clearAllMocks(); aliases.rows = []; });

  it('gives the standard name, follows renames, and keeps a name the user chose', async () => {
    await nameBotProject('bot-1', '/w', 'Cindy');
    expect(aliases.upsert).toHaveBeenLastCalledWith('local:/w', 'Buddy Cindy');

    aliases.rows = [{ projectKey: 'local:/w', alias: 'Cindy' }];
    await nameBotProject('bot-1', '/w', 'Cindy');
    expect(aliases.upsert).toHaveBeenLastCalledWith('local:/w', 'Buddy Cindy');

    aliases.rows = [{ projectKey: 'local:/w', alias: 'Teammate Cindy' }];
    await nameBotProject('bot-1', '/w', 'Mimi', 'Cindy');
    expect(aliases.upsert).toHaveBeenLastCalledWith('local:/w', 'Buddy Mimi');

    aliases.rows = [{ projectKey: 'local:/w', alias: 'Teammate Mimi' }];
    await nameBotProject('bot-1', '/w', 'Mimi');
    expect(aliases.upsert).toHaveBeenLastCalledWith('local:/w', 'Buddy Mimi');

    aliases.upsert.mockClear();
    aliases.rows = [{ projectKey: 'local:/w', alias: 'Buddy Mimi' }];
    await nameBotProject('bot-1', '/w', 'Mimi');
    expect(aliases.upsert).not.toHaveBeenCalled();

    aliases.upsert.mockClear();
    aliases.rows = [{ projectKey: 'local:/w', alias: 'My notes' }];
    await nameBotProject('bot-1', '/w', 'Mimi', 'Cindy');
    expect(aliases.upsert).not.toHaveBeenCalled();
  });

  it('broadcasts a saved teammate alias to the desktop sidebar and remote subscribers', async () => {
    aliases.rows = [{ projectKey: 'local:/w', alias: 'Buddy Cindy' }];
    await nameBotProject('bot-1', '/w', 'Mimi', 'Cindy');
    expect(aliases.upsert).toHaveBeenCalledWith('local:/w', 'Buddy Mimi');
    expect(aliases.send).toHaveBeenCalledExactlyOnceWith(PROJECT_ALIASES_CHANGED_CHANNEL, {}, aliases.ownerStamp);
    expect(aliases.tap).toHaveBeenCalledExactlyOnceWith(PROJECT_ALIASES_CHANGED_CHANNEL, {}, aliases.ownerStamp);
  });
});

describe('moveTeammateMemoryIntoProject', () => {
  let root = '';
  beforeEach(async () => {
    snapshot.mockClear();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'teammate-memory-move-'));
  });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const put = async (dir: string, name: string, content: string) => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, name), content, 'utf8');
  };
  const gitAvailable = spawnSync('git', ['--version']).status === 0;

  it('keeps a prepared project usable and retries an unverified legacy move later', async () => {
    const workspace = teammateWorkspaceDir(root, 'bot_mia');
    const inside = teammateProjectMemoryDir(workspace);
    const outside = path.join(root, 'maker-memory', memoryScopeDirName(await resolveMemoryScopeKey(workspace)));
    await put(inside, MEMORY_STORAGE_MIGRATION_RECEIPT, '{}');
    await put(inside, 'project_current.md', 'current');
    await put(outside, 'project_old.md', 'original');
    const move = () => moveTeammateMemoryIntoProject({ botId: 'bot_mia', ownerRoot: root, workspace });
    await expect(move()).resolves.toBeNull();
    expect((await fs.readdir(inside)).sort()).toEqual([MEMORY_STORAGE_MIGRATION_RECEIPT, 'project_current.md']);
    expect(await fs.readFile(path.join(outside, 'project_old.md'), 'utf8')).toBe('original');
    await put(outside, 'meta.json', JSON.stringify({ absPath: workspace }));
    await expect(move()).resolves.toBe(1);
    expect(await fs.readFile(path.join(inside, 'project_old.md'), 'utf8')).toBe('original');
    expect(await fs.readFile(path.join(inside, 'project_current.md'), 'utf8')).toBe('current');
  });

  it('does not publish a staged note if the legacy directory changes owners', async () => {
    const workspace = teammateWorkspaceDir(root, 'bot_mia');
    const outside = path.join(root, 'maker-memory', memoryScopeDirName(await resolveMemoryScopeKey(workspace)));
    await put(outside, 'meta.json', JSON.stringify({ absPath: workspace }));
    await put(outside, 'project_launch.md', 'original');
    const copy = fs.copyFile.bind(fs);
    const swap = vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (from, to, flags) => {
      writeFileSync(path.join(outside, 'meta.json'), JSON.stringify({ absPath: path.join(root, 'bots-bot_mia-workspace') }));
      writeFileSync(path.join(outside, 'project_launch.md'), 'another project');
      await copy(from, to, flags);
    });
    try {
      await expect(moveTeammateMemoryIntoProject({ botId: 'bot_mia', ownerRoot: root, workspace }))
        .rejects.toMatchObject({ code: 'invalid-scope' });
      expect(swap).toHaveBeenCalledOnce();
      expect(await fs.readdir(teammateProjectMemoryDir(workspace))).toEqual([]);
    } finally {
      swap.mockRestore();
    }
  });

  it('leaves a colliding project untouched when moving teammate memory', async () => {
    const workspace = teammateWorkspaceDir(root, 'bot_mia');
    const outside = path.join(root, 'maker-memory', memoryScopeDirName(await resolveMemoryScopeKey(workspace)));
    const other = path.join(root, 'bots-bot_mia-workspace');
    await put(outside, 'meta.json', JSON.stringify({ absPath: other }));
    await put(outside, 'project_launch.md', 'other project');
    expect(await moveTeammateMemoryIntoProject({ botId: 'bot_mia', ownerRoot: root, workspace })).toBe(0);
    expect(await fs.readFile(path.join(outside, 'project_launch.md'), 'utf8')).toBe('other project');
    expect(await fs.readdir(teammateProjectMemoryDir(workspace))).not.toContain('project_launch.md');
  });

  it.skipIf(!gitAvailable)('moves the memory into the project once, never over newer records, keeping the old place', async () => {
    const workspace = teammateWorkspaceDir(root, 'bot_mia');
    await fs.mkdir(workspace, { recursive: true });
    expect(spawnSync('git', ['init', '-q'], { cwd: workspace }).status).toBe(0);
    const outside = path.join(root, 'maker-memory', memoryScopeDirName(await resolveMemoryScopeKey(workspace)));
    const inside = teammateProjectMemoryDir(workspace);
    await put(outside, 'meta.json', JSON.stringify({ absPath: workspace }));
    await put(outside, 'user_tea.md', 'older');
    await put(outside, 'project_launch.md', 'only outside');
    await put(outside, 'MEMORY.md', 'old index');
    await put(inside, 'user_tea.md', 'newer');
    await expect(ensureTeammateProjectIgnored({ workspace })).resolves.toBe('ready');

    await expect(moveTeammateMemoryIntoProject({ botId: 'bot_mia', ownerRoot: root, workspace })).resolves.toBe(1);
    expect(await fs.readFile(path.join(inside, 'user_tea.md'), 'utf8')).toBe('newer');
    expect(await fs.readFile(path.join(inside, 'project_launch.md'), 'utf8')).toBe('only outside');
    expect((await fs.readdir(inside)).sort()).toEqual([MEMORY_STORAGE_MIGRATION_RECEIPT, 'project_launch.md', 'user_tea.md']);
    expect((await fs.readdir(outside)).sort()).toEqual(['MEMORY.md', 'meta.json', 'project_launch.md', 'user_tea.md']);
    expect(snapshot).toHaveBeenCalledOnce();

    const ignored = (file: string) => spawnSync('git', ['check-ignore', '-q', file], { cwd: workspace }).status === 0;
    for (const file of ['fts.db', 'fts.db-wal', 'meta.json', 'user_tea.md.12.ab.tmp']) {
      expect(ignored(`.cindy/memory/${file}`), file).toBe(true);
    }
    for (const file of ['MEMORY.md', 'user_tea.md', MEMORY_STORAGE_MIGRATION_RECEIPT]) {
      expect(ignored(`.cindy/memory/${file}`), file).toBe(false);
    }

    await fs.rm(path.join(inside, 'project_launch.md'));
    await expect(moveTeammateMemoryIntoProject({ botId: 'bot_mia', ownerRoot: root, workspace })).resolves.toBeNull();
    await expect(fs.stat(path.join(inside, 'project_launch.md'))).rejects.toThrow();
    expect(snapshot).toHaveBeenCalledOnce();
  });
});

describe('ensureTeammateProjectIgnored', () => {
  let root = '';
  afterEach(async () => { if (root) await fs.rm(root, { recursive: true, force: true }); });

  it('keeps the memory store receipt versioned under the name maker-core writes', () => {
    expect(BOT_PROJECT_MEMORY_GITIGNORE).toContain(`!.cindy/memory/${MEMORY_STORAGE_MIGRATION_RECEIPT}`);
  });

  it('appends the ordered block below the owner\'s lines, once', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'teammate-gitignore-'));
    const workspace = teammateWorkspaceDir(root, 'bot_mia');
    await fs.mkdir(workspace, { recursive: true });
    const before = 'node_modules/\r\n.env\r\n# mine\r\n!keep.log';
    await fs.writeFile(path.join(workspace, '.gitignore'), before);
    await fs.writeFile(path.join(workspace, '.env'), 'COMMITTED=1');

    await expect(ensureTeammateProjectIgnored({ botId: 'bot_mia', workspace })).resolves.toBe('ready');
    const text = await fs.readFile(path.join(workspace, '.gitignore'), 'utf8');
    expect(text).toBe(`${before}\r\n\r\n${[
      '# Cindy: keep credentials, environments, worktrees and memory caches out of versions',
      ...BOT_PROJECT_LOCAL_GITIGNORE, ...BOT_PROJECT_MEMORY_GITIGNORE,
    ].join('\r\n')}\r\n`);
    await expect(fs.readFile(path.join(workspace, '.env'), 'utf8')).resolves.toBe('COMMITTED=1');

    await fs.writeFile(path.join(workspace, '.gitignore'), text.replace('token.json\r\n', ''));
    await expect(ensureTeammateProjectIgnored({ botId: 'bot_mia', workspace })).resolves.toBe('ready');
    expect(await fs.readFile(path.join(workspace, '.gitignore'), 'utf8')).not.toContain('token.json');
  });

  it('completes a project once when two callers ask at the same time', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'teammate-gitignore-race-'));
    const workspace = teammateWorkspaceDir(root, 'bot_mia');
    await fs.mkdir(workspace, { recursive: true });
    const file = path.join(workspace, '.gitignore');
    await fs.writeFile(file, 'auth.json\n');
    const write = vi.spyOn(fs, 'writeFile');
    try {
      await expect(Promise.all([ensureTeammateProjectIgnored({ workspace }), ensureTeammateProjectIgnored({ workspace })]))
        .resolves.toEqual(['ready', 'ready']);
      expect(write.mock.calls.filter(([target, , options]) => target === file && (options as { flag?: string } | undefined)?.flag !== 'wx')).toEqual([]);
    } finally { write.mockRestore(); }
    const text = await fs.readFile(file, 'utf8');
    expect(text.startsWith('auth.json\n')).toBe(true);
    expect(text.split('\n').filter(line => line === 'token.json')).toHaveLength(1);
  });

  it('reports a .gitignore it cannot write as failed, leaving it alone and writing no receipt', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'teammate-gitignore-dir-'));
    const workspace = teammateWorkspaceDir(root, 'bot_mia');
    await fs.mkdir(path.join(workspace, '.gitignore'), { recursive: true });
    await expect(ensureTeammateProjectIgnored({ botId: 'bot_mia', workspace })).resolves.toBe('failed');
    expect((await fs.stat(path.join(workspace, '.gitignore'))).isDirectory()).toBe(true);
    await expect(fs.readdir(path.join(workspace, '.gitignore'))).resolves.toEqual([]);
    await expect(fs.lstat(path.join(path.dirname(workspace), 'project-gitignore.json'))).rejects.toThrow();
  });

  it('completes an existing project\'s .gitignore during the first upgrade', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'teammate-gitignore-upgrade-'));
    const workspace = teammateWorkspaceDir(root, 'bot_mia');
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(path.join(workspace, '.gitignore'), 'data/\n');
    await prepareBotProjectWorkspace({ botId: 'bot_mia', displayName: 'Mia', ownerRoot: root });
    const text = await fs.readFile(path.join(workspace, '.gitignore'), 'utf8');
    expect(text.startsWith('data/\n')).toBe(true);
    expect(text).toContain('\n.venv/\n');
  });
});

describe('prepareBotProjectWorkspace', () => {
  let root = '';
  afterEach(async () => { if (root) await fs.rm(root, { recursive: true, force: true }); });

  it("keeps a V1 teammate's own skill over the starter template's", async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'teammate-skill-upgrade-'));
    const legacy = path.join(root, 'bots', 'bot_mia', 'skills', 'hand-off');
    await fs.mkdir(legacy, { recursive: true });
    const own = '---\nname: hand-off\ndescription: Team handover rules\n---\nOwner-specific handover\n';
    await fs.writeFile(path.join(legacy, 'SKILL.md'), own);
    await fs.writeFile(path.join(legacy, 'checklist.md'), 'company checklist');

    const { workingDir } = await prepareBotProjectWorkspace({ botId: 'bot_mia', displayName: 'Mia', ownerRoot: root });
    const skill = path.join(workingDir, '.agents', 'skills', 'hand-off');
    const text = await fs.readFile(path.join(skill, 'SKILL.md'), 'utf8');
    expect(text.slice(text.indexOf(OWN_RULES_HEADING))).toContain('Owner-specific handover');
    await expect(fs.readFile(path.join(skill, 'checklist.md'), 'utf8')).resolves.toBe('company checklist');
  });

  it.each([true, false])('adopts imported hand-off rules and keeps its enabled=%s choice on restart', async enabled => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'teammate-import-settings-'));
    const botId = 'imported';
    const profile = path.join(root, 'bots', botId);
    const args = { botId, ownerRoot: root, displayName: 'Fixture' };
    const { workingDir } = await prepareBotProjectWorkspace(args);
    const files = [{ name: 'SKILL.md', bytes: Buffer.from('---\nname: hand-off\n---\nInclude the project reference.'), executable: false },
      { name: 'example.txt', bytes: Buffer.from('Example'), executable: false }];
    const publish = () => importBotSkillFiles(root, botId, 'hand-off', files, () => {}, enabled, importedStandardSkill('hand-off'));
    await publish();
    await publish();
    const folder = path.join(enabled ? path.join(workingDir, '.agents/skills') : path.join(profile, 'disabled-skills'), 'hand-off');
    const content = await fs.readFile(path.join(folder, 'SKILL.md'), 'utf8');
    expect(content.slice(content.indexOf(OWN_RULES_HEADING))).toContain('Include the project reference.');
    expect(await fs.readFile(path.join(folder, 'example.txt'), 'utf8')).toBe('Example');
    await fs.mkdir(path.join(profile, 'memories'), { recursive: true });
    await fs.writeFile(path.join(profile, 'memories', 'project_previous.md'), 'Removed in the project');
    await fs.writeFile(path.join(profile, 'v2-migration.json'), '{}');
    await prepareBotProjectWorkspace(args);
    await expect(fs.stat(path.join(teammateProjectMemoryDir(workingDir), 'project_previous.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(folder, 'SKILL.md'), 'utf8')).toBe(content);
    if (!enabled) await expect(fs.stat(path.join(workingDir, '.agents/skills/hand-off'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('writes nothing through a Skills folder the project linked elsewhere', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'teammate-skill-link-'));
    const elsewhere = path.join(root, 'elsewhere');
    await fs.mkdir(elsewhere);
    const workspace = teammateWorkspaceDir(root, 'bot_mia');
    await fs.mkdir(path.join(workspace, '.agents'), { recursive: true });
    await fs.symlink(elsewhere, path.join(workspace, '.agents', 'skills'), process.platform === 'win32' ? 'junction' : 'dir');
    await fs.mkdir(path.join(root, 'bots', 'bot_mia', 'skills', 'report'), { recursive: true });
    await fs.writeFile(path.join(root, 'bots', 'bot_mia', 'skills', 'report', 'SKILL.md'), 'v1');
    await prepareBotProjectWorkspace({ botId: 'bot_mia', displayName: 'Mia', ownerRoot: root });
    expect(await fs.readdir(elsewhere)).toEqual([]);
    await expect(fs.readFile(path.join(workspace, 'skills-from-v1', 'report', 'SKILL.md'), 'utf8')).resolves.toBe('v1');
  });

  // symlink-platform-skip: Windows cannot make a folder unreadable with chmod, which the retry case needs.
  it.skipIf(process.platform === 'win32')('merges Skill files, keeps links inside a Skill and retries an unreadable memory folder', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'teammate-skill-merge-'));
    const legacy = path.join(root, 'bots', 'bot_mia', 'skills', 'report');
    await fs.mkdir(legacy, { recursive: true });
    await fs.writeFile(path.join(legacy, 'SKILL.md'), 'v1 skill');
    await fs.writeFile(path.join(legacy, 'real.md'), 'the steps');
    await fs.symlink('real.md', path.join(legacy, 'instructions.md'));
    await fs.writeFile(path.join(root, 'secret.txt'), 'outside');
    await fs.symlink(path.join(root, 'secret.txt'), path.join(legacy, 'outside.md'));
    await fs.symlink('.', path.join(legacy, 'loop'));
    await fs.mkdir(path.join(legacy, 'templates'));
    await fs.writeFile(path.join(legacy, 'templates', 'brief.md'), 'brief');
    await fs.symlink('templates', path.join(legacy, 'examples'));
    const other = path.join(root, 'bots', 'bot_mia', 'skills', 'linked');
    await fs.mkdir(other, { recursive: true });
    await fs.writeFile(path.join(other, 'SKILL.md'), 'linked v1');
    const workspace = teammateWorkspaceDir(root, 'bot_mia');
    const existing = path.join(workspace, '.agents', 'skills', 'report');
    await fs.mkdir(existing, { recursive: true });
    await fs.writeFile(path.join(existing, 'SKILL.md'), 'project skill');
    await fs.writeFile(path.join(existing, 'templates'), 'a file here');
    const elsewhere = path.join(root, 'elsewhere');
    await fs.mkdir(elsewhere);
    await fs.symlink(elsewhere, path.join(workspace, '.agents', 'skills', 'linked'));

    const prepared = await prepareBotProjectWorkspace({ botId: 'bot_mia', displayName: 'Mia', ownerRoot: root });
    await expect(fs.readFile(path.join(existing, 'SKILL.md'), 'utf8')).resolves.toBe('project skill');
    await expect(fs.readFile(path.join(existing, 'SKILL-from-v1.md'), 'utf8')).resolves.toBe('v1 skill');
    await expect(fs.readFile(path.join(existing, 'instructions.md'), 'utf8')).resolves.toBe('the steps');
    await expect(fs.lstat(path.join(existing, 'outside.md'))).rejects.toThrow();
    expect(prepared.skippedSkillLinks).toEqual([path.join('report', 'outside.md')]);
    await expect(fs.readFile(path.join(existing, 'templates'), 'utf8')).resolves.toBe('a file here');
    await expect(fs.readFile(path.join(existing, 'templates-from-v1', 'brief.md'), 'utf8')).resolves.toBe('brief');
    await expect(fs.readFile(path.join(existing, 'examples', 'brief.md'), 'utf8')).resolves.toBe('brief');
    expect(await fs.readdir(elsewhere)).toEqual([]);
    await expect(fs.readFile(path.join(workspace, '.agents', 'skills', 'linked-from-v1', 'SKILL.md'), 'utf8')).resolves.toBe('linked v1');

    await prepareBotProjectWorkspace({ botId: 'bot_mia', displayName: 'Mia', ownerRoot: root });
    expect((await fs.readdir(existing)).filter((name) => name.startsWith('templates'))).toEqual(['templates', 'templates-from-v1']);

    const memory = path.join(root, 'bots', 'bot_mia', 'memories');
    await fs.mkdir(memory, { recursive: true });
    await fs.writeFile(path.join(memory, 'user_tea.md'), 'tea');
    await fs.chmod(memory, 0o000);
    try {
      await expect(prepareBotProjectWorkspace({ botId: 'bot_mia', displayName: 'Mia', ownerRoot: root })).rejects.toThrow();
    } finally {
      await fs.chmod(memory, 0o755);
    }
  });
});
