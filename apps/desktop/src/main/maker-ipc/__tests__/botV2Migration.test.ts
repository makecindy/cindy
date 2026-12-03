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

// Teammate V2 (2026-11-08): without the routine engine, the upgrade reads the V1 routines itself.
// Retired built-ins are removed, not carried; an imported job runs again only if its handover
// finished and it needs nothing but its prompt.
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
  // The exact definitions are archived before anything is removed.
  const archived = JSON.parse(await fs.readFile(path.join(home, 'v1-archive', 'routines.json'), 'utf8')) as Routine[];
  expect(archived.map(row => row.id)).toHaveLength(6);
  const carryover = await fs.readFile(path.join(home, 'workspace', 'CARRYOVER.md'), 'utf8');
  expect(carryover).toContain('command-job: needs the script, command or monitor it ran at its source; created paused');
  // The receipt makes a rerun a no-op, apart from the one-time move of its memory into the project.
  await expect(migrateTeammateToV2(BOT, h.root)).resolves.toBe('already');
  expect(h.write).toHaveBeenCalledTimes(3);
  expect(h.moveMemory).toHaveBeenCalledWith({ botId: BOT, ownerRoot: h.root, workspace: path.join(home, 'workspace') });
});

// PR #9314 review: a build that still had the project-mode switch could turn an upgraded teammate
// off, and the receipt then stopped every later start from correcting it, leaving it on removed V1 paths.
it('turns project mode back on for an upgraded teammate whose switch was turned off', async () => {
  await expect(migrateTeammateToV2(BOT, h.root)).resolves.toBe('migrated');
  h.updateProfile.mockReset();
  h.projectMode = false;
  await expect(migrateTeammateToV2(BOT, h.root)).resolves.toBe('already');
  expect(h.updateProfile).toHaveBeenCalledWith({ id: BOT, capabilities: { projectMode: true } });
});

// #10216 unit: the V2 receipt bypasses prepare, but must still retry a failed first
// commit on later starts. Git failure must not prevent this buddy from starting.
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

// PR #9314 review: a teammate taken over from a computer still on V1 arrived with its open todos
// in the cloud, and they were dropped: they now join the project's CARRYOVER.md, once.
it('carries the open todos a V1 computer uploaded into the project, once', async () => {
  const items = [{ title: 'Ship the fix', status: 'open', createdAt: '2026-11-01T00:00:00Z' }, { title: 'Done one', status: 'done' }];
  await carryLegacyTodos(BOT, h.root, items);
  await carryLegacyTodos(BOT, h.root, items);
  const carryover = await fs.readFile(path.join(h.root, 'bots', BOT, 'workspace', 'CARRYOVER.md'), 'utf8');
  expect(carryover.match(/Ship the fix/g)).toHaveLength(1);
  expect(carryover).not.toContain('Done one');
});

// QA 2026-11-10: the upgrade deleted a routine's runs (results, the events that started them,
// queued ones) without keeping them, counted an unreadable state file as "nothing open", and
// skipped its todos when the project already had a carryover file.
it('keeps routine runs, reports unreadable files and adds to an existing carryover', async () => {
  h.routines = [routine('own')];
  h.runs = [
    { id: 'r1', routineId: 'own', status: 'success', resultText: 'UNIQUE_OLD_RESULT', events: [], triggerIds: [], revision: 1, createdAt: 1 },
    { id: 'r2', routineId: 'own', status: 'queued', events: [{ sourceId: 'mail', event: { type: 'new', payload: 'QUEUED_EVENT_BODY' } }], triggerIds: [], revision: 1, createdAt: 2 },
  ];
  const home = path.join(h.root, 'bots', BOT);
  await fs.mkdir(path.join(home, 'workspace'), { recursive: true });
  // QA recheck: an existing file that already had one of the items got the whole list again.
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

// Test value: the startup entry of the empty single-run cleanup (botLegacyRoutineHistoryTx.ts). Run records are
// read only while the database has a candidate, nothing is deleted without readable proof, and a teammate whose
// tasks were removed is announced so an open history list re-reads (otherwise it keeps rows that no longer
// load). Minimal failure: the transaction runs without proof, or no refresh follows a removal. Unit tier.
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

  // No candidate in the database: the run records are not even read.
  queryOne.mockResolvedValueOnce(undefined); h.readProof.mockReset();
  await migrateTeammatesToV2();
  expect(h.readProof).not.toHaveBeenCalled();
});

