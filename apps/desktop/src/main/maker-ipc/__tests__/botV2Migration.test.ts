import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Routine } from '@cindy/maker-scheduler';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  root: '', routines: [] as Routine[], runs: [] as Array<Record<string, unknown>>, bindings: {} as Record<string, unknown>,
  write: vi.fn(), remove: vi.fn(), moveMemory: vi.fn(async () => 0),
  projectMode: true, updateProfile: vi.fn(), repository: vi.fn(),
  proof: null as Set<string> | null, readProof: vi.fn(), broadcast: vi.fn(),
}));
vi.mock('electron', () => ({ app: { getPath: () => h.root } }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn() }) }));
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key.split('.').at(-1) }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => 'owner', ownerScopedUserDataPath: () => h.root }));
vi.mock('../../companion-cloud/homes.js', () => ({ companionHomes: { snapshot: () => ({ demotedBotIds: [] }) } }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: vi.fn() }));
vi.mock('../../localDb/ipc/bots.js', () => ({
  readBotSettingsProfile: async () => ({ name: 'Ada', capabilities: { projectMode: h.projectMode } }),
  updateBotProfile: h.updateProfile,
  setNewTeammateSetup: vi.fn(),
  broadcastBotTaskListChanged: h.broadcast,
}));
vi.mock('../../maker-host/bot-model-chain-settings-store.js', () => ({ readEffectiveBotModelChain: async () => [] }));
vi.mock('../botProfileFolder.js', () => ({
  botProfileDir: (root: string, botId: string) => path.join(root, 'bots', botId),
  ensureBotWorkspaceDir: async (root: string, botId: string) => {
    const dir = path.join(root, 'bots', botId, 'workspace'); await fs.mkdir(dir, { recursive: true }); return dir;
  },
}));
vi.mock('../botProjectMode.js', () => ({
  ensureBotProjectAutomations: vi.fn(async () => true),
  moveTeammateMemoryIntoProject: h.moveMemory,
  ensureTeammateProjectIgnored: async () => 'ready',
  ensureTeammateTemplate: async () => false,
  ensureWorkspaceRepository: h.repository,
}));
vi.mock('../botProjectMode.desktop.js', () => ({
  prepareBotProjectWorkspace: async () => ({ workingDir: path.join(h.root, 'bots', 'import_ada', 'workspace'), skippedSkillLinks: [] }),
  nameBotProject: async () => {},
}));
vi.mock('../botV1Routines.js', () => ({
  readV1RoutineSlice: async (_root: string, botId: string) => {
    const routines = h.routines.filter(routine => routine.botId === botId);
    return { routines, runs: h.runs.filter(run => routines.some(item => item.id === run.routineId)), next: {}, unreadable: null };
  },
  removeV1Routine: async (_root: string, id: string) => { h.remove(id); h.routines = h.routines.filter(routine => routine.id !== id); },
  readV1NeverDispatchedSessionIds: async (root: string) => { h.readProof(root); return h.proof; },
}));
vi.mock('../botRoutineAutomations.js', () => ({
  writeRoutineAutomations: async (_dir: string, routine: Routine, options: { paused?: boolean }) => {
    h.write(routine.id, options.paused === true);
    return { configIds: [], note: null };
  },
}));
vi.mock('../../bot-import/runtime.js', () => ({
  companionEnvironmentStore: { read: async () => ({ automations: h.bindings }) },
}));
vi.mock('../globalMemoryTidyRuntime.js', () => ({
  runLegacyTeammateMemoryReviewCleanup: vi.fn(async () => ({
    skipped: true, schedulesRemoved: 0, sessionsArchived: 0, checkFilesRemoved: 0, recentWorkdirsRemoved: 0, preservedCustom: 0,
  })),
  startGlobalMemoryTidy: vi.fn(),
  stopGlobalMemoryTidy: vi.fn(),
}));

import { carryLegacyTodos, migrateTeammateToV2, migrateTeammatesToV2 } from '../botV2Migration.js';
import { localBuddies } from '../localBuddies.js';
import { buddiesWithUnconvertedRoutines } from '../v1RoutineHandoverCore.js';
import { getDbClient } from '../../localDb/client/current.js';
import { todoCheckRoutineId } from '../../bot-autonomy/todoCheckRoutine.js';

