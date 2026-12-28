import { promises as fs } from 'node:fs';
import path from 'node:path';

import { app } from 'electron';
import type { Routine } from '@cindy/maker-scheduler';

import { readBotProjectMode } from '../../shared/botProjectMode.js';
import { t } from '../i18n.desktop.js';
import { getDbClient } from '../localDb/client/current.js';
import { broadcastBotTaskListChanged, readBotSettingsProfile, setNewTeammateSetup, updateBotProfile } from '../localDb/ipc/bots.js';
import { normalizeRecentWorkdirPath } from '../localDb/ipc/recentWorkdirsCore.js';
import { createLogger } from '../logger.js';
import { readEffectiveBotModelChain } from '../maker-host/bot-model-chain-settings-store.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { botProfileDir, ensureBotWorkspaceDir } from './botProfileFolder.js';
import { ensureBotProjectAutomations, ensureTeammateProjectIgnored, ensureTeammateTemplate, ensureWorkspaceRepository, moveTeammateMemoryIntoProject } from './botProjectMode.js';
import { nameBotProject, prepareBotProjectWorkspace } from './botProjectMode.desktop.js';
import { TEAMMATE_V2_RECEIPT_FILE, teammateWorkspaceDir } from './botProjectMemory.js';
import { writeRoutineAutomations } from './botRoutineAutomations.js';
import { readWorkspaceText } from './workspaceTextFile.js';
import { readV1NeverDispatchedSessionIds, readV1RoutineSlice, removeV1Routine } from './botV1Routines.js';
import {
  BOT_V2_CARRYOVER_FILE,
  buildCarryover,
  missingCarryover,
  carryoverPointer,
  type CarryoverLabel,
} from './botV2Carryover.js';
import { localBuddies } from './localBuddies.js';
import { buddiesWithUnconvertedRoutines, isRetiredV1Routine } from './v1RoutineHandoverCore.js';

const log = createLogger('maker-ipc:bot-v2-migration');

const RECEIPT_FILE = TEAMMATE_V2_RECEIPT_FILE;
const ARCHIVE_DIR = 'v1-archive';
const V1_STATE = ['todos.v1.json', 'working-memory.json', 'nightly-learning.json', 'learning-history'];
const V1_COPIED_STATE = ['workbench.json'];

async function readJsonFile<T>(file: string): Promise<{ value: T | null; unreadable: boolean }> {
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { value: null, unreadable: false };
    throw error;
  }
  try { return { value: JSON.parse(raw) as T, unreadable: false }; } catch { return { value: null, unreadable: true }; }
}

async function readJson<T>(file: string): Promise<T | null> {
  return (await readJsonFile<T>(file)).value;
}

async function exists(file: string): Promise<boolean> {
  return fs.lstat(file).then(() => true, () => false);
}

async function writeAtomic(file: string, content: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, content, 'utf8');
  await fs.rename(tmp, file);
}

async function importedRoutinesToPause(ownerRoot: string, botId: string,
  assertCurrent: () => void): Promise<Map<string, string | null> | null> {
  const [{ companionEnvironmentStore }, { importedRuntimeRequired }] = await Promise.all([
    import('../bot-import/runtime.js'), import('../bot-import/sourceAutomations.js')]);
  const environment = await companionEnvironmentStore.read(ownerRoot, botId, assertCurrent).catch(() => null);
  if (environment === null) return null;
  const paused = new Map<string, string | null>();
  for (const [id, binding] of Object.entries(environment?.automations ?? {})) {
    if (importedRuntimeRequired(binding.kind, binding.original)) paused.set(id, 'needs the script, command or monitor it ran at its source; created paused');
    else if (binding.issues?.length || binding.handover !== 'ready') paused.set(id, null);
  }
  return paused;
}

