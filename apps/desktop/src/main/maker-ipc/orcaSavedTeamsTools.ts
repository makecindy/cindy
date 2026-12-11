import type { SavedTeamsToolErrorCode, SavedTeamsToolPort } from '@cindy/mcps';
import type { OrcaSavedTeam, OrcaSavedTeamsFailure, OrcaTeamFavoriteMember } from '@cindy/maker-shared/orca-saved-teams';
import type { SessionRowSnapshot } from '../localDb/sessionDispatchSnapshot.js';
import type { OrcaWorkerRecord } from '../localDb/orcaTeamStore.js';
import type { OrcaSavedTeamsService } from './orcaSavedTeamsCore.js';

const errors = {
  PERMISSION_DENIED: '只有账号持有者的任务可以使用常用团队。',
  OWNER_CHANGED: '账号或任务输入已切换，请重新读取常用团队。',
  UNSUPPORTED_CAPABILITY: '当前任务宿主不支持常用团队工具。',
  STORAGE_UNAVAILABLE: '无法读取或保存常用团队。',
  NOT_FOUND: '找不到这个 ID 对应的常用团队。',
  INVALID_PARAMS: '常用团队参数无效。',
  CONFLICT: '这条常用团队已在别处更新，请重新读取。',
  LIMIT_REACHED: '常用团队数量已达上限。',
  MEMBER_CONFIG_UNAVAILABLE: '没有可保存的成员，或无法完整读取当前团队的成员配置。',
  USER_CANCELLED: '未获得用户确认，没有删除常用团队。',
} satisfies Record<SavedTeamsToolErrorCode, string>;

const failure = (errorCode: SavedTeamsToolErrorCode) => ({ ok: false as const, errorCode, message: errors[errorCode] });
const result = (teams: readonly OrcaSavedTeam[]) => ({ ok: true as const, teams });

function storageFailure(reason: OrcaSavedTeamsFailure) {
  switch (reason) {
    case 'owner-changed': return failure('OWNER_CHANGED');
    case 'not-found': return failure('NOT_FOUND');
    case 'conflict': return failure('CONFLICT');
    case 'limit': return failure('LIMIT_REACHED');
    case 'invalid-input': return failure('INVALID_PARAMS');
    default: return failure('STORAGE_UNAVAILABLE');
  }
}

export function savedTeamMember(worker: OrcaWorkerRecord): OrcaTeamFavoriteMember | undefined {
  const { session, executionDevice, modelIdentity } = worker;
  if (executionDevice && !modelIdentity) return;
  const agent = modelIdentity?.agentKind ?? session.agentKind;
  if (agent !== 'claude-code' && agent !== 'codex' && agent !== 'pi' && agent !== 'acp') return;
  const effort = executionDevice ? modelIdentity?.effort : session.effort;
  const workingDir = executionDevice ? executionDevice.workingDir : worker.worktreeBranch ? undefined : session.workingDir;
  const modelGroup = executionDevice ? modelIdentity?.modelGroupRouteName : session.modelGroupRouteName;
  const agentDeviceId = executionDevice ? modelIdentity?.agentDeviceId : session.agentDeviceId;
  return {
    agent, role: worker.role, model: modelIdentity?.model ?? session.model,
    providerId: (executionDevice ? modelIdentity?.providerId : session.providerId) ?? null,
    followsWorkerPermissionDefault: true,
    ...(worker.bot ? { botId: worker.bot.id } : {}),
    ...(effort ? { effort } : {}),
    ...(executionDevice ? { executionDeviceId: executionDevice.deviceId } : { fast: session.fastMode }),
    ...(modelGroup ? { modelGroup } : {}),
    ...(agentDeviceId ? { agentDeviceId } : {}),
    ...(workingDir ? { workingDir } : {}),
  };
}

export async function admitOrcaSavedTeamsTask(options: {
  isAccountInputCurrent(): boolean;
  readTask(): Promise<SessionRowSnapshot | null>;
  assertOwner(): void;
  assertTaskAllowed?(check: () => void): Promise<void>;
}): Promise<(() => void) | undefined> {
  if (!options.isAccountInputCurrent()) return;
  const check = () => {
    options.assertOwner();
    if (!options.isAccountInputCurrent()) throw new Error('Saved teams caller changed');
  };
  check();
  const row = await options.readTask();
  if (!row || row.status !== 'active' || row.orcaRole === 'worker' || row.orcaRemoteLead || row.remoteHostId) return;
  await options.assertTaskAllowed?.(check);
  check();
  return check;
}

export function createOrcaSavedTeamsToolPort(options: {
  admit(context: Parameters<SavedTeamsToolPort>[0]): Promise<(() => void) | undefined>;
  service(): OrcaSavedTeamsService | undefined;
  readWorkers(id: string): Promise<readonly OrcaWorkerRecord[]>;
  confirmDelete(id: string, target: OrcaSavedTeam): Promise<boolean>;
}): SavedTeamsToolPort {
  return async (context, request) => {
    const id = context.sessionId;
    let check: (() => void) | undefined;
    try {
      check = await options.admit(context);
      if (!check) return failure('PERMISSION_DENIED');
      check();
      const service = options.service();
      if (!service) return failure('UNSUPPORTED_CAPABILITY');

      if (request.kind === 'list' || request.kind === 'delete') {
        const read = await service.get();
        check();
        if (!read.ok) return storageFailure(read.reason);
        const selected = read.snapshot.favorites.find(team => team.id === request.id);
        if (request.kind === 'list') {
          return request.id === undefined ? result(read.snapshot.favorites) : selected ? result([selected]) : failure('NOT_FOUND');
        }
        if (!selected) return failure('NOT_FOUND');
        if (selected.revision !== request.expectedRevision) return failure('CONFLICT');
        const approved = await options.confirmDelete(id, selected).catch(() => false);
        check();
        if (!approved) return failure('USER_CANCELLED');
        const applied = await service.apply(request, check);
        check();
        return applied.ok ? result([]) : storageFailure(applied.reason);
      }

      let operation;
      if (request.kind !== 'rename' && request.members === 'current') {
        const members = (await options.readWorkers(id)).map(savedTeamMember);
        check();
        if (!members.length || members.some(member => !member)) return failure('MEMBER_CONFIG_UNAVAILABLE');
        operation = { ...request, members };
      } else {
        operation = request;
      }
      const applied = await service.apply(operation, check);
      check();
      if (!applied.ok) return storageFailure(applied.reason);
      const selected = applied.snapshot.favorites.find(team => team.id === applied.valueId);
      return selected ? result([selected]) : failure('STORAGE_UNAVAILABLE');
    } catch {
      if (!check) return failure('PERMISSION_DENIED');
      try { check(); } catch { return failure('OWNER_CHANGED'); }
      return failure('STORAGE_UNAVAILABLE');
    }
  };
}
