import { botDmThreadAuthoritySql, type BotDmThreadAuthority } from '../../../desktop/src/main/localDb/botDmThreadAuthorityCore.js';
import { isHostRunnableCompanionLane } from '../feishu-companion-routes.js';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import type { AgentKind, CreateSessionOptions, Maker, McpProvider } from '@cindy/maker-core';
import type { MakerSessionCreateOpts } from '../../../desktop/src/main/maker-ipc/sessionRequest.js';
import type { BotProfileRuntimeDeps, BotProfileRuntimeSnapshot } from '../../../desktop/src/main/maker-ipc/botProfileRuntime.js';
import { hydrateBotProfileRuntime, markBotProfileRuntimeApplied, markBotProfileRuntimeFailed } from '../../../desktop/src/main/maker-ipc/botProfileRuntime.js';
import { ensureBotContentDirs, botProfileDir, readBotProfileFolder } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { readBotCoreMemorySummary, readBotWorkspaceRules } from '../../../desktop/src/main/maker-ipc/botProjectMemory.js';
import { readGroupBotSettingsEntry } from '../../../desktop/src/main/maker-ipc/groupBotSettingsStore.js';
import { readBotProjectMode } from '../../../desktop/src/shared/botProjectMode.js';
import { collectBotOwnSkillMounts } from '../../../desktop/src/main/maker-ipc/botSkillService.js';
import { prepareBotWorkspaceRuntime } from '../../../desktop/src/main/maker-ipc/botWorkspaceRuntime.js';
import { readBotLinkedProjects } from '../../../desktop/src/main/maker-ipc/botLinkedProjectStoreCore.js';
import { buildBotMcpCatalog } from '../../../desktop/src/main/maker-host/botMcpCatalog.js';
import { isBotToolsetProviderAvailable } from '../../../desktop/src/main/maker-host/botToolsetAvailability.js';
import { applyBotRuntimeToolPolicy } from '../../../desktop/src/main/maker-host/botRuntimeToolPolicy.js';
import { attestCindyOfficialSkills } from '../../../desktop/src/main/maker-host/managedSkillsCore.js';
import { createPluginRegistry } from '../../../desktop/src/main/maker-host/plugins/index.js';
import { ESSENTIAL_PLUGIN_IDS } from '../../../desktop/src/main/maker-host/plugins/types.js';
import { listBotTeammates } from '../../../desktop/src/main/localDb/botHistoryScope.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

type CatalogPorts = Parameters<typeof buildBotMcpCatalog>[0];