async function migrateRoutines(botId: string, ownerRoot: string, workingDir: string, archiveDir: string,
  config: Record<string, unknown>, assertCurrent: () => void, upgradeNotes: string[]): Promise<string[]> {
  const slice = await readV1RoutineSlice(ownerRoot, botId);
  const all = slice.routines;
  assertCurrent();
  if (slice.unreadable !== null) {
    await fs.mkdir(archiveDir, { recursive: true });
    const copy = path.join(archiveDir, 'routines-unreadable.json');
    if (!await exists(copy)) await writeAtomic(copy, slice.unreadable);
    upgradeNotes.push(`The routines file could not be read, so no routine was converted; a copy is in v1-archive/routines-unreadable.json.`);
  }
  const notesFile = path.join(archiveDir, 'routine-notes.json');
  const savedNotes = ((await readJson<unknown[]>(notesFile)) ?? []).filter((note): note is string => typeof note === 'string');
  if (all.length === 0) return savedNotes;
  await fs.mkdir(archiveDir, { recursive: true });
  const archiveFile = path.join(archiveDir, 'routines.json');
  const archived = (await readJson<Array<{ id?: unknown }>>(archiveFile)) ?? [];
  const kept = new Set(all.map((routine) => routine.id));
  await writeAtomic(archiveFile, JSON.stringify([...archived.filter((item) => !kept.has(String(item?.id))), ...all], null, 2));
  const runsFile = path.join(archiveDir, 'routine-runs.json');
  const savedRuns = (await readJson<{ runs?: Array<{ id?: unknown }>; next?: Record<string, number> }>(runsFile)) ?? {};
  const runIds = new Set(slice.runs.map((run) => run.id));
  await writeAtomic(runsFile, JSON.stringify({
    runs: [...(savedRuns.runs ?? []).filter((run) => !runIds.has(String(run?.id))), ...slice.runs],
    next: { ...(savedRuns.next ?? {}), ...slice.next },
  }, null, 2));
  const waiting = slice.runs.filter((run) => run.status === 'queued' || run.status === 'running');
  const runNotes = all.filter((routine) => !isRetiredV1Routine(routine)).flatMap((routine) => {
    const count = waiting.filter((run) => run.routineId === routine.id).length;
    return count > 0 ? [`${routine.name}: ${count} run(s) were still waiting or running and did not finish; their events are in v1-archive/routine-runs.json.`] : [];
  });
  if (runNotes.length > 0) {
    await writeAtomic(notesFile, JSON.stringify([...new Set([...savedNotes, ...runNotes])], null, 2));
    savedNotes.push(...runNotes);
  }
  const [route] = await readEffectiveBotModelChain(config).catch(() => []);
  const imported = botId.startsWith('import_') ? await importedRoutinesToPause(ownerRoot, botId, assertCurrent) : new Map<string, string | null>();
  const notes: string[] = [];
  for (const routine of all) {
    assertCurrent();
    if (!isRetiredV1Routine(routine)) {
      const hold = imported === null || imported.has(routine.id);
      const written = await writeRoutineAutomations(workingDir, routine, { route: route ?? null, paused: hold, next: slice.next });
      const reason = imported?.get(routine.id);
      const note = !reason || !routine.enabled ? written.note
        : written.note ? `${written.note}; ${reason}` : `${routine.name}: ${reason}`;
      if (note) {
        notes.push(note);
        await writeAtomic(notesFile, JSON.stringify([...new Set([...savedNotes, ...notes])], null, 2));
      }
    }
    await removeV1Routine(ownerRoot, routine.id);
  }
  return [...new Set([...savedNotes, ...notes])];
}

async function pointRulesToCarryover(workingDir: string, file: string): Promise<void> {
  const rules = path.join(workingDir, 'AGENTS.md');
  const current = await readWorkspaceText(rules).catch(() => null);
  if (current?.state === 'text' && !current.text.includes(file)) {
    await writeAtomic(rules, `${current.text.replace(/\s*$/, '')}\n${carryoverPointer(file)}\n`);
  }
}

async function readCarryoverTarget(workingDir: string): Promise<{ file: string; current: string | null }> {
  for (let index = 1; ; index++) {
    const file = index === 1 ? BOT_V2_CARRYOVER_FILE : BOT_V2_CARRYOVER_FILE.replace(/\.md$/, `-${index}.md`);
    const existing = await readWorkspaceText(path.join(workingDir, file));
    if (existing.state !== 'not-utf8') return { file, current: existing.state === 'text' ? existing.text : null };
  }
}

export async function carryLegacyTodos(botId: string, ownerRoot: string, items: unknown[],
  assertCurrent: () => void = () => {}): Promise<void> {
  const content = buildCarryover({ todos: { items } as never, routineNotes: [] },
    (key: CarryoverLabel) => t(`bots.homeFolder.projectMode.carryover.${key}`));
  if (!content) return;
  await migrateTeammateToV2(botId, ownerRoot, assertCurrent);
  assertCurrent();
  const workingDir = await ensureBotWorkspaceDir(ownerRoot, botId, app.getPath('userData'));
  const { file, current } = await readCarryoverTarget(workingDir);
  const missing = current === null ? content : missingCarryover(content, current);
  if (!missing) return;
  assertCurrent();
  await writeAtomic(path.join(workingDir, file), current ? `${current.replace(/\s*$/, '')}\n\n${missing}` : missing);
  await pointRulesToCarryover(workingDir, file);
}

