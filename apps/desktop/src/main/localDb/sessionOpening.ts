import { randomUUID } from 'node:crypto';
import { sessionCreateToRow } from './mapper.js';
import { getDbClient, getCurrentDbClientSnapshot } from './client/current.js';
import { sessions } from './schema.js';
import { notePersistedOrcaWorkerSession, noteSessionHidden } from './sessionFlagRegistry.js';
import { ensureDialogueWorkspaceDir } from './dialogueWorkspace.js';
import { ensureProjectGitInitialized } from '../git-snapshot/projectGitBootstrap.js';
import { readGitSafetySettings } from '../maker-host/git-safety-settings-store.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import { isPluginEngineKind } from '../../shared/pluginEngines.js';

export type SessionOpenBody = NonNullable<Parameters<typeof sessionCreateToRow>[1]> & { carriedFastMode?: boolean | 'ultrafast' };
export type OpenedSessionRow = ReturnType<typeof sessionCreateToRow> & { model: string };
type ModelAdmission = (body: SessionOpenBody, sourceSessionId?: string | null) => Promise<SessionOpenBody>;
let admitModel: ModelAdmission | null = null;

export function setSessionOpeningModelAdmission(admission: ModelAdmission): void {
  admitModel = admission;
}

function agentRunsOnOtherDevice(body: SessionOpenBody): boolean {
  return typeof body.agentDeviceId === 'string' && body.agentDeviceId.trim().length > 0;
}

export async function ensureOpenedProjectGit(row: {
  id: string;
  workingDir: string | null | undefined;
  workspaceKind: string | null | undefined;
  remoteHostId: string | null | undefined;
}, assertCurrent?: () => void): Promise<void> {
  const safety = readGitSafetySettings();
  await ensureProjectGitInitialized({ workingDir: row.workingDir, workspaceKind: row.workspaceKind,
    remoteHostId: row.remoteHostId ?? null, sessionId: row.id,
    autoSnapshotEnabled: safety.autoSnapshotEnabled,
    autoInitProjectGit: safety.autoInitProjectGit, source: 'session-open', assertCurrent });
}

export async function openSession<T = void>(input: {
  id?: string;
  now?: number;
  body: SessionOpenBody;
  source?: OpenedSessionRow['source'];
  hiddenAt?: number;
  deferGitInit?: boolean;
  pendingCompanionModel?: true;
  ignoreLocalDraftDefaults?: boolean;
  assertCurrent?: () => void;
  assertWritable?: () => void;
  admitRuntime?(id: string, selection: SessionOpenBody): Promise<SessionOpenBody>;
  finalize?: () => Pick<SessionOpenBody, 'permissionMode' | 'parentSessionId'>;
  onPersistenceStarted?: () => void;
}, commit?: (row: OpenedSessionRow, assertCurrent: () => void) => Promise<T>): Promise<{ row: OpenedSessionRow; value: T }> {
  const owner = getCurrentDbClientSnapshot();
  const assertCurrent = () => {
    input.assertCurrent?.();
    if (!owner || getCurrentDbClientSnapshot() !== owner) throw new Error('账号已变化，请重新新建任务');
  };
  assertCurrent();
  const db = getDbClient().drizzle;
  const id = input.id ?? randomUUID();
  const now = input.now ?? Date.now();
  const persist = async (row: OpenedSessionRow) => {
    input.onPersistenceStarted?.();
    let value: T;
    if (commit) value = await commit(row, assertCurrent);
    else { await db.insert(sessions).values(row).run(); value = undefined as T; }
    assertCurrent();
    if (row.hiddenAt != null) noteSessionHidden(row.id, true, owner!.client);
    if (row.orcaRole === 'worker' || row.orcaRemoteLead) notePersistedOrcaWorkerSession(row.id, true, owner!.client);
    return { row, value };
  };
  if (input.source === 'plugin-page') {
    const mapped = sessionCreateToRow(id, { title: input.body.title, workspaceKind: 'dialogue', model: '' }, now);
    return persist({ ...mapped, model: '', source: input.source, agentKind: '', listMessageCount: 0 });
  }
  if (!admitModel) throw new Error('任务模型服务尚未就绪，请稍后重试');
  const restoringHistory = input.source === 'bot' && input.pendingCompanionModel === true && !!commit && !input.admitRuntime;
  let selected = (restoringHistory || input.body.remoteHostId || agentRunsOnOtherDevice(input.body)) && !isPluginEngineKind(input.body.agentKind)
    ? input.body
    : await admitModel({ ...input.body }, input.source === 'bot' || input.ignoreLocalDraftDefaults ? null : undefined);
  assertCurrent();
  if (input.admitRuntime) {
    selected = await input.admitRuntime(id, selected);
    assertCurrent();
  }
  const workspaceKind = selected.workspaceKind ?? 'project';
  const explicitDir = normalizeWorkingDirForStorage(selected.workingDir) ?? undefined;
  if (workspaceKind === 'dialogue' && !explicitDir) input.assertWritable?.();
  const workingDir = workspaceKind === 'dialogue' && !explicitDir
    ? ensureDialogueWorkspaceDir(id, now) : explicitDir;
  const prepared = { ...selected, workspaceKind, workingDir };
  if (!input.deferGitInit) {
    await ensureOpenedProjectGit({ id, workingDir, workspaceKind, remoteHostId: prepared.remoteHostId ?? null }, input.assertWritable);
    assertCurrent();
  }
  const mapped = sessionCreateToRow(id, { ...prepared, ...input.finalize?.() }, now);
  if (!mapped.model) throw new Error('任务模型不可用，请重新选择');
  const row = { ...mapped, model: mapped.model, ...(input.source ? { source: input.source } : {}),
    ...(input.hiddenAt !== undefined ? { hiddenAt: input.hiddenAt } : {}) };
  return persist(row);
}
