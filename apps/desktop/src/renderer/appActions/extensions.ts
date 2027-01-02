import { getModel, isModelSelectableForNewRoute } from '@cindy/model-providers';
import { pluginHasToolUi } from '@cindy/plugin-protocol';
import type { AppActionArgs, AppActionHandlers } from '../../shared/appActions/define';
import type { extensionsActions } from '../../shared/appActions/extensions';
import type { DesktopInstalledGhost } from '../../shared/ghost';
import { findInstalledGhostByInstanceId, installedGhostStoragePart } from '../../shared/pluginIdentity';
import { HOOK_CHAT_WORKSPACE_ALIAS, type HookProvider, type ProviderBindingView, type ProviderHookView, type SlackHookView } from '../../shared/hookControlIpc';
import {
  channelEnforcesTurnPolicyForMode, isImDefaultEffort, isWechatUnsupportedPermissionMode, type ImDefaultSettingsPatch,
} from '../../shared/imDefaultSettings';
import type { ImChatRoute, ImChatSettingsChannel } from '../../shared/imChatSettings';
import { DEFAULT_FEISHU_GROUP_SETTINGS } from '../../shared/feishuGroupSettings';
import { isRelativeLocalPiPackageSource, type PiPackageMutationRequest, type PiPackageView } from '../../shared/piPackages';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '../../shared/pluginEngines';
import { normalizeWorkingDirForProjectSettings, workingDirComparisonKey } from '../../shared/workingDir';
import { currentMainViewVisibilityOwner, readMainViewSidebarVisible, writeMainViewSidebarVisible } from '@/cindy-brain/mainViewVisibilityStore';
import { isComputerPermissionReady } from '@/components/settings/computerPermissionFlow';
import { changeAllImModels, imDefaultsPatchFor, saveImProjectModel, type ImBotTarget, type ImModelChoice } from '@/components/settings/imChangeAllModels';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { previewModelGroup } from '@/features/model-groups/modelGroupsClient';
import { looksLikeLocalPath } from '@/features/plugin/lib/marketSourceInput';
import { hasPluginPlacementMemory } from '@/features/right-sidebar/globalTabs';
import { resetPluginPlacementAndReturn } from '@/features/right-sidebar/pluginPlacement';
import { refresh as refreshSkills } from '@/features/skillhub/hooks/useSkillhub';
import { refreshInfo } from '@/features/skillhub/lib/infoDedupe';
import { joinSkillInstallPath } from '@/features/skillhub/lib/installTargetPaths';
import { setLocalSkillEnabled, uninstallLocalSkill } from '@/features/skillhub/lib/localSkillActions';
import { installLocalSkillUpdate } from '@/features/skillhub/lib/localSkillUpdate';
import { semverCompare } from '@/features/skillhub/versionUtils';
import { saveAndroidAdbPath, setAndroidAutomationEnabled } from '@/lib/androidAutomation';
import { announceBuiltinToolSwitch, saveBuiltinToolSwitch } from '@/lib/builtinToolSwitches';
import { deleteCustomMcpServer, disconnectCustomMcpServer, listCustomMcpServers } from '@/lib/customMcpServers';
import {
  guildState, setChannelMembersAllowed, setChannelSelected, setGuildEnabled, setGuildMembersAllowed, setGuildMode,
} from '@/lib/discordChannelAccess';
import { unbindFeishuBot } from '@/lib/feishuBotUnbind';
import { requestMcpServerEdit } from '@/lib/mcpEditRequest';
import { AppActionError, pinAccount, requireApplied, unavailable } from './error';

type Args<Id extends keyof typeof extensionsActions> = AppActionArgs<(typeof extensionsActions)[Id]>;
type RouteInput = NonNullable<Args<'im-defaults.update'>['route']>;
type PersonalBot = Args<'personal-bots.disconnect'>['channel'];

const api = () => window.electronAPI;
const missing = (code: string, message: string): never => { throw new AppActionError(code, message); };

function stillSameAccount(): () => boolean {
  const owner = getDataOwnerGeneration();
  return () => isDataOwnerGenerationCurrent(owner);
}

