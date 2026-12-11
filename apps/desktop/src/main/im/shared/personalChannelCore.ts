import type { PersonalChannelState } from '../../../shared/botImConnection';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import { throwIpcError } from '../../utils/ipcValidate';
import type { PersonalChannel, PersonalChannelChoice } from './personalChannelStore';

const BOT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export interface PersonalChannelCoreDeps {
  activeOwnerKey(): string;
  assertOwnerSettled(ownerKey: string): void;
  assertWritable(channel: PersonalChannel): void;
  syncProjectWorkspaces(): Promise<void>;
  listProjects(): Promise<Array<{ workingDir: string; displayName: string }>>;
  projectAlias(dir: string): string | null;
  projectModel(alias: string): Promise<string | null>;
  readChoice(channel: PersonalChannel): PersonalChannelChoice;
  writeChoice(channel: PersonalChannel, patch: Partial<PersonalChannelChoice>): void;
  clearChoice(channel: PersonalChannel): boolean;
  listChannelsForCompanion(botId: string): Array<Exclude<PersonalChannel, 'wechat'>>;
  readBotStatus(botId: string): Promise<string | null>;
  withBotLocks<T>(botIds: string[], run: () => Promise<T>): Promise<T>;
  switchReplyTarget(
    channel: Exclude<PersonalChannel, 'wechat'>,
    commit: () => void,
    options?: { allowWhileBusy?: boolean },
  ): Promise<unknown>;
  emitChanged(state: PersonalChannelState): void;
  log: { info(message: string): void; warn(message: string): void };
}

export function createPersonalChannelCore(deps: PersonalChannelCoreDeps) {
  async function listProjects(): Promise<PersonalChannelState['projects']> {
    await deps.syncProjectWorkspaces();
    const projects = await deps.listProjects();
    return projects.map((project) => ({
      dir: project.workingDir,
      name: deps.projectAlias(project.workingDir) ?? project.displayName,
    }));
  }

  async function readState(channel: PersonalChannel, ownerKey = deps.activeOwnerKey()): Promise<PersonalChannelState> {
    deps.assertOwnerSettled(ownerKey);
    const projects = await listProjects();
    deps.assertOwnerSettled(ownerKey);
    const choice = deps.readChoice(channel);
    const alias = choice.projectDir ? deps.projectAlias(choice.projectDir) : null;
    const projectModel = alias ? await deps.projectModel(alias) : null;
    deps.assertOwnerSettled(ownerKey);
    return { channel, projectDir: choice.projectDir, companionBotId: choice.companionBotId, projects, projectModel };
  }

  async function broadcast(channel: PersonalChannel, ownerKey: string): Promise<PersonalChannelState> {
    const state = await readState(channel, ownerKey);
    deps.assertOwnerSettled(ownerKey);
    deps.emitChanged(state);
    return state;
  }

  async function setProject(channel: PersonalChannel, projectDir: unknown): Promise<PersonalChannelState> {
    deps.assertWritable(channel);
    const ownerKey = deps.activeOwnerKey();
    deps.assertOwnerSettled(ownerKey);
    if (projectDir !== null && typeof projectDir !== 'string') throwIpcError('INVALID_PARAMS', 'projectDir is invalid');
    if (typeof projectDir === 'string') {
      const normalized = normalizeWorkingDirForStorage(projectDir);
      const projects = await deps.listProjects();
      if (!normalized || !projects.some((p) => normalizeWorkingDirForStorage(p.workingDir) === normalized)) {
        throwIpcError('NOT_FOUND', 'PROJECT_NOT_FOUND');
      }
    }
    deps.assertOwnerSettled(ownerKey);
    deps.writeChoice(channel, { projectDir: projectDir as string | null });
    return broadcast(channel, ownerKey);
  }

  async function setCompanion(channel: PersonalChannel, botId: unknown): Promise<PersonalChannelState> {
    deps.assertWritable(channel);
    const ownerKey = deps.activeOwnerKey();
    deps.assertOwnerSettled(ownerKey);
    if (channel === 'wechat') throwIpcError('INVALID_PARAMS', 'wechat uses wechatBot:set-companion');
    if (botId !== null && (typeof botId !== 'string' || !BOT_ID_RE.test(botId))) {
      throwIpcError('INVALID_PARAMS', 'companionBotId is invalid');
    }
    await deps.withBotLocks(botId ? [botId as string] : [], async () => {
      deps.assertOwnerSettled(ownerKey);
      if (botId && await deps.readBotStatus(botId as string) !== 'active') throwIpcError('NOT_FOUND', 'BOT_INACTIVE');
      deps.assertOwnerSettled(ownerKey);
      await deps.switchReplyTarget(channel, () => {
        deps.assertOwnerSettled(ownerKey);
        deps.writeChoice(channel, { companionBotId: botId as string | null });
      });
    });
    deps.log.info(`personal ${channel} bot now replies as ${botId ? 'teammate' : 'Cindy'}`);
    return broadcast(channel, ownerKey);
  }

  async function broadcastState(channel: PersonalChannel): Promise<void> {
    try {
      await broadcast(channel, deps.activeOwnerKey());
    } catch (err) {
      deps.log.warn(`broadcast personal channel state for ${channel} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function clearState(channel: PersonalChannel, ownerKey: string): Promise<void> {
    try {
      deps.assertOwnerSettled(ownerKey);
      if (!deps.clearChoice(channel)) return;
      await broadcast(channel, ownerKey);
    } catch (err) {
      deps.log.warn(`clear personal channel state for ${channel} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function clearForCompanion(botId: string, ownerKey: string): Promise<void> {
    deps.assertOwnerSettled(ownerKey);
    for (const channel of deps.listChannelsForCompanion(botId)) {
      try {
        deps.assertOwnerSettled(ownerKey);
        const clear = () => {
          deps.assertOwnerSettled(ownerKey);
          if (deps.readChoice(channel).companionBotId === botId) {
            deps.writeChoice(channel, { companionBotId: null });
          }
        };
        try {
          await deps.switchReplyTarget(channel, clear, { allowWhileBusy: true });
        } catch {
          clear();
        }
        await broadcast(channel, ownerKey);
      } catch (err) {
        deps.log.warn(`clear personal ${channel} companion on delete failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return { readState, setProject, setCompanion, broadcastState, clearState, clearForCompanion };
}
