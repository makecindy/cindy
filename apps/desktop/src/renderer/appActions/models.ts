import {
  effectiveSourceIdForModel, isOrganizationManagedProvider, remoteProviderDisableKey, type ProviderView,
} from '@cindy/model-providers';
import { CONNECTION_BRAND_OPTIONS, isProviderConnectionIcon } from '@cindy/model-providers/branding';
import type { ProviderShareInvitation, ProviderShareReceived } from '@cindy/device-link';
import type { MobileCodexRateLimitsResult } from '@cindy/maker-shared/device-link-contract';
import { summarizeCodexRateLimitReset } from '@cindy/maker-shared/session-controls';
import type { AppActionHandlers } from '../../shared/appActions/define';
import type { modelsActions } from '../../shared/appActions/models';
import { validLlamaCppFile, validLlamaCppRepo, type LlamaCppSnapshot } from '../../shared/llamaCpp';
import type { LocalProviderImportItem } from '../../shared/localProviderImport';
import { canonicalOllamaModelRef, isHfMlxPullName, normalizeOllamaPullName } from '../../shared/localModelRuntime';
import {
  modelGroupCandidateKey, modelGroupSourceKey, modelGroupUsesAlignment, type ModelGroupCandidate, type ModelGroupRoute,
  type ModelGroupsConfig, type ModelGroupSource, type ModelGroupSourceRoute,
} from '../../shared/modelGroups';
import { supportsRemoteProviderInvocation } from '../../shared/piGoogleAiUltra';
import type { PluginEngineView } from '../../shared/pluginEngines';
import type { ProviderShareMemberTokenLimit, ProviderShareMemberTokenLimitView } from '../../shared/providerShareBudget';
import { normalizeProviderShareMemberNote, providerShareMemberName } from '../../shared/providerShareMemberNote';
import type { ProviderShareCustodyView } from '../../shared/providerShareCustody';
import type { RemoteAgentLimits } from '../../shared/remoteAgentLimits';
import { disconnectProvider, supportsBuiltinConnectionManagement } from '@/components/settings/providerDisconnect';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { refreshModelGroups, saveModelGroups } from '@/features/model-groups/modelGroupsClient';
import {
  patchModelRouteCandidate, patchSourceRouteSources, setModelRouteReserve, setSourceRouteReserve,
} from '@/features/model-groups/routeSettingsPatch';
import { providerShareManagementCommand } from '@/features/provider-group/providerManagement';
import { decideProviderShareRequest } from '@/features/provider-share/decideProviderShareRequest';
import { providerShareAgentDeviceId, providerShareGate } from '@/features/provider-share/providerShareFormat';
import { refreshProviderShareReceived } from '@/features/provider-share/providerShareStore';
import { loadReceivedShareNote, saveReceivedShareNote } from '@/features/provider-share/receivedShareNotes';
import { clearSavedApiKey } from '@/hooks/useApiKey';
import { toControllableDevices } from '@/hooks/useControllableDevices';
import { prefetchDeviceProviders } from '@/hooks/useDeviceProviders';
import { connectLocalOllama, stopOllamaDownload } from '@/lib/localOllama';
import { runLocationCandidates } from '@/lib/providerRunLocation';
import { retryProviderShareCatalog } from '@/lib/remoteCatalogSnapshot';
import { editModelEngineOverrides } from '@/state/modelEnginePrefs';
import { setProviderModelThinking } from '@/state/providerModelMemory';
import { extractIpcError } from '@/utils/ipcError';
import { AppActionError, pinAccount, requireApplied, unavailable } from './error';

const START_WAIT_MS = 2_500;

let localImports = new Map<string, LocalProviderImportItem>();

const api = () => window.electronAPI;
const maker = () => window.electronAPI.maker;

async function discardLocalImports(): Promise<void> {
  const ids = [...localImports.keys()];
  localImports = new Map();
  await Promise.all(ids.map(id => maker().cancelProviderImport(id).catch(() => undefined)));
}

function missing(what: string): never {
  throw new AppActionError('NOT_FOUND', `没有找到这个${what}，请重新读取。`);
}

function requireName(actual: string, given: string): void {
  if (actual.trim() !== given.trim()) throw new AppActionError('NAME_MISMATCH', '名字与实际不符，请重新读取后再执行。');
}

async function startInBackground(work: Promise<unknown>, failure: string): Promise<'finished' | 'running'> {
  const outcome = await Promise.race([
    work.then(() => 'finished' as const, (error: unknown) => ({ error })),
    new Promise<'running'>(resolve => setTimeout(() => resolve('running'), START_WAIT_MS)),
  ]);
  if (typeof outcome === 'string') return outcome;
  throw new AppActionError(extractIpcError(outcome.error)?.code ?? 'START_FAILED', failure);
}

export async function findProvider(providerId: string) {
  const list = await maker().listProviders();
  const provider = list.providers.find(item => item.id === providerId) ?? missing('供应商');
  return { ...list, provider };
}

function providerControls(provider: ProviderView) {
  return {
    providerId: provider.id, name: provider.name, source: provider.source, connected: provider.connected,
    suspended: provider.suspended === true, hidden: provider.hidden === true,
    remoteAccess: provider.remoteInvocationEnabled === true,
    remoteAccessSupported: supportsRemoteProviderInvocation(provider.id) && !provider.subscriptionPoolAlias,
    runLocation: (provider as ProviderView & { runLocation?: string }).runLocation ?? null,
    icon: provider.customIcon ? 'custom-image' : provider.logoKind ?? null,
    managedByOrganization: isOrganizationManagedProvider(provider),
  };
}

async function runLocations(provider: ProviderView, disabledProviders: Record<string, boolean> | undefined) {
  const devices = toControllableDevices((await api().deviceLink.listDevices()).devices);
  const catalogs = new Map(await Promise.all(devices.map(async ({ deviceId }) =>
    [deviceId, (await prefetchDeviceProviders(deviceId))?.providers] as const)));
  return runLocationCandidates(provider, devices, deviceId => catalogs.get(deviceId),
    (deviceId, providerId) => disabledProviders?.[remoteProviderDisableKey(deviceId, providerId)] === true)
    .map(({ deviceId, name }) => ({ computerId: deviceId, name }));
}