const withoutCredentials = (source: string) => source
  .replace(/^((?:git\+)?https?:\/\/)[^/\s]*@/i, '$1').replace(/^([a-z][a-z0-9+.-]*:\/\/[^/:\s@]*):[^/\s]*@/i, '$1@')
  .replace(/^([a-z][a-z0-9+.-]*:\/\/[^?#\s]*)[?#].*$/i, '$1');

const marketView = <T extends { source: { type: string } }>(summary: T): T => {
  const { source } = summary as { source: { type: string; url?: string } };
  return source.type === 'git' && typeof source.url === 'string'
    ? { ...summary, source: { ...source, url: withoutCredentials(source.url) } } : summary;
};

function rejectEmbeddedCredentials(source: string): void {
  if (withoutCredentials(source) !== source)
    missing('CREDENTIALS_NOT_ALLOWED', '地址里不能带账号密码；请让用户先在这台电脑上配置好访问权限。');
}

export function findPlugin(id: string): DesktopInstalledGhost {
  return findInstalledGhostByInstanceId(api().ghosts.listSync().ghosts, id)
    ?? missing('PLUGIN_NOT_FOUND', '没有找到这个已安装的插件，请重新读取。');
}

async function readPlugin(ghost: DesktopInstalledGhost) {
  const id = installedGhostStoragePart(ghost);
  const opener = await api().ghosts.fileOpener(id);
  const agent = ghost.manifest.agent;
  return {
    id, name: ghost.manifest.name, version: ghost.manifest.version, enabled: ghost.enabled, approval: ghost.approval.state,
    restartRequired: ghost.restartRequired === true,
    sidebarVisible: ghost.manifest.mainView ? readMainViewSidebarVisible(getDataOwnerGeneration().dataOwnerId, id) : null,
    fileOpener: opener.declared ? opener.enabled : null, placementCustomized: hasPluginPlacementMemory(id),
    awaitingApproval: [
      pluginHasToolUi(ghost.manifest) && ghost.uiCapabilityApproved !== true && 'ui',
      agent?.tasks === true && ghost.taskCapabilityApproved !== true && 'tasks',
      agent?.observe === true && ghost.observeCapabilityApproved !== true && 'observe',
      agent?.companions === true && ghost.companionsCapabilityApproved !== true && 'companions',
      agent?.checks === true && ghost.checksCapabilityApproved !== true && 'checks',
    ].filter(Boolean),
  };
}

async function findMarket(name: string) {
  return (await api().pluginMarket.listSources()).find(source => source.name === name)
    ?? missing('MARKET_NOT_FOUND', '没有找到这个插件市场，请重新读取。');
}

const sameDir = (left: string | null | undefined, right: string) => {
  const windows = api().platform === 'win32';
  return workingDirComparisonKey(left ?? '', { windows }) === workingDirComparisonKey(right, { windows });
};

function skillView(skill: SkillhubSkill) {
  return {
    id: skill.id, name: skill.name, description: skill.description?.slice(0, 200), path: skill.absolutePath, scope: skill.scope,
    projectDir: skill.projectRoot, enabled: skill.cindyEnabled !== false, version: skill.registryEntry?.version,
    source: skill.builtIn ? 'built-in' : skill.managedByPlugin ? 'plugin' : skill.registryEntry?.origin ?? 'user',
    canDelete: skill.canUninstall === true, canToggle: !skill.managedByPlugin,
  };
}

async function findSkill(id: string): Promise<SkillhubSkill> {
  return (await refreshSkills()).find(skill => skill.kind === 'skill' && skill.id === id)
    ?? missing('SKILL_NOT_FOUND', '没有找到这个本机技能，请重新读取。');
}

const siteOf = (value: string) => {
  try { return new URL(value).origin; } catch { return null; }
};

async function readMcp() {
  const [servers, duplicates] = await Promise.all([listCustomMcpServers(), api().maker.listMcpDuplicates()]);
  return {
    servers: servers.map(server => ({
      id: server.id, name: server.name, transport: server.transport, site: siteOf(server.url),
      hasHeaders: Object.keys(server.headers).length > 0, headersUnreadable: server.headersUnreadable === true,
      signIn: server.oauthState ?? null, connectionIssue: server.initializeIssue ?? null,
    })),
    duplicates: duplicates.connections.map(({ id, cindyName, claudeName, origin, reason, choice }) =>
      ({ id, cindyName, claudeName, site: siteOf(origin), reason, choice: choice ?? null })),
    duplicatesComplete: duplicates.complete,
  };
}

export async function findMcp(id: string) {
  return (await listCustomMcpServers()).find(server => server.id === id)
    ?? missing('MCP_NOT_FOUND', '没有找到这个外部工具，请重新读取。');
}

function projectDir(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  return normalizeWorkingDirForProjectSettings(raw) ?? missing('INVALID_FOLDER', '项目文件夹路径无效。');
}

async function readBuiltinTools(workingDir?: string) {
  return (await api().maker.plugins.list(workingDir, true)).map(tool => ({
    id: tool.id, name: tool.name, description: tool.description, enabled: tool.effectiveEnabled, required: tool.essential,
    defaultEnabled: tool.productDefaultEnabled, projectSetting: tool.projectOverride?.enabled ?? null,
    userSetting: tool.userOverride?.enabled ?? null,
  }));
}

async function readComputer(check = true) {
  const computer = api().maker.computer;
  const status = await computer.status();
  const update = check && status.installed ? await computer.checkUpdate().catch(() => null) : null;
  return { installed: status.installed, version: status.version, running: status.daemonRunning,
    permissionsReady: isComputerPermissionReady(status), permissions: status.permissionState ?? null, update };
}

async function requireComputerReady(): Promise<void> {
  const computer = api().maker.computer;
  let status = await computer.status({ skipPermissionProbe: true });
  if (!status.installed) status = (await computer.installDriver()).status;
  if (!status.installed) missing('DRIVER_INSTALL_FAILED', '操作电脑的驱动没有安装成功，请稍后重试。');
  if (api().platform !== 'darwin') return;
  status = await computer.status({ freshPermissionProbe: true, bypassPermissionProbeCache: true });
  if (!isComputerPermissionReady(status))
    missing('PERMISSION_REQUIRED', '还没有打开：需要用户先在「设置 → 自动操作」里打开“自动操作电脑”，并在系统设置中允许辅助功能和屏幕录制。');
}

async function readBrowser() {
  const browser = api().browserBackend;
  const [state, health, detected] = await Promise.all([browser.getState(), browser.getHealth(), api().maker.browser.status()]);
  return { target: state.active, defaultTarget: state.systemDefault, customized: state.isOverride, useMyLogin: state.useRealProfile,
    health, browser: { detected: detected.detected, kind: detected.browserKind } };
}

async function readAndroid() {
  const [status, config] = await Promise.all([api().maker.android.status(), api().maker.android.getConfig()]);
  return { adbAvailable: status.adb_available, adbSource: status.adb_path_source ?? null, adbPath: config.value.adbPathOverride,
    version: status.version, devices: status.devices, defaultDevice: config.value.defaultDeviceSerial, issue: status.issue ?? null };
}

const piView = (item: PiPackageView) => ({ ...item, source: withoutCredentials(item.source), name: withoutCredentials(item.name) });

async function listPi() {
  const result = await api().maker.listPiPackages();
  if (!result.available) unavailable('这台电脑现在不能管理 Pi 扩展。');
  return result.packages;
}

async function mutatePi(request: PiPackageMutationRequest) {
  const result = await api().maker.mutatePiPackage(request);
  if (request.action === 'install' && result.nativeCommandSucceeded !== true && result.affectedPackage?.enabled !== true)
    missing('INSTALL_FAILED', 'Pi 扩展没有安装成功。');
  if (request.action === 'set-enabled' && !result.projectionUnavailable && result.affectedPackage)
    requireApplied(result.affectedPackage.enabled === request.enabled);
  return {
    changed: result.changed, package: result.affectedPackage ? piView(result.affectedPackage) : null,
    packages: result.projectionUnavailable ? null : result.packages.map(piView),
    ...(result.projectionUnavailable ? { stateUnavailable: true } : {}),
    ...(result.runtimeConvergence === 'partial' ? { someRunningTasksNotUpdated: true } : {}),
    ...(result.diagnostics?.length ? { diagnostics: result.diagnostics } : {}),
  };
}

async function mutateInstalledPi(action: 'update' | 'remove' | 'set-enabled', input: { source: string; mutationTarget?: string; enabled?: boolean }) {
  const matches = (await listPi()).filter(item => (item.source === input.source || withoutCredentials(item.source) === input.source)
    && (input.mutationTarget === undefined || item.mutationTarget === input.mutationTarget));
  const found = matches[0] ?? missing('PI_EXTENSION_NOT_FOUND', '没有找到这个 Pi 扩展，请重新读取。');
  if (matches.length > 1) missing('PI_EXTENSION_AMBIGUOUS', '同一来源有多份，请填写 mutationTarget。');
  if (found.manageable === false || (action === 'set-enabled' && found.canToggle === false))
    unavailable('这个 Pi 扩展不能在 Cindy 里这样修改。');
  return mutatePi({ action, source: found.source, ...(found.mutationTarget ? { mutationTarget: found.mutationTarget } : {}),
    ...(input.enabled === undefined ? {} : { enabled: input.enabled }) });
}

const managedCli = () => (api().hostClientMode === true ? undefined : api().engineRoot?.managedCli)
  ?? unavailable('这个版本不能管理本机引擎。');

async function readEngine(kind: 'claude-code' | 'codex') {
  const [version, state] = await Promise.all([api().maker.agent.getBinaryVersion(kind, { checkLatest: true }), managedCli()(kind, 'get')]);
  return { kind, version: version.version, latestVersion: version.latestVersion, updateAvailable: version.updateAvailable,
    updateCheckFailed: version.latestCheckFailed, uninstalled: state.disabled, disabledByEnvironment: state.lockedByEnv,
    leftoverFiles: state.hasResidualFiles === true || state.cleanupIncomplete === true, issue: version.error ?? null };
}

async function resolveRoute(input: RouteInput): Promise<ImModelChoice> {
  if ('smartRoute' in input) {
    const config = await api().modelGroups.get();
    if (!config.routes.some(({ id }) => id === input.smartRoute)) missing('ROUTE_NOT_FOUND', '没有找到这条智能路由。');
    const preview = await previewModelGroup({ type: 'route', id: input.smartRoute });
    if (preview?.outcome !== 'routed') return unavailable('这条智能路由现在没有可用的模型。');
    const { route } = preview;
    const agentKind = route.agentKind === 'cc' ? 'claude-code' : route.agentKind;
    return { agentKind, model: route.model || (agentKind === 'acp' ? PLUGIN_ENGINE_DEFAULT_MODEL : ''), effort: route.effort ?? null,
      providerId: route.providerId, agentDeviceId: route.agentDeviceId ?? null, modelGroup: input.smartRoute };
  }
  const provider = (await api().maker.listProviders()).providers.find(({ id }) => id === input.providerId)
    ?? missing('PROVIDER_NOT_FOUND', '没有找到这个模型供应商。');
  const model = getModel(provider, input.model, input.agentKind);
  if (!provider.connected || provider.suspended || !model || !isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' }))
    return unavailable('这个供应商当前不能用这个引擎运行该模型。');
  const efforts: readonly string[] = model.efforts;
  if (input.effort !== undefined && !efforts.includes(input.effort))
    missing('INVALID_EFFORT', `这个模型支持的推理强度：${efforts.join('、') || '无'}。`);
  return { agentKind: input.agentKind, model: model.id, effort: input.effort ?? model.defaultEffort ?? efforts[0] ?? null,
    providerId: provider.id, agentDeviceId: null, modelGroup: null };
}

function chatRoute(choice: ImModelChoice): ImChatRoute {
  return { ...choice, effort: isImDefaultEffort(choice.effort) ? choice.effort : '' };
}

async function readImDefaults(channel?: Args<'im-defaults.read'>['channel']) {
  const { agentKind, agents, modelGroup, permissionMode, groupPermissionMode, isCustomized, automaticModel } = await api().maker.imDefaultSettingsGet(channel);
  return { channel: channel ?? 'all', agentKind, ...agents[agentKind], smartRoute: modelGroup ?? null, permissionMode, groupPermissionMode, isCustomized,
    automaticModel: automaticModel === true };
}

export async function findChat(channel: ImChatSettingsChannel, chatId: string, connectionId?: string) {
  const list = await api().maker.imChatSettingsList(channel, connectionId ? { connectionId } : {});
  const chat = list.chats.find(item => item.chatId === chatId) ?? missing('CHAT_NOT_FOUND', '没有找到这个群聊，请重新读取。');
  return { list, chat };
}

const chatView = <T extends { avatarUrl: string | null }>({ avatarUrl: _avatarUrl, ...chat }: T) => chat;

const connection = (status: string | { kind: string; code?: string }) => typeof status === 'string' ? { state: status }
  : { state: status.kind, ...(status.code ? { issue: status.code } : {}) };

async function readPersonalConnection(channel: PersonalBot) {
  switch (channel) {
    case 'feishu': {
      const state = await api().feishuBot.getState();
      return { ...connection(state.status), configured: Boolean(state.appId && state.hasSecret), onlineNotice: state.lifecycleAnnouncement, service: state.service };
    }
    case 'telegram': {
      const state = await api().telegramBot.getStatus();
      return { ...connection(state.status), configured: state.status.kind !== 'idle', botUsername: state.botUsername };
    }
    case 'discord': {
      const state = await api().discordBot.getStatus();
      return { ...connection(state.status), configured: state.status.kind !== 'idle', onlineNotice: state.lifecycleAnnouncement };
    }
    case 'dingtalk': {
      const state = await api().dingtalkBot.getState();
      return { ...connection(state.status), configured: state.hasSecret || state.status.kind !== 'idle' };
    }
    case 'wecom': {
      const state = await api().wecomBot.getStatus();
      return { ...connection(state.status), configured: Boolean(state.botId) || state.status.kind !== 'idle', onlineNotice: state.lifecycleAnnouncement };
    }
    case 'wechat': {
      const [state, settings] = await Promise.all([api().wechatBot.getState(), api().wechatBot.getChannelSettings()]);
      return { state: state.phase, configured: state.bound || state.phase !== 'disconnected', ...(state.errorCode ? { issue: state.errorCode } : {}), workingDirectory: settings.workingDir,
        syncDesktopReplies: settings.syncDesktopReplies ?? null, longTaskNotice: settings.longTaskProcessingNotice ?? null };
    }
  }
}

async function readPersonalBot(channel: PersonalBot) {
  const [status, settings] = await Promise.all([readPersonalConnection(channel), api().botImConnection.getPersonalChannel?.({ channel })]);
  return { channel, ...status, projectDir: settings?.projectDir ?? null, companionId: settings?.companionBotId ?? null, projects: settings?.projects ?? [] };
}

const PERSONAL_BOT_NAMES = { feishu: '飞书', telegram: 'Telegram', discord: 'Discord', dingtalk: '钉钉', wecom: '企业微信', wechat: '微信' } as const;
const PERSONAL_BOTS = Object.keys(PERSONAL_BOT_NAMES) as PersonalBot[];

async function requirePersonalBot(channel: PersonalBot) {
  const state = await readPersonalBot(channel);
  if (!state.configured) missing('BOT_NOT_CONFIGURED', `还没有连接${PERSONAL_BOT_NAMES[channel]}机器人；需要用户在设置里扫码或填写连接信息。`);
  return state;
}

async function connectPersonalBot(channel: Exclude<PersonalBot, 'wechat'>): Promise<string> {
  const sameAccount = pinAccount();
  sameAccount();
  if (channel === 'feishu') return (await api().feishuBot.reconnect()).verdict;
  sameAccount();
  if (channel === 'telegram') return (await api().telegramBot.setOnline({ online: true })).status.kind;
  sameAccount();
  if (channel === 'discord') return (await api().discordBot.reconnect()).status.kind;
  sameAccount();
  if (channel === 'dingtalk') return (await api().dingtalkBot.reconnect()).status.kind;
  sameAccount();
  return (await api().wecomBot.reconnect()).status.kind;
}

async function disconnectPersonalBot(channel: PersonalBot): Promise<void> {
  const sameAccount = pinAccount();
  sameAccount();
  if (channel === 'feishu') { await unbindFeishuBot(stillSameAccount()); return; }
  sameAccount();
  if (channel === 'telegram') { requireApplied((await api().telegramBot.disconnect()).status.kind !== 'error'); return; }
  sameAccount();
  if (channel === 'discord') { await api().discordBot.disconnect(); return; }
  sameAccount();
  if (channel === 'dingtalk') { await api().dingtalkBot.clear(); return; }
  sameAccount();
  if (channel === 'wecom') { await api().wecomBot.disconnect(); return; }
  sameAccount();
  await api().wechatBot.unbind();
}

export const officialView = async (): Promise<SlackHookView> => (await api().hookControl.get()).hook;

function bindingView(binding: ProviderBindingView) {
  return { bindingId: binding.bindingId, state: binding.state, account: binding.principalName, scope: binding.scopeName,
    organization: binding.tenantName ?? null, workingDevice: binding.workingDevice ?? null,
    waitingForUser: binding.state === 'pending' || binding.state === 'awaiting_confirmation' };
}

function providerView(view: ProviderHookView) {
  return { enabled: view.enabled, status: view.status, available: view.available, companionId: view.companionBotId ?? null,
    bindings: (view.bindings?.length ? view.bindings : view.binding ? [view.binding] : []).map(bindingView),
    applications: view.applications?.map(({ appId, botName, organization }) => ({ appId, botName, organization })) };
}

const providerOf = (hook: SlackHookView, provider: Exclude<HookProvider, 'slack'>): ProviderHookView =>
  hook[provider] ?? unavailable('这个官方机器人现在不可用。');

async function readOfficial(view?: SlackHookView) {
  const hook = view ?? await officialView();
  const [{ prefs }, { entries }] = await Promise.all([api().hookControl.getSharedProjectPrefs(), api().hookControl.getWorkspaceProviderSources()]);
  const project = (name: string, directory: string | null) => {
    const source = entries.find(entry => entry.channel === 'shared' && entry.workspace === name);
    const { model, effort, agentKind, permissionMode, worktreeMode } = prefs.prefs.find(entry => entry.workspace === name) ?? {};
    return { name, directory, model: model ?? null, effort: effort ?? null, agentKind: agentKind ?? null, permissionMode: permissionMode ?? null,
      worktreeMode: worktreeMode ?? null, providerId: source?.providerId ?? null, smartRoute: source?.modelGroup ?? null };
  };
  const neutral = (['telegram', 'feishu', 'discord', 'wecom', 'dingtalk', 'taptap', 'x'] as const).flatMap(provider =>
    hook[provider] ? [[provider, providerView(hook[provider])] as const] : []);
  return {
    onlineNotice: hook.lifecycleAnnouncement,
    defaultProject: neutral.length ? hook.feishu?.defaultWorkspace ?? hook.telegram?.defaultWorkspace ?? null : null,
    projects: [project(HOOK_CHAT_WORKSPACE_ALIAS, null), ...Object.entries(hook.workspaces).map(([name, directory]) => project(name, directory))],
    slack: { enabled: hook.enabled, status: hook.status, companionId: hook.companionBotId ?? null,
      teams: hook.bindings.map(({ teamId, teamName, slackUserName, displaced, communicationsEnabled }) =>
        ({ teamId, teamName, account: slackUserName, usedByAnotherDevice: displaced, receivesMessages: communicationsEnabled ?? null })),
      waitingForUser: hook.pendingBind?.state === 'pending' },
    ...Object.fromEntries(neutral),
  };
}

function confirmedBinding(view: ProviderHookView, bindingId?: string): ProviderBindingView {
  const confirmed = (view.bindings?.length ? view.bindings : view.binding ? [view.binding] : []).filter(row => row.state === 'confirmed');
  const found = bindingId ? confirmed.find(row => row.bindingId === bindingId) : confirmed[0];
  if (!found) return missing('BINDING_NOT_FOUND', '没有找到已关联的账号，请重新读取。');
  if (!bindingId && confirmed.length > 1) return missing('BINDING_AMBIGUOUS', '有多个关联，请填写 bindingId。');
  return found;
}

async function readTelegram(bindingId?: string) {
  if (bindingId) {
    confirmedBinding((await officialView()).telegram, bindingId);
    const [{ behavior }, { groups }] = await Promise.all([api().hookControl.getTelegramBehavior(bindingId), api().hookControl.listTelegramGroups(bindingId)]);
    return { emojiReactions: behavior.emojiReactions, replyQuoteDm: behavior.replyQuoteDm, replyQuoteGroup: behavior.replyQuoteGroup, groups };
  }
  await requirePersonalBot('telegram');
  const [behavior, { groups }, persona] = await Promise.all([api().telegramBot.getBehavior(), api().telegramBot.listGroups(), api().telegramBot.getPersona()]);
  return { ...behavior, groups, ...persona };
}

async function readDiscordChannels() {
  await requirePersonalBot('discord');
  const [listing, access] = await Promise.all([api().discordBot.listChannels(), api().discordBot.getChannelAccess()]);
  return {
    connection: connection(listing.status),
    servers: listing.guilds.map(guild => {
      const state = guildState(access, guild.id);
      return { guildId: guild.id, name: guild.name, allowed: state.enabled, allChannels: state.mode === 'all', members: state.allowMembers,
        channels: guild.channels.map(channel => ({ channelId: channel.id, name: channel.name, allowed: state.enabled
          && (state.mode === 'all' || state.selectedChannelIds.has(channel.id)),
        members: access.channels.some(row => row.guildId === guild.id && row.channelId === channel.id && row.allowMembers === true),
        canSend: channel.permissions.view && channel.permissions.send })) };
    }),
  };
}

async function readFeishuGroups(appId: string) {
  const hook = await officialView();
  const control = api().hookControl;
  if (!hook.feishu?.feishuGroupSettingsAvailable || !control.listFeishuGroups || !control.setFeishuGroupSettings)
    return unavailable('飞书官方机器人现在不支持群聊设置。');
  if (!hook.feishu.feishuGroupSettings?.[appId] && !hook.feishu.applications?.some(app => app.appId === appId))
    missing('APP_NOT_FOUND', '没有找到这个飞书应用，请重新读取。');
  const { groups } = await control.listFeishuGroups(appId);
  return { appId, settings: hook.feishu.feishuGroupSettings?.[appId] ?? DEFAULT_FEISHU_GROUP_SETTINGS, groups };
}

async function readWecomNotice() {
  const { configured, enabled } = await api().wecomGroupNotification.getState();
  return { configured, enabled };
}

async function requireWecomNotice(): Promise<void> {
  if (!(await readWecomNotice()).configured) missing('NOT_CONFIGURED', '还没有配置企业微信群通知；需要用户在设置里填写 Webhook。');
}

async function readPrivacy() {
  const [analytics, upload, status] = await Promise.all([api().getAnalyticsSettings(), api().getLogUploadSettings(), api().getStructuredDiagnosticsStatus()]);
  return {
    privacyPolicyAccepted: analytics.privacyConsentAccepted,
    usageStatistics: { enabled: analytics.analyticsEnabled, active: analytics.allowed, customized: analytics.analyticsEnabledCustomized },
    crashDiagnostics: { available: upload.targetConfigured, enabled: upload.crashAutoUploadEnabled, customized: upload.crashAutoUploadCustomized },
    sending: status && { pending: status.pendingCount, uploading: status.uploading, lastSentAt: status.lastUploadedAt, lastError: status.lastError },
  };
}

async function requirePrivacyConsent(): Promise<void> {
  if (!(await api().getAnalyticsSettings()).privacyConsentAccepted) missing('CONSENT_REQUIRED', '需要用户先自己同意《隐私政策》。');
}

export const extensionsHandlers: AppActionHandlers<typeof extensionsActions> = {
  'plugins.read': async ({ id, workingDir }) => {
    const plugins = id ? [findPlugin(id)] : api().ghosts.listSync().ghosts;
    const disabled = workingDir ? (await api().ghosts.workdirPrefs(workingDir)).disabled : undefined;
    return { plugins: await Promise.all(plugins.map(readPlugin)), ...(disabled ? { disabledInProject: disabled } : {}) };
  },
  'plugins.set-enabled': async ({ id, enabled, workingDir }) => {
    const sameAccount = pinAccount();
    const ghost = findPlugin(id);
    const instance = installedGhostStoragePart(ghost);
    if (enabled && (ghost.approval.state !== 'approved' || ghost.retirement))
      missing('APPROVAL_REQUIRED', '这个插件需要用户先在「插件」里打开它并确认权限。');
    if (workingDir) {
      sameAccount();
      const { disabled } = await api().ghosts.setWorkdirDisabled(workingDir, instance, !enabled);
      requireApplied(disabled.includes(instance) !== enabled);
      sameAccount();
      return { ...await readPlugin(findPlugin(id)), disabledInProject: !enabled };
    }
    sameAccount();
    await api().ghosts.setEnabled(instance, enabled);
    const next = findPlugin(id);
    requireApplied(next.enabled === enabled);
    sameAccount();
    return readPlugin(next);
  },
  'plugins.update-display': async ({ id, sidebarVisible, fileOpener }) => {
    const sameAccount = pinAccount();
    const ghost = findPlugin(id);
    const instance = installedGhostStoragePart(ghost);
    if (sidebarVisible !== undefined && !ghost.manifest.mainView) unavailable('这个插件没有可以显示在侧栏的页面。');
    sameAccount();
    if (fileOpener !== undefined && !(await api().ghosts.fileOpener(instance)).declared) unavailable('这个插件不能用来打开文件。');
    sameAccount();
    if (sidebarVisible !== undefined) requireApplied(await writeMainViewSidebarVisible(currentMainViewVisibilityOwner(), instance, sidebarVisible));
    sameAccount();
    if (fileOpener !== undefined) requireApplied((await api().ghosts.setFileOpener(instance, fileOpener)).enabled === fileOpener);
    sameAccount();
    return readPlugin(findPlugin(id));
  },
  'plugins.reset-placement': async ({ id }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await resetPluginPlacementAndReturn(findPlugin(id));
    sameAccount();
    return readPlugin(findPlugin(id));
  },
  'plugins.request-approval': async ({ id, capability }) => {
    const sameAccount = pinAccount();
    const ghost = findPlugin(id);
    const instance = installedGhostStoragePart(ghost);
    if (!ghost.enabled) missing('PLUGIN_DISABLED', '请先启用这个插件。');
    sameAccount();
    const { granted } = capability === 'ui' ? await api().ghosts.requestUiApproval(instance)
      : capability === 'tasks' ? await api().ghosts.requestTaskApproval(instance)
        : await api().ghosts.requestTaskApproval(instance, capability);
    sameAccount();
    return { approvedByUser: granted, plugin: await readPlugin(findPlugin(id)) };
  },
  'plugin-markets.read': async () => (await api().pluginMarket.listSources()).map(marketView),
  'plugin-markets.add': async ({ source, ref, sparsePaths }) => {
    const sameAccount = pinAccount();
    if (looksLikeLocalPath(source)) missing('LOCAL_FOLDER', '本机文件夹需要用户自己挑选，请用 plugin-markets.choose-folder。');
    rejectEmbeddedCredentials(source);
    sameAccount();
    if (!(await api().pluginMarket.gitPreflight()).ok) unavailable('这台电脑没有可用的 Git，不能添加插件市场。');
    sameAccount();
    return marketView(await api().pluginMarket.addSource({ source, ...(ref ? { ref } : {}), ...(sparsePaths?.length ? { sparsePaths } : {}) }));
  },
  'plugin-markets.choose-folder': async () => {
    const sameAccount = pinAccount();
    sameAccount();
    const result = await api().pluginMarket.pickLocalSource();
    sameAccount();
    return result.canceled ? { cancelledByUser: true } : marketView(result.summary);
  },
  'plugin-markets.refresh': async ({ name }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await findMarket(name);
    sameAccount();
    const source = await api().pluginMarket.refreshSource(name);
    sameAccount();
    return marketView(source);
  },
  'plugin-markets.remove': async ({ name }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await findMarket(name);
    sameAccount();
    await api().pluginMarket.removeSource(name);
    sameAccount();
    return (await api().pluginMarket.listSources()).map(marketView);
  },

  'skills.read': async ({ query, projectDir: project }) => {
    const term = query?.toLowerCase();
    return (await refreshSkills()).filter(skill => skill.kind === 'skill' && (!project || sameDir(skill.projectRoot, project))
      && (!term || `${skill.name}\n${skill.description ?? ''}`.toLowerCase().includes(term))).map(skillView);
  },
  'skills.set-enabled': async ({ id, enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const skill = await findSkill(id);
    if (skill.managedByPlugin) unavailable('这个技能由插件提供，请改为启用或停用那个插件。');
    sameAccount();
    const next = (await setLocalSkillEnabled(skill, enabled)).find(item => item.id === id);
    requireApplied(next !== undefined && (next.cindyEnabled !== false) === enabled);
    sameAccount();
    return next && skillView(next);
  },
  'skills.install': async ({ name, version, catalogScope, projectDir: project, overwrite }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const result = await api().skillhub.install({ name, version, catalogScope,
      ...(project ? { installPath: joinSkillInstallPath(project, name) } : {}), ...(overwrite ? { force: true } : {}) });
    if (!result.success) {
      if (result.errorCode === 'CONFLICT_USER_OWNED')
        missing(result.errorCode, '这个位置已有用户自己的同名技能；得到用户同意后再用 overwrite: true 覆盖。');
      sameAccount();
      return missing(result.errorCode ?? 'INSTALL_FAILED', result.message ?? '技能没有安装成功。');
    }
    sameAccount();
    const installed = (await refreshSkills()).find(skill => skill.absolutePath === result.absolutePath);
    sameAccount();
    return installed ? skillView(installed) : { name: result.name, version: result.version, path: result.absolutePath };
  },
  'skills.update': async ({ id }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const skill = await findSkill(id);
    const entry = skill.registryEntry;
    if (!entry) return unavailable('这个技能不是从技能市场安装的，不能更新。');
    const name = skill.registrySkillName ?? skill.name;
    sameAccount();
    const info = await refreshInfo(name, entry.catalogScope) ?? missing('SKILL_NOT_IN_MARKET', '技能市场里没有找到这个技能。');
    if (semverCompare(info.latestVersion, entry.version) <= 0) return { ...skillView(skill), alreadyLatest: true };
    sameAccount();
    const result = await installLocalSkillUpdate(skill.absolutePath,
      { name, latestVersion: info.latestVersion, catalogScope: entry.catalogScope }, stillSameAccount());
    if (!result.success) return missing(result.errorCode ?? 'UPDATE_FAILED', result.message ?? '技能没有更新成功。');
    sameAccount();
    return skillView(await findSkill(id));
  },
  'skills.delete': async ({ id, name }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const skill = await findSkill(id);
    if (skill.name !== name) missing('NAME_MISMATCH', '名字与实际不符，请重新读取后再试。');
    if (!skill.canUninstall) unavailable('这个技能由 Cindy 或插件提供，不能卸载。');
    sameAccount();
    const outcome = await uninstallLocalSkill(skill);
    if (outcome === 'cancelled') missing('CANCELLED_BY_USER', '用户取消了卸载。');
    if (outcome === 'failed') missing('UNINSTALL_FAILED', '技能没有卸载成功。');
    sameAccount();
    return { deleted: true, ...(outcome === 'cleanup-pending' ? { cleanupPending: true } : {}) };
  },

  'mcp.read': readMcp,
  'mcp.edit': async ({ id }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await findMcp(id);
    sameAccount();
    if (!await requestMcpServerEdit(id)) missing('EDITOR_NOT_OPENED', '没有打开编辑窗口；可能已有一个正在编辑的窗口。');
    return { waitingForUser: true };
  },
  'mcp.refresh': async () => { await api().maker.refreshCustomMcpCodex(); return readMcp(); },
  'mcp.disconnect': async ({ id }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const server = await findMcp(id);
    if (!server.oauthState || server.oauthState === 'available') unavailable('这个外部工具没有登录账号。');
    sameAccount();
    await disconnectCustomMcpServer(id);
    sameAccount();
    requireApplied((await findMcp(id)).oauthState !== 'connected');
    sameAccount();
    return readMcp();
  },
  'mcp.delete': async ({ id }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await findMcp(id);
    sameAccount();
    await deleteCustomMcpServer(id);
    sameAccount();
    return readMcp();
  },
  'mcp.choose-duplicate': async ({ id, choice }) => {
    const sameAccount = pinAccount();
    sameAccount();
    if (!(await api().maker.listMcpDuplicates()).connections.some(item => item.id === id))
      missing('DUPLICATE_NOT_FOUND', '没有找到这组重复的外部工具，请重新读取。');
    sameAccount();
    await api().maker.chooseMcpDuplicate({ id, choice });
    sameAccount();
    return readMcp();
  },

  'builtin-tools.read': async ({ workingDir }) => readBuiltinTools(projectDir(workingDir)),
  'builtin-tools.update': async ({ id, enabled, workingDir }) => {
    const sameAccount = pinAccount();
    const dir = projectDir(workingDir);
    sameAccount();
    const tool = (await api().maker.plugins.list(dir, true)).find(item => item.id === id)
      ?? missing('TOOL_NOT_FOUND', '没有找到这个内置工具，请重新读取。');
    if (tool.essential) unavailable('这个工具是 Cindy 运行所必需的，不能修改。');
    const turnsOn = enabled ?? tool.productDefaultEnabled;
    sameAccount();
    if (id === 'computer' && turnsOn) await requireComputerReady();
    sameAccount();
    const result = id === 'android' && enabled !== null && !dir ? await setAndroidAutomationEnabled(enabled)
      : await saveBuiltinToolSwitch(id, enabled, dir);
    sameAccount();
    if (id === 'android' && enabled && dir) await api().maker.android.prepareAdb();
    announceBuiltinToolSwitch();
    sameAccount();
    const tools = await readBuiltinTools(dir);
    const next = tools.find(item => item.id === id);
    if (enabled !== null) requireApplied(next?.enabled === enabled);
    sameAccount();
    return { ...next, ...(result.codexMcpRefreshed === false ? { codexAppliesAfterRestart: true } : {}) };
  },
  'computer-control.read': async () => readComputer(),
  'browser-control.read': readBrowser,
  'browser-control.update': async ({ target, useMyLogin }) => {
    const sameAccount = pinAccount();
    const browser = api().browserBackend;
    sameAccount();
    const current = await browser.getState();
    const nextTarget = target === undefined ? current.active : target ?? current.systemDefault;
    if (useMyLogin !== undefined && nextTarget !== 'external') unavailable('只有使用独立浏览器时才能设置用户的登录态。');
    sameAccount();
    if (useMyLogin && (await browser.probeSourceRead()).readable === false)
      missing('PERMISSION_REQUIRED', '无法读取浏览器资料；需要用户先在系统设置里允许 Cindy 完全磁盘访问。');
    sameAccount();
    if (target === null) await browser.reset();
    else if (target !== undefined) await browser.setKind(target);
    sameAccount();
    if (useMyLogin !== undefined) requireApplied((await browser.setUseRealProfile(useMyLogin)).enabled === useMyLogin);
    sameAccount();
    return readBrowser();
  },
  'browser-control.recover': async () => {
    const { ok, health } = await api().browserBackend.recover();
    if (!ok) missing('RECOVERY_FAILED', `浏览器没有恢复连接${health.reason ? `：${health.reason}` : ''}。`);
    return readBrowser();
  },
  'android-control.read': readAndroid,
  'android-control.update': async ({ defaultDevice, adbPath }) => {
    const android = api().maker.android;
    const previous = (await android.getConfig()).value.adbPathOverride;
    const savePath = async (path: string | null) =>
      saveAndroidAdbPath(path, (await api().maker.plugins.getState('android')).effectiveEnabled);
    if (adbPath !== undefined) await savePath(adbPath);
    if (defaultDevice && !(await android.status()).devices.some(device => device.device_serial === defaultDevice)) {
      if (adbPath !== undefined) await savePath(previous);
      missing('DEVICE_NOT_FOUND', '没有找到这台 Android 设备，请确认已连接。没有做任何修改。');
    }
    if (defaultDevice !== undefined) await android.setDefaultDevice(defaultDevice);
    return readAndroid();
  },

  'pi-extensions.read': async () => (await listPi()).map(piView),
  'pi-extensions.install': async ({ source }) => {
    const sameAccount = pinAccount();
    if (isRelativeLocalPiPackageSource(source)) missing('ABSOLUTE_PATH_REQUIRED', '本机扩展请使用绝对路径。');
    rejectEmbeddedCredentials(source);
    sameAccount();
    await listPi();
    sameAccount();
    return mutatePi({ action: 'install', source });
  },
  'pi-extensions.update': async input => mutateInstalledPi('update', input),
  'pi-extensions.set-enabled': async input => mutateInstalledPi('set-enabled', input),
  'pi-extensions.remove': async input => mutateInstalledPi('remove', input),

  'engines.read': async () => Promise.all([readEngine('claude-code'), readEngine('codex')]),
  'engines.install': async ({ kind }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const state = await managedCli()(kind, 'get');
    if (state.lockedByEnv) unavailable('这个引擎被环境变量禁用了，不能在 Cindy 里安装。');
    sameAccount();
    requireApplied(!(await managedCli()(kind, 'install')).disabled);
    sameAccount();
    return readEngine(kind);
  },
  'engines.update': async ({ kind }) => {
    const sameAccount = pinAccount();
    managedCli();
    sameAccount();
    const latest = await api().maker.agent.getBinaryVersion(kind, { checkLatest: true });
    if (latest.error === 'engine_disabled') unavailable('这个引擎已卸载，请先安装。');
    if (latest.latestCheckFailed) missing('UPDATE_CHECK_FAILED', '暂时无法检查新版本，请稍后重试。');
    sameAccount();
    if (!latest.updateAvailable || !latest.latestVersion) return { ...await readEngine(kind), alreadyLatest: true };
    sameAccount();
    if ((await api().prepareHarnessUpdate(kind, latest.latestVersion)).applied === true) return readEngine(kind);
    sameAccount();
    await api().relaunchForHarnessUpdate(kind, latest.latestVersion);
    return { restarting: true, targetVersion: latest.latestVersion };
  },
  'engines.uninstall': async ({ kind }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const result = await managedCli()(kind, 'uninstall');
    requireApplied(result.disabled);
    sameAccount();
    return { ...await readEngine(kind), leftoverFiles: result.cleanupIncomplete === true || result.hasResidualFiles === true };
  },

  'im-defaults.read': async ({ channel }) => readImDefaults(channel),
  'im-defaults.update': async ({ channel, route, permissionMode, groupPermissionMode }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const current = await api().maker.imDefaultSettingsGet(channel);
    sameAccount();
    const choice = route && await resolveRoute(route);
    if (channel === 'wechat' && (isWechatUnsupportedPermissionMode(permissionMode) || isWechatUnsupportedPermissionMode(groupPermissionMode)))
      unavailable('微信不支持这一档权限。');
    const agentKind = choice?.agentKind ?? current.agentKind;
    if (channel && (agentKind === 'pi' || agentKind === 'acp') && channelEnforcesTurnPolicyForMode(channel, permissionMode ?? current.permissionMode))
      unavailable('微信在这一档权限下不能使用这个引擎。');
    const patch: ImDefaultSettingsPatch = { ...(choice ? imDefaultsPatchFor(choice) : {}),
      ...(permissionMode ? { permissionMode } : {}), ...(groupPermissionMode ? { groupPermissionMode } : {}) };
    sameAccount();
    await api().maker.imDefaultSettingsSet(patch, channel);
    sameAccount();
    return readImDefaults(channel);
  },
  'im-defaults.reset': async ({ channel }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await api().maker.imDefaultSettingsReset(channel);
    sameAccount();
    return readImDefaults(channel);
  },
  'im-models.change-all': async ({ route }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const choice = await resolveRoute(route);
    sameAccount();
    const bots: ImBotTarget[] = (await Promise.all(PERSONAL_BOTS.map(async channel =>
      (await readPersonalConnection(channel)).configured ? [{ channel, name: PERSONAL_BOT_NAMES[channel] }] : []))).flat();
    sameAccount();
    const result = await changeAllImModels(api(), choice, bots, { defaults: '共用默认', chat: '对话', tasks: '已有任务' }, sameAccount);
    sameAccount();
    if (result.failed.length > 0) missing('PARTLY_APPLIED', `这些没有更换成功：${result.failed.join('、')}。其余已更换。`);
    return { existingTasks: result.tasks, notSupportedBy: result.unsupported };
  },
  'im-tasks.read': async () => (await api().maker.imExistingTasksList()).tasks,
  'im-tasks.follow-default': async ({ sessionIds }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const known = new Set((await api().maker.imExistingTasksList()).tasks.map(task => task.sessionId));
    if (!sessionIds.every(id => known.has(id))) missing('TASK_NOT_FOUND', '有任务不存在，请重新读取。');
    sameAccount();
    return api().maker.imExistingTasksFollowDefault(sessionIds);
  },

  'im-chats.read': async ({ channel, connectionId, refresh }) => {
    const list = await api().maker.imChatSettingsList(channel, { ...(refresh ? { refresh } : {}), ...(connectionId ? { connectionId } : {}) });
    return { ...list, chats: list.chats.map(chatView) };
  },
  'im-chats.update': async ({ channel, chatId, connectionId, route, ...rest }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { list, chat } = await findChat(channel, chatId, connectionId);
    if (rest.projectToken && !list.projects.some(project => project.token === rest.projectToken))
      missing('PROJECT_NOT_FOUND', '没有找到这个项目，请重新读取。');
    sameAccount();
    const patch = { ...rest, ...(route === undefined ? {} : { route: route && chatRoute(await resolveRoute(route)) }) };
    sameAccount();
    return chatView(await api().maker.imChatSettingsSet(channel, chatId, patch, chat.name, connectionId));
  },
  'im-chats.resume-members': async ({ channel, chatId, connectionId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { chat } = await findChat(channel, chatId, connectionId);
    if (!chat.membersPaused) unavailable('这个群没有暂停群成员使用。');
    sameAccount();
    const next = await api().maker.imChatSettingsResumeMembers(channel, chatId, chat.name, connectionId);
    requireApplied(!next.membersPaused);
    sameAccount();
    return chatView(next);
  },

  'personal-bots.read': async () => Promise.all(PERSONAL_BOTS.map(async channel => {
    try { return await readPersonalBot(channel); } catch { return { channel, state: 'unreadable' }; }
  })),
  'personal-bots.connect': async ({ channel }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await requirePersonalBot(channel);
    sameAccount();
    const state = await connectPersonalBot(channel);
    if (state === 'conflict') missing('USED_ELSEWHERE', '另一台设备正在使用这个机器人。');
    if (state !== 'connected' && state !== 'connecting') missing('CONNECT_FAILED', '机器人没有连接成功，请检查网络或让用户重新填写连接信息。');
    sameAccount();
    return { ...await readPersonalBot(channel), ...(state === 'connecting' ? { stillConnecting: true } : {}) };
  },
  'personal-bots.go-offline': async () => {
    const sameAccount = pinAccount();
    sameAccount();
    await requirePersonalBot('telegram');
    sameAccount();
    requireApplied((await api().telegramBot.setOnline({ online: false })).status.kind === 'offline');
    sameAccount();
    return readPersonalBot('telegram');
  },
  'personal-bots.disconnect': async ({ channel }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await requirePersonalBot(channel);
    sameAccount();
    await disconnectPersonalBot(channel);
    sameAccount();
    const next = await readPersonalBot(channel);
    requireApplied(!next.configured);
    return next;
  },
  'personal-bots.update': async ({ channel, projectDir: project, companionId, onlineNotice, syncDesktopReplies, longTaskNotice, resetWorkingDirectory }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const current = await requirePersonalBot(channel);
    const im = api().botImConnection;
    const wechat = api().wechatBot;
    const wechatOnly = syncDesktopReplies !== undefined || longTaskNotice !== undefined || resetWorkingDirectory === true;
    if (wechatOnly && channel !== 'wechat') unavailable('这项设置只适用于微信。');
    if (companionId !== undefined && channel === 'wechat') unavailable('微信由哪个伙伴回复，请用 manage_teammate_channels 修改。');
    if (onlineNotice !== undefined && channel !== 'feishu' && channel !== 'discord' && channel !== 'wecom') unavailable('这个机器人不支持上下线提示。');
    if (project && !current.projects.some(item => item.dir === project)) missing('PROJECT_NOT_FOUND', '没有找到这个项目，请重新读取。');
    if (project !== undefined) {
      sameAccount();
      const state = await im.setPersonalChannelProject?.({ channel, projectDir: project }) ?? unavailable();
      requireApplied(state.projectDir === project);
    }
    if (companionId !== undefined && channel !== 'wechat') {
      sameAccount();
      const state = await im.setPersonalReplyTarget?.({ channel, companionBotId: companionId }) ?? unavailable();
      requireApplied(state.companionBotId === companionId);
    }
    if (onlineNotice !== undefined) {
      sameAccount();
      if (channel === 'feishu') await api().feishuBot.setLifecycleAnnouncement(onlineNotice);
      else if (channel === 'discord') requireApplied((await api().discordBot.setLifecycleAnnouncement(onlineNotice)).lifecycleAnnouncement === onlineNotice);
      else await (api().wecomBot.setLifecycleAnnouncement?.(onlineNotice) ?? unavailable());
    }
    sameAccount();
    if (resetWorkingDirectory) await wechat.resetWorkingDirectory();
    if (syncDesktopReplies !== undefined) {
      sameAccount();
      const state = await wechat.setSyncDesktopReplies?.(syncDesktopReplies) ?? unavailable();
      requireApplied((state.syncDesktopReplies ?? false) === syncDesktopReplies);
    }
    if (longTaskNotice !== undefined) {
      sameAccount();
      const state = await wechat.setLongTaskProcessingNotice?.(longTaskNotice) ?? unavailable();
      if (state.longTaskProcessingNotice === undefined) unavailable();
      requireApplied(state.longTaskProcessingNotice === longTaskNotice);
    }
    sameAccount();
    return readPersonalBot(channel);
  },
  'telegram-bot.read': async ({ bindingId }) => readTelegram(bindingId),
  'telegram-bot.update': async ({ bindingId, group, botName, soul, ...behavior }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const current = await readTelegram(bindingId);
    if (bindingId && (botName !== undefined || soul !== undefined)) unavailable('官方机器人的名字和人设不能修改。');
    if (group && !current.groups.some(item => item.chatId === group.chatId)) missing('CHAT_NOT_FOUND', '没有找到这个群聊，请重新读取。');
    sameAccount();
    if (Object.values(behavior).some(value => value !== undefined))
      await (bindingId ? api().hookControl.setTelegramBehavior(bindingId, behavior) : api().telegramBot.setBehavior(behavior));
    sameAccount();
    if (group) await (bindingId ? api().hookControl.setTelegramGroupActivation(bindingId, group.chatId, group.activation)
      : api().telegramBot.setGroupActivation({ chatId: group.chatId, mode: group.activation }));
    let profileSynced: boolean | undefined;
    if ((botName !== undefined || soul !== undefined) && 'soul' in current) {
      sameAccount();
      const result = await api().telegramBot.setPersona({ botName: botName ?? current.botName, soul: soul ?? current.soul,
        ...(botName === undefined ? {} : { syncProfile: true }) });
      if (botName !== undefined) profileSynced = result.profileSynced === true;
    }
    sameAccount();
    return { ...await readTelegram(bindingId), ...(profileSynced === undefined ? {} : { publicProfileUpdated: profileSynced }) };
  },
  'discord-bot.read-channels': readDiscordChannels,
  'discord-bot.update-access': async ({ guildId, channelId, allowed, members, allChannels }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { servers } = await readDiscordChannels();
    const server = servers.find(item => item.guildId === guildId) ?? missing('SERVER_NOT_FOUND', '没有找到这个 Discord 服务器，请重新读取。');
    sameAccount();
    let access = await api().discordBot.getChannelAccess();
    if (channelId) {
      if (!server.channels.some(item => item.channelId === channelId)) missing('CHANNEL_NOT_FOUND', '没有找到这个频道，请重新读取。');
      if (allChannels !== undefined) unavailable('allChannels 只能用于整个服务器。');
      const state = guildState(access, guildId);
      if (state.enabled && state.mode === 'all') missing('ALL_CHANNELS_ALLOWED', '这个服务器已开放全部频道；请先用 allChannels: false 改为只开放选中的频道。');
      if (!state.enabled && access.guilds?.some(item => item.guildId === guildId)) missing('SERVER_DISABLED', '这个服务器现在是关闭的；请先开放服务器。');
      sameAccount();
      if (allowed !== undefined && allowed !== state.selectedChannelIds.has(channelId)) access = setChannelSelected(access, guildId, channelId, allowed);
      sameAccount();
      if (members !== undefined) access = setChannelMembersAllowed(access, guildId, channelId, members);
    } else {
      sameAccount();
      if (allowed !== undefined) access = setGuildEnabled(access, guildId, allowed);
      sameAccount();
      if (allChannels !== undefined) access = setGuildMode(access, guildId, allChannels ? 'all' : 'selected');
      sameAccount();
      if (members !== undefined) access = setGuildMembersAllowed(access, guildId, members);
    }
    sameAccount();
    await api().discordBot.setChannelAccess(access);
    sameAccount();
    const next = (await readDiscordChannels()).servers.find(item => item.guildId === guildId);
    const applied = channelId ? next?.channels.find(item => item.channelId === channelId) : next;
    requireApplied(applied !== undefined && (allowed === undefined || applied.allowed === allowed) && (members === undefined || applied.members === members)
      && (allChannels === undefined || next?.allChannels === allChannels));
    return next;
  },
  'wecom-notice.read': readWecomNotice,
  'wecom-notice.set-enabled': async ({ enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await requireWecomNotice();
    sameAccount();
    requireApplied((await api().wecomGroupNotification.setEnabled(enabled)).enabled === enabled);
    sameAccount();
    return readWecomNotice();
  },
  'wecom-notice.test': async ({ message }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await requireWecomNotice();
    sameAccount();
    await api().wecomGroupNotification.test(message);
    return { sent: true };
  },
  'wecom-notice.clear': async () => {
    const sameAccount = pinAccount();
    sameAccount();
    await requireWecomNotice();
    sameAccount();
    await api().wecomGroupNotification.clear();
    sameAccount();
    return readWecomNotice();
  },

  'official-bots.read': async () => readOfficial(),
  'official-bots.set-enabled': async ({ provider, enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    if (enabled && provider !== 'slack' && !providerOf(await officialView(), provider).available) unavailable('这个官方机器人现在不可用。');
    sameAccount();
    const { hook } = provider === 'slack' ? await api().hookControl.setEnabled(enabled) : await api().hookControl.setProviderEnabled(provider, enabled);
    requireApplied((provider === 'slack' ? hook.enabled : providerOf(hook, provider).enabled) === enabled);
    const linked = provider === 'slack' ? hook.bindings.some(team => !team.displaced) || hook.binding?.state === 'confirmed'
      : [providerOf(hook, provider).binding, ...(providerOf(hook, provider).bindings ?? [])].some(row => row?.state === 'confirmed');
    sameAccount();
    return { ...await readOfficial(hook), ...(enabled && !linked ? { waitingForUser: true, next: '需要用户在设置里完成授权或关联。' } : {}) };
  },
  'official-bots.update': async ({ defaultProject, onlineNotice }) => {
    const sameAccount = pinAccount();
    sameAccount();
    let hook = await officialView();
    const alias = defaultProject === HOOK_CHAT_WORKSPACE_ALIAS ? null : defaultProject;
    if (alias && !Object.hasOwn(hook.workspaces, alias)) missing('PROJECT_NOT_FOUND', '没有找到这个项目，请重新读取。');
    if (alias !== undefined) {
      sameAccount();
      hook = (await api().hookControl.setProviderDefaultWorkspace('feishu', alias)).hook;
      requireApplied((hook.feishu.defaultWorkspace ?? null) === alias);
    }
    if (onlineNotice !== undefined) {
      sameAccount();
      hook = (await api().hookControl.setLifecycleAnnouncement(onlineNotice)).hook;
      requireApplied(hook.lifecycleAnnouncement === onlineNotice);
    }
    sameAccount();
    return readOfficial(hook);
  },
  'official-bots.set-companion': async ({ provider, companionId }) => {
    const sameAccount = pinAccount();
    const companionOf = (hook: SlackHookView) => (provider === 'slack' ? hook.companionBotId : providerOf(hook, provider).companionBotId) ?? null;
    const set = api().hookControl.setProviderCompanion ?? unavailable();
    sameAccount();
    const expected = companionOf(await officialView());
    sameAccount();
    const { hook } = await set(provider, companionId, expected);
    requireApplied(companionOf(hook) === companionId);
    sameAccount();
    return readOfficial(hook);
  },
  'official-bots.update-project': async ({ project, route, permissionMode, worktreeMode }) => {
    const sameAccount = pinAccount();
    const chat = project === HOOK_CHAT_WORKSPACE_ALIAS;
    sameAccount();
    if (!chat && !Object.hasOwn((await officialView()).workspaces, project)) missing('PROJECT_NOT_FOUND', '没有找到这个项目，请重新读取。');
    if (chat && worktreeMode !== undefined) unavailable('对话不使用 Git worktree。');
    sameAccount();
    if (route) await saveImProjectModel(api(), project, await resolveRoute(route), sameAccount);
    sameAccount();
    if (permissionMode !== undefined || worktreeMode !== undefined)
      await api().hookControl.setSharedProjectPrefs(project, { ...(permissionMode ? { permissionMode } : {}),
        ...(worktreeMode ? { worktreeMode: worktreeMode === 'direct' ? 'direct' : null } : {}) });
    sameAccount();
    return (await readOfficial()).projects.find(item => item.name === project);
  },
  'official-bots.slack-receive': async ({ teamId, enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const current = await officialView();
    if (!current.serverSlackCommunications) unavailable('当前 Slack 连接不支持这项设置。');
    if (!current.bindings.some(team => team.teamId === teamId)) missing('TEAM_NOT_FOUND', '没有找到这个 Slack 工作区，请重新读取。');
    if (current.status !== 'connected') missing('NOT_CONNECTED', 'Slack 还没有连接好，请稍后重试。');
    sameAccount();
    const { hook } = await api().hookControl.setSlackCommunications(teamId, enabled);
    const applied = hook.bindings.find(team => team.teamId === teamId)?.communicationsEnabled === enabled;
    if (!applied && hook.pendingBind?.state !== 'pending') requireApplied(false);
    sameAccount();
    return { ...await readOfficial(hook), ...(applied ? {} : { waitingForUser: true }) };
  },
  'official-bots.use-this-device': async ({ bindingId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const binding = confirmedBinding((await officialView()).feishu, bindingId);
    sameAccount();
    const { hook } = bindingId ? await api().hookControl.providerBindSelect('feishu', bindingId) : await api().hookControl.providerBindSelect('feishu');
    sameAccount();
    const device = confirmedBinding(hook.feishu, binding.bindingId ?? undefined).workingDevice;
    sameAccount();
    return { ...await readOfficial(hook), ...(device?.isCurrent ? {} : { stillSwitching: true }) };
  },
  'official-bots.disconnect': async ({ provider, bindingId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const current = await officialView();
    if (provider === 'slack') {
      if (!bindingId && current.bindings.length > 1) missing('BINDING_AMBIGUOUS', '有多个 Slack 工作区，请填写 teamId。');
      const team = bindingId ? current.bindings.find(item => item.teamId === bindingId) : current.bindings[0];
      if (!team) return missing('TEAM_NOT_FOUND', '没有找到这个 Slack 工作区，请重新读取。');
      sameAccount();
      const { hook } = await api().hookControl.revokeTeam(team.teamId);
      sameAccount();
      return { ...await readOfficial(hook), ...(hook.bindings.some(item => item.teamId === team.teamId) ? { stillDisconnecting: true } : {}) };
    }
    sameAccount();
    const binding = confirmedBinding(providerOf(current, provider), bindingId);
    sameAccount();
    const { hook } = bindingId ? await api().hookControl.providerBindRevoke(provider, bindingId) : await api().hookControl.providerBindRevoke(provider);
    const view = providerOf(hook, provider);
    const remains = [view.binding, ...(view.bindings ?? [])].some(row => row?.state === 'confirmed' && row.bindingId === binding.bindingId);
    sameAccount();
    return { ...await readOfficial(hook), ...(remains ? { stillDisconnecting: true } : {}) };
  },
  'feishu-groups.read': async ({ appId }) => readFeishuGroups(appId),
  'feishu-groups.update': async ({ appId, requireMention, alwaysUseThread, group }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { settings, groups } = await readFeishuGroups(appId);
    if (group && !groups.some(item => item.chatId === group.chatId)) missing('CHAT_NOT_FOUND', '没有找到这个群聊，请重新读取。');
    const overrides = { ...settings.overrides };
    if (group?.replyIn) overrides[group.chatId] = group.replyIn;
    else if (group) delete overrides[group.chatId];
    const save = api().hookControl.setFeishuGroupSettings ?? unavailable();
    sameAccount();
    await save(appId, { requireMention: requireMention ?? settings.requireMention, alwaysUseThread: alwaysUseThread ?? settings.alwaysUseThread, overrides });
    sameAccount();
    return readFeishuGroups(appId);
  },

  'privacy.read': readPrivacy,
  'privacy.set-usage-statistics': async ({ enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    if (enabled) await requirePrivacyConsent();
    sameAccount();
    if (enabled === null) await api().resetAnalyticsEnabled();
    else requireApplied((await api().setAnalyticsEnabled(enabled)).analyticsEnabled === enabled);
    sameAccount();
    return readPrivacy();
  },
  'privacy.set-crash-diagnostics': async ({ enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    if (enabled) await requirePrivacyConsent();
    sameAccount();
    if (enabled !== false && !(await api().getLogUploadSettings()).targetConfigured) unavailable('当前版本没有配置日志上传。');
    sameAccount();
    if (enabled === null) await api().resetLogUploadCrashAuto();
    else requireApplied((await api().setLogUploadCrashAuto(enabled)).crashAutoUploadEnabled === enabled);
    sameAccount();
    return readPrivacy();
  },
  'privacy.send-snapshot': async () => {
    const sameAccount = pinAccount();
    sameAccount();
    const current = await readPrivacy();
    if (!current.crashDiagnostics.available) unavailable('当前版本没有配置日志上传。');
    sameAccount();
    const receipt = await api().sendStructuredDiagnosticsSnapshot();
    if (receipt.state === 'unavailable') return unavailable('暂时无法发送诊断状态。');
    return receipt.state === 'sent' ? { sent: true, batchId: receipt.batchId } : { queued: true };
  },
};