async function writeCarryover(home: string, workingDir: string, routineNotes: string[], upgradeNotes: string[]): Promise<boolean> {
  const files = ['todos.v1.json', 'workbench.json', 'working-memory.json'] as const;
  const [todos, workbench, workingMemory] = await Promise.all(files.map((name) => readJsonFile<never>(path.join(home, name))));
  const notes = [...upgradeNotes];
  [todos, workbench, workingMemory].forEach((file, index) => {
    if (file.unreadable) notes.push(`${files[index]} could not be read; the original is in v1-archive/${files[index]}.`);
  });
  const content = buildCarryover({ todos: todos.value, workbench: workbench.value, workingMemory: workingMemory.value,
    routineNotes, upgradeNotes: notes }, (key: CarryoverLabel) => t(`bots.homeFolder.projectMode.carryover.${key}`));
  const { file, current } = await readCarryoverTarget(workingDir);
  if (!content) return current !== null || file !== BOT_V2_CARRYOVER_FILE;
  const missing = current === null ? content : missingCarryover(content, current);
  if (!missing) return true;
  await writeAtomic(path.join(workingDir, file), current ? `${current.replace(/\s*$/, '')}\n\n${missing}` : missing);
  await pointRulesToCarryover(workingDir, file);
  return true;
}

async function archiveV1State(home: string, archiveDir: string): Promise<void> {
  await fs.mkdir(archiveDir, { recursive: true });
  for (const name of V1_STATE) {
    const source = path.join(home, name);
    if (!await exists(source)) continue;
    const target = path.join(archiveDir, name);
    if (await exists(target)) continue;
    await fs.rename(source, target);
  }
  for (const name of V1_COPIED_STATE) {
    const source = path.join(home, name);
    const target = path.join(archiveDir, name);
    if (await exists(source) && !await exists(target)) await fs.copyFile(source, target);
  }
}

const upgrading = new Map<string, Promise<unknown>>();

export function migrateTeammateToV2(botId: string, ownerRoot: string,
  assertCurrent: () => void = () => {}): Promise<'migrated' | 'already'> {
  const key = `${ownerRoot}\n${botId}`;
  const next = (upgrading.get(key) ?? Promise.resolve()).catch(() => undefined)
    .then(() => migrateTeammateOnce(botId, ownerRoot, assertCurrent));
  upgrading.set(key, next);
  return next.finally(() => { if (upgrading.get(key) === next) upgrading.delete(key); });
}

async function migrateTeammateOnce(botId: string, ownerRoot: string,
  assertCurrent: () => void): Promise<'migrated' | 'already'> {
  const home = botProfileDir(ownerRoot, botId);
  const receiptPath = path.join(home, RECEIPT_FILE);
  if (await exists(receiptPath)) {
    const workspace = teammateWorkspaceDir(ownerRoot, botId);
    let ignore: 'ready' | 'failed' = 'failed';
    if (await exists(workspace)) {
      ignore = await ensureTeammateProjectIgnored({ botId, workspace });
      await moveTeammateMemoryIntoProject({ botId, ownerRoot, workspace });
    }
    const upgraded = await readBotSettingsProfile(botId);
    if ((await buddiesWithUnconvertedRoutines(ownerRoot, [{ id: botId }])).length > 0) {
      assertCurrent();
      const workingDir = await ensureBotWorkspaceDir(ownerRoot, botId, app.getPath('userData'));
      const notes = await migrateRoutines(botId, ownerRoot, workingDir, path.join(home, ARCHIVE_DIR),
        upgraded.capabilities as unknown as Record<string, unknown>, assertCurrent, []);
      assertCurrent();
      await writeCarryover(home, workingDir, notes, []);
    }
    if (await exists(workspace)) {
      await ensureTeammateTemplate({ botId, displayName: upgraded.name, workspace });
      assertCurrent();
      await ensureBotProjectAutomations({ botId, displayName: upgraded.name, workingDir: workspace, addMissing: false });
      if (ignore === 'ready') {
        await ensureWorkspaceRepository(workspace).catch((error) => {
          log.warn('buddy project repository setup failed', { botId, error: String(error) });
        });
      }
      assertCurrent();
      const projectDir = normalizeRecentWorkdirPath(workspace);
      if (projectDir) await nameBotProject(botId, projectDir, upgraded.name);
    }
    if (!readBotProjectMode(upgraded.capabilities as unknown as Record<string, unknown>)) {
      await updateBotProfile({ id: botId, capabilities: { projectMode: true } });
    }
    return 'already';
  }
  const profile = await readBotSettingsProfile(botId);
  const capabilities = profile.capabilities as unknown as Record<string, unknown>;
  const displayName = profile.name;
  const legacyUserDataDir = app.getPath('userData');
  const prepared = await prepareBotProjectWorkspace({ botId, displayName, ownerRoot, legacyUserDataDir });
  assertCurrent();
  if (!readBotProjectMode(capabilities)) await updateBotProfile({ id: botId, capabilities: { projectMode: true } });
  const [route] = await readEffectiveBotModelChain(capabilities).catch(() => []);
  await ensureBotProjectAutomations({ botId, displayName, workingDir: prepared.workingDir, route });
  assertCurrent();
  const workingDir = await ensureBotWorkspaceDir(ownerRoot, botId, legacyUserDataDir);
  const archiveDir = path.join(home, ARCHIVE_DIR);
  const upgradeNotes = prepared.skippedSkillLinks.length > 0
    ? [`Some skill content was not copied as it was (links leading outside a skill folder are not followed): ${prepared.skippedSkillLinks.join('; ')}. The originals stay in the buddy's skills folder.`]
    : [];
  const routineNotes = await migrateRoutines(botId, ownerRoot, workingDir, archiveDir, capabilities, assertCurrent, upgradeNotes);
  assertCurrent();
  const carried = await writeCarryover(home, workingDir, routineNotes, upgradeNotes);
  assertCurrent();
  await archiveV1State(home, archiveDir);
  assertCurrent();
  await writeAtomic(receiptPath, JSON.stringify({ version: 1, migratedAt: new Date().toISOString(), carried }, null, 2));
  return 'migrated';
}

