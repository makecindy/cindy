import { randomUUID } from 'node:crypto';
import { groupRepositoryKey, groupRepositoryLabel, parseGroupRepository, readGroupRepository } from '../../shared/botGroupChat.js';
import { chatId, groupCreateInput, groupMembersInput, groupUpdateInput, type ChatRequest, type createChatGroupManagement, type Snapshot } from './chatServerGroupCore.js';
import { rateLimitDeadline, chatErrorDiagnostic } from './chatServerErrors.js';
import { CHAT_SEND_RATE_LIMIT_FALLBACK_MS } from './chatGroupSend.js';
import type { chatServerWorkspaces } from './chatServerWorkspaces.js';
import type { BotGroupChatServiceDeps } from './botGroupChatService.js';

export interface CloudGroupRoomPorts {
  register(mode: 'foreground'): Promise<void>;
  beginUpgrade(): void;
  keptLocal(id: string): boolean;
  groupManagement: ReturnType<typeof createChatGroupManagement>;
  current(): boolean;
  subscribe(room: string): void;
  changed(room: string): void;
  workspaces(): ReturnType<typeof chatServerWorkspaces>;
  resolveGroup(id: string): Promise<string>;
  groupSnapshot(id: string): Promise<Snapshot>;
  managementActor(s: Snapshot): string | undefined;
  api: ChatRequest;
  autoContinuePlans(room: string): void;
  forget(room: string, alias: string): void;
  supportsGroupProject(): boolean;
  supportsGroupProjectGit(): boolean;
  validateProjectDir?: BotGroupChatServiceDeps['validateProjectDir'];
  repositoriesOfFolder?: BotGroupChatServiceDeps['repositoriesOfFolder'];
  log?: BotGroupChatServiceDeps['log'];
}

export interface GroupWriteAdmission {
  assertCurrent(): void;
  canFinalize(): boolean;
}

export function createCloudGroupRooms(deps: CloudGroupRoomPorts, admission?: GroupWriteAdmission) {
  const { register, beginUpgrade, keptLocal, groupManagement, current, subscribe, changed,
    workspaces, resolveGroup, groupSnapshot, managementActor, api, autoContinuePlans } = deps;
  const { assertCurrent, canFinalize } = admission ?? {};
  const createWaits = new Set<() => void>();

  async function createGroup(input: unknown) {
    assertCurrent?.();
    const i = groupCreateInput.parse(input);
    await register('foreground');
    assertCurrent?.();
    beginUpgrade();
    if (i.botIds.some(keptLocal)) throw new Error('TEAMMATE_KEPT_LOCAL');
    const create = groupManagement.prepareCreate(i);
    assertCurrent?.();
    const room = await create().catch(async error => {
      const deadline = rateLimitDeadline(error, CHAT_SEND_RATE_LIMIT_FALLBACK_MS);
      if (!deadline || deadline - Date.now() > 120_000 || !current()) throw error;
      await new Promise<void>(resolve => {
        const finish = () => { clearTimeout(timer); createWaits.delete(finish); resolve(); };
        const timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
        createWaits.add(finish);
      });
      if (!current()) throw new Error('OWNER_CHANGED');
      assertCurrent?.();
      return create();
    });
    if (canFinalize?.() !== false) {
      subscribe(room.id);
      changed(room.id);
    }
    return { ok: true as const, groupId: room.id };
  }

  async function updateGroup(input: unknown) {
    assertCurrent?.();
    const i = groupUpdateInput.parse(input);
    i.groupId = await resolveGroup(i.groupId);
    assertCurrent?.();
    if (i.autoContinue !== undefined) workspaces().save(i.groupId, { projectDir: null, plans: {}, ...workspaces().read(i.groupId), autoContinue: i.autoContinue });
    if (i.organizerBotId) await register('foreground');
    assertCurrent?.();
    const s = await groupSnapshot(i.groupId);
    let projectDir = i.projectDir;
    if (projectDir) {
      const checked = await deps.validateProjectDir?.(projectDir);
      if (!checked?.ok) {
        if (checked?.errorCode === 'PROJECT_NOT_REGISTERED')
          return { ok: false as const, errorCode: 'PROJECT_NOT_REGISTERED' as const, message: checked.message };
        throw new Error('INVALID_DIRECTORY');
      }
      projectDir = checked.dir;
    }
    const updateSettings = groupManagement.prepareUpdate(i);
    if (i.repository !== undefined && !deps.supportsGroupProject()) throw new Error('CHAT_UNAVAILABLE');
    const project = i.repository === undefined ? undefined : i.repository ? parseGroupRepository(i.repository) : null;
    if (project === null && i.repository) throw new Error('INVALID_REPOSITORY');
    if (project?.kind === 'git' && !deps.supportsGroupProjectGit()) throw new Error('REPOSITORY_HOST_UNSUPPORTED');
    assertCurrent?.();
    await updateSettings(s, project);
    if (projectDir !== undefined) {
      assertCurrent?.();
      workspaces().save(i.groupId, { ...workspaces().read(i.groupId) ?? { plans: {} }, projectDir });
    }
    let folderRepository: { repo: string; filled: boolean } | undefined;
    if (projectDir && project === undefined && canFinalize?.() !== false && deps.supportsGroupProject()) {
      const repos = (await deps.repositoriesOfFolder?.(projectDir).catch(() => []) ?? [])
        .filter(repo => repo.kind === 'github' || deps.supportsGroupProjectGit());
      const current = readGroupRepository(s.room.project);
      const manager = managementActor(s);
      if (repos[0] && !current && manager && canFinalize?.() !== false) {
        const filled = await api(`/conversations/${i.groupId}`, 'PATCH', { operationId: randomUUID(), expectedRevision: s.room.revision,
          project: repos[0] }, manager).then(() => true, error => {
          deps.log?.warn('Group repository was not filled in from the chosen folder', { groupId: i.groupId, ...chatErrorDiagnostic(error) });
          return false;
        });
        if (filled) folderRepository = { repo: groupRepositoryLabel(repos[0]), filled: true };
      } else if (repos[0] && current && !repos.some(repo => groupRepositoryKey(repo) === groupRepositoryKey(current))) {
        folderRepository = { repo: groupRepositoryLabel(repos[0]), filled: false };
      }
    }
    if (canFinalize?.() !== false) {
      changed(i.groupId);
      if (i.autoContinue) autoContinuePlans(i.groupId);
    }
    return { ok: true as const, ...(folderRepository ? { folderRepository } : {}) };
  }

  async function setMembers(input: unknown) {
    assertCurrent?.();
    const parsed = groupMembersInput.parse(input);
    const i = { ...parsed, botIds: parsed.botIds.filter(botId => !keptLocal(botId)) };
    const room = await resolveGroup(i.groupId);
    assertCurrent?.();
    await register('foreground');
    assertCurrent?.();
    const s = await groupSnapshot(room);
    assertCurrent?.();
    await groupManagement.setMembers(room, s, i);
    if (canFinalize?.() !== false) changed(room);
    return { ok: true as const };
  }

  async function deleteGroup(groupId: unknown) {
    assertCurrent?.();
    const room = await resolveGroup(chatId.parse(groupId));
    assertCurrent?.();
    const s = await groupSnapshot(room);
    assertCurrent?.();
    await groupManagement.delete(room, s);
    if (canFinalize?.() !== false) {
      deps.forget(room, chatId.parse(groupId));
      if (canFinalize?.() !== false) changed(room);
    }
    return { ok: true as const };
  }
  function dispose() {
    for (const finish of createWaits) finish();
  }
  return { createGroup, updateGroup, setMembers, deleteGroup, dispose };
}