const BOT = 'import_ada';
const routine = (id: string, patch: Partial<Routine> = {}): Routine => ({
  id, botId: BOT, name: id, prompt: 'p', enabled: true, revision: 1, createdAt: 0, updatedAt: 0,
  triggers: [{ id: 't', kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' }], ...patch,
});

beforeEach(async () => {
  h.root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-v2-migration-'));
  h.write.mockReset(); h.remove.mockReset(); h.moveMemory.mockClear(); h.updateProfile.mockReset();
  h.projectMode = true; h.runs = [];
  h.repository.mockReset().mockResolvedValue('already-git');
});
afterEach(async () => { await fs.rm(h.root, { recursive: true, force: true }); });

it('carries the teammate\'s own routines, drops retired built-ins and holds imported jobs that cannot run alone', async () => {
  h.routines = [
    routine('own'),
    routine('handover-pending'),
    routine('command-job'),
    routine('nightly', { builtin: 'nightly-learning' }),
    routine('follow', { builtin: 'follow-up' }),
    routine(todoCheckRoutineId(BOT)),
  ];
  h.bindings = {
    'handover-pending': { kind: 'hermes', original: { prompt: 'p' }, handover: 'pending' },
    'command-job': { kind: 'openclaw', original: { payload: { kind: 'command', argv: ['node', 'report.js'] } }, handover: 'ready' },
  };
  await expect(migrateTeammateToV2(BOT, h.root)).resolves.toBe('migrated');
  expect(h.write.mock.calls).toEqual([['own', false], ['handover-pending', true], ['command-job', true]]);
  expect(h.remove.mock.calls.map(([id]) => id)).toEqual(['own', 'handover-pending', 'command-job', 'nightly', 'follow', todoCheckRoutineId(BOT)]);
  const home = path.join(h.root, 'bots', BOT);
  const archived = JSON.parse(await fs.readFile(path.join(home, 'v1-archive', 'routines.json'), 'utf8')) as Routine[];
  expect(archived.map(row => row.id)).toHaveLength(6);
  const carryover = await fs.readFile(path.join(home, 'workspace', 'CARRYOVER.md'), 'utf8');
  expect(carryover).toContain('command-job: needs the script, command or monitor it ran at its source; created paused');
  await expect(migrateTeammateToV2(BOT, h.root)).resolves.toBe('already');
  expect(h.write).toHaveBeenCalledTimes(3);
  expect(h.moveMemory).toHaveBeenCalledWith({ botId: BOT, ownerRoot: h.root, workspace: path.join(home, 'workspace') });
});

it('converts routines an older version added after the upgrade and stops reporting them', async () => {
  const file = path.join(h.root, 'routines', 'routines.json');
  const save = (routines: Routine[]) => fs.writeFile(file, JSON.stringify({ routines, runs: [], next: {} }));
  await fs.mkdir(path.dirname(file), { recursive: true });
  h.routines = [];
  await expect(migrateTeammateToV2(BOT, h.root)).resolves.toBe('migrated');
  const added = [routine('added-later', { triggers: [] }), routine('follow', { builtin: 'follow-up' })];
  h.routines = added;
  await save(added);
  vi.mocked(getDbClient).mockReturnValue({ drizzle: { select: () => ({ from: () => ({ where: async () => [{ id: BOT, name: 'Ada' }] }) }) } } as never);
  const waiting = async () => buddiesWithUnconvertedRoutines(h.root, await localBuddies());
  expect(await waiting()).toEqual([{ id: BOT, name: 'Ada' }]);
  h.write.mockImplementationOnce(() => { throw new Error('disk full'); });
  await expect(migrateTeammateToV2(BOT, h.root)).rejects.toThrow('disk full');
  h.remove.mockImplementation((id: string) => save(added.filter(item => item.id !== id)));
  await expect(migrateTeammateToV2(BOT, h.root)).resolves.toBe('already');
  expect(h.write).toHaveBeenLastCalledWith('added-later', false);
  await save([added[1]!]);
  expect(await waiting()).toEqual([]);
  const archived = JSON.parse(await fs.readFile(path.join(h.root, 'bots', BOT, 'v1-archive', 'routines.json'), 'utf8')) as Routine[];
  expect(archived.map(row => row.id)).toEqual(['added-later', 'follow']);
});

it('turns project mode back on for an upgraded teammate whose switch was turned off', async () => {
  await expect(migrateTeammateToV2(BOT, h.root)).resolves.toBe('migrated');
  h.updateProfile.mockReset();
  h.projectMode = false;
  await expect(migrateTeammateToV2(BOT, h.root)).resolves.toBe('already');
  expect(h.updateProfile).toHaveBeenCalledWith({ id: BOT, capabilities: { projectMode: true } });
});

it('retries repository setup after the V2 receipt without blocking startup on Git failure', async () => {
  await expect(migrateTeammateToV2(BOT, h.root)).resolves.toBe('migrated');
  h.repository.mockRejectedValueOnce(new Error('Author identity unknown'));
  await expect(migrateTeammateToV2(BOT, h.root)).resolves.toBe('already');
  h.repository.mockResolvedValueOnce('initialized');
  await expect(migrateTeammateToV2(BOT, h.root)).resolves.toBe('already');
  expect(h.repository.mock.calls).toEqual([
    [path.join(h.root, 'bots', BOT, 'workspace')],
    [path.join(h.root, 'bots', BOT, 'workspace')],
  ]);
});

it('carries the open todos a V1 computer uploaded into the project, once', async () => {
  const items = [{ title: 'Ship the fix', status: 'open', createdAt: '2026-11-01T00:00:00Z' }, { title: 'Done one', status: 'done' }];
  await carryLegacyTodos(BOT, h.root, items);
  await carryLegacyTodos(BOT, h.root, items);
  const carryover = await fs.readFile(path.join(h.root, 'bots', BOT, 'workspace', 'CARRYOVER.md'), 'utf8');
  expect(carryover.match(/Ship the fix/g)).toHaveLength(1);
  expect(carryover).not.toContain('Done one');
});

it.each([
  ['GBK', Buffer.from('2d20bcbcc4dccbb5c3f70a', 'hex')],
  ['UTF-16 without a BOM', Buffer.from('- my own notes\n', 'utf16le')],
])('keeps %s rules and carryover files untouched and puts the open todos in a new file once', async (_encoding, original) => {
  const workspace = path.join(h.root, 'bots', BOT, 'workspace');
  await fs.mkdir(workspace, { recursive: true });
  await fs.writeFile(path.join(workspace, 'AGENTS.md'), original);
  await fs.writeFile(path.join(workspace, 'CARRYOVER.md'), original);
  const items = [{ title: 'Ship the fix', status: 'open' }];
  await carryLegacyTodos(BOT, h.root, items);
  await carryLegacyTodos(BOT, h.root, items);
  for (const name of ['AGENTS.md', 'CARRYOVER.md']) {
    expect((await fs.readFile(path.join(workspace, name))).toString('hex')).toBe(original.toString('hex'));
  }
  expect((await fs.readFile(path.join(workspace, 'CARRYOVER-2.md'), 'utf8')).match(/Ship the fix/g)).toHaveLength(1);
  expect((await fs.readdir(workspace)).sort()).toEqual(['AGENTS.md', 'CARRYOVER-2.md', 'CARRYOVER.md']);
});

it('points readable rules at the new carryover file when the first one is not UTF-8', async () => {
  const home = path.join(h.root, 'bots', BOT);
  const workspace = path.join(home, 'workspace');
  await fs.mkdir(workspace, { recursive: true });
  await fs.writeFile(path.join(workspace, 'AGENTS.md'), 'my own rules\n');
  const original = Buffer.from('2d20bcbcc4dccbb5c3f70a', 'hex');
  await fs.writeFile(path.join(workspace, 'CARRYOVER.md'), original);
  await fs.writeFile(path.join(home, 'todos.v1.json'), JSON.stringify({ items: [{ title: 'Ship it', status: 'open' }] }));
  await expect(migrateTeammateToV2(BOT, h.root)).resolves.toBe('migrated');
  expect((await fs.readFile(path.join(workspace, 'CARRYOVER.md'))).equals(original)).toBe(true);
  await expect(fs.readFile(path.join(workspace, 'CARRYOVER-2.md'), 'utf8')).resolves.toContain('Ship it');
  await expect(fs.readFile(path.join(workspace, 'AGENTS.md'), 'utf8')).resolves.toMatch(/^my own rules\n[^]*`CARRYOVER-2\.md`/);
});

it('keeps routine runs, reports unreadable files and adds to an existing carryover', async () => {
  h.routines = [routine('own')];
  h.runs = [
    { id: 'r1', routineId: 'own', status: 'success', resultText: 'UNIQUE_OLD_RESULT', events: [], triggerIds: [], revision: 1, createdAt: 1 },
    { id: 'r2', routineId: 'own', status: 'queued', events: [{ sourceId: 'mail', event: { type: 'new', payload: 'QUEUED_EVENT_BODY' } }], triggerIds: [], revision: 1, createdAt: 2 },
  ];
  const home = path.join(h.root, 'bots', BOT);
  await fs.mkdir(path.join(home, 'workspace'), { recursive: true });
  await fs.writeFile(path.join(home, 'workspace', 'CARRYOVER.md'), '# Earlier\n\n- from another computer\n- Already here\n');
  await fs.writeFile(path.join(home, 'todos.v1.json'), JSON.stringify({ items: [{ title: 'Ship it', status: 'open' }, { title: 'Already here', status: 'open' }] }));
  await fs.writeFile(path.join(home, 'working-memory.json'), '{"threads": [');
  await expect(migrateTeammateToV2(BOT, h.root)).resolves.toBe('migrated');
  const runs = await fs.readFile(path.join(home, 'v1-archive', 'routine-runs.json'), 'utf8');
  expect(runs).toContain('UNIQUE_OLD_RESULT');
  expect(runs).toContain('QUEUED_EVENT_BODY');
  const carryover = await fs.readFile(path.join(home, 'workspace', 'CARRYOVER.md'), 'utf8');
  expect(carryover).toContain('from another computer');
  expect(carryover).toContain('Ship it');
  expect(carryover.match(/Already here/g)).toHaveLength(1);
  expect(carryover).toContain('own: 1 run(s) were still waiting');
  expect(carryover).toContain('working-memory.json could not be read');
  expect(await fs.readFile(path.join(home, 'v1-archive', 'working-memory.json'), 'utf8')).toBe('{"threads": [');
});

it('retries instead of finishing when a state file cannot be read', async () => {
  const home = path.join(h.root, 'bots', BOT);
  await fs.mkdir(path.join(home, 'todos.v1.json'), { recursive: true });
  await expect(migrateTeammateToV2(BOT, h.root)).rejects.toThrow();
  await expect(fs.lstat(path.join(home, 'v2-migration.json'))).rejects.toThrow();
});

it('deletes empty single-run tasks only with readable proof and then refreshes the teammate', async () => {
  const queryOne = vi.fn(async (): Promise<unknown> => ({ 1: 1 }));
  const tx = vi.fn(async () => ({ removed: 2, botIds: ['bot-a'] }));
  vi.mocked(getDbClient).mockReturnValue({ queryOne, tx,
    drizzle: { select: () => ({ from: () => ({ where: async () => [] }) }) } } as never);
  h.readProof.mockReset(); h.broadcast.mockReset();

  h.proof = null;
  await migrateTeammatesToV2();
  expect(h.readProof).toHaveBeenCalledWith(h.root);
  expect(tx).not.toHaveBeenCalled();

  h.proof = new Set(['s1', 's2']);
  await migrateTeammatesToV2();
  expect(tx).toHaveBeenCalledExactlyOnceWith('bots.pruneEmptyLegacyRoutineHistory', { neverDispatchedSessionIds: ['s1', 's2'] });
  expect(h.broadcast).toHaveBeenCalledExactlyOnceWith('bot-a');

  queryOne.mockResolvedValueOnce(undefined); h.readProof.mockReset();
  await migrateTeammatesToV2();
  expect(h.readProof).not.toHaveBeenCalled();
});