setNewTeammateSetup(migrateTeammateToV2);

let running: { scope: string; promise: Promise<void> } | null = null;

async function pruneEmptyLegacyRoutineHistory(ownerRoot: string, assertCurrent: () => void): Promise<void> {
  try {
    const candidate = await getDbClient().queryOne(`SELECT 1 FROM bot_session_links l
      WHERE l.role = 'history' AND l.route_key GLOB 'routine:?*:?*' AND l.archived_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = l.session_id) LIMIT 1`);
    if (!candidate) return;
    assertCurrent();
    const neverDispatched = await readV1NeverDispatchedSessionIds(ownerRoot);
    if (!neverDispatched) {
      log.warn('V1 routine run records unreadable; empty V1 routine runs kept');
      return;
    }
    if (neverDispatched.size === 0) return;
    assertCurrent();
    const { removed, botIds } = await getDbClient().tx('bots.pruneEmptyLegacyRoutineHistory',
      { neverDispatchedSessionIds: [...neverDispatched] });
    if (removed === 0) return;
    log.info('removed empty V1 routine runs from teammate history', { removed });
    assertCurrent();
    for (const botId of botIds) broadcastBotTaskListChanged(botId);
  } catch (error) {
    log.warn('empty V1 routine run cleanup failed; retries on next start', { error: String(error) });
  }
}

export function migrateTeammatesToV2(): Promise<void> {
  const scope = activeOwnerScopeKey();
  if (running?.scope === scope) return running.promise;
  const promise = (async () => {
    const ownerRoot = ownerScopedUserDataPath();
    await pruneEmptyLegacyRoutineHistory(ownerRoot, () => {
      if (activeOwnerScopeKey() !== scope) throw new Error('OWNER_CHANGED');
    });
    if (activeOwnerScopeKey() !== scope) return;
    for (const { id } of await localBuddies()) {
      if (activeOwnerScopeKey() !== scope) return;
      try {
        const result = await migrateTeammateToV2(id, ownerRoot, () => {
          if (activeOwnerScopeKey() !== scope) throw new Error('OWNER_CHANGED');
        });
        if (result === 'migrated') log.info('teammate upgraded to V2', { botId: id });
      } catch (error) {
        log.warn('teammate V2 upgrade failed; retries on next start', { botId: id, error: String(error) });
      }
    }
    if (activeOwnerScopeKey() !== scope) return;
    try {
      const { runLegacyTeammateMemoryReviewCleanup, startGlobalMemoryTidy } = await import('./globalMemoryTidyRuntime.js');
      await runLegacyTeammateMemoryReviewCleanup(ownerRoot, () => {
        if (activeOwnerScopeKey() !== scope) throw new Error('OWNER_CHANGED');
      });
      if (activeOwnerScopeKey() === scope) startGlobalMemoryTidy();
    } catch (error) {
      log.warn('legacy memory review cleanup or global tidy startup failed; retries on next start', { error: String(error) });
    }
  })().catch((error) => log.warn('teammate V2 upgrade skipped', { error: String(error) }))
    .finally(() => { if (running?.promise === promise) running = null; });
  running = { scope, promise };
  return promise;
}
