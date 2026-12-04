import type { AttachedFile } from '@/lib/fileTypes';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { buildUserProvider, chatEligibleSourcesForModel, connectedProvidersForAgent, getModel, isModelSelectableForNewRoute, reconcileInvocationEffort, type PiReasoningEffort, type ProviderView } from '@cindy/model-providers';
import { isDeviceModelVisible } from '@/lib/providerModels';
import { createWorkerLabel } from '../workerLabel';
import * as draftStore from '@/state/newMakerDraft';
import type { CollabDraft } from '@/state/newMakerDraft';
import * as workdirModelMemory from '@/state/workdirModelMemory';
import { attachedSourceRouteForPluginEngine } from '../../model-groups/sourceRouteProviders';
import { isPluginEnginePermissionModeId } from '../../../../shared/pluginEngines';
import { resolveSessionExecutionSelection } from '../../../../main/maker-ipc/sessionExecutionSelection';
import * as draftEffort from '../newMakerDraftModelPrefs';
import { resolveDeviceLinkSubmission } from '../deviceLinkCreateArgs';
import {
  classifyRemoteWorktreeDiscardFailure,
  getRemoteWorktreeCleanupPendingMessage,
  parseRemoteWorktreeCreateResult,
  precreateRemoteDraftWorktree,
  RemotePrecreatedWorktreeOwnerChangedError,
  isRemotePrecreatedWorktreeOwnerChangedError,
  __testing as precreatedWorktreeTesting,
} from '../remotePrecreatedWorktree';
import { prepareLocalGoalWorktree } from '../localGoalWorktree';
import { create as createSessionViaIpc } from '@/lib/sessionService';
import type { Effort } from '@/lib/userPreferences.types';
import type { AgentSkillCommand } from '@cindy/maker-core';
import { plainTextToTiptapDoc, type BuiltInSkillDraftIntent } from '@/lib/composerDraftStore';
import { leadingSlashInvocation, rebaseInlineRangesAfterSlashCommandRewrite, rewriteBuiltInSkillDraftForSend } from '@/lib/slashCommands';
import { deviceDisplayName } from '@/lib/deviceName';
import { isSharedTaskPeer, sharedTaskHostPeer } from '@cindy/device-link';
import { controlledComputerSupportsRemoteAgent, selectControlledTaskAgentDevices } from '@/lib/controlledTaskAgentLocation';
import { modelCatalogKey } from '../../../../shared/controlledModelCatalog';
import { DraftDirectoryRecovery, type DraftDirectoryRecoveryContext } from '../draftDirectoryRecovery';
import { getRemoteCreateEngineErrorMessage } from '@/lib/remoteCapabilityNotices';
import { extractIpcError } from '@/utils/ipcError';
import { createIpcError } from '../../../../shared/ipc-errors';
import { dbToMakerAgentKind, normalizeDbAgentKind } from '../../../../shared/agentKindConversion';
import { askPluginModelRoute, writePluginModelRouteNote } from '../pluginModelRoute';
import { recallAgentDeviceSelection } from '../agentDeviceDraftMemory';
import { filterHealthyDraftProviders, resolveDraftProviderForModel } from '../../../../shared/draftModelCalibration';
import type { GhostStartTaskRouteResult } from '../../../../shared/ghost';
import { sshModel, sshNativeCodexProvider } from './sshModelFixtures';
import type { ModelGroupResolveResult, ModelGroupsConfig } from '../../../../shared/modelGroups';
import { buildUserMessageAttachmentPayload } from '@/lib/messageAttachmentPayload';
import { buildTaskCreationPreview, createRemoteSessionForPreview, previewRemoteCreation } from '../remoteSessionHandoff';
import {
  pluginEnginePermissionMode,
  pluginEngineSessionCreateFields,
  resolveActivePluginEngine,
  type ActivePluginEngine,
  type PluginEngineSelection,
} from '@/lib/pluginEngineSelection';
import { checkDraftBranchBeforeStart } from '../newMakerDraftBranchCheck';
import { alternateDraftModelFor, applyAlternateDraftModel, setAlternateDraftModel, type AlternateDraftModel } from '../alternateDraftModel';
import { isExcludedDraftFallback, modelGroupOwnerDevice } from '../../model-groups/draftModelGroupRouting';
import { implicitSourceRouteSelection, resolveDraftPluginSourceRoute } from '../../model-groups/sourceRouteProviders';