// #11999 sibling write-exit audit (carryLegacyTodos), unit tier through carryLegacyTodos:
// aborting right before CARRYOVER.md rename must clean up the temp file and preserve replacement content.
it('aborts carryLegacyTodos before CARRYOVER.md rename when assertCurrent invalidates', async () => {
  const { carryLegacyTodos } = await import('../botV2Migration.js');
  const workspace = path.join(h.root, 'bots', BOT, 'workspace');
  await fs.mkdir(workspace, { recursive: true });
  await fs.writeFile(path.join(h.root, 'bots', BOT, 'v2-migration.json'), JSON.stringify({ version: 2 }), 'utf8');
  const carryoverPath = path.join(workspace, 'CARRYOVER.md');
  await fs.writeFile(carryoverPath, '# Replacement carryover\n', 'utf8');

  let valid = true;
  const assertCurrent = () => { if (!valid) throw new Error('COMPANION_CHANGED'); };
  const realWriteFile = fs.writeFile.bind(fs);
  const writeSpy = vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
    const res = await realWriteFile(...args);
    valid = false;
    return res;
  });
  try {
    await expect(carryLegacyTodos(
      BOT,
      h.root,
      [{ id: 't1', title: 'Stale V1 todo', status: 'open', createdAt: 1, updatedAt: 1 }],
      assertCurrent,
    )).rejects.toThrow('COMPANION_CHANGED');
  } finally {
    writeSpy.mockRestore();
  }

  expect(await fs.readFile(carryoverPath, 'utf8')).toBe('# Replacement carryover\n');
  expect((await fs.readdir(workspace)).filter(name => name.endsWith('.tmp'))).toEqual([]);
});

// #11999 multi-step replay audit (carryLegacyTodos), unit tier:
// if aborted after writing CARRYOVER.md and before updating AGENTS.md, replaying carryLegacyTodos must still
// append the CARRYOVER.md pointer to AGENTS.md.
it('replays AGENTS.md pointer update after carryLegacyTodos is interrupted post-CARRYOVER write', async () => {
  const { carryLegacyTodos } = await import('../botV2Migration.js');
  const workspace = path.join(h.root, 'bots', BOT, 'workspace');
  await fs.mkdir(workspace, { recursive: true });
  await fs.writeFile(path.join(h.root, 'bots', BOT, 'v2-migration.json'), JSON.stringify({ version: 2 }), 'utf8');
  const rulesPath = path.join(workspace, 'AGENTS.md');
  await fs.writeFile(rulesPath, '# Rules\n', 'utf8');

  let valid = true;
  const assertCurrent = () => { if (!valid) throw new Error('COMPANION_CHANGED'); };
  const realRename = fs.rename.bind(fs);
  const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    const res = await realRename(from, to);
    if (String(to).endsWith('CARRYOVER.md')) valid = false;
    return res;
  });
  const items = [{ id: 't1', title: 'Migrate open todo', status: 'open', createdAt: 1, updatedAt: 1 }];
  try {
    await expect(carryLegacyTodos(BOT, h.root, items, assertCurrent)).rejects.toThrow('COMPANION_CHANGED');
  } finally {
    renameSpy.mockRestore();
  }
  expect(await fs.readFile(rulesPath, 'utf8')).toBe('# Rules\n');

  valid = true;
  await carryLegacyTodos(BOT, h.root, items, assertCurrent);
  expect(await fs.readFile(rulesPath, 'utf8')).toContain('CARRYOVER.md');
});
