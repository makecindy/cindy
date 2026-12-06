import { randomUUID } from 'node:crypto';
import { sessionCreateToRow } from './mapper.js';
import { getDbClient, getCurrentDbClientSnapshot } from './client/current.js';
import { sessions } from './schema.js';
import { ensureDialogueWorkspaceDir } from './dialogueWorkspace.js';
import { ensureProjectGitInitialized } from '../git-snapshot/projectGitBootstrap.js';
import { readGitSafetySettings } from '../maker-host/git-safety-settings-store.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import { isPluginEngineKind } from '../../shared/pluginEngines.js';

export type SessionOpenBody = NonNullable<Parameters<typeof sessionCreateToRow>[1]>;
export type OpenedSessionRow = ReturnType<typeof sessionCreateToRow> & { model: string };
type ModelAdmission = (body: SessionOpenBody, sourceSessionId?: string | null) => Promise<SessionOpenBody>;
let admitModel: ModelAdmission | null = null;

/** Host installs its ordinary model catalog once; UI, tools, companions and plugins share it. */
export function setSessionOpeningModelAdmission(admission: ModelAdmission): void {
  admitModel = admission;
}

function agentRunsOnOtherDevice(body: SessionOpenBody): boolean {
  return typeof body.agentDeviceId === 'string' && body.agentDeviceId.trim().length > 0;
}

/** Project git bootstrap of a newly opened task (deferred to the first send for unsent tasks). */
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

/**
 * Open a normal Cindy Session. No messages are sent and no callback Agent is started.
 * Entry adapters authorize the caller/directory. A companion may atomically commit
 * its own receipt with the Session, while its timeline and completion signal remain outside.
 */
export async function openSession<T = void>(input: {
  id?: string;
  now?: number;
  body: SessionOpenBody;
  source?: OpenedSessionRow['source'];
  /** Background task (plugin `agent.hiddenTasks`): committed hidden in the same INSERT. */
  hiddenAt?: number;
  /** Unsent task opened while the user types: project git bootstrap waits for the first send. */
  deferGitInit?: boolean;
  /** Resolve omitted provider/effort from the catalog only, never the local New Maker draft. */
  ignoreLocalDraftDefaults?: boolean;
  assertCurrent?: () => void;
  /** Host may check the selected runtime before creating the workspace or row. */
  admitRuntime?(id: string, selection: SessionOpenBody): Promise<SessionOpenBody>;
  /** Sample effective authority after async preparation, directly before committing. */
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
    return { row, value };
  };
  if (input.source === 'plugin-page') {
    const mapped = sessionCreateToRow(id, { title: input.body.title, workspaceKind: 'dialogue', model: '' }, now);
    return persist({ ...mapped, model: '', source: input.source, agentKind: '', listMessageCount: 0 });
  }
  if (!admitModel) throw new Error('任务模型服务尚未就绪，请稍后重试');
  // Remote model admission belongs to the execution host. Preserve the existing remote path.
  // Agent 在另一台电脑运行的任务同理：模型与来源来自那台，由那台启动时按它的目录校验。
  // 插件引擎是例外：它不是供应商，哪些位置能用(SSH、分享来的供应商都不行)要在建任务时就判清楚，
  // 所以仍交给宿主的准入(pluginEngineSessionAdmission)，那台是否开放这个引擎照旧由那台在启动时核对。
  let selected = (input.body.remoteHostId || agentRunsOnOtherDevice(input.body)) && !isPluginEngineKind(input.body.agentKind)
    ? input.body
    // Companions and remote callers resolve omitted routes from the catalog only,
    // never borrowing the local New Maker draft.
    : await admitModel({ ...input.body }, input.source === 'bot' || input.ignoreLocalDraftDefaults ? null : undefined);
  assertCurrent();
  if (input.admitRuntime) {
    selected = await input.admitRuntime(id, selected);
    assertCurrent();
  }
  const workspaceKind = selected.workspaceKind ?? 'project';
  const explicitDir = normalizeWorkingDirForStorage(selected.workingDir) ?? undefined;
  const workingDir = workspaceKind === 'dialogue' && !explicitDir
    ? ensureDialogueWorkspaceDir(id, now) : explicitDir;
  const prepared = { ...selected, workspaceKind, workingDir };
  if (!input.deferGitInit) {
    await ensureOpenedProjectGit({ id, workingDir, workspaceKind, remoteHostId: prepared.remoteHostId ?? null });
    assertCurrent();
  }
  const mapped = sessionCreateToRow(id, { ...prepared, ...input.finalize?.() }, now);
  if (!mapped.model) throw new Error('任务模型不可用，请重新选择');
  const row = { ...mapped, model: mapped.model, ...(input.source ? { source: input.source } : {}),
    ...(input.hiddenAt !== undefined ? { hiddenAt: input.hiddenAt } : {}) };
  return persist(row);
}