vi.mock('@/lib/makerTransport', () => ({ makerApiFor: vi.fn() }));
const remoteProjectsStore = vi.hoisted(() => ({
  pinSessionOrigin: vi.fn(), setPendingFirstSend: vi.fn(), setPendingTitlePreview: vi.fn(),
  clearPendingTitlePreview: vi.fn(), clearPendingFirstSend: vi.fn(), setCreationPreview: vi.fn(),
  getCreationPreview: vi.fn(() => ({})), clearCreationPreview: vi.fn(),
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({ getSessionDeviceId: vi.fn(), remoteProjectsStore }));
vi.mock('@/lib/sessionStartingStore', () => ({ markSessionStarting: vi.fn() }));

// Execute the route's actual effort derivation and complete submission callbacks,
// without mounting unrelated home panels. External services and initial React state
// are fixtures; derivation, submit bodies, IPC adapter and Main admission stay real.
const source = ts.createSourceFile('NewMakerDraftRoute.tsx', readFileSync(
  resolve(__dirname, '../NewMakerDraftRoute.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks: Record<string, ts.Expression> = {};
const routeDeclarations: string[] = [];
const worktreeDeclarations: string[] = [];
const pluginEngineDeclarations: string[] = [];
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.initializer && node.name.getText(source) === 'sourcePinnedForRouting') {
    callbacks.sourcePinnedForRouting = node.initializer;
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
    && ['effectiveWtEnabledForDraft', 'wtEffectiveSourceBranch', 'wtSourceReady'].includes(node.name.text)) {
    worktreeDeclarations.push(`const ${node.getText(source)};`);
  }
  if (ts.isBinaryExpression(node) && node.left.getText(source) === 'wtRef.current') {
    worktreeDeclarations.push(`${node.getText(source)};`);
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
    && ['controlledModelRoute', 'deviceLinkRemoteAgentSupported', 'effectiveAgentDeviceId', 'remoteAgentDevices', 'catalogDeviceId'].includes(node.name.text)) {
    routeDeclarations.push(`const ${node.getText(source)};`);
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
    && ['draft', 'pluginEnginesAllowed', 'rememberedPluginEngineDeviceId'].includes(node.name.text)) {
    pluginEngineDeclarations.push(`const ${node.getText(source)};`);
  }
  if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)) {
    const name = ts.isIdentifier(node.name) ? node.name.text : '';
    if (['handleUnifiedDraftSelect', 'createSession', 'openProvisionalDraftTask', 'sendWithPluginEngine', 'handleSend', 'handleCreateGoal', 'handleWtReturnToMain', 'localDraftEffort', 'draftSeedSelection', 'draftInitialEffort', 'targetSelectableProviders', 'pluginEnginesProps', 'modelGroupsProps', 'rememberCreatedWorkspace', 'latestLocalWorkdirChoice', 'buildRestoredWorkdirChoicePlan', 'prepareLocalWorkdirModelRestore'].includes(name)) {
      callbacks[name] = node.initializer.arguments[0];
    }
  }
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect'
    && node.arguments[0]?.getText(source).includes('fallbackUnavailableVendor(')) {
    callbacks.catalogRefresh = node.arguments[0];
  }
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect'
    && node.arguments[0]?.getText(source).includes('pendingWorkdirRestoreRef.current')) {
    callbacks.deferredWorkdirRestore = node.arguments[0];
  }
  if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(source) === 'CreateWorkerPopover') {
    for (const prop of node.attributes.properties) {
      if (!ts.isJsxAttribute(prop) || !prop.initializer || !ts.isJsxExpression(prop.initializer)) continue;
      const name = prop.name.getText(source);
      if (prop.initializer.expression && ['onCreate', 'pluginEnginesEnabled'].includes(name)) {
        callbacks[name] = prop.initializer.expression;
      }
    }
  }
  ts.forEachChild(node, visit);
}
visit(source);
const worktreeSnapshotCode = ts.transpileModule(worktreeDeclarations.join('\n') + '\nwtRef.current;', {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const pluginEngineSelectionCode = ts.transpileModule(pluginEngineDeclarations.join('\n') + '\nrememberedPluginEngineDeviceId;', {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

const collabBuilder = source.statements.find((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'draftEnableOrcaOptions');
if (!collabBuilder) throw new Error('Draft collaboration builder missing');
const collabBuilderCode = ts.transpileModule(`${collabBuilder.getText(source)}; draftEnableOrcaOptions`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const executableCache = new Map<string, string>();
function executable(name: string) {
  const cached = executableCache.get(name);
  if (cached !== undefined) return cached;
  if (!callbacks[name]) throw new Error(`NewMakerDraftRoute.${name} callback missing`);
  const code = ts.transpileModule(`(${callbacks[name].getText(source)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  executableCache.set(name, code);
  return code;
}

// 补足首页输入阶段：真实 typing callback 建本地临时任务，但尚未选路时不能调用预热。
it.each(['direct', 'saved route', 'implicit route', 'changed during create'] as const)(
  'respects the current routing selection before provisional prewarm (%s)', async (kind) => {
    const args = { id: 'draft', agentKind: 'codex', model: 'gpt', effort: '', permissionMode: 'default', providerId: 'old-b' };
    const renderedDraft = { modelGroup: null as null | { type: 'route'; id: string } };
    let currentDraft = renderedDraft;
    const provisionalDraftRoutingRef = { current: { draft: renderedDraft, awaitingRoute: kind === 'saved route' || kind === 'implicit route' } };
    let finishCreate!: (row: { id: string; workingDir: string }) => void;
    const created = new Promise<{ id: string; workingDir: string }>(resolve => { finishCreate = resolve; });
    const ensureProvisionalDraftTask = vi.fn(() => created);
    const prewarmSession = vi.fn();
    const setSessionRuntime = vi.fn();
    const open = runInNewContext(executable('openProvisionalDraftTask'), {
      provisionalDraftArgsRef: { current: args }, provisionalDraftRoutingRef,
      getDraft: () => currentDraft,
      canOpenProvisionalDraftTask: () => true,
      ensureProvisionalDraftTask, provisionalDraftTaskId: () => args.id,
      provisionalDraftTaskGeneration: () => 1, provisionalSeededKeyRef: { current: null },
      makerChatStore: { setSessionRuntime, prewarmSession }, dbToMakerAgentKind,
      refreshProvisionalTitle: vi.fn(), getComposerDraftPresence: () => true,
      armProvisionalEmptyCheck: vi.fn(), NEW_MAKER_DRAFT_KEY: 'draft',
    });
    open();
    if (kind === 'changed during create') currentDraft = { modelGroup: { type: 'route', id: 'new-choice' } };
    finishCreate({ id: args.id, workingDir: '/virtual/project' });
    await created;
    expect(ensureProvisionalDraftTask).toHaveBeenCalledWith(args);
    expect(setSessionRuntime).toHaveBeenCalledOnce();
    expect(prewarmSession.mock.calls).toEqual(kind === 'direct'
      ? [[args.id, args.model, args.effort, args.permissionMode, '/virtual/project']] : []);
  },
);

// #7395: execute the actual route wrapper with its real recovery controller.
// Other cases inject createSession, so they cannot observe this error handoff.
// Minimal input: one local create rejected with the picker authorization code.
// Tier: existing submission/permission integration fixture; no new source scan.
it('passes the current create failure to directory recovery before returning null', async () => {
  const context: DraftDirectoryRecoveryContext = {
    scopeId: 'draft-id', ownerId: 'fixture', ownerGeneration: 1,
    workingDir: '/virtual/project', writableDirs: ['/virtual/linked'],
    remoteHostId: null, deviceLinkDeviceId: null, agentDeviceId: null,
  };
  const recovery = new DraftDirectoryRecovery(() => context, async () => ({ success: true, path: null }));
  const error = createIpcError('WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED', 'Picker proof required');
  const handled = { current: false };
  const currentError = { current: null as unknown };
  const create = runInNewContext(executable('createSession'), {
    directoryRecoveryRef: { current: recovery }, createSessionErrorRef: currentError,
    createSessionErrorHandledRef: handled, takeProvisionalDraftTask: async () => null,
    createSessionRow: async (_args: unknown, onError: (value: unknown) => void) => { onError(error); return null; },
    log: { warn: vi.fn() },
  });
  expect(await create({ id: context.scopeId, workingDir: context.workingDir, writableDirs: [...context.writableDirs] })).toBeNull();
  expect(currentError.current).toBe(error);
  expect(handled.current).toBe(true);
  expect(recovery.getSnapshot()?.phase).toBe('required');
});

const modelId = 'qwen3:8b';
const providerId = 'custom:cindy-local-ollama';
const goalLimits = { maxTurns: 3, budgetTokens: null, noProgressLimit: null };
function provider(id = providerId, efforts: PiReasoningEffort[] = []): ProviderView {
  const configured = buildUserProvider({
    id: id.replace(/^custom:/, ''), name: id, auth: { method: 'none' },
    runtimes: { pi: { baseUrl: 'http://127.0.0.1:11434/v1', wireProtocol: 'openai-chat',
      models: [{ id: modelId, name: modelId, reasoning: efforts.length > 0,
        ...(efforts.length ? { reasoningEfforts: efforts } : {}) }],
    } },
  });
  // Tests may use another connection ID; the route must honor that exact ID.
  return { ...configured, id, connected: true } as ProviderView;
}

async function submit(options: {
  entry?: 'send' | 'goal';
  createFailure?: boolean;
  sourceBranch?: string;
  defaultSourceBranch?: string;
  returnFromExistingWorktree?: boolean;
  checkoutBusy?: boolean;
  worktreeEnabled?: boolean;
  pluginRoute?: () => Promise<GhostStartTaskRouteResult>;
  /** 选了模型组：发送时解析出的结果。 */
  modelGroupRoute?: ModelGroupResolveResult;
  /** 底栏给这个任务单独调过的推理强度(键 = 设备 id + 换行 + 路由 id)。 */
  routeTaskEffort?: { key: string; effort: string };
  /** 这台电脑的路由配置里有供应商路由展开出来的路由；草稿没有记着任何路由。 */
  sourceRoutes?: ModelGroupsConfig;
  /** 草稿那台电脑的模型目录读到哪一步；默认 ready。 */
  remoteModelListStatus?: 'ready' | 'loading' | 'error';
  rememberedPluginEngineDeviceId?: string;
  localAlternate?: boolean;
  effort?: Effort;
  submittedEffort?: Effort;
  model?: string;
  providers?: ProviderView[];
  backendProviders?: ProviderView[];
  providerId?: string;
  agentKind?: 'pi' | 'codex' | 'claude-code';
  remoteHostId?: string;
  agentDeviceId?: string;
  catalogHostDeviceId?: string;
  authCatalogKey?: string;
  message?: string;
  files?: AttachedFile[];
  builtInSkillIntent?: BuiltInSkillDraftIntent;
  skills?: AgentSkillCommand[];
  worktreeSkills?: AgentSkillCommand[];
  deviceId?: string;
  deviceName?: string;
  navigate?: (path: string, options: unknown) => void;
  onPreview?: (params: { remoteSessionId: string }, title: unknown, message: { clientId: string; createdAt: string; content: string }) => void;
  createLocal?: (body: Record<string, unknown>) => Promise<Record<string, unknown>>;
  sendAccepted?: boolean;
  createRemote?: (id: string) => Promise<{ sessionId: string; workDir: string }>;
  probeRemote?: (id: string) => unknown;
  copyAttachments?: () => Promise<AttachedFile[]>;
  leaveDuringPreflight?: boolean;
  worktreeSkillsAfterCollab?: AgentSkillCommand[];
  collab?: CollabDraft;
  slashCommandRanges?: Array<{ start: number; end: number }>;
  worktree?: {
    enabled: boolean;
    sourceBranch: string;
    confirmedIneligible?: boolean | null;
    branchPreferenceReady?: boolean;
    baseRepo?: string | null;
    supportsRecoveryKeyDiscard?: boolean;
    existingWorktreePath?: string;
    existingWorktreeBranch?: string;
  };
  branchSaving?: boolean;
  currentBranch?: string | null;
  displayedBranch?: string | null;
  storage?: Storage;
  dataOwnerId?: string | null;
  latestLocalWorkdirChoice?: workdirModelMemory.WorkdirModelChoice | null;
  rememberCreatedWorkspace?: (...args: unknown[]) => void;
  detectFailure?: boolean;
  gitInstalled?: boolean;
  modelNaming?: boolean;
  switchOwnerDuringNaming?: boolean;
  /** 首条 / 目标文案推导出的标题预览；默认算不出预览。 */
  titlePreview?: string;
  /** 被控端 create-session 回包里没有会话 id。 */
  remoteCreateEmpty?: boolean;
  localModelIssueText?: string;
  activeModelGroup?: { type: 'route'; id: string; deviceId?: string } | null;
  activePluginEngine?: ActivePluginEngine | null;
  dlPluginEngine?: PluginEngineSelection | null;
  workingDir?: string;
  finishPluginCheckout?: (request: { name: string; sourceBranch: string }) => Promise<void>;
  onFirstSend?: () => void;
} = {}) {
  const providers = options.providers ?? [provider()];
  const backend = options.backendProviders ?? providers;
  const agentKind = options.agentKind ?? 'pi';
  const selectedProviderId = options.providerId ?? providerId;
  const selectedModel = options.model ?? modelId;
  const localAlternate: AlternateDraftModel | null = options.localAlternate ? {
    ownerGeneration: 1,
    pageKey: 'draft',
    vendor: agentKind === 'claude-code' ? 'cc' : agentKind,
    prefs: { model: selectedModel, providerId: selectedProviderId, effort: options.effort ?? 'medium' },
    fast: false,
    favoriteUid: null,
    agentDevice: options.agentDeviceId ? { deviceId: options.agentDeviceId, name: options.agentDeviceId } : null,
  } : null;
  const chatPrefs = Object.freeze({ effort: options.effort ?? 'medium' });
  const errors: unknown[] = [];
  let currentOwner = true;
  const resolveTaskWorktreeName = vi.fn(async (_text: string, fallback: string) => {
    if (!options.modelNaming) return fallback;
    await Promise.resolve();
    if (options.switchOwnerDuringNaming) currentOwner = false;
    return 'fix-task';
  });
  const availableProviders = (agent: 'pi' | 'codex' | 'claude-code') =>
    backend.filter(p => p.connected).map(p => ({ id: p.id, name: p.name,
      models: (p.models[agent] ?? []).map(m => m.id),
      effortMetaByModel: Object.fromEntries((p.models[agent] ?? []).map(m => [m.id, m])),
    }));
  const routing = {
    availability: {
      pi: availableProviders('pi'), codex: availableProviders('codex'),
      'claude-code': availableProviders('claude-code'),
    },
    resolveDefaultProviderIdForModel: () => selectedProviderId,
  };
  const admit = (selection: Parameters<typeof resolveSessionExecutionSelection>[0]['selection']) =>
    resolveSessionExecutionSelection({ selection, availableAgents: [agentKind],
      availableModels: backend.flatMap(p => p.models[agentKind] ?? []),
      providerRouting: routing, hasCindyAiApiKey: false });
  const ipcCreate = vi.fn(async (body) => {
    if (options.createFailure) throw new Error('fixture create failed');
    if (options.createLocal) return options.createLocal(body);
    if (options.activePluginEngine) {
      if (body.localPluginWorktree) await options.finishPluginCheckout?.(body.localPluginWorktree);
      return { ...body, workingDir: body.localPluginWorktree ? worktreePath : body.workingDir ?? '/isolated/dialogue',
        worktreePath: body.localPluginWorktree ? worktreePath : null };
    }
    return { ...body, ...admit(body), id: 'created', workingDir: '/isolated/dialogue' };
  });
  const setGoal = vi.fn(async () => {
    // Goal starts from the newly persisted selection rather than receiving an
    // independent effort argument. Exercise admission on that creation result.
    admit(await ipcCreate.mock.results[0].value);
  });
  // Real renderer adapter forwards to the simulated IPC transport, whose receiving
  // side runs Main's production admission. No real database or user profile is opened.
  // Synthetic IPC paths; no filesystem is touched by these renderer fixtures.
  const baseRepo = '/fixture/repo';
  const worktreePath = '/fixture/repo/.cindy-worktrees/creator';
  const hasWorktree = options.worktree?.enabled ?? options.worktreeSkills !== undefined;
  const detectCwd = vi.fn(async () => {
    if (options.detectFailure) throw new Error('fixture probe failed');
    const gitInstalled = options.gitInstalled ?? true;
    return { gitInstalled, isGitRepo: gitInstalled, isInsideWorktree: !!options.worktree?.existingWorktreePath,
      repoRoot: gitInstalled ? baseRepo : undefined, currentBranch: gitInstalled ? (options.currentBranch === null ? undefined : options.currentBranch ?? 'main') : undefined };
  });
  let worktreeSkills = options.worktreeSkills;
  const listAgentSkills = vi.fn(async (_agent, params) => ({ success: true,
    skills: params?.workingDir === worktreePath ? worktreeSkills : options.skills ?? [],
  }));
  const createNote = vi.fn(async () => ({}));
  const invokeRemote = vi.fn(async (_deviceId, channel, args) => {
    if (channel === 'worktree:detect-cwd') return detectCwd();
    if (channel === 'maker:list-agent-skills') return listAgentSkills(args[0], args[1]);
    if (channel === 'maker:list-agent-commands') return { success: true, commands: [] };
    if (channel === 'worktree:create') return { ok: true,
      meta: { ...args[0], path: worktreePath, branch: 'cindy/creator', createdAt: new Date().toISOString() } };
    if (channel === 'local-db:sessions:get' && options.probeRemote) return options.probeRemote(args[0]);
    if (channel === 'maker:create-session' && options.createRemote) return options.createRemote(args[0].id);
    if (channel === 'maker:create-session') {
      if (options.remoteCreateEmpty) return null;
      return { sessionId: args[0].id ?? 'remote-created', workDir: args[0].workingDir };
    }
    throw new Error(`Unexpected remote invoke: ${channel}`);
  });
  const enableOrca = vi.fn(async () => {
    worktreeSkills = options.worktreeSkillsAfterCollab;
    return { workerSessionId: 'worker' };
  });
  const createWorktree = vi.fn(async () => ({ ok: true as const, meta: { path: worktreePath, branch: 'cindy/creator' } }));
  precreatedWorktreeTesting.setLedgerApi({
    list: async () => ({ records: [], storageReadable: true }),
    register: async () => ({ persisted: true }),
    forget: async () => ({ persisted: true }),
  });
  const localStorageStub = options.storage ?? { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  vi.stubGlobal('localStorage', localStorageStub);
  vi.stubGlobal('window', {
    localStorage: localStorageStub,
    electronAPI: {
      worktreeDetectCwd: detectCwd,
      deviceLink: { invoke: invokeRemote },
      worktreeCreate: createWorktree,
      ghosts: { routeNewTask: options.pluginRoute },
      localDb: { sessions: { create: ipcCreate }, messages: { list: async () => [{ role: 'user', createdAt: '2026-10-31T00:00:00.000Z' }], create: createNote } }, maker: {
      enableOrca,
      setGoal, listAgentSkills,
      listDesktopCommands: async () => ({ success: true, commands: [] }),
      listAgentCommands: async () => ({ success: true, commands: [] }),
    } },
  });
  const createSession = vi.fn(async (body) => {
    try { return await createSessionViaIpc(body); }
    catch (error) { errors.push(error); return null; }
  });
  const sendMessage = vi.fn(async (_id, _text, model, effort) => {
    // The session sends on the provider it was created with, as setSessionRuntime records it.
    if (!options.activePluginEngine) {
      admit({ model, effort, agentKind, providerId: createSession.mock.calls.at(-1)?.[0]?.providerId ?? selectedProviderId });
    }
    options.onFirstSend?.();
    return options.sendAccepted ?? true;
  });
  let done!: () => void;
  const finished = new Promise<void>(resolve => { done = resolve; });
  let finishWorktree!: () => void;
  const worktreeFinished = new Promise<void>(resolve => { finishWorktree = resolve; });
  const noop = () => {};
  let nextId = 0;
  Object.values(remoteProjectsStore).forEach(spy => spy.mockClear());
  const setPending = vi.fn();
  const setPendingGoal = vi.fn();
  const toastError = vi.fn();
  const toastWarning = vi.fn();
  const clearDraft = vi.fn();
  const refreshDisplayedBranch = vi.fn();
  const setWtExistingWorktree = vi.fn();
  let started = false;
  const activeDraftPage = { current: {} as object | null };
  const checkAndConfirm = vi.fn(async (_vendor, params) => {
    if (options.leaveDuringPreflight) activeDraftPage.current = null;
    return { proceed: options.authCatalogKey === undefined || params.deviceId === options.authCatalogKey };
  });
  const environment = {
    checkDraftBranchBeforeStart, activeDraftPage, extractIpcError,
    setWtExistingWorktree,
    resolveTaskWorktreeName, getWorktreeModelNamingEnabled: () => options.modelNaming ?? false,
    prepareLocalGoalWorktree, RemotePrecreatedWorktreeOwnerChangedError,
    deviceDisplayName, dbToMakerAgentKind, chatEligibleSourcesForModel, askPluginModelRoute, writePluginModelRouteNote, modelCatalogKey,
    controlledModelRoute: { catalogHostDeviceId: options.catalogHostDeviceId },
    // 没选模型组的用例：发送路径不解析、不写说明、不记绑定。
    activeModelGroup: options.activeModelGroup !== undefined
      ? options.activeModelGroup
      : (options.modelGroupRoute && !options.sourceRoutes ? { type: 'route', id: 'r1' } : null),
    // 草稿直接选着供应商路由成员的模型、没记路由：发送时仍按那条路由选成员。
    sourceRoutesImplicit: !!options.sourceRoutes && !options.deviceId,
    modelGroupsConfig: options.sourceRoutes ?? { routes: [] },
    implicitSourceRouteSelection,
    resolveDraftPluginSourceRoute,
    // 底栏给这个任务单独调过的推理强度(按路由记)；用例不传时为没调过。
    routeTaskEffortRef: { current: options.routeTaskEffort ?? null },
    setRouteTaskEffort: vi.fn(),
    // 远程控制草稿由被控那台选；这里直接给出那台(或本机)的选路结果。
    isExcludedDraftFallback, modelGroupOwnerDevice, resolveDraftModelGroup: vi.fn(async () => options.modelGroupRoute ?? null), writeModelGroupRouteNote: noop,
    bindModelGroupSession: vi.fn(), commitModelGroupDecision: vi.fn(), modelGroupLocationName: () => '', keptModelNameForGroupNote: () => '', i18n: { language: 'en' },
    bindDeviceModelGroupSession: vi.fn(async () => undefined), commitDeviceModelGroupDecision: vi.fn(),
    writeDeviceModelGroupRouteNote: vi.fn(), buildModelGroupRouteNote: vi.fn(() => ({ pluginName: 'g', outcome: 'routed', modelName: 'm', source: 'model-group' })),
    activePluginModel: options.pluginRoute ? { pluginId: 'router', pluginName: 'Router', id: 'auto', name: 'Auto' } : null,
    activePluginEngine: options.activePluginEngine ?? null,
    dlPluginEngine: options.dlPluginEngine ?? null,
    setRemoteDraftPluginEngine: vi.fn(),
    pluginEngineSessionCreateFields,
    pluginEnginePermissionMode,
    NO_PROVIDERS: [],
    ensureActiveRemoteSessionSubscription: async () => true,
    setAlternateModel: vi.fn(),
    setAlternateDraftModel,
    localAlternate,
    localModelIssueText: options.localModelIssueText ?? null,
    rememberedPluginEngineDeviceId: runInNewContext(pluginEngineSelectionCode, {
      applyAlternateDraftModel,
      isDeviceLinkDraft: !!options.deviceId,
      effectiveRemoteHostId: options.remoteHostId,
      savedDraft: {
        vendor: agentKind,
        lastByVendor: { [agentKind]: { model: selectedModel, providerId: selectedProviderId, effort: options.effort ?? 'medium' } },
        pluginEngine: options.rememberedPluginEngineDeviceId
          ? { deviceId: options.rememberedPluginEngineDeviceId }
          : null,
      },
      localAlternate,
    }),
    ...draftEffort, getModel, reconcileInvocationEffort, recallAgentDeviceSelection, window, setTimeout, clearTimeout,
    localProviders: providers, draftLocalProviders: providers, localProvidersLoading: false, providers,
    sshCodexDraftHostId: agentKind === 'codex' ? options.remoteHostId : null,
    sshDraftSelection: { model: selectedModel, effort: options.effort ?? 'medium', fastMode: false },
    capabilityAgentKind: agentKind, persistedAgentKind: agentKind,
    calibratedDraftModel: selectedModel, chatPrefs, getProviderModelEffort: () => undefined,
    chatInitialProviderId: selectedProviderId, chatInitialPermissionMode: 'default',
    effectiveSourceId: selectedProviderId,
    sendInFlightRef: { current: false }, directoryRecoveryRef: { current: { isSelecting: () => false } },
    createSessionErrorHandledRef: { current: false },
    effectiveCollab: options.collab ?? { enabled: !!options.worktreeSkillsAfterCollab },
    collabPolicy: { enabled: true }, collabPolicyEligible: true,
    usesDeviceCatalog: !!options.agentDeviceId || !!options.deviceId, deviceLinkInitial: null,
    // 这份 harness 不演「用户为这个目标明确选过某一家来源」的场景;显式选择的场景在
    // newMakerDraftTargetCatalog.test.ts 里。
    explicitDraftProviderId: null,
    isDeviceLinkDraft: !!options.deviceId, isRemoteProjectDraft: !!options.remoteHostId,
    isAgentDeviceDraft: !!options.agentDeviceId, remoteModelListStatus: options.remoteModelListStatus ?? 'ready', remoteDraftState: { status: 'ready' },
    effectiveRemoteHostId: options.remoteHostId, effectiveAgentDeviceId: options.agentDeviceId,
    effectiveWorkingDir: options.workingDir ?? (hasWorktree || options.worktree ? baseRepo : options.remoteHostId ? '/remote/project' : null),
    effectiveExtraDirs: [], effectiveWritableDirs: [], effectiveFastMode: false, effectivePlanMode: false,
    effectiveDeviceLinkDeviceId: options.deviceId, effectiveDeviceLinkDeviceName: options.deviceName ?? options.deviceId,
    catalogDeviceId: modelCatalogKey(options.agentDeviceId ?? options.deviceId, options.catalogHostDeviceId),
    agentCatalogProviders: providers, deviceProvidersLoading: false, deviceProvidersUnsupported: false,
    deviceModelVisibilityOverrides: undefined, isModelSelectableForNewRoute, isDeviceModelVisible,
    matchNavigationCommandName: () => null,
    wtRef: { current: options.worktree
      ? { confirmedIneligible: false, baseRepo, name: 'creator', branchPreferenceReady: true, supportsRecoveryKeyDiscard: true, ...options.worktree }
      : hasWorktree
      ? { enabled: options.worktreeEnabled ?? true, confirmedIneligible: false, baseRepo, name: 'creator', sourceBranch: 'other-branch', branchPreferenceReady: true, supportsRecoveryKeyDiscard: true }
      : { enabled: false, confirmedIneligible: true } },
    wtCheckoutBranchViewRef: { current: { cwd: baseRepo, deviceId: options.deviceId ?? null,
      displayedBranch: options.displayedBranch !== undefined ? options.displayedBranch : 'main', refresh: refreshDisplayedBranch } },
    wtCheckoutBusyRef: { current: options.checkoutBusy ?? false },
    wtPreferenceSavingRef: { current: false }, wtPreferenceAuthorityUnknownRef: { current: false },
    wtBranchPreferenceSavingRef: { current: options.branchSaving ?? false },
    wtBranchPreferenceErrorRef: { current: false },
    getDataOwnerGeneration: () => ({ dataOwnerId: options.dataOwnerId ?? 'fixture' }), dataOwnerId: options.dataOwnerId ?? 'fixture',
    isDataOwnerGenerationCurrent: () => currentOwner,
    markSendInFlight: (value: boolean) => { if (value) started = true; else done(); },
    t: (key: string, values?: { deviceName?: string }) => values?.deviceName ? key + ': ' + values.deviceName : key, authVendor: agentKind,
    vendorAuthGate: { checkAndConfirm },
    localDraftSessionIdRef: { current: 'draft-id' },
    optimisticFirstMessageTitle: () => options.titlePreview ?? null, autoTitleLabels: {},
    remoteProjectsStore,
    createSession, rememberCreatedWorkspace: options.rememberCreatedWorkspace ?? vi.fn(), toastCreateSessionFailed: noop, carryDraftFavoriteAnchorToSession: noop,
    latestLocalWorkdirChoice: options.latestLocalWorkdirChoice ?? null,
    getWorkdirModelChoiceVersion: workdirModelMemory.getWorkdirModelChoiceVersion,
    clearPendingLocalWorkdirModelRestore: vi.fn(),
    makerChatStore: { setSessionRuntime: noop, sendMessage, autoNameSession: noop },
    buildTaskCreationPreview, buildUserMessageAttachmentPayload, createSessionRow: createSession,
    sessionsStore: { patchLocal: noop, setCreationPreview: vi.fn(), getCreationPreview: () => ({}), clearCreationPreview: vi.fn() },
    prepareProvisionalDraftForSend: (args: { id: string }) => args.id,
    markSessionStarting: noop, clearSessionStarting: noop,
    rehomeDraftAttachments: options.copyAttachments ?? (async () => []), getComposerDraft: () => options.builtInSkillIntent
      ? { builtInSkillIntent: options.builtInSkillIntent } : null,
    NEW_MAKER_DRAFT_KEY: 'fixture', rewriteBrowserCommentsFromRehomedFiles: () => [],
    leadingSlashInvocation, rebaseInlineRangesAfterSlashCommandRewrite, rewriteBuiltInSkillDraftForSend, setPending, setPendingGoal,
    rewritePiSkillMessageForSend: async ({ message }: { message: string }) => message,
    clearComposerDraftAndNotify: clearDraft, attachmentState: { clearFiles: vi.fn() },
    resetDraftWorkspaceAfterSend: noop, navigate: options.navigate ?? vi.fn(), setWtCreatingInfo: vi.fn(),
    makeDraftSessionId: () => nextId++ === 0 ? 'remote-created' : `submission-${nextId}`, resolveDeviceLinkSubmission, parseRemoteWorktreeCreateResult,
    recoverPendingRemotePrecreatedWorktrees: vi.fn(async () => ({ storageReadable: true, retained: 0 })),
    registerPendingRemotePrecreatedWorktree: async () => true,
    createRemoteSessionWithPrecreatedWorktree: async ({ invoke, createArgs }: {
      invoke: (channel: string, args: unknown[]) => Promise<{ sessionId: string }>; createArgs: unknown;
    }) => (await invoke('maker:create-session', [createArgs])).sessionId,
    getDraft: () => ({}), flushDraft: noop, patchDraft: vi.fn(), remoteCreationRetryId: () => undefined, rememberRemoteCreationRetry: noop, updateRemoteCreationAttachments: noop, createRemoteSessionForPreview,
    previewRemoteCreation: (...args: Parameters<typeof previewRemoteCreation>) => {
      previewRemoteCreation(...args);
      options.onPreview?.(args[0], args[1], { ...args[2], createdAt: args[0].nowIso });
    },
    commitRemoteSessionHandoff: () => {}, rememberRecoverableHandoff: vi.fn(),
    deliverRecoverableHandoff: (_id: string, deliver: () => Promise<boolean>) => deliver(),
    getBranchName: (name: string) => `cindy/${name}`,
    sessionService: { touchUserSend: async () => {}, get: async () => ({ status: 'active' }), update: async () => {} },
    crossAgentConvertService: { detect: async () => ({ items: [] }) },
    refreshWorktreeForSession: async () => {},
    worktreeCreationStore: { clear: finishWorktree, set: (_id: string, state: { status: string }) => {
      if (state.status === 'failed') finishWorktree();
    } },
    saveComposerDraft: vi.fn(),
    setDraftPermissionOverride: vi.fn(),
    draftEnableOrcaOptions: () => ({}), createDeferredUiAssignment: () => undefined,
    isOmittedHostAcpCollabIncompatibleWithLead: draftStore.isOmittedHostAcpCollabIncompatibleWithLead,
    rememberDeferredUiAssignment: () => {}, getCurrentRoutePath: () => '/elsewhere',
    dispatchDeferredUiAssignment: async () => {},
    isRemotePrecreatedWorktreeOwnerChangedError,
    isRemotePrecreatedWorktreeCleanupPendingError: () => false,
    classifyRemoteWorktreeDiscardFailure,
    getRemoteWorktreeCleanupPendingMessage,
    // The real two-step precreation, over an in-memory cleanup ledger.
    precreateRemoteDraftWorktree, makeRemoteWorktreeProgress: () => ({ start: noop, named: noop, end: noop }),
    showWorktreeError: (error: unknown) => errors.push(error),
    getRemoteWorkingDirErrorMessage: () => null, getRemoteCreateEngineErrorMessage,
    emitAutoTitlePreview: vi.fn(), emitAutoTitlePreviewCleared: noop, restoreRemoteOptimisticDraft: vi.fn(),
    normalizeAutoTitle: () => options.titlePreview ?? null,
    isLocalGoalWorktreeCleanupPendingError: () => false,
    plainTextToTiptapDoc, excludeCommentScreenshots: (files: AttachedFile[] = []) => files,
    log: { warn: (...args: unknown[]) => errors.push(args), error: (...args: unknown[]) => errors.push(args) },
    toast: { error: toastError, warning: toastWarning },
  };
  if (options.defaultSourceBranch) {
    const worktreeState = {
      wtRef: {}, wtEnabled: true, wtOneOff: null, wtExistingWorktree: null,
      wtUseMainOnce: false, wtName: 'creator', wtBaseRepo: baseRepo,
      wtSourceBranch: options.sourceBranch ?? '', wtBranchPreferenceReady: true,
      wtBranchPreferenceSaving: false, wtPreferenceSaving: false,
      wtSupportsRecoveryKeyDiscard: true, wtConfirmedIneligible: false,
      effectiveDeviceLinkDeviceId: options.deviceId,
      wtDefaultSource: { baseRepo, deviceId: options.deviceId ?? null, sourceBranch: options.defaultSourceBranch },
    };
    if (options.returnFromExistingWorktree) {
      const existingWorktree = { path: worktreePath, branch: 'feature' };
      const state = { ...worktreeState, wtExistingWorktree: existingWorktree as typeof existingWorktree | null };
      runInNewContext(executable('handleWtReturnToMain'), {
        setWtExistingWorktree: (value: null) => { state.wtExistingWorktree = value; },
        setWtOneOff: (value: null) => { state.wtOneOff = value; },
        setWtUseMainOnce: (value: boolean) => { state.wtUseMainOnce = value; },
      })();
      environment.wtRef.current = runInNewContext(worktreeSnapshotCode, state);
    } else {
      environment.wtRef.current = runInNewContext(worktreeSnapshotCode, worktreeState);
    }
  }
  if (options.collab) {
    environment.draftEnableOrcaOptions = runInNewContext(collabBuilderCode, {
      ...environment, connectedProvidersForAgent, isModelSelectableForNewRoute, createWorkerLabel,
    });
  }
  const localDraftEffort = runInNewContext(executable('localDraftEffort'), environment)();
  // 目标目录里可选的型号清单(按新路由准入 + 被控端自己的显示/隐藏过滤)。
  const targetSelectableProviders = runInNewContext(
    executable('targetSelectableProviders'), environment)();
  // The route resolves the seeded pair and the effort of the final provider/model
  // in two steps; compose them the way the route does.
  const seeded = runInNewContext(executable('draftSeedSelection'), {
    ...environment, targetSelectableProviders, filterHealthyDraftProviders, resolveDraftProviderForModel,
  })();
  const selection = {
    model: seeded?.model ?? environment.calibratedDraftModel,
    effort: runInNewContext(executable('draftInitialEffort'), {
      ...environment, localDraftEffort, draftSeedSelection: seeded, targetSelectableProviders,
      draftInitialModel: seeded?.model ?? environment.calibratedDraftModel,
      // 这份 harness 不演「被控端快照里记着档位」的场景;档位相关场景在
      // newMakerDraftTargetCatalog.test.ts 的 effortOf 里。
      deviceDraftDefaults: null,
    })(),
  };
  Object.assign(environment, {
    draftInitialModel: selection.model,
    draftInitialEffort: selection.effort,
    sendWithPluginEngine: runInNewContext(executable('sendWithPluginEngine'), environment),
  });
  const callback = runInNewContext(executable(options.entry === 'goal' ? 'handleCreateGoal' : 'handleSend'), environment);
  try {
    if (options.entry === 'goal') {
      try { await callback('hello goal', goalLimits); }
      catch (error) { errors.push(error); }
    } else {
      await callback(options.message ?? 'hello', selectedModel, options.submittedEffort ?? selection.effort ?? '',
        'default', options.files ?? [], [], { providerId: selectedProviderId, slashCommandRanges: options.slashCommandRanges });
    }
    if (started) await finished;
    if (hasWorktree && !options.activePluginEngine && createSession.mock.calls.length) await worktreeFinished;
    return { createSession, ipcCreate, createWorktree, sendMessage, setGoal, errors, environment, setPending, setPendingGoal, toastError, toastWarning, clearDraft, refreshDisplayedBranch, detectCwd, listAgentSkills, invokeRemote, enableOrca, createNote, checkAndConfirm, remoteProjectsStore };
  } finally { vi.unstubAllGlobals(); }
}

describe('homepage submission to Main admission and first-message handoff', () => {
  // #14211, unit: exercise the real ordinary/goal submit callbacks after a confirmed
  // deletion, even if a catalog later offers the exact same source ID again.
  // The existing unavailable-source cases only covered missing catalog entries.
  it.each(['send', 'goal'] as const)('requires explicit reselection before %s even when the source reappears', async entry => {
    const issue = draftEffort.savedDraftModelIssue({
      agent: 'pi', model: modelId, providerId, selectionPending: true,
      engineAvailable: true, enginesLoaded: true, enginesLoading: false,
      providers: [provider()], providersLoading: false, providersLoadFailed: false,
    });
    expect(issue).toBe('source');
    const result = await submit({ entry, localModelIssueText: issue ? `savedModel.${issue}` : undefined });
    expect(result.ipcCreate).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.setGoal).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
  });
  it.each(['send', 'goal'] as const)('keeps the draft when the saved route blocks %s', async (entry) => {
    const result = await submit({ entry, localModelIssueText: 'Saved engine unavailable' });
    expect(result.ipcCreate).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
    if (entry === 'send') expect(result.toastWarning).toHaveBeenCalledWith('Saved engine unavailable');
    else expect(result.errors).toMatchObject([{ message: 'Saved engine unavailable' }]);
  });

  it('distinguishes a loading catalog, missing engine, missing source, and missing model', () => {
    const source = provider();
    const input = {
      agent: 'pi' as const, model: modelId, providerId,
      engineAvailable: true, enginesLoaded: true, enginesLoading: false,
      providers: [source], providersLoading: false, providersLoadFailed: false,
    };
    expect(draftEffort.savedDraftModelIssue({ ...input, providersLoading: true, providers: [] })).toBe('loading');
    expect(draftEffort.savedDraftModelIssue({ ...input, engineAvailable: false })).toBe('engine');
    expect(draftEffort.savedDraftModelIssue({ ...input, providersLoadFailed: true, providers: [] })).toBe('checkFailed');
    expect(draftEffort.savedDraftModelIssue({ ...input, providers: [{ ...source, id: 'other-source' }] })).toBe('source');
    expect(draftEffort.savedDraftModelIssue({ ...input, providers: [{ ...source, models: { pi: [] } }] })).toBe('model');
    expect(draftEffort.savedDraftModelIssue(input)).toBeNull();
  });

  // PR #11698: a restored remote engine is absent from the initial catalogue.
  // Exercise both real submission callbacks in the existing unit fixture. Other
  // catalogue cases use built-in engines and cannot catch this fallback.
  it.each(['send', 'goal'] as const)('preserves %s while the selected remote plugin engine is unresolved', async (entry) => {
    const result = await submit({ entry, rememberedPluginEngineDeviceId: 'engine-computer' });
    expect(result.createSession).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.setGoal).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
    if (entry === 'send') expect(result.toastWarning).toHaveBeenCalledWith('newChat.pluginEngines.unavailable');
    else expect(result.errors[0]).toMatchObject({ message: 'newChat.pluginEngines.unavailable' });
  });
  // After moving the draft to another task computer, plugin engines are outside
  // that composer's scope. A formerly selected one must not block its route.
  it.each(['send', 'goal'] as const)('allows %s after switching the task computer with a remembered plugin engine', async (entry) => {
    const result = await submit({ entry, deviceId: 'task-computer', rememberedPluginEngineDeviceId: 'engine-computer' });
    expect(result.invokeRemote).toHaveBeenCalledWith('task-computer', 'maker:create-session', [expect.objectContaining({ agentKind: 'pi' })]);
  });
  // Cloud status gap 5 / unit: real send and goal callbacks receive a create
  // refusal for a named target. Guidance must name that computer before sending or setting the goal.
  it.each(['send', 'goal'] as const)('names the computer with no engine during %s', async (entry) => {
    const result = await submit({
      entry, deviceId: 'task-computer', deviceName: 'Fixture Tower',
      createRemote: async () => { throw new Error('[PRECONDITION_FAILED] binary_not_ready: No Agent engine is available'); },
    });
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.setGoal).not.toHaveBeenCalled();
    if (entry === 'send') expect(result.toastError).toHaveBeenCalledWith('logic.errors.remoteEngineMissingOnDevice: Fixture Tower');
    else expect(result.errors.at(-1)).toMatchObject({ message: 'logic.errors.remoteEngineMissingOnDevice: Fixture Tower' });
  });

  it.each([
    { name: 'task-computer', reason: 'binary_not_ready', expected: 'logic.errors.remoteEngineMissing' },
    { name: 'Fixture Tower', reason: 'pi_selection_invalid', expected: 'logic.errors.remotePiSelectionInvalidOnDevice: Fixture Tower' },
    { name: 'Fixture Tower', reason: 'MODEL_VISIBILITY_NOT_READY', expected: 'ccAgent.draft.createSessionFailed' },
  ])('shows the correct send recovery for $reason', async ({ name, reason, expected }) => {
    const result = await submit({
      deviceId: 'task-computer', deviceName: name,
      createRemote: async () => { throw new Error('[PRECONDITION_FAILED] ' + reason + ': Could not create the task.'); },
    });
    expect(result.toastError).toHaveBeenCalledWith(expected);
    expect(result.sendMessage).not.toHaveBeenCalled();
  });

  // Choosing a one-task alternate model (for example a built-in model on another
  // agent computer) must mask any stale remote plugin engine stored on savedDraft,
  // instead of blocking submission with newChat.pluginEngines.unavailable.
  it.each(['send', 'goal'] as const)('allows %s when a one-task alternate model overrides a remembered remote plugin engine', async (entry) => {
    const result = await submit({
      entry,
      agentDeviceId: 'agent-computer',
      providers: [provider(providerId, ['medium'])],
      rememberedPluginEngineDeviceId: 'engine-computer',
      localAlternate: true,
    });
    expect(result.toastWarning).not.toHaveBeenCalled();
    expect(result.errors).toEqual([]);
    expect(result.createSession).toHaveBeenCalledTimes(1);
    if (entry === 'send') expect(result.sendMessage).toHaveBeenCalledTimes(1);
    else expect(result.setGoal).toHaveBeenCalledTimes(1);
  });
  // Unit regression: hold both real submission boundaries open. The previous
  // route only opened after both resolved and navigated even after the user left.
  it('opens one task while create and attachments are pending, then sends the displayed message into it', async () => {
    let finishCreate!: (result: { sessionId: string; workDir: string }) => void;
    let finishCopy!: (files: AttachedFile[]) => void;
    let started!: (id: string) => void;
    const arrived = new Promise<string>(resolve => { started = resolve; });
    const navigate = vi.fn();
    const preview = vi.fn();
    const submission = submit({ deviceId: 'host', providers: [provider(providerId, ['medium'])], navigate, onPreview: preview,
      copyAttachments: () => new Promise(resolve => { finishCopy = resolve; }),
      createRemote: id => new Promise(resolve => { finishCreate = resolve; started(id); }),
    });
    const id = await arrived;
    expect(navigate).toHaveBeenCalledExactlyOnceWith(`/cc-agent/${id}`, { replace: true });
    const bubble = preview.mock.calls[0][2];
    expect(bubble.content).toBe('hello');
    finishCreate({ sessionId: id, workDir: '/remote' });
    finishCopy([]);
    const result = await submission;
    expect(result.errors).toEqual([]);
    expect(result.sendMessage.mock.calls).toEqual([[id, 'hello', expect.anything(), expect.anything(),
      'default', '/remote', [], [], expect.objectContaining({
        firstMessageIdentity: { clientId: bubble.clientId, createdAt: bubble.createdAt },
      })]]);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(result.environment.rememberCreatedWorkspace).toHaveBeenCalledOnce();
  });

  it('sends once to the confirmed host task after losing the create acknowledgement', async () => {
    const createRemote = vi.fn(async () => { throw new Error('[DEVICE_LINK_TIMEOUT]'); });
    const result = await submit({ deviceId: 'host', providers: [provider(providerId, ['medium'])], createRemote,
      probeRemote: id => ({ id, workingDir: '/recovered', status: 'active' }),
    });
    expect(result.errors).toEqual([]);
    expect(createRemote).toHaveBeenCalledTimes(1);
    expect(result.sendMessage).toHaveBeenCalledTimes(1);
    expect(result.sendMessage.mock.calls[0][0]).toBe('remote-created');
    expect(result.environment.rememberRecoverableHandoff).toHaveBeenCalledWith('remote-created', 'message', 'hello', undefined);
  });

  it('returns a rejected first message to editing without sending it or opening another task', async () => {
    const navigate = vi.fn();
    const file: AttachedFile = { id: 'notes', name: 'notes.txt', path: '/notes.txt', ext: 'txt',
      size: 4, category: 'text', mimeType: 'text/plain' };
    const result = await submit({ deviceId: 'host', navigate, files: [file],
      createRemote: async () => { throw new Error('[INVALID_ARGS]'); },
    });
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.environment.rememberCreatedWorkspace).not.toHaveBeenCalled();
    const [failure] = result.environment.remoteProjectsStore.setCreationPreview.mock.calls.at(-1)!;
    await failure.editAfterFailure();
    expect(result.environment.rememberRecoverableHandoff).not.toHaveBeenCalled();
    expect(result.environment.restoreRemoteOptimisticDraft).toHaveBeenCalledWith('remote-create-draft-remote-created',
      expect.objectContaining({ text: plainTextToTiptapDoc('hello'), attachments: [file] }));
    expect(navigate).toHaveBeenLastCalledWith('/cc-agent/new',
      { replace: true, state: { remoteCreationRecoveryId: 'remote-created' } });
  });

  it('keeps the current page when the user leaves during the remote readiness check', async () => {
    const navigate = vi.fn();
    const result = await submit({ deviceId: 'host', providers: [provider(providerId, ['medium'])],
      leaveDuringPreflight: true, navigate, createRemote: async id => ({ sessionId: id, workDir: '/remote' }),
    });
    expect(result.sendMessage).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
  });

  // PR #10972 / unit: execute the real submit callbacks with a model reply that
  // arrives after the owner generation changes. Previous cases held the owner
  // fixed, missing old task content creating worktrees/goals in a new account.
  it.each(['send', 'goal'] as const)('stops %s worktree creation after switching accounts during naming', async entry => {
    for (const deviceId of [undefined, 'task-computer']) {
      const result = await submit({ entry, deviceId, modelNaming: true, switchOwnerDuringNaming: true,
        worktree: { enabled: true, sourceBranch: 'main' } });
      expect(result.environment.resolveTaskWorktreeName).toHaveBeenCalledOnce();
      expect(result.createWorktree).not.toHaveBeenCalled();
      expect(result.invokeRemote.mock.calls.some(([, channel]) =>
        channel === 'worktree:create' || channel === 'maker:create-session')).toBe(false);
      expect(result.sendMessage).not.toHaveBeenCalled();
      expect(result.setGoal).not.toHaveBeenCalled();
      if (entry === 'goal') expect(result.createSession).not.toHaveBeenCalled();
    }
  });

  // Remote new tasks briefly showed "Untitled session": the controlled computer
  // broadcasts the new row before answering create-session, and the title preview
  // was registered only after that answer. Unit tier on the real Send/Goal callbacks;
  // earlier cases stubbed the preview store, so its id and timing went unobserved.
  it.each(['send', 'goal'] as const)('registers the %s title preview under the sent id before remote creation', async entry => {
    const result = await submit({ entry, deviceId: 'task-computer', titlePreview: 'hello' });
    const createIndex = result.invokeRemote.mock.calls.findIndex(([, channel]) => channel === 'maker:create-session');
    expect(createIndex).toBeGreaterThanOrEqual(0);
    const sentId = result.invokeRemote.mock.calls[createIndex][2][0].id;
    expect(sentId).toBeTruthy();
    const preview = result.remoteProjectsStore.setPendingTitlePreview;
    expect(preview).toHaveBeenCalledWith(sentId, 'hello', true);
    expect(preview.mock.invocationCallOrder[0])
      .toBeLessThan(result.invokeRemote.mock.invocationCallOrder[createIndex]);
    expect(result.remoteProjectsStore.clearPendingTitlePreview).not.toHaveBeenCalled();
  });

  // Registering before creation adds a failure path the old order never had: when
  // the controlled computer returns no task, the preview must not outlive the attempt.
  it.each(['send', 'goal'] as const)('withdraws the %s title preview when remote creation returns no task', async entry => {
    const result = await submit({ entry, deviceId: 'task-computer', titlePreview: 'hello', remoteCreateEmpty: true });
    const [[previewId]] = result.remoteProjectsStore.setPendingTitlePreview.mock.calls;
    expect(result.remoteProjectsStore.clearPendingTitlePreview).toHaveBeenCalledWith(previewId);
  });

  // PR #10696 / unit: real detached and unborn probes both omit currentBranch.
  // They share this transport shape; exercise Send/Goal on local and linked devices.
  it.each(['send', 'goal'] as const)('allows unnamed branches for %s locally and remotely', async entry => {
    for (const deviceId of [undefined, 'task-computer']) {
      const result = await submit({ entry, deviceId, currentBranch: null, displayedBranch: 'HEAD',
        providers: [provider(providerId, ['medium'])], worktree: { enabled: false, sourceBranch: '' } });
      expect(result.errors).toEqual([]);
      expect(result.toastError).not.toHaveBeenCalled();
      expect(result.detectCwd).toHaveBeenCalledOnce();
      if (!deviceId) expect(result.createSession).toHaveBeenCalledOnce();
      else expect(result.invokeRemote.mock.calls.some(([, channel]) => channel === 'maker:create-session')).toBe(true);
    }
  });

  // #10518 / unit: execute Send/Goal end to end. An external checkout can stale
  // the OFF label; stop handoff and refresh it, independently of source memory.
  it.each([
    ['send', undefined, 'feature/other'], ['send', 'task-computer', 'cindy/other'],
    ['goal', undefined, 'cindy/other'], ['goal', 'task-computer', 'feature/other'],
  ] as const)('retains the draft for %s on %s when the displayed branch changed to %s', async (entry, deviceId, currentBranch) => {
    const result = await submit({ entry, deviceId, providers: [provider(providerId, ['medium'])],
      currentBranch, displayedBranch: 'main', worktree: { enabled: false, sourceBranch: 'main' } });
    expect(result.createSession).not.toHaveBeenCalled();
    expect(result.invokeRemote.mock.calls.some(([, channel]) => channel === 'maker:create-session')).toBe(false);
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.setGoal).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
    expect(result.environment.attachmentState.clearFiles).not.toHaveBeenCalled();
    expect(result.environment.navigate).not.toHaveBeenCalled();
    if (deviceId) {
      expect(result.invokeRemote).toHaveBeenCalledWith(deviceId, 'worktree:detect-cwd', [{ cwd: '/fixture/repo' }]);
    } else {
      expect(result.detectCwd).toHaveBeenCalledWith({ cwd: '/fixture/repo' });
    }
    expect(result.refreshDisplayedBranch).toHaveBeenCalledOnce();
    if (entry === 'send') expect(result.toastError).toHaveBeenCalledWith('ccAgent.draft.branchChanged');
    else expect(String(result.errors[0])).toContain('ccAgent.draft.branchChanged');
  });

  it('submits from the main directory after leaving a linked worktree with the saved default on', async () => {
    const result = await submit({
      defaultSourceBranch: 'feature', returnFromExistingWorktree: true, workingDir: '/fixture/repo',
    });
    expect(result.createWorktree).not.toHaveBeenCalled();
    expect(result.ipcCreate).toHaveBeenCalledWith(expect.objectContaining({ workingDir: '/fixture/repo' }));
    expect(result.sendMessage).toHaveBeenCalledOnce();
  });

  it.each(['send', 'goal'] as const)('rechecks the selected existing worktree branch before %s', async entry => {
    const existingWorktreePath = '/fixture/repo/.cindy-worktrees/existing';
    const worktree = { enabled: false, sourceBranch: '', existingWorktreePath, existingWorktreeBranch: 'feature/selected' };
    const stale = await submit({ entry, worktree, currentBranch: 'feature/moved' });
    expect(stale.detectCwd).toHaveBeenCalledWith({ cwd: existingWorktreePath });
    expect(stale.createSession).not.toHaveBeenCalled();
    expect(stale.clearDraft).not.toHaveBeenCalled();
    const [[refreshSelection]] = stale.environment.setWtExistingWorktree.mock.calls;
    expect(refreshSelection({ path: existingWorktreePath, branch: 'feature/selected' })).toEqual({
      path: existingWorktreePath, branch: 'feature/moved',
    });
    const retry = await submit({ entry, worktree: { ...worktree, existingWorktreeBranch: 'feature/moved' }, currentBranch: 'feature/moved' });
    expect(retry.createSession).toHaveBeenCalledOnce();
    expect(retry.createWorktree).not.toHaveBeenCalled();
  });
  it.each(['send', 'goal'] as const)('does not start %s while an OFF branch choice is still saving', async entry => {
    const result = await submit({ entry, branchSaving: true,
      worktree: { enabled: false, sourceBranch: 'main' } });
    expect(result.createSession).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
    expect(result.detectCwd).not.toHaveBeenCalled();
    if (entry === 'send') expect(result.toastWarning).toHaveBeenCalledWith('ccAgent.draft.deviceStillLoading');
    else expect(String(result.errors[0])).toContain('ccAgent.draft.deviceStillLoading');
  });
  it.each([
    ['send', { currentBranch: null }], ['goal', { detectFailure: true }],
  ] as const)('keeps %s editable when the current branch cannot be verified', async (entry, probe) => {
    const result = await submit({ entry, ...probe, worktree: { enabled: false, sourceBranch: 'main' } });
    expect(result.createSession).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
    if (entry === 'send') {
      expect(result.toastError).toHaveBeenCalledWith('ccAgent.draft.branchChanged');
      expect(result.refreshDisplayedBranch).toHaveBeenCalledOnce();
    }
    else expect(String(result.errors[0])).toContain('ccAgent.draft.branchCheckFailed');
  });

  // 回归: worktree 关闭且页面未确认 Git 仓库/未展示分支(初始探测失败 displayedBranch=null
  // 或无 Git 环境 gitInstalled=false)时，不得用 branchCheckFailed 阻断普通项目任务创建；
  // 已确认 Git 仓库(baseRepo 非空)但复检发现 git 消失仍保持 branchCheckFailed。
  // 生产入口: NewMakerDraftRoute send/goal -> checkDraftBranchBeforeStart; tier: unit。
  it.each(['send', 'goal'] as const)('allows %s when worktree is OFF and initial detectCwd failed with no displayed branch', async entry => {
    const result = await submit({
      entry,
      detectFailure: true,
      displayedBranch: null,
      providers: [provider(providerId, ['medium'])],
      worktree: { enabled: false, sourceBranch: '', confirmedIneligible: null, baseRepo: null },
    });
    expect(result.errors).toEqual([]);
    expect(result.toastError).not.toHaveBeenCalled();
    expect(result.detectCwd).not.toHaveBeenCalled();
    expect(result.createSession).toHaveBeenCalledOnce();
  });

  it('allows ordinary project start when baseRepo was never confirmed and live probe reports git missing, while keeping failure for confirmed repos', async () => {
    const unconfirmed = await submit({
      entry: 'send',
      gitInstalled: false,
      displayedBranch: 'HEAD',
      providers: [provider(providerId, ['medium'])],
      worktree: { enabled: false, sourceBranch: '', confirmedIneligible: null, baseRepo: null },
    });
    expect(unconfirmed.toastError).not.toHaveBeenCalled();
    expect(unconfirmed.createSession).toHaveBeenCalledOnce();

    const confirmed = await submit({
      entry: 'send',
      gitInstalled: false,
      displayedBranch: 'main',
      providers: [provider(providerId, ['medium'])],
      worktree: { enabled: false, sourceBranch: 'main', confirmedIneligible: false, baseRepo: '/fixture/repo' },
    });
    expect(confirmed.createSession).not.toHaveBeenCalled();
    expect(confirmed.toastError).toHaveBeenCalledWith('ccAgent.draft.branchCheckFailed');
  });
  it.each(['send', 'goal'] as const)('waits for the new project branch preference before %s', async entry => {
    const result = await submit({ entry, worktree: {
      enabled: false, sourceBranch: '', branchPreferenceReady: false,
    } });
    expect(result.createSession).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
    if (entry === 'send') expect(result.toastError).toHaveBeenCalledWith('ccAgent.draft.deviceStillLoading');
    else expect(String(result.errors[0])).toContain('ccAgent.draft.deviceStillLoading');
  });
  // #11956 / unit: exercise the real submit callback, not which source block
  // first mentions confirmedIneligible. An explicit ON with incomplete
  // checkout prerequisites must never fall through to ordinary creation.
  it.each([
    ['missing repository', undefined, { baseRepo: null }, 'ccAgent.draft.worktreeMissingRepo'],
    ['unready branch', undefined, { branchPreferenceReady: false }, 'ccAgent.draft.deviceStillLoading'],
    ['unavailable remote recovery', 'task-computer', { supportsRecoveryKeyDiscard: false }, 'ccAgent.draft.deviceStillLoading'],
  ] as const)('preserves the draft and does not create a task for an explicit worktree with %s', async (_scenario, deviceId, state, notice) => {
    const result = await submit({ deviceId, worktree: { enabled: true, sourceBranch: 'main', ...state } });
    expect(result.toastError).toHaveBeenCalledWith(notice);
    expect(result.ipcCreate).not.toHaveBeenCalled();
    expect(result.invokeRemote.mock.calls.some(([, channel]) => channel === 'maker:create-session')).toBe(false);
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
  });
  it.each([
    ['send', undefined], ['goal', undefined], ['send', 'task-computer'], ['goal', 'task-computer'],
  ] as const)('allows %s on %s on the displayed branch with different remembered source and worktree OFF', async (entry, deviceId) => {
    const result = await submit({ entry, deviceId, providers: [provider(providerId, ['medium'])],
      worktree: { enabled: false, sourceBranch: 'remembered-feature' } });
    expect(result.errors).toEqual([]);
    if (deviceId) {
      expect(result.invokeRemote).toHaveBeenCalledWith(deviceId, 'maker:create-session', [expect.objectContaining({ workingDir: '/fixture/repo' })]);
    } else {
      expect(result.createSession).toHaveBeenCalledOnce();
    }
    expect(result.detectCwd).toHaveBeenCalledOnce();
  });
  it.each([
    { confirmedIneligible: true },
    { remoteHostId: 'ssh-host' },
  ])('ignores hidden branch preferences for an ineligible or SSH project: %j', async ({ confirmedIneligible, remoteHostId }) => {
    const result = await submit({ remoteHostId,
      worktree: { enabled: false, sourceBranch: 'cindy/other', confirmedIneligible } });
    expect(result.errors).toEqual([]);
    expect(result.createSession).toHaveBeenCalledOnce();
    expect(result.detectCwd).not.toHaveBeenCalled();
  });
  // Rule C: execute the real default-to-snapshot derivation and submission, not
  // just the chip. Earlier fixtures supplied only an explicit source. Tier: unit.
  it.each([undefined, 'task-computer'])('creates on %s using the derived default unless a source was remembered', async deviceId => {
    for (const sourceBranch of ['', 'remembered-feature']) {
      const result = await submit({ deviceId, message: '/help', worktreeSkills: [], sourceBranch, defaultSourceBranch: 'refs/remotes/origin/main' });
      const request = deviceId
        ? result.invokeRemote.mock.calls.find(([, channel]) => channel === 'worktree:create')?.[2]?.[0]
        : vi.mocked(result.environment.window.electronAPI.worktreeCreate).mock.calls[0]?.[0];
      expect(request?.sourceBranch).toBe(sourceBranch || 'refs/remotes/origin/main');
      expect(result.errors).toEqual([]);
    }
  });

  // Checkout is asynchronous even when worktree is off. The actual send/goal
  // callbacks must retain the draft rather than start a task on the old branch.
  it.each(['send', 'goal'] as const)('does not create a task while checkout is running (%s)', async entry => {
    const result = await submit({ entry, checkoutBusy: true, worktreeEnabled: false, worktreeSkills: [] });
    expect(result.createSession).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
  });

  // #8010 review / unit: execute the route's actual declarations then its submit
  // callback. Earlier fixtures always gave B a local provider/capability marker.
  it('offers and submits a routed source when the task host has no local providers', async () => {
    const devices = [{ deviceId: 'source-a', name: 'A' }];
    const code = ts.transpileModule(`${routeDeclarations.join('\n')}\n({ remoteAgentDevices, effectiveAgentDeviceId, catalogDeviceId });`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    const derive = (agentDeviceId: string | null, modern = true) => runInNewContext(code, {
      draft: { agentDeviceId }, effectiveDeviceLinkDeviceId: 'host-b', effectiveRemoteHostId: undefined,
      deviceLinkHostProviders: [], selectableDevices: [], providerShareDevices: [],
      useModelRouteDevices: () => ({ catalogHostDeviceId: modern ? 'host-b' : undefined, devices }),
      useMemo: (read: () => unknown) => read(), isSharedTaskPeer,
      controlledComputerSupportsRemoteAgent, selectControlledTaskAgentDevices, modelCatalogKey,
    });
    expect(derive(null).remoteAgentDevices).toEqual(devices);
    const selected = derive('source-a');
    expect(selected.effectiveAgentDeviceId).toBe('source-a');
    expect(selected.catalogDeviceId).toBe(modelCatalogKey('source-a', 'host-b'));
    expect(derive(null, false).remoteAgentDevices).toBeUndefined();
    const result = await submit({ deviceId: 'host-b', agentDeviceId: selected.effectiveAgentDeviceId });
    expect(result.errors).toEqual([]);
    expect(result.invokeRemote).toHaveBeenCalledWith('host-b', 'maker:create-session', [expect.objectContaining({ agentDeviceId: 'source-a' })]);
  });
  // 远控草稿与本机草稿均放开插件引擎，并完整透传 ACP Worker 的 agentDeviceId / executionDeviceId。
  it('offers plugin engines on local and device-link drafts and preserves remote ACP locations', async () => {
    const enabled = executable('pluginEnginesEnabled');
    const sharedPeer = sharedTaskHostPeer('st-1', 'peer');
    for (const [device, ssh, expected] of [
      [null, null, true],
      ['peer', null, true],
      [sharedPeer, null, false],
      [null, 'host', false],
    ] as const) {
      expect(
        runInNewContext(enabled, { effectiveDeviceLinkDeviceId: device, effectiveRemoteHostId: ssh, isSharedTaskPeer }),
      ).toBe(expected);
    }
    const patchCollab = vi.fn<(draft: CollabDraft) => void>();
    const { engine, modelId } = syntheticPluginEngine;
    runInNewContext(executable('onCreate'), { patchCollab, setCreateWorkerOpen: vi.fn() })({
      role: 'developer', agent: 'acp', providerId: engine.providerId, model: modelId,
    });
    const localResult = await submit({ entry: 'send', collab: patchCollab.mock.calls[0]![0] });
    expect(localResult.errors).toEqual([]);
    expect(localResult.enableOrca).toHaveBeenCalledExactlyOnceWith('created', expect.objectContaining({
      workerAgent: 'acp', providerId: engine.providerId, model: modelId,
    }));
    const [, localOptions] = localResult.enableOrca.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(localOptions).not.toHaveProperty('agentDeviceId');

    // 本机草稿选择远程执行设备与远程插件引擎时，两者位置均原样透传。
    runInNewContext(executable('onCreate'), { patchCollab, setCreateWorkerOpen: vi.fn() })({
      role: 'advisor', agent: 'acp', providerId: engine.providerId, model: modelId,
      agentDeviceId: 'model-pc', executionDeviceId: 'work-pc', workingDir: '/worker',
    });
    const localRemoteResult = await submit({ entry: 'send', collab: patchCollab.mock.calls[1]![0] });
    expect(localRemoteResult.errors).toEqual([]);
    expect(localRemoteResult.enableOrca).toHaveBeenCalledExactlyOnceWith('created', expect.objectContaining({
      workerAgent: 'acp', providerId: engine.providerId, model: modelId,
      agentDeviceId: 'model-pc', executionDeviceId: 'work-pc', workingDir: '/worker',
    }));

    // 远控草稿经真实 newMakerDraft.patchCollab 保存远端插件引擎，普通发送与新建目标均保留 agentDeviceId。
    draftStore.__reloadForTest();
    try {
      draftStore.patchDraft({ deviceLinkDeviceId: 'host-b', deviceLinkDeviceName: 'Host B', workingDir: '/host-b/proj' });
      runInNewContext(executable('onCreate'), { patchCollab: draftStore.patchCollab, setCreateWorkerOpen: vi.fn() })({
        role: 'advisor', agent: 'acp', providerId: engine.providerId, model: modelId, agentDeviceId: 'model-pc',
      });
      const remoteCollab = draftStore.getDraft().collab;
      expect(remoteCollab).toMatchObject({
        enabled: true, worker: 'acp',
        workerConfig: { role: 'advisor', providerId: engine.providerId, model: modelId, agentDeviceId: 'model-pc' },
      });
      const remoteSend = await submit({ entry: 'send', deviceId: 'host-b', collab: remoteCollab });
      expect(remoteSend.errors).toEqual([]);
      expect(remoteSend.setPending).toHaveBeenCalledWith('remote-created', expect.objectContaining({
        remoteCollab: expect.objectContaining({
          deviceId: 'host-b',
          options: expect.objectContaining({
            workerAgent: 'acp', providerId: engine.providerId, model: modelId, agentDeviceId: 'model-pc',
          }),
        }),
      }));
      const remoteGoal = await submit({ entry: 'goal', deviceId: 'host-b', collab: remoteCollab });
      expect(remoteGoal.errors).toEqual([]);
      expect(remoteGoal.setPendingGoal).toHaveBeenCalledWith('remote-created', expect.objectContaining({
        remoteCollab: expect.objectContaining({
          deviceId: 'host-b',
          options: expect.objectContaining({
            workerAgent: 'acp', providerId: engine.providerId, model: modelId, agentDeviceId: 'model-pc',
          }),
        }),
      }));
    } finally {
      draftStore.clearDraft();
    }
  });
  // PR #6787, unit: the form stored both computers but the real draft builder
  // dropped the model computer. Existing route tests stubbed that builder. Use
  // the same production callback harness with the actual builder and assert IPC.
  it.each(['send', 'goal'] as const)('forwards both Worker computers when creating a local %s', async entry => {
    const result = await submit({ entry, collab: { enabled: true, worker: 'codex', workerConfig: {
      role: 'developer', model: 'remote-only', providerId: 'remote-provider',
      executionDeviceId: 'work-pc', executionWorkingDir: '/worker', agentDeviceId: 'model-pc',
    } } });
    expect(result.errors).toEqual([]);
    expect(result.enableOrca).toHaveBeenCalledExactlyOnceWith('created', expect.objectContaining({
      workerAgent: 'codex', model: 'remote-only', providerId: 'remote-provider',
      executionDeviceId: 'work-pc', workingDir: '/worker', agentDeviceId: 'model-pc',
    }));
  });
  // Unit: a Claude-prefilled creator draft must be resolved again after switching
  // to Pi, including when Pi uses another computer as its provider. Exercise the
  // actual home submit callback before any session creation/handoff.
  it('re-resolves the built-in creator for the final engine before handing off the first message', async () => {
    const result = await submit({
      message: '/cindy:cindy-plugin-creator Make a plugin', agentDeviceId: 'provider-computer',
      providers: [provider(providerId, ['medium'])],
      slashCommandRanges: [{ start: 0, end: '/cindy:cindy-plugin-creator'.length }],
      builtInSkillIntent: { name: 'cindy-plugin-creator', commandName: 'cindy:cindy-plugin-creator' },
      skills: [{ kind: 'agent-skill', source: 'skill', name: 'cindy-plugin-creator', builtIn: true, runtimeCommandName: 'skill:cindy-plugin-creator' }],
    });
    expect(result.errors).toEqual([]);
    expect(result.listAgentSkills).toHaveBeenCalledWith('pi', { forceReload: true });
    expect(result.ipcCreate.mock.calls[0][0].agentDeviceId).toBe('provider-computer');
    expect(result.setPending).toHaveBeenCalledWith('created', expect.objectContaining({
      text: '/skill:cindy-plugin-creator Make a plugin',
      builtInSkillIntent: { name: 'cindy-plugin-creator', commandName: 'skill:cindy-plugin-creator' },
      slashCommandRanges: [{ start: 0, end: '/skill:cindy-plugin-creator'.length }],
    }));
  });
  it('preserves the creator draft without creating a session when the final environment lacks the built-in', async () => {
    const result = await submit({
      message: '/cindy:cindy-plugin-creator Make a plugin',
      builtInSkillIntent: { name: 'cindy-plugin-creator', commandName: 'cindy:cindy-plugin-creator' },
      skills: [{ kind: 'agent-skill', source: 'skill', name: 'cindy-plugin-creator' }],
    });
    expect(result.errors).toEqual([]);
    expect(result.createSession).not.toHaveBeenCalled();
    expect(result.setPending).not.toHaveBeenCalled();
    expect(result.toastError).toHaveBeenCalledWith('settings.ghosts.page.creatorUnavailable');
    expect(result.environment.getComposerDraft()?.builtInSkillIntent).toBeDefined();
  });
  // PR #6433: the selected source branch can add/remove a conflicting project
  // skill. The complete send callback must use the post-checkout catalog (unit).
  it.each([
    [undefined, 'cindy-plugin-creator', 'cindy:cindy-plugin-creator'],
    [undefined, 'cindy:cindy-plugin-creator', 'cindy-plugin-creator'],
    ['task-computer', 'cindy-plugin-creator', 'cindy:cindy-plugin-creator'],
    ['task-computer', 'cindy:cindy-plugin-creator', 'cindy-plugin-creator'],
  ])('resolves the final worktree command on %s: %s to %s', async (deviceId, before, after) => {
    const original = 'cindy:cindy-plugin-creator';
    const p = provider();
    p.models['claude-code'] = [{ ...p.models.pi![0], efforts: ['medium'], defaultEffort: 'medium' }];
    const result = await submit({
      agentKind: 'claude-code', providers: [p], message: `/${original} Make a plugin`, deviceId,
      slashCommandRanges: [{ start: 0, end: original.length + 1 }],
      builtInSkillIntent: { name: 'cindy-plugin-creator', commandName: original },
      skills: [{ kind: 'agent-skill', source: 'skill', name: before, builtIn: true }],
      worktreeSkills: [{ kind: 'agent-skill', source: 'skill', name: after, builtIn: true }],
    });
    expect(result.errors).toEqual([]);
    if (deviceId) {
      expect(result.setPending).toHaveBeenCalledWith('remote-created', expect.objectContaining({
        text: `/${after} Make a plugin`, builtInSkillIntent: { name: 'cindy-plugin-creator', commandName: after }, slashCommandRanges: [{ start: 0, end: after.length + 1 }],
      }));
    } else {
      expect(result.sendMessage).toHaveBeenCalledWith('created', `/${after} Make a plugin`,
        modelId, 'medium', 'default', '/fixture/repo/.cindy-worktrees/creator', [], [],
        expect.objectContaining({ slashCommandRanges: [{ start: 0, end: after.length + 1 }] }));
    }
  });
  it('resolves the built-in identity after asynchronous collaboration preparation', async () => {
    const p = provider();
    p.models['claude-code'] = [{ ...p.models.pi![0], efforts: ['medium'], defaultEffort: 'medium' }];
    const official: AgentSkillCommand = { kind: 'agent-skill', source: 'skill', name: 'cindy-plugin-creator', builtIn: true };
    const result = await submit({
      agentKind: 'claude-code', providers: [p], message: '/cindy-plugin-creator Make a plugin',
      builtInSkillIntent: { name: 'cindy-plugin-creator', commandName: 'cindy-plugin-creator' },
      skills: [official], worktreeSkills: [official],
      worktreeSkillsAfterCollab: [{ ...official, builtIn: false }, { ...official, name: 'cindy:cindy-plugin-creator' }],
    });
    expect(result.errors).toEqual([]);
    expect(result.sendMessage.mock.calls[0]?.[1]).toBe('/cindy:cindy-plugin-creator Make a plugin');
  });
  it.each([undefined, 'task-computer'])('retains the first message when the final worktree on %s lacks the built-in creator', async deviceId => {
    const result = await submit({
      message: '/cindy-plugin-creator Make a plugin', deviceId,
      builtInSkillIntent: { name: 'cindy-plugin-creator', commandName: 'cindy-plugin-creator' },
      skills: [{ kind: 'agent-skill', source: 'skill', name: 'cindy-plugin-creator', builtIn: true }],
      worktreeSkills: [{ kind: 'agent-skill', source: 'skill', name: 'cindy-plugin-creator' }],
    });
    expect(result.errors).toEqual([]);
    expect(result.sendMessage).not.toHaveBeenCalled();
    if (deviceId) {
      expect(result.setPending).not.toHaveBeenCalled();
      expect(result.invokeRemote.mock.calls.some(([, channel]) => channel === 'maker:create-session')).toBe(false);
      // The pre-checkout recovery runs inside precreateRemoteDraftWorktree; this is the route's cleanup of
      // the unclaimed worktree.
      expect(result.environment.recoverPendingRemotePrecreatedWorktrees).toHaveBeenCalledOnce();
      expect(result.environment.recoverPendingRemotePrecreatedWorktrees).toHaveBeenLastCalledWith(expect.objectContaining({
        deviceId, dataOwnerId: 'fixture',
      }));
      expect(result.invokeRemote.mock.calls.every(([target]) => target === deviceId)).toBe(true);
    } else {
      expect(result.environment.restoreRemoteOptimisticDraft).toHaveBeenCalledWith('created', expect.objectContaining({
        text: plainTextToTiptapDoc('/cindy-plugin-creator Make a plugin'),
        builtInSkillIntent: { name: 'cindy-plugin-creator', commandName: 'cindy-plugin-creator' },
      }));
    }
    expect(result.toastError).toHaveBeenCalledWith('settings.ghosts.page.creatorUnavailable');
  });
  it.each(['low', 'medium', 'high', 'xhigh'] as const)('omits remembered %s for a known no-effort Pi model', async effort => {
    const result = await submit({ effort, submittedEffort: effort });
    expect(result.errors).toEqual([]);
    expect(result.createSession).toHaveBeenCalledWith(expect.objectContaining({
      model: modelId, providerId, agentKind: 'pi', effort: '',
    }));
    expect(result.ipcCreate.mock.calls[0][0].effort).toBe('');
    expect(result.environment.chatPrefs.effort).toBe(effort);
    expect(result.sendMessage).toHaveBeenCalledWith('created', 'hello', modelId, '',
      'default', '/isolated/dialogue', [], [], expect.any(Object));
  });
  it('preserves a supported effort for the exact provider, even when another has no efforts', async () => {
    const result = await submit({ providers: [provider(), provider('other', ['high'])], providerId: 'other', effort: 'high' });
    expect(result.errors).toEqual([]);
    expect(result.createSession.mock.calls[0][0].effort).toBe('high');
    expect(result.sendMessage.mock.calls[0][3]).toBe('high');
  });
  it('still rejects an explicitly invalid effort on a model with supported levels', async () => {
    const result = await submit({ providers: [provider(providerId, ['high'])], submittedEffort: 'medium' });
    expect(String(result.errors[0])).toContain('not supported');
    expect(result.sendMessage).not.toHaveBeenCalled();
  });
  // 「让插件选」: the choice replaces the route for this one create, and a failed plugin
  // must not stop the send. Same callback harness; only the plugin answer differs.
  it('creates and sends with the route the plugin chose, without changing the draft default', async () => {
    const result = await submit({
      providers: [provider(), provider('other', ['high'])], effort: 'medium',
      pluginRoute: async () => ({
        outcome: 'routed', pluginName: 'Router', modelName: modelId,
        reason: 'fixture', route: { agentKind: 'pi', model: modelId, providerId: 'other', effort: 'high' },
      }),
    });
    expect(result.errors).toEqual([]);
    expect(result.createSession.mock.calls[0][0]).toMatchObject({ providerId: 'other', effort: 'high' });
    expect(result.sendMessage.mock.calls[0][3]).toBe('high');
    expect(result.environment.chatPrefs.effort).toBe('medium');
    await vi.waitFor(() => expect(result.createNote).toHaveBeenCalledOnce());
  });
  // Review of #8245: a first message starting with a slash command is handed to the session view,
  // and that early return used to skip the note.
  it('writes the plugin note when the first message is handed off as a slash command', async () => {
    const result = await submit({
      message: '/status', providers: [provider(), provider('other', ['high'])],
      pluginRoute: async () => ({
        outcome: 'routed', pluginName: 'Router', modelName: modelId, reason: 'fixture',
        route: { agentKind: 'pi', model: modelId, providerId: 'other', effort: 'high' },
      }),
    });
    expect(result.setPending).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(result.createNote).toHaveBeenCalledOnce());
  });
  // /goal also starts a new task, so the picker's "Let a plugin choose" must apply to it too.
  it('creates a goal task with the route the plugin chose', async () => {
    const result = await submit({
      entry: 'goal', providers: [provider(), provider('other', ['high'])],
      pluginRoute: async () => ({
        outcome: 'routed', pluginName: 'Router', modelName: modelId, reason: 'fixture',
        route: { agentKind: 'pi', model: modelId, providerId: 'other', effort: 'high' },
      }),
    });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate.mock.calls[0][0]).toMatchObject({ providerId: 'other', effort: 'high' });
    expect(result.setGoal).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(result.createNote).toHaveBeenCalledOnce());
  });
  // Bug: a routed share's model was saved on a local session. Both creation paths must
  // persist the exact Agent location; local-only route cases did not observe this. Tier: unit.
  it.each(['send', 'goal'] as const)('creates %s on the share selected by the plugin', async (entry) => {
    const result = await submit({ entry, pluginRoute: async () => ({
      outcome: 'routed', pluginName: 'Router', modelName: modelId, reason: 'fixture',
      route: { agentKind: 'pi', model: modelId, providerId, agentDeviceId: 'share:fixture' },
    }) });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate.mock.calls[0][0]).toMatchObject({ agentDeviceId: 'share:fixture', providerId });
  });
  // Unit: an immediate 402 must see the binding on the very first new-task dispatch.
  it('binds a local model group before dispatch and commits its decision after acceptance', async () => {
    const route = { agentKind: 'pi' as const, model: modelId, providerId };
    const result = await submit({ entry: 'send', modelGroupRoute: {
      outcome: 'routed', groupName: 'Fixture', modelName: modelId, sourceName: 'Local',
      route, why: 'order', quota: null, trace: [], decisionId: 'decision',
    } });
    const { bindModelGroupSession, commitModelGroupDecision } = result.environment;
    expect(bindModelGroupSession).toHaveBeenCalledWith(expect.any(String), { type: 'route', id: 'r1' }, route);
    expect(bindModelGroupSession.mock.invocationCallOrder[0]).toBeLessThan(result.sendMessage.mock.invocationCallOrder[0]);
    expect(commitModelGroupDecision.mock.invocationCallOrder[0]).toBeGreaterThan(result.sendMessage.mock.invocationCallOrder[0]);
  });

  // 2026-11-29 用户裁决「只改这一个任务」/ unit：草稿在底栏给选中的路由调过推理强度时，两条新建路径都把它当作任务自己的
  // 传给选路，任务按选路给的档位建，并在绑定上记下(之后换来源沿用)。没调过时照旧，不多传。
  it.each(['send', 'goal'] as const)('passes a route draft\'s own effort to routing and the binding (%s)', async (entry) => {
    // 夹具模型没有档位：选路(主进程)核对后不带档，这里只看草稿把什么交给选路和绑定。
    const route = { agentKind: 'pi' as const, model: modelId, providerId };
    const result = await submit({ entry, routeTaskEffort: { key: '\nr1', effort: 'high' }, modelGroupRoute: {
      outcome: 'routed', groupName: 'Fixture', modelName: modelId, sourceName: 'Local',
      route, why: 'order', quota: null, trace: [], decisionId: 'decision',
    } });
    expect(result.errors).toEqual([]);
    const { resolveDraftModelGroup, bindModelGroupSession } = result.environment;
    expect(resolveDraftModelGroup).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      context: expect.objectContaining({ effort: 'high', taskEffort: true }),
    }));
    expect(bindModelGroupSession).toHaveBeenCalledWith(expect.any(String), { type: 'route', id: 'r1' }, route, { taskEffort: true, taskEffortLevel: 'high' });
  });

  // 模型组选到另一台电脑上的来源：两条新建路径都要把运行位置带进任务，登录检查读那台的目录，
  // 撞配额用的记录也带上位置。之前只有插件选路覆盖了这条路径。Tier: unit。
  it.each(['send', 'goal'] as const)('creates %s on the computer a model group picked', async (entry) => {
    const modelGroupRoute: ModelGroupResolveResult = {
      outcome: 'routed', groupName: '两台电脑', modelName: modelId, sourceName: 'Studio',
      route: { agentKind: 'pi', model: modelId, providerId, agentDeviceId: 'dev-2' },
      why: 'order', quota: null, trace: [],
    };
    const result = await submit({ entry, modelGroupRoute, authCatalogKey: 'dev-2' });
    expect(result.errors).toEqual([]);
    expect(result.checkAndConfirm).toHaveBeenCalledWith('pi', { deviceId: 'dev-2' });
    expect(result.ipcCreate.mock.calls[0][0]).toMatchObject({ agentDeviceId: 'dev-2', providerId, model: modelId });
    expect(result.environment.bindModelGroupSession).toHaveBeenCalledWith(expect.any(String), { type: 'route', id: 'r1' }, modelGroupRoute.route);
  });
  // 2026-11-24 用户裁决(供应商路由在面板里是一个普通供应商，成员不单列) / unit：草稿直接选着某个成员的模型、没记路由
  // (升级前的草稿、最近、收藏)时，发送仍按那条路由选成员并记下来。失效后果：面板显示在合并条目下，任务却固定用
  // 那一个成员，出问题也不会换。
  it.each(['send', 'goal'] as const)('routes a %s whose draft points straight at a provider-route member', async (entry) => {
    const modelGroupRoute: ModelGroupResolveResult = {
      outcome: 'routed', groupName: 'Merged', modelName: modelId, sourceName: 'Other member',
      route: { agentKind: 'pi', model: modelId, providerId }, why: 'expiring', quota: null, trace: [], decisionId: 'implicit',
    };
    const sourceRoutes: ModelGroupsConfig = { routes: [{
      id: 'src:1', name: modelId, strategy: 'expiring', parent: { id: 'merged', name: 'Merged' },
      candidates: [{ agentKind: 'pi', providerId, model: modelId }],
    }] };
    const result = await submit({ entry, modelGroupRoute, sourceRoutes });
    expect(result.errors).toEqual([]);
    expect(result.environment.resolveDraftModelGroup).toHaveBeenCalledWith({ type: 'route', id: 'src:1' }, expect.anything());
    // 发送与目标都在首轮派发前先记下选中的路由(首轮失败也能立即接替)。
    expect(result.environment.bindModelGroupSession).toHaveBeenCalledWith(expect.any(String), { type: 'route', id: 'src:1' }, modelGroupRoute.route);
  });

  // #13483 / unit：草稿选着 ACP 成员，混合路由实际选中内置引擎时，建任务和绑定都必须用同一次结果。
  it('creates and binds the routed builtin model when the draft points at an ACP member', async () => {
    const candidate = { agentKind: 'acp' as const, providerId: syntheticPluginEngine.engine.providerId, model: syntheticPluginEngine.modelId };
    const route = { agentKind: 'pi' as const, providerId, model: modelId };
    const result = await submit({
      activePluginEngine: syntheticPluginEngine,
      sourceRoutes: { routes: [{
        id: 'src:mixed', name: 'Mixed', strategy: 'order', parent: { id: 'merged', name: 'Merged' },
        candidates: [candidate, route],
      }] },
      modelGroupRoute: { outcome: 'routed', groupName: 'Mixed', modelName: modelId, sourceName: 'Builtin',
        route, why: 'order', quota: null, trace: [] },
    });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate.mock.calls[0][0]).toMatchObject(route);
    expect(result.environment.bindModelGroupSession).toHaveBeenCalledWith(expect.any(String), { type: 'route', id: 'src:mixed' }, route);
  });

  it.each(['send', 'goal'] as const)('keeps the model group when opening a collaboration Lead via %s', async (entry) => {
    const modelGroupRoute: ModelGroupResolveResult = {
      outcome: 'routed', groupName: 'Lead', modelName: modelId, sourceName: 'Local',
      route: { agentKind: 'pi', model: modelId, providerId }, why: 'order', quota: null, trace: [],
    };
    const result = await submit({ entry, modelGroupRoute, collab: { enabled: true, worker: 'codex' } });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate.mock.calls[0][0]).toMatchObject({ model: modelId, providerId });
    expect(result.environment.bindModelGroupSession).toHaveBeenCalledWith(
      expect.any(String), { type: 'route', id: 'r1' }, modelGroupRoute.route,
    );
  });

  // model-groups.md §6.3 / unit：远程控制另一台电脑时由那台的模式选路；那台建成任务后，记录与说明都请那台写，
  // 不写进本机的撞配额记录。失效后果：本机记下一个不存在的任务，或那台的任务没有说明、撞配额不提议。
  it.each(['send', 'goal'] as const)('asks the controlled computer to record its model group pick for %s', async (entry) => {
    const modelGroupRoute: ModelGroupResolveResult = {
      outcome: 'routed', groupName: 'Host', modelName: modelId, sourceName: 'Host source',
      route: { agentKind: 'pi', model: modelId, providerId }, why: 'order', quota: null, trace: [], decisionId: 'host-receipt',
    };
    const result = await submit({ entry, deviceId: 'host', providers: [provider(providerId, ['medium'])], modelGroupRoute });
    expect(result.errors).toEqual([]);
    const env = result.environment;
    expect(env.resolveDraftModelGroup).toHaveBeenCalledWith({ type: 'route', id: 'r1' }, expect.objectContaining({ draftDeviceId: 'host' }));
    expect(env.bindDeviceModelGroupSession).toHaveBeenCalledWith('host', expect.any(String), { type: 'route', id: 'r1' }, modelGroupRoute);
    expect(env.writeDeviceModelGroupRouteNote).toHaveBeenCalledWith('host', expect.any(String), expect.objectContaining({ source: 'model-group' }));
    expect(env.bindModelGroupSession).not.toHaveBeenCalled();
    expect(env.commitModelGroupDecision).not.toHaveBeenCalled();
  });
  // #13787, unit: the controlled computer reports no authorized route.
  // A ready original model is not evidence of a permitted remote source.
  it.each(['send', 'goal'] as const)('does not create a remote %s when the route has no authorized source', async entry => {
    const result = await submit({
      entry, deviceId: 'host', providers: [provider(providerId, ['medium'])],
      modelGroupRoute: { outcome: 'unavailable', groupName: 'Host', trace: [] },
    });
    expect(result.invokeRemote.mock.calls.some(([, channel]) => channel === 'maker:create-session')).toBe(false);
    expect(result.ipcCreate).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    if (entry === 'send') expect(result.toastError).toHaveBeenCalledWith('newChat.modelSelector.source.emptyTitle');
    else expect(String(result.errors.at(-1))).toContain('newChat.modelSelector.source.emptyTitle');
  });
  // #10240 / unit: real creation callbacks must not commit a model-group choice
  // after a cancelled auth gate or a rejected create. Success-only coverage missed both.
  it.each(['send', 'goal'] as const)('does not commit %s routing when cancelled or creation fails', async (entry) => {
    const modelGroupRoute: ModelGroupResolveResult = {
      outcome: 'routed', groupName: 'Fixture', modelName: modelId, sourceName: 'Local',
      route: { agentKind: 'pi', model: modelId, providerId }, why: 'order', quota: null, trace: [], decisionId: 'receipt',
    };
    for (const failure of [{ authCatalogKey: 'not-the-chosen-device' }, { createFailure: true }]) {
      const result = await submit({ entry, modelGroupRoute, ...failure });
      expect(result.environment.bindModelGroupSession).not.toHaveBeenCalled();
    }
  });
  // PR #10067 review：草稿选着另一台电脑的模型、那台目录读失败时，模型组仍要先选路；选到本机就照常建任务，
  // 只有沿用原模型时才因那台目录没就绪而拦下。之前目录检查在选路之前，整笔发送被挡住。Tier: unit。
  it.each(['send', 'goal'] as const)('lets a model group route %s away from a computer whose catalog failed to load', async (entry) => {
    const local: ModelGroupResolveResult = {
      outcome: 'routed', groupName: '两台电脑', modelName: modelId, sourceName: 'Local',
      route: { agentKind: 'pi', model: modelId, providerId }, why: 'order', quota: null, trace: [],
    };
    const routed = await submit({ entry, agentDeviceId: 'old-pc', remoteModelListStatus: 'error', modelGroupRoute: local });
    expect(routed.errors).toEqual([]);
    expect(routed.ipcCreate.mock.calls[0][0].agentDeviceId).toBeUndefined();

    const kept = await submit({
      entry, agentDeviceId: 'old-pc', remoteModelListStatus: 'error',
      modelGroupRoute: { outcome: 'unavailable', groupName: '两台电脑', trace: [] },
    });
    expect(kept.ipcCreate).not.toHaveBeenCalled();
    if (entry === 'send') expect(kept.toastError).toHaveBeenCalledWith('newChat.modelSelector.remoteLoadFailed');
    else expect(String(kept.errors.at(-1))).toContain('newChat.modelSelector.remoteLoadFailed');
  });
  // 旧草稿记着并入前的账号，或记着已逐账号停用的池。同模型还有连接时首发曾绕过选路。
  // 经真实发送和新建目标入口验证，在创建任务前保留输入；其它独立的原模型仍可兜底。
  describe.each(['send', 'goal'] as const)('%s with no eligible route accounts', entry => {
    const providers: ProviderView[] = [
      provider(), { ...provider('old-b'), subscriptionPoolAlias: true, subscriptionPoolTarget: providerId }, provider('independent'),
    ];
    const modelGroupRoute: ModelGroupResolveResult = {
      outcome: 'unavailable', groupName: 'Saved', trace: [{
        agentKind: 'pi', providerId, accountId: 'b', model: modelId,
        modelName: modelId, sourceName: 'B', state: 'skipped', why: 'off', quota: null,
      }],
    };
    it.each(['old-b', providerId])('rejects fallback to %s and retains the draft', async fallbackId => {
      const result = await submit({ entry, providerId: fallbackId, providers, modelGroupRoute });
      expect(result.ipcCreate).not.toHaveBeenCalled();
      expect(result.clearDraft).not.toHaveBeenCalled();
      expect(result.sendMessage).not.toHaveBeenCalled();
      if (entry === 'send') expect(result.toastError).toHaveBeenCalledWith('newChat.modelSelector.source.emptyTitle');
      else expect(String(result.errors.at(-1))).toContain('newChat.modelSelector.source.emptyTitle');
    });
    it('retains the original independent provider when it can run the model', async () => {
      const result = await submit({ entry, providerId: 'independent', providers, modelGroupRoute });
      expect(result.ipcCreate).toHaveBeenCalledOnce();
    });
  });

  // #10084 / unit：输入框为模型组、插件模型让出了「原模型没有已连接来源」的检查；选路沿用原模型时，
  // 发送与新建目标都要补上它：不建任务、提示先连接，输入保留。选路选到别处时不受原模型来源影响。
  // PR #10193 review：新建目标一开始漏了这道检查。Tier: unit。
  describe.each(['send', 'goal'] as const)('%s', (entry) => {
    it.each([
      ['model group', { modelGroupRoute: { outcome: 'unavailable', groupName: 'G', trace: [] } as ModelGroupResolveResult }],
      ['plugin model', { pluginRoute: async () => ({ outcome: 'kept', pluginName: 'Router', why: 'no-opinion', modelName: modelId }) as GhostStartTaskRouteResult }],
    ] as const)('stops a %s that keeps a draft model without a connected source', async (_name, router) => {
      const kept = await submit({ entry, ...router, providers: [] });
      expect(kept.ipcCreate).not.toHaveBeenCalled();
      if (entry === 'send') expect(kept.toastError).toHaveBeenCalledWith('newChat.noProvider.description');
      else expect(String(kept.errors.at(-1))).toContain('newChat.noProvider.description');
    });
  });
  // PR #8460 / unit: a source reachable only through task computer B must keep B in
  // the readiness catalog key. Existing fixtures always allowed readiness regardless
  // of its location. Exercise both production submit callbacks with a gate that
  // rejects a direct lookup; also cover changed and local plugin selections.
  describe.each(['send', 'goal'] as const)('%s via a controlled task computer', (entry) => {
    it.each(['absent', 'kept', 'changed', 'local'] as const)('preserves the catalog relay when the plugin is %s', async (verdict) => {
      const taskDeviceId = 'task-b';
      const agentDeviceId = verdict === 'local' ? undefined : verdict === 'changed' ? 'share:new' : 'share:original';
      const catalogKey = modelCatalogKey(agentDeviceId ?? taskDeviceId, taskDeviceId);
      const result = await submit({
        entry, deviceId: taskDeviceId, agentDeviceId: 'share:original',
        catalogHostDeviceId: taskDeviceId, authCatalogKey: catalogKey,
        ...(verdict === 'absent' ? {} : { pluginRoute: async (): Promise<GhostStartTaskRouteResult> => verdict === 'kept'
          ? { outcome: 'kept', pluginName: 'Router', modelName: modelId, why: 'no-opinion' }
          : { outcome: 'routed', pluginName: 'Router', modelName: modelId, reason: 'fixture',
              route: { agentKind: 'pi', model: modelId, providerId, ...(agentDeviceId ? { agentDeviceId } : {}) } } }),
      });
      expect(result.errors).toEqual([]);
      expect(result.checkAndConfirm).toHaveBeenCalledWith('pi', { deviceId: catalogKey });
      const created = result.invokeRemote.mock.calls.find(([, channel]) => channel === 'maker:create-session');
      expect(created?.[0]).toBe(taskDeviceId);
      expect(created?.[2]?.[0]?.agentDeviceId).toBe(agentDeviceId);
      if (entry === 'goal') expect(result.setPendingGoal).toHaveBeenCalledWith('remote-created', expect.objectContaining({ objective: 'hello goal' }));
      else expect(result.setPending).toHaveBeenCalledWith('remote-created', expect.objectContaining({ text: 'hello' }));
    });
  });
  it('keeps the selected route and still sends when the plugin call fails', async () => {
    const result = await submit({
      providers: [provider(), provider('other', ['high'])],
      pluginRoute: async () => { throw new Error('plugin down'); },
    });
    expect(result.createSession.mock.calls[0][0]).toMatchObject({ providerId });
    expect(result.sendMessage).toHaveBeenCalledOnce();
    expect(result.createNote).not.toHaveBeenCalled();
  });
  it('does not use a different provider when the submitted identity is absent', async () => {
    const result = await submit({ providerId: 'absent' });
    expect(result.createSession.mock.calls[0][0].effort).toBe('medium');
    expect(result.errors).toHaveLength(1);
    expect(result.sendMessage).not.toHaveBeenCalled();
  });
  it('preserves unknown effort capability', async () => {
    const p = provider(); p.models.pi![0].effortsUnknown = true;
    const result = await submit({ providers: [p] });
    expect(result.errors).toEqual([]);
    expect(result.sendMessage.mock.calls[0][3]).toBe('medium');
  });
  it('does not treat an unloaded catalog as an explicit empty effort table', async () => {
    const result = await submit({ providers: [], backendProviders: [provider(providerId, ['medium'])] });
    expect(result.errors).toEqual([]);
    expect(result.sendMessage.mock.calls[0][3]).toBe('medium');
  });
  // #14129: the send fixture alone starts after vendor reconciliation. Exercise the route's
  // picker and catalog effect with the persistent draft before its first submission (unit).
  it.each([
    { target: 'SSH', manual: true, expected: 'pi' },
    { target: 'SSH', manual: false, expected: 'cc' },
    { target: 'Device Link', manual: true, expected: 'cc' },
  ])('reconciles a $target catalog refresh with manual=$manual', async ({ target, manual, expected }) => {
    const storage = new Map<string, string>();
    vi.stubGlobal('window', { localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    } });
    draftStore.__resetForTest();
    try {
      if (manual) {
        runInNewContext(executable('handleUnifiedDraftSelect'), {
          ...draftStore, normalizeDbAgentKind, isDeviceLinkDraft: false, usesDeviceCatalog: false,
          effectiveRemoteHostId: 'fixture-host', catalogDeviceId: undefined, localAlternate: null,
          localModelIssue: null, setAlternateModel: vi.fn(), forgetRemoteAlternateDraftModel: vi.fn(),
          setRemoteDraftPluginEngine: vi.fn(), setDraftFavoriteAnchor: vi.fn(),
          clearPendingLocalWorkdirModelRestore: vi.fn(), rememberLocalWorkdirModelChoice: vi.fn(),
          buildBuiltinWorkdirModelChoice: workdirModelMemory.buildBuiltinWorkdirModelChoice,
        })({ vendor: 'pi', modelId, providerId, effort: 'medium', fast: false, favoriteUid: null });
      } else {
        draftStore.applySuggestedDefaultTuple({ vendor: 'pi', model: modelId, providerId });
      }
      expect(draftStore.getDraft().vendor).toBe('pi');
      const remoteHostId = target === 'SSH' ? 'fixture-host' : undefined;
      for (const vendors of [['cc'], ['cc', 'pi']]) {
        runInNewContext(executable('catalogRefresh'), {
          availableAgentsLoaded: true, localAlternate: null, availableVendors: new Set(vendors),
          usesDeviceCatalog: target === 'Device Link', effectiveRemoteHostId: remoteHostId,
          fallbackUnavailableVendor: draftStore.fallbackUnavailableVendor,
        })();
        const saved = JSON.parse(storage.get(draftStore.__STORAGE_KEY)!);
        expect(saved).toMatchObject({ vendor: expected, lastByVendor: { pi: { model: modelId, providerId } } });
      }
      if (target === 'SSH' && manual) {
        const { vendor, lastByVendor } = draftStore.getDraft();
        const { model, providerId: sourceId } = lastByVendor[vendor];
        expect({ model, sourceId }).toEqual({ model: modelId, sourceId: providerId });
        const dualProvider = provider(providerId, ['medium']);
        dualProvider.agents.push('claude-code');
        dualProvider.models['claude-code'] = dualProvider.models.pi;
        const result = await submit({ remoteHostId, agentKind: dbToMakerAgentKind(vendor),
          model: model ?? undefined, providerId: sourceId ?? undefined, providers: [dualProvider] });
        expect(result.errors).toEqual([]);
        expect(result.ipcCreate.mock.calls[0][0]).toMatchObject({ agentKind: 'pi', remoteHostId, model: modelId, providerId });
        expect(result.sendMessage.mock.calls[0][3]).toBe('medium');
      }
    } finally {
      draftStore.__resetForTest();
      vi.unstubAllGlobals();
    }
  });
  it('blocks a late non-native Codex route before creating an SSH task', async () => {
    const result = await submit({
      agentKind: 'codex', remoteHostId: 'fixture-host',
      providers: [sshNativeCodexProvider([sshModel('remote-model')])],
      model: 'remote-model', providerId: 'openai',
      pluginRoute: async () => ({ outcome: 'routed', pluginName: 'Router', modelName: 'remote-model', reason: 'fixture', route: {
        agentKind: 'codex', model: 'remote-model', providerId: 'xd',
      } }),
    });
    expect(result.createSession).not.toHaveBeenCalled();
    expect(result.toastError).toHaveBeenCalledWith('settings.remote.startSession.unsupportedCodexSource');
  });
  it('does not use local metadata for an Agent running on another computer', async () => {
    const result = await submit({ agentDeviceId: 'other-computer', backendProviders: [provider(providerId, ['medium'])] });
    expect(result.errors).toEqual([]);
    expect(result.sendMessage.mock.calls[0][3]).toBe('medium');
  });
  it('selects metadata by engine as well as provider and model', async () => {
    const p = provider();
    p.models.codex = [{ ...p.models.pi![0], efforts: ['medium'], defaultEffort: 'medium' }];
    const result = await submit({ agentKind: 'codex', providers: [p] });
    expect(result.errors).toEqual([]);
    expect(result.sendMessage.mock.calls[0][3]).toBe('medium');
  });
  it('retains the draft preference when switching away and back to a supported model', async () => {
    const memory = Object.freeze({ effort: 'high' as const });
    const noEffort = await submit({ effort: memory.effort });
    expect(noEffort.errors).toEqual([]);
    expect(noEffort.sendMessage.mock.calls[0][3]).toBe('');
    const supported = await submit({ providers: [provider(providerId, ['low', 'high'])],
      effort: noEffort.environment.chatPrefs.effort,
    });
    expect(supported.errors).toEqual([]);
    expect(supported.sendMessage.mock.calls[0][3]).toBe('high');
    expect(memory.effort).toBe('high');
  });
  it('does not bypass disconnected-provider admission', async () => {
    const p = provider(); p.connected = false;
    const result = await submit({ providers: [p] });
    expect(result.errors).toHaveLength(1);
    expect(result.sendMessage).not.toHaveBeenCalled();
  });
});

describe('homepage New Goal submission to Main admission and goal start', () => {
  it.each(['low', 'medium', 'high', 'xhigh'] as const)('omits remembered %s for a known no-effort Pi model before starting the goal', async effort => {
    const result = await submit({ entry: 'goal', effort });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate.mock.calls[0][0]).toMatchObject({ model: modelId, providerId, agentKind: 'pi' });
    expect(result.ipcCreate.mock.calls[0][0].effort).toBe('');
    expect(result.setGoal).toHaveBeenCalledWith({ sessionId: 'created', objective: 'hello goal', limits: goalLimits });
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.environment.chatPrefs.effort).toBe(effort);
  });
  it('honors the exact provider rather than another provider with an empty table', async () => {
    const result = await submit({ entry: 'goal', providers: [provider(), provider('other', ['high'])], providerId: 'other', effort: 'high' });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate.mock.calls[0][0].effort).toBe('high');
    expect(result.setGoal).toHaveBeenCalledOnce();
  });
  it('calibrates the remembered goal effort against the supported table before creation', async () => {
    const result = await submit({ entry: 'goal', providers: [provider(providerId, ['high'])] });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate.mock.calls[0][0].effort).toBe('high');
    expect(result.environment.chatPrefs.effort).toBe('medium');
    expect(result.setGoal).toHaveBeenCalledOnce();
  });
  it('keeps Main rejection when authoritative goal capabilities differ from the draft catalog', async () => {
    const result = await submit({ entry: 'goal', providers: [provider(providerId, ['medium'])],
      backendProviders: [provider(providerId, ['high'])] });
    expect(String(result.errors[0])).toContain('not supported');
    expect(result.setGoal).not.toHaveBeenCalled();
  });
  it('preserves unknown capability', async () => {
    const p = provider(); p.models.pi![0].effortsUnknown = true;
    const result = await submit({ entry: 'goal', providers: [p] });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate.mock.calls[0][0].effort).toBe('medium');
    expect(result.setGoal).toHaveBeenCalledOnce();
  });
  it('preserves the effort when the local catalog is not loaded', async () => {
    const result = await submit({ entry: 'goal', providers: [], backendProviders: [provider(providerId, ['medium'])] });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate.mock.calls[0][0].effort).toBe('medium');
    expect(result.setGoal).toHaveBeenCalledOnce();
  });
  it('preserves the supported Pi goal selection and SSH host routing', async () => {
    const result = await submit({ entry: 'goal', remoteHostId: 'remote-target', providers: [provider(providerId, ['medium'])] });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate.mock.calls[0][0].effort).toBe('medium');
    expect(result.ipcCreate.mock.calls[0][0].remoteHostId).toBe('remote-target');
    expect(result.setGoal).toHaveBeenCalledOnce();
  });
  it('does not apply local no-effort metadata to an Agent on another computer', async () => {
    const result = await submit({ entry: 'goal', agentDeviceId: 'remote-target', backendProviders: [provider(providerId, ['medium'])] });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate.mock.calls[0][0].effort).toBe('medium');
    expect(result.ipcCreate.mock.calls[0][0].agentDeviceId).toBe('remote-target');
    expect(result.setGoal).toHaveBeenCalledOnce();
  });
  it('uses the selected engine metadata', async () => {
    const p = provider();
    p.models.codex = [{ ...p.models.pi![0], efforts: ['medium'], defaultEffort: 'medium' }];
    const result = await submit({ entry: 'goal', agentKind: 'codex', providers: [p] });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate.mock.calls[0][0].effort).toBe('medium');
    expect(result.setGoal).toHaveBeenCalledOnce();
  });
  it('does not use a different provider when the goal target is absent', async () => {
    const result = await submit({ entry: 'goal', providerId: 'absent' });
    expect(result.ipcCreate.mock.calls[0][0].effort).toBe('medium');
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.setGoal).not.toHaveBeenCalled();
  });
  it('does not bypass disconnected-provider admission for a goal', async () => {
    const p = provider(); p.connected = false;
    const result = await submit({ entry: 'goal', providers: [p] });
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.setGoal).not.toHaveBeenCalled();
  });
});

describe.each(['send', 'goal'] as const)('%s draft model identity', entry => {
  it('uses the selected model rather than another model with no effort levels', async () => {
    const p = provider();
    p.models.pi!.push({ ...p.models.pi![0], id: 'supported-model', efforts: ['high'], defaultEffort: 'high' });
    const result = await submit({ entry, model: 'supported-model', effort: 'high', providers: [p] });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate.mock.calls[0][0]).toMatchObject({ model: 'supported-model', effort: 'high', providerId });
  });
  it('preserves the draft effort when the exact model is missing from a loaded provider', async () => {
    const p = provider();
    p.models.pi = [];
    const result = await submit({ entry, providers: [p], backendProviders: [provider(providerId, ['medium'])] });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate.mock.calls[0][0].effort).toBe('medium');
    expect(result.environment.chatPrefs.effort).toBe('medium');
  });
});

const syntheticPluginEngine: ActivePluginEngine = {
  engine: {
    key: 'agy-plugin:agy',
    providerId: 'acp-plugin:agy-plugin:agy',
    ghostId: 'agy-plugin',
    harnessId: 'agy',
    name: 'Antigravity',
    availability: { state: 'available' },
    models: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', efforts: ['low', 'high'], defaultEffort: 'high' }],
    permissionModes: [{ id: 'default', displayName: 'Default' }, { id: 'bypassPermissions', displayName: 'Full access' }],
    defaultPermissionMode: 'default',
  },
  modelId: 'gemini-3-pro',
  effort: 'high',
  permissionMode: 'default',
};

// #11956 / unit: the ordinary homepage submit callback used to reject a
// local ACP engine with worktree ON. Exercise its real task-create adapter
// and first-message handoff, holding the checkout reply at the IPC boundary.
describe('local plugin engine worktree submission', () => {
  it('waits for the selected branch checkout before sending in the returned task directory', async () => {
    const entered = Promise.withResolvers<void>();
    const checkout = Promise.withResolvers<void>();
    // Slow checkout must leave the new-task form before the engine can read marker.txt (unit).
    const navigate = vi.fn();
    const onFirstSend = vi.fn();
    const attempt = submit({
      activePluginEngine: syntheticPluginEngine, message: 'Read marker.txt', onFirstSend, navigate,
      worktree: { enabled: true, sourceBranch: 'feature/marker' },
      finishPluginCheckout: () => { entered.resolve(); return checkout.promise; },
    });
    try {
      await Promise.race([entered.promise, attempt]);
      expect(navigate).toHaveBeenCalledWith('/cc-agent/remote-created', expect.any(Object));
      expect(onFirstSend).not.toHaveBeenCalled();
    } finally {
      checkout.resolve();
    }
    const result = await attempt;
    const [[created]] = result.ipcCreate.mock.calls;
    expect(created).toMatchObject({
      agentKind: 'acp', providerId: syntheticPluginEngine.engine.providerId,
      model: syntheticPluginEngine.modelId, effort: syntheticPluginEngine.effort,
      workingDir: '/fixture/repo',
      localPluginWorktree: { name: 'creator', sourceBranch: 'feature/marker' },
    });
    expect(result.sendMessage).toHaveBeenCalledExactlyOnceWith(
      created.id, 'Read marker.txt', syntheticPluginEngine.modelId, '', 'default',
      '/fixture/repo/.cindy-worktrees/creator', [], [], expect.any(Object),
    );
    expect(result.clearDraft).toHaveBeenCalledOnce();
    expect(result.environment.rememberCreatedWorkspace).toHaveBeenCalledOnce();
    expect(result.environment.navigate).toHaveBeenCalledWith(`/cc-agent/${created.id}`, expect.any(Object));
  });

  it('retains the composer text, attachments and permission when checkout fails', async () => {
    const file: AttachedFile = { id: 'fixture-file', name: 'notes.txt', path: '/fixture/notes.txt',
      ext: 'txt', size: 4, category: 'text', mimeType: 'text/plain' };
    const result = await submit({
      activePluginEngine: syntheticPluginEngine, message: 'Read marker.txt', files: [file],
      worktree: { enabled: true, sourceBranch: 'feature/marker' },
      finishPluginCheckout: async () => { throw new Error('fixture checkout failed'); },
    });
    expect(result.errors).toEqual([expect.objectContaining({ message: 'fixture checkout failed' })]);
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.environment.rememberCreatedWorkspace).not.toHaveBeenCalled();
    const [preview] = result.environment.sessionsStore.setCreationPreview.mock.calls[0];
    expect(preview.message.content).toBe('Read marker.txt');
    expect(preview.row.workingDir).toBe('');
    expect(result.environment.navigate).toHaveBeenCalledTimes(1);
    const [failure] = result.environment.sessionsStore.setCreationPreview.mock.calls.at(-1)!;
    await failure.editAfterFailure();
    expect(result.environment.restoreRemoteOptimisticDraft).toHaveBeenCalledWith('remote-create-draft-remote-created',
      expect.objectContaining({ text: plainTextToTiptapDoc('Read marker.txt'), attachments: [file] }));
    expect(result.environment.setDraftPermissionOverride).toHaveBeenCalledExactlyOnceWith(
      'remote-create-draft-remote-created', preview.row.permissionMode,
    );
    expect(result.environment.patchDraft).toHaveBeenCalledWith(expect.objectContaining({
      pluginEngine: expect.objectContaining({ providerId: syntheticPluginEngine.engine.providerId }),
    }));
    expect(result.environment.navigate).toHaveBeenLastCalledWith('/cc-agent/new', expect.any(Object));
  });

  it('blocks a checked worktree whose source branch is not ready instead of sending in the repo', async () => {
    const result = await submit({ activePluginEngine: syntheticPluginEngine,
      worktree: { enabled: true, sourceBranch: '', branchPreferenceReady: false } });
    expect(result.toastError).toHaveBeenCalledWith('ccAgent.draft.deviceStillLoading');
    expect(result.ipcCreate).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
  });

  // 2026-11-26 回归：本机使用插件引擎（acp）新建任务时漏调 rememberCreatedWorkspace()，
  // 导致曾经在另一台电脑建过任务后，此后本机新建任务默认设备一直回到旧远程设备。
  // 生产入口：NewMakerDraftRoute 真实 handleSend -> sendWithPluginEngine 本机分支（项目 / 对话 / worktree）。
  // 最小失败输入：本机草稿选中 activePluginEngine 并成功发送，rememberCreatedWorkspace 未被调用；tier：unit。
  it.each([
    ['/fixture/repo', { enabled: false, sourceBranch: 'remembered' }],
    ['/fixture/linked', { enabled: true, sourceBranch: 'remembered', confirmedIneligible: true }],
  ] as const)('continues sending directly from %s when no new checkout applies', async (workingDir, worktree) => {
    const result = await submit({ activePluginEngine: syntheticPluginEngine, workingDir, worktree });
    const [[created]] = result.ipcCreate.mock.calls;
    expect(created).toMatchObject({ workingDir, agentKind: 'acp' });
    expect(created).not.toHaveProperty('localPluginWorktree');
    expect(result.environment.rememberCreatedWorkspace).toHaveBeenCalledOnce();
    expect(result.sendMessage).toHaveBeenCalledExactlyOnceWith(
      created.id, 'hello', syntheticPluginEngine.modelId, '', 'default',
      workingDir, [], [], expect.any(Object),
    );
  });

  it('sends a standalone dialogue without a project even with a remembered worktree setting', async () => {
    const result = await submit({
      activePluginEngine: syntheticPluginEngine, workingDir: '',
      worktree: { enabled: true, sourceBranch: 'remembered' },
    });
    const [[created]] = result.ipcCreate.mock.calls;
    expect(created).toMatchObject({ workspaceKind: 'dialogue', agentKind: 'acp' });
    expect(created).not.toHaveProperty('localPluginWorktree');
    expect(result.environment.rememberCreatedWorkspace).toHaveBeenCalledOnce();
    expect(result.sendMessage).toHaveBeenCalledExactlyOnceWith(
      created.id, 'hello', syntheticPluginEngine.modelId, '', 'default',
      '/isolated/dialogue', [], [], expect.any(Object),
    );
  });

  // 2026-11-25 用户反馈：项目在另一台电脑(远程控制)或引擎在另一台电脑时，勾选 worktree 直接报
  // 「插件引擎暂不支持在 worktree 中新建任务」。worktree 跟着项目所在的电脑建，与内置引擎同一规则：
  // 远程项目经被控端两步预创建(先 worktree:create，再以检出路径 + 同一 id 建任务)，本机项目由本机检出。
  // 最小失败输入：deviceId=task-b 或 engine.deviceId=engine-b，worktree 勾选。tier：unit。
  it('checks out the worktree on the controlled computer before creating a remote plugin engine task', async () => {
    const result = await submit({
      deviceId: 'task-b', dlPluginEngine: { providerId: syntheticPluginEngine.engine.providerId, modelId: 'gemini-3-pro' },
      activePluginEngine: syntheticPluginEngine,
      worktree: { enabled: true, sourceBranch: 'main', supportsRecoveryKeyDiscard: true },
    });
    const channels = result.invokeRemote.mock.calls.map(([, channel]) => channel);
    const worktreeIndex = channels.indexOf('worktree:create');
    const createIndex = channels.indexOf('maker:create-session');
    expect(worktreeIndex).toBeGreaterThanOrEqual(0);
    expect(createIndex).toBeGreaterThan(worktreeIndex);
    const worktreeRequest = result.invokeRemote.mock.calls[worktreeIndex][2][0];
    const createArgs = result.invokeRemote.mock.calls[createIndex][2][0];
    expect(worktreeRequest).toMatchObject({ baseRepo: '/fixture/repo', sourceBranch: 'main', sessionId: createArgs.id });
    expect(createArgs).toMatchObject({ agentKind: 'acp', providerId: syntheticPluginEngine.engine.providerId,
      workingDir: '/fixture/repo/.cindy-worktrees/creator' });
    expect(result.toastError).not.toHaveBeenCalled();
    expect(result.ipcCreate).not.toHaveBeenCalled();
  });

  it('checks out the worktree here when the plugin engine runs on another computer', async () => {
    const result = await submit({
      activePluginEngine: { ...syntheticPluginEngine, engine: { ...syntheticPluginEngine.engine, deviceId: 'engine-b' } },
      worktree: { enabled: true, sourceBranch: 'main' },
    });
    const [[created]] = result.ipcCreate.mock.calls;
    expect(created).toMatchObject({ agentKind: 'acp', agentDeviceId: 'engine-b', workingDir: '/fixture/repo',
      localPluginWorktree: { name: 'creator', sourceBranch: 'main' } });
    expect(result.sendMessage).toHaveBeenCalledExactlyOnceWith(
      created.id, 'hello', syntheticPluginEngine.modelId, '', 'default',
      '/fixture/repo/.cindy-worktrees/creator', [], [], expect.any(Object),
    );
    expect(result.environment.rememberCreatedWorkspace).toHaveBeenCalledOnce();
    expect(result.toastError).not.toHaveBeenCalled();
  });
});

// 生产入口与可观察结果：NewMakerDraftRoute 真实的 handleSend + sendWithPluginEngine；在 A 电脑切到 B 电脑工作时，
// 选中 B 电脑的插件引擎会经 maker:create-session 创建 acp 会话并直发首条(含 / 命令)，目录未就绪时拦住发送不退回内置模型。
// 规则依据：acp-plugin-bridge 远程控制建任务协议与「插件引擎自己解释 / 命令；未确认引擎时不把消息交给未选择的模型」。
// 覆盖缺口：此前 Desktop 新建页对 isDeviceLinkDraft 禁用了插件引擎且 sendWithPluginEngine 只支持本机 createSession。
// 最小失败输入与 tier：unit；deviceId='task-b' 选插件引擎仍调本机 createSession、把 /plan 分流到 setPending，或目录未到时落入内置模型。
describe('controlled-computer plugin engine submission', () => {
  const activePluginEngine: ActivePluginEngine = {
    engine: {
      key: 'agy-plugin:agy',
      providerId: 'acp-plugin:agy-plugin:agy',
      ghostId: 'agy-plugin',
      harnessId: 'agy',
      name: 'Antigravity',
      availability: { state: 'available' },
      models: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', efforts: ['low', 'high'], defaultEffort: 'high' }],
      permissionModes: [{ id: 'default', displayName: 'Default' }, { id: 'bypassPermissions', displayName: 'Full access' }],
      defaultPermissionMode: 'default',
    },
    modelId: 'gemini-3-pro',
    effort: 'high',
    permissionMode: 'default',
  };
  it('creates an acp session on computer B and sends a slash first message directly without local session creation', async () => {
    const result = await submit({
      deviceId: 'task-b',
      message: '/plan inspect repo',
      activePluginEngine: syntheticPluginEngine,
      createRemote: async (id) => ({ sessionId: id, workDir: '/peer/dialogue' }),
    });
    expect(result.errors).toEqual([]);
    expect(result.createSession).not.toHaveBeenCalled();
    expect(result.invokeRemote).toHaveBeenCalledWith('task-b', 'maker:create-session', [
      expect.objectContaining({
        id: 'remote-created',
        agentKind: 'acp',
        providerId: 'acp-plugin:agy-plugin:agy',
        model: 'gemini-3-pro',
        effort: 'high',
        permissionMode: 'default',
        fastMode: false,
      }),
    ]);
    expect(result.sendMessage).toHaveBeenCalledWith(
      'remote-created',
      '/plan inspect repo',
      'gemini-3-pro',
      'high',
      'default',
      '/peer/dialogue',
      [],
      [],
      expect.any(Object),
    );
    expect(result.setPending).not.toHaveBeenCalled();
  });

  // 2026-11-23 用户反馈：A 远控 B 新建任务时用不了 B 收到的插件供应商分享(内置供应商分享可以)。
  // 最小失败输入：被控电脑草稿选中 B 名单里 `share:s1` 的引擎；修复前 maker:create-session 不带 agentDeviceId，
  // B 会在自己身上找这个引擎(没装就失败，装了同款就悄悄用错)。任务仍建在 B，Agent 在分享上运行。
  it('creates the task on computer B with its Agent on the share chosen from B’s sources', async () => {
    const result = await submit({
      deviceId: 'task-b',
      message: 'hello',
      activePluginEngine: { ...activePluginEngine, engine: { ...activePluginEngine.engine, deviceId: 'share:s1' } },
      createRemote: async (id) => ({ sessionId: id, workDir: '/peer/dialogue' }),
    });
    expect(result.errors).toEqual([]);
    expect(result.createSession).not.toHaveBeenCalled();
    expect(result.invokeRemote).toHaveBeenCalledWith('task-b', 'maker:create-session', [
      expect.objectContaining({ agentKind: 'acp', providerId: 'acp-plugin:agy-plugin:agy', agentDeviceId: 'share:s1' }),
    ]);
  });

  it('blocks sending when computer B’s selected plugin engine is unavailable instead of falling through to a built-in model', async () => {
    const result = await submit({
      deviceId: 'task-b',
      dlPluginEngine: { providerId: 'acp-plugin:agy-plugin:agy', modelId: 'gemini-3-pro' },
    });
    expect(result.toastWarning).toHaveBeenCalledWith('newChat.pluginEngines.unavailable');
    expect(result.invokeRemote).not.toHaveBeenCalled();
    expect(result.createSession).not.toHaveBeenCalled();
  });

  // 生产入口与可观察结果：NewMakerDraftRoute 真实的 pluginEnginesProps.onSelectEffort；
  // 仅调当前插件引擎模型强度时保留既有 modelGroup 与 sourcePinned，不把合并路由误清并钉死；
  // 调到其他模型/设备时则走完整选择分支，清掉 modelGroup 并钉选 sourcePinned。
  // 规则依据：docs/product-rules/model-groups.md — 合并路由草稿仅调强度不脱离智能路由。
  // 覆盖缺口：此前 pluginEnginesProps 未提供 onSelectEffort，收起态快捷按钮直接走 onSelect 导致合并路由丢失。
  // 最小失败输入与 tier：unit；草稿处于合并插件引擎路由，调用 onSelectEffort 只改 effort。
  it('preserves merged modelGroup and sourcePinned when onSelectEffort adjusts only effort on the active plugin engine (local and controlled)', () => {
    // 1. 本机草稿（含合并路由）
    let localDraft = {
      pluginEngine: {
        providerId: 'acp-plugin:agy-plugin:agy',
        deviceId: 'dev-seoul',
        modelId: 'gemini-3-pro',
        effort: 'medium' as const,
        permissionMode: 'default' as const,
      },
      pluginModel: null,
      modelGroup: { type: 'route' as const, id: 'src:antigravity|gemini-3-pro' },
      sourcePinned: false,
      agentDeviceId: null,
      agentDeviceName: null,
    };
    const localPatchDraft = vi.fn((patch: Record<string, unknown>) => {
      localDraft = { ...localDraft, ...patch };
    });
    const buildLocalProps = runInNewContext(executable('pluginEnginesProps'), {
      pluginEnginesAllowed: true,
      controlledPluginEnginesAllowed: false,
      effectiveDeviceLinkDeviceId: null,
      pluginEngineList: [activePluginEngine.engine],
      pluginEngineDevices: [],
      pluginEngineChoices: [activePluginEngine.engine],
      activePluginEngine,
      dlPluginEngine: null,
      readPluginEngineCatalogues: vi.fn(),
      setAlternateModel: vi.fn(),
      forgetRemoteAlternateDraftModel: vi.fn(),
      rebaseDraftFromStorage: () => localDraft,
      patchDraft: localPatchDraft,
      getDraftPermissionPreference: () => 'default',
      isPluginEnginePermissionModeId: () => true,
      setDlSel: vi.fn(),
      dlSeedKeyRef: { current: null },
      dlSeedCapabilitiesRef: { current: null },
      dlRuntimeTouchedRef: { current: false },
      dlExplicitChoiceRef: { current: false },
      setRemoteDraftPluginEngine: vi.fn(),
      remoteDraftPermissionForDevice: null,
      remoteDraftPermissionRef: { current: null },
      localModelGroupsRef: { current: { allowed: false, config: { routes: [], sourceRoutes: [] } } },
      resolveDraftPluginSourceRoute,
      rememberLocalWorkdirModelChoice: vi.fn(),
      clearPendingLocalWorkdirModelRestore: vi.fn(),
    });
    const localProps = buildLocalProps();
    localProps.onSelectEffort({
      providerId: 'acp-plugin:agy-plugin:agy',
      deviceId: 'dev-seoul',
      modelId: 'gemini-3-pro',
      effort: 'high',
    });
    expect(localDraft.pluginEngine.effort).toBe('high');
    expect(localDraft.modelGroup).toEqual({ type: 'route', id: 'src:antigravity|gemini-3-pro' });
    expect(localDraft.sourcePinned).toBe(false);

    // 调到另一台设备的同一模型：视为切换具体成员，清掉 modelGroup 并钉选 sourcePinned。
    localProps.onSelectEffort({
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-3-pro',
      effort: 'low',
    });
    expect(localDraft.pluginEngine).toEqual(expect.objectContaining({
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-3-pro',
      effort: 'low',
    }));
    expect(localDraft.modelGroup).toBeNull();
    expect(localDraft.sourcePinned).toBe(true);

    // 2. 被控电脑草稿（含合并路由）
    let remoteDraft = {
      modelGroup: { type: 'route' as const, id: 'src:antigravity|gemini-3-pro' },
      sourcePinned: false,
      agentDeviceId: null,
      agentDeviceName: null,
    };
    let remoteSel: { deviceId: string; selection: PluginEngineSelection } | null = {
      deviceId: 'task-b',
      selection: { providerId: 'acp-plugin:agy-plugin:agy', modelId: 'gemini-3-pro', effort: 'medium' },
    };
    const remotePatchDraft = vi.fn((patch: Record<string, unknown>) => {
      remoteDraft = { ...remoteDraft, ...patch };
    });
    const setRemoteDraftPluginEngine = vi.fn(
      (updater: (prev: typeof remoteSel) => typeof remoteSel) => {
        remoteSel = updater(remoteSel);
      },
    );
    const buildControlledProps = runInNewContext(executable('pluginEnginesProps'), {
      pluginEnginesAllowed: false,
      controlledPluginEnginesAllowed: true,
      effectiveDeviceLinkDeviceId: 'task-b',
      pluginEngineList: [],
      pluginEngineDevices: [],
      pluginEngineChoices: [activePluginEngine.engine],
      activePluginEngine,
      dlPluginEngine: remoteSel.selection,
      readPluginEngineCatalogues: vi.fn(),
      setAlternateModel: vi.fn(),
      forgetRemoteAlternateDraftModel: vi.fn(),
      rebaseDraftFromStorage: () => remoteDraft,
      patchDraft: remotePatchDraft,
      getDraftPermissionPreference: () => 'default',
      isPluginEnginePermissionModeId: () => true,
      setDlSel: vi.fn(),
      dlSeedKeyRef: { current: null },
      dlSeedCapabilitiesRef: { current: null },
      dlRuntimeTouchedRef: { current: false },
      dlExplicitChoiceRef: { current: false },
      setRemoteDraftPluginEngine,
      remoteDraftPermissionForDevice: null,
      remoteDraftPermissionRef: { current: null },
      localModelGroupsRef: { current: { allowed: false, config: { routes: [], sourceRoutes: [] } } },
      resolveDraftPluginSourceRoute,
      rememberLocalWorkdirModelChoice: vi.fn(),
      clearPendingLocalWorkdirModelRestore: vi.fn(),
    });
    const controlledProps = buildControlledProps();
    controlledProps.onSelectEffort({
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-3-pro',
      effort: 'high',
    });
    expect(remoteSel?.selection.effort).toBe('high');
    expect(remoteDraft.modelGroup).toEqual({ type: 'route', id: 'src:antigravity|gemini-3-pro' });
    expect(remoteDraft.sourcePinned).toBe(false);
    expect(remotePatchDraft).not.toHaveBeenCalled();

    // 3. 远控选择具体插件模型不污染本机持久草稿的 sourcePinned；切回本机后仍保留未钉选态，
    // 远控期间按插件引擎与路由附挂状态推导钉选。
    controlledProps.onSelect({
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-3-pro',
      effort: 'low',
    });
    expect(remoteDraft.modelGroup).toBeNull();
    expect(remoteDraft.sourcePinned).toBe(false);
    remotePatchDraft.mockClear();
    controlledProps.onSelect({
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-3-pro',
      effort: 'high',
    });
    expect(remotePatchDraft).not.toHaveBeenCalled();
    expect(remoteDraft.sourcePinned).toBe(false);

    const buildModelGroupsProps = (dlPluginEngine: PluginEngineSelection | null) =>
      runInNewContext(executable('modelGroupsProps'), {
        modelGroupsAllowed: true,
        modelGroupsConfig: { routes: [], sourceRoutes: [] },
        effectiveDisplayModelGroup: null,
        navigate: vi.fn(),
        isDeviceLinkDraft: Boolean(dlPluginEngine),
        effectiveRemoteHostId: null,
        modelGroupDevices: [],
        setAlternateModel: vi.fn(),
        forgetRemoteAlternateDraftModel: vi.fn(),
        setRemoteDraftPluginEngine,
        attachAlternateModelGroup: vi.fn(() => false),
        routeTaskEffortKey: null,
        routeTaskEffortValue: null,
        setRouteTaskEffort: vi.fn(),
        getDraft: () => remoteDraft,
        patchDraft: remotePatchDraft,
        sourcePinnedForRouting: runInNewContext(executable('sourcePinnedForRouting'), {
          draft: remoteDraft,
          dlPluginEngine,
        }),
        unresolvedDraftPluginEngine: false,
        rememberLocalWorkdirModelChoice: vi.fn(),
        clearPendingLocalWorkdirModelRestore: vi.fn(),
      })();
    expect(buildModelGroupsProps(remoteSel?.selection ?? null)?.memberPinned).toBe(true);
    expect(buildModelGroupsProps(null)?.memberPinned).toBe(false);
  });
});

// 测试价值
// - 生产入口与可观察结果：NewMakerDraftRoute 真实 handleSend 在草稿选着插件引擎但 activeModelGroup 残留了
//   休眠内置模型的合并路由时，发送必须丢弃错配内置路由——插件引擎有自身合并路由时走自身路由，无合并路由时直走插件引擎。
// - 规则/Bug 依据：2026-12-03 线上问题——草稿选着 Antigravity 发送时被残留的 Anthropic Fable 5.2 路由劫持。
// - 现有覆盖缺口：此前 handleSend 插件引擎测试未覆盖 activeModelGroup 错挂内置合并路由的防御路径。
// - 最小失败输入：activePluginEngine=Antigravity + activeModelGroup={type:'route',id:'src:anthropic-fable'}。
// - tier：unit（真实 handleSend + vm 沙箱）。
describe('local plugin engine merged source route submission', () => {
  it('ignores a poisoned built-in source route on handleSend when sending with an active plugin engine', async () => {
    const poisoned = { type: 'route' as const, id: 'src:anthropic-fable' };
    const anthropicOnlyConfig = {
      sourceRoutes: [{
        id: 'auto:anthropic',
        name: 'Anthropic',
        strategy: 'expiring' as const,
        auto: true as const,
        sources: [{ providerId: 'anthropic' }],
      }],
      routes: [{
        id: poisoned.id,
        name: 'Claude Fable 5.2',
        strategy: 'expiring' as const,
        parent: { id: 'auto:anthropic', name: 'Anthropic' },
        candidates: [{ agentKind: 'cc' as const, providerId: 'anthropic', model: 'claude-fable-5-2' }],
      }],
    };
    const directResult = await submit({
      activePluginEngine: syntheticPluginEngine,
      activeModelGroup: poisoned,
      sourceRoutes: anthropicOnlyConfig,
    });
    expect(directResult.errors).toEqual([]);
    expect(directResult.environment.resolveDraftModelGroup).not.toHaveBeenCalled();
    expect(directResult.ipcCreate).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'acp',
      providerId: syntheticPluginEngine.engine.providerId,
      model: syntheticPluginEngine.modelId,
    }));

    const bothConfig = {
      sourceRoutes: [
        ...anthropicOnlyConfig.sourceRoutes,
        {
          id: 'auto:antigravity',
          name: 'Antigravity',
          strategy: 'expiring' as const,
          auto: true as const,
          sources: [{ providerId: syntheticPluginEngine.engine.providerId }],
        },
      ],
      routes: [
        ...anthropicOnlyConfig.routes,
        {
          id: 'src:agy-pro',
          name: 'Gemini 3 Pro',
          strategy: 'expiring' as const,
          parent: { id: 'auto:antigravity', name: 'Antigravity' },
          candidates: [{ agentKind: 'acp' as const, providerId: syntheticPluginEngine.engine.providerId, model: syntheticPluginEngine.modelId }],
        },
      ],
    };
    const mergedResult = await submit({
      activePluginEngine: syntheticPluginEngine,
      activeModelGroup: poisoned,
      sourceRoutes: bothConfig,
      modelGroupRoute: {
        outcome: 'routed',
        groupName: 'Antigravity',
        modelName: 'Gemini 3 Pro',
        sourceName: 'Antigravity',
        route: {
          agentKind: 'acp',
          providerId: syntheticPluginEngine.engine.providerId,
          model: syntheticPluginEngine.modelId,
          effort: 'high',
        },
        why: 'expiring',
        quota: null,
        trace: [],
      },
    });
    expect(mergedResult.errors).toEqual([]);
    expect(mergedResult.environment.resolveDraftModelGroup).toHaveBeenCalledWith(
      { type: 'route', id: 'src:agy-pro' },
      expect.anything(),
    );
    expect(mergedResult.environment.resolveDraftModelGroup).not.toHaveBeenCalledWith(poisoned, expect.anything());
  });
});

// 测试价值
// - 生产入口与可观察结果：真实联动 NewMakerDraftRoute 的 pluginEnginesProps、modelGroupsProps、
//   latestLocalWorkdirChoice、rememberCreatedWorkspace、sendWithPluginEngine、handleSend、
//   prepareLocalWorkdirModelRestore、buildRestoredWorkdirChoicePlan 及异步目录补恢复 effect
//   与真实 newMakerDraft / workdirModelMemory 存储。
// - 规则/Bug 依据：PR #15395 评审意见 —— 1) 合并插件引擎路由调档与建任务不得被记成单成员锁死；
//   2) 创建请求在途时另一窗口改写草稿、同一目录新选模或切账号不得覆盖新选择/污染新账号；
//   3) 异步加载慢时切目录不得丢弃合法插件记忆，加载就绪后需补做恢复并在手动改选/切目录/切账号后取消；
//   4) 插件引擎从仓库子目录建 worktree 时，检出用仓库根路径，但最近工作区与模型记忆只归属子目录、不改写仓库根偏好。
// - 现有覆盖缺口：此前单测分别测了存储与组件，未覆盖目录切换 → 选择/调档 → 创建任务 → 切回目录、
//   子目录 worktree 建任务以及同目录双窗口在途竞争的全链路联动。
// - 最小失败输入：1) 选合并插件引擎路由并调档 high → 建任务 → 切去 repo-b 再切回 repo-a；2) 窗口 A 发送等待期间
//   窗口 B 对同目录显式改选 Y、对异目录写入或切账号；3) pluginModelsLoaded=false 时切目录再异步就绪；
//   4) 仓库根 /work/monorepo 与子目录 /work/monorepo/packages/sub 各有不同模型时从子目录开 worktree。
// - tier：unit（真实回调 + 真实 store + 共享内存 localStorage）。
describe('per-workdir model memory end-to-end linkage', () => {
  function makeStorage() {
    const map = new Map<string, string>();
    return {
      get length() { return map.size; },
      key: (index: number) => Array.from(map.keys())[index] ?? null,
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value); },
      removeItem: (key: string) => { map.delete(key); },
      clear: () => { map.clear(); },
    };
  }

  it('preserves merged local plugin-engine route across select, effort tune, task creation, and switching back', async () => {
    const storage = makeStorage();
    vi.stubGlobal('window', { localStorage: storage });
    vi.stubGlobal('localStorage', storage);
    draftStore.__resetForTest();
    workdirModelMemory.__resetForTest();
    workdirModelMemory.setWorkdirModelMemoryOwner('owner-1');
    try {
      const mergedRoute = { type: 'route' as const, id: 'src:antigravity|gemini-3-pro' };
      const engine = {
        key: 'agy-plugin:agy',
        ghostId: 'agy-plugin',
        harnessId: 'agy',
        providerId: 'acp-plugin:agy-plugin:agy',
        name: 'Antigravity',
        availability: { state: 'available' as const },
        models: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', efforts: ['low', 'medium', 'high'] as Array<'low' | 'medium' | 'high'> }],
        defaultPermissionMode: 'default' as const,
        permissionModes: [{ id: 'default' as const, displayName: 'Default' }],
      };
      const mergedConfig: ModelGroupsConfig = {
        sourceRoutes: [{
          id: 'auto:antigravity',
          name: 'Antigravity',
          strategy: 'order',
          sources: [{ providerId: engine.providerId }],
        }],
        routes: [{
          id: mergedRoute.id,
          name: 'Gemini 3 Pro',
          strategy: 'order',
          parent: { id: 'auto:antigravity', name: 'Antigravity' },
          candidates: [{ agentKind: 'acp', providerId: engine.providerId, model: 'gemini-3-pro' }],
        }],
      };

      const repoA = '/work/repo-merged-a';
      const repoB = '/work/repo-merged-b';
      draftStore.patchDraft({ workingDir: repoA });

      const dirPickBeforeSignatureRef = { current: null as string | null };
      const pendingWorkdirRestoreRef = { current: null as { workdirKey: string; ownerGeneration: { dataOwnerId: string | null; generation: number }; choice: workdirModelMemory.WorkdirModelChoice } | null };
      const clearPendingLocalWorkdirModelRestore = () => {
        dirPickBeforeSignatureRef.current = null;
        pendingWorkdirRestoreRef.current = null;
      };
      const rememberLocalWorkdirModelChoice = (choice: workdirModelMemory.WorkdirModelChoice | null) => {
        clearPendingLocalWorkdirModelRestore();
        const dir = draftStore.getDraft().workingDir;
        if (dir) workdirModelMemory.setWorkdirModelChoice(dir, choice, { ownerId: 'owner-1' });
      };

      const buildPluginProps = () =>
        runInNewContext(executable('pluginEnginesProps'), {
          pluginEnginesAllowed: true,
          controlledPluginEnginesAllowed: false,
          effectiveDeviceLinkDeviceId: null,
          pluginEngineList: [engine],
          pluginEngineDevices: [],
          pluginEngineChoices: [engine],
          activePluginEngine: resolveActivePluginEngine([engine], draftStore.getDraft().pluginEngine, 'default'),
          dlPluginEngine: null,
          readPluginEngineCatalogues: vi.fn(),
          setAlternateModel: vi.fn(),
          forgetRemoteAlternateDraftModel: vi.fn(),
          rebaseDraftFromStorage: draftStore.rebaseDraftFromStorage,
          patchDraft: draftStore.patchDraft,
          getDraftPermissionPreference: draftStore.getDraftPermissionPreference,
          isPluginEnginePermissionModeId,
          setDlSel: vi.fn(),
          dlSeedKeyRef: { current: null },
          dlSeedCapabilitiesRef: { current: null },
          dlRuntimeTouchedRef: { current: false },
          dlExplicitChoiceRef: { current: false },
          setRemoteDraftPluginEngine: vi.fn(),
          remoteDraftPermissionForDevice: null,
          remoteDraftPermissionRef: { current: null },
          localModelGroupsRef: { current: { allowed: true, config: mergedConfig } },
          resolveDraftPluginSourceRoute,
          rememberLocalWorkdirModelChoice,
          clearPendingLocalWorkdirModelRestore,
        })();

      const buildGroupProps = () =>
        runInNewContext(executable('modelGroupsProps'), {
          modelGroupsAllowed: true,
          modelGroupsConfig: mergedConfig,
          effectiveDisplayModelGroup: draftStore.getDraft().modelGroup,
          navigate: vi.fn(),
          isDeviceLinkDraft: false,
          effectiveRemoteHostId: null,
          pluginEngineChoices: [engine],
          modelGroupDevices: [],
          setAlternateModel: vi.fn(),
          forgetRemoteAlternateDraftModel: vi.fn(),
          setRemoteDraftPluginEngine: vi.fn(),
          attachAlternateModelGroup: vi.fn(() => false),
          routeTaskEffortKey: null,
          routeTaskEffortValue: null,
          setRouteTaskEffort: vi.fn(),
          rebaseDraftFromStorage: draftStore.rebaseDraftFromStorage,
          patchDraft: draftStore.patchDraft,
          resolveActivePluginEngine,
          attachedSourceRouteForPluginEngine,
          buildBuiltinWorkdirModelChoice: workdirModelMemory.buildBuiltinWorkdirModelChoice,
          sourcePinnedForRouting: draftStore.getDraft().sourcePinned,
          unresolvedDraftPluginEngine: false,
          rememberLocalWorkdirModelChoice,
          clearPendingLocalWorkdirModelRestore,
        })();

      // 1. 选择合并插件引擎路由（onSelect + onAttach）
      buildPluginProps().onSelect({ providerId: engine.providerId, modelId: 'gemini-3-pro', effort: 'medium' });
      buildGroupProps().onAttach(mergedRoute);
      expect(workdirModelMemory.getWorkdirModelChoice(repoA)).toEqual({
        kind: 'model-group',
        modelGroup: mergedRoute,
        pluginEngine: { providerId: engine.providerId, modelId: 'gemini-3-pro', effort: 'medium' },
      });

      // 2. 在胶囊右侧快捷调档为 high：必须保留合并路由与新档位，不得退化成单成员 plugin-engine
      buildPluginProps().onSelectEffort({ providerId: engine.providerId, modelId: 'gemini-3-pro', effort: 'high' });
      expect(workdirModelMemory.getWorkdirModelChoice(repoA)).toEqual({
        kind: 'model-group',
        modelGroup: mergedRoute,
        pluginEngine: { providerId: engine.providerId, modelId: 'gemini-3-pro', effort: 'high' },
      });

      // 3. 计算提交时的 latestLocalWorkdirChoice 并经 rememberCreatedWorkspace 写回：保持完整合并路由
      const activeEngine = resolveActivePluginEngine([engine], draftStore.getDraft().pluginEngine, 'default');
      const choiceAtSend = runInNewContext(executable('latestLocalWorkdirChoice'), {
        localProjectWorkingDir: repoA,
        effectiveAgentDeviceId: undefined,
        localAlternate: null,
        activePluginModel: null,
        activePluginEngine: activeEngine,
        modelGroupsConfig: mergedConfig,
        activeModelGroup: mergedRoute,
        sourceRoutesImplicit: true,
        resolveDraftPluginSourceRoute,
        effectiveDisplayModelGroup: mergedRoute,
        activeSourceRouteName: 'Antigravity',
        draft: draftStore.getDraft(),
        draftInitialModel: 'claude-sonnet-4-6',
        chatInitialProviderId: 'anthropic',
        draftInitialEffort: 'high',
        effectiveFastMode: false,
        selectedFavoriteUid: null,
        buildBuiltinWorkdirModelChoice: workdirModelMemory.buildBuiltinWorkdirModelChoice,
      })();
      expect(choiceAtSend).toEqual({
        kind: 'model-group',
        modelGroup: mergedRoute,
        pluginEngine: { providerId: engine.providerId, modelId: 'gemini-3-pro', effort: 'high' },
      });

      const ownerGen = { dataOwnerId: 'owner-1', generation: 1 };
      const rememberCreated = runInNewContext(executable('rememberCreatedWorkspace'), {
        dataOwnerId: 'owner-1',
        effectiveDeviceLinkDeviceId: undefined,
        effectiveDeviceLinkDeviceName: null,
        effectiveRemoteHostId: null,
        effectiveWorkingDir: repoA,
        recordRecentDeviceUsage: vi.fn(),
        rememberCreatedTaskWorkspace: vi.fn(),
        isDataOwnerGenerationCurrent: () => true,
        setWorkdirModelChoice: workdirModelMemory.setWorkdirModelChoice,
      });
      rememberCreated({ ownerGeneration: ownerGen, ownerId: 'owner-1', workingDir: repoA, workdirChoice: choiceAtSend });
      expect(workdirModelMemory.getWorkdirModelChoice(repoA)).toEqual(choiceAtSend);

      // 4. 切换到 repo-b 并选单成员，再切回 repo-a：完整恢复合并路由（sourcePinned=false）及 high 档位
      draftStore.patchDraft({ workingDir: repoB, modelGroup: null, pluginEngine: null, sourcePinned: true });
      const selectabilityCtx: workdirModelMemory.WorkdirModelSelectabilityContext = {
        providers: [],
        providersLoaded: true,
        availableVendors: new Set(['cc', 'pi']),
        availableAgentsLoaded: true,
        modelGroupsAllowed: true,
        modelGroupsLoaded: true,
        modelGroupsConfig: mergedConfig,
        pluginModelsAllowed: true,
        pluginModelsLoaded: true,
        pluginModels: [],
        pluginEnginesAllowed: true,
        pluginEnginesLoaded: true,
        pluginEngines: [engine],
      };
      const buildPlan = runInNewContext(executable('buildRestoredWorkdirChoicePlan'), {
        workdirModelSelectabilityContext: selectabilityCtx,
        isWorkdirPluginEngineChoiceSelectable: workdirModelMemory.isWorkdirPluginEngineChoiceSelectable,
        attachedSourceRouteForPluginEngine,
        isWorkdirBuiltinChoiceSelectable: workdirModelMemory.isWorkdirBuiltinChoiceSelectable,
        getDraftPermissionPreference: draftStore.getDraftPermissionPreference,
        rebaseDraftFromStorage: draftStore.rebaseDraftFromStorage,
        isPluginEnginePermissionModeId,
        dbToMakerAgentKind,
        normalizeDbAgentKind,
        setDraftFavoriteAnchor: vi.fn(),
        switchVendor: draftStore.switchVendor,
        patchVendorPrefs: draftStore.patchVendorPrefs,
        setProviderModelEffort: vi.fn(),
        setEffortForModel: vi.fn(),
        setProviderModelFast: vi.fn(),
        setFastModeForModel: vi.fn(),
      });
      const prepareRestore = runInNewContext(executable('prepareLocalWorkdirModelRestore'), {
        clearPendingLocalWorkdirModelRestore,
        effectiveAgentDeviceId: undefined,
        getWorkdirModelChoice: workdirModelMemory.getWorkdirModelChoice,
        evaluateWorkdirModelChoiceSelectability: workdirModelMemory.evaluateWorkdirModelChoiceSelectability,
        workdirModelSelectabilityContext: selectabilityCtx,
        normalizeWorkdirMemoryKey: workdirModelMemory.normalizeWorkdirMemoryKey,
        pendingWorkdirRestoreRef,
        getDataOwnerGeneration: () => ownerGen,
        dirPickBeforeSignatureRef,
        shownModelSignature: 'builtin:cc:anthropic:claude-sonnet-4-6:high:false',
        setAlternateModel: vi.fn(),
        buildRestoredWorkdirChoicePlan: buildPlan,
      });

      const restored = prepareRestore(
        { deviceId: null, remoteHostId: null, workingDir: repoA },
        { deviceChanged: false, workingDirChanged: true },
      );
      draftStore.patchDraft({ workingDir: repoA, ...restored.draftFields });
      restored.afterPatch?.();

      expect(draftStore.getDraft().modelGroup).toEqual(mergedRoute);
      expect(draftStore.getDraft().sourcePinned).toBe(false);
      expect(draftStore.getDraft().pluginEngine).toEqual(expect.objectContaining({
        providerId: engine.providerId,
        modelId: 'gemini-3-pro',
        effort: 'high',
      }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('writes the submit-time snapshot rather than another window’s later model and guards account switches', async () => {
    const storage = makeStorage();
    vi.stubGlobal('window', { localStorage: storage });
    vi.stubGlobal('localStorage', storage);
    workdirModelMemory.__resetForTest();
    workdirModelMemory.setWorkdirModelMemoryOwner('owner-a');
    try {
      const repoA = '/work/window-a-repo';
      const choiceWindowA: workdirModelMemory.WorkdirModelChoice = {
        kind: 'builtin',
        vendor: 'cc',
        model: 'claude-sonnet-4-6',
        providerId: 'anthropic',
        effort: 'high',
      };
      const choiceWindowB: workdirModelMemory.WorkdirModelChoice = {
        kind: 'builtin',
        vendor: 'codex',
        model: 'gpt-5.4',
        providerId: 'openai',
        effort: 'low',
      };

      let currentGen = { dataOwnerId: 'owner-a' as string | null, generation: 1 };
      const rememberCreated = runInNewContext(executable('rememberCreatedWorkspace'), {
        dataOwnerId: 'owner-a',
        effectiveDeviceLinkDeviceId: undefined,
        effectiveDeviceLinkDeviceName: null,
        effectiveRemoteHostId: null,
        effectiveWorkingDir: repoA,
        recordRecentDeviceUsage: vi.fn(),
        rememberCreatedTaskWorkspace: vi.fn(),
        isDataOwnerGenerationCurrent: (gen: { dataOwnerId: string | null; generation: number }) =>
          gen.dataOwnerId === currentGen.dataOwnerId && gen.generation === currentGen.generation,
        setWorkdirModelChoice: workdirModelMemory.setWorkdirModelChoice,
      });

      // 窗口 A 提交时捕获快照；创建等待期间窗口 B 写入另一目录 / 改写最新渲染选择，窗口 A 成功后仍按快照写回。
      let renderedLatestChoice: workdirModelMemory.WorkdirModelChoice = choiceWindowA;
      let releaseCreate!: () => void;
      const createWait = new Promise<void>((resolve) => { releaseCreate = resolve; });
      const snapshotAtSubmit = {
        ownerGeneration: { ...currentGen },
        ownerId: 'owner-a',
        workingDir: repoA,
        workdirChoice: renderedLatestChoice,
      };
      const submitTask = (async () => {
        await createWait;
        rememberCreated(snapshotAtSubmit);
      })();

      // 模拟窗口 B 在创建在途期间把渲染态切成了 model B，同时给 repo-b 写了记忆
      renderedLatestChoice = choiceWindowB;
      workdirModelMemory.setWorkdirModelChoice('/work/window-b-repo', choiceWindowB, { ownerId: 'owner-a' });
      releaseCreate();
      await submitTask;

      expect(workdirModelMemory.getWorkdirModelChoice(repoA)).toEqual(choiceWindowA);
      expect(workdirModelMemory.getWorkdirModelChoice('/work/window-b-repo')).toEqual(choiceWindowB);

      // 若在途期间切换账号代次，旧账号快照不得污染新账号分区
      currentGen = { dataOwnerId: 'owner-b', generation: 2 };
      workdirModelMemory.setWorkdirModelMemoryOwner('owner-b');
      rememberCreated(snapshotAtSubmit);
      expect(workdirModelMemory.getWorkdirModelChoice(repoA)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('defers plugin memory restore while catalog is loading, restores once settled, and cancels on manual change', () => {
    const storage = makeStorage();
    vi.stubGlobal('window', { localStorage: storage });
    vi.stubGlobal('localStorage', storage);
    draftStore.__resetForTest();
    workdirModelMemory.__resetForTest();
    workdirModelMemory.setWorkdirModelMemoryOwner('owner-1');
    try {
      const repoPlugin = '/work/repo-plugin-slow';
      const pluginChoice: workdirModelMemory.WorkdirModelChoice = {
        kind: 'plugin-model',
        pluginModel: { pluginId: 'acme.router', modelId: 'auto-smart' },
      };
      workdirModelMemory.setWorkdirModelChoice(repoPlugin, pluginChoice, { ownerId: 'owner-1' });

      const ownerGen = { dataOwnerId: 'owner-1', generation: 5 };
      const dirPickBeforeSignatureRef = { current: null as string | null };
      const pendingWorkdirRestoreRef = {
        current: null as {
          workdirKey: string;
          ownerGeneration: { dataOwnerId: string | null; generation: number };
          choice: workdirModelMemory.WorkdirModelChoice;
        } | null,
      };
      const clearPendingLocalWorkdirModelRestore = () => {
        dirPickBeforeSignatureRef.current = null;
        pendingWorkdirRestoreRef.current = null;
      };
      const makeCtx = (loaded: boolean): workdirModelMemory.WorkdirModelSelectabilityContext => ({
        providers: [],
        providersLoaded: true,
        availableVendors: new Set(['cc']),
        availableAgentsLoaded: true,
        modelGroupsAllowed: true,
        modelGroupsLoaded: true,
        modelGroupsConfig: { routes: [], sourceRoutes: [] },
        pluginModelsAllowed: true,
        pluginModelsLoaded: loaded,
        pluginModels: loaded ? [{ pluginId: 'acme.router', id: 'auto-smart' }] : [],
        pluginEnginesAllowed: true,
        pluginEnginesLoaded: true,
        pluginEngines: [],
      });

      const makePlan = (ctx: workdirModelMemory.WorkdirModelSelectabilityContext) =>
        runInNewContext(executable('buildRestoredWorkdirChoicePlan'), {
          workdirModelSelectabilityContext: ctx,
          isWorkdirPluginEngineChoiceSelectable: workdirModelMemory.isWorkdirPluginEngineChoiceSelectable,
          attachedSourceRouteForPluginEngine,
          isWorkdirBuiltinChoiceSelectable: workdirModelMemory.isWorkdirBuiltinChoiceSelectable,
          getDraftPermissionPreference: draftStore.getDraftPermissionPreference,
          rebaseDraftFromStorage: draftStore.rebaseDraftFromStorage,
          isPluginEnginePermissionModeId,
          dbToMakerAgentKind,
          normalizeDbAgentKind,
          setDraftFavoriteAnchor: vi.fn(),
          switchVendor: draftStore.switchVendor,
          patchVendorPrefs: draftStore.patchVendorPrefs,
          setProviderModelEffort: vi.fn(),
          setEffortForModel: vi.fn(),
          setProviderModelFast: vi.fn(),
          setFastModeForModel: vi.fn(),
        });

      // 1. 切目录时插件模型列表仍在加载：记为 pending，而不是当作不可用丢弃
      const loadingCtx = makeCtx(false);
      const prepareRestore = runInNewContext(executable('prepareLocalWorkdirModelRestore'), {
        clearPendingLocalWorkdirModelRestore,
        effectiveAgentDeviceId: undefined,
        getWorkdirModelChoice: workdirModelMemory.getWorkdirModelChoice,
        evaluateWorkdirModelChoiceSelectability: workdirModelMemory.evaluateWorkdirModelChoiceSelectability,
        workdirModelSelectabilityContext: loadingCtx,
        normalizeWorkdirMemoryKey: workdirModelMemory.normalizeWorkdirMemoryKey,
        pendingWorkdirRestoreRef,
        getDataOwnerGeneration: () => ownerGen,
        dirPickBeforeSignatureRef,
        shownModelSignature: 'builtin:cc:anthropic:claude-sonnet-4-6:high:false',
        setAlternateModel: vi.fn(),
        buildRestoredWorkdirChoicePlan: makePlan(loadingCtx),
      });
      const immediate = prepareRestore(
        { deviceId: null, remoteHostId: null, workingDir: repoPlugin },
        { deviceChanged: false, workingDirChanged: true },
      );
      draftStore.patchDraft({ workingDir: repoPlugin, ...immediate.draftFields });
      expect(draftStore.getDraft().pluginModel).toBeNull();
      expect(pendingWorkdirRestoreRef.current).toMatchObject({
        workdirKey: repoPlugin,
        choice: pluginChoice,
      });

      // 2. 目录与账号一致且用户未手动改选，列表加载完成后补做恢复并记录提示前签名
      const readyCtx = makeCtx(true);
      runInNewContext(executable('deferredWorkdirRestore'), {
        pendingWorkdirRestoreRef,
        isDeviceLinkDraft: false,
        effectiveRemoteHostId: null,
        effectiveAgentDeviceId: undefined,
        effectiveWorkingDir: repoPlugin,
        normalizeWorkdirMemoryKey: workdirModelMemory.normalizeWorkdirMemoryKey,
        isDataOwnerGenerationCurrent: () => true,
        evaluateWorkdirModelChoiceSelectability: workdirModelMemory.evaluateWorkdirModelChoiceSelectability,
        workdirModelSelectabilityContext: readyCtx,
        dirPickBeforeSignatureRef,
        shownModelSignature: 'builtin:cc:anthropic:claude-sonnet-4-6:high:false',
        setAlternateModel: vi.fn(),
        buildRestoredWorkdirChoicePlan: makePlan(readyCtx),
        patchDraft: draftStore.patchDraft,
      })();
      expect(draftStore.getDraft().pluginModel).toEqual({ pluginId: 'acme.router', modelId: 'auto-smart' });
      expect(dirPickBeforeSignatureRef.current).toBe('builtin:cc:anthropic:claude-sonnet-4-6:high:false');
      expect(pendingWorkdirRestoreRef.current).toBeNull();

      // 3. 若在加载期间用户已手动改选，则取消补恢复，绝不回滚用户选择
      draftStore.patchDraft({ pluginModel: null });
      prepareRestore(
        { deviceId: null, remoteHostId: null, workingDir: repoPlugin },
        { deviceChanged: false, workingDirChanged: true },
      );
      expect(pendingWorkdirRestoreRef.current).not.toBeNull();
      clearPendingLocalWorkdirModelRestore();
      runInNewContext(executable('deferredWorkdirRestore'), {
        pendingWorkdirRestoreRef,
        isDeviceLinkDraft: false,
        effectiveRemoteHostId: null,
        effectiveAgentDeviceId: undefined,
        effectiveWorkingDir: repoPlugin,
        normalizeWorkdirMemoryKey: workdirModelMemory.normalizeWorkdirMemoryKey,
        isDataOwnerGenerationCurrent: () => true,
        evaluateWorkdirModelChoiceSelectability: workdirModelMemory.evaluateWorkdirModelChoiceSelectability,
        workdirModelSelectabilityContext: readyCtx,
        dirPickBeforeSignatureRef,
        shownModelSignature: 'builtin:cc:anthropic:claude-sonnet-4-6:high:false',
        setAlternateModel: vi.fn(),
        buildRestoredWorkdirChoicePlan: makePlan(readyCtx),
        patchDraft: draftStore.patchDraft,
      })();
      expect(draftStore.getDraft().pluginModel).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps repo root preference intact when creating a plugin-engine worktree from a repository subdirectory', async () => {
    const storage = makeStorage();
    vi.stubGlobal('window', { localStorage: storage });
    vi.stubGlobal('localStorage', storage);
    workdirModelMemory.__resetForTest();
    workdirModelMemory.setWorkdirModelMemoryOwner('owner-wt');
    try {
      const repoRoot = '/work/monorepo';
      const repoSub = '/work/monorepo/packages/sub';
      const rootChoice: workdirModelMemory.WorkdirModelChoice = {
        kind: 'builtin',
        vendor: 'codex',
        model: 'gpt-5.4',
        providerId: 'openai',
        effort: 'high',
      };
      workdirModelMemory.setWorkdirModelChoice(repoRoot, rootChoice, { ownerId: 'owner-wt' });

      const rememberCreatedTaskWorkspace = vi.fn();
      const rememberCreated = runInNewContext(executable('rememberCreatedWorkspace'), {
        dataOwnerId: 'owner-wt',
        effectiveDeviceLinkDeviceId: undefined,
        effectiveDeviceLinkDeviceName: null,
        effectiveRemoteHostId: null,
        effectiveWorkingDir: repoSub,
        recordRecentDeviceUsage: vi.fn(),
        rememberCreatedTaskWorkspace,
        isDataOwnerGenerationCurrent: () => true,
        setWorkdirModelChoice: workdirModelMemory.setWorkdirModelChoice,
      });

      const result = await submit({
        storage,
        dataOwnerId: 'owner-wt',
        workingDir: repoSub,
        activePluginEngine: syntheticPluginEngine,
        worktree: {
          enabled: true,
          baseRepo: repoRoot,
          sourceBranch: 'main',
        },
        rememberCreatedWorkspace: rememberCreated,
      });
      expect(result.errors).toEqual([]);
      expect(result.ipcCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          workingDir: repoRoot,
          localPluginWorktree: expect.objectContaining({ sourceBranch: 'main' }),
        }),
      );
      expect(rememberCreatedTaskWorkspace).toHaveBeenCalledWith(
        'owner-wt',
        expect.objectContaining({ workingDir: repoSub }),
      );

      vi.stubGlobal('window', { localStorage: storage });
      vi.stubGlobal('localStorage', storage);
      expect(workdirModelMemory.getWorkdirModelChoice(repoRoot)).toEqual(rootChoice);
      expect(workdirModelMemory.getWorkdirModelChoice(repoSub)).toEqual({
        kind: 'plugin-engine',
        pluginEngine: {
          providerId: syntheticPluginEngine.engine.providerId,
          modelId: syntheticPluginEngine.modelId,
          ...(syntheticPluginEngine.effort ? { effort: syntheticPluginEngine.effort } : {}),
        },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('preserves a newer explicit selection made by another window on the same directory when an in-flight submission finishes late', async () => {
    const storage = makeStorage();
    vi.stubGlobal('window', { localStorage: storage });
    vi.stubGlobal('localStorage', storage);
    workdirModelMemory.__resetForTest();
    workdirModelMemory.setWorkdirModelMemoryOwner('owner-same');
    try {
      const choiceX: workdirModelMemory.WorkdirModelChoice = {
        kind: 'builtin',
        vendor: 'cc',
        model: 'claude-sonnet-4-6',
        providerId: 'anthropic',
        effort: 'high',
      };
      const choiceY: workdirModelMemory.WorkdirModelChoice = {
        kind: 'builtin',
        vendor: 'codex',
        model: 'gpt-5.4',
        providerId: 'openai',
        effort: 'medium',
      };

      const runConcurrentSameDirCase = async (dir: string, preseedX: boolean) => {
        vi.stubGlobal('window', { localStorage: storage });
        vi.stubGlobal('localStorage', storage);
        if (preseedX) {
          workdirModelMemory.setWorkdirModelChoice(dir, choiceX, { ownerId: 'owner-same' });
        }

        const rememberCreated = runInNewContext(executable('rememberCreatedWorkspace'), {
          dataOwnerId: 'owner-same',
          effectiveDeviceLinkDeviceId: undefined,
          effectiveDeviceLinkDeviceName: null,
          effectiveRemoteHostId: null,
          effectiveWorkingDir: dir,
          recordRecentDeviceUsage: vi.fn(),
          rememberCreatedTaskWorkspace: vi.fn(),
          isDataOwnerGenerationCurrent: () => true,
          setWorkdirModelChoice: workdirModelMemory.setWorkdirModelChoice,
        });

        let finishCreate!: (row: Record<string, unknown>) => void;
        let createEntered!: () => void;
        const entered = new Promise<void>((resolve) => { createEntered = resolve; });
        const pendingSubmit = submit({
          storage,
          dataOwnerId: 'owner-same',
          workingDir: dir,
          latestLocalWorkdirChoice: choiceX,
          rememberCreatedWorkspace: rememberCreated,
          createLocal: (body) => new Promise((resolve) => {
            finishCreate = resolve;
            createEntered();
            void body;
          }),
        });

        await entered;
        // 窗口 A 创建在途时，窗口 B 对同一目录显式改选了模型 Y（写入共享 storage）
        workdirModelMemory.setWorkdirModelChoice(dir, choiceY, { ownerId: 'owner-same' });
        finishCreate({ id: 'draft-id', workingDir: dir, model: modelId, effort: '', agentKind: 'pi', providerId });
        const result = await pendingSubmit;
        expect(result.errors).toEqual([]);

        vi.stubGlobal('window', { localStorage: storage });
        vi.stubGlobal('localStorage', storage);
        expect(workdirModelMemory.getWorkdirModelChoice(dir)).toEqual(choiceY);
      };

      // 场景 1：目录提交前已有记录 X；场景 2：目录提交前无记录（版本 null）
      await runConcurrentSameDirCase('/work/shared-same-dir', true);
      await runConcurrentSameDirCase('/work/shared-same-dir-fresh', false);

      // 场景 3：无记录目录提交 → 另一独立窗口上下文改选 Y 后点击「恢复推荐」主动清除 → 原提交晚到完成
      // 必须确认目录仍无模型记忆，不会被晚到创建结果复活成 X。
      const clearedDir = '/work/shared-same-dir-reset-recommended';
      vi.stubGlobal('window', { localStorage: storage });
      vi.stubGlobal('localStorage', storage);
      expect(workdirModelMemory.getWorkdirModelChoice(clearedDir)).toBeNull();
      const initialEmptyVersion = workdirModelMemory.getWorkdirModelChoiceVersion(clearedDir, { ownerId: 'owner-same' });
      expect(initialEmptyVersion).toBe('e:0');

      const rememberCreatedForReset = runInNewContext(executable('rememberCreatedWorkspace'), {
        dataOwnerId: 'owner-same',
        effectiveDeviceLinkDeviceId: undefined,
        effectiveDeviceLinkDeviceName: null,
        effectiveRemoteHostId: null,
        effectiveWorkingDir: clearedDir,
        recordRecentDeviceUsage: vi.fn(),
        rememberCreatedTaskWorkspace: vi.fn(),
        isDataOwnerGenerationCurrent: () => true,
        setWorkdirModelChoice: workdirModelMemory.setWorkdirModelChoice,
      });

      let finishResetCreate!: (row: Record<string, unknown>) => void;
      let resetCreateEntered!: () => void;
      const resetEntered = new Promise<void>((resolve) => { resetCreateEntered = resolve; });
      const pendingResetSubmit = submit({
        storage,
        dataOwnerId: 'owner-same',
        workingDir: clearedDir,
        latestLocalWorkdirChoice: choiceX,
        rememberCreatedWorkspace: rememberCreatedForReset,
        createLocal: (body) => new Promise((resolve) => {
          finishResetCreate = resolve;
          resetCreateEntered();
          void body;
        }),
      });

      await resetEntered;
      // reset-modules: 构造独立窗口 B 模块实例，验证双窗口共享 localStorage 下先改选再点「恢复推荐」不与窗口 A 共用模块内存态
      vi.resetModules();
      const windowBMemory = await import('../../../state/workdirModelMemory');
      windowBMemory.setWorkdirModelMemoryOwner('owner-same');
      windowBMemory.setWorkdirModelChoice(clearedDir, choiceY, { ownerId: 'owner-same' });
      windowBMemory.setWorkdirModelChoice(clearedDir, null, { ownerId: 'owner-same' });
      expect(windowBMemory.getWorkdirModelChoice(clearedDir)).toBeNull();

      finishResetCreate({ id: 'draft-id', workingDir: clearedDir, model: modelId, effort: '', agentKind: 'pi', providerId });
      const resetResult = await pendingResetSubmit;
      expect(resetResult.errors).toEqual([]);

      vi.stubGlobal('window', { localStorage: storage });
      vi.stubGlobal('localStorage', storage);
      expect(workdirModelMemory.getWorkdirModelChoice(clearedDir)).toBeNull();
      expect(windowBMemory.getWorkdirModelChoice(clearedDir)).toBeNull();
      expect(workdirModelMemory.getWorkdirModelChoiceVersion(clearedDir, { ownerId: 'owner-same' })).not.toBe(initialEmptyVersion);

      // 场景 4：无记录目录提交 → 另一窗口改选并恢复推荐 → 超过 100 次其它目录清除把该墓碑淘汰 → 原提交晚到完成
      // 淘汰水位推进后，晚到创建仍须识别过时快照，不得复活 X。
      const evictedDir = '/work/shared-same-dir-evicted-reset';
      const versionBeforeEvictSubmit = workdirModelMemory.getWorkdirModelChoiceVersion(evictedDir, { ownerId: 'owner-same' });
      expect(versionBeforeEvictSubmit?.startsWith('e:')).toBe(true);

      const rememberCreatedForEvict = runInNewContext(executable('rememberCreatedWorkspace'), {
        dataOwnerId: 'owner-same',
        effectiveDeviceLinkDeviceId: undefined,
        effectiveDeviceLinkDeviceName: null,
        effectiveRemoteHostId: null,
        effectiveWorkingDir: evictedDir,
        recordRecentDeviceUsage: vi.fn(),
        rememberCreatedTaskWorkspace: vi.fn(),
        isDataOwnerGenerationCurrent: () => true,
        setWorkdirModelChoice: workdirModelMemory.setWorkdirModelChoice,
      });

      let finishEvictCreate!: (row: Record<string, unknown>) => void;
      let evictCreateEntered!: () => void;
      const evictEntered = new Promise<void>((resolve) => { evictCreateEntered = resolve; });
      const pendingEvictSubmit = submit({
        storage,
        dataOwnerId: 'owner-same',
        workingDir: evictedDir,
        latestLocalWorkdirChoice: choiceX,
        rememberCreatedWorkspace: rememberCreatedForEvict,
        createLocal: (body) => new Promise((resolve) => {
          finishEvictCreate = resolve;
          evictCreateEntered();
          void body;
        }),
      });

      await evictEntered;
      windowBMemory.setWorkdirModelChoice(evictedDir, choiceY, { ownerId: 'owner-same' });
      windowBMemory.setWorkdirModelChoice(evictedDir, null, { ownerId: 'owner-same' });
      for (let i = 0; i < 105; i += 1) {
        windowBMemory.setWorkdirModelChoice(`/work/shared-evict-other-${i}`, null, { ownerId: 'owner-same' });
      }
      const evictedSlotKey = windowBMemory.workdirModelSlotStorageKey(evictedDir, 'owner-same')!;
      expect(storage.getItem(evictedSlotKey)).toBeNull();

      finishEvictCreate({ id: 'draft-id', workingDir: evictedDir, model: modelId, effort: '', agentKind: 'pi', providerId });
      const evictResult = await pendingEvictSubmit;
      expect(evictResult.errors).toEqual([]);

      vi.stubGlobal('window', { localStorage: storage });
      vi.stubGlobal('localStorage', storage);
      expect(workdirModelMemory.getWorkdirModelChoice(evictedDir)).toBeNull();
      expect(windowBMemory.getWorkdirModelChoice(evictedDir)).toBeNull();
      expect(workdirModelMemory.getWorkdirModelChoiceVersion(evictedDir, { ownerId: 'owner-same' })).not.toBe(versionBeforeEvictSubmit);

      // 场景 5：空目录提交 → 窗口 B 选 Y 后被 100 条其它有效偏好淘汰 → 原提交晚到完成，
      // 有效偏好淘汰已推进水位，晚到提交不得复活 X 也不得挤掉新偏好，全新窗口读到空。
      const activeEvictDir = '/work/shared-same-dir-active-evicted';
      const versionBeforeActiveEvict = workdirModelMemory.getWorkdirModelChoiceVersion(activeEvictDir, { ownerId: 'owner-same' });
      expect(versionBeforeActiveEvict?.startsWith('e:')).toBe(true);

      const rememberCreatedForActiveEvict = runInNewContext(executable('rememberCreatedWorkspace'), {
        dataOwnerId: 'owner-same',
        effectiveDeviceLinkDeviceId: undefined,
        effectiveDeviceLinkDeviceName: null,
        effectiveRemoteHostId: null,
        effectiveWorkingDir: activeEvictDir,
        recordRecentDeviceUsage: vi.fn(),
        rememberCreatedTaskWorkspace: vi.fn(),
        isDataOwnerGenerationCurrent: () => true,
        setWorkdirModelChoice: workdirModelMemory.setWorkdirModelChoice,
      });

      let finishActiveEvictCreate!: (row: Record<string, unknown>) => void;
      let activeEvictCreateEntered!: () => void;
      const activeEvictEntered = new Promise<void>((resolve) => { activeEvictCreateEntered = resolve; });
      const pendingActiveEvictSubmit = submit({
        storage,
        dataOwnerId: 'owner-same',
        workingDir: activeEvictDir,
        latestLocalWorkdirChoice: choiceX,
        rememberCreatedWorkspace: rememberCreatedForActiveEvict,
        createLocal: (body) => new Promise((resolve) => {
          finishActiveEvictCreate = resolve;
          activeEvictCreateEntered();
          void body;
        }),
      });

      await activeEvictEntered;
      windowBMemory.setWorkdirModelChoice(activeEvictDir, choiceY, { ownerId: 'owner-same' });
      for (let i = 0; i < 100; i += 1) {
        windowBMemory.setWorkdirModelChoice(
          `/work/shared-active-keep-${i}`,
          { kind: 'builtin', vendor: 'cc', model: `keep-${i}`, providerId: 'anthropic' },
          { ownerId: 'owner-same' },
        );
      }
      expect(storage.getItem(windowBMemory.workdirModelSlotStorageKey(activeEvictDir, 'owner-same')!)).toBeNull();

      finishActiveEvictCreate({ id: 'draft-id', workingDir: activeEvictDir, model: modelId, effort: '', agentKind: 'pi', providerId });
      const activeEvictResult = await pendingActiveEvictSubmit;
      expect(activeEvictResult.errors).toEqual([]);

      vi.stubGlobal('window', { localStorage: storage });
      vi.stubGlobal('localStorage', storage);
      // reset-modules: 验证全新窗口 C 读取共享 Storage 为空，且 100 条新有效偏好均未被挤掉
      vi.resetModules();
      const windowCMemory = await import('../../../state/workdirModelMemory');
      windowCMemory.setWorkdirModelMemoryOwner('owner-same');
      expect(windowCMemory.getWorkdirModelChoice(activeEvictDir)).toBeNull();
      expect(windowCMemory.getWorkdirModelChoice('/work/shared-active-keep-0')).toMatchObject({ model: 'keep-0' });
      expect(windowCMemory.getWorkdirModelChoice('/work/shared-active-keep-99')).toMatchObject({ model: 'keep-99' });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// Unit regressions for local optimistic task navigation: verify real handleSend
// and sendWithPluginEngine callbacks navigate immediately while createSession
// and attachment rehoming are pending, carry kind='task' (distinct from local
// plugin worktree kind='worktree'), clear preview after acceptance, and restore
// drafts cleanly when creation or first-message enqueue fails.
describe('local ordinary task optimistic navigation and recovery', () => {
  it.each(['/review', '  /review'])('hands off %j with attachments before navigating', async (message) => {
    let finishCopy!: (files: AttachedFile[]) => void;
    let copyStarted!: () => void;
    const entered = new Promise<void>(resolve => { copyStarted = resolve; });
    const navigate = vi.fn();
    const file: AttachedFile = {
      id: 'spec', name: 'spec.txt', path: '/spec.txt', ext: 'txt', size: 4, category: 'text', mimeType: 'text/plain',
    };
    const submission = submit({
      message, files: [file], navigate,
      copyAttachments: () => new Promise(resolve => { finishCopy = resolve; copyStarted(); }),
    });
    await entered;
    expect(navigate).not.toHaveBeenCalled();
    finishCopy([file]);
    const result = await submission;
    expect(result.errors).toEqual([]);
    expect(result.setPending).toHaveBeenCalledExactlyOnceWith('created', expect.objectContaining({ text: message, files: [file] }));
    expect(result.setPending).toHaveBeenCalledBefore(navigate);
    expect(navigate).toHaveBeenCalledOnce();
    expect(result.sendMessage).not.toHaveBeenCalled();
  });

  it('navigates immediately with kind=task while local create and attachment copy are pending', async () => {
    let finishCreate!: (row: Record<string, unknown>) => void;
    let finishCopy!: (files: AttachedFile[]) => void;
    let createStarted!: () => void;
    const entered = new Promise<void>((resolve) => { createStarted = resolve; });
    const navigate = vi.fn();
    const submission = submit({
      navigate,
      copyAttachments: () => new Promise(resolve => { finishCopy = resolve; }),
      createLocal: (body) => new Promise((resolve) => {
        finishCreate = resolve;
        createStarted();
        void body;
      }),
    });
    await entered;
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/draft-id', { replace: true });
    finishCreate({ id: 'draft-id', workingDir: '/isolated/dialogue', model: modelId, effort: '', agentKind: 'pi', providerId });
    finishCopy([]);
    const result = await submission;
    expect(result.errors).toEqual([]);
    const [initialPreview] = result.environment.sessionsStore.setCreationPreview.mock.calls[0];
    expect(initialPreview.kind).toBe('task');
    expect(initialPreview.message.content).toBe('hello');
    expect(result.sendMessage).toHaveBeenCalledExactlyOnceWith(
      'draft-id', 'hello', modelId, '', 'default', '/isolated/dialogue', [], [],
      expect.objectContaining({
        firstMessageIdentity: {
          clientId: initialPreview.message.clientId,
          createdAt: initialPreview.message.createdAt,
        },
      }),
    );
    expect(result.environment.sessionsStore.clearCreationPreview).toHaveBeenCalledWith('draft-id');
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(result.environment.rememberCreatedWorkspace).toHaveBeenCalledOnce();
  });

  it('returns a failed local task creation to editing with attachments preserved', async () => {
    const navigate = vi.fn();
    const file: AttachedFile = {
      id: 'spec', name: 'spec.txt', path: '/spec.txt', ext: 'txt', size: 4, category: 'text', mimeType: 'text/plain',
    };
    const result = await submit({
      navigate,
      files: [file],
      createFailure: true,
    });
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.environment.rememberCreatedWorkspace).not.toHaveBeenCalled();
    const [failure] = result.environment.sessionsStore.setCreationPreview.mock.calls.at(-1)!;
    expect(typeof failure.editAfterFailure).toBe('function');
    await failure.editAfterFailure();
    expect(result.environment.restoreRemoteOptimisticDraft).toHaveBeenCalledWith(
      'remote-create-draft-draft-id',
      expect.objectContaining({ text: plainTextToTiptapDoc('hello'), attachments: [file] }),
    );
    expect(result.environment.sessionsStore.clearCreationPreview).toHaveBeenCalledWith('draft-id');
    expect(navigate).toHaveBeenLastCalledWith('/cc-agent/new', {
      replace: true,
      state: { remoteCreationRecoveryId: 'draft-id' },
    });
  });

  it('restores a one-task alternate model only to the recovered draft after creation fails', async () => {
    const recoveryKey = 'remote-create-draft-draft-id';
    try {
      const result = await submit({ localAlternate: true, effort: 'medium',
        providers: [provider(providerId, ['medium'])], createFailure: true });
      expect(alternateDraftModelFor(recoveryKey, 1, true)).toBeNull();
      const [failure] = result.environment.sessionsStore.setCreationPreview.mock.calls.at(-1)!;
      await failure.editAfterFailure();
      expect(alternateDraftModelFor(recoveryKey, 1, true)).toMatchObject({
        vendor: 'pi', prefs: { model: modelId, providerId, effort: 'medium' },
      });
      expect(alternateDraftModelFor(recoveryKey, 2, true)).toBeNull();
      expect(alternateDraftModelFor('unrelated-draft', 1, true)).toBeNull();
      expect(result.environment.patchDraft).not.toHaveBeenCalledWith(expect.objectContaining({ lastByVendor: expect.anything() }));
    } finally {
      setAlternateDraftModel(recoveryKey, null, true);
    }
  });

  it('restores a rejected first send directly onto the created local task and clears preview', async () => {
    const file: AttachedFile = {
      id: 'spec', name: 'spec.txt', path: '/spec.txt', ext: 'txt', size: 4, category: 'text', mimeType: 'text/plain',
    };
    const result = await submit({
      files: [file],
      sendAccepted: false,
    });
    expect(result.sendMessage).toHaveBeenCalledTimes(1);
    expect(result.environment.restoreRemoteOptimisticDraft).toHaveBeenCalledWith(
      'created',
      expect.objectContaining({ text: plainTextToTiptapDoc('hello'), attachments: [file] }),
    );
    expect(result.environment.sessionsStore.clearCreationPreview).toHaveBeenCalledWith('draft-id');
  });

  it('distinguishes local plugin non-worktree (kind=task) from worktree (kind=worktree) and navigates before create settles', async () => {
    const wtResult = await submit({
      activePluginEngine: syntheticPluginEngine,
      worktree: { enabled: true, sourceBranch: 'feature/marker' },
    });
    expect(wtResult.environment.sessionsStore.setCreationPreview.mock.calls[0]?.[0]?.kind).toBe('worktree');

    let finishCreate!: (row: Record<string, unknown>) => void;
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    const navigate = vi.fn();
    const pending = submit({
      activePluginEngine: syntheticPluginEngine,
      workingDir: '/fixture/repo',
      navigate,
      createLocal: (body) => new Promise((resolve) => {
        finishCreate = resolve;
        enteredResolve();
        void body;
      }),
    });
    await entered;
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/draft-id', { replace: true });
    finishCreate({
      id: 'draft-id',
      agentKind: 'acp',
      providerId: syntheticPluginEngine.engine.providerId,
      model: syntheticPluginEngine.modelId,
      workingDir: '/fixture/repo',
      worktreePath: null,
    });
    const plainResult = await pending;
    expect(plainResult.errors).toEqual([]);
    expect(plainResult.environment.sessionsStore.setCreationPreview.mock.calls[0]?.[0]?.kind).toBe('task');
    expect(plainResult.environment.sessionsStore.clearCreationPreview).toHaveBeenCalledWith('draft-id');
    expect(plainResult.sendMessage).toHaveBeenCalledTimes(1);
  });
});