async function requireRemoteControl(): Promise<void> {
  if (!(await api().deviceLink.getState()).remoteControlEnabled)
    throw new AppActionError('REMOTE_CONTROL_OFF', '这台电脑还没有开启远程控制，请先开启。');
}

function engineControls({ iconDataUrl, ...engine }: PluginEngineView) {
  return { ...engine, hasIcon: Boolean(iconDataUrl) };
}

async function findEngine(key: string): Promise<PluginEngineView> {
  return (await maker().listPluginEngines()).find(item => item.key === key) ?? missing('插件引擎');
}

async function setEngineRemoteUse(key: string, enabled: boolean) {
  const sameAccount = pinAccount();
  const engine = await findEngine(key);
  const set = maker().setPluginEngineRemoteUse;
  if (!set || engine.remoteUse?.supported !== true) unavailable('这个插件引擎不支持被远程调用。');
  if (enabled) await requireRemoteControl();
  sameAccount();
  requireApplied((await set(key, enabled)).enabled === enabled);
  sameAccount();
  return engineControls(await findEngine(key));
}

function ollamaName(raw: string): string {
  const name = normalizeOllamaPullName(raw);
  if (!name) throw new AppActionError('INVALID_MODEL_NAME', '这不是有效的 Ollama 库名或 Hugging Face 链接。');
  if (isHfMlxPullName(name)) throw new AppActionError('NOT_GGUF', '这是 MLX 仓库，Ollama 只能下载 GGUF。');
  return name;
}

async function requireOllama() {
  const list = await maker().localModelList();
  if (list.status.kind !== 'ready') throw new AppActionError('OLLAMA_NOT_READY', `Ollama 还没有运行：${list.status.kind}。请先执行 ollama.connect。`);
  return list;
}

async function stopDownload(reason: 'pause' | 'cancel', raw: string) {
  const key = canonicalOllamaModelRef(ollamaName(raw));
  const { pulls } = await maker().localModelList();
  const pull = pulls.find(item => canonicalOllamaModelRef(item.name) === key
    && (!item.done || (reason === 'cancel' && item.phase === 'paused'))) ?? missing('下载');
  await stopOllamaDownload(maker(), reason, pull.name, pull.phase);
  return maker().localModelList();
}

async function requireLlama(check: (state: LlamaCppSnapshot) => string | false | undefined): Promise<LlamaCppSnapshot> {
  const state = await maker().llamaCppStatus();
  if (!state.supported) unavailable('这个系统不支持自动安装 llama.cpp。');
  if (state.canConfigure === false) unavailable('llama.cpp 正由另一个 Cindy 管理，请在那里操作。');
  const problem = check(state);
  if (problem) throw new AppActionError('NOT_READY', problem);
  return state;
}

const llamaBusy = (state: LlamaCppSnapshot) => state.operation && 'llama.cpp 正在进行另一项操作，请等它完成。';
const llamaAbsent = (state: LlamaCppSnapshot) => !state.installed && '还没有安装 llama.cpp。';

async function controlLlama(action: 'cancel' | 'pause' | 'resume') {
  await requireLlama(({ operation, canPauseDownload }) => !operation ? '现在没有正在进行的安装或下载。'
    : action !== 'cancel' && (operation.kind !== 'download' || !canPauseDownload) && '现在的操作不能暂停或继续。');
  await maker().llamaCppCancel(action);
  return maker().llamaCppStatus();
}

const readCodexLimits = (providerId?: string) => maker().usage.getCodexRateLimits(providerId).catch((error: unknown) => {
  if (error instanceof Error && error.message.includes('codex not authenticated')) unavailable('还没有登录 ChatGPT 账号。');
  throw error;
});

function codexReset(snapshot: MobileCodexRateLimitsResult) {
  const summary = summarizeCodexRateLimitReset(snapshot, Date.now());
  return {
    account: snapshot.account.email ?? null, rateLimits: snapshot.rateLimits,
    availableResets: snapshot.rateLimitResetCredits?.availableCount ?? null,
    resets: snapshot.rateLimitResetCredits?.credits?.map(({ title, status, expiresAt }) => ({ title, status, expiresAt })) ?? null,
    canUseNow: summary?.canReset === true && snapshot.resetOffer != null && !snapshot.resetOffer.retryOnly,
    unconfirmedReset: snapshot.resetOffer?.retryOnly === true,
    autoUse: snapshot.autoUse?.settings ?? null,
  };
}

const sourceRef = (source: ModelGroupSource | ModelGroupCandidate) => ({
  providerId: source.providerId, ...(source.agentDeviceId ? { computerId: source.agentDeviceId } : {}),
  ...(source.accountId ? { accountId: source.accountId } : {}),
  ...('model' in source ? { model: source.model, agent: source.agentKind } : {}),
});

const routeView = (route: ModelGroupRoute | ModelGroupSourceRoute, kind: 'models' | 'providers') => ({
  routeId: route.id, name: route.name, kind, strategy: route.strategy, reservePercent: route.reservePercent ?? null,
  canAlignTasks: modelGroupUsesAlignment(route.strategy),
  sources: ('sources' in route ? route.sources : route.candidates).map(source => ({
    ...sourceRef(source), off: source.off === true, useCreditsWhenExhausted: source.allowCredits === true,
  })),
});

const routeViews = (config: ModelGroupsConfig) => [
  ...config.routes.filter(route => !route.parent).map(route => routeView(route, 'models')),
  ...(config.sourceRoutes ?? []).map(route => routeView(route, 'providers')),
];

export async function findRoute(routeId: string) {
  if (await refreshModelGroups() === 'failed') throw new AppActionError('READ_FAILED', '暂时读不到智能路由，请稍后再试。');
  const config = await api().modelGroups.get();
  const source = config.sourceRoutes?.find(route => route.id === routeId);
  const models = config.routes.find(route => route.id === routeId && !route.parent);
  return { source, models, route: source ?? models ?? missing('智能路由') };
}

function savedRoute(config: ModelGroupsConfig, routeId: string) {
  return routeViews(config).find(route => route.routeId === routeId) ?? missing('智能路由');
}

async function requireAlignableRoute(routeId: string) {
  const { route } = await findRoute(routeId);
  if (!modelGroupUsesAlignment(route.strategy)) unavailable('只有按比例或轮流分配的智能路由才能调整现有任务。');
}