export function createHostCompanionStart(ports: {
  getMaker(): Pick<Maker, 'listAgentSkills'>;
  memoryIndex: NonNullable<BotProfileRuntimeDeps['readMemoryIndex']>;
  getUserName: NonNullable<BotProfileRuntimeDeps['getUserName']>;
  prepareSharedSkills?: BotProfileRuntimeDeps['prepareSharedSkills'];
  providers(agent: AgentKind): readonly McpProvider[];
  managedSkills(): Promise<Array<{ cindyOfficial?: boolean; path?: string }>>;
  builtinNames(): CatalogPorts['builtinNames'];
  customServers(): Promise<CatalogPorts['customServers']>;
  authority(botId: string): boolean;
  groupLaneAdmission?(sessionId: string): (() => void) | null;
  reconcile(botId: string, assertCurrent: () => void): Promise<{ from: number; to: number } | null>;
}) {
  const pending = new Map<string, { snapshot: BotProfileRuntimeSnapshot; check(): void }>();
  const agent = (kind: CreateSessionOptions['agentKind']): AgentKind => kind === 'acp' ? 'pi' : kind;
  const configured: BotProfileRuntimeDeps = {
    getUserName: ports.getUserName,
    prepareSharedSkills: ports.prepareSharedSkills,
    async listSkills({ agentKind, workingDir }) {
      const { skills } = await ports.getMaker().listAgentSkills(agent(agentKind), { workingDir });
      return attestCindyOfficialSkills(skills, await ports.managedSkills());
    },
    async listMcpServers({ agentKind }) {
      return buildBotMcpCatalog({ agentKind: agent(agentKind), providers: ports.providers(agent(agentKind)),
        builtinNames: ports.builtinNames(), customServers: await ports.customServers() });
    },
    async listToolsets({ botId, agentKind, workingDir }) {
      const registry = createPluginRegistry();
      return Promise.all(registry.getPlugins().map(async plugin => ({
        id: plugin.id, name: plugin.name, essential: ESSENTIAL_PLUGIN_IDS.has(plugin.id), version: plugin.version,
        available: (await registry.getEnableState(plugin.id, workingDir)).effectiveEnabled
          && isBotToolsetProviderAvailable(ports.providers(agent(agentKind)),
            { botId, workingDir, agentKind: agent(agentKind), toolsetId: plugin.id }),
      })));
    },
    listOwnSkills: ({ botId }) => collectBotOwnSkillMounts(botId),
    async readProfileFolder({ botId }) {
      const root = ownerScopedUserDataPath();
      const folder = await readBotProfileFolder(root, botId);
      const projectMode = readBotProjectMode(folder.config);
      const [contentWritableDirs, workspaceRules, coreMemorySummary] = await Promise.all([
        ensureBotContentDirs(root, botId),
        readBotWorkspaceRules(root, botId),
        readBotCoreMemorySummary(root, botId, projectMode),
      ]);
      return {
        homeDir: botProfileDir(root, botId),
        contentWritableDirs,
        systemPromptOverride: folder.systemPromptOverride,
        workspaceRules,
        coreMemorySummary,
      };
    },
    readGroupBotSettings: ({ groupId, botId }) =>
      readGroupBotSettingsEntry(groupId, botId, ownerScopedUserDataPath()).settings,
    async listLinkedProjectDirs({ botId }) {
      const linked = await readBotLinkedProjects(ownerScopedUserDataPath(), botId);
      const directories = await Promise.all(linked.filter(project => !project.deviceId).map(async project =>
        await fs.stat(project.path).then(stat => stat.isDirectory(), () => false) ? project.path : null));
      return directories.filter(dir => dir !== null);
    },
    readMemoryIndex: ports.memoryIndex,
    listTeammates: async input => (await listBotTeammates(input)).filter(bot => ports.authority(bot.id)),
    readSkillSource: ({ path }) => fs.readFile(path, 'utf8'),
    fingerprintSkillSource: async ({ path }) => createHash('sha256').update(await fs.readFile(path)).digest('hex'),
  };

  async function prepare(id: string, opts: CreateSessionOptions) {
    const owner = getCurrentDbClientSnapshot();
    if (!owner) return null;
    const [row] = await owner.client.drizzle.select({ botId: botSessionLinks.botId, role: botSessionLinks.role, routeKey: botSessionLinks.routeKey, source: sessions.source })
      .from(sessions).leftJoin(botSessionLinks, and(eq(sessions.id, botSessionLinks.sessionId), isNull(botSessionLinks.archivedAt)))
      .where(eq(sessions.id, id)).limit(1);
    if (!row || (!row.botId && row.source !== 'bot')) return null;
    const botId = row.botId;
    const privateTopic = row.role === 'thread'
      ? await owner.client.queryOne<BotDmThreadAuthority>(botDmThreadAuthoritySql, [id]) : null;
    const privateTopicReady = !!privateTopic && privateTopic.botId === botId;
    const groupAccess = row.role === 'group' ? ports.groupLaneAdmission?.(id) : undefined;
    const check = () => {
      if (getCurrentDbClientSnapshot() !== owner || !botId || row.source !== 'bot'
        || (!groupAccess && (!(isHostRunnableCompanionLane(row) || privateTopicReady) || !ports.authority(botId))))
        throwIpcError('PRECONDITION_FAILED', 'Companion home is unavailable');
      groupAccess?.();
    };
    check();
    opts.id ??= id;
    if (!groupAccess) await ports.reconcile(botId!, check);
    check();
    await prepareBotWorkspaceRuntime(opts as MakerSessionCreateOpts);
    check();
    return check;
  }

  return {
    prepare,
    async hydrate(id: string, opts: CreateSessionOptions, check: () => void) {
      check();
      const snapshot = await hydrateBotProfileRuntime(opts as MakerSessionCreateOpts, configured);
      check();
      if (!snapshot) throw new Error('COMPANION_PROFILE_UNAVAILABLE');
      pending.set(id, { snapshot, check });
      applyBotRuntimeToolPolicy(opts, snapshot, createPluginRegistry().getDisabledRuntimePluginIds(opts.workingDir),
        ports.providers(agent(opts.agentKind)));
    },
    async started(id: string) {
      const entry = pending.get(id);
      pending.delete(id);
      if (!entry) return;
      entry.check();
      await markBotProfileRuntimeApplied(entry.snapshot);
    },
    async failed(id: string, error: unknown) {
      const entry = pending.get(id);
      pending.delete(id);
      if (!entry) return;
      try { entry.check(); } catch { return; }
      await markBotProfileRuntimeFailed(entry.snapshot, { stage: 'agent-start', error });
    },
  };
}
