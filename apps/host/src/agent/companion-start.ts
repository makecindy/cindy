import { pendingOrcaCompanion } from './orca-companions.js';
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
import { ESSENTIAL_PLUGIN_IDS, BOT_BASELINE_PLUGIN_IDS } from '../../../desktop/src/main/maker-host/plugins/types.js';
import { listBotTeammates } from '../../../desktop/src/main/localDb/botHistoryScope.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botSessionLinks, customMcpServers, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { joinSharedSkillPreparation } from '../../../desktop/src/main/skillhub/sharedSkillPreparation.js';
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
    const pending = pendingOrcaCompanion(id);
    const [row] = await owner.client.drizzle.select({ botId: botSessionLinks.botId, role: botSessionLinks.role, routeKey: botSessionLinks.routeKey,
      source: sessions.source, orcaRole: sessions.orcaRole, remote: sessions.orcaRemoteLead })
      .from(sessions).leftJoin(botSessionLinks, and(eq(sessions.id, botSessionLinks.sessionId), isNull(botSessionLinks.archivedAt)))
      .where(eq(sessions.id, id)).limit(1);
    if (pending) {
      if (row?.botId || row?.source === 'bot' || opts.vendorOptions?.orcaRole !== 'worker' || opts.vendorOptions?.collabBotId !== pending.botId)
        throwIpcError('PRECONDITION_FAILED', 'Invalid companion Worker creation');
      opts.id ??= id;
      pending.check();
      await ports.reconcile(pending.botId, pending.check);
      pending.check();
      return pending.check;
    }
    if (!row || (!row.botId && row.source !== 'bot')) {
      if (opts.vendorOptions?.collabBotId !== undefined) throwIpcError('PRECONDITION_FAILED', 'Companion link unavailable');
      return null;
    }
    const botId = row.botId;
    const linkedWorker = row.role === 'collab' && row.orcaRole === 'worker' && !row.remote && row.source === 'desktop';
    const privateTopic = row.role === 'thread'
      ? await owner.client.queryOne<BotDmThreadAuthority>(botDmThreadAuthoritySql, [id]) : null;
    const privateTopicReady = !!privateTopic && privateTopic.botId === botId;
    const groupAccess = row.role === 'group' ? ports.groupLaneAdmission?.(id) : undefined;
    const check = () => {
      if (getCurrentDbClientSnapshot() !== owner || !botId || (!linkedWorker && row.source !== 'bot')
        || (!groupAccess && (!(linkedWorker || isHostRunnableCompanionLane(row) || privateTopicReady) || !ports.authority(botId))))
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

  async function listCreationCapabilities(input: {
    botId: string;
    workingDir: string;
    agentKind: AgentKind;
    client: DbClient;
    assertOwner: () => void;
  }) {
    input.assertOwner();
    await joinSharedSkillPreparation(ports.prepareSharedSkills, 'bot-capability');
    input.assertOwner();
    const { skills } = await ports.getMaker().listAgentSkills(input.agentKind, { workingDir: input.workingDir });
    input.assertOwner();
    const attested = attestCindyOfficialSkills(skills, await ports.managedSkills());
    input.assertOwner();
    const skillByName = new Map<string, { id: string; name: string; description: string; available: boolean; joined: boolean; cindyOfficial: boolean }>();
    for (const skill of attested) {
      const entry = {
        id: skill.name,
        name: skill.name,
        description: skill.description ?? '',
        available: skill.enabled !== false && skill.runtimeStatus !== 'failed',
        joined: false,
        cindyOfficial: skill.cindyOfficial === true,
      };
      const kept = skillByName.get(entry.id);
      if (kept?.cindyOfficial && kept.available && !entry.cindyOfficial) continue;
      skillByName.set(entry.id, entry);
    }
    const skillEntries = [...skillByName.values()].filter((entry) => entry.available);

    const runtimeCatalog = buildBotMcpCatalog({
      agentKind: input.agentKind,
      providers: ports.providers(input.agentKind),
      builtinNames: ports.builtinNames(),
      customServers: await ports.customServers(),
    });
    input.assertOwner();
    const availableCustom = new Set(
      runtimeCatalog.filter((entry) => entry.source === 'custom' && entry.available !== false).map((entry) => entry.name),
    );
    const harness = runtimeCatalog.filter((entry) => entry.source === 'harness');
    const customRows = await input.client.drizzle
      .select({ id: customMcpServers.id, name: customMcpServers.name, transport: customMcpServers.transport })
      .from(customMcpServers);
    input.assertOwner();
    const mcpEntries = customRows
      .filter((row) => !harness.some((entry) => entry.name === row.id))
      .map((row) => ({
        id: row.id,
        name: row.name,
        description: row.transport,
        available: availableCustom.has(row.id),
        joined: false,
      }))
      .concat(
        harness.map((entry) => ({
          id: entry.name,
          name: entry.name,
          description: 'Engine-provided connectors; not Cindy tasks, routines or plugins.',
          available: entry.available !== false,
          joined: false,
        })),
      )
      .filter((entry) => entry.available);

    const registry = createPluginRegistry();
    const toolsetEntries = (
      await Promise.all(
        registry
          .getPlugins()
          .filter((plugin) => !BOT_BASELINE_PLUGIN_IDS.has(plugin.id))
          .map(async (plugin) => ({
            id: plugin.id,
            name: plugin.name,
            description: plugin.description,
            available:
              (await registry.getEnableState(plugin.id, input.workingDir)).effectiveEnabled &&
              isBotToolsetProviderAvailable(ports.providers(input.agentKind), {
                botId: input.botId,
                workingDir: input.workingDir,
                agentKind: input.agentKind,
                remoteHostId: null,
                toolsetId: plugin.id,
              }),
            joined: false,
          })),
      )
    ).filter((entry) => entry.available);
    input.assertOwner();
    return { skill: skillEntries, mcp: mcpEntries, toolset: toolsetEntries };
  }

  return {
    prepare,
    listCreationCapabilities,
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