async function owned() {
  const state = await providerShareManagementCommand({ action: 'owned', range: 'month', includeUsage: false });
  if (state.unsupported) unavailable('当前账号不支持供应商分享。');
  if (!state.ready) throw new AppActionError('SHARES_NOT_READY', '分享信息还没有读到，请稍后再试。');
  return state.shares;
}

async function readShares() {
  return (await owned()).map(({ shareId, providerId, providerLabel, members, requests, links }) => ({
    shareId, providerId, providerLabel,
    members: members.map(item => ({
      memberId: item.memberId, name: item.displayName, note: item.note ?? null, status: item.status,
      pendingAcceptance: item.pendingAcceptance === true, joinedAt: item.joinedAt, lastUsedAt: item.lastUsedAt,
      runningTasks: item.runningTasks, tokenLimit: item.tokenLimit ?? null,
      reshares: item.reshares?.map(({ id, name, state, requestedAt }) => ({ reshareId: id, name, state, requestedAt })) ?? [],
    })),
    requests: requests.map(({ requestId, displayName, pairingCode, createdAt, expiresAt }) =>
      ({ requestId, name: displayName, pairingCode, createdAt, expiresAt })),
    unusedLinks: links ?? [],
  }));
}

async function findMember(memberId: string) {
  for (const share of await owned()) {
    const member = share.members.find(item => item.memberId === memberId);
    if (member) return { share, member };
  }
  return missing('分享成员');
}

async function findRequest(requestId: string) {
  return (await owned()).flatMap(share => share.requests).find(item => item.requestId === requestId) ?? missing('申请');
}

function requireMemberName(member: Parameters<typeof providerShareMemberName>[0], given: string): void {
  if (given.trim() !== providerShareMemberName(member)) requireName(member.displayName, given);
}

async function requireShareable(providerId: string): Promise<void> {
  const [{ providers }, engines, { remoteControlEnabled }] = await Promise.all([
    maker().listProviders(), maker().listPluginEngines(), api().deviceLink.getState()]);
  const provider = providers.find(item => item.id === providerId);
  const engine = engines.find(item => item.providerId === providerId);
  if (!provider && !engine) missing('供应商');
  if (!provider && engine?.remoteUse?.shareSupported !== true) unavailable('这个插件引擎不支持分享。');
  const gate = providerShareGate({ remoteControlEnabled,
    invocationEnabled: provider ? provider.remoteInvocationEnabled === true : engine?.remoteUse?.enabled === true });
  if (gate === 'remote-off') await requireRemoteControl();
  if (gate !== 'on') throw new AppActionError('REMOTE_ACCESS_OFF', '请先允许这个供应商被远程调用，再分享。');
}

const tokenLimit = (maxTokens: number | null): ProviderShareMemberTokenLimit | null =>
  maxTokens === null ? null : { basis: 'member-input-output-30d', enabled: true, maxTokens };

function limitView(view: ProviderShareMemberTokenLimitView) {
  if (view?.version !== 1) unavailable('当前版本不支持用量上限。');
  return { maxTokens: view.tokenLimit?.enabled ? view.tokenLimit.maxTokens : null, status: view.status };
}

const reclaimsLater = (before: number | undefined, after: number | undefined): boolean =>
  before !== undefined && after !== undefined && (after === 0 ? before !== 0 : before !== 0 && after > before);

function requireDirection(loosens: boolean, declared: boolean): void {
  if (loosens && !declared)
    throw new AppActionError('LOOSENS_LIMIT', '这会提高或取消现有上限，请把 loosen 设为 true，由用户确认。');
}

const custodyView = ({ enabled, legacyAllowed, item }: ProviderShareCustodyView) =>
  ({ available: enabled, legacyAllowed, hosted: item?.status === 'active', item });

async function readReceived() {
  const snapshot = await api().providerShare.command({ action: 'received-snapshot' });
  return { received: snapshot.received, invitations: snapshot.invitations ?? [] };
}

async function findReceived(match: (share: ProviderShareReceived) => boolean): Promise<ProviderShareReceived> {
  return (await readReceived()).received.find(match) ?? missing('收到的分享');
}

async function findInvitation(memberId: string): Promise<ProviderShareInvitation> {
  return (await readReceived()).invitations.find(item => item.memberId === memberId) ?? missing('邀请');
}

const trusted = async (shareId: string) =>
  (await api().providerShare.command({ action: 'get-credential-consent', shareId })).skip;

async function describeReceived() {
  const owner = getDataOwnerGeneration();
  const { received, invitations } = await readReceived();
  const common = (share: ProviderShareReceived | ProviderShareInvitation) => ({ shareId: share.shareId, memberId: share.memberId,
    name: share.owner.displayName, providerLabel: share.providerLabel, computer: share.deviceName });
  return {
    received: await Promise.all(received.map(async share => ({ ...common(share), status: share.status, online: share.hostOnline,
      trusted: await trusted(share.shareId).catch(() => null), note: await loadReceivedShareNote(owner, share.shareId).catch(() => null) }))),
    invitations: invitations.map(share => ({ ...common(share), invitedAt: share.invitedAt, ownerPaused: share.ownerPaused })),
  };
}

async function previewLink(link: string) {
  const { owner, providerLabel, deviceName, state, expiresAt } = await api().providerShare.command({ action: 'preview', link });
  return { name: owner.displayName, providerLabel, computer: deviceName, state, expiresAt };
}

const requestState = ({ requestId, status, pairingCode, expiresAt }: {
  requestId: string; status: string; pairingCode: string; expiresAt: string;
}) => ({ requestId, status, pairingCode, expiresAt });

export const modelsHandlers: AppActionHandlers<typeof modelsActions> = {
  'providers.read': async ({ providerId }) => {
    if (providerId === undefined) {
      return { providers: (await maker().listProviders()).providers.map(providerControls),
        iconOptions: ['personal', 'work', ...CONNECTION_BRAND_OPTIONS.map(({ value }) => value)] };
    }
    const { provider, disabledProviders } = await findProvider(providerId);
    return { ...providerControls(provider), computers: await runLocations(provider, disabledProviders) };
  },
  'provider.update': async ({ providerId, hidden, icon }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { provider, dataOwnerId, ownerGeneration } = await findProvider(providerId);
    if (icon !== undefined) {
      if (provider.source !== 'user') unavailable('只有自己添加的供应商可以更换图标。');
      sameAccount();
      if (icon !== null && !isProviderConnectionIcon(icon)) throw new AppActionError('INVALID_ICON', '没有这个图标，请从 iconOptions 里选。');
      sameAccount();
      await maker().setProviderPresentation({ providerId, action: 'appearance', icon, dataOwnerId, ownerGeneration });
    }
    if (hidden !== undefined) {
      sameAccount();
      await maker().setModelDisable({ kind: 'provider-hidden', providerId, hidden });
    }
    sameAccount();
    const next = providerControls((await findProvider(providerId)).provider);
    if (hidden !== undefined) requireApplied(next.hidden === hidden);
    return next;
  },
  'provider.remote-access': async ({ providerId, enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { provider } = await findProvider(providerId);
    if (provider.subscriptionPoolAlias) unavailable('这条连接已并入账号池，请在账号池上修改。');
    if (enabled) {
      if (!supportsRemoteProviderInvocation(providerId)) unavailable('这个供应商不支持被远程调用。');
      sameAccount();
      await requireRemoteControl();
    }
    sameAccount();
    await maker().setProviderRemoteAccess({ providerId, enabled });
    sameAccount();
    const next = providerControls((await findProvider(providerId)).provider);
    requireApplied(next.remoteAccess === enabled);
    return next;
  },
  'provider.run-location': async ({ providerId, computerId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { provider, disabledProviders } = await findProvider(providerId);
    sameAccount();
    if (computerId !== null && !(await runLocations(provider, disabledProviders)).some(item => item.computerId === computerId))
      unavailable('这台电脑不在线，或没有登录并开放同一个供应商。');
    sameAccount();
    await maker().setProviderRunLocation({ providerId, location: computerId });
    sameAccount();
    const next = providerControls((await findProvider(providerId)).provider);
    requireApplied((next.runLocation === 'local' ? null : next.runLocation) === computerId);
    return next;
  },
  'provider.disconnect': async ({ providerId, interruptRunningTasks }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { provider, dataOwnerId, ownerGeneration } = await findProvider(providerId);
    if (providerId === 'xd') unavailable('断开 Cindy AI 请用 cindy-ai.disconnect。');
    sameAccount();
    if (isOrganizationManagedProvider(provider)) unavailable('这个供应商由企业提供，不能在这里断开。');
    if (provider.subscriptionPool) unavailable('这个供应商有多个订阅账号，请用 configure_model_provider 的 subscriptionAccounts 逐个退出。');
    sameAccount();
    if (provider.source === 'builtin' && !supportsBuiltinConnectionManagement(provider)) unavailable('这个供应商不能断开。');
    if (provider.source !== 'builtin' && provider.auth.method === 'none') unavailable('这个供应商不需要登录或密钥，没有可以断开的内容；要删除它请用 configure_model_connection 的 remove。');
    if (!provider.connected) throw new AppActionError('NOT_CONNECTED', '这个供应商本来就没有连接。');
    sameAccount();
    const result = await disconnectProvider({ maker: maker(), builtinApiKeyRemove: api().builtinApiKeyRemove }, provider,
      { dataOwnerId, ownerGeneration }, { source: 'manual-settings',
        ...(interruptRunningTasks ? { codexImageGenerationRestartPolicy: 'interrupt' as const } : {}) });
    if (result && !result.ok)
      throw new AppActionError('RUNNING_TASKS', '有任务正在使用 Codex，断开会中断它们。用户同意后，把 interruptRunningTasks 设为 true 再执行。');
    sameAccount();
    const next = (await maker().listProviders()).providers.find(item => item.id === providerId);
    if (next?.connected) throw new AppActionError('STILL_CONNECTED', '已发出断开，但读取结果仍显示已连接；请稍后用 providers.read 确认。');
    sameAccount();
    return next ? providerControls(next) : { providerId, connected: false };
  },
  'provider.model-engine': async ({ providerId, modelId, engine }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { provider } = await findProvider(providerId);
    if (engine && !provider.models[engine]?.some(model => model.id === modelId)) unavailable('这个供应商的型号不支持这个引擎。');
    const agent = engine === 'claude-code' ? 'cc' as const : engine;
    sameAccount();
    requireApplied(editModelEngineOverrides(providerId, [{ modelId, ...(agent ? { agent } : {}) }]));
    return { providerId, modelId, engine: engine ?? 'auto' };
  },
  'provider-import.scan': async () => {
    const sameAccount = pinAccount();
    sameAccount();
    await discardLocalImports();
    sameAccount();
    const scan = await maker().scanLocalProviderImports();
    localImports = new Map(scan.items.map(item => [item.importId, item]));
    return scan;
  },
  'provider-import.add': async ({ items }) => {
    const sameAccount = pinAccount();
    for (const { importId, name, addresses } of items) {
      const found = localImports.get(importId) ?? missing('待导入的供应商');
      requireName(found.name, name);
      if (found.endpoints.some(({ baseUrl }) => !addresses.includes(baseUrl)) || addresses.some(address => !found.endpoints.some(({ baseUrl }) => baseUrl === address)))
        throw new AppActionError('ADDRESS_MISMATCH', '地址与实际不符，请重新读取后再执行。');
      if (found.issue) unavailable(`「${found.name}」不能直接导入：${found.issue}。`);
    }
    const added = [];
    for (const { importId, name } of items) {
      sameAccount();
      const result = await maker().confirmProviderImport(importId).catch((error: unknown) => ({ ok: false as const, code: extractIpcError(error)?.code }));
      sameAccount();
      if (result.ok) localImports.delete(importId);
      added.push(result.ok ? { name, ok: true, providerId: result.providerId, modelsPending: result.modelsPending,
        ...(result.authMethod === 'oauth' ? { needsSignIn: '需要用户在「设置 → 模型供应商」登录后才能使用。' } : {}) }
        : { name, ok: false, reason: 'busyCount' in result ? '有任务正在使用同名连接，请等任务结束。' : result.code ?? 'FAILED' });
    }
    sameAccount();
    if (added.every(item => !item.ok)) throw new AppActionError('IMPORT_FAILED', `没有导入任何供应商：${added.map(item => `${item.name}（${'reason' in item ? item.reason : ''}）`).join('、')}`);
    return { items: added };
  },

  'cindy-ai.read': async () => api().modelAccess.getStatus(),
  'cindy-ai.sync': async () => {
    const sameAccount = pinAccount();
    sameAccount();
    const status = await api().modelAccess.retry();
    if (status.state === 'failed') throw new AppActionError(status.errorCode ?? 'SYNC_FAILED', 'Cindy AI 同步失败。');
    return status;
  },
  'cindy-ai.rotate-key': async () => {
    const sameAccount = pinAccount();
    sameAccount();
    const current = await api().modelAccess.getStatus();
    if (current.state !== 'ok' || current.source !== 'server') unavailable('现在的 Cindy AI 连接不能轮换密钥。');
    sameAccount();
    const status = await api().modelAccess.rotate();
    if (status.state === 'failed') throw new AppActionError(status.errorCode ?? 'ROTATE_FAILED', '密钥轮换失败。');
    return status;
  },
  'cindy-ai.disconnect': async () => {
    const sameAccount = pinAccount();
    sameAccount();
    if (!(await findProvider('xd')).provider.connected) throw new AppActionError('NOT_CONNECTED', 'Cindy AI 本来就没有连接。');
    sameAccount();
    requireApplied(await clearSavedApiKey());
    sameAccount();
    return api().modelAccess.getStatus();
  },
  'org-providers.read': async () => api().modelAccess.getByokStatus(),
  'org-providers.retry': async ({ pluginId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const status = await api().modelAccess.retryByok(pluginId);
    if (status.state === 'failed') throw new AppActionError('SYNC_FAILED', '没有取到企业提供的供应商密钥。');
    return status;
  },

  'plugin-engines.read': async () => (await maker().listPluginEngines()).map(engineControls),
  'plugin-engine.update': async ({ key, name, hidden, suspended, models, modelEffort }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const engine = await findEngine(key);
    const set = maker().setPluginEnginePrefs;
    if (!set) unavailable();
    const known = new Map([...engine.models, ...engine.disabledModels ?? []].map(model => [model.id, model]));
    if ([...models?.ids ?? [], ...modelEffort ? [modelEffort.id] : []].some(id => !known.has(id))) missing('模型');
    if (modelEffort?.effort && !known.get(modelEffort.id)?.efforts?.includes(modelEffort.effort)) unavailable('这个模型不支持这个思考强度。');
    sameAccount();
    const next = await set({ key, ...(name !== undefined ? { name } : {}), ...(hidden !== undefined ? { hidden } : {}),
      ...(suspended !== undefined ? { suspended } : {}), ...(models ? { models } : {}), ...(modelEffort ? { modelEffort } : {}) });
    sameAccount();
    return engineControls(next ?? missing('插件引擎'));
  },
  'plugin-engine.remote-access': async ({ key, enabled }) => setEngineRemoteUse(key, enabled),

  'ollama.read': async () => maker().localModelList(),
  'ollama.connect': async () => {
    const status = await connectLocalOllama(maker());
    if (status.kind !== 'ready') throw new AppActionError('OLLAMA_NOT_READY', status.kind === 'absent'
      ? '还没有安装 Ollama，可以用 ollama.install 安装。' : `Ollama 没有就绪：${status.kind}。`);
    return status;
  },
  'ollama.install': async () => {
    const status = await maker().localModelStatus();
    if (status.kind !== 'absent') throw new AppActionError('ALREADY_INSTALLED', 'Ollama 已经安装，可以直接用 ollama.connect。');
    if (!status.canInstallRuntime) unavailable('这个系统不能由 Cindy 安装 Ollama，请从 Ollama 官网安装。');
    const installing = maker().localModelInstall({ consent: true }).then(result => {
      if (result.stopped !== 'cancel' && result.status?.kind !== 'ready') throw new Error('install failed');
    });
    return { state: await startInBackground(installing, 'Ollama 安装失败。'), status: await maker().localModelStatus() };
  },
  'ollama.cancel-install': async () => { await maker().localModelInstallAbort(); return maker().localModelStatus(); },
  'ollama.download': async ({ name: raw }) => {
    const name = ollamaName(raw);
    const key = canonicalOllamaModelRef(name);
    const { models, pulls } = await requireOllama();
    if (models.some(model => canonicalOllamaModelRef(model.name) === key)) throw new AppActionError('ALREADY_INSTALLED', '这个模型已经下载。');
    if (pulls.some(pull => canonicalOllamaModelRef(pull.name) === key && !pull.done && pull.phase !== 'paused'))
      throw new AppActionError('ALREADY_DOWNLOADING', '这个模型正在下载。');
    const state = await startInBackground(maker().localModelPull(name), '模型下载失败，请检查库名和网络。');
    return { state, pulls: (await maker().localModelList()).pulls };
  },
  'ollama.pause-download': async ({ name }) => stopDownload('pause', name),
  'ollama.cancel-download': async ({ name }) => stopDownload('cancel', name),
  'ollama.delete-model': async ({ name }) => {
    const key = canonicalOllamaModelRef(name);
    const model = (await requireOllama()).models.find(item => canonicalOllamaModelRef(item.name) === key) ?? missing('模型');
    await maker().localModelDelete(model.name);
    const next = await maker().localModelList();
    requireApplied(!next.models.some(item => canonicalOllamaModelRef(item.name) === key));
    return next;
  },

  'llamacpp.read': async () => maker().llamaCppStatus(),
  'llamacpp.find-files': async ({ repo }) => {
    if (!validLlamaCppRepo(repo)) throw new AppActionError('INVALID_REPO', '仓库名要写成 owner/model-GGUF。');
    await requireLlama(llamaAbsent);
    return maker().llamaCppFiles(repo);
  },
  'llamacpp.install': async () => {
    await requireLlama(state => state.installed ? 'llama.cpp 已经安装。' : llamaBusy(state));
    const state = await startInBackground(maker().llamaCppInstall(), 'llama.cpp 安装失败，请检查网络和磁盘空间。');
    return { state, status: await maker().llamaCppStatus() };
  },
  'llamacpp.download': async ({ repo, file }) => {
    if (!validLlamaCppRepo(repo) || !validLlamaCppFile(file)) throw new AppActionError('INVALID_MODEL', '请先用 llamacpp.find-files 取得文件名。');
    await requireLlama(state => llamaAbsent(state) || llamaBusy(state));
    const state = await startInBackground(maker().llamaCppDownload({ repo, file }), '模型下载失败，请检查网络和磁盘空间。');
    return { state, status: await maker().llamaCppStatus() };
  },
  'llamacpp.pause-download': async ({ paused }) => controlLlama(paused ? 'pause' : 'resume'),
  'llamacpp.cancel': async () => controlLlama('cancel'),
  'llamacpp.start': async () => {
    await requireLlama(state => llamaAbsent(state) || llamaBusy(state) || (state.running && 'llama.cpp 已经在运行；要重启请用 llamacpp.restart。'));
    await maker().llamaCppStart();
    const next = await maker().llamaCppStatus();
    requireApplied(next.running);
    return next;
  },
  'llamacpp.restart': async () => {
    await requireLlama(state => llamaBusy(state) || (!(state.running && state.canManageRuntime) && '这个 llama.cpp 服务没有运行，或不由 Cindy 管理。'));
    await maker().llamaCppStart();
    const next = await maker().llamaCppStatus();
    requireApplied(next.running);
    return next;
  },
  'llamacpp.stop': async () => {
    await requireLlama(state => llamaBusy(state) || (!(state.running && state.canManageRuntime) && '这个 llama.cpp 服务没有运行，或不由 Cindy 管理。'));
    await maker().llamaCppStop();
    const next = await maker().llamaCppStatus();
    requireApplied(!next.running);
    return next;
  },

  'codex-reset.read': async ({ providerId }) => codexReset(await readCodexLimits(providerId)),
  'codex-reset.use': async ({ providerId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const snapshot = await readCodexLimits(providerId);
    const offer = snapshot.resetOffer;
    const retry = offer?.retryOnly === true;
    sameAccount();
    if (!offer || offer.validUntil <= Date.now() || (!retry && summarizeCodexRateLimitReset(snapshot, Date.now())?.canReset !== true))
      unavailable('现在没有可以使用的额度重置。');
    sameAccount();
    const { outcome } = await maker().usage.consumeCodexRateLimitReset(offer.idempotencyKey, providerId);
    if (outcome !== 'reset' && outcome !== 'alreadyRedeemed')
      throw new AppActionError('NOT_RESET', outcome === 'noCredit' ? '没有可用的重置，额度没有变化。' : '当前没有需要重置的用量上限，额度没有变化。');
    sameAccount();
    return { outcome, ...codexReset(await maker().usage.getCodexRateLimits(providerId)) };
  },
  'codex-reset.auto-use': async ({ providerId, enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { autoUse } = await readCodexLimits(providerId);
    if (!autoUse) unavailable('这个账号不支持自动使用额度重置。');
    sameAccount();
    const next = await maker().usage.setCodexResetAutoUse({ enabled }, autoUse.accountKey, providerId);
    requireApplied(next.autoUse?.settings.enabled === enabled);
    sameAccount();
    return codexReset(next);
  },

  'task.thinking': async ({ taskId, enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const live = (await maker().listActive()).find(item => item.sessionId === taskId);
    if (!live) throw new AppActionError('TASK_NOT_OPEN', '这个任务现在没有在这台电脑上运行，设置不会生效；请在它运行时再改。');
    if (live.agentKind !== 'pi') unavailable('这个任务的引擎没有思考开关，请改用思考强度。');
    sameAccount();
    if (await maker().getSessionAgentSwitchIntent(taskId))
      throw new AppActionError('SWITCH_PENDING', '这个任务正等待切换模型，请等切换完成后再改。');
    sameAccount();
    const [session, { providers }] = await Promise.all([api().localDb.sessions.get(taskId), maker().listProviders()]);
    const sourceId = effectiveSourceIdForModel(providers, session.providerId ?? null, session.model, 'pi');
    const model = providers.find(item => item.id === sourceId)?.models.pi?.find(item => item.id === session.model);
    if (!sourceId || model?.thinkingToggle !== true) unavailable('这个任务的模型没有思考开关。');
    sameAccount();
    await maker().setThinkingEnabled(taskId, enabled);
    sameAccount();
    if (!(await maker().listActive()).some(item => item.sessionId === taskId))
      throw new AppActionError('OUTCOME_UNKNOWN', '任务在修改时结束了，无法确认思考开关是否生效。');
    sameAccount();
    setProviderModelThinking('pi', sourceId, session.model, enabled);
    return { taskId, model: session.model, thinking: enabled };
  },

  'routes.read': async () => routeViews(await api().modelGroups.get()),
  'route.reserve': async ({ routeId, percent }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { source } = await findRoute(routeId);
    sameAccount();
    const saved = savedRoute(await saveModelGroups(config => source
      ? setSourceRouteReserve(config, source, percent ?? undefined) : setModelRouteReserve(config, routeId, percent ?? undefined)), routeId);
    requireApplied(saved.reservePercent === percent);
    return saved;
  },
  'route.credits': async ({ routeId, source: wanted, enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { source, models } = await findRoute(routeId);
    const matches = <T extends ModelGroupSource | ModelGroupCandidate>(items: readonly T[]): T => {
      const found = items.filter(item => item.providerId === wanted.providerId && item.agentDeviceId === wanted.computerId
        && item.accountId === wanted.accountId && (!('model' in item) || ((wanted.model === undefined || item.model === wanted.model)
          && (wanted.agent === undefined || item.agentKind === wanted.agent))));
      if (found.length > 1) throw new AppActionError('AMBIGUOUS_SOURCE', '这个来源对应多个模型，请同时给出 model 和 agent。');
      sameAccount();
      return found[0] ?? missing('来源');
    };
    const allowCredits = enabled ? true as const : undefined;
    let saved: ModelGroupsConfig;
    if (source) {
      const key = modelGroupSourceKey(matches(source.sources));
      sameAccount();
      saved = await saveModelGroups(config => patchSourceRouteSources(config, source,
        items => items.map(item => modelGroupSourceKey(item) === key ? { ...item, allowCredits } : item)),
      source.auto ? undefined : { id: routeId, change: 'setting', key, field: 'allowCredits' });
    } else {
      const key = modelGroupCandidateKey(matches(models?.candidates ?? []));
      sameAccount();
      saved = await saveModelGroups(config => patchModelRouteCandidate(config, routeId, key, item => ({ ...item, allowCredits })));
    }
    const route = saved.sourceRoutes?.find(item => item.id === routeId) ?? saved.routes.find(item => item.id === routeId) ?? missing('智能路由');
    const after = 'sources' in route ? matches(route.sources) : matches(route.candidates);
    requireApplied((after.allowCredits === true) === enabled);
    sameAccount();
    return savedRoute(saved, routeId);
  },
  'route.alignment.read': async ({ routeId, days }) => {
    await requireAlignableRoute(routeId);
    return api().modelGroups.alignmentPlan({ routeId, activityWindow: days });
  },
  'route.alignment.apply': async ({ routeId, planId, days }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await requireAlignableRoute(routeId);
    sameAccount();
    const { pending } = await api().modelGroups.alignmentApply({ routeId, planId, activityWindow: days });
    return { scheduledTasks: pending, effective: '各任务在下一条消息时切换' };
  },
  'route.alignment.undo': async ({ routeId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await requireAlignableRoute(routeId);
    sameAccount();
    const pending = await api().modelGroups.alignmentPending({ routeId });
    if (!pending.length) throw new AppActionError('NOTHING_TO_UNDO', '没有还没切换的任务。');
    sameAccount();
    for (const planId of new Set(pending.map(item => item.planId))) await api().modelGroups.alignmentUndo({ routeId, planId });
    sameAccount();
    return { stillPending: (await api().modelGroups.alignmentPending({ routeId })).length };
  },

  'shares.read': readShares,
  'share.create-link': async ({ providerId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await requireShareable(providerId);
    sameAccount();
    await owned();
    sameAccount();
    return providerShareManagementCommand({ action: 'create-link', providerId });
  },
  'share.revoke-link': async ({ linkId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    if (!(await owned()).some(share => share.links?.some(item => item.linkId === linkId))) missing('未使用的链接');
    sameAccount();
    await providerShareManagementCommand({ action: 'revoke-link', linkId });
    sameAccount();
    return readShares();
  },
  'share.approve-request': async ({ requestId, name, pairingCode }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const request = await findRequest(requestId);
    requireName(request.displayName, name);
    if (request.pairingCode !== pairingCode) throw new AppActionError('PAIRING_CODE_MISMATCH', '配对码与这条申请不符，请重新读取。');
    sameAccount();
    await decideProviderShareRequest('approve', requestId);
    sameAccount();
    return readShares();
  },
  'share.reject-request': async ({ requestId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await findRequest(requestId);
    sameAccount();
    await decideProviderShareRequest('reject', requestId);
    sameAccount();
    return readShares();
  },
  'share.decide-reshare': async ({ reshareId, name, allowed }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const reshare = (await owned()).flatMap(share => share.members).flatMap(item => item.reshares ?? [])
      .find(item => item.id === reshareId) ?? missing('使用请求');
    requireName(reshare.name, name);
    sameAccount();
    await providerShareManagementCommand({ action: 'reshare-decide', id: reshareId, decision: allowed ? 'approve' : 'reject' });
    sameAccount();
    return readShares();
  },
  'share.remove-member': async ({ memberId, name }) => {
    const sameAccount = pinAccount();
    sameAccount();
    requireMemberName((await findMember(memberId)).member, name);
    sameAccount();
    await providerShareManagementCommand({ action: 'set-member', memberId, status: 'remove' });
    sameAccount();
    return readShares();
  },
  'share.member-note': async ({ memberId, note }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await findMember(memberId);
    const value = normalizeProviderShareMemberNote(note);
    sameAccount();
    await providerShareManagementCommand({ action: 'set-member-note', memberId, note: value });
    sameAccount();
    requireApplied(((await findMember(memberId)).member.note ?? '') === value);
    return { memberId, note: value };
  },
  'share.member-limit.read': async ({ memberId }) => {
    const { providerId } = (await findMember(memberId)).share;
    return limitView(await providerShareManagementCommand({ action: 'get-member-token-limit', providerId, memberId }));
  },
  'share.member-limit.update': async ({ memberId, name, maxTokens, loosen }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { share: { providerId }, member } = await findMember(memberId);
    requireMemberName(member, name);
    sameAccount();
    const current = limitView(await providerShareManagementCommand({ action: 'get-member-token-limit', providerId, memberId })).maxTokens;
    requireDirection(current !== null && (maxTokens === null || maxTokens > current), loosen);
    sameAccount();
    const next = limitView(await providerShareManagementCommand({
      action: 'set-member-token-limit', providerId, memberId, tokenLimit: tokenLimit(maxTokens) }));
    requireApplied(next.maxTokens === maxTokens);
    return next;
  },
  'share.own-limit.read': async ({ providerId }) => {
    await findProvider(providerId);
    return limitView(await providerShareManagementCommand({ action: 'get-owner-token-limit', providerId }));
  },
  'share.own-limit.update': async ({ providerId, maxTokens, loosen }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await findProvider(providerId);
    sameAccount();
    const current = limitView(await providerShareManagementCommand({ action: 'get-owner-token-limit', providerId })).maxTokens;
    requireDirection(current !== null && (maxTokens === null || maxTokens > current), loosen);
    sameAccount();
    const next = limitView(await providerShareManagementCommand({
      action: 'set-owner-token-limit', providerId, tokenLimit: tokenLimit(maxTokens) }));
    requireApplied(next.maxTokens === maxTokens);
    return next;
  },
  'share.run-limits.read': async () => providerShareManagementCommand({ action: 'get-run-limits' }),
  'share.run-limits.update': async ({ loosen, perDevice, total, ownPerDevice, ownTotal, idleMinutes, guestHistoryDays }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { value } = await providerShareManagementCommand({ action: 'get-run-limits' });
    const limits: Partial<RemoteAgentLimits> = {
      ...(perDevice !== undefined ? { perDevice } : {}), ...(total !== undefined ? { total } : {}),
      ...(ownPerDevice !== undefined ? { ownerPerDevice: ownPerDevice } : {}), ...(ownTotal !== undefined ? { ownerTotal: ownTotal } : {}),
      ...(idleMinutes !== undefined ? { idleMinutes } : {}),
      ...(guestHistoryDays === undefined ? {} : guestHistoryDays === null ? { guestHomeRetentionEnabled: false }
        : { guestHomeRetentionEnabled: true, guestHomeRetentionDays: guestHistoryDays }),
    };
    if (idleMinutes !== undefined && value.idleMinutes === undefined) unavailable('当前版本不支持闲置收回。');
    if (guestHistoryDays !== undefined && value.guestHomeRetentionEnabled === undefined) unavailable('当前版本不支持自动删除受邀者历史数据。');
    const merged = { ...value, ...limits };
    if (merged.perDevice > merged.total || (merged.ownerPerDevice ?? merged.perDevice) > (merged.ownerTotal ?? merged.total))
      throw new AppActionError('INVALID_LIMITS', '单台设备的上限不能超过合计上限。');
    requireDirection(merged.perDevice > value.perDevice || merged.total > value.total
      || (merged.ownerPerDevice ?? merged.perDevice) > (value.ownerPerDevice ?? value.perDevice)
      || (merged.ownerTotal ?? merged.total) > (value.ownerTotal ?? value.total)
      || reclaimsLater(value.idleMinutes, merged.idleMinutes), loosen);
    sameAccount();
    const next = await providerShareManagementCommand({ action: 'set-run-limits', limits });
    requireApplied(Object.entries(limits).every(([key, wanted]) => next.value[key as keyof RemoteAgentLimits] === wanted));
    return next;
  },
  'share.run-limits.reset': async () => {
    const sameAccount = pinAccount();
    sameAccount();
    return providerShareManagementCommand({ action: 'reset-run-limits' });
  },
  'share.custody.read': async ({ providerId }) => custodyView(await api().providerShare.command({ action: 'get-custody', providerId })),
  'share.custody.update': async ({ providerId, enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const view = await api().providerShare.command({ action: 'get-custody', providerId });
    if (!view.enabled) unavailable('当前账号或企业没有开启后台托管。');
    if ((view.item?.status === 'active') === enabled)
      throw new AppActionError('NO_CHANGE', enabled ? '这个供应商已经托管。' : '这个供应商没有托管。');
    if (enabled) {
      if (!view.legacyAllowed) unavailable('当前连接模式不支持托管，需要先允许兼容连接。');
      sameAccount();
      await requireShareable(providerId);
    }
    sameAccount();
    const next = await api().providerShare.command({ action: 'set-custody', providerId, enabled });
    requireApplied((next.item?.status === 'active') === enabled);
    sameAccount();
    return custodyView(next);
  },
  'share.export-roster': async ({ providerId }) => {
    const sameAccount = pinAccount();
    const { dataOwnerId, generation } = getDataOwnerGeneration();
    sameAccount();
    if (!(await owned()).some(share => share.providerId === providerId)) missing('分享');
    sameAccount();
    await api().providerShare.exportRoster(providerId, { dataOwnerId, ownerGeneration: generation });
    return { state: '保存窗口已关闭；由用户确认是否保存了文件。' };
  },

  'received-shares.read': describeReceived,
  'received-share.preview-link': async ({ link }) => previewLink(link),
  'received-share.join': async ({ link, name }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const preview = await previewLink(link);
    requireName(preview.name, name);
    if (preview.state !== 'unused') throw new AppActionError('LINK_UNUSABLE', '这条分享链接已被使用或过期，请对方重新生成。');
    sameAccount();
    const state = requestState(await api().providerShare.command({ action: 'send-request', link }));
    sameAccount();
    refreshProviderShareReceived();
    return { ...preview, ...state };
  },
  'received-share.request-status': async ({ requestId }) =>
    requestState(await api().providerShare.command({ action: 'get-request', requestId })),
  'received-share.withdraw-request': async ({ requestId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { status } = await api().providerShare.command({ action: 'get-request', requestId });
    if (status !== 'pending') throw new AppActionError('NOT_PENDING', `这条申请已经不在等待中：${status}。`);
    sameAccount();
    await api().providerShare.command({ action: 'withdraw', requestId });
    return { requestId, status: 'withdrawn' };
  },
  'received-share.accept-invitation': async ({ memberId, name }) => {
    const sameAccount = pinAccount();
    sameAccount();
    requireName((await findInvitation(memberId)).owner.displayName, name);
    sameAccount();
    const { shareId, status, ownerPaused } = await api().providerShare.command({ action: 'accept-invitation', memberId });
    sameAccount();
    refreshProviderShareReceived();
    return { shareId, memberId, status, ownerPaused };
  },
  'received-share.decline-invitation': async ({ memberId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await findInvitation(memberId);
    sameAccount();
    await api().providerShare.command({ action: 'leave', memberId });
    sameAccount();
    refreshProviderShareReceived();
    sameAccount();
    return describeReceived();
  },
  'received-share.leave': async ({ memberId, name }) => {
    const sameAccount = pinAccount();
    sameAccount();
    requireName((await findReceived(share => share.memberId === memberId)).owner.displayName, name);
    sameAccount();
    await api().providerShare.command({ action: 'leave', memberId });
    sameAccount();
    return describeReceived();
  },
  'received-share.trust': async ({ shareId, name, enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    requireName((await findReceived(share => share.shareId === shareId)).owner.displayName, name);
    sameAccount();
    const { skip } = await api().providerShare.command({ action: 'set-credential-consent', shareId, skip: enabled });
    requireApplied(skip === enabled);
    return { shareId, trusted: skip };
  },
  'received-share.note': async ({ shareId, note }) => {
    const sameAccount = pinAccount();
    const owner = getDataOwnerGeneration();
    sameAccount();
    await findReceived(share => share.shareId === shareId);
    const value = normalizeProviderShareMemberNote(note);
    sameAccount();
    await saveReceivedShareNote(owner, shareId, value);
    return { shareId, note: value };
  },
  'received-share.refresh-models': async ({ shareId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await findReceived(share => share.shareId === shareId);
    const computer = providerShareAgentDeviceId(shareId);
    sameAccount();
    await retryProviderShareCatalog(computer);
    sameAccount();
    const catalog = await prefetchDeviceProviders(computer);
    if (!catalog) throw new AppActionError('MODELS_UNAVAILABLE', '还是没有读到对方分享的模型，可能是对方电脑不在线。');
    sameAccount();
    return catalog.providers.map(item => ({ name: item.name,
      models: [...new Set(Object.values(item.models).flatMap(list => list?.map(model => model.id) ?? []))] }));
  },
};
