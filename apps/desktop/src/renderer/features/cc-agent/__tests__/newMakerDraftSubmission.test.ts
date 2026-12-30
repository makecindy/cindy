import { onDemandWorktreeRequest } from '@cindy/maker-shared/worktree-paths';
import { restoreComposerSource, type ComposerSource } from '@/lib/composerSource';
import type { AttachedFile } from '@/lib/fileTypes';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { Button } from '@/components/ui/button';
import { worktreeCreationStore } from '@/lib/worktreeCreationStore';
import { shouldApplyControlledDraftMirror } from '../draftModelPending';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as pendingFirstMessage from '@/state/pendingFirstMessage';
import { getPendingRemoteCreation, resetDesktopRemoteOutboxForTest } from '@/lib/desktopRemoteOutbox';
import { Schema } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import {
  createSlashCommandPlugin,
  replaceSlashCommandRunWithText,
  selectedWindowSlashCommand,
  selectWindowSlashCommand,
} from '@/components/new-chat/SlashCommandDecoration';
import { buildUserProvider, chatEligibleSourcesForModel, connectedProvidersForAgent, getModel, isModelSelectableForNewRoute, providerOffersModel, reconcileInvocationEffort, type PiReasoningEffort, type ProviderView } from '@cindy/model-providers';
import { isDeviceModelVisible } from '@/lib/providerModels';
import { createWorkerLabel, requestWorkerLabelSuggestions, workerRoleForLabel } from '../workerLabel';
import { createWorkerDraft } from '../workerFormDraft';
import { followNewTaskTeamHost, getNewTaskTeamMembersToRecheck } from '../newTaskTeamDraft';
import * as draftStore from '@/state/newMakerDraft';
import * as dataOwner from '@/contexts/dataOwnerGeneration';
import type { CollabDraft } from '@/state/newMakerDraft';
import * as workdirModelMemory from '@/state/workdirModelMemory';
import { isPluginEngineEffort, isPluginEnginePermissionModeId } from '../../../../shared/pluginEngines';
import { resolveSessionExecutionSelection } from '../../../../main/maker-ipc/sessionExecutionSelection';
import * as draftEffort from '../newMakerDraftModelPrefs';
import { resolveDeviceLinkSubmission } from '../deviceLinkCreateArgs';
import {
  classifyRemoteWorktreeDiscardFailure,
  getRemoteWorktreeCleanupPendingMessage,
  markActiveRemotePrecreatedWorktree,
  parseRemoteWorktreeCreateResult,
  precreateRemoteDraftWorktree,
  releaseActiveRemotePrecreatedWorktree,
  RemotePrecreatedWorktreeOwnerChangedError,
  isRemotePrecreatedWorktreeOwnerChangedError,
  __testing as precreatedWorktreeTesting,
} from '../remotePrecreatedWorktree';
import { prepareLocalGoalWorktree } from '../localGoalWorktree';
import { parseReleasedRemoteWorktreeCreateResult } from './releasedRemoteWorktreeCreateParser';
import { create as createSessionViaIpc } from '@/lib/sessionService';
import type { makerChatStore } from '@/lib/makerChatStore';
import type { Effort, PermissionMode } from '@/lib/userPreferences.types';
import type { AgentSkillCommand } from '@cindy/maker-core';
import {
  clearDraftAndNotify, flushDraft, getDraft as getComposerDraft, plainTextToTiptapDoc,
  registerDraftFlush, saveDraft, trackPendingDraftAttachment, type BuiltInSkillDraftIntent,
} from '@/lib/composerDraftStore';
import { rewriteToRemoteMedia } from '../../../../shared/remoteMediaUrl';
import {
  makeProjectNewMakerRouteState, newTaskTargetWorkingDir, readNewMakerWorkspaceTargetRequest,
} from '../lib/newMakerRouteState';
import { newMakerDraftKeyForDevice } from '../newMakerDraftKeys';
import { captureNewTaskDraftSubmission, markDraftSelectionEdited } from '../newTaskDraftSubmission';
import { matchWindowSlashCommandName } from '@/lib/navigationCommands';
import { findSelectedWindowCollision, loadAllCommands, commandsForHelpCard, type UnifiedCommand, leadingSlashInvocation, rebaseInlineRangesAfterSlashCommandRewrite, rewriteBuiltInSkillDraftForSend, reconcilePiRuntimeCommandForDispatch, reconcilePiRuntimeCommandForSessionDispatch, rewriteAgentSkillInvocationForDispatch } from '@/lib/slashCommands';
import { deviceDisplayName } from '@/lib/deviceName';
import { isScopedPeer, isSharedTaskPeer, providerShareHostPeer, sharedTaskHostPeer } from '@cindy/device-link';
import { equivalentPermissionModes, isSharedPermissionMode } from '@cindy/maker-shared/permission-mode';
import { deviceLinkDisplayName } from '@/hooks/useControllableDevices';
import { controlledComputerSupportsRemoteAgent, selectControlledTaskAgentDevices } from '@/lib/controlledTaskAgentLocation';
import { modelCatalogKey } from '../../../../shared/controlledModelCatalog';
import { DraftDirectoryRecovery, type DraftDirectoryRecoveryContext } from '../draftDirectoryRecovery';
import { getRemoteCreateEngineErrorMessage } from '@/lib/remoteCapabilityNotices';
import { isDraftRemoteAccessDenied } from '../draftRemoteAccessDenied';
import { hostRemoteTargetErrorI18nKey } from '../../../../shared/hostRemoteTargets';
import { getRemoteWorkingDirErrorMessage } from '../remoteWorkingDirErrors';
import { applyDraftSourceRouteAttach } from '@/components/new-chat/modelSelectorSmartRouting';
import { extractIpcError } from '@/utils/ipcError';
import { createIpcError } from '../../../../shared/ipc-errors';
import { dbToMakerAgentKind, normalizeDbAgentKind } from '../../../../shared/agentKindConversion';
import { askPluginModelRoute, writePluginModelRouteNote } from '../pluginModelRoute';
import { recallAgentDeviceSelection } from '../agentDeviceDraftMemory';
import { filterHealthyDraftProviders, resolveDraftProviderForModel } from '../../../../shared/draftModelCalibration';
import type { GhostStartTaskRouteResult } from '../../../../shared/ghost';
import { pluginEngineHostRoutedProviderId } from '../../../../shared/pluginEngines';
import { sshModel, sshNativeCodexProvider, sshProvider } from './sshModelFixtures';
import { findModelGroupRoute, isBelowReserveUnavailable, type ModelGroupResolveResult, type ModelGroupsConfig } from '../../../../shared/modelGroups';
import { buildUserMessageAttachmentPayload } from '@/lib/messageAttachmentPayload';
import {
  buildTaskCreationPreview,
  createRemoteSessionForPreview,
  previewRemoteCreation,
  updateRemoteCreationPrecreatedWorktree,
} from '../remoteSessionHandoff';
import {
  pluginEnginePermissionMode,
  pluginEngineConfigFields,
  withPluginEngineConfig,
  pluginEngineSessionCreateFields,
  resolveActivePluginEngine,
  restrictedPluginEngine,
  type ActivePluginEngine,
  type PluginEngineSelection,
} from '@/lib/pluginEngineSelection';
import { checkDraftBranchBeforeStart } from '../newMakerDraftBranchCheck';
import { resolveDraftWorktreeBeforeSend, type WorktreeDetectView } from '../draftWorktreeReadiness';
import { alternateDraftModelFor, applyAlternateDraftModel, setAlternateDraftModel, type AlternateDraftModel } from '../alternateDraftModel';
import { isExcludedDraftFallback, modelGroupOwnerDevice } from '../../model-groups/draftModelGroupRouting';
import { attachedSourceRouteForPluginEngine, implicitSourceRouteSelection, isLocalCustomModelGroupSelection, resolveDraftPluginSourceRoute } from '../../model-groups/sourceRouteProviders';
import { leadDefaultFromDraft } from '@/state/workerCreationPrefs';

vi.mock('@/lib/makerTransport', () => ({ makerApiFor: vi.fn() }));
const remoteProjectsStore = vi.hoisted(() => ({
  pinSessionOrigin: vi.fn(), setPendingFirstSend: vi.fn(), setPendingTitlePreview: vi.fn(),
  clearPendingTitlePreview: vi.fn(), clearPendingFirstSend: vi.fn(), setCreationPreview: vi.fn(),
  getCreationPreview: vi.fn(() => ({})), clearCreationPreview: vi.fn(),
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({ getSessionDeviceId: vi.fn(), remoteProjectsStore }));
vi.mock('@/lib/sessionStartingStore', () => ({ markSessionStarting: vi.fn() }));

beforeEach(() => resetDesktopRemoteOutboxForTest());

const source = ts.createSourceFile('NewMakerDraftRoute.tsx', readFileSync(
  resolve(__dirname, '../NewMakerDraftRoute.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks: Record<string, ts.Expression> = {};
const routeDeclarations: string[] = [];
const worktreeDeclarations: string[] = [];
const pluginEngineDeclarations: string[] = [];
const workdirDraftDeclarations: string[] = [];
let sourceRoutesImplicitDecl = '';
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.initializer && node.name.getText(source) === 'sourcePinnedForRouting') {
    callbacks.sourcePinnedForRouting = node.initializer;
  }
  if (ts.isVariableDeclaration(node) && node.initializer && node.name.getText(source) === 'toastCreateSessionFailed') {
    callbacks.toastCreateSessionFailed = node.initializer;
  }
  if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)
    && ['controlledPluginMirrorPending', 'controlledModelGroupMirrorPending'].includes(node.name.text)) {
    callbacks[node.name.text] = node.initializer;
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
    && ['effectiveWtEnabledForDraft', 'wtEffectiveSourceBranch', 'wtSourceReady'].includes(node.name.text)) {
    worktreeDeclarations.push(`const ${node.getText(source)};`);
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
    && node.name.text === 'sourceRoutesImplicit') {
    sourceRoutesImplicitDecl = `const ${node.getText(source)};`;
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
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
    && ['hasPinnedRemotePluginEngine', 'currentWorkdirKey', 'currentWorkdirRemoteHostId', 'activeRestoredWorkdir', 'draft',
      'pluginEnginesAllowed', 'rememberedPluginEngineDeviceId', 'pinnedRemotePluginEngine', 'unresolvedDraftPluginEngine'].includes(node.name.text)) {
    workdirDraftDeclarations.push(`const ${node.getText(source)};`);
  }
  if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)) {
    const name = ts.isIdentifier(node.name) ? node.name.text : '';
    if (['resolveDetectedProjectWorktreeMode', 'activePluginEngine', 'rememberRemotePermission', 'handlePlanModeChange', 'handleEffortDidChange', 'handleFastModeChange', 'handlePermissionModeDidChange', 'handleVendorChange', 'handleUnifiedDraftSelect', 'createSession', 'openProvisionalDraftTask', 'sendWithPluginEngine', 'handleSend', 'handleCreateGoal', 'handleWtReturnToMain', 'localDraftEffort', 'draftSeedSelection', 'draftInitialEffort', 'targetSelectableProviders', 'pluginEnginesProps', 'modelGroupsProps', 'buildRestoredWorkdirChoicePlan', 'prepareLocalWorkdirModelRestore'].includes(name)) {
      callbacks[name] = node.initializer.arguments[0];
    }
    if (name === 'mirroredControlledPluginEngine') {
      callbacks.mirroredControlledPluginEngineMemo = node.initializer.arguments[0];
    }
    if (['markWorktreeEdited', 'handleWtSelectExistingWorktree', 'handleWtEnableOneOff', 'handleWtCancelOneOff', 'patchSshDraftSelection', 'editDlSelection', 'workdirModelMemoryTarget', 'rememberLocalWorkdirModelChoice', 'prepareWorkdirModelRestore', 'provisionalDraftArgs'].includes(name)) {
      callbacks[name] = node.initializer.arguments[0];
    }
  }
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'useLayoutEffect') {
    for (const selection of ['mirroredControlledPluginEngine', 'mirroredControlledModelGroup']) {
      if (node.arguments[0]?.getText(source).includes(selection)) callbacks[selection] = node.arguments[0];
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
      if (prop.initializer.expression && ['onCreate', 'pluginEnginesEnabled', 'executionDevicesEnabled'].includes(name)) {
        callbacks[name] = prop.initializer.expression;
      }
    }
  }
  if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(source) === 'ChatInput') {
    for (const prop of node.attributes.properties) {
      if (ts.isJsxAttribute(prop) && prop.name.getText(source) === 'collaboration'
        && prop.initializer && ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
        callbacks.collaboration = prop.initializer.expression;
      }
    }
  }
  ts.forEachChild(node, visit);
}
visit(source);
const workdirCode = ts.transpileModule(`
  ${workdirDraftDeclarations.join('\n')}
  ({ draft, currentWorkdirKey, prepare: ${callbacks.prepareWorkdirModelRestore.getText(source)},
    finish: ${callbacks.deferredWorkdirRestore.getText(source)}, picker: ${callbacks.pluginEnginesProps.getText(source)},
    provisional: ${callbacks.provisionalDraftArgs.getText(source)} });
`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const worktreeSnapshotCode = ts.transpileModule(worktreeDeclarations.join('\n') + '\nwtRef.current;', {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const pluginEngineSelectionCode = ts.transpileModule(pluginEngineDeclarations.join('\n') + '\nrememberedPluginEngineDeviceId;', {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
if (!sourceRoutesImplicitDecl) throw new Error('sourceRoutesImplicit declaration missing');
const sourceRoutesImplicitCode = ts.transpileModule(`${sourceRoutesImplicitDecl}\nsourceRoutesImplicit;`, {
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

const sessionViewSource = ts.createSourceFile('CCAgentSessionView.tsx', readFileSync(
  resolve(__dirname, '../CCAgentSessionView.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const sessionCallbacks: Record<string, ts.Expression> = {};
function visitSession(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(sessionViewSource) === 'maybeDispatchDesktopSlashCommand'
    && node.initializer && ts.isCallExpression(node.initializer)) {
    sessionCallbacks.dispatch = node.initializer.arguments[0];
  }
  if (ts.isCallExpression(node) && node.expression.getText(sessionViewSource) === 'useEffect'
    && node.arguments[0]?.getText(sessionViewSource).includes('const pending = consumePending(sessionId)')) {
    sessionCallbacks.pending = node.arguments[0];
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(sessionViewSource) === 'restoreRecoverableHandoff'
    && node.initializer && ts.isCallExpression(node.initializer)) {
    sessionCallbacks.restoreHandoff = node.initializer.arguments[0];
  }
  if (ts.isCallExpression(node) && node.expression.getText(sessionViewSource) === 'useEffect'
    && node.arguments[0]?.getText(sessionViewSource).includes('consumePendingGoal(sessionId)')) {
    sessionCallbacks.pendingGoalEffect = node;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    && node.left.getText(sessionViewSource) === 'creationPreview?.editAfterFailure' && ts.isJsxElement(node.right)) {
    sessionCallbacks.creationFailureAlert = node;
  }
  ts.forEachChild(node, visitSession);
}
visitSession(sessionViewSource);
function sessionExecutable(name: string) {
  if (!sessionCallbacks[name]) throw new Error(`SessionView ${name} callback missing`);
  return `var worktreeCreation;\n${ts.transpileModule(`(${sessionCallbacks[name].getText(sessionViewSource)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  }).outputText}`;
}

it('does not create a provisional task while typing a slash command', () => {
  const ensureProvisionalDraftTask = vi.fn(async () => null);
  const open = runInNewContext(executable('openProvisionalDraftTask'), {
    window: { electronAPI: { hostClientMode: true } },
    provisionalDraftArgsRef: { current: {} },
    canOpenProvisionalDraftTask: () => true,
    ensureProvisionalDraftTask,
  });
  open(true);
  expect(ensureProvisionalDraftTask).not.toHaveBeenCalled();
});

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
      window: { electronAPI: { hostClientMode: false } },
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
  return { ...configured, id, connected: true } as ProviderView;
}

async function submit(options: {
  bindingConfirmed?: boolean;
  entry?: 'send' | 'goal';
  suggestWorkerLabels?: NonNullable<Window['electronAPI']['orcaSuggestWorkerLabels']>;
  slashCatalog?: UnifiedCommand[];
  hostClientMode?: boolean;
  directoryFails?: boolean;
  selectedSlashCommand?: UnifiedCommand;
  createFailure?: boolean;
  outboxWriteFailure?: boolean;
  goalRejected?: boolean;
  onRemoteGoal?: (sessionId: string) => void;
  onGoalAccept?: () => void;
  sourceBranch?: string;
  defaultSourceBranch?: string;
  returnFromExistingWorktree?: boolean;
  checkoutBusy?: boolean;
  worktreeEnabled?: boolean;
  pluginRoute?: () => Promise<GhostStartTaskRouteResult>;
  modelGroupRoute?: ModelGroupResolveResult;
  detectCwdImpl?: () => Promise<{ gitInstalled: boolean; isGitRepo: boolean; isInsideWorktree: boolean; repoRoot?: string; currentBranch?: string }>;
  resolveDraftModelGroupImpl?: () => Promise<ModelGroupResolveResult | null>;
  routeTaskEffort?: { key: string; effort: string };
  sourceRoutes?: ModelGroupsConfig;
  sourcePinned?: boolean;
  sourcePinnedDraft?: Pick<
    draftStore.NewMakerDraft,
    'deviceLinkDeviceId' | 'remoteHostId' | 'sourcePinned' | 'remoteTargetSourcePinned' | 'remoteModelChoice' | 'pluginEngine' | 'pluginEngineSourcePinned'
  >;
  remoteModelListStatus?: 'ready' | 'loading' | 'error';
  rememberedPluginEngineDeviceId?: string;
  localAlternate?: boolean | AlternateDraftModel['recentScope'];
  presetEffort?: Effort;
  untouchedDraft?: boolean;
  effort?: Effort;
  submittedEffort?: Effort;
  permissionModeOverride?: PermissionMode;
  remoteDraftPermissionForDevice?: PermissionMode | null;
  remoteFixedPermission?: 'auto' | 'bypassPermissions' | null;
  remoteStoredPermission?: string;
  applyDraftPrefReject?: boolean;
  submittedPermissionMode?: PermissionMode;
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
  composerSource?: ComposerSource;
  skills?: AgentSkillCommand[];
  worktreeSkills?: AgentSkillCommand[];
  worktreeResult?: { ok: false; error: { kind: string; message: string } };
  sessionStatusAfterWorktree?: string;
  getSessionAfterWorktree?: () => Promise<{ status: string } | null>;
  loadAllCommandsImpl?: (...args: unknown[]) => Promise<UnifiedCommand[]>;
  rewritePiSkillImpl?: (params: { message: string }) => Promise<string>;
  useRealPendingStore?: boolean;
  localStorage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  hasTargetDraft?: () => boolean;
  recoveryDraftDoc?: Record<string, unknown>;
  browserComments?: Array<Record<string, unknown>>;
  mentions?: Array<Record<string, unknown>>;
  agentReferences?: Array<Record<string, unknown>>;
  isCurrentOwnerRef?: { current: boolean };
  deviceId?: string;
  deviceName?: string;
  navigate?: (path: string, options: unknown) => void;
  onPreview?: (params: Parameters<typeof previewRemoteCreation>[0], title: unknown, message: { clientId: string; createdAt: string; content: string }) => void;
  createLocal?: (body: Record<string, unknown>) => Promise<Record<string, unknown>>;
  sendAccepted?: boolean;
  createRemote?: (id: string) => Promise<{ sessionId: string; workDir: string }>;
  probeRemote?: (id: string) => unknown;
  remoteWorktreeCreate?: (request: { sessionId: string; recoveryKey: string }) => unknown;
  parseRemoteWorktreeCreateResult?: typeof parseRemoteWorktreeCreateResult;
  copyAttachments?: () => Promise<AttachedFile[]>;
  leaveDuringGoal?: 'reserve' | 'create' | 'worktree' | 'accept';
  editWorkspaceAfterLeaving?: boolean;
  leaveDuringPreflight?: boolean;
  leaveDuringPreview?: boolean;
  composerKey?: string;
  duringPreflight?: () => void;
  leaveDuringWorktreeDetect?: boolean;
  leaveDuringRemotePrebind?: boolean;
  worktreeSkillsAfterCollab?: AgentSkillCommand[];
  collab?: CollabDraft;
  collabPolicy?: { enabled: boolean; loading?: boolean; unavailable?: boolean; refresh?: () => Promise<{ enabled: boolean; unavailable?: boolean }> };
  collabFailure?: boolean;
  teamFirstUnconfirmed?: boolean;
  revealTeamSidebarFails?: boolean;
  currentRoutePath?: string;
  waitForFirstTeamReceipt?: () => Promise<void>;
  slashCommandRanges?: Array<{ start: number; end: number }>;
  worktree?: {
    enabled: boolean;
    onDemand?: boolean;
    sourceBranch: string;
    sparseProfile?: string | null;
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
  branchViewCwd?: string;
  detectView?: WorktreeDetectView | null;
  resolveDetectedProjectWorktreeMode?: (baseRepo: string, supportsOnDemand: boolean) => { enabled: boolean; onDemand: boolean };
  detectFailure?: boolean;
  gitInstalled?: boolean;
  modelNaming?: boolean;
  switchOwnerDuringNaming?: boolean;
  switchOwnerDuringCreate?: boolean;
  titlePreview?: string;
  remoteCreateEmpty?: boolean;
  localModelIssueText?: string;
  pendingWorkdirModelRestore?: boolean;
  retryAvailableAgents?: () => void;
  activeModelGroup?: { type: 'route'; id: string; deviceId?: string } | null;
  activePluginEngine?: ActivePluginEngine | null;
  dlPluginEngine?: PluginEngineSelection | null;
  workingDir?: string;
  writableDirs?: string[];
  finishPluginCheckout?: (request: { name: string; sourceBranch: string }) => Promise<void>;
  onFirstSend?: () => void;
  toastError?: ReturnType<typeof vi.fn>;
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
    ...(typeof options.localAlternate === 'string' && { recentScope: options.localAlternate }),
    agentDevice: options.agentDeviceId ? { deviceId: options.agentDeviceId, name: options.agentDeviceId } : null,
  } : null;
  const chatPrefs = Object.freeze({ effort: options.effort ?? 'medium' });
  const errors: unknown[] = [];
  const activeDraftPage = { current: {} as object | null };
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
  const leaveGoalPage = (stage: typeof options['leaveDuringGoal']) => {
    if (options.leaveDuringGoal === stage) activeDraftPage.current = null;
  };
  const ipcCreate = vi.fn(async (body) => {
    leaveGoalPage('create');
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
    leaveGoalPage('accept');
    options.onGoalAccept?.();
    if (options.goalRejected) throw new Error('Goal rejected');
    admit(await ipcCreate.mock.results[0].value);
  });
  const baseRepo = '/fixture/repo';
  const worktreePath = '/fixture/repo/.cindy-worktrees/creator';
  const hasWorktree = options.worktree?.enabled ?? options.worktreeSkills !== undefined;
  const detectCwd = vi.fn(async () => {
    if (options.leaveDuringWorktreeDetect) activeDraftPage.current = null;
    if (options.detectCwdImpl) return options.detectCwdImpl();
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
    if (channel === 'worktree:create') leaveGoalPage('worktree');
    if (channel === 'maker:create-session') leaveGoalPage('create');
    if (channel === 'maker:goal:set') {
      options.onRemoteGoal?.(args[0].sessionId);
      if (options.goalRejected) throw new Error('Goal rejected');
      return {};
    }
    if (channel === 'worktree:detect-cwd') return detectCwd();
    if (channel === 'maker:get-new-maker-worktree-branch-pref') return null;
    if (channel === 'worktree:list-branches') return { current: options.currentBranch ?? 'main', branches: [options.currentBranch ?? 'main'], remoteDefaultBranch: 'refs/remotes/origin/main' };
    if (channel === 'worktree:list-sparse-profiles') return { profiles: [] };
    if (channel === 'worktree:suggest-name') return { name: 'creator' };
    if (channel === 'maker:list-agent-skills') return listAgentSkills(args[0], args[1]);
    if (channel === 'maker:list-agent-commands') return { success: true, commands: [] };
    if (channel === 'worktree:create' && options.remoteWorktreeCreate) return options.remoteWorktreeCreate(args[0]);
    if (channel === 'worktree:create') return { ok: true,
      meta: { ...args[0], path: worktreePath, branch: 'cindy/creator', createdAt: new Date().toISOString() } };
    if (channel === 'local-db:sessions:get' && options.probeRemote) return options.probeRemote(args[0]);
    if (channel === 'maker:create-session' && options.createRemote) return options.createRemote(args[0].id);
    if (channel === 'maker:create-session') {
      if (options.switchOwnerDuringCreate) currentOwner = false;
      if (options.remoteCreateEmpty) return null;
      return { sessionId: args[0].id ?? 'remote-created', workDir: args[0].workingDir };
    }
    if (channel === 'maker:apply-new-maker-draft-pref') {
      if (options.applyDraftPrefReject) throw new Error('INVALID_PARAMS');
      return {};
    }
    throw new Error(`Unexpected remote invoke: ${channel}`);
  });
  const enableOrca = vi.fn(async () => {
    if (options.collabFailure) throw new Error('fixture collaboration failed');
    worktreeSkills = options.worktreeSkillsAfterCollab;
    return { workerSessionId: 'worker' };
  });
  const createWorktree = vi.fn(async () => {
    leaveGoalPage('worktree');
    if (options.worktreeResult) return options.worktreeResult;
    return { ok: true as const, meta: { path: worktreePath, branch: 'cindy/creator' } };
  });
  precreatedWorktreeTesting.resetActiveWorktreeCreations();
  precreatedWorktreeTesting.setLedgerApi({
    list: async () => ({ records: [], storageReadable: true }),
    register: async () => ({ persisted: true }),
    forget: async () => ({ persisted: true }),
  });
  const localStorageStub = options.localStorage ?? { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  vi.stubGlobal('localStorage', localStorageStub);
  vi.stubGlobal('window', { localStorage: localStorageStub, electronAPI: {
    remoteOutbox: { list: async () => [], upsert: async () => { if (options.outboxWriteFailure) throw new Error('ENOSPC'); }, remove: async () => {}, removeSession: async () => {} },
    hostClientMode: options.hostClientMode,
    orcaSuggestWorkerLabels: options.suggestWorkerLabels,
    worktreeDetectCwd: detectCwd,
    worktreeListBranches: async () => ({ current: options.currentBranch ?? 'main', branches: [options.currentBranch ?? 'main'], remoteDefaultBranch: 'refs/remotes/origin/main' }),
    worktreeListSparseProfiles: async () => ({ profiles: [] }),
    worktreeSuggestName: async () => ({ name: 'creator' }),
    getNewMakerWorktreeBranchPreference: async () => null,
    deviceLink: { invoke: invokeRemote },
    worktreeCreate: createWorktree,
    ghosts: { routeNewTask: options.pluginRoute },
    localDb: { sessions: { create: ipcCreate }, messages: { list: async () => [{ role: 'user', createdAt: '2026-10-31T00:00:00.000Z' }], create: createNote } }, maker: {
    enableOrca,
    setGoal, listAgentSkills: options.slashCatalog
      ? async () => ({ success: true, skills: options.slashCatalog?.filter(c => c.kind === 'agent-skill') ?? [] })
      : listAgentSkills,
    listDesktopCommands: async () => {
      if (options.directoryFails) throw Error('fixture IPC unavailable');
      return { success: true, commands: options.slashCatalog?.filter(c => c.kind === 'desktop') ?? [] };
    },
    listAgentCommands: async () => ({
      success: true, commands: options.slashCatalog?.filter(c => c.kind === 'agent-builtin') ?? [],
    }),
  } } });
  const createSessionErrorRef = { current: null as unknown };
  const createSessionErrorHandledRef = { current: false };
  const createSession = vi.fn(async (body) => {
    createSessionErrorRef.current = null;
    createSessionErrorHandledRef.current = false;
    try {
      const result = await createSessionViaIpc(body);
      if (options.switchOwnerDuringCreate) currentOwner = false;
      return result;
    }
    catch (error) {
      createSessionErrorRef.current = error;
      errors.push(error);
      return null;
    }
  });
  const sendMessage = vi.fn<typeof makerChatStore.sendMessage>(async (_id, _text, model, effort) => {
    if (!options.activePluginEngine) {
      admit({ model, effort, agentKind, providerId: createSession.mock.calls.at(-1)?.[0]?.providerId ?? selectedProviderId });
    }
    options.onFirstSend?.();
    return options.sendAccepted ?? true;
  });
  let done!: () => void;
  let finished = Promise.resolve();
  let finishWorktree!: () => void;
  const worktreeFinished = new Promise<void>(resolve => { finishWorktree = resolve; });
  const noop = () => {};
  let nextId = 0;
  Object.values(remoteProjectsStore).forEach(spy => spy.mockClear());
  const setPending = vi.fn();
  const setPendingGoal = vi.fn();
  const toastError = options.toastError ?? vi.fn();
  const toastWarning = vi.fn();
  const clearDraft = vi.fn((key: string, opts?: { reason?: 'sent' }) => {
    if (options.composerKey) clearDraftAndNotify(key, opts);
  });
  const refreshDisplayedBranch = vi.fn();
  const setWtExistingWorktree = vi.fn();
  let started = false;
  const checkAndConfirm = vi.fn(async (_vendor, params) => {
    if (options.leaveDuringPreflight) activeDraftPage.current = null;
    options.duringPreflight?.();
    return { proceed: options.authCatalogKey === undefined || params.deviceId === options.authCatalogKey };
  });
  const startNewTaskTeam = vi.fn(async () => {
    await options.waitForFirstTeamReceipt?.();
    return options.teamFirstUnconfirmed ? undefined : { workerSessionId: 'worker-first' };
  });
  const target = options.deviceId ?? null;
  const team = options.collab?.team;
  const teamNeedsReview = team ? getNewTaskTeamMembersToRecheck(team, target).length > 0 : false;
  const effectiveCollab = options.collab && team && !teamNeedsReview
    ? { ...options.collab, team: followNewTaskTeamHost(team, target) } : options.collab;
  const noteLeadInputSent = vi.fn();
  const fixtureDraft = options.builtInSkillIntent || options.permissionModeOverride !== undefined || options.browserComments
    ? {
        builtInSkillIntent: options.builtInSkillIntent,
        permissionModeOverride: options.permissionModeOverride,
        ...(options.browserComments ? { browserComments: options.browserComments } : {}),
      }
    : null;
  const noteLeadInputRejected = vi.fn();
  const environment = {
    startNewTaskTeam,
    teamReviewNotice: teamNeedsReview ? 'orca.newTaskTeam.recheckTeam' : undefined,
    setCreateWorkerOpen: vi.fn(),
    orcaTeamEnableRuns: {
      noteLeadInputSent,
      noteLeadInputRejected,
      captureLeadInputAcceptance: (id: string) => () => noteLeadInputSent(id),
      captureLeadInputRejection: (id: string) => () => noteLeadInputRejected(id),
    },
    newTaskTargetWorkingDir, checkDraftBranchBeforeStart, resolveDraftWorktreeBeforeSend, activeDraftPage, extractIpcError,
    resolveDetectedProjectWorktreeMode: options.resolveDetectedProjectWorktreeMode,
    setWtExistingWorktree,
    resolveTaskWorktreeName, getWorktreeModelNamingEnabled: () => options.modelNaming ?? false,
    prepareLocalGoalWorktree, RemotePrecreatedWorktreeOwnerChangedError,
    deviceDisplayName, dbToMakerAgentKind, chatEligibleSourcesForModel, askPluginModelRoute, writePluginModelRouteNote, modelCatalogKey,
    controlledModelRoute: { catalogHostDeviceId: options.catalogHostDeviceId },
    activeModelGroup: options.activeModelGroup !== undefined
      ? options.activeModelGroup
      : (options.modelGroupRoute && !options.sourceRoutes ? { type: 'route', id: 'r1' } : null),
    sourceRoutesImplicit: runInNewContext(sourceRoutesImplicitCode, {
      modelGroupsAllowed: !!options.sourceRoutes,
      effectiveRemoteHostId: options.remoteHostId ?? null,
      activePluginModel: options.pluginRoute ? { pluginId: 'router' } : null,
      sourcePinnedForRouting: runInNewContext(executable('sourcePinnedForRouting'), {
        dlPluginEngine: options.dlPluginEngine ?? null,
        activeDraftModelGroupSelection: options.activeModelGroup ?? null,
        isDraftSourcePinned: draftStore.isDraftSourcePinned,
        draft: options.sourcePinnedDraft ?? {
          deviceLinkDeviceId: options.deviceId ?? null,
          remoteHostId: options.remoteHostId ?? null,
          sourcePinned: options.sourcePinned ?? false,
          remoteTargetSourcePinned: options.deviceId || options.remoteHostId ? (options.sourcePinned ?? false) : false,
          remoteModelChoice: undefined,
          pluginEngine: null,
          pluginEngineSourcePinned: false,
          modelGroup: options.activeModelGroup ?? null,
        },
      }),
    }),
    modelGroupsConfig: options.sourceRoutes ?? { routes: [] },
    implicitSourceRouteSelection,
    isLocalCustomModelGroupSelection,
    resolveDraftPluginSourceRoute,
    routeTaskEffortRef: { current: options.routeTaskEffort ?? null },
    setRouteTaskEffort: vi.fn(),
    isBelowReserveUnavailable, isExcludedDraftFallback, modelGroupOwnerDevice, resolveDraftModelGroup: vi.fn(async () => options.resolveDraftModelGroupImpl ? options.resolveDraftModelGroupImpl() : (options.modelGroupRoute ?? null)), writeModelGroupRouteNote: noop,
    bindModelGroupSession: vi.fn(async () => options.bindingConfirmed ?? true), commitModelGroupDecision: vi.fn(), modelGroupLocationName: () => '', modelGroupHarnessName: noop, keptModelNameForGroupNote: () => '', i18n: { language: 'en' },
    bindDeviceModelGroupSession: vi.fn(async () => options.bindingConfirmed ?? true), commitDeviceModelGroupDecision: vi.fn(),
    prebindDeviceModelGroupSession: vi.fn(async () => {
      if (options.leaveDuringRemotePrebind) activeDraftPage.current = null;
    }),
    writeDeviceModelGroupRouteNote: vi.fn(), buildModelGroupRouteNote: vi.fn(() => ({ pluginName: 'g', outcome: 'routed', modelName: 'm', source: 'model-group' })),
    activePluginModel: options.pluginRoute ? { pluginId: 'router', pluginName: 'Router', id: 'auto', name: 'Auto' } : null,
    activePluginEngine: options.activePluginEngine ?? null,
    dlPluginEngine: options.dlPluginEngine ?? null,
    draft: options.sourcePinnedDraft ?? { pluginEngine: null },
    dlModelGroup: options.deviceId ? options.activeModelGroup ?? null : null,
    setRemoteDraftPluginEngine: vi.fn(),
    setRemoteDraftModelGroup: vi.fn(),
    pluginEngineConfigFields,
    withPluginEngineConfig,
    pluginEngineSessionCreateFields,
    pluginEnginePermissionMode,
    isPluginEngineEffort,
    NO_PROVIDERS: [],
    ensureActiveRemoteSessionSubscription: async () => true,
    createRemoteSessionSubscription: () => ({ subscribe: async () => {}, release: vi.fn() }),
    setAlternateModel: vi.fn(),
    alternateDraftModelFor,
    getRestoredWorkdirDraftState: workdirModelMemory.getRestoredWorkdirDraftState,
    currentWorkdirKey: options.workingDir ?? null,
    currentWorkdirRemoteHostId: options.remoteHostId ?? null,
    setAlternateDraftModel,
    localAlternate,
    draftModelChosenByUser: !!localAlternate,
    savedDraft: { defaultTupleCustomized: !options.untouchedDraft },
    activeRestoredWorkdir: null,
    localModelIssueText: options.localModelIssueText ?? null,
    pendingWorkdirModelRestore: options.pendingWorkdirModelRestore ?? false,
    retryAvailableAgents: options.retryAvailableAgents,
    rememberedPluginEngineDeviceId: runInNewContext(pluginEngineSelectionCode, {
      applyAlternateDraftModel,
      applyWorkdirDraftModel: workdirModelMemory.applyWorkdirDraftModel,
      activeRestoredWorkdir: null,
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
    calibratedDraftModel: selectedModel, chatPrefs, getProviderModelEffort: () => options.presetEffort,
    chatInitialProviderId: selectedProviderId, chatInitialPermissionMode: options.submittedPermissionMode ?? 'default',
    effectiveSourceId: selectedProviderId,
    sendInFlightRef: { current: false }, directoryRecoveryRef: { current: { isSelecting: () => false } },
    createSessionErrorRef, createSessionErrorHandledRef,
    effectiveCollab: effectiveCollab ?? { enabled: !!options.worktreeSkillsAfterCollab },
    collabPolicy: options.collabPolicy ?? { enabled: true }, collabPolicyEligible: true,
    usesDeviceCatalog: !!options.agentDeviceId || !!options.deviceId, deviceLinkInitial: null,
    explicitDraftProviderId: null,
    sharedDraft: null, sharedDevice: undefined,
    isDeviceLinkDraft: !!options.deviceId, isRemoteProjectDraft: !!options.remoteHostId,
    isAgentDeviceDraft: !!options.agentDeviceId, remoteModelListStatus: options.remoteModelListStatus ?? 'ready',
    remoteDraftState: {
      status: 'ready',
      ...(options.remoteStoredPermission !== undefined
        ? { value: { permissionMode: options.remoteStoredPermission } }
        : {}),
    },
    remoteDraftPermissionForDevice: options.remoteDraftPermissionForDevice ?? null,
    effectiveRemoteHostId: options.remoteHostId, effectiveAgentDeviceId: options.agentDeviceId,
    effectiveWorkingDir: options.workingDir ?? (hasWorktree || options.worktree ? baseRepo : options.remoteHostId ? '/remote/project' : null),
    effectiveExtraDirs: [], effectiveWritableDirs: options.writableDirs ?? [], effectiveFastMode: false, effectivePlanMode: false,
    effectiveDeviceLinkDeviceId: options.deviceId, effectiveDeviceLinkDeviceName: options.deviceName ?? options.deviceId,
    catalogDeviceId: modelCatalogKey(options.agentDeviceId ?? options.deviceId, options.catalogHostDeviceId),
    agentCatalogProviders: providers, deviceProvidersLoading: false, deviceProvidersUnsupported: false,
    deviceModelVisibilityOverrides: undefined, isModelSelectableForNewRoute, isDeviceModelVisible,
    matchNavigationCommandName: () => null,
    matchWindowSlashCommandName,
    findSelectedWindowCollision,
    loadAllCommands: options.loadAllCommandsImpl ?? loadAllCommands,
    commandsForHelpCard,
    setDraftHelp: vi.fn(),
    wtRef: { current: options.worktree
      ? { confirmedIneligible: false, baseRepo, name: 'creator', branchPreferenceReady: true, supportsRecoveryKeyDiscard: true, sparseProfile: null, ...options.worktree }
      : hasWorktree
      ? { enabled: options.worktreeEnabled ?? true, confirmedIneligible: false, baseRepo, name: 'creator', sourceBranch: 'other-branch', branchPreferenceReady: true, supportsRecoveryKeyDiscard: true, sparseProfile: null }
      : { enabled: false, confirmedIneligible: true } },
    wtCheckoutBranchViewRef: { current: { cwd: options.branchViewCwd ?? baseRepo, deviceId: options.deviceId ?? null,
      displayedBranch: options.displayedBranch !== undefined ? options.displayedBranch : 'main', refresh: refreshDisplayedBranch } },
    wtDetectViewRef: { current: options.detectView ?? null },
    wtCheckoutBusyRef: { current: options.checkoutBusy ?? false },
    wtPreferenceSavingRef: { current: false }, wtPreferenceAuthorityUnknownRef: { current: false },
    wtBranchPreferenceSavingRef: { current: options.branchSaving ?? false },
    wtBranchPreferenceErrorRef: { current: false },
    getDataOwnerGeneration: () => ({ dataOwnerId: 'fixture', generation: 1 }), dataOwnerId: 'fixture',
    isDataOwnerGenerationCurrent: () => (options.isCurrentOwnerRef ? options.isCurrentOwnerRef.current : currentOwner),
    markSendInFlight: (value: boolean) => {
      if (value) {
        started = true;
        finished = new Promise<void>(resolve => { done = resolve; });
      } else {
        done();
      }
    },
    t: (key: string, values?: { deviceName?: string }) => values?.deviceName ? key + ': ' + values.deviceName : key, authVendor: agentKind,
    vendorAuthGate: { checkAndConfirm },
    localDraftSessionIdRef: { current: 'draft-id' },
    optimisticFirstMessageTitle: () => options.titlePreview ?? null, autoTitleLabels: {},
    remoteProjectsStore,
    createSession, rememberCreatedWorkspace: vi.fn(), beginPendingCreatedWorkspace: vi.fn(() => null), endPendingCreatedTaskWorkspace: vi.fn(), carryDraftFavoriteAnchorToSession: noop,
    clearPendingLocalWorkdirModelRestore: vi.fn(),
    makerChatStore: { setSessionRuntime: vi.fn(), sendMessage, autoNameSession: noop },
    buildTaskCreationPreview, buildUserMessageAttachmentPayload, createSessionRow: createSession,
    sessionsStore: { patchLocal: vi.fn(), setCreationPreview: vi.fn(), getCreationPreview: () => ({}), clearCreationPreview: vi.fn() },
    prepareProvisionalDraftForSend: (args: { id: string }) => args.id,
    markSessionStarting: noop, clearSessionStarting: noop,
    rehomeDraftAttachments: options.copyAttachments ?? (async () => []),
    getComposerDraft: options.composerKey ? getComposerDraft : () => fixtureDraft,
    getComposerDraftPresence: options.hasTargetDraft ?? (() => false),
    captureNewTaskDraftSubmission: (...args: Parameters<typeof captureNewTaskDraftSubmission>) => {
      const submission = captureNewTaskDraftSubmission(...args);
      return fixtureDraft ? { ...submission, draft: fixtureDraft } : submission;
    },
    NEW_MAKER_DRAFT_KEY: options.composerKey ?? 'fixture',
    rewriteBrowserCommentsFromRehomedFiles: (comments: unknown[]) => comments ?? [],
    leadingSlashInvocation, rebaseInlineRangesAfterSlashCommandRewrite, rewriteBuiltInSkillDraftForSend,
    setPending: options.useRealPendingStore
      ? vi.fn((sid: string, payload: Parameters<typeof pendingFirstMessage.setPending>[1]) => {
          setPending(sid, payload);
          pendingFirstMessage.setPending(sid, payload);
        })
      : setPending,
    setPendingGoal,
    rewritePiSkillMessageForSend: options.rewritePiSkillImpl ?? (async ({ message }: { message: string }) => message),
    clearComposerDraftAndNotify: clearDraft, attachmentState: { clearFiles: vi.fn() },
    resetDraftWorkspaceAfterSend: vi.fn(), navigate: options.navigate ?? vi.fn((_path, config) => {
      if (config?.flushSync) activeDraftPage.current = null;
    }), setWtCreatingInfo: vi.fn(),
    makeDraftSessionId: () => nextId++ === 0 ? 'remote-created' : `submission-${nextId}`, resolveDeviceLinkSubmission,
    parseRemoteWorktreeCreateResult: options.parseRemoteWorktreeCreateResult ?? parseRemoteWorktreeCreateResult,
    recoverPendingRemotePrecreatedWorktrees: vi.fn(async () => ({ storageReadable: true, retained: 0 })),
    registerPendingRemotePrecreatedWorktree: vi.fn(async () => {
      leaveGoalPage('reserve');
      return true;
    }),
    forgetPendingRemotePrecreatedWorktree: vi.fn(async () => true),
    createRemoteSessionWithPrecreatedWorktree: async ({ invoke, createArgs }: {
      invoke: (channel: string, args: unknown[]) => Promise<{ sessionId: string }>; createArgs: unknown;
    }) => (await invoke('maker:create-session', [createArgs])).sessionId,
    getDraft: () => !activeDraftPage.current && options.editWorkspaceAfterLeaving ? { workingDir: '/updated' } : {}, flushDraft, patchDraft: vi.fn(), remoteCreationRetryId: () => undefined, rememberRemoteCreationRetry: noop, updateRemoteCreationAttachments: noop, updateRemoteCreationPrecreatedWorktree, createRemoteSessionForPreview,
    previewRemoteCreation: async (...args: Parameters<typeof previewRemoteCreation>) => {
      await previewRemoteCreation(...args);
      if (options.leaveDuringPreview) activeDraftPage.current = null;
      options.onPreview?.(args[0], args[1], { ...args[2], createdAt: args[0].nowIso });
    },
    commitRemoteSessionHandoff: () => {},
    Date,
    RECOVERY_TTL_MS: pendingFirstMessage.RECOVERY_TTL_MS,
    rememberRecoverableHandoff: options.useRealPendingStore
      ? vi.fn((...args: Parameters<typeof pendingFirstMessage.rememberRecoverableHandoff>) =>
          pendingFirstMessage.rememberRecoverableHandoff(...args),
        )
      : vi.fn(),
    takeRecoverableHandoffPayload: options.useRealPendingStore
      ? vi.fn((...args: Parameters<typeof pendingFirstMessage.takeRecoverableHandoffPayload>) =>
          pendingFirstMessage.takeRecoverableHandoffPayload(...args),
        )
      : vi.fn(() => null),
    deliverRecoverableHandoff: (_id: string, deliver: () => Promise<boolean>) => deliver(),
    getBranchName: (name: string) => `cindy/${name}`,
    sessionService: {
      touchUserSend: vi.fn(async () => {}),
      get: options.getSessionAfterWorktree ?? (async () => ({ status: options.sessionStatusAfterWorktree ?? 'active' })),
      update: async () => {},
    },
    crossAgentConvertService: { detect: async () => ({ items: [] }) },
    refreshWorktreeForSession: async () => {},
    worktreeCreationStore: {
      holdFirstInputHandoff: worktreeCreationStore.holdFirstInputHandoff,
      clear: vi.fn((_id?: string) => finishWorktree()),
      set: vi.fn((_id: string, state: { status: string; name?: string }) => {
        if (state.status === 'failed') finishWorktree();
      }),
    },
    clearNewTaskWorkerTeamDraftMemory: vi.fn(),
    clearComposerVoiceDictation: vi.fn(),
    saveComposerDraft: vi.fn((key: string, draft: Parameters<typeof saveDraft>[1], opts?: Parameters<typeof saveDraft>[2]) => {
      if (options.composerKey && key === options.composerKey) saveDraft(key, draft, opts);
    }),
    setDraftPermissionMode: vi.fn(),
    setDraftPermissionOverride: vi.fn(),
    rememberRemoteDraftPermission: vi.fn(() => 77),
    rollbackRemoteDraftPermission: vi.fn(),
    rememberRemotePermission: (() => {}) as (
      deviceId: string,
      mode: PermissionMode,
      explicitlyChosen: boolean,
      remoteStoredPermission?: string,
    ) => void,
    draftEnableOrcaOptions: () => ({}), createDeferredUiAssignment: () => undefined,
    getCollaborationStartErrorMessage: () => 'collaboration failed',
    deviceDirectory: null,
    deviceLinkDisplayName,
    revealOrcaWorkersTab: vi.fn(async () => {
      if (options.revealTeamSidebarFails) throw new Error('sidebar unavailable');
    }),
    isOmittedHostAcpCollabIncompatibleWithLead: draftStore.isOmittedHostAcpCollabIncompatibleWithLead,
    rememberDeferredUiAssignment: () => {}, getCurrentRoutePath: () => options.currentRoutePath ?? '/elsewhere',
    consumePendingRemoteCollab: vi.fn(async () => ({ ok: true, deferredUiAssignment: { workerSessionId: 'worker' } })),
    dispatchDeferredUiAssignment: vi.fn(async () => {}),
    isRemotePrecreatedWorktreeOwnerChangedError,
    isRemotePrecreatedWorktreeCleanupPendingError: () => false,
    classifyRemoteWorktreeDiscardFailure,
    getRemoteWorktreeCleanupPendingMessage,
    onDemandWorktreeRequest, precreateRemoteDraftWorktree, markActiveRemotePrecreatedWorktree, releaseActiveRemotePrecreatedWorktree, makeRemoteWorktreeProgress: () => ({ start: noop, named: noop, end: noop }),
    showWorktreeError: (error: unknown) => errors.push(error),
    isDraftRemoteAccessDenied, hostRemoteTargetErrorI18nKey, getRemoteWorkingDirErrorMessage, getRemoteCreateEngineErrorMessage,
    emitAutoTitlePreview: vi.fn(), emitAutoTitlePreviewCleared: noop, restoreRemoteOptimisticDraft: vi.fn(),
    normalizeAutoTitle: () => options.titlePreview ?? null,
    isLocalGoalWorktreeCleanupPendingError: () => false,
    plainTextToTiptapDoc, excludeCommentScreenshots: (files: AttachedFile[] = []) => files,
    log: { warn: (...args: unknown[]) => errors.push(args), error: (...args: unknown[]) => errors.push(args) },
    toast: { error: toastError, warning: toastWarning },
  };
  if (options.defaultSourceBranch) {
    const worktreeState = {
      wtRef: {}, wtEnabled: true, wtOnDemand: options.worktree?.onDemand ?? false, wtOneOff: null, wtExistingWorktree: null,
      wtUseMainOnce: false, wtName: 'creator', wtBaseRepo: baseRepo,
      wtSourceBranch: options.sourceBranch ?? '', wtSparseProfile: null,
      wtBranchPreferenceReady: true,
      wtBranchPreferenceSaving: false, wtPreferenceSaving: false,
      wtSupportsRecoveryKeyDiscard: true, wtConfirmedIneligible: false,
      effectiveDeviceLinkDeviceId: options.deviceId,
      wtDefaultSource: { baseRepo, deviceId: options.deviceId ?? null, sourceBranch: options.defaultSourceBranch },
    };
    if (options.returnFromExistingWorktree) {
      const existingWorktree = { path: worktreePath, branch: 'feature' };
      const state = { ...worktreeState, wtExistingWorktree: existingWorktree as typeof existingWorktree | null };
      runInNewContext(executable('handleWtReturnToMain'), {
        markWorktreeEdited: vi.fn(),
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
      ...environment, connectedProvidersForAgent, isModelSelectableForNewRoute, providerOffersModel,
      createWorkerLabel, requestWorkerLabelSuggestions, workerRoleForLabel,
    });
  }
  const localDraftEffort = runInNewContext(executable('localDraftEffort'), environment)();
  const targetSelectableProviders = runInNewContext(
    executable('targetSelectableProviders'), environment)();
  const seeded = runInNewContext(executable('draftSeedSelection'), {
    ...environment, targetSelectableProviders, filterHealthyDraftProviders, resolveDraftProviderForModel,
  })();
  const selection = {
    model: seeded?.model ?? environment.calibratedDraftModel,
    effort: runInNewContext(executable('draftInitialEffort'), {
      ...environment, localDraftEffort, draftSeedSelection: seeded, targetSelectableProviders,
      draftInitialModel: seeded?.model ?? environment.calibratedDraftModel,
      deviceDraftDefaults: null,
    })(),
  };
  Object.assign(environment, {
    rememberRemotePermission: runInNewContext(executable('rememberRemotePermission'), {
      isScopedPeer,
      isSharedPermissionMode,
      equivalentPermissionModes,
      remoteFixedPermission: options.remoteFixedPermission ?? null,
      setDraftPermissionMode: environment.setDraftPermissionMode,
      rememberRemoteDraftPermission: environment.rememberRemoteDraftPermission,
      rollbackRemoteDraftPermission: environment.rollbackRemoteDraftPermission,
      window,
    }),
    draftInitialModel: selection.model,
    draftInitialEffort: selection.effort,
    toastCreateSessionFailed: runInNewContext(executable('toastCreateSessionFailed'), environment),
  });
  Object.assign(environment, {
    sendWithPluginEngine: runInNewContext(executable('sendWithPluginEngine'), environment),
  });
  const callback = runInNewContext(executable(options.entry === 'goal' ? 'handleCreateGoal' : 'handleSend'), environment);
  try {
    let accepted: unknown;
    if (options.entry === 'goal') {
      try { await callback('hello goal', goalLimits); }
      catch (error) { errors.push(error); }
    } else {
      accepted = await callback(
        options.message ?? 'hello',
        selectedModel,
        options.submittedEffort ?? selection.effort ?? '',
        options.submittedPermissionMode ?? 'default',
        options.files ?? [],
        options.mentions ?? [],
        {
          providerId: selectedProviderId,
          slashCommandRanges: options.slashCommandRanges,
          selectedSlashCommand: options.selectedSlashCommand,
          ...(options.recoveryDraftDoc ? { recoveryDraftDoc: options.recoveryDraftDoc } : {}),
          ...(options.agentReferences ? { agentReferences: options.agentReferences } : {}),
          ...(options.composerSource ? { composerSource: options.composerSource, voiceDictation: options.composerSource.voiceDictation } : {}),
        },
      );
    }
    if (started) await finished;
    if (hasWorktree && currentOwner && (!options.activePluginEngine || options.collab?.enabled) && createSession.mock.calls.length && environment.worktreeCreationStore.set.mock.calls.length) await worktreeFinished;
    return { accepted, createSession, ipcCreate, createWorktree, sendMessage, setGoal, errors, environment, setPending, setPendingGoal, toastError, toastWarning, clearDraft, refreshDisplayedBranch, detectCwd, listAgentSkills, invokeRemote, enableOrca, createNote, checkAndConfirm, remoteProjectsStore };
  } finally { vi.unstubAllGlobals(); }
}

describe('draft remote creation failures', () => {
  const fallback = 'ccAgent.draft.createSessionFailed';
  const accessGuidance = 'chat.remoteError.REMOTE_AGENT_ACCESS_DENIED';
  const ipcPrefix = "Error invoking remote method 'device-link:invoke': Error: ";
  const localIpcPrefix = "Error invoking remote method 'local-db:sessions:create': Error: ";
  const relayRejection = 'relay rejected reliable link (REMOTE_DISABLED)';
  const historicalDiagnostics = [
    '[REMOTE_AGENT_ACCESS_DENIED] prior access refusal',
    '[DEVICE_LINK_REMOTE_DISABLED] prior remote control refusal',
    `[DEVICE_LINK_NOT_CONNECTED] ${relayRejection}`,
  ].map(message => `Log from previous request: Error: ${message}`);

  function createFailureToast(error: Error, handled = false) {
    const toastError = vi.fn();
    const show = runInNewContext(executable('toastCreateSessionFailed'), {
      createSessionErrorHandledRef: { current: handled },
      createSessionErrorRef: { current: error },
      isDraftRemoteAccessDenied,
      hostRemoteTargetErrorI18nKey,
      t: (key: string) => key,
      toast: { error: toastError },
    });
    show(error);
    show();
    return toastError.mock.calls;
  }

  it.each([
    ['device', "Error invoking remote method 'maker:create-session': Error: [UNSUPPORTED_CAPABILITY] Remote target unavailable (device): Host does not yet support remote execution"],
    ['ssh', '[UNSUPPORTED_CAPABILITY] Remote target unavailable (ssh): Remote SSH tasks are not yet supported in Host client mode'],
  ])('names the %s target when the background service refuses the new task', (kind, message) => {
    const key = `hostClient.remoteTarget.${kind}`;
    expect(createFailureToast(new Error(message))).toEqual([[key], [key]]);
  });

  function renderFailureAlert(creationPreview: { editAfterFailure: () => void; failureMessage?: string }) {
    const alert = runInNewContext(sessionExecutable('creationFailureAlert'), {
      React, Button, t: (key: string) => key, creationPreview,
    });
    return renderToStaticMarkup(alert);
  }

  it.each([false, true])('keeps the real preview after device removal during creation (ACP: %s)', async (acp) => {
    const { remoteProjectsStore: store } = await vi.importActual<typeof import('@/features/device-link/remoteProjectsStore')>(
      '@/features/device-link/remoteProjectsStore',
    );
    store.clear();
    const restore = Object.entries(remoteProjectsStore).map(([name, spy]) => {
      const implementation = spy.getMockImplementation();
      spy.mockImplementation((...args: unknown[]) => Reflect.apply(store[name as keyof typeof store], store, args));
      return () => {
        spy.mockReset();
        if (implementation) spy.mockImplementation((...args: unknown[]) => Reflect.apply(implementation, undefined, args));
      };
    });
    try {
      const navigate = vi.fn();
      const result = await submit({
        deviceId: 'task-computer', navigate, message: 'Keep this unsent draft',
        ...(acp ? { activePluginEngine: syntheticPluginEngine } : {}),
        createRemote: async () => {
          store.removeDevice('task-computer');
          throw new Error(ipcPrefix + '[DEVICE_LINK_REMOTE_DISABLED] remote control is disabled by the target');
        },
      });
      const preview = store.getCreationPreview('remote-created');
      expect(preview?.editAfterFailure).toBeTypeOf('function');
      expect(preview?.failureMessage).toBe(accessGuidance);
      expect(preview?.message.content).toBe('Keep this unsent draft');
      expect(store.wasDeviceExplicitlyRemoved('task-computer')).toBe(true);
      expect(store.getDeviceIds()).toEqual([]);
      expect(result.toastError).toHaveBeenCalledExactlyOnceWith(accessGuidance);
      expect(result.sendMessage).not.toHaveBeenCalled();
      store.removeDevice('task-computer');
      expect(store.getCreationPreview('remote-created')?.editAfterFailure).toBe(preview!.editAfterFailure);
      const markup = renderFailureAlert({ ...preview!, editAfterFailure: preview!.editAfterFailure! });
      expect(markup).toContain(accessGuidance);
      expect(markup).toContain('>ccAgent.draft.directoryRecovery.edit</button>');
      await preview!.editAfterFailure!();
      expect(result.environment.restoreRemoteOptimisticDraft).toHaveBeenCalledWith(
        'remote-create-draft-remote-created', expect.objectContaining({ clientId: expect.any(String) }),
      );
      expect(navigate).toHaveBeenLastCalledWith('/cc-agent/new', expect.objectContaining({ replace: true }));
      expect(store.getCreationPreview('remote-created')).toBeUndefined();
      expect(result.invokeRemote.mock.calls.filter(([, channel]) => channel === 'maker:create-session')).toHaveLength(1);
    } finally {
      store.clear();
      restore.forEach(reset => reset());
    }
  });

  const deniedErrors = [
    '[DEVICE_LINK_REMOTE_DISABLED] remote control is disabled by the target',
    `[DEVICE_LINK_NOT_CONNECTED] ${relayRejection}`,
    '[REMOTE_AGENT_ACCESS_DENIED] Remote Agent access was denied',
  ].flatMap(message => [new Error(message), new Error(ipcPrefix + message)]);
  deniedErrors.push(
    createIpcError('DEVICE_LINK_REMOTE_DISABLED', 'remote control is disabled by the target'),
    Object.assign(new Error(relayRejection), { code: 'DEVICE_LINK_NOT_CONNECTED' }),
    Object.assign(new Error(ipcPrefix + `[DEVICE_LINK_NOT_CONNECTED] ${relayRejection}`), { code: 'DEVICE_LINK_NOT_CONNECTED' }),
    Object.assign(new Error('Remote Agent access was denied'), { code: 'REMOTE_AGENT_ACCESS_DENIED' }),
  );

  it.each(deniedErrors)('uses the access guide in the creation toast for $message', (error) => {
    expect(createFailureToast(error)).toEqual([[accessGuidance], [accessGuidance]]);
  });

  it.each(deniedErrors)('shows the access guide and retains preview editing for $message', async (error) => {
    const navigate = vi.fn();
    const result = await submit({
      deviceId: 'task-computer', navigate,
      createRemote: async () => { throw error; },
    });
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/remote-created', { replace: true, flushSync: true });
    expect(result.invokeRemote).toHaveBeenCalledWith('task-computer', 'maker:create-session', [expect.any(Object)]);
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.remoteProjectsStore.setCreationPreview).toHaveBeenLastCalledWith(expect.objectContaining({
      editAfterFailure: expect.any(Function), failureMessage: accessGuidance,
    }));
    expect(result.toastError).toHaveBeenCalledExactlyOnceWith(accessGuidance);
  });

  it.each([
    ...deniedErrors.map(error => ({ error, toast: accessGuidance, inline: accessGuidance })),
    ...historicalDiagnostics.flatMap(message => [message, ipcPrefix + message])
      .map(message => ({ error: new Error(message), toast: fallback, inline: fallback })),
    { error: createIpcError('REMOTE_WORKDIR_NOT_FOUND', 'Directory was removed'), toast: 'ipcError.REMOTE_WORKDIR_NOT_FOUND', inline: fallback },
    { error: createIpcError('PRECONDITION_FAILED', 'binary_not_ready: Engine is missing'), toast: 'logic.errors.remoteEngineMissingOnDevice: Fixture Tower', inline: fallback },
  ])('uses the matching ACP creation toast and preview for $error.message', async ({ error, toast, inline }) => {
    const result = await submit({
      deviceId: 'task-computer', deviceName: 'Fixture Tower', navigate: vi.fn(),
      activePluginEngine: syntheticPluginEngine,
      createRemote: async () => { throw error; },
    });
    expect(result.invokeRemote).toHaveBeenCalledExactlyOnceWith('task-computer', 'maker:create-session', [
      expect.objectContaining({ agentKind: 'acp' }),
    ]);
    expect(result.createSession).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    const preview = result.remoteProjectsStore.setCreationPreview.mock.calls.at(-1)?.[0];
    expect(preview?.editAfterFailure).toBeTypeOf('function');
    const markup = renderFailureAlert(preview);
    expect([result.toastError.mock.calls, markup]).toEqual([
      [[toast]], expect.stringContaining(`>${inline}<button`),
    ]);
    expect(markup).toContain('role="alert"');
    expect(markup).toContain('>ccAgent.draft.directoryRecovery.edit</button>');
  });

  it.each([
    ['DEVICE_LINK_REMOTE_DISABLED', 'prior remote control refusal'],
    ['DEVICE_LINK_NOT_CONNECTED', relayRejection],
  ])('does not treat an IPC-normalized historical %s as a local ACP creation refusal', async (code, detail) => {
    const error = new Error(`${localIpcPrefix}Log from previous request: Error: [${code}] ${detail}`);
    expect(isDraftRemoteAccessDenied(error)).toBe(false);
    const result = await submit({
      activePluginEngine: syntheticPluginEngine,
      workingDir: '',
      createLocal: async () => { throw error; },
    });
    expect(result.ipcCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentKind: 'acp' }));
    expect(result.invokeRemote).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.errors[0]).toMatchObject({ code, message: detail });
    expect(result.toastError).toHaveBeenCalledExactlyOnceWith(fallback);
  });

  it.each([
    {
      name: 'an explicit Agent refusal with an UNKNOWN normalized code',
      error: new Error(localIpcPrefix + '[REMOTE_AGENT_ACCESS_DENIED] Access was denied'),
      code: 'UNKNOWN',
      toast: accessGuidance,
    },
    {
      name: 'a current structured device refusal',
      error: Object.assign(new Error('Remote control was disabled'), { code: 'DEVICE_LINK_REMOTE_DISABLED' }),
      code: 'DEVICE_LINK_REMOTE_DISABLED',
      toast: accessGuidance,
    },
    {
      name: 'a historical Agent diagnostic',
      error: new Error(localIpcPrefix + 'Log from previous request: Error: [REMOTE_AGENT_ACCESS_DENIED] Access was denied'),
      code: 'UNKNOWN',
      toast: fallback,
    },
  ])('uses the shared Agent creation toast for $name through local IPC', async ({ error, code, toast }) => {
    const result = await submit({
      activePluginEngine: {
        ...syntheticPluginEngine,
        engine: { ...syntheticPluginEngine.engine, deviceId: 'share:fixture' },
      },
      workingDir: '',
      createLocal: async () => { throw error; },
    });
    expect(result.ipcCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      agentKind: 'acp', agentDeviceId: 'share:fixture',
    }));
    expect(result.invokeRemote).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.errors[0]).toMatchObject({ code, message: error.message });
    expect(result.toastError).toHaveBeenCalledExactlyOnceWith(toast);
  });

  it.each([accessGuidance, undefined])('renders the preview failure alert with message %s', (failureMessage) => {
    const markup = renderFailureAlert({ editAfterFailure: vi.fn(), failureMessage });
    expect(markup).toContain('role="alert"');
    expect(markup).toContain(`>${failureMessage ?? fallback}<button`);
    expect(markup).toContain('>ccAgent.draft.directoryRecovery.edit</button>');
  });

  it.each([
    '[DEVICE_LINK_DEVICE_OFFLINE] Remote device is offline',
    '[DEVICE_LINK_NOT_CONNECTED] relay rejected reliable link (DEVICE_OFFLINE)',
    '[DEVICE_LINK_NOT_CONNECTED] Remote device is not connected',
    '[DEVICE_LINK_TIMEOUT] Remote request timed out',
  ].flatMap(message => [message, ipcPrefix + message]))('keeps pending confirmation for %s', async (message) => {
    const error = new Error(message);
    const toastError = vi.fn();
    const submission = submit({
      deviceId: 'task-computer', toastError,
      createRemote: async () => { throw error; },
      probeRemote: () => { throw new Error('[NOT_FOUND] Task is absent'); },
    });
    try {
      await vi.waitFor(() => {
        expect(getPendingRemoteCreation('remote-created')).toMatchObject({ hostCreateStarted: true, state: 'queued' });
      });
      expect(toastError).not.toHaveBeenCalled();
    } finally {
      resetDesktopRemoteOutboxForTest();
    }
    const result = await submission;
    expect(result.toastError).toHaveBeenCalledExactlyOnceWith(fallback);
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(createFailureToast(error)).toEqual([[fallback], [fallback]]);
  });

  it.each([
    { message: 'Remote request timed out' },
    { message: 'Diagnostic mentions REMOTE_DISABLED or REMOTE_AGENT_ACCESS_DENIED' },
    ...historicalDiagnostics.map(message => ({ message })),
    { message: "Error invoking remote method '': Error: [DEVICE_LINK_REMOTE_DISABLED] remote control is disabled" },
    { message: `Diagnostic quotes ${relayRejection}` },
    { message: '[DEVICE_LINK_NOT_CONNECTED] Diagnostic mentions REMOTE_DISABLED' },
    { message: `[DEVICE_LINK_NOT_CONNECTED] Diagnostic quotes ${relayRejection}` },
    { message: `[DEVICE_LINK_NOT_CONNECTED] ${relayRejection} in a previous request` },
    { message: '[DEVICE_LINK_ACCESS_REVOKED] Access was revoked' },
    { message: '[DEVICE_LINK_CONTROL_DISABLED] This computer cannot control other devices' },
    { message: '[REMOTE_WORKDIR_NOT_FOUND] Directory was removed', expected: 'ipcError.REMOTE_WORKDIR_NOT_FOUND' },
    { message: '[PRECONDITION_FAILED] binary_not_ready: Engine is missing', expected: 'logic.errors.remoteEngineMissingOnDevice: Fixture Tower' },
    { message: '[REMOTE_CODEX_SOURCE_UNSUPPORTED] Source is unsupported', expected: 'settings.remote.startSession.unsupportedCodexSource' },
  ].flatMap(testCase => [testCase, { ...testCase, message: ipcPrefix + testCase.message }]))(
    'keeps the existing send message for $message', async ({ message, expected }) => {
      const error = new Error(message);
      const result = await submit({
        deviceId: 'task-computer', deviceName: 'Fixture Tower',
        createRemote: async () => { throw error; },
      });
      expect(result.toastError).toHaveBeenCalledExactlyOnceWith(expected ?? fallback);
      expect(result.remoteProjectsStore.setCreationPreview).toHaveBeenLastCalledWith(expect.objectContaining({
        editAfterFailure: expect.any(Function),
      }));
      expect(result.remoteProjectsStore.setCreationPreview.mock.calls.at(-1)?.[0].failureMessage).toBeUndefined();
      expect(createFailureToast(error)).toEqual([[fallback], [fallback]]);
    },
  );

  it.each([
    ['REMOTE_CODEX_SOURCE_UNSUPPORTED', 'settings.remote.startSession.unsupportedCodexSource'],
    ['REMOTE_PROVIDER_UPDATING', 'ccAgent.draft.remoteProviderUpdating'],
    ['REMOTE_NATIVE_OAUTH_UNAVAILABLE', 'ccAgent.draft.remoteNativeOauthUnavailable'],
  ] as const)('keeps the specialized creation toast for %s', (code, expected) => {
    const error = createIpcError(code, `Diagnostic mentions ${relayRejection}`);
    expect(createFailureToast(error)).toEqual([[expected], [expected]]);
    const wrapped = Object.assign(new Error(ipcPrefix + error.message), { code });
    expect(createFailureToast(wrapped)).toEqual([[expected], [expected]]);
  });

  it('leaves the toast to directory recovery when it already handled the error', () => {
    expect(createFailureToast(createIpcError('WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED', 'Picker proof required'), true)).toEqual([]);
  });
});

describe('new-task team submission', () => {
  const members = ['developer', 'reviewer'].map(role => ({
    id: role,
    form: { role, agent: 'codex' as const, model: 'gpt-5.5', providerId: null, initialTask: '' },
  }));
  const team = {
    version: 1 as const,
    draft: {
      members: members.map(({ id }) => ({ id, values: { ...createWorkerDraft(false), selectedRole: id } })),
      pinnedDevices: [],
      customRoles: [],
    },
    members,
  };
  const collab = { enabled: true, worker: 'codex' as const, team };

  it.each([
    ['ordinary', { entry: 'send' }],
    ['worktree', { entry: 'send', worktreeSkills: [] }],
    ['goal', { entry: 'goal' }],
  ] as const)('starts the configured team before delivering a local %s submission', async (_path, params) => {
    const refresh = vi.fn(async () => ({ enabled: true, unavailable: false }));
    const result = await submit({
      entry: params.entry,
      ...('worktreeSkills' in params ? { worktreeSkills: [] } : {}),
      workingDir: '/fixture/repo',
      collab,
      collabPolicy: { enabled: false, unavailable: true, refresh },
    });
    expect(refresh).toHaveBeenCalledOnce();
    const delivery = params.entry === 'goal' ? result.setGoal : result.sendMessage;
    const input = params.entry === 'goal' ? 'hello goal' : 'hello';

    expect(result.errors).toEqual([]);
    expect(result.enableOrca).not.toHaveBeenCalled();
    if (params.entry === 'goal') {
      expect(result.environment.startNewTaskTeam).toHaveBeenCalledExactlyOnceWith('created', team, input, {
        goalInputBeforeMs: expect.any(Number),
      });
    } else {
      const options = result.sendMessage.mock.calls[0][8];
      expect(options?.firstMessageIdentity).toEqual({ clientId: expect.any(String), createdAt: expect.any(String) });
      expect(result.environment.startNewTaskTeam).toHaveBeenCalledExactlyOnceWith('created', team, input, {
        firstMessageIdentity: options?.firstMessageIdentity,
      });
    }
    expect(delivery).toHaveBeenCalledOnce();
    expect(vi.mocked(result.environment.navigate).mock.invocationCallOrder[0]).toBeLessThan(result.environment.startNewTaskTeam.mock.invocationCallOrder[0]);
    expect(result.environment.startNewTaskTeam.mock.invocationCallOrder[0]).toBeLessThan(delivery.mock.invocationCallOrder[0]);
    expect(result.environment.orcaTeamEnableRuns.noteLeadInputSent).toHaveBeenCalledWith('created');
  });

  it.each(['send', 'goal'] as const)('enters the new task and sends a local %s once even if the user leaves while the first reply is pending', async entry => {
    const started = Promise.withResolvers<void>();
    const firstReceipt = Promise.withResolvers<void>();
    const navigate = vi.fn();
    const pending = submit({
      entry, collab, workingDir: '/fixture/repo', navigate, currentRoutePath: '/cc-agent/other',
      teamFirstUnconfirmed: true,
      waitForFirstTeamReceipt: () => {
        started.resolve();
        return firstReceipt.promise;
      },
    });

    await started.promise;
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/created', expect.objectContaining({ replace: true }));
    firstReceipt.resolve();
    const result = await pending;

    expect(result.errors).toEqual([]);
    expect(entry === 'goal' ? result.setGoal : result.sendMessage).toHaveBeenCalledOnce();
    expect(navigate).toHaveBeenCalledOnce();
    expect(result.environment.revealOrcaWorkersTab).not.toHaveBeenCalled();
  });

  it.each(['send', 'goal'] as const)('preserves the draft if the local %s task cannot be created', async entry => {
    const result = await submit({ entry, collab, workingDir: '/fixture/repo', createFailure: true });

    expect(result.ipcCreate).toHaveBeenCalledOnce();
    expect(result.clearDraft).not.toHaveBeenCalled();
    expect(result.environment.navigate).not.toHaveBeenCalled();
    expect(result.environment.startNewTaskTeam).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.setGoal).not.toHaveBeenCalled();
  });

  it('remembers permission after team navigation but not after the user leaves', async () => {
    const options = { entry: 'goal', collab, permissionModeOverride: 'auto', submittedPermissionMode: 'auto', workingDir: '/fixture/repo' } as const;
    const own = await submit(options);
    expect(own.errors).toEqual([]);
    expect(own.environment.activeDraftPage.current).toBeNull();
    expect(own.environment.setDraftPermissionMode).toHaveBeenCalledExactlyOnceWith('auto');
    const left = await submit({ ...options, leaveDuringGoal: 'create' });
    expect(left.errors).toEqual([]);
    expect(left.environment.navigate).not.toHaveBeenCalled();
    expect(left.environment.setDraftPermissionMode).not.toHaveBeenCalled();
  });

  it('prepares the remote Worker before the off-page Goal and dispatches after acceptance', async () => {
    const result = await submit({ entry: 'goal', deviceId: 'host-b', workingDir: '/host-b/project',
      collab: { enabled: true, worker: 'codex', workerConfig: {
        role: 'developer', model: 'remote-only', providerId: 'remote-provider', agentDeviceId: 'model-pc',
      } }, leaveDuringGoal: 'create' });
    expect(result.errors).toEqual([]);
    const { consumePendingRemoteCollab, dispatchDeferredUiAssignment } = result.environment;
    expect(consumePendingRemoteCollab).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: 'host-b', pendingLeadInput: 'hello goal', options: expect.objectContaining({
        workerAgent: 'codex', model: 'remote-only', providerId: 'remote-provider', agentDeviceId: 'model-pc',
      }),
    }), expect.objectContaining({ leadSessionId: 'remote-created' }));
    const delivery = result.invokeRemote.mock.calls.findIndex(([, channel]) => channel === 'maker:goal:set');
    const deliveryOrder = result.invokeRemote.mock.invocationCallOrder[delivery];
    expect(consumePendingRemoteCollab.mock.invocationCallOrder[0]).toBeLessThan(deliveryOrder);
    expect(dispatchDeferredUiAssignment.mock.invocationCallOrder[0]).toBeGreaterThan(deliveryOrder);
  });

  it.each([
    { path: 'send', options: { entry: 'send' as const } },
    { path: 'goal', options: { entry: 'goal' as const } },
    { path: 'plugin engine send', options: { activePluginEngine: syntheticPluginEngine } },
  ])('keeps a picked device folder with a trailing space from selection to $path', async ({ options }) => {
    const request = readNewMakerWorkspaceTargetRequest(
      makeProjectNewMakerRouteState({ deviceId: 'task-computer', deviceName: 'Fixture Tower', workingDir: '/srv/project ' }),
    )!;
    draftStore.__resetForTest();
    draftStore.patchDraft({ workingDir: request.workingDir });
    const selected = draftStore.getDraft().workingDir!;
    const result = await submit({ ...options, deviceId: 'task-computer', workingDir: selected, navigate: vi.fn() });
    const create = result.invokeRemote.mock.calls.find(([, channel]) => channel === 'maker:create-session');
    expect((create?.[2] as [{ workingDir?: string }] | undefined)?.[0].workingDir).toBe('/srv/project ');
  });

  it.each([
    { path: 'send', options: { entry: 'send' as const } },
    { path: 'goal', options: { entry: 'goal' as const } },
    { path: 'plugin engine send', options: { activePluginEngine: syntheticPluginEngine } },
  ])('checks the displayed branch of a device repository with a trailing space before $path', async ({ options }) => {
    const workingDir = '/srv/project ';
    const result = await submit({
      ...options, deviceId: 'task-computer', workingDir, branchViewCwd: workingDir, currentBranch: 'main',
      displayedBranch: 'main', worktree: { enabled: false, sourceBranch: 'main' }, navigate: vi.fn(),
      providers: [provider(providerId, ['medium'])],
    });
    expect(result.errors).toEqual([]);
    expect(result.invokeRemote).toHaveBeenCalledWith('task-computer', 'worktree:detect-cwd', [{ cwd: workingDir }]);
    const create = result.invokeRemote.mock.calls.find(([, channel]) => channel === 'maker:create-session');
    expect((create?.[2] as [{ workingDir?: string }] | undefined)?.[0].workingDir).toBe(workingDir);
  });

  it.each([
    { path: 'send', options: { entry: 'send' as const } },
    { path: 'goal', options: { entry: 'goal' as const } },
    { path: 'plugin engine send', options: { activePluginEngine: syntheticPluginEngine } },
  ])('preserves a trailing-space repoRoot when submitting $path with worktree isolation while detection is pending', async ({ options }) => {
    const repoRoot = '/srv/project ';
    const detectView: WorktreeDetectView = {
      cwd: repoRoot,
      deviceId: 'task-computer',
      status: 'loading',
      resolve: vi.fn(async () => ({
        gitInstalled: true,
        isGitRepo: true,
        isInsideWorktree: false,
        repoRoot,
        currentBranch: 'main',
        supportsRecoveryKeyDiscard: true,
        supportsOnDemand: false,
      })),
      retry: vi.fn(),
    };
    const result = await submit({
      ...options,
      deviceId: 'task-computer',
      workingDir: repoRoot,
      worktree: {
        enabled: true,
        confirmedIneligible: null,
        baseRepo: null,
        sourceBranch: '',
        branchPreferenceReady: false,
        supportsRecoveryKeyDiscard: undefined,
        sparseProfile: undefined,
      },
      detectView,
      navigate: vi.fn(),
      providers: [provider(providerId, ['medium'])],
    });
    expect(result.errors).toEqual([]);
    const wtCreate = result.invokeRemote.mock.calls.find(([, channel]) => channel === 'worktree:create');
    expect((wtCreate?.[2] as [{ baseRepo?: string }] | undefined)?.[0].baseRepo).toBe(repoRoot);
  });

  it('delivers the remote team Goal off page', async () => {
    const remoteTeam = { ...team, hostDeviceId: 'host-b' };
    const result = await submit({ entry: 'goal', deviceId: 'host-b', workingDir: '/host-b/project',
      collab: { ...collab, team: remoteTeam }, leaveDuringGoal: 'create' });
    expect(result.errors).toEqual([]);
    expect(result.environment.startNewTaskTeam).toHaveBeenCalledExactlyOnceWith('remote-created', remoteTeam, 'hello goal', {
      deviceId: 'host-b', goalInputBeforeMs: expect.any(Number),
    });
    expect(result.invokeRemote).toHaveBeenCalledWith('host-b', 'maker:goal:set', [{ sessionId: 'remote-created', objective: 'hello goal', limits: goalLimits }]);
    expect(result.environment.orcaTeamEnableRuns.noteLeadInputSent).toHaveBeenCalledWith('remote-created');
    expect(result.setPendingGoal).not.toHaveBeenCalled();
  });

  it('recovers the local Goal text after entering the new task if the Host rejects the Goal', async () => {
    const result = await submit({ entry: 'goal', collab, workingDir: '/fixture/repo', goalRejected: true });

    expect(result.setGoal).toHaveBeenCalledOnce();
    expect(result.environment.navigate).toHaveBeenCalledOnce();
    expect(result.clearDraft).not.toHaveBeenCalled();
    expect(result.environment.orcaTeamEnableRuns.noteLeadInputSent).not.toHaveBeenCalled();
    expect(worktreeCreationStore.get('created')).toBeUndefined();
    expect(result.environment.restoreRemoteOptimisticDraft).toHaveBeenCalledExactlyOnceWith('created', expect.objectContaining({
      text: plainTextToTiptapDoc('hello goal'),
    }));
  });

  it.each(['send', 'goal'] as const)('preserves every row for the remote %s handoff', async entry => {
    const remoteTeam = { ...team, hostDeviceId: 'host-b' };
    const refresh = vi.fn(async () => ({ enabled: true, unavailable: false }));
    const result = await submit({
      entry, deviceId: 'host-b', workingDir: '/host-b/project',
      collab: { ...collab, team: remoteTeam }, collabPolicy: { enabled: false, unavailable: true, refresh },
    });
    expect(refresh).toHaveBeenCalledOnce();
    const handoff = entry === 'goal' ? result.setPendingGoal : result.setPending;

    expect(result.errors).toEqual([]);
    expect(result.environment.startNewTaskTeam).not.toHaveBeenCalled();
    expect(result.enableOrca).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.setGoal).not.toHaveBeenCalled();
    expect(handoff).toHaveBeenCalledExactlyOnceWith('remote-created', expect.objectContaining({
      remoteCollab: { deviceId: 'host-b', pendingLeadInput: entry === 'goal' ? 'hello goal' : 'hello', team: remoteTeam },
    }));
  });

  it.each([
    { entry: 'send' }, { entry: 'send', worktreeSkills: [] }, { entry: 'send', deviceId: 'host-b' },
    { entry: 'goal' }, { entry: 'goal', deviceId: 'host-b' },
  ] as const)('blocks task creation when refreshing policy denies collaboration (%j)', async route => {
    const refresh = vi.fn(async () => ({ enabled: false, unavailable: false }));
    const result = await submit({
      ...route, worktreeSkills: 'worktreeSkills' in route ? [] : undefined,
      workingDir: '/fixture/repo', collab,
      collabPolicy: { enabled: false, unavailable: true, refresh },
    });
    expect(refresh).toHaveBeenCalledOnce();
    expect(result.ipcCreate).not.toHaveBeenCalled();
    expect(result.createWorktree).not.toHaveBeenCalled();
    expect(result.invokeRemote.mock.calls.some(([, channel]) => channel === 'maker:create-session')).toBe(false);
    expect(result.enableOrca).not.toHaveBeenCalled();
    expect(result.environment.startNewTaskTeam).not.toHaveBeenCalled();
    expect(result.setPending).not.toHaveBeenCalled();
    expect(result.setPendingGoal).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.setGoal).not.toHaveBeenCalled();
  });

  it('keeps the Lead input moving after the first Worker reply is unconfirmed', async () => {
    const result = await submit({ entry: 'send', collab, workingDir: '/fixture/repo', teamFirstUnconfirmed: true });

    expect(result.errors).toEqual([]);
    expect(result.environment.startNewTaskTeam).toHaveBeenCalledOnce();
    expect(result.sendMessage).toHaveBeenCalledOnce();
    expect(result.environment.orcaTeamEnableRuns.noteLeadInputSent).toHaveBeenCalledWith('created');
    expect(result.enableOrca).not.toHaveBeenCalled();
  });

  it('delivers the Lead input after a worktree and first member exist even if the sidebar fails', async () => {
    const result = await submit({
      entry: 'send', collab, worktreeSkills: [], workingDir: '/fixture/repo',
      currentRoutePath: '/cc-agent/created', revealTeamSidebarFails: true,
    });

    expect(result.environment.revealOrcaWorkersTab).toHaveBeenCalledExactlyOnceWith('created', {
      focusWorkerSessionId: 'worker-first',
    });
    expect(result.sendMessage).toHaveBeenCalledOnce();
    expect(result.environment.orcaTeamEnableRuns.noteLeadInputSent).toHaveBeenCalledWith('created');
    expect(result.errors).toEqual([[
      '[draft worktree send] could not open collaboration sidebar', expect.any(Error),
    ]]);
  });

  it.each([undefined, 'host-b'])('does not mark a successfully dispatched desktop review as a Lead message (device: %s)', async deviceId => {
    const message = '/review inspect';
    const targetTeam = deviceId ? { ...team, hostDeviceId: deviceId } : team;
    const result = await submit({
      entry: 'send', message, deviceId, workingDir: '/fixture/repo', collab: { ...collab, team: targetTeam },
    });
    const [sessionId, pending] = result.setPending.mock.calls[0];
    if (!deviceId) {
      expect(result.environment.startNewTaskTeam).not.toHaveBeenCalled();
      expect(result.environment.navigate).toHaveBeenCalledExactlyOnceWith(`/cc-agent/${sessionId}`, expect.objectContaining({ replace: true }));
      expect(pending.newTaskTeam).toEqual(team);
    }
    const finished = Promise.withResolvers<void>();
    const send = vi.fn(async () => true);
    const startReview = vi.fn(async () => {});
    const noteLeadInputSent = vi.fn();
    const releaseLeadInput = vi.fn();
    const startTeam = vi.fn(async () => ({ workerSessionId: 'worker-first' }));
    const errors = vi.fn();
    const env = {
      sessionId, session: { id: sessionId, agentKind: 'codex', workingDir: '/fixture/repo' },
      agentDeviceId: null, rightSidebarDeviceLinkDeviceId: deviceId,
      awaitingCreation: false, creationPreview: null, worktreeCreation: undefined, historyLoaded: true,
      pendingConsumedRef: { current: false }, consumePending: () => pending,
      getDataOwnerGeneration: () => 1, isDataOwnerGenerationCurrent: () => true,
      worktreeCreationStore, restoreRecoverableHandoff: vi.fn(),
      setRemoteHandoffPreparing: (id: string, preparing: boolean) => { if (id === sessionId && !preparing) finished.resolve(); },
      startNewTaskTeam: startTeam, orcaTeamEnableRuns: {
        captureLeadInputAcceptance: () => noteLeadInputSent,
        captureLeadInputRejection: () => releaseLeadInput,
      },
      revealOrcaWorkersTab: async () => undefined, log: { warn: vi.fn(), error: errors },
      deliverRecoverableHandoff: async (_id: string, deliver: () => Promise<boolean>) => deliver(),
      createRecoveredRemoteOptimisticFailureHandler: vi.fn(() => vi.fn()), restoreComposerSource,
      remoteProjectsStore,
      flushComposerDraft: vi.fn(),
      sendMessage: send, dispatchDeferredUiAssignment: vi.fn(), startReviewOnDevice: startReview,
      PI_RUNTIME_SKILL_RETRY_DELAYS_MS: [], dbToMakerAgentKind, remoteDeviceId: deviceId,
      window: { electronAPI: {} }, CINDY_MAKE_ENABLED: true,
      allCommandsRef: { current: [{ kind: 'desktop', name: 'review' }] }, allCommandsSessionIdRef: { current: sessionId }, getHelpCommandsSnapshot: async () => [],
      reconcilePiRuntimeCommandForDispatch, reconcilePiRuntimeCommandForSessionDispatch, rewriteAgentSkillInvocationForDispatch,
      t: (key: string) => key, toast: { error: errors },
    };
    runInNewContext(sessionExecutable('pending'), {
      ...env, maybeDispatchDesktopSlashCommand: runInNewContext(sessionExecutable('dispatch'), env),
    })();
    await finished.promise;

    expect(errors).not.toHaveBeenCalled();
    expect(startTeam).toHaveBeenCalledExactlyOnceWith(sessionId, targetTeam, message, {
      deviceId, firstMessageIdentity: pending.firstMessageIdentity,
    });
    expect(startReview).toHaveBeenCalledExactlyOnceWith({ sourceSessionId: sessionId, focus: 'inspect' }, deviceId);
    expect(send).not.toHaveBeenCalled();
    expect(noteLeadInputSent).not.toHaveBeenCalled();
    expect(releaseLeadInput).toHaveBeenCalledOnce();
    expect(env.dispatchDeferredUiAssignment).not.toHaveBeenCalled();
  });

  it('blocks sending a previously selected companion after changing computers but forwards portable members', async () => {
    const withCompanion = {
      ...team,
      members: [{ ...team.members[0], form: { ...team.members[0].form, botId: 'local-companion' } }, team.members[1]],
    };
    const blocked = await submit({
      entry: 'send', collab: { ...collab, team: withCompanion },
      deviceId: 'host-b', workingDir: '/host-b/project',
    });
    expect(blocked.toastWarning).toHaveBeenCalledWith('orca.newTaskTeam.recheckTeam');
    expect(blocked.environment.setCreateWorkerOpen).toHaveBeenCalledWith(true);
    expect(blocked.invokeRemote).not.toHaveBeenCalled();
    expect(blocked.setPending).not.toHaveBeenCalled();

    const portable = await submit({ entry: 'send', collab, deviceId: 'host-b', workingDir: '/host-b/project' });
    expect(portable.setPending).toHaveBeenCalledExactlyOnceWith('remote-created', expect.objectContaining({
      remoteCollab: expect.objectContaining({
        deviceId: 'host-b',
        team: expect.objectContaining({
          hostDeviceId: 'host-b',
          members: members.map(member => expect.objectContaining({
            id: member.id, form: expect.objectContaining({ model: '', providerId: null, initialTask: member.form.initialTask }),
          })),
        }),
      }),
    }));
  });

  it('reopens the saved team before sending a model pinned to the previous computer', async () => {
    const withPinnedModel = {
      ...team,
      members: [{ ...team.members[0], form: { ...team.members[0].form, agentDeviceId: 'host-a' } }, team.members[1]],
    };
    const result = await submit({
      entry: 'send', collab: { ...collab, team: withPinnedModel },
      deviceId: 'host-b', workingDir: '/host-b/project',
    });
    expect(result.environment.setCreateWorkerOpen).toHaveBeenCalledWith(true);
    expect(result.invokeRemote).not.toHaveBeenCalled();
    expect(result.setPending).not.toHaveBeenCalled();
  });

  it.each(['host-b', undefined])('blocks sending a default permission pinned on the previous computer (target: %s)', async deviceId => {
    const [developer, reviewer] = members;
    const third = { ...reviewer, id: 'tester', form: { ...reviewer.form, role: 'tester', workerPermissionMode: 'bypassPermissions' as const } };
    const switched = {
      ...team,
      hostDeviceId: 'host-a',
      members: [
        { ...developer, form: { ...developer.form, workerPermissionMode: 'auto' as const } },
        { ...reviewer, form: { ...reviewer.form, followsWorkerPermissionDefault: true as const, workerPermissionMode: 'bypassPermissions' as const } },
        third,
      ],
      draft: {
        ...team.draft,
        members: [...team.draft.members, { id: third.id, values: { ...createWorkerDraft(false), selectedRole: 'tester' } }],
      },
    };
    expect(getNewTaskTeamMembersToRecheck(switched, deviceId ?? null)).toEqual([reviewer.id]);
    const result = await submit({
      entry: 'send', collab: { ...collab, team: switched }, deviceId, workingDir: '/fixture/project',
    });
    expect(result.environment.setCreateWorkerOpen).toHaveBeenCalledWith(true);
    expect(result.ipcCreate).not.toHaveBeenCalled();
    expect(result.invokeRemote).not.toHaveBeenCalled();
    expect(result.setPending).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(getNewTaskTeamMembersToRecheck({
      ...switched, members: switched.members.map(member => ({
        ...member, form: { ...member.form, workerPermissionMode: undefined, followsWorkerPermissionDefault: true as const },
      })),
    }, deviceId ?? null)).toEqual([]);
  });
});

describe('homepage submission to Main admission and first-message handoff', () => {
  it('renders /help from the client directory before creating a task', async () => {
    const result = await submit({
      message: '/help',
      hostClientMode: true,
      slashCatalog: [{ kind: 'desktop', name: 'help', description: 'Help' }],
    });
    expect(result.accepted).toBe(false);
    expect(result.environment.setDraftHelp).toHaveBeenCalledExactlyOnceWith({
      owner: { dataOwnerId: 'fixture', generation: 1 },
      commands: [{ name: 'help', description: 'Help', source: 'desktop' }],
    });
    expect(result.ipcCreate).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
  });

  const helpSkill: UnifiedCommand = { kind: 'agent-skill', source: 'skill', name: 'help', path: '/fixture/help.md' };
  it.each([false, true])('keeps client /help local when the directory rejects (same-name Skill=%s)', async (collision) => {
    const result = await submit({
      message: '/help', hostClientMode: true, directoryFails: true,
      slashCatalog: collision ? [helpSkill] : [],
    });
    expect(result.accepted).toBe(false);
    expect(result.environment.setDraftHelp).toHaveBeenCalledOnce();
    expect(result.ipcCreate).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
  });

  it.each([false, true])('allows a same-name Skill only while its explicit selection is available (%s)', async (available) => {
    const result = await submit({
      message: '/help', hostClientMode: true, directoryFails: true,
      slashCatalog: available ? [helpSkill] : [],
      selectedSlashCommand: helpSkill,
    });
    expect(result.ipcCreate).toHaveBeenCalledTimes(available ? 1 : 0);
    expect(result.environment.setDraftHelp).toHaveBeenCalledTimes(available ? 0 : 1);
    if (available) {
      expect(result.setPending).toHaveBeenCalledExactlyOnceWith(
        'created', expect.objectContaining({ text: '/help', selectedSlashCommand: helpSkill }),
      );
    } else {
      expect(result.setPending).not.toHaveBeenCalled();
    }
  });

  it.each([false, true])('drops the selected Agent /help after a suffix edit (restored=%s)', async (restored) => {
    const schema = new Schema({ nodes: { doc: { content: 'paragraph+' },
      paragraph: { content: 'text*' }, text: {} } });
    const agent = { kind: 'agent-builtin', name: 'help', description: 'Agent help' } as const;
    let state = EditorState.create({
      doc: schema.nodeFromJSON(plainTextToTiptapDoc('/he')),
      plugins: [createSlashCommandPlugin()],
    });
    const chosen = replaceSlashCommandRunWithText(state.tr, schema, 1, 4, agent.name);
    selectWindowSlashCommand(chosen, agent);
    state = state.apply(chosen);
    expect(selectedWindowSlashCommand(state)).toBe(agent);

    state = state.apply(state.tr.insertText('er', 6));
    if (restored) state = state.apply(state.tr.delete(6, 8));

    const result = await submit({
      message: state.doc.textContent.trim(),
      hostClientMode: true,
      directoryFails: true,
      slashCatalog: [agent],
      selectedSlashCommand: selectedWindowSlashCommand(state),
    });
    if (restored) {
      expect(result.ipcCreate).not.toHaveBeenCalled();
      expect(result.sendMessage).not.toHaveBeenCalled();
      expect(result.environment.setDraftHelp).toHaveBeenCalledOnce();
    } else {
      expect(result.ipcCreate).toHaveBeenCalledOnce();
      expect(result.setPending).toHaveBeenCalledExactlyOnceWith(
        'created', expect.objectContaining({ text: '/helper' }),
      );
      expect(result.environment.setDraftHelp).not.toHaveBeenCalled();
    }
    expect(selectedWindowSlashCommand(state)).toBeUndefined();
  });

  it('keeps the parent embedded /help creation path', async () => {
    const result = await submit({
      message: '/help', hostClientMode: false,
      slashCatalog: [{ kind: 'desktop', name: 'help', description: 'Window help' }],
    });
    expect(result.ipcCreate).toHaveBeenCalledOnce();
    expect(result.environment.setDraftHelp).not.toHaveBeenCalled();
  });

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
  it.each(['send', 'goal'] as const)('keeps the SSH draft until its remembered model is resolved for %s', async entry => {
    for (const retryAvailableAgents of [undefined, vi.fn()]) {
      const result = await submit({
        entry, remoteHostId: 'fixture-host', pendingWorkdirModelRestore: true, retryAvailableAgents,
      });
      expect(result.ipcCreate).not.toHaveBeenCalled();
      expect(result.sendMessage).not.toHaveBeenCalled();
      expect(result.setGoal).not.toHaveBeenCalled();
      expect(result.environment.clearPendingLocalWorkdirModelRestore).not.toHaveBeenCalled();
      expect(result.clearDraft).not.toHaveBeenCalled();
      if (retryAvailableAgents) expect(retryAvailableAgents).toHaveBeenCalledOnce();
      if (entry === 'send') {
        expect(result.accepted).toBe(false);
        expect(result.toastWarning).toHaveBeenCalledWith('settings.remote.startSession.modelCatalogLoading');
      } else {
        expect(result.errors).toMatchObject([{ message: 'settings.remote.startSession.modelCatalogLoading' }]);
      }
    }
  });

  it.each(['send', 'goal'] as const)('keeps local %s available during an unrelated workdir restore', async entry => {
    const retryAvailableAgents = vi.fn();
    const result = await submit({ entry, pendingWorkdirModelRestore: true, retryAvailableAgents });
    expect(result.ipcCreate).toHaveBeenCalledOnce();
    expect(retryAvailableAgents).not.toHaveBeenCalled();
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

  it.each(['send', 'goal'] as const)('preserves %s while the selected remote plugin engine is unresolved', async (entry) => {
    const result = await submit({ entry, rememberedPluginEngineDeviceId: 'engine-computer' });
    expect(result.createSession).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.setGoal).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
    if (entry === 'send') expect(result.toastWarning).toHaveBeenCalledWith('newChat.pluginEngines.unavailable');
    else expect(result.errors[0]).toMatchObject({ message: 'newChat.pluginEngines.unavailable' });
  });
  it.each([
    { state: 'before the model list arrives', models: [] },
    { state: 'after the model list arrives', models: syntheticPluginEngine.engine.models },
  ])('dispatches the saved remote ACP model to its own computer $state', async ({ models }) => {
    const local = syntheticPluginEngine.engine;
    const remote = { ...local, models, deviceId: 'engine-computer' };
    const selection = { providerId: local.providerId, deviceId: remote.deviceId, modelId: syntheticPluginEngine.modelId };
    const activePluginEngine = resolveActivePluginEngine([local, remote], selection, 'default') ?? undefined;
    const result = await submit({ activePluginEngine, rememberedPluginEngineDeviceId: remote.deviceId });
    expect(result.ipcCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      agentKind: 'acp', providerId: local.providerId, agentDeviceId: remote.deviceId, model: selection.modelId,
    }));
  });
  it.each(['send', 'goal'] as const)('allows %s after switching the task computer with a remembered plugin engine', async (entry) => {
    const result = await submit({ entry, deviceId: 'task-computer', rememberedPluginEngineDeviceId: 'engine-computer' });
    expect(result.invokeRemote).toHaveBeenCalledWith('task-computer', 'maker:create-session', [expect.objectContaining({ agentKind: 'pi' })]);
  });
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
  it('retains the new-task draft and attachments when local outbox persistence fails', async () => {
    const navigate = vi.fn();
    const preview = vi.fn();
    const file: AttachedFile = { id: 'retained-file', name: 'note.txt', path: '/fixture/note.txt', ext: '.txt', size: 1, category: 'file', mimeType: 'text/plain' };
    const result = await submit({ deviceId: 'host', providers: [provider(providerId, ['medium'])],
      outboxWriteFailure: true, navigate, onPreview: preview, files: [file] });
    expect(result.clearDraft).not.toHaveBeenCalled();
    expect(result.environment.attachmentState.clearFiles).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.invokeRemote.mock.calls.some((call) => call[1] === 'maker:create-session')).toBe(false);
    expect(result.toastError).toHaveBeenCalled();
  });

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
    expect(navigate).toHaveBeenCalledExactlyOnceWith(`/cc-agent/${id}`, { replace: true, flushSync: true });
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
    expect(result.environment.rememberRecoverableHandoff).toHaveBeenCalledWith(
      'remote-created', 'message', 'hello', undefined, expect.objectContaining({ text: plainTextToTiptapDoc('hello'), attachments: [] }),
    );
  });

  it.each([null, { type: 'route', id: 'selected-route' }] as const)(
    'restores the submitted model group %j when returning to edit a failed remote creation', async (modelGroup) => {
    const navigate = vi.fn();
    const file: AttachedFile = { id: 'notes', name: 'notes.txt', path: '/notes.txt', ext: 'txt',
      size: 4, category: 'text', mimeType: 'text/plain' };
    const result = await submit({ deviceId: 'host', navigate, files: [file],
      activeModelGroup: modelGroup,
      ...(modelGroup ? { modelGroupRoute: {
        outcome: 'routed', groupName: 'Host', modelName: modelId, sourceName: 'Host',
        route: { agentKind: 'pi', model: modelId, providerId }, why: 'order', quota: null, trace: [],
      } } : {}),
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
      { replace: true, state: {
        remoteCreationRecoveryId: 'remote-created',
        remotePluginEngineSelection: { deviceId: 'host', selection: null },
        remoteModelGroupSelection: { deviceId: 'host', selection: modelGroup },
      } });
  });

  it('applies warm controlled defaults in the layout phase but keeps a later built-in switch', () => {
    const deviceId = 'host';
    const plugin = { providerId: 'acp-plugin:test:engine', modelId: 'plugin-model' };
    const group = { type: 'route', id: 'remote-route' };
    const pluginState = vi.fn();
    const groupState = vi.fn();
    const bindings = {
      effectiveDeviceLinkDeviceId: deviceId,
      setRemoteDraftPluginEngine: pluginState,
      setRemoteDraftModelGroup: groupState,
      shouldApplyControlledDraftMirror,
      dlRuntimeTouchedRef: { current: false },
      mirroredControlledPluginEngine: plugin,
      mirroredControlledModelGroup: group,
    };
    const mirrorPlugin = runInNewContext(executable('mirroredControlledPluginEngine'), bindings);
    const mirrorGroup = runInNewContext(executable('mirroredControlledModelGroup'), bindings);
    mirrorPlugin();
    mirrorGroup();
    expect(pluginState.mock.lastCall![0](null)).toEqual({ deviceId, selection: plugin });
    expect(groupState.mock.lastCall![0](null)).toEqual({ deviceId, selection: group });
    const switchVendor = vi.fn();
    runInNewContext(executable('handleVendorChange'), {
      ...bindings, isDeviceLinkDraft: true, switchVendor,
      clearPendingLocalWorkdirModelRestore: vi.fn(), markDefaultTupleCustomized: vi.fn(),
    })('pi');
    expect(switchVendor).toHaveBeenCalledWith('pi', { userSelected: true });
    for (const [setter, mirror] of [[pluginState, mirrorPlugin], [groupState, mirrorGroup]] as const) {
      const explicitClear = setter.mock.lastCall![0];
      expect(explicitClear).toEqual({ deviceId, selection: null, manual: true });
      mirror();
      expect(setter.mock.lastCall![0](explicitClear)).toBe(explicitClear);
    }
  });

  it('keeps the remote permission override without changing or blocking the plugin mirror', () => {
    const deviceId = 'host';
    const { engine, modelId } = syntheticPluginEngine;
    const initial = { providerId: engine.providerId, modelId, effort: 'high' } as const;
    let permission: { deviceId: string; permissionMode: string } | null = null;
    type MirroredSelection = { deviceId: string; selection: PluginEngineSelection; manual?: boolean };
    let remoteDraftPluginEngine: MirroredSelection | null = null;
    const setRemoteDraftPluginEngine = (update: (previous: MirroredSelection | null) => MirroredSelection | null) => {
      remoteDraftPluginEngine = update(remoteDraftPluginEngine);
    };
    const bindings = { effectiveDeviceLinkDeviceId: deviceId, dlRuntimeTouchedRef: { current: false }, setRemoteDraftPluginEngine, shouldApplyControlledDraftMirror };
    const applyMirror = (mirroredControlledPluginEngine: PluginEngineSelection) =>
      runInNewContext(executable('mirroredControlledPluginEngine'), { ...bindings, mirroredControlledPluginEngine })();
    const isPending = (mirroredControlledPluginEngine: PluginEngineSelection) =>
      runInNewContext(executable('controlledPluginMirrorPending'), {
        ...bindings, mirroredControlledPluginEngine, remoteDraftPluginEngine,
        dlPluginEngine: remoteDraftPluginEngine?.selection,
      });
    const activeEngine = (targetDevice: string, remoteFixedPermission: PermissionMode | null = null): ActivePluginEngine | null =>
      runInNewContext(executable('activePluginEngine'), {
        controlledPluginEnginesAllowed: true, resolveActivePluginEngine, pluginEngineChoices: [engine],
        deviceLinkHostProviders: [],
        dlPluginEngine: remoteDraftPluginEngine?.selection,
        remoteDraftPermissionForDevice: permission?.deviceId === targetDevice ? permission.permissionMode : null,
        remoteFixedPermission,
      })();
    applyMirror(initial);
    expect(activeEngine(deviceId)?.permissionMode).toBe('default');
    expect(activeEngine(deviceId, 'bypassPermissions')?.permissionMode).toBe('bypassPermissions');
    applyMirror({ ...initial, permissionMode: 'bypassPermissions' });
    expect(activeEngine(deviceId)?.permissionMode).toBe('bypassPermissions');
    applyMirror(initial);
    runInNewContext(executable('handlePermissionModeDidChange'), {
      ...bindings, isDeviceLinkDraft: true, activePluginEngine: activeEngine(deviceId), dlPluginEngine: initial,
      setRemoteDraftPermission: (next: typeof permission) => { permission = next; }, editDlSelection: vi.fn(),
      pluginEnginePermissionMode,
    })('bypassPermissions');
    expect(isPending(initial)).toBe(false);
    expect(activeEngine(deviceId)?.permissionMode).toBe('bypassPermissions');

    const refreshed = { ...initial, effort: 'low' } as const;
    expect(isPending(refreshed)).toBe(true);
    applyMirror(refreshed);
    expect(isPending(refreshed)).toBe(false);
    expect(activeEngine(deviceId)).toMatchObject({ permissionMode: 'bypassPermissions', effort: 'low' });
    expect(activeEngine('other')).toMatchObject({ permissionMode: 'default', effort: 'low' });
  });

  it.each([
    ['handleEffortDidChange', 'low'],
    ['handleFastModeChange', true],
    ['handlePermissionModeDidChange', 'bypassPermissions'],
  ] as const)('applies late model defaults after %s without replacing an explicit selection', (handler, value) => {
    const deviceId = 'host';
    const bindings = {
      effectiveDeviceLinkDeviceId: deviceId,
      isDeviceLinkDraft: true, usesDeviceCatalog: true, sshCodexDraftHostId: null,
      activePluginEngine: null, localAlternate: null,
      dlRuntimeTouchedRef: { current: false }, shouldApplyControlledDraftMirror,
      editDlSelection: vi.fn(), pushActiveDraftPref: vi.fn(), setRemoteDraftPermission: vi.fn(),
    };
    runInNewContext(executable(handler), bindings)(value);
    expect(bindings.dlRuntimeTouchedRef.current).toBe(true);
    for (const [pending, mirror, state, setter, selection] of [
      ['controlledPluginMirrorPending', 'mirroredControlledPluginEngine', 'remoteDraftPluginEngine', 'setRemoteDraftPluginEngine',
        { providerId: 'acp-plugin:test:engine', modelId: 'plugin-model' }],
      ['controlledModelGroupMirrorPending', 'mirroredControlledModelGroup', 'remoteDraftModelGroup', 'setRemoteDraftModelGroup',
        { type: 'route', id: 'remote-route' }],
    ] as const) {
      for (const current of [null, { deviceId, selection: null, manual: true }, { deviceId: 'other', selection: null, manual: true }]) {
        const explicit = current?.deviceId === deviceId && current.manual;
        const storeUpdate = vi.fn();
        const render = { ...bindings, [mirror]: selection, [state]: current, [setter]: storeUpdate };
        expect(runInNewContext(executable(pending), render)).toBe(!explicit);
        runInNewContext(executable(mirror), render)();
        const applied = storeUpdate.mock.lastCall![0](current);
        expect(applied).toEqual(explicit ? current : { deviceId, selection });
        expect(runInNewContext(executable(pending), { ...render, [state]: applied })).toBe(false);
      }
    }
  });

  it.each([
    { acp: false, synced: false },
    { acp: true, synced: false },
    { acp: false, synced: true },
  ])('retires the submitted text and image after leaving during remote creation (ACP $acp, synced $synced)', async ({ acp, synced }) => {
    const key = newMakerDraftKeyForDevice('host');
    const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const image: AttachedFile = {
      id: 'shot', name: 'shot.png', path: 'clipboard://shot', url,
      ext: '.png', size: 16, category: 'image', mimeType: 'image/png',
    };
    const navigate = vi.fn();
    vi.stubGlobal('window', {});
    saveDraft(key, { text: plainTextToTiptapDoc('hello'), attachments: [image] });
    try {
      const result = await submit({
        deviceId: 'host', providers: [provider(providerId, ['medium'])], composerKey: key, navigate,
        files: [image], copyAttachments: async () => [image], leaveDuringPreview: true,
        ...(acp ? { activePluginEngine: syntheticPluginEngine } : {}),
        onPreview: () => saveDraft(key, {
          text: plainTextToTiptapDoc('hello'), quotes: [], browserComments: [],
          attachments: [{
            ...image, remoteTargetDeviceId: 'host',
            ...(synced
              ? { remoteMediaUrl: url, url: rewriteToRemoteMedia(url, 'host'), path: url }
              : { remoteStagedPath: '/remote/shot.png' }),
          }],
        }, { silent: true }),
        createRemote: async id => ({ sessionId: id, workDir: '/remote' }),
      });
      expect(result.errors).toEqual([]);
      expect(result.sendMessage).toHaveBeenCalledTimes(1);
      expect(navigate).not.toHaveBeenCalled();
      expect(result.clearDraft).toHaveBeenCalledExactlyOnceWith(key, { reason: 'sent' });
      expect(getComposerDraft(key)).toBeUndefined();
    } finally {
      clearDraftAndNotify(key);
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { label: 'local', deviceId: undefined, entry: 'send' },
    { label: 'remote', deviceId: 'host', entry: 'send' },
    { label: 'local goal', deviceId: undefined, entry: 'goal' },
    { label: 'remote goal', deviceId: 'host', entry: 'goal' },
    { label: 'local goal after leaving during creation', deviceId: undefined, entry: 'goal', creating: true },
    { label: 'remote goal after leaving during creation', deviceId: 'host', entry: 'goal', creating: true },
    { label: 'extra writable folder', deviceId: undefined, entry: 'send', writableDirs: ['/fixture/extra'] },
    { label: 'local worktree', deviceId: undefined, entry: 'send', worktree: { enabled: true, sourceBranch: 'main' } },
  ] as const)('keeps text still waiting for the editor to save during $label creation', async row => {
    const { deviceId, entry } = row;
    const key = newMakerDraftKeyForDevice(deviceId);
    const navigate = vi.fn();
    const next = { text: plainTextToTiptapDoc('new note'), attachments: [] };
    vi.stubGlobal('window', {});
    saveDraft(key, { text: plainTextToTiptapDoc('hello'), attachments: [] });
    let unregister: (() => void) | undefined;
    try {
      const result = await submit({
        entry, deviceId, providers: [provider(providerId, ['medium'])],
        writableDirs: 'writableDirs' in row ? row.writableDirs?.slice() : undefined,
        worktree: 'worktree' in row ? row.worktree : undefined,
        composerKey: key, navigate, leaveDuringPreflight: !('creating' in row),
        leaveDuringGoal: 'creating' in row ? 'create' : undefined,
        duringPreflight: () => {
          unregister = registerDraftFlush(key, () => saveDraft(key, next, { silent: true }));
        },
        createRemote: async id => ({ sessionId: id, workDir: '/remote' }),
      });
      expect(result.errors).toEqual([]);
      if (entry === 'send') expect(result.sendMessage).toHaveBeenCalledTimes(1);
      else if ('creating' in row) {
        if (deviceId) expect(result.invokeRemote).toHaveBeenCalledWith(deviceId, 'maker:goal:set', [
          { sessionId: 'remote-created', objective: 'hello goal', limits: goalLimits },
        ]);
        else expect(result.setGoal).toHaveBeenCalledTimes(1);
      } else {
        expect(result.ipcCreate).not.toHaveBeenCalled();
        expect(result.invokeRemote.mock.calls.map(([, channel]) => channel)).not.toContain('maker:create-session');
        expect(result.setGoal).not.toHaveBeenCalled();
        expect(result.setPendingGoal).not.toHaveBeenCalled();
      }
      expect(result.clearDraft).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
      expect(getComposerDraft(key)).toEqual(next);
    } finally {
      unregister?.();
      clearDraftAndNotify(key);
      vi.unstubAllGlobals();
    }
  });

  it.each(['retyped text', 'edited image', 'pending upload'])('preserves %s during ACP handoff with a writable folder', async change => {
    const key = newMakerDraftKeyForDevice(null);
    const image: AttachedFile = {
      id: 'file', name: 'shot.png', path: '/fixture/shot.png',
      ext: '.png', size: 16, category: 'image', mimeType: 'image/png',
    };
    const initial = { text: plainTextToTiptapDoc('hello'), attachments: [image] };
    const next = change === 'edited image'
      ? { ...initial, attachments: [{ ...image, annotationStrokes: [{ points: [{ x: 1, y: 1 }] }] }] }
      : initial;
    let pending: ReturnType<typeof trackPendingDraftAttachment> | undefined;
    vi.stubGlobal('window', {});
    saveDraft(key, initial);
    try {
      const result = await submit({
        composerKey: key, activePluginEngine: syntheticPluginEngine, writableDirs: ['/fixture/extra'],
        files: [image], copyAttachments: async () => [image],
        onFirstSend: () => {
          if (change === 'pending upload') {
            pending = trackPendingDraftAttachment(key);
            return;
          }
          if (change === 'retyped text') saveDraft(key, { text: null, attachments: [image] }, { silent: true });
          saveDraft(key, next, { silent: true });
        },
      });
      expect(result.errors).toEqual([]);
      expect(result.sendMessage).toHaveBeenCalledTimes(1);
      expect(result.clearDraft).not.toHaveBeenCalled();
      expect(result.environment.attachmentState.clearFiles).not.toHaveBeenCalled();
      expect(getComposerDraft(key)).toEqual(next);
      if (change === 'pending upload') expect(pending?.destination()).toBe(key);
    } finally {
      pending?.release();
      clearDraftAndNotify(key);
      vi.unstubAllGlobals();
    }
  });

  it('keeps the current page when the user leaves during the remote readiness check', async () => {
    const navigate = vi.fn();
    const result = await submit({ deviceId: 'host', providers: [provider(providerId, ['medium'])],
      leaveDuringPreflight: true, navigate, createRemote: async id => ({ sessionId: id, workDir: '/remote' }),
    });
    expect(result.sendMessage).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each(['send', 'goal'] as const)('keeps the selected workspace when Git discovers a parent during %s', async entry => {
    const workingDir = '/fixture/repo/src/search-workspace';
    const resolveDetectedProjectWorktreeMode = runInNewContext(executable('resolveDetectedProjectWorktreeMode'), {
      getDraft: () => ({ worktreeEnabledByProject: { '/fixture/repo': true } }),
      resolveDraftWorktreeTarget: draftStore.resolveDraftWorktreeTarget,
      effectiveWorkingDir: workingDir, effectiveDeviceLinkDeviceId: null, effectiveAgentDeviceId: null,
      effectiveCollab: { enabled: false }, activePluginEngine: null,
      wtOneOff: null, wtExistingWorktree: null, wtUseMainOnce: false,
    });
    const result = await submit({
      entry, workingDir, resolveDetectedProjectWorktreeMode,
      worktree: { enabled: true, sourceBranch: '', baseRepo: null, confirmedIneligible: null },
      detectView: {
        cwd: workingDir, deviceId: null, status: 'loading', retry: vi.fn(),
        resolve: async () => ({
          gitInstalled: true, isGitRepo: true, isInsideWorktree: false, supportsOnDemand: true,
          repoRoot: '/fixture/repo', currentBranch: 'main',
        }),
      },
    });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate).toHaveBeenCalledWith(expect.objectContaining({ workingDir }));
    expect(result.createWorktree).not.toHaveBeenCalled();
  });

  it('passes the on-demand mode, engine, branch and sparse profile to local worktree creation', async () => {
    const result = await submit({
      agentKind: 'pi',
      worktree: { enabled: true, onDemand: true, sourceBranch: 'release', sparseProfile: 'client' },
    });
    expect(result.createWorktree).toHaveBeenCalledWith(expect.objectContaining({
      onDemand: true, agentKind: 'pi', sourceBranch: 'release', sparseProfile: 'client',
    }));
  });

  it('drops the local worktree create reply before updating the next account’s send time', async () => {
    const result = await submit({ switchOwnerDuringCreate: true, worktree: { enabled: true, sourceBranch: 'main' } });
    expect(result.ipcCreate).toHaveBeenCalledOnce();
    expect(result.environment.sessionsStore.patchLocal).not.toHaveBeenCalled();
    expect(result.environment.sessionService.touchUserSend).not.toHaveBeenCalled();
    expect(result.createWorktree).not.toHaveBeenCalled();
  });

  describe('first desktop command handoff with local worktree', () => {
    afterEach(() => {
      pendingFirstMessage.__clearAllForTest();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it.each(['cmd', 'issue', 'goal', 'learn'].flatMap((name) =>
      [false, true].map((worktree) => ({ name, worktree })),
    ))('dispatches /$name locally instead of sending raw text (worktree=$worktree)', async ({ name, worktree }) => {
      vi.useFakeTimers();
      const message = `/${name} inspect`;
      const commands: UnifiedCommand[] = [{ kind: 'desktop', name, description: 'fixture' }];
      const result = await submit({
        message,
        agentKind: 'pi',
        workingDir: '/fixture/repo',
        slashCatalog: commands,
        ...(worktree ? { worktreeSkills: [] } : {}),
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(result.errors).toEqual([]);
      expect(result.createWorktree).toHaveBeenCalledTimes(worktree ? 1 : 0);
      expect(result.sendMessage).not.toHaveBeenCalled();
      expect(result.setPending).toHaveBeenCalledOnce();
      const [sessionId, pending] = result.setPending.mock.calls[0];
      const workingDir = worktree ? '/fixture/repo/.cindy-worktrees/creator' : '/fixture/repo';
      const dispatchCommand = vi.fn();
      const deliverHandoff = vi.fn(async (_id: string, deliver: () => Promise<boolean>) => deliver());
      const restoreHandoff = vi.fn();
      let queued: typeof pending | null = pending;
      const pendingConsumedRef = { current: false };
      const makeEnv = (worktreeCreation: { status: string } | undefined) => {
        const base = {
          sessionId,
          session: { id: sessionId, agentKind: 'pi', workingDir },
          remoteDeviceId: undefined,
          awaitingCreation: false,
          creationPreview: null,
          worktreeCreation,
          historyLoaded: true,
          pendingConsumedRef,
          consumePending: () => {
            const next = queued;
            queued = null;
            return next;
          },
          getDataOwnerGeneration: () => 1,
          isDataOwnerGenerationCurrent: () => true,
          worktreeCreationStore,
          restoreRecoverableHandoff: restoreHandoff,
          setRemoteHandoffPreparing: vi.fn(),
          deliverRecoverableHandoff: deliverHandoff,
          sendMessage: vi.fn(async () => true),
          dispatchDeferredUiAssignment: vi.fn(async () => {}),
          PI_RUNTIME_SKILL_RETRY_DELAYS_MS: [],
          dbToMakerAgentKind,
          window: { electronAPI: {} },
          CINDY_MAKE_ENABLED: true,
          allCommandsRef: { current: commands },
          allCommandsSessionIdRef: { current: sessionId },
          pendingIssueFilesRef: { current: undefined },
          reconcilePiRuntimeCommandForDispatch,
          reconcilePiRuntimeCommandForSessionDispatch,
          rewriteAgentSkillInvocationForDispatch,
          dispatchCommand,
          t: (key: string) => key,
          toast: { error: vi.fn() },
          log: { warn: vi.fn(), error: vi.fn() },
        };
        return {
          ...base,
          maybeDispatchDesktopSlashCommand: runInNewContext(sessionExecutable('dispatch'), base),
        };
      };

      if (worktree) {
        runInNewContext(sessionExecutable('pending'), makeEnv({ status: 'creating' }))();
        await vi.advanceTimersByTimeAsync(100);
        expect(dispatchCommand).not.toHaveBeenCalled();
        expect(restoreHandoff).not.toHaveBeenCalled();
      }
      runInNewContext(sessionExecutable('pending'), makeEnv(undefined))();
      await vi.advanceTimersByTimeAsync(100);
      expect(dispatchCommand).toHaveBeenCalledTimes(1);
      expect(dispatchCommand).toHaveBeenCalledExactlyOnceWith(
        commands[0],
        expect.objectContaining({ workingDir, args: 'inspect' }),
      );
      expect(deliverHandoff).toHaveBeenCalledTimes(1);

      runInNewContext(sessionExecutable('pending'), makeEnv(undefined))();
      await vi.advanceTimersByTimeAsync(100);
      expect(dispatchCommand).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['skill command', '/my-skill run check', [{ kind: 'agent-skill', name: 'my-skill', source: 'skill', scope: 'repo', path: '/fixture/repo/.agents/skills/my-skill/SKILL.md' } satisfies UnifiedCommand]],
      ['agent builtin command', '/compact', [{ kind: 'agent-builtin', name: 'compact', description: 'compact' } satisfies UnifiedCommand]],
      ['path-prefixed text', '/Users/me/repo/src/index.ts please review', [{ kind: 'desktop', name: 'cmd', description: 'fixture' } satisfies UnifiedCommand]],
    ] as const)('keeps %s on the direct local worktree send path (1 send, no pending handoff)', async (_label, message, slashCatalog) => {
      const result = await submit({
        message,
        agentKind: 'pi',
        workingDir: '/fixture/repo',
        slashCatalog: [...slashCatalog],
        worktreeSkills: [],
      });
      expect(result.errors).toEqual([]);
      expect(result.createWorktree).toHaveBeenCalledTimes(1);
      expect(result.setPending).not.toHaveBeenCalled();
      expect(result.sendMessage).toHaveBeenCalledTimes(1);
      expect(result.sendMessage.mock.calls[0]?.[1]).toBe(message);
    });

    it('does not defer team creation when a local worktree first message is a desktop command', async () => {
      const team = {
        members: [{ id: 'w1', form: { role: 'coder', agent: 'codex', model: 'gpt-5', effort: 'medium' } }],
      } as unknown as NonNullable<CollabDraft['team']>;
      const commands: UnifiedCommand[] = [{ kind: 'desktop', name: 'cmd', description: 'fixture' }];
      const result = await submit({
        message: '/cmd build',
        agentKind: 'pi',
        workingDir: '/fixture/repo',
        slashCatalog: commands,
        worktreeSkills: [],
        collab: { enabled: true, worker: 'codex', team },
      });
      expect(result.errors).toEqual([]);
      expect(result.environment.startNewTaskTeam).toHaveBeenCalledTimes(1);
      expect(result.setPending).toHaveBeenCalledOnce();
      expect(result.setPending.mock.calls[0]?.[1]).toMatchObject({
        text: '/cmd build',
        teamLeadInputPending: true,
      });
      expect(result.setPending.mock.calls[0]?.[1].newTaskTeam).toBeUndefined();
      expect(result.sendMessage).not.toHaveBeenCalled();
    });

    it.each(['reject', 'hang'] as const)(
      'falls back to direct send without stalling when loadAllCommands %ss during local worktree send',
      async (failureMode) => {
        if (failureMode === 'hang') vi.useFakeTimers();
        const rewritePiSkillImpl = vi.fn(async ({ message }: { message: string }) => message);
        const submissionPromise = submit({
          message: '/cmd inspect',
          agentKind: 'pi',
          workingDir: '/fixture/repo',
          worktreeSkills: [],
          rewritePiSkillImpl,
          loadAllCommandsImpl: failureMode === 'reject'
            ? async () => { throw new Error('command catalog down'); }
            : () => new Promise<UnifiedCommand[]>(() => {}),
        });
        if (failureMode === 'hang') {
          await vi.advanceTimersByTimeAsync(10_100);
        }
        const result = await submissionPromise;
        expect(result.errors).toEqual([]);
        expect(result.setPending).not.toHaveBeenCalled();
        expect(result.sendMessage).toHaveBeenCalledTimes(1);
        expect(result.sendMessage.mock.calls[0]?.[1]).toBe('/cmd inspect');
        expect(rewritePiSkillImpl).not.toHaveBeenCalled();
      },
    );

    it('executes the desktop command once without restoring a draft when returning within 60s', async () => {
      vi.useFakeTimers();
      const commands: UnifiedCommand[] = [{ kind: 'desktop', name: 'issue', description: 'fixture' }];
      const result = await submit({
        message: '/issue inspect',
        agentKind: 'pi',
        workingDir: '/fixture/repo',
        slashCatalog: commands,
        worktreeSkills: [],
        useRealPendingStore: true,
      });
      expect(result.errors).toEqual([]);
      expect(result.setPending).toHaveBeenCalledOnce();
      const sessionId = result.setPending.mock.calls[0][0] as string;

      await vi.advanceTimersByTimeAsync(30_000);
      const dispatchCommand = vi.fn();
      const pendingConsumedRef = { current: false };
      const env = {
        sessionId,
        session: { id: sessionId, agentKind: 'pi', workingDir: '/fixture/repo/.cindy-worktrees/creator' },
        remoteDeviceId: undefined,
        awaitingCreation: false,
        creationPreview: null,
        worktreeCreation: undefined,
        historyLoaded: true,
        pendingConsumedRef,
        consumePending: pendingFirstMessage.consumePending,
        getDataOwnerGeneration: () => 1,
        isDataOwnerGenerationCurrent: () => true,
        worktreeCreationStore,
        restoreRecoverableHandoff: vi.fn(),
        setRemoteHandoffPreparing: vi.fn(),
        deliverRecoverableHandoff: async (_id: string, deliver: () => Promise<boolean>) => deliver(),
        sendMessage: vi.fn(async () => true),
        dispatchDeferredUiAssignment: vi.fn(async () => {}),
        PI_RUNTIME_SKILL_RETRY_DELAYS_MS: [],
        dbToMakerAgentKind,
        window: { electronAPI: {} },
        CINDY_MAKE_ENABLED: true,
        allCommandsRef: { current: commands },
        allCommandsSessionIdRef: { current: sessionId },
        pendingIssueFilesRef: { current: undefined },
        reconcilePiRuntimeCommandForDispatch,
        reconcilePiRuntimeCommandForSessionDispatch,
        rewriteAgentSkillInvocationForDispatch,
        dispatchCommand,
        t: (key: string) => key,
        toast: { error: vi.fn() },
        log: { warn: vi.fn(), error: vi.fn() },
      };
      runInNewContext(sessionExecutable('pending'), {
        ...env,
        maybeDispatchDesktopSlashCommand: runInNewContext(sessionExecutable('dispatch'), env),
      })();
      await vi.advanceTimersByTimeAsync(0);
      expect(dispatchCommand).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(result.environment.restoreRemoteOptimisticDraft).not.toHaveBeenCalled();
      expect(dispatchCommand).toHaveBeenCalledTimes(1);
    });

    it.each(['60s', 'expired', 'already pruned', 'taken by session', 'write failed'] as const)('recovers a desktop command draft once: %s', async (scenario) => {
      vi.useFakeTimers();
      const storage = new Map<string, string>();
      const localStorageMock = {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => {
          if (scenario === 'write failed' && key.startsWith('xdt:pendingHandoffRecovery:')) throw new Error('quota');
          storage.set(key, value);
        },
        removeItem: (key: string) => { storage.delete(key); },
      };
      const commands: UnifiedCommand[] = [{ kind: 'desktop', name: 'issue', description: 'fixture' }];
      const richDoc = {
        type: 'doc',
        content: [{
          type: 'paragraph',
          content: [
            { type: 'text', text: '/issue inspect ' },
            { type: 'mention', attrs: { id: '/fixture/repo/src/a.ts', label: 'a.ts', type: 'file' } },
          ],
        }],
      };
      const rehomedFile: AttachedFile = {
        id: 'att-1', name: 'shot.png', path: '/rehomed/shot.png', ext: 'png', size: 128, category: 'image', mimeType: 'image/png',
      };
      const comment = { id: 'c1', pageUrl: 'https://example.test', selector: '#x', quote: 'q', comment: 'note', createdAt: 1 };
      const result = await submit({
        message: '/issue inspect @a.ts',
        agentKind: 'pi',
        workingDir: '/fixture/repo',
        slashCatalog: commands,
        worktreeSkills: [],
        useRealPendingStore: true,
        localStorage: localStorageMock,
        files: [rehomedFile],
        copyAttachments: async () => [rehomedFile],
        recoveryDraftDoc: richDoc,
        browserComments: [comment],
        mentions: [{ type: 'file', path: '/fixture/repo/src/a.ts', name: 'a.ts' }],
        agentReferences: [{ start: 15, end: 20, kind: 'file', label: 'a.ts', path: '/fixture/repo/src/a.ts' }],
      });
      vi.stubGlobal('window', { localStorage: localStorageMock });
      vi.stubGlobal('localStorage', localStorageMock);
      const sessionId = result.setPending.mock.calls[0][0] as string;

      expect(result.environment.rememberRecoverableHandoff).toHaveReturnedWith(scenario !== 'write failed');
      if (scenario === 'expired' || scenario === 'already pruned') {
        vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
        if (scenario === 'already pruned') {
          pendingFirstMessage.takeRecoverableHandoff('another-session', 'message');
          expect([...storage.keys()].some(key => key.startsWith('xdt:pendingHandoffRecovery:'))).toBe(false);
        }
      }
      if (scenario === 'taken by session') {
        expect(pendingFirstMessage.takeRecoverableHandoffPayload(sessionId, 'message')?.draft?.attachments).toEqual([rehomedFile]);
      }
      await vi.advanceTimersByTimeAsync(60_000);
      expect(pendingFirstMessage.consumePending(sessionId)).toBeNull();
      expect(result.environment.takeRecoverableHandoffPayload).toHaveBeenCalledWith(sessionId, 'message');
      if (scenario === 'taken by session') {
        expect(result.environment.restoreRemoteOptimisticDraft).not.toHaveBeenCalled();
        return;
      }
      expect(result.environment.restoreRemoteOptimisticDraft).toHaveBeenCalledOnce();
      expect(result.environment.restoreRemoteOptimisticDraft).toHaveBeenCalledWith(
        sessionId,
        expect.objectContaining({
          text: richDoc,
          attachments: [rehomedFile],
          browserComments: [comment],
        }),
      );
    });

    it('does not overwrite newer user input in the target composer when the 60s expiry fires', async () => {
      vi.useFakeTimers();
      const commands: UnifiedCommand[] = [{ kind: 'desktop', name: 'cmd', description: 'fixture' }];
      const result = await submit({
        message: '/cmd build',
        agentKind: 'pi',
        workingDir: '/fixture/repo',
        slashCatalog: commands,
        worktreeSkills: [],
        useRealPendingStore: true,
        hasTargetDraft: () => true,
      });
      expect(result.setPending).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(result.environment.restoreRemoteOptimisticDraft).not.toHaveBeenCalled();
    });

    it.each([false, true] as const)(
      'keeps the full command draft in recovery when sessionService.get throws on 60s expiry (hasNewerDraft=%s)',
      async (hasNewerDraft) => {
        vi.useFakeTimers();
        const storage = new Map<string, string>();
        const localStorageMock = {
          getItem: (key: string) => storage.get(key) ?? null,
          setItem: (key: string, value: string) => { storage.set(key, value); },
          removeItem: (key: string) => { storage.delete(key); },
        };
        vi.stubGlobal('window', { localStorage: localStorageMock });
        vi.stubGlobal('localStorage', localStorageMock);
        const commands: UnifiedCommand[] = [{ kind: 'desktop', name: 'issue', description: 'fixture' }];
        const richDoc = {
          type: 'doc',
          content: [{
            type: 'paragraph',
            content: [
              { type: 'text', text: '/issue inspect ' },
              { type: 'mention', attrs: { id: '/fixture/repo/src/a.ts', label: 'a.ts', type: 'file' } },
            ],
          }],
        };
        const rehomedFile: AttachedFile = {
          id: 'att-err', name: 'shot.png', path: '/rehomed/shot.png', ext: 'png', size: 128, category: 'image', mimeType: 'image/png',
        };
        const comment = { id: 'c-err', pageUrl: 'https://example.test', selector: '#x', quote: 'q', comment: 'note', createdAt: 1 };
        let composerHasDraft = false;
        let failGet = false;
        const result = await submit({
          message: '/issue inspect @a.ts',
          agentKind: 'pi',
          workingDir: '/fixture/repo',
          slashCatalog: commands,
          worktreeSkills: [],
          useRealPendingStore: true,
          localStorage: localStorageMock,
          files: [rehomedFile],
          copyAttachments: async () => [rehomedFile],
          recoveryDraftDoc: richDoc,
          browserComments: [comment],
          hasTargetDraft: () => composerHasDraft,
          getSessionAfterWorktree: async () => {
            if (failGet) throw new Error('ipc temporarily unavailable');
            return { status: 'active' };
          },
        });
        vi.stubGlobal('window', { localStorage: localStorageMock });
        vi.stubGlobal('localStorage', localStorageMock);
        const sessionId = result.setPending.mock.calls[0][0] as string;
        expect(result.environment.worktreeCreationStore.clear).toHaveBeenCalledWith(sessionId);
        worktreeCreationStore.clear(sessionId);
        failGet = true;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(result.environment.restoreRemoteOptimisticDraft).not.toHaveBeenCalled();

        composerHasDraft = hasNewerDraft;
        const saveComposerDraft = vi.fn();
        const restoreRecoverableHandoff = runInNewContext(sessionExecutable('restoreHandoff'), {
          sessionId,
          worktreeCreationStore,
          handoffRestoredRef: { current: null },
          getComposerDraftPresence: () => composerHasDraft,
          takeRecoverableHandoffPayload: pendingFirstMessage.takeRecoverableHandoffPayload,
          clearComposerVoiceDictation: vi.fn(),
          saveComposerDraft,
          plainTextToTiptapDoc,
          toast: { info: vi.fn() },
          t: (key: string) => key,
        });
        restoreRecoverableHandoff('message');
        if (hasNewerDraft) {
          expect(saveComposerDraft).not.toHaveBeenCalled();
        } else {
          expect(saveComposerDraft).toHaveBeenCalledWith(
            sessionId,
            expect.objectContaining({
              text: richDoc,
              attachments: [rehomedFile],
              browserComments: [comment],
            }),
          );
        }
      },
    );

    it.each(['deleted', 'owner-changed'] as const)(
      'does not run draft restore on 60s expiry when the target session is %s',
      async (reason) => {
        vi.useFakeTimers();
        const commands: UnifiedCommand[] = [{ kind: 'desktop', name: 'goal', description: 'fixture' }];
        const isCurrentOwnerRef = { current: true };
        let sessionStatus: string | null = 'active';
        const result = await submit({
          message: '/goal refactor',
          agentKind: 'pi',
          workingDir: '/fixture/repo',
          slashCatalog: commands,
          worktreeSkills: [],
          useRealPendingStore: true,
          isCurrentOwnerRef,
          getSessionAfterWorktree: async () => (sessionStatus ? { status: sessionStatus } : null),
        });
        expect(result.setPending).toHaveBeenCalledOnce();
        if (reason === 'deleted') sessionStatus = null;
        else isCurrentOwnerRef.current = false;

        await vi.advanceTimersByTimeAsync(60_000);
        expect(result.environment.restoreRemoteOptimisticDraft).not.toHaveBeenCalled();
        if (reason === 'owner-changed') {
          expect(result.environment.takeRecoverableHandoffPayload).not.toHaveBeenCalled();
        }
      },
    );

    it.each(['failed', 'cancelled'] as const)(
      'restores the command draft without executing or duplicating when local worktree prep is %s',
      async (mode) => {
        const message = '/issue inspect failure';
        const commands: UnifiedCommand[] = [{ kind: 'desktop', name: 'issue', description: 'fixture' }];
        const result = await submit({
          message,
          agentKind: 'pi',
          workingDir: '/fixture/repo',
          slashCatalog: commands,
          worktreeSkills: [],
          worktreeResult: mode === 'failed'
            ? { ok: false, error: { kind: 'unknown', message: 'checkout failed' } }
            : undefined,
          sessionStatusAfterWorktree: mode === 'cancelled' ? 'archived' : undefined,
        });
        expect(result.errors).toEqual([]);
        expect(result.sendMessage).not.toHaveBeenCalled();
        expect(result.setPending).not.toHaveBeenCalled();
        expect(result.environment.rememberRecoverableHandoff).not.toHaveBeenCalled();
        expect(result.environment.restoreRemoteOptimisticDraft).toHaveBeenCalledWith(
          'created',
          expect.objectContaining({ text: plainTextToTiptapDoc(message) }),
        );
      },
    );

    it.each(['newer draft', 'newer draft and unreadable task', 'account switch', 'archived task', 'session page restore', 'empty composer'] as const)(
      'keeps the expired command recoverable exactly once: %s',
      async (scenario) => {
        vi.useFakeTimers();
        const storage = new Map<string, string>();
        const localStorageMock = {
          getItem: (key: string) => storage.get(key) ?? null,
          setItem: (key: string, value: string) => { storage.set(key, value); },
          removeItem: (key: string) => { storage.delete(key); },
        };
        const stubStorage = () => {
          vi.stubGlobal('window', { localStorage: localStorageMock });
          vi.stubGlobal('localStorage', localStorageMock);
        };
        stubStorage();
        pendingFirstMessage.setPendingHandoffOwner('owner-a');
        const isCurrentOwnerRef = { current: true };
        let composerHasDraft = false;
        let expiring = false;
        let settleRead!: () => void;
        const read = new Promise<void>((resolve) => { settleRead = resolve; });
        const result = await submit({
          message: '/issue inspect',
          agentKind: 'pi',
          workingDir: '/fixture/repo',
          slashCatalog: [{ kind: 'desktop', name: 'issue', description: 'fixture' }],
          worktreeSkills: [],
          useRealPendingStore: true,
          localStorage: localStorageMock,
          isCurrentOwnerRef,
          hasTargetDraft: () => composerHasDraft,
          getSessionAfterWorktree: async () => {
            if (!expiring) return { status: 'active' };
            await read;
            if (scenario === 'newer draft and unreadable task') throw new Error('ipc temporarily unavailable');
            return { status: scenario === 'archived task' ? 'archived' : 'active' };
          },
        });
        stubStorage();
        const sessionId = result.setPending.mock.calls[0][0] as string;
        worktreeCreationStore.clear(sessionId);
        const saveComposerDraft = vi.fn();
        const restoreOnSessionPage = () => runInNewContext(sessionExecutable('restoreHandoff'), {
          sessionId,
          worktreeCreationStore,
          handoffRestoredRef: { current: null },
          getComposerDraftPresence: () => composerHasDraft,
          takeRecoverableHandoffPayload: pendingFirstMessage.takeRecoverableHandoffPayload,
          clearComposerVoiceDictation: vi.fn(),
          saveComposerDraft,
          plainTextToTiptapDoc,
          toast: { info: vi.fn() },
          t: (key: string) => key,
        })('message');

        expiring = true;
        composerHasDraft = scenario.startsWith('newer draft');
        await vi.advanceTimersByTimeAsync(60_000);
        if (scenario === 'account switch') {
          pendingFirstMessage.setPendingHandoffOwner('owner-b');
          isCurrentOwnerRef.current = false;
        }
        if (scenario === 'session page restore') restoreOnSessionPage();
        settleRead();
        await vi.advanceTimersByTimeAsync(0);

        const refilled = result.environment.restoreRemoteOptimisticDraft.mock.calls.length;
        if (scenario !== 'session page restore') expect(refilled).toBe(scenario === 'empty composer' ? 1 : 0);
        composerHasDraft = false;
        if (scenario === 'account switch') {
          restoreOnSessionPage();
          expect(saveComposerDraft).not.toHaveBeenCalled();
          pendingFirstMessage.setPendingHandoffOwner('owner-a');
        }
        restoreOnSessionPage();
        expect(saveComposerDraft.mock.calls.length + refilled).toBe(1);
      },
    );
  });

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

  it.each(['send', 'goal'] as const)('withdraws the %s title preview when remote creation returns no task', async entry => {
    const result = await submit({ entry, deviceId: 'task-computer', titlePreview: 'hello', remoteCreateEmpty: true });
    const [[previewId]] = result.remoteProjectsStore.setPendingTitlePreview.mock.calls;
    expect(result.remoteProjectsStore.clearPendingTitlePreview).toHaveBeenCalledWith(previewId);
  });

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
  it.each([
    ['missing repository', undefined, { baseRepo: null }, 'ccAgent.draft.worktreeMissingRepo'],
    ['unready branch', undefined, { branchPreferenceReady: false }, 'ccAgent.draft.deviceStillLoading'],
    ['pending sparse profile lookup', 'task-computer', { sparseProfile: undefined }, 'ccAgent.draft.deviceStillLoading'],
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
    ['success', false],
    ['failure', true],
  ] as const)('cancels a Goal whose worktree detection finishes after leaving the page (%s)', async (_case, detectFailure) => {
    const result = await submit({
      entry: 'goal',
      leaveDuringWorktreeDetect: true,
      detectFailure,
      worktree: {
        enabled: true,
        sourceBranch: '',
        baseRepo: null,
        confirmedIneligible: null,
        branchPreferenceReady: false,
        sparseProfile: undefined,
      },
    });
    expect(result.detectCwd).toHaveBeenCalledOnce();
    expect(result.errors).toEqual([]);
    expect(result.toastError).not.toHaveBeenCalled();
    expect(result.createSession).not.toHaveBeenCalled();
    expect(result.ipcCreate).not.toHaveBeenCalled();
    expect(result.createWorktree).not.toHaveBeenCalled();
    expect(result.setGoal).not.toHaveBeenCalled();
    expect(result.setPendingGoal).not.toHaveBeenCalled();
    expect(result.environment.navigate).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
    expect(result.environment.setDraftPermissionMode).not.toHaveBeenCalled();
  });

  it('cancels a Goal that leaves the page during its remaining readiness checks', async () => {
    const result = await submit({
      entry: 'goal',
      leaveDuringPreflight: true,
      worktree: { enabled: false, sourceBranch: 'main' },
    });
    expect(result.checkAndConfirm).toHaveBeenCalledOnce();
    expect(result.errors).toEqual([]);
    expect(result.toastError).not.toHaveBeenCalled();
    expect(result.createSession).not.toHaveBeenCalled();
    expect(result.ipcCreate).not.toHaveBeenCalled();
    expect(result.setGoal).not.toHaveBeenCalled();
    expect(result.setPendingGoal).not.toHaveBeenCalled();
    expect(result.environment.navigate).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
  });

  it.each([
    ['send', undefined, undefined],
    ['send', 'task-computer', undefined],
    ['send', 'task-computer', syntheticPluginEngine],
    ['goal', undefined, undefined],
  ] as const)('awaits unresolved directory detection on %s (%s) and sends normally for a non-git directory', async (entry, deviceId, activePluginEngine) => {
    const workingDir = '/workspace/non-git';
    const detectView: WorktreeDetectView = {
      cwd: workingDir,
      deviceId: deviceId ?? null,
      status: 'loading',
      resolve: vi.fn(async () => ({
        gitInstalled: true,
        isGitRepo: false,
        isInsideWorktree: false,
        supportsRecoveryKeyDiscard: true,
      })),
      retry: vi.fn(),
    };
    const result = await submit({
      entry,
      deviceId,
      activePluginEngine,
      workingDir,
      displayedBranch: null,
      detectView,
      providers: [provider(providerId, ['medium'])],
      worktree: {
        enabled: true,
        sourceBranch: '',
        baseRepo: null,
        confirmedIneligible: null,
        branchPreferenceReady: false,
        sparseProfile: undefined,
      },
    });
    expect(detectView.resolve).toHaveBeenCalledOnce();
    expect(result.toastError).not.toHaveBeenCalled();
    expect(result.errors).toEqual([]);
    if (deviceId) {
      expect(result.invokeRemote).toHaveBeenCalledWith(
        deviceId,
        'maker:create-session',
        [expect.objectContaining({ workingDir })],
      );
      expect(result.invokeRemote.mock.calls.some(([, channel]) => channel === 'worktree:create')).toBe(false);
    } else {
      expect(result.ipcCreate).toHaveBeenCalledOnce();
      expect(result.createWorktree).not.toHaveBeenCalled();
    }
  });
  it.each([
    ['send', undefined, undefined],
    ['send', 'task-computer', syntheticPluginEngine],
    ['goal', undefined, undefined],
  ] as const)('reports detectFailed instead of worktreeMissingRepo when unresolved detection fails on %s (%s)', async (entry, deviceId, activePluginEngine) => {
    const workingDir = '/workspace/unresponsive';
    const detectView: WorktreeDetectView = {
      cwd: workingDir,
      deviceId: deviceId ?? null,
      status: 'failed',
      resolve: vi.fn(async () => null),
      retry: vi.fn(),
    };
    const result = await submit({
      entry,
      deviceId,
      activePluginEngine,
      workingDir,
      detectView,
      worktree: {
        enabled: true,
        sourceBranch: '',
        baseRepo: null,
        confirmedIneligible: null,
        branchPreferenceReady: false,
        sparseProfile: undefined,
      },
    });
    expect(detectView.resolve).toHaveBeenCalledOnce();
    if (entry === 'send') {
      expect(result.toastError).toHaveBeenCalledWith('newChat.worktree.detectFailed');
      expect(result.toastError).not.toHaveBeenCalledWith('ccAgent.draft.worktreeMissingRepo');
    } else {
      expect(String(result.errors[0])).toContain('newChat.worktree.detectFailed');
      expect(String(result.errors[0])).not.toContain('ccAgent.draft.worktreeMissingRepo');
    }
    expect(result.ipcCreate).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
  });
  it.each([
    ['send', 'task-computer', syntheticPluginEngine],
    ['send', undefined, undefined],
  ] as const)('resolves an in-flight git repo probe on %s (%s) and creates the worktree task on first submit', async (entry, deviceId, activePluginEngine) => {
    const workingDir = '/fixture/repo';
    const detectView: WorktreeDetectView = {
      cwd: workingDir,
      deviceId: deviceId ?? null,
      status: 'loading',
      resolve: vi.fn(async () => ({
        gitInstalled: true,
        isGitRepo: true,
        isInsideWorktree: false,
        repoRoot: workingDir,
        currentBranch: 'main',
        supportsRecoveryKeyDiscard: true,
        supportsOnDemand: false,
      })),
      retry: vi.fn(),
    };
    const result = await submit({
      entry,
      deviceId,
      activePluginEngine,
      workingDir,
      detectView,
      worktreeSkills: [],
      worktree: {
        enabled: true,
        sourceBranch: '',
        baseRepo: null,
        confirmedIneligible: null,
        branchPreferenceReady: false,
        sparseProfile: undefined,
      },
    });
    expect(detectView.resolve).toHaveBeenCalledOnce();
    expect(result.toastError).not.toHaveBeenCalled();
    expect(result.errors).toEqual([]);
    if (deviceId) {
      expect(result.invokeRemote).toHaveBeenCalledWith(
        deviceId,
        'worktree:create',
        [expect.objectContaining({ baseRepo: workingDir, sourceBranch: 'refs/remotes/origin/main' })],
      );
    } else {
      expect(result.createWorktree).toHaveBeenCalledWith(
        expect.objectContaining({ baseRepo: workingDir, sourceBranch: 'refs/remotes/origin/main' }),
      );
    }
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

  it.each(['send', 'goal'] as const)('does not create a task while checkout is running (%s)', async entry => {
    const result = await submit({ entry, checkoutBusy: true, worktreeEnabled: false, worktreeSkills: [] });
    expect(result.createSession).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
  });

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
  it.each([
    [undefined, undefined, true],
    ['peer', undefined, true],
    [sharedTaskHostPeer('st-1', 'peer'), undefined, false],
    ['peer', 'host', false],
    [undefined, 'host', false],
  ] as const)('offers Worker execution devices for draft %s / SSH %s: %s', (device, ssh, expected) => {
    expect(runInNewContext(executable('executionDevicesEnabled'), {
      effectiveDeviceLinkDeviceId: device, effectiveRemoteHostId: ssh, isSharedTaskPeer,
    })).toBe(expected);
  });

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
  it.each(['send', 'goal'] as const)('forwards both Worker computers when creating a controlled %s', async entry => {
    const result = await submit({ entry, deviceId: 'host-b', collab: { enabled: true, worker: 'codex', workerConfig: {
      role: 'developer', model: 'remote-only', providerId: 'remote-provider',
      executionDeviceId: 'work-pc', executionWorkingDir: '/worker', agentDeviceId: 'model-pc',
    } } });
    expect(result.errors).toEqual([]);
    const setPending = entry === 'send' ? result.setPending : result.setPendingGoal;
    expect(setPending).toHaveBeenCalledWith('remote-created', expect.objectContaining({
      remoteCollab: expect.objectContaining({
        deviceId: 'host-b',
        options: expect.objectContaining({
          workerAgent: 'codex', model: 'remote-only', providerId: 'remote-provider',
          executionDeviceId: 'work-pc', workingDir: '/worker', agentDeviceId: 'model-pc',
        }),
      }),
    }));
  });

  it.each(['send', 'goal'] as const)('hands off a suggested label and the original role when creating a remote %s', async entry => {
    const suggestWorkerLabels = vi.fn().mockResolvedValue({ 'ui设计师': 'ui-designer' });
    const result = await submit({
      entry, deviceId: 'host-b', suggestWorkerLabels,
      collab: { enabled: true, worker: 'codex', workerConfig: {
        role: 'UI设计师', model: 'remote-only', providerId: 'remote-provider', initialTask: 'private first task',
      } },
    });
    expect(result.errors).toEqual([]);
    expect(suggestWorkerLabels).toHaveBeenCalledExactlyOnceWith(['UI设计师']);
    const setPending = entry === 'send' ? result.setPending : result.setPendingGoal;
    expect(setPending).toHaveBeenCalledWith('remote-created', expect.objectContaining({
      remoteCollab: expect.objectContaining({
        options: expect.objectContaining({ label: 'ui-designer', role: 'UI设计师', delegateTask: 'private first task' }),
      }),
    }));
  });

  it('re-resolves the built-in creator for the final engine before handing off the first message', async () => {
    const result = await submit({
      message: '/cindy:cindy-plugin-creator Make a plugin', agentDeviceId: 'provider-computer',
      providers: [provider(providerId, ['medium'])],
      slashCommandRanges: [{ start: 0, end: '/cindy:cindy-plugin-creator'.length }],
      builtInSkillIntent: { name: 'cindy-plugin-creator', commandName: 'cindy:cindy-plugin-creator' },
      skills: [{ kind: 'agent-skill', source: 'skill', name: 'cindy-plugin-creator', builtIn: true, runtimeCommandName: 'skill:cindy-plugin-creator' }],
    });
    expect(result.errors).toEqual([]);
    expect(result.listAgentSkills).toHaveBeenCalledExactlyOnceWith('pi', {
      forceReload: true,
      paletteRefreshId: expect.any(String),
    });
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
    expect(result.environment.getComposerDraft(result.environment.NEW_MAKER_DRAFT_KEY)?.builtInSkillIntent).toBeDefined();
  });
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
  it('uses the recommended effort for an untouched Claude API draft through the first send', async () => {
    const id = 'custom:claude-api';
    const model = 'claude-sonnet-5-5';
    const source = provider(id, ['low', 'medium', 'high']);
    source.agents = ['claude-code'];
    source.models = {
      'claude-code': [{ ...source.models.pi![0], id: model, defaultEffort: 'high' }],
    };
    const result = await submit({
      agentKind: 'claude-code', providers: [source], providerId: id, model, untouchedDraft: true,
    });
    expect(result.errors).toEqual([]);
    expect(result.createSession.mock.calls[0][0]).toMatchObject({ model, providerId: id, effort: 'high' });
    expect(result.sendMessage.mock.calls[0][3]).toBe('high');
  });
  it('keeps the recommended effort when toggling fast mode on an untouched local draft without baking a model preset', () => {
    const id = 'custom:claude-api';
    const model = 'claude-sonnet-5-5';
    const source = provider(id, ['low', 'medium', 'high']);
    source.agents = ['claude-code'];
    source.models = {
      'claude-code': [{ ...source.models.pi![0], id: model, defaultEffort: 'high', supportsFastMode: true }],
    };
    const runFastToggle = (presetEffort?: Effort) => {
      draftStore.__resetForTest();
      draftStore.patchDraft({
        vendor: 'cc',
        defaultTupleCustomized: false,
        defaultTupleSelectionCustomized: false,
        modelChosenByVendor: {},
        lastByVendor: {
          ...draftStore.getDraft().lastByVendor,
          cc: { ...draftStore.getDraft().lastByVendor.cc, model, providerId: id, effort: 'medium' },
        },
      });
      const currentEffort = () => {
        const savedDraft = draftStore.getDraft();
        const chatPrefs = savedDraft.lastByVendor.cc;
        return runInNewContext(executable('localDraftEffort'), {
          ...draftEffort,
          getModel,
          getProviderModelEffort: () => presetEffort,
          providers: [source],
          capabilityAgentKind: 'claude-code',
          calibratedDraftModel: model,
          effectiveSourceId: id,
          effectiveRemoteHostId: null,
          sshCodexDraftHostId: null,
          sshDraftSelection: null,
          usesDeviceCatalog: false,
          localAlternate: null,
          activeRestoredWorkdir: null,
          draftModelChosenByUser: false,
          savedDraft,
          chatPrefs,
        })();
      };
      const before = currentEffort();
      const savedDraft = draftStore.getDraft();
      runInNewContext(executable('handleFastModeChange'), {
        sshCodexDraftHostId: null,
        usesDeviceCatalog: false,
        supportsFastMode: true,
        localAlternate: null,
        activeRestoredWorkdir: null,
        activePluginEngine: null,
        activePluginModel: null,
        activeModelGroup: null,
        effectiveRemoteHostId: null,
        effectiveSourceId: id,
        capabilityAgentKind: 'claude-code',
        calibratedDraftModel: model,
        chatInitialProviderId: id,
        selectedFavoriteUid: null,
        draftInitialEffort: before,
        localDraftEffort: before,
        draft: savedDraft,
        savedDraft,
        chatPrefs: savedDraft.lastByVendor.cc,
        draftModelChosenByUser: false,
        getProviderModelEffort: () => presetEffort,
        markDefaultTupleCustomized: draftStore.markDefaultTupleCustomized,
        patchVendorPrefs: draftStore.patchVendorPrefs,
        switchVendor: draftStore.switchVendor,
        setProviderModelFast: vi.fn(),
        setFastModeForModel: draftStore.setFastModeForModel,
        rememberLocalWorkdirModelChoice: vi.fn(),
        buildBuiltinWorkdirModelChoice: vi.fn((value) => value),
      })(true);
      return { before, after: currentEffort(), draft: draftStore.getDraft() };
    };
    try {
      const recommended = runFastToggle(undefined);
      expect(recommended.before).toBe('high');
      expect(recommended.after).toBe('high');
      expect(recommended.draft).toMatchObject({
        defaultTupleCustomized: true,
        defaultTupleSelectionCustomized: false,
        fastModeByModel: { [model]: true },
      });
      expect(recommended.draft.modelChosenByVendor.cc).not.toBe(true);
      expect(recommended.draft.lastByVendor.cc.effort).toBe('high');

      const withPreset = runFastToggle('low');
      expect(withPreset.before).toBe('low');
      expect(withPreset.after).toBe('low');
      expect(withPreset.draft.lastByVendor.cc.effort).toBe('medium');
    } finally {
      draftStore.__resetForTest();
    }
  });
  it.each([
    { localAlternate: 'effort-only', expected: 'medium' },
    { localAlternate: false, expected: 'max' },
  ] as const)('uses $expected for creation and first send when localAlternate=$localAlternate', async ({ localAlternate, expected }) => {
    const result = await submit({
      localAlternate, effort: 'medium', presetEffort: 'max',
      providers: [provider(providerId, ['medium', 'max'])],
    });
    expect(result.errors).toEqual([]);
    expect(result.createSession.mock.calls[0][0]).toMatchObject({ providerId, effort: expected });
    expect(result.sendMessage.mock.calls[0][3]).toBe(expected);
  });
  it('still rejects an explicitly invalid effort on a model with supported levels', async () => {
    const result = await submit({ providers: [provider(providerId, ['high'])], submittedEffort: 'medium' });
    expect(String(result.errors[0])).toContain('not supported');
    expect(result.sendMessage).not.toHaveBeenCalled();
  });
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
  it.each(['send', 'goal'] as const)('creates %s on the share selected by the plugin', async (entry) => {
    const result = await submit({ entry, pluginRoute: async () => ({
      outcome: 'routed', pluginName: 'Router', modelName: modelId, reason: 'fixture',
      route: { agentKind: 'pi', model: modelId, providerId, agentDeviceId: 'share:fixture' },
    }) });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate.mock.calls[0][0]).toMatchObject({ agentDeviceId: 'share:fixture', providerId });
  });
  it.each(['send', 'goal'] as const)('reports an unconfirmed route without repeating or recording the %s', async entry => {
    for (const deviceId of [undefined, 'host']) {
      const result = await submit({
        entry, deviceId, bindingConfirmed: false, providers: [provider(providerId, ['medium'])],
        modelGroupRoute: {
          outcome: 'routed', groupName: 'Fixture', modelName: modelId, sourceName: 'Local',
          route: { agentKind: 'pi', model: modelId, providerId }, why: 'order', quota: null, trace: [], decisionId: 'decision',
        },
      });
      expect(result.errors).toEqual([]);
      expect(result.toastWarning).toHaveBeenCalledWith('modelGroups.picker.bindingUnconfirmed');
      expect(result.environment.commitModelGroupDecision).not.toHaveBeenCalled();
      expect(result.environment.commitDeviceModelGroupDecision).not.toHaveBeenCalled();
      expect(result.environment.writeDeviceModelGroupRouteNote).not.toHaveBeenCalled();
      if (!deviceId) expect(entry === 'send' ? result.sendMessage : result.setGoal).toHaveBeenCalledOnce();
      else expect(result.invokeRemote.mock.calls.filter(([, channel]) => channel === 'maker:create-session')).toHaveLength(1);
    }
  });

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

  it.each(['send', 'goal'] as const)('passes a route draft\'s own effort to routing and the binding (%s)', async (entry) => {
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
    expect(result.environment.bindModelGroupSession).toHaveBeenCalledWith(expect.any(String), { type: 'route', id: 'src:1' }, modelGroupRoute.route);
  });

  it.each(['send', 'goal'] as const)(
    'keeps %s pinned to computer A after reload when set_app_default_model overrides a route preferring computer B',
    async (entry) => {
      const storage = new Map<string, string>();
      vi.stubGlobal('window', { localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      } });
      const owner = await import('@/contexts/dataOwnerGeneration');
      const ownerScope = { dataOwnerId: 'pin-owner', ownerGeneration: 31 };
      owner.setDataOwnerGeneration(ownerScope.dataOwnerId, ownerScope.ownerGeneration);
      draftStore.__resetForTest();
      try {
        draftStore.setNewMakerDraftOwner(ownerScope.dataOwnerId);
        draftStore.patchDraft({
          modelGroup: { type: 'route', id: 'src:multi-pc' },
          sourcePinned: false,
        });
        expect(draftStore.getDraft().sourcePinned).toBe(false);

        expect(draftStore.applyAppDefaultModelSelection({
          requestId: `pin-a-${entry}`,
          expectedRoute: draftStore.readAppDefaultModelRoute(draftStore.getDraft()),
          expectedOverlay: { modelGroupId: 'src:multi-pc', pluginModel: null },
          route: {
            harness: 'pi',
            model: modelId,
            providerId,
            effort: 'medium',
            fastMode: false,
            agentDeviceId: 'computer-a',
          },
          deviceName: 'Computer A',
          ownerStamp: ownerScope,
          expiresAt: Date.now() + 5000,
        })).toBe(true);

        draftStore.__reloadForTest();
        draftStore.setNewMakerDraftOwner(ownerScope.dataOwnerId);
        const reloaded = draftStore.getDraft();
        expect(draftStore.isDraftSourcePinned(reloaded)).toBe(true);
        expect(reloaded.sourcePinned).toBe(false);
        expect(reloaded.modelGroup).toBeNull();
        expect(reloaded.agentDeviceId).toBe('computer-a');

        const sourceRoutes: ModelGroupsConfig = { routes: [{
          id: 'src:multi-pc', name: modelId, strategy: 'order', parent: { id: 'merged', name: 'Merged' },
          candidates: [
            { agentKind: 'pi', providerId, model: modelId, agentDeviceId: 'computer-b' },
            { agentKind: 'pi', providerId, model: modelId, agentDeviceId: 'computer-a' },
          ],
        }] };
        const routePrefersB: ModelGroupResolveResult = {
          outcome: 'routed', groupName: 'Merged', modelName: modelId, sourceName: 'Computer B',
          route: { agentKind: 'pi', model: modelId, providerId, agentDeviceId: 'computer-b' },
          why: 'order', quota: null, trace: [], decisionId: 'prefer-b',
        };
        const result = await submit({
          entry,
          sourceRoutes,
          modelGroupRoute: routePrefersB,
          sourcePinnedDraft: reloaded,
          agentDeviceId: reloaded.agentDeviceId ?? undefined,
          providerId: reloaded.remoteModelChoice?.providerId ?? providerId,
          model: reloaded.remoteModelChoice?.model ?? modelId,
          backendProviders: [provider(providerId, ['medium'])],
        });
        expect(result.errors).toEqual([]);
        expect(result.environment.resolveDraftModelGroup).not.toHaveBeenCalled();
        expect(result.environment.bindModelGroupSession).not.toHaveBeenCalled();
        expect(result.ipcCreate.mock.calls[0][0]).toMatchObject({
          agentKind: 'pi',
          model: modelId,
          providerId,
          agentDeviceId: 'computer-a',
        });
      } finally {
        draftStore.__resetForTest();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    { entry: 'send' as const, remoteKind: 'remote-builtin' as const, localInitiallyPinned: false },
    { entry: 'goal' as const, remoteKind: 'remote-builtin' as const, localInitiallyPinned: false },
    { entry: 'send' as const, remoteKind: 'remote-acp' as const, localInitiallyPinned: false },
    { entry: 'goal' as const, remoteKind: 'remote-acp' as const, localInitiallyPinned: false },
    { entry: 'send' as const, remoteKind: 'remote-builtin' as const, localInitiallyPinned: true },
    { entry: 'goal' as const, remoteKind: 'remote-acp' as const, localInitiallyPinned: true },
  ])(
    'restores local implicit routing ($entry / $remoteKind / localPinned=$localInitiallyPinned) after removing remote target',
    async ({ entry, remoteKind, localInitiallyPinned }) => {
      const storage = new Map<string, string>();
      vi.stubGlobal('window', { localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      } });
      const owner = await import('@/contexts/dataOwnerGeneration');
      const ownerScope = { dataOwnerId: 'restore-pin-owner', ownerGeneration: 33 };
      owner.setDataOwnerGeneration(ownerScope.dataOwnerId, ownerScope.ownerGeneration);
      draftStore.__resetForTest();
      try {
        draftStore.setNewMakerDraftOwner(ownerScope.dataOwnerId);
        draftStore.patchVendorPrefs('codex', { model: modelId, providerId });
        draftStore.switchVendor('codex');
        draftStore.patchDraft({ sourcePinned: localInitiallyPinned });

        const remoteRoute = remoteKind === 'remote-builtin'
          ? { harness: 'claude' as const, model: 'claude-sonnet-5', providerId: 'remote-src', effort: 'high', fastMode: false, agentDeviceId: 'computer-a' }
          : { harness: 'acp' as const, model: 'acp-model-1', providerId: 'acp-plugin:demo:engine', effort: '', fastMode: false, agentDeviceId: 'computer-a' };
        expect(draftStore.applyAppDefaultModelSelection({
          requestId: `pin-${entry}-${remoteKind}-${String(localInitiallyPinned)}`,
          expectedRoute: draftStore.readAppDefaultModelRoute(draftStore.getDraft()),
          route: remoteRoute,
          ...(remoteKind === 'remote-builtin' ? { deviceName: 'Computer A' } : {}),
          ownerStamp: ownerScope,
          expiresAt: Date.now() + 5000,
        })).toBe(true);

        draftStore.__reloadForTest();
        draftStore.setNewMakerDraftOwner(ownerScope.dataOwnerId);
        if (remoteKind === 'remote-builtin') {
          expect(draftStore.clearUnavailableRemoteAgentDevice('computer-a')).toBe(true);
        } else {
          expect(draftStore.clearUnavailableRemotePluginEngine({
            deviceId: 'computer-a',
            providerId: 'acp-plugin:demo:engine',
            modelId: 'acp-model-1',
          })).toBe(true);
        }
        const restored = draftStore.getDraft();
        expect(restored.vendor).toBe('codex');
        expect(draftStore.isDraftSourcePinned(restored)).toBe(localInitiallyPinned);

        const sourceRoutes: ModelGroupsConfig = { routes: [{
          id: 'src:local-codex', name: modelId, strategy: 'order', parent: { id: 'merged-local', name: 'Merged Local' },
          candidates: [
            { agentKind: 'codex', providerId: 'local-b', model: modelId },
            { agentKind: 'codex', providerId, model: modelId },
          ],
        }] };
        const routePrefersLocalB: ModelGroupResolveResult = {
          outcome: 'routed', groupName: 'Merged Local', modelName: modelId, sourceName: 'Local B',
          route: { agentKind: 'codex', model: modelId, providerId: 'local-b' },
          why: 'order', quota: null, trace: [], decisionId: 'prefer-local-b',
        };
        const makeCodexProvider = (id: string) => {
          const item = provider(id, ['medium']);
          item.agents = ['codex'];
          item.models = { ...item.models, codex: item.models.pi };
          return item;
        };
        const codexProviders = [makeCodexProvider(providerId), makeCodexProvider('local-b')];
        const result = await submit({
          entry,
          agentKind: 'codex',
          sourceRoutes,
          modelGroupRoute: routePrefersLocalB,
          sourcePinnedDraft: restored,
          providerId,
          model: modelId,
          providers: codexProviders,
          backendProviders: codexProviders,
        });
        expect(result.errors).toEqual([]);
        if (localInitiallyPinned) {
          expect(result.environment.resolveDraftModelGroup).not.toHaveBeenCalled();
          expect(result.ipcCreate.mock.calls[0][0]).toMatchObject({ agentKind: 'codex', providerId, model: modelId });
        } else {
          expect(result.environment.resolveDraftModelGroup).toHaveBeenCalledWith({ type: 'route', id: 'src:local-codex' }, expect.anything());
          expect(result.ipcCreate.mock.calls[0][0]).toMatchObject({ agentKind: 'codex', providerId: 'local-b', model: modelId });
        }
      } finally {
        draftStore.__resetForTest();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(['send', 'goal'] as const)(
    'keeps upgraded legacy main-format pinned remote A on %s instead of implicitly routing to B',
    async (entry) => {
      const storage = new Map<string, string>();
      vi.stubGlobal('window', { localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      } });
      const ownerId = 'legacy-upgrade-owner';
      storage.set(`${draftStore.__STORAGE_KEY}:${ownerId}`, JSON.stringify({
        vendor: 'pi',
        sourcePinned: true,
        remoteModelChoice: {
          deviceId: 'computer-a',
          deviceName: 'Computer A',
          vendor: 'pi',
          model: modelId,
          providerId,
          effort: 'medium',
          fastMode: false,
        },
      }));
      draftStore.__resetForTest();
      try {
        draftStore.setNewMakerDraftOwner(ownerId);
        const reloaded = draftStore.getDraft();
        expect(reloaded.agentDeviceId).toBe('computer-a');
        expect(draftStore.isDraftSourcePinned(reloaded)).toBe(true);

        const sourceRoutes: ModelGroupsConfig = { routes: [{
          id: 'src:multi-pc-legacy', name: modelId, strategy: 'order', parent: { id: 'merged', name: 'Merged' },
          candidates: [
            { agentKind: 'pi', providerId, model: modelId, agentDeviceId: 'computer-b' },
            { agentKind: 'pi', providerId, model: modelId, agentDeviceId: 'computer-a' },
          ],
        }] };
        const routePrefersB: ModelGroupResolveResult = {
          outcome: 'routed', groupName: 'Merged', modelName: modelId, sourceName: 'Computer B',
          route: { agentKind: 'pi', model: modelId, providerId, agentDeviceId: 'computer-b' },
          why: 'order', quota: null, trace: [], decisionId: 'prefer-b',
        };
        const result = await submit({
          entry,
          sourceRoutes,
          modelGroupRoute: routePrefersB,
          sourcePinnedDraft: reloaded,
          agentDeviceId: reloaded.agentDeviceId ?? undefined,
          providerId,
          model: modelId,
          backendProviders: [provider(providerId, ['medium'])],
        });
        expect(result.errors).toEqual([]);
        expect(result.environment.resolveDraftModelGroup).not.toHaveBeenCalled();
        expect(result.ipcCreate.mock.calls[0][0]).toMatchObject({
          agentKind: 'pi', model: modelId, providerId, agentDeviceId: 'computer-a',
        });
      } finally {
        draftStore.__resetForTest();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    { entry: 'send' as const, localInitiallyPinned: false },
    { entry: 'goal' as const, localInitiallyPinned: false },
    { entry: 'send' as const, localInitiallyPinned: true },
    { entry: 'goal' as const, localInitiallyPinned: true },
  ])(
    'isolates controlled computer B pinning from local Codex default ($entry / localPinned=$localInitiallyPinned) through removing stashed remote A',
    async ({ entry, localInitiallyPinned }) => {
      const storage = new Map<string, string>();
      const stubDraftStorage = () => {
        vi.stubGlobal('window', { localStorage: {
          getItem: (key: string) => storage.get(key) ?? null,
          setItem: (key: string, value: string) => storage.set(key, value),
          removeItem: (key: string) => storage.delete(key),
        } });
      };
      stubDraftStorage();
      const ownerId = `controlled-b-pin-owner-${entry}-${String(localInitiallyPinned)}`;
      draftStore.__resetForTest();
      try {
        draftStore.setNewMakerDraftOwner(ownerId);
        draftStore.patchVendorPrefs('codex', { model: modelId, providerId });
        draftStore.switchVendor('codex');
        draftStore.patchDraft({ sourcePinned: localInitiallyPinned });
        draftStore.patchDraft({
          agentDeviceId: 'computer-a',
          agentDeviceName: 'Computer A',
          remoteModelChoice: {
            deviceId: 'computer-a',
            deviceName: 'Computer A',
            vendor: 'pi',
            model: modelId,
            providerId,
            effort: 'medium',
            fastMode: false,
            sourcePinned: false,
          },
        });
        expect(draftStore.isDraftSourcePinned(draftStore.getDraft())).toBe(false);
        expect(draftStore.getDraft().sourcePinned).toBe(localInitiallyPinned);

        draftStore.patchDraft({
          deviceLinkDeviceId: 'computer-b',
          deviceLinkDeviceName: 'Computer B',
          workingDir: null,
          remoteHostId: null,
        });
        expect(draftStore.getDraft().deviceLinkDeviceId).toBe('computer-b');
        expect(draftStore.getDraft().agentDeviceId).toBeNull();
        expect(draftStore.getDraft().remoteModelChoice?.deviceId).toBe('computer-a');

        const pinOnB = !localInitiallyPinned;
        if (pinOnB) {
          draftStore.patchDraft({ pluginModel: null, modelGroup: null, pluginEngine: null, sourcePinned: true });
        } else {
          draftStore.patchDraft({ modelGroup: null, sourcePinned: false });
        }
        const draftOnB = draftStore.getDraft();
        expect(draftStore.isDraftSourcePinned(draftOnB)).toBe(pinOnB);
        expect(draftOnB.sourcePinned).toBe(localInitiallyPinned);
        expect(draftOnB.remoteModelChoice).toMatchObject({ deviceId: 'computer-a', sourcePinned: false });

        const sourceRoutesOnB: ModelGroupsConfig = { routes: [{
          id: 'src:b-route', name: modelId, strategy: 'order', parent: { id: 'merged-b', name: 'Merged B' },
          candidates: [
            { agentKind: 'pi', providerId: 'other-on-b', model: modelId },
            { agentKind: 'pi', providerId, model: modelId },
          ],
        }] };
        const routePrefersOtherOnB: ModelGroupResolveResult = {
          outcome: 'routed', groupName: 'Merged B', modelName: modelId, sourceName: 'Other on B',
          route: { agentKind: 'pi', model: modelId, providerId: 'other-on-b' },
          why: 'order', quota: null, trace: [], decisionId: 'prefer-other-b',
        };
        const resultOnB = await submit({
          entry,
          deviceId: 'computer-b',
          sourceRoutes: sourceRoutesOnB,
          modelGroupRoute: routePrefersOtherOnB,
          sourcePinnedDraft: draftOnB,
          providerId,
          model: modelId,
          providers: [provider(providerId, ['medium']), provider('other-on-b', ['medium'])],
        });
        expect(resultOnB.errors).toEqual([]);
        const createdOnB = resultOnB.invokeRemote.mock.calls.find((call) => call[1] === 'maker:create-session');
        expect(createdOnB?.[0]).toBe('computer-b');
        if (pinOnB) {
          expect(resultOnB.environment.resolveDraftModelGroup).not.toHaveBeenCalled();
          expect(createdOnB?.[2]?.[0]).toMatchObject({ agentKind: 'pi', providerId, model: modelId });
        } else {
          expect(resultOnB.environment.resolveDraftModelGroup).toHaveBeenCalledWith({ type: 'route', id: 'src:b-route' }, expect.anything());
          expect(createdOnB?.[2]?.[0]).toMatchObject({ agentKind: 'pi', providerId: 'other-on-b', model: modelId });
        }

        stubDraftStorage();
        draftStore.patchDraft({ deviceLinkDeviceId: null, deviceLinkDeviceName: null, workingDir: null });
        expect(draftStore.getDraft().agentDeviceId).toBe('computer-a');
        expect(draftStore.isDraftSourcePinned(draftStore.getDraft())).toBe(false);

        draftStore.__reloadForTest();
        draftStore.setNewMakerDraftOwner(ownerId);
        expect(draftStore.clearUnavailableRemoteAgentDevice('computer-a')).toBe(true);
        const restoredLocal = draftStore.getDraft();
        expect(restoredLocal.vendor).toBe('codex');
        expect(restoredLocal.sourcePinned).toBe(localInitiallyPinned);
        expect(draftStore.isDraftSourcePinned(restoredLocal)).toBe(localInitiallyPinned);

        const makeCodexProvider = (id: string) => {
          const item = provider(id, ['medium']);
          item.agents = ['codex'];
          item.models = { ...item.models, codex: item.models.pi };
          return item;
        };
        const localCodexProviders = [makeCodexProvider(providerId), makeCodexProvider('local-b')];
        const sourceRoutesLocal: ModelGroupsConfig = { routes: [{
          id: 'src:local-codex-after-b', name: modelId, strategy: 'order', parent: { id: 'merged-local', name: 'Merged Local' },
          candidates: [
            { agentKind: 'codex', providerId: 'local-b', model: modelId },
            { agentKind: 'codex', providerId, model: modelId },
          ],
        }] };
        const routePrefersLocalB: ModelGroupResolveResult = {
          outcome: 'routed', groupName: 'Merged Local', modelName: modelId, sourceName: 'Local B',
          route: { agentKind: 'codex', model: modelId, providerId: 'local-b' },
          why: 'order', quota: null, trace: [], decisionId: 'prefer-local-b',
        };
        const resultOnLocal = await submit({
          entry,
          agentKind: 'codex',
          sourceRoutes: sourceRoutesLocal,
          modelGroupRoute: routePrefersLocalB,
          sourcePinnedDraft: restoredLocal,
          providerId,
          model: modelId,
          providers: localCodexProviders,
          backendProviders: localCodexProviders,
        });
        expect(resultOnLocal.errors).toEqual([]);
        if (localInitiallyPinned) {
          expect(resultOnLocal.environment.resolveDraftModelGroup).not.toHaveBeenCalled();
          expect(resultOnLocal.ipcCreate.mock.calls[0][0]).toMatchObject({ agentKind: 'codex', providerId, model: modelId });
        } else {
          expect(resultOnLocal.environment.resolveDraftModelGroup).toHaveBeenCalledWith({ type: 'route', id: 'src:local-codex-after-b' }, expect.anything());
          expect(resultOnLocal.ipcCreate.mock.calls[0][0]).toMatchObject({ agentKind: 'codex', providerId: 'local-b', model: modelId });
        }
      } finally {
        draftStore.__resetForTest();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(['send', 'goal'] as const)(
    'pins a manually selected local provider from the model panel after switching off pinned remote A on %s',
    async (entry) => {
      const storage = new Map<string, string>();
      const stubDraftStorage = () => {
        vi.stubGlobal('window', { localStorage: {
          getItem: (key: string) => storage.get(key) ?? null,
          setItem: (key: string, value: string) => storage.set(key, value),
          removeItem: (key: string) => storage.delete(key),
        } });
      };
      stubDraftStorage();
      const owner = await import('@/contexts/dataOwnerGeneration');
      const ownerScope = { dataOwnerId: `panel-local-after-remote-${entry}`, ownerGeneration: 41 };
      owner.setDataOwnerGeneration(ownerScope.dataOwnerId, ownerScope.ownerGeneration);
      draftStore.__resetForTest();
      try {
        draftStore.setNewMakerDraftOwner(ownerScope.dataOwnerId);
        draftStore.patchVendorPrefs('codex', { model: modelId, providerId });
        draftStore.switchVendor('codex');
        draftStore.patchDraft({ sourcePinned: false });
        expect(draftStore.applyAppDefaultModelSelection({
          requestId: `pin-a-before-local-${entry}`,
          expectedRoute: draftStore.readAppDefaultModelRoute(draftStore.getDraft()),
          route: {
            harness: 'claude',
            model: 'claude-sonnet-5',
            providerId: 'remote-claude',
            effort: 'high',
            fastMode: false,
            agentDeviceId: 'computer-a',
          },
          deviceName: 'Computer A',
          ownerStamp: ownerScope,
          expiresAt: Date.now() + 5000,
        })).toBe(true);
        expect(draftStore.isDraftSourcePinned(draftStore.getDraft())).toBe(true);
        expect(draftStore.getDraft().sourcePinned).toBe(false);

        const selectFromPanel = runInNewContext(executable('handleUnifiedDraftSelect'), {
          ...draftStore,
          normalizeDbAgentKind,
          dbToMakerAgentKind,
          isDeviceLinkDraft: false,
          usesDeviceCatalog: true,
          effectiveRemoteHostId: null,
          effectiveAgentDeviceId: 'computer-a',
          effectiveDeviceLinkDeviceId: null,
          controlledModelRoute: { catalogHostDeviceId: undefined },
          catalogDeviceId: 'computer-a',
          localAlternate: null,
          localModelIssue: null,
          setAlternateModel: vi.fn(),
          forgetRemoteAlternateDraftModel: vi.fn(),
          setRemoteDraftPluginEngine: vi.fn(),
          setDraftFavoriteAnchor: vi.fn(),
          setDlSel: vi.fn(), editDlSelection: vi.fn(),
          dlSeedKeyRef: { current: null },
          dlSeedCapabilitiesRef: { current: null },
          dlRuntimeTouchedRef: { current: false },
          dlExplicitChoiceRef: { current: false },
          modelCatalogKey,
          seedSwitchedCatalog: vi.fn(),
          pushActiveDraftPref: vi.fn(),
          clearPendingLocalWorkdirModelRestore: vi.fn(),
          rememberLocalWorkdirModelChoice: vi.fn(),
          buildBuiltinWorkdirModelChoice: workdirModelMemory.buildBuiltinWorkdirModelChoice,
        }) as (selection: {
          vendor: 'codex';
          modelId: string;
          providerId: string;
          effort: Effort;
          fast: boolean;
          favoriteUid: string | null;
          agentDevice: null;
        }) => void;
        selectFromPanel({
          vendor: 'codex',
          modelId,
          providerId,
          effort: 'medium',
          fast: false,
          favoriteUid: 'fav-local-codex',
          agentDevice: null,
        });

        draftStore.__reloadForTest();
        draftStore.setNewMakerDraftOwner(ownerScope.dataOwnerId);
        const reloaded = draftStore.getDraft();
        expect(reloaded.agentDeviceId).toBeNull();
        expect(reloaded.remoteModelChoice).toBeUndefined();
        expect(reloaded.vendor).toBe('codex');
        expect(reloaded.sourcePinned).toBe(true);
        expect(draftStore.isDraftSourcePinned(reloaded)).toBe(true);

        const makeCodexProvider = (id: string) => {
          const item = provider(id, ['medium']);
          item.agents = ['codex'];
          item.models = { ...item.models, codex: item.models.pi };
          return item;
        };
        const codexProviders = [makeCodexProvider(providerId), makeCodexProvider('local-b')];
        const sourceRoutes: ModelGroupsConfig = { routes: [{
          id: 'src:local-codex-panel', name: modelId, strategy: 'order', parent: { id: 'merged-local', name: 'Merged Local' },
          candidates: [
            { agentKind: 'codex', providerId: 'local-b', model: modelId },
            { agentKind: 'codex', providerId, model: modelId },
          ],
        }] };
        const routePrefersLocalB: ModelGroupResolveResult = {
          outcome: 'routed', groupName: 'Merged Local', modelName: modelId, sourceName: 'Local B',
          route: { agentKind: 'codex', model: modelId, providerId: 'local-b' },
          why: 'order', quota: null, trace: [], decisionId: 'prefer-local-b',
        };
        const result = await submit({
          entry,
          agentKind: 'codex',
          sourceRoutes,
          modelGroupRoute: routePrefersLocalB,
          sourcePinnedDraft: reloaded,
          providerId,
          model: modelId,
          providers: codexProviders,
          backendProviders: codexProviders,
        });
        expect(result.errors).toEqual([]);
        expect(result.environment.resolveDraftModelGroup).not.toHaveBeenCalled();
        expect(result.ipcCreate.mock.calls[0][0]).toMatchObject({
          agentKind: 'codex', providerId, model: modelId,
        });
      } finally {
        draftStore.__resetForTest();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(['send', 'goal'] as const)(
    'clears another window’s merged route and pins the local provider selected from Window 1 on %s',
    async (entry) => {
      const storage = new Map<string, string>();
      const stubDraftStorage = () => {
        vi.stubGlobal('window', { localStorage: {
          getItem: (key: string) => storage.get(key) ?? null,
          setItem: (key: string, value: string) => storage.set(key, value),
          removeItem: (key: string) => storage.delete(key),
        } });
      };
      stubDraftStorage();
      const ownerId = `two-window-panel-pin-${entry}`;
      draftStore.__resetForTest();
      try {
        draftStore.setNewMakerDraftOwner(ownerId);
        draftStore.patchVendorPrefs('codex', { model: modelId, providerId });
        draftStore.switchVendor('codex');
        draftStore.patchDraft({ sourcePinned: true });
        draftStore.patchDraft({
          agentDeviceId: 'computer-a',
          agentDeviceName: 'Computer A',
          remoteModelChoice: {
            deviceId: 'computer-a',
            deviceName: 'Computer A',
            vendor: 'cc',
            model: 'claude-sonnet-5',
            providerId: 'remote-claude',
            effort: 'high',
            fastMode: false,
            sourcePinned: true,
          },
        });
        expect(draftStore.getDraft().sourcePinned).toBe(true);
        expect(draftStore.getDraft().modelGroup).toBeNull();

        const storageKey = `${draftStore.__STORAGE_KEY}:${ownerId}`;
        const window2Snapshot = JSON.parse(storage.get(storageKey)!);
        delete window2Snapshot.remoteModelChoice;
        window2Snapshot.agentDeviceId = null;
        window2Snapshot.agentDeviceName = null;
        window2Snapshot.vendor = 'codex';
        window2Snapshot.modelGroup = { type: 'route', id: 'src:local-codex-win2' };
        window2Snapshot.sourcePinned = false;
        storage.set(storageKey, JSON.stringify(window2Snapshot));

        expect(draftStore.getDraft().modelGroup).toBeNull();
        expect(draftStore.getDraft().sourcePinned).toBe(true);
        const selectFromWindow1 = runInNewContext(executable('handleUnifiedDraftSelect'), {
          ...draftStore,
          normalizeDbAgentKind,
          dbToMakerAgentKind,
          isDeviceLinkDraft: false,
          usesDeviceCatalog: true,
          effectiveRemoteHostId: null,
          effectiveAgentDeviceId: 'computer-a',
          effectiveDeviceLinkDeviceId: null,
          controlledModelRoute: { catalogHostDeviceId: undefined },
          catalogDeviceId: 'computer-a',
          localAlternate: null,
          localModelIssue: null,
          setAlternateModel: vi.fn(),
          forgetRemoteAlternateDraftModel: vi.fn(),
          setRemoteDraftPluginEngine: vi.fn(),
          setDraftFavoriteAnchor: vi.fn(),
          setDlSel: vi.fn(), editDlSelection: vi.fn(),
          dlSeedKeyRef: { current: null },
          dlSeedCapabilitiesRef: { current: null },
          dlRuntimeTouchedRef: { current: false },
          dlExplicitChoiceRef: { current: false },
          modelCatalogKey,
          seedSwitchedCatalog: vi.fn(),
          pushActiveDraftPref: vi.fn(),
          clearPendingLocalWorkdirModelRestore: vi.fn(),
          rememberLocalWorkdirModelChoice: vi.fn(),
          buildBuiltinWorkdirModelChoice: workdirModelMemory.buildBuiltinWorkdirModelChoice,
        }) as (selection: {
          vendor: 'codex';
          modelId: string;
          providerId: string;
          effort: Effort;
          fast: boolean;
          favoriteUid: string | null;
          agentDevice: null;
        }) => void;
        selectFromWindow1({
          vendor: 'codex',
          modelId,
          providerId,
          effort: 'medium',
          fast: false,
          favoriteUid: 'fav-local-codex',
          agentDevice: null,
        });

        draftStore.__reloadForTest();
        draftStore.setNewMakerDraftOwner(ownerId);
        const reloaded = draftStore.getDraft();
        expect(reloaded.modelGroup).toBeNull();
        expect(reloaded.remoteModelChoice).toBeUndefined();
        expect(reloaded.agentDeviceId).toBeNull();
        expect(reloaded.vendor).toBe('codex');
        expect(reloaded.sourcePinned).toBe(true);
        expect(draftStore.isDraftSourcePinned(reloaded)).toBe(true);

        const makeCodexProvider = (id: string) => {
          const item = provider(id, ['medium']);
          item.agents = ['codex'];
          item.models = { ...item.models, codex: item.models.pi };
          return item;
        };
        const codexProviders = [makeCodexProvider(providerId), makeCodexProvider('local-b')];
        const sourceRoutes: ModelGroupsConfig = { routes: [{
          id: 'src:local-codex-win2', name: modelId, strategy: 'order', parent: { id: 'merged-local', name: 'Merged Local' },
          candidates: [
            { agentKind: 'codex', providerId: 'local-b', model: modelId },
            { agentKind: 'codex', providerId, model: modelId },
          ],
        }] };
        const routePrefersLocalB: ModelGroupResolveResult = {
          outcome: 'routed', groupName: 'Merged Local', modelName: modelId, sourceName: 'Local B',
          route: { agentKind: 'codex', model: modelId, providerId: 'local-b' },
          why: 'order', quota: null, trace: [], decisionId: 'prefer-local-b',
        };
        const result = await submit({
          entry,
          agentKind: 'codex',
          sourceRoutes,
          modelGroupRoute: routePrefersLocalB,
          sourcePinnedDraft: reloaded,
          providerId,
          model: modelId,
          providers: codexProviders,
          backendProviders: codexProviders,
        });
        expect(result.errors).toEqual([]);
        expect(result.environment.resolveDraftModelGroup).not.toHaveBeenCalled();
        expect(result.ipcCreate.mock.calls[0][0]).toMatchObject({
          agentKind: 'codex', providerId, model: modelId,
        });
      } finally {
        draftStore.__resetForTest();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(['send', 'goal'] as const)(
    'clears another window’s remote computer B default when Window 1 manually picks a local provider on %s',
    async (entry) => {
      const storage = new Map<string, string>();
      const stubDraftStorage = () => {
        vi.stubGlobal('window', { localStorage: {
          getItem: (key: string) => storage.get(key) ?? null,
          setItem: (key: string, value: string) => storage.set(key, value),
          removeItem: (key: string) => storage.delete(key),
        } });
      };
      stubDraftStorage();
      const ownerId = `two-window-local-over-remote-${entry}`;
      draftStore.__resetForTest();
      try {
        draftStore.setNewMakerDraftOwner(ownerId);
        draftStore.patchVendorPrefs('codex', { model: modelId, providerId: 'old-local' });
        draftStore.switchVendor('codex');
        draftStore.patchDraft({ sourcePinned: false });
        expect(draftStore.getDraft().agentDeviceId).toBeNull();

        const storageKey = `${draftStore.__STORAGE_KEY}:${ownerId}`;
        const window2Snapshot = JSON.parse(storage.get(storageKey)!);
        window2Snapshot.vendor = 'codex';
        window2Snapshot.localBuiltinVendor = 'codex';
        window2Snapshot.agentDeviceId = 'computer-b';
        window2Snapshot.agentDeviceName = 'Computer B';
        window2Snapshot.remoteModelChoice = {
          deviceId: 'computer-b',
          deviceName: 'Computer B',
          vendor: 'codex',
          model: modelId,
          providerId: 'remote-codex-b',
          effort: 'high',
          fastMode: false,
          sourcePinned: true,
        };
        storage.set(storageKey, JSON.stringify(window2Snapshot));

        const selectFromWindow1 = runInNewContext(executable('handleUnifiedDraftSelect'), {
          ...draftStore,
          normalizeDbAgentKind,
          dbToMakerAgentKind,
          isDeviceLinkDraft: false,
          usesDeviceCatalog: false,
          effectiveRemoteHostId: null,
          effectiveAgentDeviceId: null,
          effectiveDeviceLinkDeviceId: null,
          controlledModelRoute: { catalogHostDeviceId: undefined },
          catalogDeviceId: undefined,
          localAlternate: null,
          localModelIssue: null,
          setAlternateModel: vi.fn(),
          forgetRemoteAlternateDraftModel: vi.fn(),
          setRemoteDraftPluginEngine: vi.fn(),
          setDraftFavoriteAnchor: vi.fn(),
          setDlSel: vi.fn(), editDlSelection: vi.fn(),
          dlSeedKeyRef: { current: null },
          dlSeedCapabilitiesRef: { current: null },
          dlRuntimeTouchedRef: { current: false },
          dlExplicitChoiceRef: { current: false },
          modelCatalogKey,
          seedSwitchedCatalog: vi.fn(),
          pushActiveDraftPref: vi.fn(),
          clearPendingLocalWorkdirModelRestore: vi.fn(),
          rememberLocalWorkdirModelChoice: vi.fn(),
          buildBuiltinWorkdirModelChoice: workdirModelMemory.buildBuiltinWorkdirModelChoice,
        }) as (selection: {
          vendor: 'codex';
          modelId: string;
          providerId: string;
          effort: Effort;
          fast: boolean;
          favoriteUid: string | null;
          agentDevice: null;
        }) => void;
        selectFromWindow1({
          vendor: 'codex',
          modelId,
          providerId,
          effort: 'medium',
          fast: false,
          favoriteUid: null,
          agentDevice: null,
        });

        draftStore.__reloadForTest();
        draftStore.setNewMakerDraftOwner(ownerId);
        const reloaded = draftStore.getDraft();
        expect(reloaded.agentDeviceId).toBeNull();
        expect(reloaded.remoteModelChoice).toBeUndefined();
        expect(reloaded.vendor).toBe('codex');
        expect(reloaded.lastByVendor.codex).toMatchObject({ providerId, model: modelId });
        expect(reloaded.sourcePinned).toBe(true);
        expect(draftStore.isDraftSourcePinned(reloaded)).toBe(true);

        const makeCodexProvider = (id: string) => {
          const item = provider(id, ['medium']);
          item.agents = ['codex'];
          item.models = { ...item.models, codex: item.models.pi };
          return item;
        };
        const codexProviders = [makeCodexProvider(providerId), makeCodexProvider('local-b')];
        const sourceRoutes: ModelGroupsConfig = { routes: [{
          id: 'src:local-codex-over-b', name: modelId, strategy: 'order', parent: { id: 'merged-local', name: 'Merged Local' },
          candidates: [
            { agentKind: 'codex', providerId: 'local-b', model: modelId },
            { agentKind: 'codex', providerId, model: modelId },
          ],
        }] };
        const routePrefersLocalB: ModelGroupResolveResult = {
          outcome: 'routed', groupName: 'Merged Local', modelName: modelId, sourceName: 'Local B',
          route: { agentKind: 'codex', model: modelId, providerId: 'local-b' },
          why: 'order', quota: null, trace: [], decisionId: 'prefer-local-b',
        };
        const result = await submit({
          entry,
          agentKind: 'codex',
          sourceRoutes,
          modelGroupRoute: routePrefersLocalB,
          sourcePinnedDraft: reloaded,
          agentDeviceId: reloaded.agentDeviceId ?? undefined,
          providerId: reloaded.lastByVendor.codex.providerId ?? providerId,
          model: reloaded.lastByVendor.codex.model,
          providers: codexProviders,
          backendProviders: codexProviders,
        });
        expect(result.errors).toEqual([]);
        expect(result.environment.resolveDraftModelGroup).not.toHaveBeenCalled();
        expect(result.ipcCreate.mock.calls[0][0]).toMatchObject({
          agentKind: 'codex', providerId, model: modelId,
        });
        expect(result.ipcCreate.mock.calls[0][0].agentDeviceId).toBeUndefined();
      } finally {
        draftStore.__resetForTest();
        vi.unstubAllGlobals();
      }
    },
  );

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

  it.each(['send', 'goal'] as const)('asks the controlled computer to record its model group pick for %s', async (entry) => {
    const modelGroupRoute: ModelGroupResolveResult = {
      outcome: 'routed', groupName: 'Host', modelName: modelId, sourceName: 'Host source',
      route: { agentKind: 'pi', model: modelId, providerId, accountId: 'acct-b' }, why: 'order', quota: null, trace: [], decisionId: 'host-receipt',
    };
    const result = await submit({ entry, deviceId: 'host', providers: [provider(providerId, ['medium'])], modelGroupRoute });
    expect(result.errors).toEqual([]);
    const env = result.environment;
    expect(env.resolveDraftModelGroup).toHaveBeenCalledWith({ type: 'route', id: 'r1' }, expect.objectContaining({ draftDeviceId: 'host' }));
    expect(env.bindDeviceModelGroupSession).toHaveBeenCalledWith('host', expect.any(String), { type: 'route', id: 'r1' }, modelGroupRoute.route);
    expect(env.commitDeviceModelGroupDecision).toHaveBeenCalledExactlyOnceWith('host', modelGroupRoute);
    expect(env.prebindDeviceModelGroupSession).toHaveBeenCalledWith('host', expect.any(String), { type: 'route', id: 'r1' }, modelGroupRoute.route);
    const createCallIndex = result.invokeRemote.mock.calls.findIndex(([, channel]) => channel === 'maker:create-session');
    expect(createCallIndex).toBeGreaterThanOrEqual(0);
    const createOrder = result.invokeRemote.mock.invocationCallOrder[createCallIndex]!;
    expect(env.prebindDeviceModelGroupSession.mock.invocationCallOrder[0]!).toBeLessThan(createOrder);
    expect(env.bindDeviceModelGroupSession.mock.invocationCallOrder[0]!).toBeGreaterThan(createOrder);
    expect(env.writeDeviceModelGroupRouteNote).toHaveBeenCalledWith('host', expect.any(String), expect.objectContaining({ source: 'model-group' }));
    expect(env.bindModelGroupSession).not.toHaveBeenCalled();
    expect(env.commitModelGroupDecision).not.toHaveBeenCalled();
  });
  it('cancels a remote Goal if the draft page was left while prebinding the model group', async () => {
    const modelGroupRoute: ModelGroupResolveResult = {
      outcome: 'routed', groupName: 'Host', modelName: modelId, sourceName: 'Host source',
      route: { agentKind: 'pi', model: modelId, providerId, accountId: 'acct-b' },
      why: 'order', quota: null, trace: [], decisionId: 'host-receipt',
    };
    const navigate = vi.fn();
    const result = await submit({
      entry: 'goal', deviceId: 'host', providers: [provider(providerId, ['medium'])],
      modelGroupRoute, leaveDuringRemotePrebind: true, navigate,
    });
    expect(result.environment.prebindDeviceModelGroupSession).toHaveBeenCalledOnce();
    expect(result.invokeRemote.mock.calls.map(([, channel]) => channel)).not.toContain('maker:create-session');
    expect(result.invokeRemote.mock.calls.map(([, channel]) => channel)).not.toContain('maker:goal:set');
    expect(result.environment.commitDeviceModelGroupDecision).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
    expect(result.errors).toEqual([]);
  });
  it.each(['send', 'goal'] as const)('does not commit remote %s model group decision when create-session fails', async (entry) => {
    const modelGroupRoute: ModelGroupResolveResult = {
      outcome: 'routed', groupName: 'Host', modelName: modelId, sourceName: 'Host source',
      route: { agentKind: 'pi', model: modelId, providerId, accountId: 'acct-b' }, why: 'order', quota: null, trace: [], decisionId: 'host-receipt',
    };
    const result = await submit({
      entry,
      deviceId: 'host',
      providers: [provider(providerId, ['medium'])],
      modelGroupRoute,
      createRemote: () => Promise.reject(new Error('fixture remote create failed')),
    });
    expect(result.environment.prebindDeviceModelGroupSession).toHaveBeenCalledWith(
      'host', expect.any(String), { type: 'route', id: 'r1' }, modelGroupRoute.route,
    );
    expect(result.environment.bindDeviceModelGroupSession).not.toHaveBeenCalled();
    expect(result.environment.commitDeviceModelGroupDecision).not.toHaveBeenCalled();
    expect(result.environment.writeDeviceModelGroupRouteNote).not.toHaveBeenCalled();
  });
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
  describe.each(['send', 'goal'] as const)('%s with credits excluded from the route', entry => {
    const providers = [provider(), provider('independent')];
    const unavailable: ModelGroupResolveResult = {
      outcome: 'unavailable', groupName: 'Saved',
      trace: [{
        agentKind: 'pi', providerId, accountId: 'spent', model: 'another-model',
        modelName: 'Another model', sourceName: 'Spent account', state: 'skipped', why: 'limited', quota: null,
      }],
      creditsExcludedSources: [{ providerId, accountId: 'spent', soleAccount: true }],
    };
    it('keeps the draft when another model would use the same sole account', async () => {
      const result = await submit({ entry, providers, modelGroupRoute: unavailable });
      expect(result.ipcCreate).not.toHaveBeenCalled();
      expect(result.clearDraft).not.toHaveBeenCalled();
      expect(result.sendMessage).not.toHaveBeenCalled();
      if (entry === 'send') expect(result.toastError).toHaveBeenCalledWith('newChat.modelSelector.source.emptyTitle');
      else expect(String(result.errors.at(-1))).toContain('newChat.modelSelector.source.emptyTitle');
    });
    it('can still fall back to a different provider', async () => {
      const result = await submit({ entry, providerId: 'independent', providers, modelGroupRoute: unavailable });
      expect(result.ipcCreate).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'independent' }));
    });
    it('uses the routed account once credits are approved', async () => {
      const result = await submit({ entry, providers, modelGroupRoute: {
        outcome: 'routed', groupName: 'Saved', route: { agentKind: 'pi', providerId, accountId: 'spent', model: modelId },
        modelName: modelId, sourceName: 'Spent account', why: 'creditsFallback', quota: null, trace: [],
      } });
      expect(result.ipcCreate).toHaveBeenCalledWith(expect.objectContaining({ providerId, model: modelId }));
    });
  });

  it.each(['send', 'goal'] as const)('blocks the exhausted original remote subscription before %s creates a task', async entry => {
    const agentDeviceId = 'other-computer';
    const remote = { ...provider('openai'), auth: { method: 'oauth' as const, native: 'codex' as const } };
    const modelGroupRoute: ModelGroupResolveResult = {
      outcome: 'unavailable', groupName: 'Saved', trace: [{
        agentKind: 'codex', agentDeviceId, providerId: remote.id, model: modelId,
        modelName: modelId, sourceName: 'Remote OpenAI', state: 'skipped', why: 'limited', quota: null, limitedUntilMs: null,
      }],
    };
    const result = await submit({
      entry, providerId: remote.id, agentKind: 'codex', agentDeviceId, providers: [remote], modelGroupRoute,
    });
    expect(result.ipcCreate).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    if (entry === 'send') expect(result.toastError).toHaveBeenCalledWith('newChat.modelSelector.source.emptyTitle');
    else expect(String(result.errors.at(-1))).toContain('newChat.modelSelector.source.emptyTitle');
  });

  it.each(['other-computer', 'share:demo'] as const)('does not block an unproven limit or shared fallback on %s', agentDeviceId => {
    const remote = { ...provider('openai'), auth: { method: 'oauth' as const, native: 'codex' as const } };
    const fallback = { agentDeviceId, providerId: remote.id, model: modelId, persistedAgentKind: 'codex' as const };
    expect(isExcludedDraftFallback([remote], fallback, {
      outcome: 'unavailable', groupName: 'Saved', trace: [{
        agentKind: 'codex', agentDeviceId, providerId: remote.id, model: modelId,
        modelName: modelId, sourceName: 'Remote OpenAI', state: 'skipped',
        why: agentDeviceId.startsWith('share:') ? 'limited' : 'unavailable', quota: null,
      }],
    })).toBe(false);
  });

  it('does not infer an account from the provider alone when the provider has several accounts', () => {
    const result: ModelGroupResolveResult = {
      outcome: 'unavailable', groupName: 'Saved', trace: [],
      creditsExcludedSources: [{ providerId, accountId: 'spent' }],
    };
    expect(isExcludedDraftFallback([provider()], { providerId, model: modelId, persistedAgentKind: 'pi' }, result)).toBe(false);
  });

  describe.each(['send', 'goal'] as const)('%s when route hits minimum quota reserve', entry => {
    const providers = [provider(), provider('independent')];
    const unavailableBelow: ModelGroupResolveResult = {
      outcome: 'unavailable',
      groupName: 'Saved',
      trace: [{
        agentKind: 'pi', providerId, accountId: 'main', model: modelId,
        modelName: modelId, sourceName: 'Main', state: 'skipped', why: 'belowReserve', reservePercent: 10, quota: { usedPercent: 92, resetAtMs: null, windowMs: 7 * 24 * 3600_000 },
      }],
    };
    const unavailableZeroOnReserved: ModelGroupResolveResult = {
      outcome: 'unavailable',
      groupName: 'Saved',
      trace: [{
        agentKind: 'pi', providerId, accountId: 'main', model: modelId,
        modelName: modelId, sourceName: 'Main', state: 'skipped', why: 'limited', reservePercent: 10, quota: { usedPercent: 100, resetAtMs: null, windowMs: 7 * 24 * 3600_000 },
      }],
    };
    it.each([
      ['belowReserve', unavailableBelow, providerId],
      ['belowReserve', unavailableBelow, 'independent'],
      ['zero-quota reserved', unavailableZeroOnReserved, providerId],
      ['zero-quota reserved', unavailableZeroOnReserved, 'independent'],
    ] as const)('hard-stops (%s) instead of falling back to %s and retains the draft', async (_label, unavailable, fallbackId) => {
      const result = await submit({ entry, providerId: fallbackId, providers, modelGroupRoute: unavailable });
      expect(result.ipcCreate).not.toHaveBeenCalled();
      expect(result.clearDraft).not.toHaveBeenCalled();
      expect(result.sendMessage).not.toHaveBeenCalled();
      if (entry === 'send') expect(result.toastError).toHaveBeenCalledWith('modelGroups.why.belowReserve');
      else expect(String(result.errors.at(-1))).toContain('modelGroups.why.belowReserve');
    });
  });

  it('hard-stops Desktop send when activePluginEngine uses a smart source route that hits belowReserve', async () => {
    const pluginProviderId = 'acp-plugin:demo:engine';
    const pluginModelId = 'acp-model-1';
    const sourceRoutes: ModelGroupsConfig = {
      routes: [{
        id: 'src:plugin-acp',
        name: pluginModelId,
        strategy: 'order',
        reservePercent: 10,
        parent: { id: 'merged-acp', name: 'Merged ACP' },
        candidates: [{ agentKind: 'acp', providerId: pluginProviderId, model: pluginModelId }],
      }],
    };
    const activePluginEngine: ActivePluginEngine = {
      engine: {
        providerId: pluginProviderId,
        pluginId: 'demo',
        engineId: 'engine',
        name: 'Demo Engine',
        deviceId: null,
        connected: true,
        models: [{ id: pluginModelId, name: 'ACP Model 1', efforts: [] }],
        permissionModes: [],
        defaultPermissionMode: 'default',
        supportsEffort: false,
      } as unknown as ActivePluginEngine['engine'],
      modelId: pluginModelId,
      effort: null,
      fastMode: false,
      permissionMode: 'default',
    };
    const unavailable: ModelGroupResolveResult = {
      outcome: 'unavailable',
      groupName: 'Merged ACP',
      trace: [{
        agentKind: 'acp',
        providerId: pluginProviderId,
        model: pluginModelId,
        modelName: 'ACP Model 1',
        sourceName: 'Demo Engine',
        state: 'skipped',
        why: 'belowReserve',
        reservePercent: 10,
        quota: null,
      }],
    };
    const result = await submit({
      entry: 'send',
      activePluginEngine,
      sourceRoutes,
      modelGroupRoute: unavailable,
    });
    expect(result.ipcCreate).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.toastError).toHaveBeenCalledWith('modelGroups.why.belowReserve');
  });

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
          availableAgentsLoaded: true, localAlternate: null, activeRestoredWorkdir: null, availableVendors: new Set(vendors),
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
  it('clears an earlier SSH project override when choosing a native Codex model', () => {
    const rememberLocalWorkdirModelChoice = vi.fn();
    const patchSshDraftSelection = vi.fn();
    runInNewContext(executable('handleUnifiedDraftSelect'), {
      normalizeDbAgentKind, isDeviceLinkDraft: false, usesDeviceCatalog: false,
      effectiveRemoteHostId: 'fixture-host', catalogDeviceId: undefined, localAlternate: null,
      localModelIssue: null, setAlternateModel: vi.fn(), forgetRemoteAlternateDraftModel: vi.fn(),
      setRemoteDraftPluginEngine: vi.fn(), setDraftFavoriteAnchor: vi.fn(), patchDraft: vi.fn(),
      clearPendingLocalWorkdirModelRestore: vi.fn(), rememberLocalWorkdirModelChoice,
      switchVendor: vi.fn(), patchSshDraftSelection,
    })({ vendor: 'codex', modelId: 'native-codex', providerId: 'openai', effort: 'medium', fast: false, favoriteUid: null });
    expect(patchSshDraftSelection).toHaveBeenCalledExactlyOnceWith({
      model: 'native-codex', effort: 'medium', fastMode: false,
    });
    expect(rememberLocalWorkdirModelChoice).toHaveBeenCalledExactlyOnceWith(null);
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
  it.each([
    [undefined, 'create'], [undefined, 'worktree'], [undefined, 'accept'], ['host', 'create'], ['host', 'worktree'],
  ] as const)('finishes a committed Goal without returning to its page (%s, %s)', async (deviceId, leaveDuringGoal) => {
    const result = await submit({
      entry: 'goal', deviceId, leaveDuringGoal,
      ...(leaveDuringGoal === 'worktree' ? {
        workingDir: '/fixture/repo', worktree: { enabled: true, sourceBranch: 'main', supportsRecoveryKeyDiscard: true },
      } : {}),
    });
    expect(result.errors).toEqual([]);
    if (deviceId) {
      expect(result.setPendingGoal).not.toHaveBeenCalled();
      const deliveries = result.invokeRemote.mock.calls.filter(([, channel]) => channel === 'maker:goal:set');
      expect(deliveries).toEqual([[deviceId, 'maker:goal:set', [{ sessionId: expect.any(String), objective: 'hello goal', limits: goalLimits }]]]);
    } else expect(result.setGoal).toHaveBeenCalledOnce();
    expect(result.environment.navigate).not.toHaveBeenCalled();
    expect(result.clearDraft).toHaveBeenCalledOnce();
    expect(result.environment.resetDraftWorkspaceAfterSend).toHaveBeenCalledOnce();
  });
  it.each([false, true])('holds the off-page Goal until remote delivery settles (rejected: %s)', async goalRejected => {
    const observed = vi.fn((sessionId: string) => worktreeCreationStore.get(sessionId)?.status);
    const result = await submit({ entry: 'goal', deviceId: 'host', leaveDuringGoal: 'create', goalRejected, onRemoteGoal: observed });
    expect(observed).toHaveBeenCalledExactlyOnceWith('remote-created');
    expect(observed).toHaveReturnedWith('handing-off-first-input');
    expect(result.errors).toHaveLength(goalRejected ? 1 : 0);
    expect(worktreeCreationStore.get('remote-created')).toBeUndefined();
  });
  it.each(['rejected', 'accepted', 'edited'] as const)('recovers an already open Goal target after handoff (%s)', async outcome => {
    const sessionId = 'remote-created';
    const saveComposerDraft = vi.fn();
    const takeRecoverableHandoffPayload = vi.fn(() => outcome === 'accepted' ? null : { text: 'hello goal' });
    const t = (key: string) => key;
    const restoreRecoverableHandoff = runInNewContext(sessionExecutable('restoreHandoff'), {
      sessionId, worktreeCreationStore, handoffRestoredRef: { current: null },
      getComposerDraftPresence: () => outcome === 'edited', takeRecoverableHandoffPayload,
      clearComposerVoiceDictation: vi.fn(), saveComposerDraft, plainTextToTiptapDoc, toast: { info: vi.fn() }, t,
    });
    const pendingGoalConsumedRef = { current: false };
    const effect = sessionExecutable('pendingGoalEffect');
    let previous: unknown[] | undefined;
    const render = () => runInNewContext(effect, {
      sessionId, historyLoaded: true, worktreeCreation: worktreeCreationStore.get(sessionId),
      pendingGoalConsumedRef, consumePendingGoal: () => null, restoreRecoverableHandoff, t,
      useEffect: (run: () => void, deps: unknown[]) => {
        if (!previous || deps.some((value, i) => !Object.is(value, previous?.[i]))) run();
        previous = deps;
      },
    });
    const result = await submit({
      entry: 'goal', deviceId: 'host', leaveDuringGoal: 'create', goalRejected: outcome !== 'accepted',
      onRemoteGoal: render,
    });
    expect(result.errors).toHaveLength(outcome === 'accepted' ? 0 : 1);
    expect(previous).toBeDefined();
    expect(takeRecoverableHandoffPayload).not.toHaveBeenCalled();
    render();
    expect(takeRecoverableHandoffPayload).toHaveBeenCalledTimes(outcome === 'edited' ? 0 : 1);
    expect(saveComposerDraft).toHaveBeenCalledTimes(outcome === 'rejected' ? 1 : 0);
    if (outcome === 'rejected') {
      expect(saveComposerDraft).toHaveBeenCalledWith(sessionId, expect.objectContaining({ text: plainTextToTiptapDoc('hello goal') }));
    }
  });
  it('preserves the source draft when off-page remote Goal delivery fails', async () => {
    const result = await submit({ entry: 'goal', deviceId: 'host', leaveDuringGoal: 'create', goalRejected: true });
    expect(result.errors).toMatchObject([{ message: 'Goal rejected' }]);
    expect(result.clearDraft).not.toHaveBeenCalled();
    expect(result.environment.resetDraftWorkspaceAfterSend).not.toHaveBeenCalled();
    expect(result.setPendingGoal).not.toHaveBeenCalled();
  });
  it('releases the unused reservation when leaving before remote worktree creation', async () => {
    const result = await submit({
      entry: 'goal', deviceId: 'host', leaveDuringGoal: 'reserve', workingDir: '/fixture/repo',
      worktree: { enabled: true, sourceBranch: 'main', supportsRecoveryKeyDiscard: true },
    });
    expect(result.errors).toEqual([]);
    expect(result.environment.forgetPendingRemotePrecreatedWorktree).toHaveBeenCalledOnce();
    expect(result.invokeRemote.mock.calls.map(([, channel]) => channel)).not.toContain('worktree:create');
    expect(result.setPendingGoal).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
  });
  it('does not start a Goal or consume the next account’s draft after an owner change', async () => {
    const result = await submit({ entry: 'goal', switchOwnerDuringCreate: true });
    expect(result.createSession).toHaveBeenCalledOnce();
    expect(result.setGoal).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
    expect(result.environment.navigate).not.toHaveBeenCalled();
  });
  it.each([
    ['handleWtSelectExistingWorktree', '/fixture/repo', 0],
    ['handleWtEnableOneOff', '/fixture/repo', 0],
    ['handleWtCancelOneOff', '/fixture/repo', 0],
    ['handleWtReturnToMain', '/fixture/repo', 0],
    ['handleWtSelectExistingWorktree', '/fixture/other', 1],
  ] as const)('checks reopened worktree edits via %s in %s before consuming the Goal draft', async (handler, dir, clears) => {
    const edit = vi.fn(() => {
      const markWorktreeEdited = runInNewContext(executable('markWorktreeEdited'), {
        NEW_MAKER_DRAFT_KEY: 'fixture', dataOwnerGeneration: 1, markDraftSelectionEdited,
        effectiveWorkingDir: dir, sshCodexDraftHostId: null, catalogDeviceId: null,
      });
      runInNewContext(executable(handler), {
        markWorktreeEdited, setWtExistingWorktree: vi.fn(), setWtOneOff: vi.fn(), setWtUseMainOnce: vi.fn(),
      })(handler === 'handleWtSelectExistingWorktree' ? { path: '/fixture/other-tree', branch: 'feature' } : 'feature');
    });
    const result = await submit({ entry: 'goal', workingDir: '/fixture/repo', leaveDuringGoal: 'accept', onGoalAccept: edit });
    expect(result.errors).toEqual([]);
    expect(edit).toHaveBeenCalledOnce();
    expect(result.clearDraft).toHaveBeenCalledTimes(clears);
    expect(result.environment.resetDraftWorkspaceAfterSend).toHaveBeenCalledTimes(clears);
  });
  it.each(['ssh', 'device', 'other device'] as const)('checks a reopened %s draft after an effort-only edit during Goal acceptance', async target => {
    const ssh = target === 'ssh';
    const patch = vi.fn();
    const edit = vi.fn(() => {
      const bindings = {
        NEW_MAKER_DRAFT_KEY: 'fixture', dataOwnerGeneration: 1, markDraftSelectionEdited,
        sshCodexDraftHostId: ssh ? 'host' : null, patchSshSelection: patch,
        catalogDeviceId: target === 'other device' ? 'other' : 'host', setDlSel: patch,
      };
      runInNewContext(executable('handleEffortDidChange'), {
        ...bindings, usesDeviceCatalog: !ssh, dlRuntimeTouchedRef: { current: false },
        patchSshDraftSelection: runInNewContext(executable('patchSshDraftSelection'), bindings),
        editDlSelection: runInNewContext(executable('editDlSelection'), bindings),
        localAlternate: null, pushActiveDraftPref: vi.fn(),
      })('high');
    });
    const result = ssh ? await submit({
      entry: 'goal', remoteHostId: 'host', agentKind: 'codex',
      providers: [sshNativeCodexProvider([sshModel('remote-model')])],
      model: 'remote-model', providerId: 'openai', effort: 'low', leaveDuringGoal: 'accept', onGoalAccept: edit,
    }) : await submit({ entry: 'goal', deviceId: 'host', leaveDuringGoal: 'create', onRemoteGoal: edit });
    expect(result.errors).toEqual([]);
    expect(edit).toHaveBeenCalledOnce();
    expect(patch).toHaveBeenCalledOnce();
    const clears = target === 'other device' ? 1 : 0;
    expect(result.clearDraft).toHaveBeenCalledTimes(clears);
    expect(result.environment.resetDraftWorkspaceAfterSend).toHaveBeenCalledTimes(clears);
  });
  it('preserves a reopened remote draft after a plan-mode edit during Goal acceptance', async () => {
    const key = newMakerDraftKeyForDevice('host');
    const text = plainTextToTiptapDoc('hello goal');
    vi.stubGlobal('window', {});
    try {
      saveDraft(key, { text, attachments: [] });
      const setRemoteDraftPlan = vi.fn();
      const edit = vi.fn(() => {
        runInNewContext(executable('handlePlanModeChange'), {
          isDeviceLinkDraft: true,
          remotePlanKey: 'host:pi',
          setRemoteDraftPlan,
          patchActivePrefs: vi.fn(),
          NEW_MAKER_DRAFT_KEY: key,
          dataOwnerGeneration: 1,
          catalogDeviceId: 'host',
          markDraftSelectionEdited,
        })(true);
      });
      const result = await submit({ entry: 'goal', deviceId: 'host', composerKey: key, leaveDuringGoal: 'create', onRemoteGoal: edit });
      expect(result.errors).toEqual([]);
      expect(edit).toHaveBeenCalledOnce();
      expect(setRemoteDraftPlan).toHaveBeenCalledWith({ key: 'host:pi', enabled: true });
      expect(result.clearDraft).not.toHaveBeenCalled();
      expect(result.environment.resetDraftWorkspaceAfterSend).not.toHaveBeenCalled();
      expect(getComposerDraft(key)).toEqual({ text, attachments: [] });
    } finally {
      vi.stubGlobal('window', {});
      clearDraftAndNotify(key);
      vi.unstubAllGlobals();
    }
  });
  it.each(['selectPluginEngine', 'selectPluginEngineEffort'] as const)(
    'preserves a reopened remote draft after %s during Goal acceptance',
    async kind => {
      const key = newMakerDraftKeyForDevice('host');
      const text = plainTextToTiptapDoc('hello goal');
      vi.stubGlobal('window', {});
      try {
        saveDraft(key, { text, attachments: [] });
        const setRemoteDraftPluginEngine = vi.fn();
        const setRemoteDraftModelGroup = vi.fn();
        const patchDraft = vi.fn();
        const edit = vi.fn(() => {
          const props = runInNewContext(executable('pluginEnginesProps'), {
            pluginEnginesAllowed: false,
            controlledPluginEnginesAllowed: true,
            effectiveDeviceLinkDeviceId: 'host',
            pluginEngineList: [],
            pluginEngineDevices: [],
            pluginEngineChoices: [syntheticPluginEngine.engine],
            activePluginEngine: null,
            draft: { pluginEngine: null, agentDeviceId: null },
            pinnedRemotePluginEngine: null,
            dlPluginEngine: kind === 'selectPluginEngineEffort'
              ? { providerId: 'acp-plugin:agy-plugin:agy', modelId: 'gemini-3-pro', effort: 'medium' }
              : null,
            pluginEngineConfigFields,
            withPluginEngineConfig,
            savedPluginEngineSelection: draftEffort.savedPluginEngineSelection,
            readPluginEngineCatalogues: vi.fn(),
            setAlternateModel: vi.fn(),
            forgetRemoteAlternateDraftModel: vi.fn(),
            forgetRemoteDraftDefaults: vi.fn(),
            window: { electronAPI: { deviceLink: { invoke: vi.fn(async () => ({})) } } },
            rebaseDraftFromStorage: () => ({ agentDeviceId: null }),
            patchDraft,
            getDraftPermissionPreference: () => 'default',
            isPluginEnginePermissionModeId: () => true,
            setDlSel: vi.fn(),
            dlSeedKeyRef: { current: null },
            dlSeedCapabilitiesRef: { current: null },
            dlRuntimeTouchedRef: { current: false },
            dlExplicitChoiceRef: { current: false },
            setRemoteDraftPluginEngine,
            setRemoteDraftModelGroup,
            remoteDraftPermissionForDevice: null,
            remoteDraftPermissionRef: { current: null },
            localModelGroupsRef: { current: { allowed: false, config: { routes: [], sourceRoutes: [] } } },
            resolveDraftPluginSourceRoute,
            rememberLocalWorkdirModelChoice: vi.fn(),
            clearPendingLocalWorkdirModelRestore: vi.fn(),
            activeRestoredWorkdir: null,
            setRestoredWorkdirModel: vi.fn(),
            markDraftSelectionEdited,
            NEW_MAKER_DRAFT_KEY: key,
            dataOwnerGeneration: 1,
            catalogDeviceId: 'host',
          })();
          if (kind === 'selectPluginEngine') {
            props.onSelect({ providerId: 'acp-plugin:agy-plugin:agy', modelId: 'gemini-3-pro' });
          } else {
            props.onSelectEffort({ providerId: 'acp-plugin:agy-plugin:agy', modelId: 'gemini-3-pro', effort: 'high' });
          }
        });
        const result = await submit({ entry: 'goal', deviceId: 'host', composerKey: key, leaveDuringGoal: 'create', onRemoteGoal: edit });
        expect(result.errors).toEqual([]);
        expect(edit).toHaveBeenCalledOnce();
        expect(setRemoteDraftPluginEngine).toHaveBeenCalledOnce();
        expect(patchDraft).not.toHaveBeenCalled();
        expect(result.clearDraft).not.toHaveBeenCalled();
        expect(result.environment.resetDraftWorkspaceAfterSend).not.toHaveBeenCalled();
        expect(getComposerDraft(key)).toEqual({ text, attachments: [] });
      } finally {
        vi.stubGlobal('window', {});
        clearDraftAndNotify(key);
        vi.unstubAllGlobals();
      }
    },
  );
  it.each(['onSelect', 'onAttach'] as const)(
    'preserves a reopened remote draft after model group %s during Goal acceptance',
    async kind => {
      const key = newMakerDraftKeyForDevice('host');
      const text = plainTextToTiptapDoc('hello goal');
      vi.stubGlobal('window', {});
      try {
        saveDraft(key, { text, attachments: [] });
        const setRemoteDraftModelGroup = vi.fn();
        const remoteInvoke = vi.fn(async () => ({}));
        const edit = vi.fn(() => {
          const props = runInNewContext(executable('modelGroupsProps'), {
          pluginEngineConfigFields,
          withPluginEngineConfig,
            modelGroupsAllowed: true,
            modelGroupsConfig: { routes: [], sourceRoutes: [] },
            effectiveDisplayModelGroup: { type: 'route', id: 'g1' },
            navigate: vi.fn(),
            isDeviceLinkDraft: true,
            effectiveDeviceLinkDeviceId: 'host',
            effectiveRemoteHostId: null,
            modelGroupDevices: [],
            setAlternateModel: vi.fn(),
            forgetRemoteAlternateDraftModel: vi.fn(),
            forgetRemoteDraftDefaults: vi.fn(),
            sanitizeLocalCustomModelGroupSelection: (raw: unknown) => raw,
            sanitizeLocalDraftModelGroupSelection: (raw: unknown) => raw,
            isSharedTaskPeer: () => false,
            window: { electronAPI: { deviceLink: { invoke: remoteInvoke } } },
            dlRuntimeTouchedRef: { current: false },
            setRemoteDraftPluginEngine: vi.fn(),
            setRemoteDraftModelGroup,
            attachAlternateModelGroup: vi.fn(() => false),
            routeTaskEffortKey: 'host\ng1',
            routeTaskEffortValue: null,
            setRouteTaskEffort: vi.fn(),
            getDraft: () => ({ sourcePinned: false, remoteTargetSourcePinned: false }),
            patchDraft: vi.fn(),
            pluginEngineChoices: [],
            rebaseDraftFromStorage: draftStore.rebaseDraftFromStorage,
            sourcePinnedForRouting: false,
            unresolvedDraftPluginEngine: false,
            rememberLocalWorkdirModelChoice: vi.fn(),
            clearPendingLocalWorkdirModelRestore: vi.fn(),
            markDraftSelectionEdited,
            NEW_MAKER_DRAFT_KEY: key,
            dataOwnerGeneration: 1,
            catalogDeviceId: 'host',
            sshCodexDraftHostId: null,
          })();
          const selection = { type: 'route' as const, id: 'g1' };
          if (kind === 'onSelect') props.onSelect(selection);
          else props.onAttach(selection);
        });
        const result = await submit({ entry: 'goal', deviceId: 'host', composerKey: key, leaveDuringGoal: 'create', onRemoteGoal: edit });
        expect(result.errors).toEqual([]);
        expect(edit).toHaveBeenCalledOnce();
        expect(setRemoteDraftModelGroup).toHaveBeenCalledOnce();
        expect(result.clearDraft).not.toHaveBeenCalled();
        expect(result.environment.resetDraftWorkspaceAfterSend).not.toHaveBeenCalled();
        expect(getComposerDraft(key)).toEqual({ text, attachments: [] });
      } finally {
        vi.stubGlobal('window', {});
        clearDraftAndNotify(key);
        vi.unstubAllGlobals();
      }
    },
  );
  it.each(['local', 'remote'] as const)(
    'preserves a reopened %s draft after a task-effort edit during Goal acceptance',
    async scope => {
      const key = scope === 'remote' ? newMakerDraftKeyForDevice('host') : newMakerDraftKeyForDevice(null);
      const text = plainTextToTiptapDoc('hello goal');
      vi.stubGlobal('window', {});
      try {
        saveDraft(key, { text, attachments: [] });
        const setRouteTaskEffort = vi.fn();
        const edit = vi.fn(() => {
          const props = runInNewContext(executable('modelGroupsProps'), {
          pluginEngineConfigFields,
          withPluginEngineConfig,
            modelGroupsAllowed: true,
            modelGroupsConfig: { routes: [], sourceRoutes: [] },
            effectiveDisplayModelGroup: { type: 'route', id: 'g1' },
            navigate: vi.fn(),
            isDeviceLinkDraft: scope === 'remote',
            effectiveDeviceLinkDeviceId: scope === 'remote' ? 'host' : undefined,
            effectiveRemoteHostId: null,
            modelGroupDevices: [],
            setAlternateModel: vi.fn(),
            forgetRemoteAlternateDraftModel: vi.fn(),
            forgetRemoteDraftDefaults: vi.fn(),
            sanitizeLocalCustomModelGroupSelection: (raw: unknown) => raw,
            sanitizeLocalDraftModelGroupSelection: (raw: unknown) => raw,
            isSharedTaskPeer: () => false,
            window: { electronAPI: { deviceLink: { invoke: vi.fn(async () => ({})) } } },
            dlRuntimeTouchedRef: { current: false },
            setRemoteDraftPluginEngine: vi.fn(),
            setRemoteDraftModelGroup: vi.fn(),
            attachAlternateModelGroup: vi.fn(() => false),
            routeTaskEffortKey: `${scope === 'remote' ? 'host' : ''}\ng1`,
            routeTaskEffortValue: 'medium',
            setRouteTaskEffort,
            getDraft: () => ({ sourcePinned: false, remoteTargetSourcePinned: false }),
            patchDraft: vi.fn(),
            pluginEngineChoices: [],
            rebaseDraftFromStorage: draftStore.rebaseDraftFromStorage,
            sourcePinnedForRouting: false,
            unresolvedDraftPluginEngine: false,
            rememberLocalWorkdirModelChoice: vi.fn(),
            clearPendingLocalWorkdirModelRestore: vi.fn(),
            markDraftSelectionEdited,
            NEW_MAKER_DRAFT_KEY: key,
            dataOwnerGeneration: 1,
            catalogDeviceId: scope === 'remote' ? 'host' : undefined,
            sshCodexDraftHostId: null,
          })();
          props.taskEffort.onChange('high');
        });
        const result = scope === 'remote'
          ? await submit({ entry: 'goal', deviceId: 'host', composerKey: key, leaveDuringGoal: 'create', onRemoteGoal: edit })
          : await submit({ entry: 'goal', composerKey: key, leaveDuringGoal: 'accept', onGoalAccept: edit });
        expect(result.errors).toEqual([]);
        expect(edit).toHaveBeenCalledOnce();
        expect(setRouteTaskEffort).toHaveBeenCalledWith({ key: `${scope === 'remote' ? 'host' : ''}\ng1`, effort: 'high' });
        expect(result.clearDraft).not.toHaveBeenCalled();
        expect(result.environment.resetDraftWorkspaceAfterSend).not.toHaveBeenCalled();
        expect(getComposerDraft(key)).toEqual({ text, attachments: [] });
      } finally {
        vi.stubGlobal('window', {});
        clearDraftAndNotify(key);
        vi.unstubAllGlobals();
      }
    },
  );
  it.each([{ model: 'other-model' }, { effort: 'high' }] as const)('preserves alternate edits %j during off-page Goal acceptance', async patch => {
    const original: AlternateDraftModel = {
      ownerGeneration: 1, pageKey: 'draft', vendor: 'pi', fast: false, favoriteUid: null,
      prefs: { model: modelId, providerId, effort: 'medium' },
    };
    setAlternateDraftModel('fixture', original, true);
    try {
      const result = await submit({
        entry: 'goal', localAlternate: true, leaveDuringGoal: 'accept',
        onGoalAccept: () => setAlternateDraftModel('fixture', { ...original, prefs: { ...original.prefs, ...patch } }, true),
      });
      expect(result.errors).toEqual([]);
      expect(result.setGoal).toHaveBeenCalledOnce();
      expect(result.environment.setAlternateModel).not.toHaveBeenCalled();
      expect(result.clearDraft).not.toHaveBeenCalled();
      expect(result.environment.resetDraftWorkspaceAfterSend).not.toHaveBeenCalled();
    } finally {
      setAlternateDraftModel('fixture', null, true);
    }
  });
  it.each(['model', 'effort', 'other project'] as const)('checks restored project changes during Goal acceptance (%s)', async change => {
    const workingDir = '/fixture/repo';
    const original: workdirModelMemory.RestoredWorkdirDraftState = {
      ownerGeneration: 1, workdirKey: workingDir, remoteHostId: null, kind: 'builtin',
      builtin: { vendor: 'pi', model: modelId, providerId, effort: 'medium' },
    };
    workdirModelMemory.setRestoredWorkdirDraftState(change === 'other project' ? null : original);
    try {
      const result = await submit({
        entry: 'goal', workingDir, leaveDuringGoal: 'accept',
        onGoalAccept: () => workdirModelMemory.setRestoredWorkdirDraftState({
          ...original, workdirKey: change === 'other project' ? '/other' : workingDir,
          builtin: { vendor: 'pi', providerId, model: change === 'model' ? 'other-model' : modelId,
            effort: change === 'effort' ? 'high' : 'medium' },
        }),
      });
      expect(result.errors).toEqual([]);
      expect(result.setGoal).toHaveBeenCalledOnce();
      const clears = change === 'other project' ? 1 : 0;
      expect(result.clearDraft).toHaveBeenCalledTimes(clears);
      expect(result.environment.resetDraftWorkspaceAfterSend).toHaveBeenCalledTimes(clears);
    } finally {
      workdirModelMemory.setRestoredWorkdirDraftState(null);
    }
  });

  it.each(['staged path', 'remote media', 'edited image'] as const)('checks %s during off-page Goal delivery', async change => {
    const key = newMakerDraftKeyForDevice('host');
    const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const image: AttachedFile = {
      id: 'shot', name: 'shot.png', path: 'clipboard://shot', url,
      ext: '.png', size: 16, category: 'image', mimeType: 'image/png',
    };
    const text = plainTextToTiptapDoc('hello goal');
    const synced = {
      ...image, remoteTargetDeviceId: 'host', remoteMaterializedSourceUrl: url,
      ...(change === 'remote media'
        ? { remoteMediaUrl: url, url: rewriteToRemoteMedia(url, 'host'), path: url }
        : { remoteStagedPath: '/remote/shot.png' }),
      ...(change === 'edited image' ? { annotationStrokes: [{ points: [{ x: 1, y: 1 }] }] } : {}),
    };
    vi.stubGlobal('window', {});
    try {
      saveDraft(key, { text, attachments: [image] });
      const onRemoteGoal = vi.fn(() => saveDraft(key, { text, attachments: [synced] }, { silent: true }));
      const result = await submit({
        entry: 'goal', deviceId: 'host', composerKey: key, leaveDuringGoal: 'create', onRemoteGoal,
      });
      expect(result.errors).toEqual([]);
      expect(onRemoteGoal).toHaveBeenCalledExactlyOnceWith('remote-created');
      expect(result.environment.navigate).not.toHaveBeenCalled();
      if (change === 'edited image') {
        expect(result.clearDraft).not.toHaveBeenCalled();
        expect(result.environment.clearNewTaskWorkerTeamDraftMemory).not.toHaveBeenCalled();
        expect(result.environment.resetDraftWorkspaceAfterSend).not.toHaveBeenCalled();
        expect(getComposerDraft(key)).toEqual({ text, attachments: [synced] });
      } else {
        expect(result.clearDraft).not.toHaveBeenCalled();
        expect(result.environment.clearNewTaskWorkerTeamDraftMemory).toHaveBeenCalledExactlyOnceWith(key);
        expect(result.environment.resetDraftWorkspaceAfterSend).toHaveBeenCalledOnce();
        expect(getComposerDraft(key)).toEqual({
          text: null,
          attachments: [synced],
          quotes: [],
          browserComments: [],
        });
      }
    } finally {
      vi.stubGlobal('window', {});
      clearDraftAndNotify(key);
      vi.unstubAllGlobals();
    }
  });
  it('clears only text and preserves attachments and browser comments after starting a new-task goal', async () => {
    const key = newMakerDraftKeyForDevice(null);
    const attachment: AttachedFile = {
      id: 'draft-shot',
      name: 'design.png',
      path: 'clipboard://design.png',
      url: `cindy-media://blobs/${'c'.repeat(64)}.png`,
      ext: '.png',
      size: 64,
      category: 'image',
      mimeType: 'image/png',
    };
    const comment = {
      id: 'draft-comment-1',
      markerNumber: 1,
      pageUrl: 'https://example.com',
      comment: 'Keep header aligned',
      target: {
        kind: 'region' as const,
        point: { x: 1, y: 1 },
        viewport: { width: 100, height: 100 },
        region: null,
        selectedText: null,
        immediate: false,
        targetTag: '',
        targetLabel: '',
        targetRole: '',
        targetSelector: '',
        targetPath: '',
        nearbyText: '',
        themeVariant: 'light' as const,
        designBaseline: null,
        markerNumber: 1,
      },
      screenshot: {
        id: 'draft-comment-shot',
        name: 'comment.png',
        path: 'clipboard://comment.png',
        url: `cindy-media://blobs/${'d'.repeat(64)}.png`,
        ext: '.png',
        size: 32,
        category: 'image' as const,
        mimeType: 'image/png',
      },
    };
    vi.stubGlobal('window', {});
    try {
      saveDraft(key, {
        text: plainTextToTiptapDoc('hello goal'),
        attachments: [attachment],
        browserComments: [comment],
      });
      const result = await submit({ entry: 'goal', composerKey: key });
      expect(result.errors).toEqual([]);
      expect(result.setGoal).toHaveBeenCalledOnce();
      expect(result.clearDraft).not.toHaveBeenCalled();
      expect(result.environment.clearNewTaskWorkerTeamDraftMemory).toHaveBeenCalledExactlyOnceWith(key);
      expect(result.environment.resetDraftWorkspaceAfterSend).toHaveBeenCalledOnce();
      expect(getComposerDraft(key)).toEqual({
        text: null,
        attachments: [attachment],
        quotes: [],
        browserComments: [comment],
      });
    } finally {
      vi.stubGlobal('window', {});
      clearDraftAndNotify(key);
      vi.unstubAllGlobals();
    }
  });
  it('preserves changed composer text while accepting a Goal off page', async () => {
    const key = newMakerDraftKeyForDevice(null);
    const next = { text: plainTextToTiptapDoc('updated'), attachments: [] };
    vi.stubGlobal('window', {});
    try {
      saveDraft(key, { text: plainTextToTiptapDoc('hello goal'), attachments: [] });
      const result = await submit({
        entry: 'goal', composerKey: key, leaveDuringGoal: 'accept', onGoalAccept: () => saveDraft(key, next),
      });
      expect(result.errors).toEqual([]);
      expect(result.setGoal).toHaveBeenCalledOnce();
      expect(result.environment.navigate).not.toHaveBeenCalled();
      expect(result.clearDraft).not.toHaveBeenCalled();
      expect(result.environment.resetDraftWorkspaceAfterSend).not.toHaveBeenCalled();
      expect(getComposerDraft(key)).toEqual(next);
    } finally {
      vi.stubGlobal('window', {});
      clearDraftAndNotify(key);
      vi.unstubAllGlobals();
    }
  });
  it('preserves the changed workspace while accepting a Goal off page', async () => {
    const result = await submit({ entry: 'goal', leaveDuringGoal: 'accept', editWorkspaceAfterLeaving: true });
    expect(result.errors).toEqual([]);
    expect(result.setGoal).toHaveBeenCalledOnce();
    expect(result.environment.navigate).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
    expect(result.environment.resetDraftWorkspaceAfterSend).not.toHaveBeenCalled();
  });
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
  it.each([
    { entry: undefined, remoteHostId: 'ssh-host', workingDir: '/remote/project ', expected: '/remote/project ' },
    { entry: 'goal' as const, remoteHostId: 'ssh-host', workingDir: '/remote/project ', expected: '/remote/project ' },
    { entry: undefined, remoteHostId: 'ssh-host', workingDir: '/remote/project', expected: '/remote/project' },
    { entry: 'goal' as const, remoteHostId: 'ssh-host', workingDir: '/remote/project', expected: '/remote/project' },
    { entry: undefined, remoteHostId: 'ssh-host', workingDir: ' /remote/project ', expected: '/remote/project' },
    { entry: undefined, remoteHostId: undefined, workingDir: '/local/project ', expected: '/local/project' },
    { entry: 'goal' as const, remoteHostId: undefined, workingDir: '/local/project ', expected: '/local/project' },
  ])('creates the $entry task in the selected directory "$workingDir" on $remoteHostId', async ({ expected, ...options }) => {
    const result = await submit(options);
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate).toHaveBeenCalledOnce();
    expect(result.ipcCreate.mock.calls[0][0].workingDir).toBe(expected);
    expect(result.ipcCreate.mock.calls[0][0].remoteHostId).toBe(options.remoteHostId);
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
  describe.each([
    ['a released Desktop', parseReleasedRemoteWorktreeCreateResult, 'unknown'],
    ['this Desktop', parseRemoteWorktreeCreateResult, 'preserved'],
  ] as const)('read by %s', (_client, parse, lastFailureKind) => {
    it.each([
      ['a failed checkout', 'checkout failed'],
      ['a repeated delivery', 'Worktree creation already has a receipt for this task'],
    ])('keeps the goal reservation on another computer after %s that kept a receipt', async (_case, message) => {
      const result = await submit({
        entry: 'goal', deviceId: 'task-b', parseRemoteWorktreeCreateResult: parse,
        worktree: { enabled: true, sourceBranch: 'main', supportsRecoveryKeyDiscard: true },
        remoteWorktreeCreate: request => ({ ok: false, error: { kind: 'unknown', message }, recoverable: true, meta: {
          ...request, path: '/fixture/repo/.cindy-worktrees/creator', branch: 'cindy/creator', createdAt: '2026-12-08T00:00:00.000Z',
          generation: 'kept-generation', backgroundCheckoutPending: true, ownerStamp: { dataOwnerId: 'fixture' },
        } }),
      });
      const request = result.invokeRemote.mock.calls.find(([, channel]) => channel === 'worktree:create')?.[2]?.[0];
      expect(request).toMatchObject({ baseRepo: '/fixture/repo', sourceBranch: 'main' });
      expect(result.environment.forgetPendingRemotePrecreatedWorktree).not.toHaveBeenCalled();
      expect(result.environment.registerPendingRemotePrecreatedWorktree).toHaveBeenLastCalledWith(expect.objectContaining({
        deviceId: 'task-b', sessionId: request.sessionId, recoveryKey: request.recoveryKey, phase: 'reserved', lastFailureKind,
      }), expect.any(Function));
      expect(result.invokeRemote.mock.calls.some(([, channel]) => channel === 'maker:create-session')).toBe(false);
      expect(result.setGoal).not.toHaveBeenCalled();
    });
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
  fastMode: false,
  permissionMode: 'default',
};

describe('local draft submission with a host-routed plugin engine', () => {
  const byokRelayEngine = {
    ...syntheticPluginEngine.engine,
    key: '_ns__test__droid:droid',
    providerId: 'acp-plugin:_ns__test__droid:droid',
    ghostId: '_ns__test__droid',
    harnessId: 'droid',
    name: 'Droid',
    models: [],
    byokModelRelay: true as const,
    hostModelRouting: { protocols: ['anthropic-messages' as const] },
  };
  const ordinaryEngine = {
    ...syntheticPluginEngine.engine,
    key: 'grok-plugin:grok',
    providerId: 'acp-plugin:grok-plugin:grok',
    ghostId: 'grok-plugin',
    harnessId: 'grok',
    name: 'Grok',
    models: [],
    hostModelRouting: { protocols: ['openai-responses' as const] },
  };

  it.each([
    { engine: byokRelayEngine, hostProviderId: 'byok-claude-code', modelId: 'byok-claude-code/claude-sonnet-5-5' },
    { engine: ordinaryEngine, hostProviderId: 'xai', modelId: 'grok-4.7' },
  ])('creates the ACP task and sends the selected $hostProviderId model', async ({ engine, hostProviderId, modelId }) => {
    const providerId = pluginEngineHostRoutedProviderId(engine.key, hostProviderId);
    const activePluginEngine = resolveActivePluginEngine([engine], { providerId, modelId });
    const result = await submit({ activePluginEngine, workingDir: '' });
    expect(result.ipcCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      agentKind: 'acp', providerId, model: modelId,
    }));
    const [[created]] = result.ipcCreate.mock.calls;
    expect(result.sendMessage).toHaveBeenCalledExactlyOnceWith(
      created.id, 'hello', modelId, '', 'default', '/isolated/dialogue', [], [], expect.any(Object),
    );
  });

  it.each([
    { engine: { ...ordinaryEngine, hostModelRouting: { protocols: ['openai-chat' as const] } }, hostProviderId: 'xai', modelId: 'grok-4.7' },
    { engine: { ...byokRelayEngine, hostModelRouting: undefined }, hostProviderId: 'xai', modelId: 'grok-4.7' },
    { engine: ordinaryEngine, hostProviderId: 'byok-claude-code', modelId: 'byok-claude-code/claude-sonnet-5-5' },
  ])('does not resolve $engine.name for $hostProviderId without its matching capability', ({ engine, hostProviderId, modelId }) => {
    expect(resolveActivePluginEngine([engine], {
      providerId: pluginEngineHostRoutedProviderId(engine.key, hostProviderId),
      modelId,
    })).toBeNull();
  });
});

describe('first message to another computer keeps what the user typed', () => {
  const composerSource: ComposerSource = {
    text: { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'composerQuote', attrs: { text: 'quoted', sourcePath: null, startLine: null, endLine: null } },
      { type: 'text', text: 'typed words' },
    ] }] },
    voiceDictation: true,
  };
  const message = '> <!-- cindy-composer-quote -->\n> quoted\n\ntyped words';

  it.each([undefined, syntheticPluginEngine])('sends it directly and saves the original with the new task (engine: %s)', async activePluginEngine => {
    const previews: Array<Parameters<typeof previewRemoteCreation>[0]> = [];
    const result = await submit({ message, composerSource, activePluginEngine, deviceId: 'task-computer',
      providers: [provider('source-fixture', ['medium'])], providerId: 'source-fixture',
      workingDir: '/fixture/repo', onPreview: params => { previews.push(params); } });
    expect(result.errors).toEqual([]);
    expect(result.setPending).not.toHaveBeenCalled();
    expect(previews).toMatchObject([{ composerSource }]);
    expect(JSON.stringify(previews[0]!.createArgs)).not.toContain('composerSource');
    expect(result.sendMessage.mock.calls[0]?.[8]).toMatchObject({ composerSource });
    expect(JSON.stringify(result.invokeRemote.mock.calls)).not.toContain('composerSource');
  });

  it.each([undefined, syntheticPluginEngine])('hands the original to the task page when collaboration starts first (engine: %s)', async activePluginEngine => {
    const result = await submit({ message, composerSource, activePluginEngine, deviceId: 'task-computer',
      providers: [provider('source-fixture', ['medium'])], providerId: 'source-fixture',
      workingDir: '/fixture/repo', collab: { enabled: true, worker: 'codex' } });
    expect(result.errors).toEqual([]);
    expect(result.setPending).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({ composerSource: expect.objectContaining(composerSource) }));
  });
});

describe('plugin engine draft collaboration', () => {
  it.each([null, '/cindy:cindy-plugin-creator hello'])('delivers remote plugin pending text without a stale built-in lookup (%s)', async rewritten => {
    const message = '/cindy-plugin-creator hello';
    const result = await submit({ activePluginEngine: syntheticPluginEngine,
      deviceId: 'task-computer', workingDir: '/fixture/repo',
      collab: { enabled: true, worker: 'codex' }, message,
      builtInSkillIntent: { name: 'cindy-plugin-creator', commandName: 'cindy-plugin-creator' },
    });
    expect(result.errors).toEqual([]);
    expect(result.setPending).toHaveBeenCalledOnce();
    const [sessionId, pending] = result.setPending.mock.calls[0];
    expect(pending.remoteCollab.deviceId).toBe('task-computer');
    const finished = Promise.withResolvers<void>();
    const send = vi.fn(async () => true);
    const rewriteBuiltIn = vi.fn(async () => rewritten);
    const enable = vi.fn(async () => ({ ok: true }));
    const errors = vi.fn();
    const env = {
      sessionId, session: { id: sessionId, agentKind: 'acp', workingDir: '/fixture/repo',
        model: syntheticPluginEngine.modelId, effort: syntheticPluginEngine.effort, permissionMode: 'default' },
      awaitingCreation: false, creationPreview: null, worktreeCreation: undefined, historyLoaded: true,
      pendingConsumedRef: { current: false }, consumePending: () => pending,
      getDataOwnerGeneration: () => 1, isDataOwnerGenerationCurrent: () => true,
      setRemoteHandoffPreparing: (id: string, preparing: boolean) => { if (id === sessionId && !preparing) finished.resolve(); },
      consumePendingRemoteCollab: enable, sessionsStore: { refreshInBackground: vi.fn() },
      revealOrcaWorkersTab: async () => undefined, log: { warn: vi.fn(), error: errors },
      deliverRecoverableHandoff: async (_id: string, deliver: () => Promise<boolean>) => deliver(),
      createRecoveredRemoteOptimisticFailureHandler: vi.fn(() => vi.fn()), restoreComposerSource,
      remoteProjectsStore,
      flushComposerDraft: vi.fn(),
      sendMessage: send, dispatchDeferredUiAssignment: async () => undefined,
      readSendFollowCancelGeneration: () => 0, requestFollowLatest: vi.fn(),
      restoreRemoteOptimisticDraft: vi.fn(), plainTextToTiptapDoc, rebaseInlineRangesAfterSlashCommandRewrite,
      PI_RUNTIME_SKILL_RETRY_DELAYS_MS: [], dbToMakerAgentKind, remoteDeviceId: 'task-computer',
      window: { electronAPI: {} }, CINDY_MAKE_ENABLED: true,
      rewriteBuiltInSkillDraftForSend: rewriteBuiltIn,
      allCommandsRef: { current: [] }, allCommandsSessionIdRef: { current: sessionId }, getHelpCommandsSnapshot: async () => [],
      reconcilePiRuntimeCommandForDispatch, reconcilePiRuntimeCommandForSessionDispatch, rewriteAgentSkillInvocationForDispatch,
      t: (key: string) => key, toast: { error: errors },
    };
    const context = { ...env,
      maybeDispatchDesktopSlashCommand: runInNewContext(sessionExecutable('dispatch'), env),
    };
    runInNewContext(sessionExecutable('pending'), context)();
    await finished.promise;
    expect(errors).not.toHaveBeenCalled();
    expect(rewriteBuiltIn).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0].slice(0, 5)).toEqual([message, syntheticPluginEngine.modelId,
      syntheticPluginEngine.effort, 'default', '/fixture/repo']);
    expect(enable.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
  });

  it('flushes draft, preserves attachments, and consumes recoverable handoff when local team pending send is rejected', async () => {
    const sessionId = 'local-team-rejected-handoff';
    const croppedFile: AttachedFile = {
      id: 'crop-handoff-1',
      name: 'secret.png',
      path: '/tmp/secret.png',
      ext: '.png',
      size: 120,
      category: 'image',
      mimeType: 'image/png',
      annotationStrokes: [
        { kind: 'rect', points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.6 }] },
        { kind: 'crop', points: [{ x: 0.3, y: 0.2 }, { x: 0.7, y: 0.8 }] },
      ],
    };
    const pending = {
      text: 'inspect cropped area',
      files: [croppedFile],
      createdAt: 1730000000000,
      newTaskTeam: { hostDeviceId: null, members: [], draft: { members: [] } },
    };
    const finished = Promise.withResolvers<void>();
    const flushComposerDraft = vi.fn();
    const restoreRemoteOptimisticDraft = vi.fn();
    const deliverRecoverableHandoff = vi.fn(
      async (_id: string, deliver: () => Promise<boolean> | boolean) => deliver(),
    );
    const restoreRecoverableHandoff = vi.fn();
    const releaseLeadInput = vi.fn();
    const send = vi.fn(async () => false);
    const errors = vi.fn();
    const env = {
      sessionId,
      session: {
        id: sessionId,
        agentKind: 'codex',
        workingDir: '/fixture/repo',
        model: 'gpt-5.4',
        effort: 'medium',
        permissionMode: 'default',
      },
      awaitingCreation: false,
      creationPreview: null,
      historyLoaded: true,
      pendingConsumedRef: { current: false },
      consumePending: () => pending,
      getDataOwnerGeneration: () => 1,
      isDataOwnerGenerationCurrent: () => true,
      worktreeCreationStore,
      restoreRecoverableHandoff,
      setRemoteHandoffPreparing: (id: string, preparing: boolean) => { if (id === sessionId && !preparing) finished.resolve(); },
      startNewTaskTeam: vi.fn(async () => ({ workerSessionId: 'worker-1' })),
      orcaTeamEnableRuns: {
        captureLeadInputAcceptance: () => vi.fn(),
        captureLeadInputRejection: () => releaseLeadInput,
      },
      revealOrcaWorkersTab: async () => undefined,
      log: { warn: vi.fn(), error: errors },
      deliverRecoverableHandoff,
      createRecoveredRemoteOptimisticFailureHandler: vi.fn(() => vi.fn()), restoreComposerSource,
      remoteProjectsStore,
      flushComposerDraft,
      restoreRemoteOptimisticDraft,
      plainTextToTiptapDoc,
      rebaseInlineRangesAfterSlashCommandRewrite,
      sendMessage: send,
      dispatchDeferredUiAssignment: vi.fn(),
      readSendFollowCancelGeneration: () => 0,
      requestFollowLatest: vi.fn(),
      PI_RUNTIME_SKILL_RETRY_DELAYS_MS: [],
      dbToMakerAgentKind,
      remoteDeviceId: null,
      window: { electronAPI: {} },
      CINDY_MAKE_ENABLED: true,
      allCommandsRef: { current: [] },
      allCommandsSessionIdRef: { current: sessionId },
      getHelpCommandsSnapshot: async () => [],
      reconcilePiRuntimeCommandForDispatch,
      reconcilePiRuntimeCommandForSessionDispatch,
      rewriteAgentSkillInvocationForDispatch,
      t: (key: string) => key,
      toast: { error: errors },
    };
    const context = {
      ...env,
      maybeDispatchDesktopSlashCommand: runInNewContext(sessionExecutable('dispatch'), env),
    };
    runInNewContext(sessionExecutable('pending'), context)();
    await finished.promise;

    expect(errors).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
    expect(flushComposerDraft).toHaveBeenCalledExactlyOnceWith(sessionId);
    expect(restoreRemoteOptimisticDraft).toHaveBeenCalledExactlyOnceWith(
      sessionId,
      expect.objectContaining({
        clientId: `pending-handoff:${pending.createdAt}`,
        attachments: [croppedFile],
      }),
    );
    expect(flushComposerDraft.mock.invocationCallOrder[0]).toBeLessThan(
      restoreRemoteOptimisticDraft.mock.invocationCallOrder[0],
    );
    expect(deliverRecoverableHandoff).toHaveBeenCalledTimes(2);
    expect(await deliverRecoverableHandoff.mock.results[1]!.value).toBe(true);
  });

  it('defers remote non-team collaboration assignment until onRemoteAccepted fires', async () => {
    const sessionId = 'remote-collab-defer-assignment';
    const deferredUiAssignment = {
      workerSessionId: 'worker-remote-1',
      initialTask: 'Inspect remote output',
      snapshotBeforeMs: 1_000,
      deviceId: 'task-computer',
    };
    const pending = {
      text: 'check cropped image',
      files: [],
      createdAt: 1730000000001,
      remoteCollab: {
        deviceId: 'task-computer',
        options: { workerAgent: 'codex', deferDelegateTask: true, delegateTask: 'Inspect remote output' },
      },
    };
    const finished = Promise.withResolvers<void>();
    const dispatchDeferredUiAssignment = vi.fn(async () => undefined);
    const send = vi.fn(async (..._args: unknown[]) => true);
    const errors = vi.fn();
    const env = {
      sessionId,
      session: {
        id: sessionId,
        agentKind: 'codex',
        workingDir: '/fixture/repo',
        model: 'gpt-5.4',
        effort: 'medium',
        permissionMode: 'default',
      },
      awaitingCreation: false,
      creationPreview: null,
      historyLoaded: true,
      pendingConsumedRef: { current: false },
      consumePending: () => pending,
      getDataOwnerGeneration: () => 1,
      isDataOwnerGenerationCurrent: () => true,
      setRemoteHandoffPreparing: (id: string, preparing: boolean) => { if (id === sessionId && !preparing) finished.resolve(); },
      consumePendingRemoteCollab: vi.fn(async () => ({ ok: true, deferredUiAssignment })),
      sessionsStore: { refreshInBackground: vi.fn() },
      revealOrcaWorkersTab: async () => undefined,
      log: { warn: vi.fn(), error: errors },
      deliverRecoverableHandoff: async (_id: string, deliver: () => Promise<boolean>) => deliver(),
      createRecoveredRemoteOptimisticFailureHandler: vi.fn(() => vi.fn()), restoreComposerSource,
      remoteProjectsStore,
      flushComposerDraft: vi.fn(),
      restoreRemoteOptimisticDraft: vi.fn(),
      plainTextToTiptapDoc,
      rebaseInlineRangesAfterSlashCommandRewrite,
      sendMessage: send,
      dispatchDeferredUiAssignment,
      readSendFollowCancelGeneration: () => 0,
      requestFollowLatest: vi.fn(),
      PI_RUNTIME_SKILL_RETRY_DELAYS_MS: [],
      dbToMakerAgentKind,
      remoteDeviceId: 'task-computer',
      window: { electronAPI: {} },
      CINDY_MAKE_ENABLED: true,
      allCommandsRef: { current: [] },
      allCommandsSessionIdRef: { current: sessionId },
      getHelpCommandsSnapshot: async () => [],
      reconcilePiRuntimeCommandForDispatch,
      reconcilePiRuntimeCommandForSessionDispatch,
      rewriteAgentSkillInvocationForDispatch,
      t: (key: string) => key,
      toast: { error: errors },
    };
    const context = {
      ...env,
      maybeDispatchDesktopSlashCommand: runInNewContext(sessionExecutable('dispatch'), env),
    };
    runInNewContext(sessionExecutable('pending'), context)();
    await finished.promise;

    expect(errors).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
    expect(dispatchDeferredUiAssignment).not.toHaveBeenCalled();
    const sendOpts = send.mock.calls[0]?.[7] as { onRemoteAccepted?: () => void } | undefined;
    expect(typeof sendOpts?.onRemoteAccepted).toBe('function');
    sendOpts?.onRemoteAccepted?.();
    expect(dispatchDeferredUiAssignment).toHaveBeenCalledExactlyOnceWith(sessionId, deferredUiAssignment);
  });
  it('exposes the existing collaboration control for an eligible plugin engine', () => {
    const patchCollab = vi.fn();
    const control = runInNewContext(executable('collaboration'), {
      collabPolicyEligible: true, activePluginEngine: syntheticPluginEngine,
      effectiveCollab: { enabled: false, worker: 'codex' }, collabPolicy: { enabled: true },
      patchCollab, setCreateWorkerOpen: vi.fn(), t: (key: string) => key,
    });
    expect(control).toMatchObject({ enabled: false, worker: 'codex', disabled: false });
    control.onChange({ enabled: true, worker: 'codex' });
    expect(patchCollab).toHaveBeenCalledWith({ enabled: true, worker: 'codex' });
  });

  it.each(['', '/fixture/repo'])('creates the selected ACP Lead and enables collaboration before first send (%s)', async workingDir => {
    const workerModel = 'gpt-6.1-sol';
    const workerProvider = { ...buildUserProvider({ id: 'collab-codex', name: 'Codex fixture',
      runtimes: { codex: { baseUrl: 'https://models.example.invalid/v1',
        wireProtocol: 'openai-responses', models: [{ id: workerModel, name: workerModel }],
      } },
    }), connected: true } as ProviderView;
    const result = await submit({ activePluginEngine: syntheticPluginEngine, workingDir,
      providers: [workerProvider],
      collab: { enabled: true, worker: 'codex', workerConfig: {
        role: 'developer', model: workerModel, providerId: workerProvider.id, initialTask: 'Reply OK',
      } }, message: '/engine-command hello',
    });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'acp', providerId: syntheticPluginEngine.engine.providerId,
      model: syntheticPluginEngine.modelId, effort: syntheticPluginEngine.effort,
    }));
    const id = result.ipcCreate.mock.calls[0][0].id;
    expect(result.enableOrca).toHaveBeenCalledWith(id, expect.objectContaining({
      workerAgent: 'codex', model: workerModel, providerId: workerProvider.id, delegateTask: 'Reply OK', deferDelegateTask: true,
    }));
    expect(result.sendMessage).toHaveBeenCalledWith(id, '/engine-command hello',
      syntheticPluginEngine.modelId, syntheticPluginEngine.effort, 'default',
      workingDir || '/isolated/dialogue', [], [], expect.any(Object));
    expect(result.enableOrca.mock.invocationCallOrder[0]).toBeLessThan(result.sendMessage.mock.invocationCallOrder[0]);
    expect(result.checkAndConfirm).not.toHaveBeenCalled();
  });

  it.each([
    { remoteHostId: 'ssh-host', workingDir: '/remote/project ', expected: '/remote/project ' },
    { remoteHostId: 'ssh-host', workingDir: '/remote/project', expected: '/remote/project' },
    { remoteHostId: 'ssh-host', workingDir: ' /remote/project ', expected: '/remote/project' },
    { remoteHostId: undefined, workingDir: '/local/project ', expected: '/local/project' },
  ])('uses the selected directory "$workingDir" for a plugin engine task on $remoteHostId', async ({ expected, ...options }) => {
    const result = await submit({ activePluginEngine: syntheticPluginEngine, ...options });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      agentKind: 'acp', workspaceKind: 'project', workingDir: expected,
    }));
    expect(result.sendMessage.mock.calls[0][5]).toBe(expected);
  });

  it.each([
    { enabled: true, loading: true }, { enabled: false }, { enabled: true, unavailable: true },
  ])('does not silently submit a solo plugin task when policy blocks collaboration: %j', async collabPolicy => {
    const result = await submit({ activePluginEngine: syntheticPluginEngine,
      collab: { enabled: true, worker: 'codex' }, collabPolicy: {
        ...collabPolicy, refresh: async () => collabPolicy,
      },
    });
    expect(result.ipcCreate).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.toastWarning).toHaveBeenCalled();
  });

  it('keeps the selected plugin engine location when creating the Lead', async () => {
    const result = await submit({ activePluginEngine: {
      ...syntheticPluginEngine, engine: { ...syntheticPluginEngine.engine, deviceId: 'engine-computer' },
    }, collab: { enabled: true, worker: 'codex' } });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'acp', agentDeviceId: 'engine-computer', providerId: syntheticPluginEngine.engine.providerId,
    }));
    expect(result.enableOrca).toHaveBeenCalledOnce();
    expect(result.sendMessage).toHaveBeenCalledOnce();
  });

  it('starts collaboration after checkout and sends the plugin Lead in the worktree', async () => {
    const result = await submit({ activePluginEngine: syntheticPluginEngine,
      collab: { enabled: true, worker: 'codex' }, worktree: { enabled: true, sourceBranch: 'main' },
    });
    expect(result.errors).toEqual([]);
    expect(result.createWorktree).toHaveBeenCalledOnce();
    expect(result.enableOrca).toHaveBeenCalledOnce();
    expect(result.createWorktree.mock.invocationCallOrder[0]).toBeLessThan(result.enableOrca.mock.invocationCallOrder[0]);
    expect(result.enableOrca.mock.invocationCallOrder[0]).toBeLessThan(result.sendMessage.mock.invocationCallOrder[0]);
    expect(result.sendMessage).toHaveBeenCalledWith(expect.any(String), 'hello',
      syntheticPluginEngine.modelId, syntheticPluginEngine.effort, 'default',
      '/fixture/repo/.cindy-worktrees/creator', [], [], expect.any(Object));
  });

  it('reports enableOrca failure before continuing with the selected plugin Lead', async () => {
    const result = await submit({ activePluginEngine: syntheticPluginEngine,
      collab: { enabled: true, worker: 'codex' }, collabFailure: true,
    });
    expect(result.enableOrca).toHaveBeenCalledOnce();
    expect(result.toastError).toHaveBeenCalledWith('collaboration failed');
    expect(result.sendMessage).toHaveBeenCalledOnce();
  });

  it('keeps plugin slash commands raw after switching from a built-in skill draft', async () => {
    const result = await submit({ activePluginEngine: syntheticPluginEngine,
      collab: { enabled: true, worker: 'codex' }, message: '/cindy-plugin-creator hello',
      builtInSkillIntent: { name: 'cindy-plugin-creator', commandName: 'cindy-plugin-creator' },
    });
    expect(result.errors).toEqual([]);
    expect(result.listAgentSkills).not.toHaveBeenCalled();
    expect(result.sendMessage).toHaveBeenCalledOnce();
    expect(result.sendMessage.mock.calls[0][1]).toBe('/cindy-plugin-creator hello');
  });
});

describe.each([
  { writableDirs: [] },
  { writableDirs: ['/fixture/extra'] },
])('first send with writable directories $writableDirs', ({ writableDirs }) => {
  it.each([
    { workingDir: '/remote/project', remoteHostId: 'ssh-host', expected: 'ssh-host' },
    { workingDir: '/fixture/repo', remoteHostId: undefined, expected: null },
    { workingDir: '', remoteHostId: 'ssh-host', expected: null },
  ])('sets the host before sending in "$workingDir" with host $remoteHostId', async ({ workingDir, remoteHostId, expected }) => {
    const result = await submit({ workingDir, remoteHostId, writableDirs });
    const { setSessionRuntime } = result.environment.makerChatStore;
    expect(result.errors).toEqual([]);
    expect(result.sendMessage).toHaveBeenCalledOnce();
    expect(setSessionRuntime).toHaveBeenCalledOnce();
    expect(setSessionRuntime).toHaveBeenCalledWith(
      result.sendMessage.mock.calls[0][0], expect.objectContaining({ remoteHostId: expected }),
    );
    expect(setSessionRuntime).toHaveBeenCalledBefore(result.sendMessage);
  });
});

describe('local worktree project selection', () => {
  it.each([
    ['send', 'apps/first', true],
    ['send', 'apps/second', false],
    ['goal', 'apps/first', false],
  ] as const)('keeps the selected directory for %s in %s (on demand: %s)', async (entry, subdir, onDemand) => {
    const workingDir = `/fixture/repo/${subdir}`;
    const result = await submit({
      entry, workingDir, worktree: { enabled: true, sourceBranch: 'feature/marker', onDemand },
    });
    expect(result.errors).toEqual([]);
    expect(result.ipcCreate).toHaveBeenCalledWith(expect.objectContaining({ workingDir, workspaceKind: 'project' }));
    expect(result.createWorktree).toHaveBeenCalledWith(expect.objectContaining({
      baseRepo: '/fixture/repo', sourceBranch: 'feature/marker', ...(onDemand && { onDemand: true }),
    }));
    expect(result.environment.sessionsStore.patchLocal).toHaveBeenCalledWith('created', {
      workingDir: '/fixture/repo/.cindy-worktrees/creator',
    });
    if (entry === 'send') expect(result.sendMessage.mock.calls[0][5]).toBe('/fixture/repo/.cindy-worktrees/creator');
    else expect(result.setGoal).toHaveBeenCalledOnce();
  });

  it('keeps the plugin checkout rooted at the repository and identifies the selected subdirectory separately', async () => {
    const workingDir = '/fixture/repo/apps/first';
    const result = await submit({
      workingDir, activePluginEngine: syntheticPluginEngine, worktree: { enabled: true, sourceBranch: 'feature/marker' },
    });
    expect(result.ipcCreate.mock.calls[0][0]).toMatchObject({
      workingDir: '/fixture/repo', localPluginWorktree: { sourceDir: workingDir, sourceBranch: 'feature/marker' },
    });
    expect(result.sendMessage.mock.calls[0][5]).toBe('/fixture/repo/.cindy-worktrees/creator');
  });
});

describe('local plugin engine worktree submission', () => {
  it('waits for the selected branch checkout before sending in the returned task directory', async () => {
    const entered = Promise.withResolvers<void>();
    const checkout = Promise.withResolvers<void>();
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
    expect(result.clearDraft).toHaveBeenCalledExactlyOnceWith('fixture', { reason: 'sent' });
    expect(result.environment.rememberCreatedWorkspace).toHaveBeenCalledOnce();
    expect(result.environment.navigate).toHaveBeenCalledWith(`/cc-agent/${created.id}`, expect.any(Object));
    expect(result.environment.worktreeCreationStore.set).toHaveBeenCalledWith(
      created.id,
      expect.objectContaining({ status: 'creating', name: 'creator' }),
    );
    expect(result.environment.worktreeCreationStore.clear).toHaveBeenCalledWith(created.id);
  });

  it('retains the composer text, attachments and permission when checkout fails', async () => {
    const file: AttachedFile = { id: 'fixture-file', name: 'notes.txt', path: '/fixture/notes.txt',
      ext: 'txt', size: 4, category: 'text', mimeType: 'text/plain' };
    const result = await submit({
      activePluginEngine: syntheticPluginEngine, message: 'Read marker.txt', files: [file],
      permissionModeOverride: 'bypassPermissions',
      submittedPermissionMode: 'bypassPermissions',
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
    expect(result.environment.worktreeCreationStore.set).toHaveBeenCalledWith(
      'remote-created',
      expect.objectContaining({ status: 'creating', name: 'creator' }),
    );
    expect(result.environment.worktreeCreationStore.clear).toHaveBeenCalledWith('remote-created');
  });

  it('blocks a checked worktree whose source branch is not ready instead of sending in the repo', async () => {
    const result = await submit({ activePluginEngine: syntheticPluginEngine,
      worktree: { enabled: true, sourceBranch: '', branchPreferenceReady: false } });
    expect(result.toastError).toHaveBeenCalledWith('ccAgent.draft.deviceStillLoading');
    expect(result.ipcCreate).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
  });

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
    fastMode: false,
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

  it('preserves merged modelGroup and sourcePinned when onSelectEffort adjusts only effort on the active plugin engine (local and controlled)', () => {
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
      draft: localDraft,
      dlPluginEngine: null,
      pluginEngineConfigFields,
      withPluginEngineConfig,
      savedPluginEngineSelection: draftEffort.savedPluginEngineSelection,
      readPluginEngineCatalogues: vi.fn(),
      setAlternateModel: vi.fn(),
      forgetRemoteAlternateDraftModel: vi.fn(),
      getDraft: () => localDraft,
      rebaseDraftFromStorage: () => localDraft,
      isDraftSourcePinned: draftStore.isDraftSourcePinned,
      patchDraft: localPatchDraft,
      updatePluginEngineEffortIfCurrent: (selection: PluginEngineSelection) => {
        const previous = localDraft.pluginEngine;
        if (
          previous?.providerId !== selection.providerId
          || (previous.deviceId ?? null) !== (selection.deviceId ?? null)
          || previous.modelId !== selection.modelId
        ) {
          return false;
        }
        const effort = selection.effort ?? previous.effort;
        localPatchDraft({ pluginEngine: { ...previous, ...(effort ? { effort } : {}) } });
        return true;
      },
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
      activeRestoredWorkdir: null,
      setRestoredWorkdirModel: vi.fn(),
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

    let localDraftCopy = {
      modelGroup: { type: 'route' as const, id: 'local-only-group' },
      sourcePinned: false,
      agentDeviceId: null,
      agentDeviceName: null,
    };
    let remoteSel: { deviceId: string; selection: PluginEngineSelection; manual?: boolean } | null = {
      deviceId: 'task-b',
      selection: { providerId: 'acp-plugin:agy-plugin:agy', modelId: 'gemini-3-pro', effort: 'medium' },
    };
    let remoteModelGroup: { deviceId: string; selection: { type: 'route'; id: string } | null; manual?: boolean } | null = {
      deviceId: 'task-b',
      selection: { type: 'route', id: 'src:antigravity|gemini-3-pro' },
    };
    const remotePatchDraft = vi.fn((patch: Record<string, unknown>) => {
      localDraftCopy = { ...localDraftCopy, ...patch };
    });
    const setRemoteDraftPluginEngine = vi.fn(
      (next: typeof remoteSel | ((prev: typeof remoteSel) => typeof remoteSel)) => {
        remoteSel = typeof next === 'function' ? next(remoteSel) : next;
      },
    );
    const setRemoteDraftModelGroup = vi.fn(
      (next: typeof remoteModelGroup | ((prev: typeof remoteModelGroup) => typeof remoteModelGroup)) => {
        remoteModelGroup = typeof next === 'function' ? next(remoteModelGroup) : next;
      },
    );
    const remoteInvoke = vi.fn(async () => undefined);
    const forgetRemoteDraftDefaults = vi.fn();
    const dlRuntimeTouchedRef = { current: false };
    const buildControlledProps = runInNewContext(executable('pluginEnginesProps'), {
      pluginEnginesAllowed: false,
      controlledPluginEnginesAllowed: true,
      effectiveDeviceLinkDeviceId: 'task-b',
      pluginEngineList: [],
      pluginEngineDevices: [],
      pluginEngineChoices: [activePluginEngine.engine],
      activePluginEngine: null,
      draft: localDraftCopy,
      pinnedRemotePluginEngine: null,
      dlPluginEngine: remoteSel.selection,
      pluginEngineConfigFields,
      withPluginEngineConfig,
      savedPluginEngineSelection: draftEffort.savedPluginEngineSelection,
      readPluginEngineCatalogues: vi.fn(),
      setAlternateModel: vi.fn(),
      forgetRemoteAlternateDraftModel: vi.fn(),
      forgetRemoteDraftDefaults,
      window: { electronAPI: { deviceLink: { invoke: remoteInvoke } } },
      rebaseDraftFromStorage: () => localDraftCopy,
      patchDraft: remotePatchDraft,
      getDraftPermissionPreference: () => 'default',
      isPluginEnginePermissionModeId: () => true,
      setDlSel: vi.fn(),
      dlSeedKeyRef: { current: null },
      dlSeedCapabilitiesRef: { current: null },
      dlRuntimeTouchedRef,
      dlExplicitChoiceRef: { current: false },
      setRemoteDraftPluginEngine,
      setRemoteDraftModelGroup,
      remoteDraftPermissionForDevice: null,
      remoteDraftPermissionRef: { current: null },
      localModelGroupsRef: { current: { allowed: false, config: { routes: [], sourceRoutes: [] } } },
      resolveDraftPluginSourceRoute,
      rememberLocalWorkdirModelChoice: vi.fn(),
      clearPendingLocalWorkdirModelRestore: vi.fn(),
      activeRestoredWorkdir: null,
      setRestoredWorkdirModel: vi.fn(),
      markDraftSelectionEdited: vi.fn(),
      NEW_MAKER_DRAFT_KEY: 'fixture',
      dataOwnerGeneration: 1,
      catalogDeviceId: 'task-b',
    });
    const controlledProps = buildControlledProps();
    expect(controlledProps.active).toEqual(remoteSel.selection);
    controlledProps.onSelectEffort({
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-3-pro',
      effort: 'high',
    });
    expect(remoteSel?.selection.effort).toBe('high');
    expect(remoteModelGroup?.selection).toEqual({ type: 'route', id: 'src:antigravity|gemini-3-pro' });
    expect(localDraftCopy.modelGroup).toEqual({ type: 'route', id: 'local-only-group' });
    expect(localDraftCopy.sourcePinned).toBe(false);
    expect(remotePatchDraft).not.toHaveBeenCalled();
    expect(remoteInvoke).toHaveBeenCalledWith('task-b', 'maker:apply-new-maker-draft-pref', [{
      agent: 'acp',
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-3-pro',
      active: true,
      effort: 'high',
    }]);

    remoteInvoke.mockClear();
    controlledProps.onSelect({
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-3-pro',
      effort: 'low',
    });
    expect(remoteModelGroup?.selection).toBeNull();
    expect(localDraftCopy.modelGroup).toEqual({ type: 'route', id: 'local-only-group' });
    expect(localDraftCopy.sourcePinned).toBe(false);
    expect(remotePatchDraft).not.toHaveBeenCalled();
    expect(remoteInvoke).toHaveBeenCalledWith('task-b', 'maker:apply-new-maker-draft-pref', [{
      agent: 'acp',
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-3-pro',
      active: true,
      effort: 'low',
    }]);

    const buildModelGroupsProps = (
      dlPluginEngine: PluginEngineSelection | null,
      dlGroup: { type: 'route'; id: string } | null = null,
    ) =>
      runInNewContext(executable('modelGroupsProps'), {
          pluginEngineConfigFields,
          withPluginEngineConfig,
        modelGroupsAllowed: true,
        modelGroupsConfig: { routes: [], sourceRoutes: [] },
        effectiveDisplayModelGroup: null,
        navigate: vi.fn(),
        isDeviceLinkDraft: Boolean(dlPluginEngine),
        effectiveDeviceLinkDeviceId: dlPluginEngine ? 'task-b' : undefined,
        effectiveRemoteHostId: null,
        modelGroupDevices: [],
        setAlternateModel: vi.fn(),
        forgetRemoteAlternateDraftModel: vi.fn(),
        forgetRemoteDraftDefaults,
        sanitizeLocalCustomModelGroupSelection: (raw: unknown) => raw,
        sanitizeLocalDraftModelGroupSelection: (raw: unknown) => raw,
        isSharedTaskPeer: () => false,
        window: { electronAPI: { deviceLink: { invoke: remoteInvoke } } },
        dlRuntimeTouchedRef,
        setRemoteDraftPluginEngine,
        setRemoteDraftModelGroup,
        attachAlternateModelGroup: vi.fn(() => false),
        routeTaskEffortKey: null,
        routeTaskEffortValue: null,
        setRouteTaskEffort: vi.fn(),
        getDraft: () => localDraftCopy,
        patchDraft: remotePatchDraft,
        pluginEngineChoices: [],
        rebaseDraftFromStorage: draftStore.rebaseDraftFromStorage,
        sourcePinnedForRouting: runInNewContext(executable('sourcePinnedForRouting'), {
          draft: localDraftCopy,
          dlPluginEngine,
          activeDraftModelGroupSelection: dlPluginEngine ? dlGroup : localDraftCopy.modelGroup,
          isDraftSourcePinned: draftStore.isDraftSourcePinned,
        }),
        unresolvedDraftPluginEngine: false,
        rememberLocalWorkdirModelChoice: vi.fn(),
        clearPendingLocalWorkdirModelRestore: vi.fn(),
      })();
    expect(buildModelGroupsProps(remoteSel?.selection ?? null, null)?.memberPinned).toBe(true);
    expect(buildModelGroupsProps(remoteSel?.selection ?? null, { type: 'route', id: 'src:antigravity|gemini-3-pro' })?.memberPinned).toBe(false);
    expect(buildModelGroupsProps(null)?.memberPinned).toBe(false);
  });

  it('preserves legacy ACP sourcePinned on reload so ordinary send stays on Computer A', async () => {
    const storage = new Map<string, string>();
    const stubDraftStorage = () => {
      vi.stubGlobal('window', { localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      } });
    };
    stubDraftStorage();
    const ownerId = 'owner-legacy-acp-pin';
    const acpProviderId = 'acp-plugin:agy-plugin:agy';
    const acpModelId = 'gemini-3-pro';
    try {
      draftStore.__resetForTest();
      draftStore.setNewMakerDraftOwner(ownerId);
      draftStore.patchDraft({
        modelGroup: null,
        pluginEngine: {
          providerId: acpProviderId,
          deviceId: 'computer-a',
          modelId: acpModelId,
          effort: 'medium',
        },
        pluginEngineSourcePinned: true,
      });
      const storageKey = [...storage.keys()][0]!;
      const legacyRecord = JSON.parse(storage.get(storageKey)!) as Record<string, unknown>;
      legacyRecord.sourcePinned = true;
      delete legacyRecord.pluginEngineSourcePinned;
      storage.set(storageKey, JSON.stringify(legacyRecord));

      draftStore.__reloadForTest();
      draftStore.setNewMakerDraftOwner(ownerId);
      const reloaded = draftStore.getDraft();
      expect(reloaded.pluginEngine).toMatchObject({
        providerId: acpProviderId,
        deviceId: 'computer-a',
        modelId: acpModelId,
        effort: 'medium' as const,
      });
      expect(reloaded.pluginEngineSourcePinned).toBe(true);
      expect(draftStore.isDraftSourcePinned(reloaded)).toBe(true);

      const activePluginEngine = {
        ...syntheticPluginEngine,
        engine: {
          ...syntheticPluginEngine.engine,
          providerId: acpProviderId,
          deviceId: 'computer-a',
          name: 'Antigravity',
          models: [{ id: acpModelId, displayName: 'Gemini 3 Pro', efforts: ['low' as const, 'medium' as const, 'high' as const] }],
        },
        modelId: acpModelId,
        effort: 'medium' as const,
      };
      const sourceRoutes: ModelGroupsConfig = { routes: [{
        id: 'src:antigravity|gemini-3-pro',
        name: 'Gemini 3 Pro',
        strategy: 'order',
        parent: { id: 'merged-acp', name: 'Merged ACP' },
        candidates: [
          { agentKind: 'acp', providerId: acpProviderId, model: acpModelId, agentDeviceId: 'computer-b' },
          { agentKind: 'acp', providerId: acpProviderId, model: acpModelId, agentDeviceId: 'computer-a' },
        ],
      }] };
      const routePrefersB: ModelGroupResolveResult = {
        outcome: 'routed', groupName: 'Merged ACP', modelName: acpModelId, sourceName: 'Computer B',
        route: { agentKind: 'acp', providerId: acpProviderId, model: acpModelId, agentDeviceId: 'computer-b' },
        why: 'order', quota: null, trace: [], decisionId: 'prefer-computer-b',
      };
      const result = await submit({
        activePluginEngine,
        sourceRoutes,
        modelGroupRoute: routePrefersB,
        sourcePinnedDraft: reloaded,
      });
      expect(result.errors).toEqual([]);
      expect(result.environment.resolveDraftModelGroup).not.toHaveBeenCalled();
      expect(result.ipcCreate.mock.calls[0][0]).toMatchObject({
        agentKind: 'acp',
        providerId: acpProviderId,
        model: acpModelId,
        agentDeviceId: 'computer-a',
      });

      stubDraftStorage();
      storage.set(storageKey, JSON.stringify({
        ...legacyRecord,
        sourcePinned: true,
        pluginEngineSourcePinned: false,
      }));
      draftStore.__reloadForTest();
      draftStore.setNewMakerDraftOwner(ownerId);
      const explicitUnpinned = draftStore.getDraft();
      expect(explicitUnpinned.pluginEngineSourcePinned).toBe(false);
      expect(draftStore.isDraftSourcePinned(explicitUnpinned)).toBe(false);
    } finally {
      draftStore.__resetForTest();
      vi.unstubAllGlobals();
    }
  });

  it('keeps another window’s newer ACP execution computer when a stale window adjusts effort', async () => {
    const storage = new Map<string, string>();
    const stubDraftStorage = () => {
      vi.stubGlobal('window', { localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      } });
    };
    stubDraftStorage();
    const ownerId = 'owner-dual-win-acp-effort';
    const acpProviderId = 'acp-plugin:agy-plugin:agy';
    const acpModelId = 'gemini-3-pro';
    try {
      // reset-modules: isolate two independent renderer window newMakerDraft stores sharing one localStorage.
      vi.resetModules();
      const win1 = await import('../../../state/newMakerDraft');
      win1.__resetForTest();
      win1.setNewMakerDraftOwner(ownerId);
      win1.patchDraft({
        pluginEngine: {
          providerId: acpProviderId,
          deviceId: 'computer-a',
          modelId: acpModelId,
          effort: 'medium',
        },
        modelGroup: { type: 'route', id: 'src:antigravity|gemini-3-pro' },
        pluginEngineSourcePinned: false,
      });

      // reset-modules: second independent window store reading the same shared localStorage.
      vi.resetModules();
      const win2 = await import('../../../state/newMakerDraft');
      win2.setNewMakerDraftOwner(ownerId);
      expect(win2.getDraft().pluginEngine?.deviceId).toBe('computer-a');

      win2.patchDraft({
        pluginEngine: {
          providerId: acpProviderId,
          deviceId: 'computer-b',
          modelId: acpModelId,
          effort: 'low',
        },
        modelGroup: { type: 'route', id: 'src:antigravity|gemini-3-pro' },
        pluginEngineSourcePinned: false,
      });
      expect(win1.getDraft().pluginEngine?.deviceId).toBe('computer-a');

      const buildPropsForStore = (store: typeof win1, displayedDeviceId: string) => {
        const activePluginEngine = {
          ...syntheticPluginEngine,
          engine: {
            ...syntheticPluginEngine.engine,
            providerId: acpProviderId,
            deviceId: displayedDeviceId,
          },
          modelId: acpModelId,
          effort: store.getDraft().pluginEngine?.effort ?? 'medium',
        };
        return runInNewContext(executable('pluginEnginesProps'), {
          pluginEnginesAllowed: true,
          controlledPluginEnginesAllowed: false,
          effectiveDeviceLinkDeviceId: null,
          pluginEngineList: [activePluginEngine.engine],
          pluginEngineDevices: [],
          pluginEngineChoices: [activePluginEngine.engine],
          activePluginEngine,
          draft: store.getDraft(),
          dlPluginEngine: null,
          pluginEngineConfigFields,
          withPluginEngineConfig,
          savedPluginEngineSelection: draftEffort.savedPluginEngineSelection,
          readPluginEngineCatalogues: vi.fn(),
          setAlternateModel: vi.fn(),
          forgetRemoteAlternateDraftModel: vi.fn(),
          getDraft: store.getDraft,
          rebaseDraftFromStorage: store.rebaseDraftFromStorage,
          isDraftSourcePinned: store.isDraftSourcePinned,
          patchDraft: store.patchDraft,
          updatePluginEngineEffortIfCurrent: store.updatePluginEngineEffortIfCurrent,
          getDraftPermissionPreference: store.getDraftPermissionPreference,
          isPluginEnginePermissionModeId: () => true,
          setDlSel: vi.fn(),
          dlSeedKeyRef: { current: null },
          dlSeedCapabilitiesRef: { current: null },
          dlRuntimeTouchedRef: { current: false },
          dlExplicitChoiceRef: { current: false },
          setRemoteDraftPluginEngine: vi.fn(),
          remoteDraftPermissionForDevice: null,
          remoteDraftPermissionRef: { current: null },
          localModelGroupsRef: { current: { allowed: false, config: { routes: [] } } },
          resolveDraftPluginSourceRoute,
          rememberLocalWorkdirModelChoice: vi.fn(),
          clearPendingLocalWorkdirModelRestore: vi.fn(),
          activeRestoredWorkdir: null,
          setRestoredWorkdirModel: vi.fn(),
        })();
      };

      const win1Props = buildPropsForStore(win1, 'computer-a');
      win1Props.onSelectEffort({
        providerId: acpProviderId,
        deviceId: 'computer-a',
        modelId: acpModelId,
        effort: 'high',
      });

      draftStore.__reloadForTest();
      draftStore.setNewMakerDraftOwner(ownerId);
      expect(draftStore.getDraft().pluginEngine).toMatchObject({
        providerId: acpProviderId,
        deviceId: 'computer-b',
        modelId: acpModelId,
        effort: 'low',
      });
      expect(win1.getDraft().pluginEngine?.deviceId).toBe('computer-b');

      const win2Props = buildPropsForStore(win2, 'computer-b');
      win2Props.onSelectEffort({
        providerId: acpProviderId,
        deviceId: 'computer-b',
        modelId: acpModelId,
        effort: 'high',
      });
      draftStore.__reloadForTest();
      draftStore.setNewMakerDraftOwner(ownerId);
      expect(draftStore.getDraft().pluginEngine).toMatchObject({
        providerId: acpProviderId,
        deviceId: 'computer-b',
        modelId: acpModelId,
        effort: 'high',
      });
      expect(draftStore.getDraft().modelGroup).toEqual({ type: 'route', id: 'src:antigravity|gemini-3-pro' });
      expect(draftStore.getDraft().pluginEngineSourcePinned).toBe(false);
    } finally {
      draftStore.__resetForTest();
      vi.unstubAllGlobals();
    }
  });

  it('skips merged-route onAttach when stale Window 1 effort adjustment is rejected by another window’s pinned Computer B', async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('window', { localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    } });
    const ownerId = 'owner-dual-win-merged-acp-attach';
    const acpProviderId = 'acp-plugin:agy-plugin:agy';
    const acpModelId = 'gemini-3-pro';
    const routeId = 'src:antigravity|gemini-3-pro';
    try {
      // reset-modules: isolate Window 1 newMakerDraft store on shared localStorage.
      vi.resetModules();
      const win1 = await import('../../../state/newMakerDraft');
      win1.__resetForTest();
      win1.setNewMakerDraftOwner(ownerId);
      win1.patchDraft({
        pluginEngine: {
          providerId: acpProviderId,
          deviceId: 'computer-a',
          modelId: acpModelId,
          effort: 'medium',
        },
        modelGroup: { type: 'route', id: routeId },
        pluginEngineSourcePinned: false,
      });

      // reset-modules: isolate Window 2 newMakerDraft store reading the same localStorage.
      vi.resetModules();
      const win2 = await import('../../../state/newMakerDraft');
      win2.setNewMakerDraftOwner(ownerId);

      win2.patchDraft({
        pluginEngine: {
          providerId: acpProviderId,
          deviceId: 'computer-b',
          modelId: acpModelId,
          effort: 'low',
        },
        modelGroup: null,
        pluginEngineSourcePinned: true,
      });
      expect(win1.getDraft().pluginEngine?.deviceId).toBe('computer-a');

      const buildDraftHandlers = (store: typeof win1, displayedDeviceId: string) => {
        const activePluginEngine = {
          ...syntheticPluginEngine,
          engine: {
            ...syntheticPluginEngine.engine,
            providerId: acpProviderId,
            deviceId: displayedDeviceId,
          },
          modelId: acpModelId,
          effort: store.getDraft().pluginEngine?.effort ?? 'medium',
        };
        const pluginEngines = runInNewContext(executable('pluginEnginesProps'), {
          pluginEnginesAllowed: true,
          controlledPluginEnginesAllowed: false,
          effectiveDeviceLinkDeviceId: null,
          pluginEngineList: [activePluginEngine.engine],
          pluginEngineDevices: [],
          pluginEngineChoices: [activePluginEngine.engine],
          activePluginEngine,
          draft: store.getDraft(),
          dlPluginEngine: null,
          pluginEngineConfigFields,
          withPluginEngineConfig,
          savedPluginEngineSelection: draftEffort.savedPluginEngineSelection,
          readPluginEngineCatalogues: vi.fn(),
          setAlternateModel: vi.fn(),
          forgetRemoteAlternateDraftModel: vi.fn(),
          getDraft: store.getDraft,
          rebaseDraftFromStorage: store.rebaseDraftFromStorage,
          isDraftSourcePinned: store.isDraftSourcePinned,
          patchDraft: store.patchDraft,
          updatePluginEngineEffortIfCurrent: store.updatePluginEngineEffortIfCurrent,
          getDraftPermissionPreference: store.getDraftPermissionPreference,
          isPluginEnginePermissionModeId: () => true,
          setDlSel: vi.fn(),
          dlSeedKeyRef: { current: null },
          dlSeedCapabilitiesRef: { current: null },
          dlRuntimeTouchedRef: { current: false },
          dlExplicitChoiceRef: { current: false },
          setRemoteDraftPluginEngine: vi.fn(),
          remoteDraftPermissionForDevice: null,
          remoteDraftPermissionRef: { current: null },
          localModelGroupsRef: { current: { allowed: false, config: { routes: [] } } },
          resolveDraftPluginSourceRoute,
          rememberLocalWorkdirModelChoice: vi.fn(),
          clearPendingLocalWorkdirModelRestore: vi.fn(),
          activeRestoredWorkdir: null,
          setRestoredWorkdirModel: vi.fn(),
        })();
        const current = store.getDraft();
        const modelGroups = runInNewContext(executable('modelGroupsProps'), {
          pluginEngineConfigFields,
          withPluginEngineConfig,
          modelGroupsAllowed: true,
          modelGroupsConfig: {
            routes: [{
              id: routeId,
              name: 'Antigravity',
              strategy: 'expiring' as const,
              parent: { id: 'p-agy', name: 'Antigravity' },
              candidates: [
                { agentKind: 'acp' as const, providerId: acpProviderId, agentDeviceId: 'computer-a', model: acpModelId },
                { agentKind: 'acp' as const, providerId: acpProviderId, agentDeviceId: 'computer-b', model: acpModelId },
              ],
            }],
          },
          effectiveDisplayModelGroup: current.modelGroup,
          navigate: vi.fn(),
          isDeviceLinkDraft: false,
          effectiveRemoteHostId: null,
          pluginEngineChoices: [activePluginEngine.engine],
          localProviders: [],
          resolveActivePluginEngine,
          attachedSourceRouteForPluginEngine,
          modelGroupDevices: [],
          setAlternateModel: vi.fn(),
          forgetRemoteAlternateDraftModel: vi.fn(),
          setRemoteDraftPluginEngine: vi.fn(),
          attachAlternateModelGroup: vi.fn(() => false),
          routeTaskEffortKey: null,
          routeTaskEffortValue: null,
          setRouteTaskEffort: vi.fn(),
          getDraft: store.getDraft,
          rebaseDraftFromStorage: store.rebaseDraftFromStorage,
          patchDraft: store.patchDraft,
          buildBuiltinWorkdirModelChoice: workdirModelMemory.buildBuiltinWorkdirModelChoice,
          rememberLocalWorkdirModelChoice: vi.fn(),
          clearPendingLocalWorkdirModelRestore: vi.fn(),
          sourcePinnedForRouting: runInNewContext(executable('sourcePinnedForRouting'), {
            draft: current,
            dlPluginEngine: null,
            activeDraftModelGroupSelection: current.modelGroup,
            isDraftSourcePinned: store.isDraftSourcePinned,
          }),
          unresolvedDraftPluginEngine: false,
          markDraftSelectionEdited: vi.fn(),
          NEW_MAKER_DRAFT_KEY: 'fixture',
          dataOwnerGeneration: 1,
          sshCodexDraftHostId: null,
          catalogDeviceId: undefined,
        })();
        return { pluginEngines, modelGroups };
      };

      const win1Handlers = buildDraftHandlers(win1, 'computer-a');
      const win1OnAttach = vi.fn(win1Handlers.modelGroups.onAttach);
      const staleApplied = win1Handlers.pluginEngines.onSelectEffort({
        providerId: acpProviderId,
        deviceId: 'computer-a',
        modelId: acpModelId,
        effort: 'high',
      });
      expect(staleApplied).toBe(false);
      expect(applyDraftSourceRouteAttach(staleApplied, routeId, win1OnAttach)).toBe(false);
      expect(win1OnAttach).not.toHaveBeenCalled();

      draftStore.__reloadForTest();
      draftStore.setNewMakerDraftOwner(ownerId);
      const persistedAfterStale = draftStore.getDraft();
      expect(persistedAfterStale.pluginEngine).toMatchObject({
        providerId: acpProviderId,
        deviceId: 'computer-b',
        modelId: acpModelId,
        effort: 'low',
      });
      expect(persistedAfterStale.modelGroup).toBeNull();
      expect(persistedAfterStale.pluginEngineSourcePinned).toBe(true);
      expect(draftStore.isDraftSourcePinned(persistedAfterStale)).toBe(true);

      const win2Handlers = buildDraftHandlers(win2, 'computer-b');
      const win2OnAttach = vi.fn(win2Handlers.modelGroups.onAttach);
      const matchedApplied = win2Handlers.pluginEngines.onSelectEffort({
        providerId: acpProviderId,
        deviceId: 'computer-b',
        modelId: acpModelId,
        effort: 'high',
      });
      expect(matchedApplied).toBe(true);
      expect(applyDraftSourceRouteAttach(matchedApplied, routeId, win2OnAttach)).toBe(true);
      expect(win2OnAttach).toHaveBeenCalledExactlyOnceWith({ type: 'route', id: routeId });

      draftStore.__reloadForTest();
      draftStore.setNewMakerDraftOwner(ownerId);
      const persistedAfterMatch = draftStore.getDraft();
      expect(persistedAfterMatch.pluginEngine).toMatchObject({
        providerId: acpProviderId,
        deviceId: 'computer-b',
        modelId: acpModelId,
        effort: 'high',
      });
      expect(persistedAfterMatch.modelGroup).toEqual({ type: 'route', id: routeId });
      expect(persistedAfterMatch.pluginEngineSourcePinned).toBe(false);
      expect(draftStore.isDraftSourcePinned(persistedAfterMatch)).toBe(false);

      win1.patchDraft({
        pluginEngine: { providerId: acpProviderId, deviceId: 'computer-a', modelId: acpModelId, effort: 'medium' },
        modelGroup: { type: 'route', id: routeId },
        sourcePinned: false,
      });
      win2.patchDraft({
        pluginEngine: { providerId: acpProviderId, deviceId: 'computer-a', modelId: acpModelId, effort: 'low' },
        modelGroup: null,
        sourcePinned: true,
      });
      const win1SameDeviceHandlers = buildDraftHandlers(win1, 'computer-a');
      const win1SameDeviceOnAttach = vi.fn(win1SameDeviceHandlers.modelGroups.onAttach);
      const staleSameDeviceApplied = win1SameDeviceHandlers.pluginEngines.onSelectEffort({
        providerId: acpProviderId,
        deviceId: 'computer-a',
        modelId: acpModelId,
        effort: 'high',
      });
      expect(staleSameDeviceApplied).toBe(false);
      expect(applyDraftSourceRouteAttach(staleSameDeviceApplied, routeId, win1SameDeviceOnAttach)).toBe(false);
      expect(win1SameDeviceOnAttach).not.toHaveBeenCalled();

      draftStore.__reloadForTest();
      draftStore.setNewMakerDraftOwner(ownerId);
      const persistedSameDevice = draftStore.getDraft();
      expect(persistedSameDevice.pluginEngine).toMatchObject({
        providerId: acpProviderId,
        deviceId: 'computer-a',
        modelId: acpModelId,
        effort: 'low',
      });
      expect(persistedSameDevice.modelGroup).toBeNull();
      expect(persistedSameDevice.pluginEngineSourcePinned).toBe(true);
      expect(draftStore.isDraftSourcePinned(persistedSameDevice)).toBe(true);
    } finally {
      draftStore.__resetForTest();
      vi.unstubAllGlobals();
    }
  });
});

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

  it.each([false, true])('updates only local project memory in the same selection that leaves a remote model (reset %s)', (resetToRecommended) => {
    const storage = makeStorage();
    vi.stubGlobal('window', { localStorage: storage });
    vi.stubGlobal('localStorage', storage);
    draftStore.__resetForTest();
    workdirModelMemory.__resetForTest();
    const workingDir = '/work/remote-to-local';
    const dataOwnerId = 'owner-reselect';
    const previous = { kind: 'model-group', modelGroup: { type: 'route', id: 'previous' } } as const;
    try {
      workdirModelMemory.setWorkdirModelMemoryOwner(dataOwnerId);
      draftStore.setNewMakerDraftOwner(dataOwnerId);
      for (const remoteHostId of [null, 'studio']) {
        workdirModelMemory.setWorkdirModelChoice(workingDir, previous, { ownerId: dataOwnerId, remoteHostId });
      }
      draftStore.patchDraft({ workingDir, agentDeviceId: 'remote', agentDeviceName: 'Other computer' });
      const scope = {
        isDeviceLinkDraft: false, effectiveWorkingDir: workingDir, effectiveRemoteHostId: null,
        effectiveAgentDeviceId: draftStore.getDraft().agentDeviceId,
      };
      const clearPendingLocalWorkdirModelRestore = vi.fn();
      const rememberLocalWorkdirModelChoice = runInNewContext(executable('rememberLocalWorkdirModelChoice'), {
        clearPendingLocalWorkdirModelRestore, dataOwnerId, getDraft: draftStore.getDraft,
        workdirModelMemoryTarget: runInNewContext(executable('workdirModelMemoryTarget'), scope)(),
        setWorkdirModelChoice: workdirModelMemory.setWorkdirModelChoice,
      });
      expect(scope.effectiveAgentDeviceId).toBe('remote');
      rememberLocalWorkdirModelChoice(null);
      expect(workdirModelMemory.getWorkdirModelChoice(workingDir)).toEqual(previous);
      const select = runInNewContext(executable('handleUnifiedDraftSelect'), {
        ...scope, ...draftStore, normalizeDbAgentKind, usesDeviceCatalog: true, catalogDeviceId: 'remote',
        localAlternate: null, localModelIssue: null, setAlternateModel: vi.fn(), setDraftFavoriteAnchor: vi.fn(),
        forgetRemoteAlternateDraftModel: vi.fn(), setRemoteDraftPluginEngine: vi.fn(), setDlSel: vi.fn(), editDlSelection: vi.fn(),
        dlSeedKeyRef: { current: 'remote' }, dlSeedCapabilitiesRef: { current: null },
        dlRuntimeTouchedRef: { current: true }, dlExplicitChoiceRef: { current: true },
        hasAnyModelEngineOverride: () => false, hasAnyProviderModelOverride: () => false,
        rememberLocalWorkdirModelChoice, clearPendingLocalWorkdirModelRestore,
        buildBuiltinWorkdirModelChoice: workdirModelMemory.buildBuiltinWorkdirModelChoice,
      });
      select({ vendor: 'pi', modelId, providerId, effort: 'high', fast: false, favoriteUid: null, resetToRecommended });
      expect(draftStore.getDraft().agentDeviceId).toBeNull();
      expect(workdirModelMemory.getWorkdirModelChoice(workingDir, { remoteHostId: 'studio' })).toEqual(previous);
      expect(workdirModelMemory.getWorkdirModelChoice(workingDir)).toStrictEqual(resetToRecommended ? null : {
        kind: 'builtin', vendor: 'pi', model: modelId, providerId, effort: 'high', fastMode: false,
      });
    } finally {
      draftStore.__resetForTest();
      workdirModelMemory.__resetForTest();
      vi.unstubAllGlobals();
    }
  });

  it('replaces the SSH project builtin preference when the user selects a model group', () => {
    const storage = makeStorage();
    vi.stubGlobal('window', { localStorage: storage });
    workdirModelMemory.__resetForTest();
    const dataOwnerId = 'owner-ssh-group';
    const workingDir = '/work/repo';
    const remoteHostId = 'studio';
    const builtin = { kind: 'builtin', vendor: 'pi', model: modelId, providerId } as const;
    const group = { type: 'route', id: 'my-route' } as const;
    workdirModelMemory.setWorkdirModelMemoryOwner(dataOwnerId);
    try {
      for (const host of [null, remoteHostId, 'notebook']) {
        workdirModelMemory.setWorkdirModelChoice(workingDir, builtin, { ownerId: dataOwnerId, remoteHostId: host });
      }
      const clearPendingLocalWorkdirModelRestore = vi.fn();
      const rememberLocalWorkdirModelChoice = runInNewContext(executable('rememberLocalWorkdirModelChoice'), {
        clearPendingLocalWorkdirModelRestore,
        dataOwnerId,
        workdirModelMemoryTarget: { workingDir, remoteHostId },
        setWorkdirModelChoice: workdirModelMemory.setWorkdirModelChoice,
      });
      const props = runInNewContext(executable('modelGroupsProps'), {
          pluginEngineConfigFields,
          withPluginEngineConfig,
        modelGroupsAllowed: true, modelGroupsConfig: { routes: [] }, effectiveDisplayModelGroup: null,
        isDeviceLinkDraft: false, effectiveRemoteHostId: remoteHostId, modelGroupDevices: [],
        sourcePinnedForRouting: true, unresolvedDraftPluginEngine: false, routeTaskEffortKey: null,
        setRouteTaskEffort: vi.fn(), setAlternateModel: vi.fn(), forgetRemoteAlternateDraftModel: vi.fn(),
        setRemoteDraftPluginEngine: vi.fn(), patchDraft: vi.fn(),
        rememberLocalWorkdirModelChoice, clearPendingLocalWorkdirModelRestore,
        markDraftSelectionEdited: vi.fn(), NEW_MAKER_DRAFT_KEY: 'fixture',
        dataOwnerGeneration: 1, sshCodexDraftHostId: null, catalogDeviceId: undefined,
      })();
      props.onSelect(group);
      expect(workdirModelMemory.getWorkdirModelChoice(workingDir, { remoteHostId })).toEqual({
        kind: 'model-group', modelGroup: group,
      });
      expect(workdirModelMemory.getWorkdirModelChoice(workingDir, { remoteHostId: 'notebook' })).toEqual(builtin);
      expect(workdirModelMemory.getWorkdirModelChoice(workingDir)).toEqual(builtin);
      expect(clearPendingLocalWorkdirModelRestore).toHaveBeenCalledOnce();
    } finally {
      workdirModelMemory.__resetForTest();
      vi.unstubAllGlobals();
    }
  });

  it('preserves merged local plugin-engine route across select, effort tune, and switching back without mutating global default', async () => {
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
      const ownerGen = { dataOwnerId: 'owner-1', generation: 1 };
      draftStore.patchDraft({ workingDir: repoA });

      const dirPickBeforeSignatureRef = { current: null as string | null };
      const pendingWorkdirRestoreRef = { current: null as { workdirKey: string; ownerGeneration: { dataOwnerId: string | null; generation: number }; choice: workdirModelMemory.WorkdirModelChoice } | null };
      let restoredWorkdirModel: workdirModelMemory.RestoredWorkdirDraftState | null = null;
      const setRestoredWorkdirModel = (next: workdirModelMemory.RestoredWorkdirDraftState | null) => {
        restoredWorkdirModel = next;
        workdirModelMemory.setRestoredWorkdirDraftState(next);
      };
      const effectiveDraft = () => {
        const saved = draftStore.getDraft();
        const key = saved.workingDir ? workdirModelMemory.normalizeWorkdirMemoryKey(saved.workingDir) : null;
        const active =
          restoredWorkdirModel &&
          restoredWorkdirModel.ownerGeneration === ownerGen.generation &&
          key != null &&
          restoredWorkdirModel.workdirKey === key
            ? restoredWorkdirModel
            : null;
        return workdirModelMemory.applyWorkdirDraftModel(saved, active);
      };
      const clearPendingLocalWorkdirModelRestore = (options?: { keepRestoredOverlay?: boolean }) => {
        dirPickBeforeSignatureRef.current = null;
        pendingWorkdirRestoreRef.current = null;
        if (!options?.keepRestoredOverlay) setRestoredWorkdirModel(null);
      };
      const rememberLocalWorkdirModelChoice = (
        choice: workdirModelMemory.WorkdirModelChoice | null,
        options?: { keepRestoredOverlay?: boolean },
      ) => {
        clearPendingLocalWorkdirModelRestore(options);
        const dir = draftStore.getDraft().workingDir;
        if (dir) workdirModelMemory.setWorkdirModelChoice(dir, choice, { ownerId: 'owner-1' });
      };

      const buildPluginProps = () => {
        const currentEffective = effectiveDraft();
        return runInNewContext(executable('pluginEnginesProps'), {
          pluginEnginesAllowed: true,
          controlledPluginEnginesAllowed: false,
          effectiveDeviceLinkDeviceId: null,
          pluginEngineList: [engine],
          pluginEngineDevices: [],
          pluginEngineChoices: [engine],
          activePluginEngine: resolveActivePluginEngine([engine], currentEffective.pluginEngine, 'default'),
          draft: currentEffective,
          pinnedRemotePluginEngine: null,
          dlPluginEngine: null,
          pluginEngineConfigFields,
          withPluginEngineConfig,
          savedPluginEngineSelection: draftEffort.savedPluginEngineSelection,
          readPluginEngineCatalogues: vi.fn(),
          setAlternateModel: vi.fn(),
          forgetRemoteAlternateDraftModel: vi.fn(),
          getDraft: draftStore.getDraft,
          rebaseDraftFromStorage: draftStore.rebaseDraftFromStorage,
          isDraftSourcePinned: draftStore.isDraftSourcePinned,
          patchDraft: draftStore.patchDraft,
          updatePluginEngineEffortIfCurrent: draftStore.updatePluginEngineEffortIfCurrent,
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
          activeRestoredWorkdir: restoredWorkdirModel,
          setRestoredWorkdirModel,
        })();
      };

      const buildGroupProps = () =>
        runInNewContext(executable('modelGroupsProps'), {
          pluginEngineConfigFields,
          withPluginEngineConfig,
          modelGroupsAllowed: true,
          modelGroupsConfig: mergedConfig,
          effectiveDisplayModelGroup: effectiveDraft().modelGroup,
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
          localProviders: [],
          resolveActivePluginEngine,
          attachedSourceRouteForPluginEngine,
          buildBuiltinWorkdirModelChoice: workdirModelMemory.buildBuiltinWorkdirModelChoice,
          sourcePinnedForRouting: effectiveDraft().sourcePinned,
          unresolvedDraftPluginEngine: false,
          rememberLocalWorkdirModelChoice,
          clearPendingLocalWorkdirModelRestore,
          markDraftSelectionEdited: vi.fn(), NEW_MAKER_DRAFT_KEY: 'fixture',
          dataOwnerGeneration: 1, sshCodexDraftHostId: null, catalogDeviceId: undefined,
        })();

      buildPluginProps().onSelect({ providerId: engine.providerId, modelId: 'gemini-3-pro', effort: 'medium' });
      buildGroupProps().onAttach(mergedRoute);
      expect(workdirModelMemory.getWorkdirModelChoice(repoA)).toEqual({
        kind: 'model-group',
        modelGroup: mergedRoute,
        pluginEngine: { providerId: engine.providerId, modelId: 'gemini-3-pro', effort: 'medium' },
      });

      buildPluginProps().onSelectEffort({ providerId: engine.providerId, modelId: 'gemini-3-pro', effort: 'high' });
      expect(workdirModelMemory.getWorkdirModelChoice(repoA)).toEqual({
        kind: 'model-group',
        modelGroup: mergedRoute,
        pluginEngine: { providerId: engine.providerId, modelId: 'gemini-3-pro', effort: 'high' },
      });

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
        pluginEngineConfigFields,
        withPluginEngineConfig,
        dataOwnerGeneration: ownerGen.generation,
        workdirModelSelectabilityContext: selectabilityCtx,
        isWorkdirPluginEngineChoiceSelectable: workdirModelMemory.isWorkdirPluginEngineChoiceSelectable,
        attachedSourceRouteForPluginEngine,
        isWorkdirBuiltinChoiceSelectable: workdirModelMemory.isWorkdirBuiltinChoiceSelectable,
        getDraftPermissionPreference: draftStore.getDraftPermissionPreference,
        rebaseDraftFromStorage: draftStore.rebaseDraftFromStorage,
        isPluginEnginePermissionModeId,
      });
      const prepareRestore = runInNewContext(executable('prepareWorkdirModelRestore'), {
        isDeviceLinkDraft: false,
        clearPendingLocalWorkdirModelRestore,
        effectiveAgentDeviceId: undefined,
        hasPinnedRemotePluginEngine: false,
        getWorkdirModelChoice: workdirModelMemory.getWorkdirModelChoice,
        evaluateWorkdirModelChoiceSelectability: workdirModelMemory.evaluateWorkdirModelChoiceSelectability,
        workdirModelSelectabilityContext: selectabilityCtx,
        normalizeWorkdirMemoryKey: workdirModelMemory.normalizeWorkdirMemoryKey,
        pendingWorkdirRestoreRef,
        setPendingWorkdirModelRestore: vi.fn(),
        getDataOwnerGeneration: () => ownerGen,
        dirPickBeforeSignatureRef,
        shownModelSignature: 'builtin:cc:anthropic:claude-sonnet-4-6:high:false',
        setAlternateModel: vi.fn(),
        buildRestoredWorkdirChoicePlan: buildPlan,
        setRestoredWorkdirModel,
      });

      const restored = prepareRestore(
        { deviceId: null, remoteHostId: null, workingDir: repoA },
        { deviceChanged: false, workingDirChanged: true },
      );
      expect(restored.draftFields).toEqual({});
      draftStore.patchDraft({ workingDir: repoA, ...restored.draftFields });
      restored.afterPatch?.();

      expect(draftStore.getDraft().modelGroup).toBeNull();
      expect(draftStore.getDraft().pluginEngine).toBeNull();
      expect(draftStore.getDraft().sourcePinned).toBe(true);

      const overlaid = effectiveDraft();
      expect(overlaid.modelGroup).toEqual(mergedRoute);
      expect(draftStore.isDraftSourcePinned(overlaid)).toBe(false);
      expect(overlaid.pluginEngineSourcePinned).toBe(false);
      expect(overlaid.pluginEngine).toEqual(expect.objectContaining({
        providerId: engine.providerId,
        modelId: 'gemini-3-pro',
        effort: 'high',
      }));

      expect(buildPluginProps().onSelectEffort({ providerId: engine.providerId, modelId: 'gemini-3-pro', effort: 'low' })).toBe(true);
      expect(effectiveDraft().pluginEngine?.effort).toBe('low');
      expect(effectiveDraft().modelGroup).toEqual(mergedRoute);
      expect(draftStore.getDraft().pluginEngine).toBeNull();
      expect(workdirModelMemory.getWorkdirModelChoice(repoA)).toEqual({
        kind: 'model-group',
        modelGroup: mergedRoute,
        pluginEngine: { providerId: engine.providerId, modelId: 'gemini-3-pro', effort: 'low' },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { fromDeviceLink: true, fromAgent: false, remoteHostId: null, remoteSupportsPi: true, localSupportsPi: false },
    { fromDeviceLink: true, fromAgent: false, remoteHostId: null, remoteSupportsPi: false, localSupportsPi: true },
    { fromDeviceLink: false, fromAgent: true, remoteHostId: 'lab', remoteSupportsPi: true, localSupportsPi: false },
    { fromDeviceLink: false, fromAgent: true, remoteHostId: 'lab', remoteSupportsPi: false, localSupportsPi: true },
    { fromDeviceLink: true, fromAgent: true, remoteHostId: 'lab', remoteSupportsPi: false, localSupportsPi: true },
  ])('restores project memory against the destination roster for %j', ({
    fromDeviceLink, fromAgent, remoteHostId, remoteSupportsPi, localSupportsPi,
  }) => {
    const workingDir = '/work/local';
    const choice = { kind: 'builtin', vendor: 'pi', providerId: 'pi-provider', model: 'stored' } as const;
    const roster = (supportsPi: boolean) => ({
      providers: [sshProvider('pi-provider', [sshModel('stored')], 'pi')],
      availableVendors: new Set(supportsPi ? ['cc', 'pi'] : ['cc']),
      availableAgentsLoaded: true,
    });
    const overlay = { kind: 'builtin', builtin: choice };
    const pendingWorkdirRestoreRef = { current: null };
    const setRestoredWorkdirModel = vi.fn();
    const buildRestoredWorkdirChoicePlan = vi.fn(() => overlay);
    const shared = {
      pendingWorkdirRestoreRef, setRestoredWorkdirModel, buildRestoredWorkdirChoicePlan,
      setPendingWorkdirModelRestore: vi.fn(), effectiveAgentDeviceId: undefined,
      dirPickBeforeSignatureRef: { current: null }, shownModelSignature: 'remote',
      setAlternateModel: vi.fn(), normalizeWorkdirMemoryKey: workdirModelMemory.normalizeWorkdirMemoryKey,
      evaluateWorkdirModelChoiceSelectability: workdirModelMemory.evaluateWorkdirModelChoiceSelectability,
    };
    const getWorkdirModelChoice = vi.fn(() => choice);
    const restore = runInNewContext(executable('prepareWorkdirModelRestore'), {
      ...shared, hasPinnedRemotePluginEngine: false, isDeviceLinkDraft: fromDeviceLink, effectiveAgentDeviceId: fromAgent ? 'model-device' : undefined,
      workdirModelSelectabilityContext: roster(remoteSupportsPi),
      clearPendingLocalWorkdirModelRestore: vi.fn(), getWorkdirModelChoice,
      getDataOwnerGeneration: () => ({ dataOwnerId: 'owner', generation: 1 }),
    });
    const plan = restore({ deviceId: null, workingDir, remoteHostId }, {
      deviceChanged: fromDeviceLink, workingDirChanged: true,
    });
    expect(getWorkdirModelChoice).toHaveBeenCalledExactlyOnceWith(workingDir, { remoteHostId });
    plan.afterPatch?.();
    expect(buildRestoredWorkdirChoicePlan).not.toHaveBeenCalled();
    expect(pendingWorkdirRestoreRef.current).toMatchObject({ choice, remoteHostId });
    expect(setRestoredWorkdirModel).toHaveBeenCalledExactlyOnceWith(null);
    runInNewContext(executable('deferredWorkdirRestore'), {
      ...shared, effectiveRemoteHostId: remoteHostId, currentWorkdirKey: workingDir,
      workdirModelSelectabilityContext: roster(localSupportsPi), isDataOwnerGenerationCurrent: () => true,
    })();
    expect(pendingWorkdirRestoreRef.current).toBeNull();
    expect(buildRestoredWorkdirChoicePlan).toHaveBeenCalledTimes(localSupportsPi ? 1 : 0);
    expect(setRestoredWorkdirModel).toHaveBeenLastCalledWith(localSupportsPi ? overlay : null);
  });

  it.each([
    { projectLoaded: true, engineAvailable: true },
    { projectLoaded: false, engineAvailable: false },
  ])('keeps a pinned remote ACP default through project restore and reload %j', async ({ projectLoaded, engineAvailable }) => {
    const storage = makeStorage();
    vi.stubGlobal('window', { localStorage: storage });
    vi.stubGlobal('localStorage', storage);
    const previous = dataOwner.getDataOwnerGeneration();
    const ownerStamp = { dataOwnerId: 'project-owner', ownerGeneration: 47 };
    dataOwner.setDataOwnerGeneration(ownerStamp.dataOwnerId, ownerStamp.ownerGeneration);
    draftStore.__resetForTest();
    workdirModelMemory.__resetForTest();
    try {
      draftStore.setNewMakerDraftOwner(ownerStamp.dataOwnerId);
      workdirModelMemory.setWorkdirModelMemoryOwner(ownerStamp.dataOwnerId);
      const workingDir = '/fixture/repo';
      const choice = { kind: 'builtin', vendor: 'codex', model: 'gpt-5.4', providerId: 'openai' } as const;
      workdirModelMemory.setWorkdirModelChoice(workingDir, choice);
      const engine = { ...syntheticPluginEngine.engine, deviceId: 'engine-b' };
      const route = {
        harness: 'acp' as const, providerId: engine.providerId, model: syntheticPluginEngine.modelId,
        effort: 'high', fastMode: false, agentDeviceId: engine.deviceId,
      };
      const getWorkdirModelChoice = vi.fn(workdirModelMemory.getWorkdirModelChoice);
      const pendingWorkdirRestoreRef = { current: null };
      const setRestoredWorkdirModel = vi.fn(workdirModelMemory.setRestoredWorkdirDraftState);
      const dataOwnerGeneration = ownerStamp.ownerGeneration;
      const render = (loaded = true, activePluginEngine: ActivePluginEngine | null = null) => runInNewContext(workdirCode, {
        sharedDraft: null,
        ...workdirModelMemory, dataOwnerGeneration, savedDraft: draftStore.getDraft(), localAlternate: null,
        restoredWorkdirModel: workdirModelMemory.getRestoredWorkdirDraftState(dataOwnerGeneration, workingDir),
        applyAlternateDraftModel, newTaskTargetWorkingDir, isDeviceLinkDraft: false, effectiveAgentDeviceId: undefined,
        effectiveRemoteHostId: null, effectiveWorkingDir: workingDir, getWorkdirModelChoice,
        activePluginEngine, dlPluginEngine: null, controlledPluginEnginesAllowed: false,
        pluginEngineConfigFields,
        withPluginEngineConfig,
        savedPluginEngineSelection: draftEffort.savedPluginEngineSelection,
        pluginEngineList: [], pluginEngineDevices: [], pluginEngineChoices: [], localProviders: [], readPluginEngineCatalogues: vi.fn(),
        usesDeviceCatalog: false, localModelIssue: null, effectiveWtEnabledForDraft: false, wtExistingWorktree: null,
        localDraftSessionIdRef: { current: 'draft' }, persistedAgentKind: 'codex', draftInitialModel: choice.model,
        draftInitialEffort: 'high', chatInitialPermissionMode: 'default', effectiveFastMode: false, effectivePlanMode: false,
        effectiveExtraDirs: [], effectiveWritableDirs: [], chatInitialProviderId: choice.providerId,
        workdirModelSelectabilityContext: {
          providers: [sshProvider(choice.providerId, [sshModel(choice.model)])],
          availableAgentsLoaded: loaded, availableVendors: new Set(['codex']),
        },
        ...dataOwner, pendingWorkdirRestoreRef, setPendingWorkdirModelRestore: vi.fn(), setRestoredWorkdirModel,
        clearPendingLocalWorkdirModelRestore: vi.fn(), setAlternateModel: vi.fn(),
        dirPickBeforeSignatureRef: { current: null }, shownModelSignature: 'cc',
        buildRestoredWorkdirChoicePlan: runInNewContext(executable('buildRestoredWorkdirChoicePlan'), { dataOwnerGeneration, pluginEngineConfigFields, withPluginEngineConfig }),
      });
      const pick = (loaded: boolean) => {
        const plan = render(loaded).prepare({ deviceId: null, workingDir }, { workingDirChanged: true });
        draftStore.patchDraft({ workingDir, ...plan.draftFields });
        plan.afterPatch?.();
      };
      pick(projectLoaded);
      if (projectLoaded) expect(render().draft.lastByVendor.codex.model).toBe(choice.model);
      else expect(pendingWorkdirRestoreRef.current).toMatchObject({ choice });
      expect(draftStore.applyAppDefaultModelSelection({
        requestId: 'project-remote-acp', ownerStamp, expiresAt: Date.now() + 5000, route,
        expectedRoute: draftStore.readAppDefaultModelRoute(draftStore.getDraft()),
      })).toBe(true);
      expect(render().draft.pluginEngine?.deviceId).toBe(engine.deviceId);
      setRestoredWorkdirModel.mockClear();
      render().finish();
      expect(pendingWorkdirRestoreRef.current).toBeNull();
      expect(setRestoredWorkdirModel).not.toHaveBeenCalled();
      draftStore.patchDraft({ workingDir: null });
      expect(render().currentWorkdirKey).toBeNull();
      getWorkdirModelChoice.mockClear();
      pick(true);
      expect(getWorkdirModelChoice).not.toHaveBeenCalled();
      draftStore.__reloadForTest();
      draftStore.setNewMakerDraftOwner(ownerStamp.dataOwnerId);
      const reloaded = render();
      const effective = reloaded.draft;
      expect(reloaded.provisional()).toBeNull();
      expect(reloaded.picker()?.active).toMatchObject({ deviceId: engine.deviceId, providerId: engine.providerId, modelId: route.model });
      expect(draftStore.readAppDefaultModelRoute(effective)).toEqual(route);
      expect(workdirModelMemory.getWorkdirModelChoice(workingDir)).toEqual(choice);
      const activePluginEngine = resolveActivePluginEngine(engineAvailable ? [engine] : [], effective.pluginEngine, 'default');
      expect(render(true, activePluginEngine).picker()?.active).toMatchObject({
        deviceId: engine.deviceId, providerId: engine.providerId, modelId: route.model,
      });
      const result = await submit({
        workingDir, activePluginEngine: activePluginEngine ?? undefined, sourcePinnedDraft: effective,
        rememberedPluginEngineDeviceId: effective.pluginEngine?.deviceId,
      });
      if (engineAvailable) {
        expect(result.ipcCreate.mock.calls[0][0]).toMatchObject({
          agentKind: 'acp', providerId: engine.providerId, agentDeviceId: engine.deviceId, model: route.model, workingDir,
        });
      } else {
        expect(result.ipcCreate).not.toHaveBeenCalled();
        expect(result.clearDraft).not.toHaveBeenCalled();
        expect(result.toastWarning).toHaveBeenCalledWith('newChat.pluginEngines.unavailable');
      }
      vi.stubGlobal('window', { localStorage: storage });
      vi.stubGlobal('localStorage', storage);
      draftStore.patchDraft({ workingDir: null, pluginEngine: null, sourcePinned: true });
      draftStore.switchVendor('codex', { userSelected: true });
      pick(true);
      expect(render().draft.lastByVendor.codex.model).toBe(choice.model);
      expect(render().provisional()).toMatchObject({ agentKind: 'codex', model: choice.model });
    } finally {
      dataOwner.setDataOwnerGeneration(previous.dataOwnerId, previous.generation);
      draftStore.__resetForTest();
      workdirModelMemory.__resetForTest();
      vi.unstubAllGlobals();
    }
  });

  it('does not consult local project memory when the remote model device stays selected', () => {
    const getWorkdirModelChoice = vi.fn();
    const restore = runInNewContext(executable('prepareWorkdirModelRestore'), {
      effectiveAgentDeviceId: 'model-device', isDeviceLinkDraft: false,
      getWorkdirModelChoice, clearPendingLocalWorkdirModelRestore: vi.fn(),
      normalizeWorkdirMemoryKey: workdirModelMemory.normalizeWorkdirMemoryKey,
    });
    restore({ deviceId: null, workingDir: '/work/local' }, { deviceChanged: false, workingDirChanged: true });
    expect(getWorkdirModelChoice).not.toHaveBeenCalled();
  });

  it('defers plugin memory restore while catalog is loading, restores once settled without mutating global draft, and cancels on manual change', () => {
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
      let restoredWorkdirModel: workdirModelMemory.RestoredWorkdirDraftState | null = null;
      const setRestoredWorkdirModel = (next: workdirModelMemory.RestoredWorkdirDraftState | null) => {
        restoredWorkdirModel = next;
        workdirModelMemory.setRestoredWorkdirDraftState(next);
      };
      const clearPendingLocalWorkdirModelRestore = (options?: { keepRestoredOverlay?: boolean }) => {
        dirPickBeforeSignatureRef.current = null;
        pendingWorkdirRestoreRef.current = null;
        if (!options?.keepRestoredOverlay) setRestoredWorkdirModel(null);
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
        pluginEngineConfigFields,
        withPluginEngineConfig,
          dataOwnerGeneration: ownerGen.generation,
          workdirModelSelectabilityContext: ctx,
          isWorkdirPluginEngineChoiceSelectable: workdirModelMemory.isWorkdirPluginEngineChoiceSelectable,
          attachedSourceRouteForPluginEngine,
          isWorkdirBuiltinChoiceSelectable: workdirModelMemory.isWorkdirBuiltinChoiceSelectable,
          getDraftPermissionPreference: draftStore.getDraftPermissionPreference,
          rebaseDraftFromStorage: draftStore.rebaseDraftFromStorage,
          isPluginEnginePermissionModeId,
        });

      const loadingCtx = makeCtx(false);
      const prepareRestore = runInNewContext(executable('prepareWorkdirModelRestore'), {
        isDeviceLinkDraft: false,
        clearPendingLocalWorkdirModelRestore,
        effectiveAgentDeviceId: undefined,
        hasPinnedRemotePluginEngine: false,
        getWorkdirModelChoice: workdirModelMemory.getWorkdirModelChoice,
        evaluateWorkdirModelChoiceSelectability: workdirModelMemory.evaluateWorkdirModelChoiceSelectability,
        workdirModelSelectabilityContext: loadingCtx,
        normalizeWorkdirMemoryKey: workdirModelMemory.normalizeWorkdirMemoryKey,
        pendingWorkdirRestoreRef,
        setPendingWorkdirModelRestore: vi.fn(),
        getDataOwnerGeneration: () => ownerGen,
        dirPickBeforeSignatureRef,
        shownModelSignature: 'builtin:cc:anthropic:claude-sonnet-4-6:high:false',
        setAlternateModel: vi.fn(),
        buildRestoredWorkdirChoicePlan: makePlan(loadingCtx),
        setRestoredWorkdirModel,
      });
      const immediate = prepareRestore(
        { deviceId: null, remoteHostId: null, workingDir: repoPlugin },
        { deviceChanged: false, workingDirChanged: true },
      );
      draftStore.patchDraft({ workingDir: repoPlugin, ...immediate.draftFields });
      immediate.afterPatch?.();
      expect(restoredWorkdirModel).toBeNull();
      expect(draftStore.getDraft().pluginModel).toBeNull();
      expect(pendingWorkdirRestoreRef.current).toMatchObject({
        workdirKey: repoPlugin,
        choice: pluginChoice,
      });

      const readyCtx = makeCtx(true);
      const setPendingWorkdirModelRestore = vi.fn();
      runInNewContext(executable('deferredWorkdirRestore'), {
        pendingWorkdirRestoreRef,
        setPendingWorkdirModelRestore,
        effectiveRemoteHostId: null,
        effectiveAgentDeviceId: undefined,
        currentWorkdirKey: repoPlugin,
        isDataOwnerGenerationCurrent: () => true,
        evaluateWorkdirModelChoiceSelectability: workdirModelMemory.evaluateWorkdirModelChoiceSelectability,
        workdirModelSelectabilityContext: readyCtx,
        dirPickBeforeSignatureRef,
        shownModelSignature: 'builtin:cc:anthropic:claude-sonnet-4-6:high:false',
        setAlternateModel: vi.fn(),
        buildRestoredWorkdirChoicePlan: makePlan(readyCtx),
        setRestoredWorkdirModel,
      })();
      expect(workdirModelMemory.applyWorkdirDraftModel(draftStore.getDraft(), restoredWorkdirModel).pluginModel)
        .toEqual({ pluginId: 'acme.router', modelId: 'auto-smart' });
      expect(draftStore.getDraft().pluginModel).toBeNull();
      expect(dirPickBeforeSignatureRef.current).toBe('builtin:cc:anthropic:claude-sonnet-4-6:high:false');
      expect(pendingWorkdirRestoreRef.current).toBeNull();
      expect(setPendingWorkdirModelRestore).toHaveBeenCalledWith(false);

      setRestoredWorkdirModel(null);
      prepareRestore(
        { deviceId: null, remoteHostId: null, workingDir: repoPlugin },
        { deviceChanged: false, workingDirChanged: true },
      );
      expect(pendingWorkdirRestoreRef.current).not.toBeNull();
      clearPendingLocalWorkdirModelRestore();
      runInNewContext(executable('deferredWorkdirRestore'), {
        pendingWorkdirRestoreRef,
        setPendingWorkdirModelRestore,
        effectiveRemoteHostId: null,
        effectiveAgentDeviceId: undefined,
        currentWorkdirKey: repoPlugin,
        isDataOwnerGenerationCurrent: () => true,
        evaluateWorkdirModelChoiceSelectability: workdirModelMemory.evaluateWorkdirModelChoiceSelectability,
        workdirModelSelectabilityContext: readyCtx,
        dirPickBeforeSignatureRef,
        shownModelSignature: 'builtin:cc:anthropic:claude-sonnet-4-6:high:false',
        setAlternateModel: vi.fn(),
        buildRestoredWorkdirChoicePlan: makePlan(readyCtx),
        setRestoredWorkdirModel,
      })();
      expect(restoredWorkdirModel).toBeNull();
      expect(draftStore.getDraft().pluginModel).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('restores a project built-in model strictly as a project overlay without mutating global or no-workdir defaults', () => {
    const storage = makeStorage();
    vi.stubGlobal('window', { localStorage: storage });
    vi.stubGlobal('localStorage', storage);
    draftStore.__resetForTest();
    workdirModelMemory.__resetForTest();
    workdirModelMemory.setWorkdirModelMemoryOwner('owner-1');
    try {
      const repoB = '/work/repo-builtin-b';
      const repoC = '/work/repo-unremembered-c';
      const ownerGen = { dataOwnerId: 'owner-1', generation: 3 };

      const initialSaved = draftStore.getDraft();
      expect(initialSaved.vendor).toBe('cc');
      expect(initialSaved.modelChosenByVendor).toEqual({});
      expect(initialSaved.defaultTupleCustomized).toBe(false);
      expect(initialSaved.defaultTupleSelectionCustomized).toBe(false);
      expect(initialSaved.sourcePinned).toBe(false);

      workdirModelMemory.setWorkdirModelChoice(
        repoB,
        {
          kind: 'builtin',
          vendor: 'codex',
          model: 'gpt-5.4',
          providerId: 'openai',
          effort: 'high',
          fastMode: true,
          favoriteUid: 'fav-repo-b',
        },
        { ownerId: 'owner-1' },
      );

      const codexProvider: ProviderView = {
        id: 'openai',
        name: 'OpenAI',
        source: 'builtin',
        connected: true,
        suspended: false,
        agents: ['codex'],
        routing: { codex: { upstream: 'https://example.test', authStrategy: 'api-key-header' } },
        models: {
          codex: [{ id: 'gpt-5.4', name: 'GPT-5.4', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }],
        },
      } as unknown as ProviderView;
      const claudeProvider: ProviderView = {
        id: 'anthropic', name: 'Anthropic', source: 'builtin', connected: true, suspended: false,
        agents: ['claude-code'],
        routing: { 'claude-code': { upstream: 'https://example.test', authStrategy: 'api-key-header' } },
        models: {
          'claude-code': [
            { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
            { id: 'claude-old-retired', name: 'Retired Claude', efforts: ['high'], defaultEffort: 'high', status: 'retired' },
          ],
        },
      } as unknown as ProviderView;

      const ctx: workdirModelMemory.WorkdirModelSelectabilityContext = {
        providers: [codexProvider, claudeProvider, provider()],
        providersLoaded: true,
        availableVendors: new Set(['cc', 'codex', 'pi']),
        availableAgentsLoaded: true,
        modelGroupsAllowed: true,
        modelGroupsLoaded: true,
        modelGroupsConfig: { routes: [], sourceRoutes: [] },
        pluginModelsAllowed: true,
        pluginModelsLoaded: true,
        pluginModels: [],
        pluginEnginesAllowed: true,
        pluginEnginesLoaded: true,
        pluginEngines: [],
      };

      const dirPickBeforeSignatureRef = { current: null as string | null };
      const pendingWorkdirRestoreRef = { current: null };
      const restoredWorkdirRef = { current: null as workdirModelMemory.RestoredWorkdirDraftState | null };
      const setRestoredWorkdirModel = (next: workdirModelMemory.RestoredWorkdirDraftState | null) => {
        restoredWorkdirRef.current = next;
        workdirModelMemory.setRestoredWorkdirDraftState(next);
      };
      const clearPendingLocalWorkdirModelRestore = (options?: { keepRestoredOverlay?: boolean }) => {
        dirPickBeforeSignatureRef.current = null;
        pendingWorkdirRestoreRef.current = null;
        if (!options?.keepRestoredOverlay) setRestoredWorkdirModel(null);
      };
      const buildPlan = runInNewContext(executable('buildRestoredWorkdirChoicePlan'), {
        pluginEngineConfigFields,
        withPluginEngineConfig,
        dataOwnerGeneration: ownerGen.generation,
        workdirModelSelectabilityContext: ctx,
        isWorkdirPluginEngineChoiceSelectable: workdirModelMemory.isWorkdirPluginEngineChoiceSelectable,
        attachedSourceRouteForPluginEngine,
        isWorkdirBuiltinChoiceSelectable: workdirModelMemory.isWorkdirBuiltinChoiceSelectable,
        getDraftPermissionPreference: draftStore.getDraftPermissionPreference,
        rebaseDraftFromStorage: draftStore.rebaseDraftFromStorage,
        isPluginEnginePermissionModeId,
      });
      const prepareRestore = runInNewContext(executable('prepareWorkdirModelRestore'), {
        isDeviceLinkDraft: false,
        clearPendingLocalWorkdirModelRestore,
        effectiveAgentDeviceId: undefined,
        hasPinnedRemotePluginEngine: false,
        getWorkdirModelChoice: workdirModelMemory.getWorkdirModelChoice,
        evaluateWorkdirModelChoiceSelectability: workdirModelMemory.evaluateWorkdirModelChoiceSelectability,
        workdirModelSelectabilityContext: ctx,
        normalizeWorkdirMemoryKey: workdirModelMemory.normalizeWorkdirMemoryKey,
        pendingWorkdirRestoreRef,
        setPendingWorkdirModelRestore: vi.fn(),
        getDataOwnerGeneration: () => ownerGen,
        dirPickBeforeSignatureRef,
        shownModelSignature: 'builtin:cc::claude-sonnet-4-6:medium:false',
        setAlternateModel: vi.fn(),
        buildRestoredWorkdirChoicePlan: buildPlan,
        setRestoredWorkdirModel,
      });

      const toRepoB = prepareRestore(
        { deviceId: null, remoteHostId: null, workingDir: repoB },
        { deviceChanged: false, workingDirChanged: true },
      );
      expect(toRepoB.draftFields).toEqual({});
      draftStore.patchDraft({ workingDir: repoB, ...toRepoB.draftFields });
      toRepoB.afterPatch?.();

      const projectBDraft = workdirModelMemory.applyWorkdirDraftModel(draftStore.getDraft(), restoredWorkdirRef.current);
      expect(projectBDraft.vendor).toBe('codex');
      expect(projectBDraft.lastByVendor.codex).toMatchObject({
        model: 'gpt-5.4',
        providerId: 'openai',
        effort: 'high',
      });
      expect(projectBDraft.sourcePinned).toBe(true);
      expect(projectBDraft.fastModeByModel['gpt-5.4']).toBe(true);
      expect(restoredWorkdirRef.current?.builtin?.favoriteUid).toBe('fav-repo-b');

      workdirModelMemory.setWorkdirModelChoice(repoB, {
        kind: 'builtin', vendor: 'pi', model: modelId, providerId, effort: 'medium',
      }, { ownerId: 'owner-1', remoteHostId: 'ssh-pi' });
      prepareRestore(
        { deviceId: null, remoteHostId: 'ssh-pi', workingDir: repoB },
        { deviceChanged: true, workingDirChanged: false },
      ).afterPatch?.();
      const sshPiDraft = workdirModelMemory.applyWorkdirDraftModel(draftStore.getDraft(), restoredWorkdirRef.current);
      expect(sshPiDraft.vendor).toBe('pi');
      expect(sshPiDraft.lastByVendor.pi).toMatchObject({ model: modelId, providerId, effort: 'medium' });
      expect(workdirModelMemory.getRestoredWorkdirDraftState(ownerGen.generation, repoB, 'ssh-other')).toBeNull();
      expect(workdirModelMemory.getRestoredWorkdirDraftState(ownerGen.generation, repoB)).toBeNull();

      const sshAChoice: workdirModelMemory.WorkdirModelChoice = {
        kind: 'builtin', vendor: 'cc', model: 'claude-sonnet-4-6', providerId: 'anthropic',
      };
      const sshBUnavailableChoice: workdirModelMemory.WorkdirModelChoice = {
        kind: 'builtin', vendor: 'cc', model: 'claude-old-retired', providerId: 'anthropic',
      };
      workdirModelMemory.setWorkdirModelChoice(repoB, sshAChoice, {
        ownerId: 'owner-1', remoteHostId: 'ssh-a',
      });
      workdirModelMemory.setWorkdirModelChoice(repoB, sshBUnavailableChoice, {
        ownerId: 'owner-1', remoteHostId: 'ssh-b',
      });

      const toSshA = prepareRestore(
        { deviceId: null, remoteHostId: 'ssh-a', workingDir: repoB },
        { deviceChanged: true, workingDirChanged: false },
      );
      toSshA.afterPatch?.();
      expect(restoredWorkdirRef.current).toMatchObject({ remoteHostId: 'ssh-a', kind: 'builtin' });
      expect(workdirModelMemory.applyWorkdirDraftModel(draftStore.getDraft(), restoredWorkdirRef.current).vendor)
        .toBe('cc');

      const toSshB = prepareRestore(
        { deviceId: null, remoteHostId: 'ssh-b', workingDir: repoB },
        { deviceChanged: true, workingDirChanged: false },
      );
      toSshB.afterPatch?.();
      expect(restoredWorkdirRef.current).toBeNull();

      const backToLocal = prepareRestore(
        { deviceId: null, remoteHostId: null, workingDir: repoB },
        { deviceChanged: true, workingDirChanged: false },
      );
      backToLocal.afterPatch?.();
      expect(restoredWorkdirRef.current?.remoteHostId).toBeNull();
      expect(workdirModelMemory.applyWorkdirDraftModel(draftStore.getDraft(), restoredWorkdirRef.current).vendor)
        .toBe('codex');

      const savedAfterB = draftStore.getDraft();
      expect(savedAfterB.vendor).toBe('cc');
      expect(savedAfterB.lastByVendor.cc.model).toBe(initialSaved.lastByVendor.cc.model);
      expect(savedAfterB.lastByVendor.codex).toEqual(initialSaved.lastByVendor.codex);
      expect(savedAfterB.modelChosenByVendor).toEqual({});
      expect(savedAfterB.defaultTupleCustomized).toBe(false);
      expect(savedAfterB.defaultTupleSelectionCustomized).toBe(false);
      expect(savedAfterB.sourcePinned).toBe(false);
      expect(savedAfterB.effortByModel).toEqual({});
      expect(savedAfterB.fastModeByModel).toEqual({});

      const toDialogue = prepareRestore(
        { deviceId: null, remoteHostId: null, workingDir: null },
        { deviceChanged: false, workingDirChanged: true },
      );
      draftStore.patchDraft({ workingDir: null, explicitNoProject: true, ...toDialogue.draftFields });
      toDialogue.afterPatch?.();
      expect(restoredWorkdirRef.current).toBeNull();
      const dialogueDraft = workdirModelMemory.applyWorkdirDraftModel(draftStore.getDraft(), restoredWorkdirRef.current);
      expect(dialogueDraft.vendor).toBe('cc');
      expect(dialogueDraft.lastByVendor.cc.model).toBe(initialSaved.lastByVendor.cc.model);
      expect(dialogueDraft.modelChosenByVendor).toEqual({});
      expect(dialogueDraft.sourcePinned).toBe(false);

      const backToB = prepareRestore(
        { deviceId: null, remoteHostId: null, workingDir: repoB },
        { deviceChanged: false, workingDirChanged: true },
      );
      draftStore.patchDraft({ workingDir: repoB, ...backToB.draftFields });
      backToB.afterPatch?.();
      expect(restoredWorkdirRef.current?.builtin?.model).toBe('gpt-5.4');

      const toRepoC = prepareRestore(
        { deviceId: null, remoteHostId: null, workingDir: repoC },
        { deviceChanged: false, workingDirChanged: true },
      );
      draftStore.patchDraft({ workingDir: repoC, ...toRepoC.draftFields });
      toRepoC.afterPatch?.();
      expect(restoredWorkdirRef.current).toBeNull();
      const projectCDraft = workdirModelMemory.applyWorkdirDraftModel(draftStore.getDraft(), restoredWorkdirRef.current);
      expect(projectCDraft.vendor).toBe('cc');
      expect(projectCDraft.lastByVendor.cc.model).toBe(initialSaved.lastByVendor.cc.model);
      expect(projectCDraft.modelChosenByVendor).toEqual({});
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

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
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/draft-id', { replace: true, flushSync: true });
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
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/draft-id', { replace: true, flushSync: true });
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

  it('starts model group resolution in parallel with branch check and suppresses rejections when branch check aborts', async () => {
    const events: string[] = [];
    let finishBranch!: (resp: { isGitRepo: boolean; isInsideWorktree: boolean; gitInstalled: boolean; currentBranch: string }) => void;
    let rejectRoute!: (err: Error) => void;
    const routeStarted = new Promise<void>((resolve) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);
      const pending = submit({
        workingDir: '/fixture/repo',
        displayedBranch: 'main',
        worktree: { enabled: false, sourceBranch: 'main' },
        detectCwdImpl: () => {
          events.push('detectCwd:start');
          return new Promise((res) => { finishBranch = res; });
        },
        resolveDraftModelGroupImpl: () => {
          events.push('resolveModelGroup:start');
          resolve();
          return new Promise((_res, rej) => { rejectRoute = rej; });
        },
        modelGroupRoute: {
          outcome: 'routed',
          groupName: 'Smart',
          modelName: modelId,
          sourceName: 'Local',
          route: { agentKind: 'pi', model: modelId, providerId },
          why: 'order',
          quota: null,
          trace: [],
        },
      });
      void pending.finally(() => {
        process.off('unhandledRejection', onUnhandled);
      });
      (globalThis as Record<string, unknown>).__parallelBranchTest = { pending, unhandled };
    });
    await routeStarted;
    expect(events).toEqual(['resolveModelGroup:start', 'detectCwd:start']);
    rejectRoute(new Error('route cancelled after branch mismatch'));
    finishBranch({ isGitRepo: true, isInsideWorktree: false, gitInstalled: true, currentBranch: 'feature/changed' });
    const { pending, unhandled } = (globalThis as Record<string, unknown>).__parallelBranchTest as {
      pending: ReturnType<typeof submit>;
      unhandled: unknown[];
    };
    delete (globalThis as Record<string, unknown>).__parallelBranchTest;
    const result = await pending;
    expect(result.toastError).toHaveBeenCalledWith('ccAgent.draft.branchChanged');
    expect(result.createSession).not.toHaveBeenCalled();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(unhandled).toEqual([]);
  });

  it('keeps local draft permission changes scoped to the draft override without mutating remembered permission', () => {
    const setDraftPermissionOverride = vi.fn();
    const setDraftPermissionMode = vi.fn();
    const setRemoteDraftPermission = vi.fn();
    const setDlSel = vi.fn();
    const dlRuntimeTouchedRef = { current: false };
    const onLocalChange = runInNewContext(executable('handlePermissionModeDidChange'), {
      isDeviceLinkDraft: false,
      activePluginEngine: null,
      effectiveDeviceLinkDeviceId: null,
      NEW_MAKER_DRAFT_KEY: '__new_maker_draft__',
      setDraftPermissionOverride,
      setDraftPermissionMode,
      setRemoteDraftPermission,
      dlRuntimeTouchedRef,
      setDlSel,
    });

    onLocalChange('ask');
    expect(setDraftPermissionOverride).toHaveBeenCalledExactlyOnceWith('__new_maker_draft__', 'ask');
    expect(setDraftPermissionMode).not.toHaveBeenCalled();
    expect(setRemoteDraftPermission).not.toHaveBeenCalled();
  });

  it('persists remembered permission only after a local task is created with a draft permission override', async () => {
    const untouched = await submit({ submittedPermissionMode: 'auto' });
    expect(untouched.environment.setDraftPermissionMode).not.toHaveBeenCalled();

    const sent = await submit({
      permissionModeOverride: 'auto',
      submittedPermissionMode: 'auto',
    });
    expect(sent.environment.setDraftPermissionMode).toHaveBeenCalledExactlyOnceWith('auto');

    const worktreeSent = await submit({
      permissionModeOverride: 'bypassPermissions',
      submittedPermissionMode: 'bypassPermissions',
      worktree: { enabled: true, sourceBranch: 'main' },
    });
    expect(worktreeSent.environment.setDraftPermissionMode).toHaveBeenCalledExactlyOnceWith('bypassPermissions');

    const goalSent = await submit({
      entry: 'goal',
      permissionModeOverride: 'auto',
      submittedPermissionMode: 'auto',
    });
    expect(goalSent.environment.setDraftPermissionMode).toHaveBeenCalledExactlyOnceWith('auto');

    const goalUntouched = await submit({
      entry: 'goal',
      submittedPermissionMode: 'auto',
    });
    expect(goalUntouched.environment.setDraftPermissionMode).not.toHaveBeenCalled();
  });

  it('does not persist remembered permission when local creation fails, and restores the draft override on retry', async () => {
    const result = await submit({
      permissionModeOverride: 'auto',
      submittedPermissionMode: 'auto',
      createFailure: true,
    });
    expect(result.environment.setDraftPermissionMode).not.toHaveBeenCalled();
    const [failure] = result.environment.sessionsStore.setCreationPreview.mock.calls.at(-1)!;
    await failure.editAfterFailure();
    expect(result.environment.setDraftPermissionOverride).toHaveBeenCalledExactlyOnceWith(
      'remote-create-draft-draft-id',
      'auto',
    );
  });

  it('persists remembered permission for local plugin-engine tasks only when overridden and creation succeeds', async () => {
    const engineWithBypass: ActivePluginEngine = {
      ...syntheticPluginEngine,
      permissionMode: 'bypassPermissions',
    };
    const untouched = await submit({
      activePluginEngine: engineWithBypass,
      submittedPermissionMode: 'bypassPermissions',
    });
    expect(untouched.environment.setDraftPermissionMode).not.toHaveBeenCalled();

    const localTask = await submit({
      activePluginEngine: engineWithBypass,
      permissionModeOverride: 'bypassPermissions',
      submittedPermissionMode: 'bypassPermissions',
    });
    expect(localTask.environment.setDraftPermissionMode).toHaveBeenCalledExactlyOnceWith('bypassPermissions');

    const localWorktree = await submit({
      activePluginEngine: engineWithBypass,
      permissionModeOverride: 'bypassPermissions',
      submittedPermissionMode: 'bypassPermissions',
      worktree: { enabled: true, sourceBranch: 'feature/marker' },
    });
    expect(localWorktree.environment.setDraftPermissionMode).toHaveBeenCalledExactlyOnceWith('bypassPermissions');

    const failedWorktree = await submit({
      activePluginEngine: engineWithBypass,
      permissionModeOverride: 'bypassPermissions',
      submittedPermissionMode: 'bypassPermissions',
      worktree: { enabled: true, sourceBranch: 'feature/marker' },
      finishPluginCheckout: async () => { throw new Error('fixture checkout failed'); },
    });
    expect(failedWorktree.environment.setDraftPermissionMode).not.toHaveBeenCalled();

    const untouchedFailedWorktree = await submit({
      activePluginEngine: syntheticPluginEngine,
      worktree: { enabled: true, sourceBranch: 'feature/marker' },
      finishPluginCheckout: async () => { throw new Error('fixture checkout failed'); },
    });
    const [untouchedFailure] = untouchedFailedWorktree.environment.sessionsStore.setCreationPreview.mock.calls.at(-1)!;
    await untouchedFailure.editAfterFailure();
    expect(untouchedFailedWorktree.environment.setDraftPermissionOverride).not.toHaveBeenCalled();

    const ownerSwitched = await submit({
      permissionModeOverride: 'auto',
      submittedPermissionMode: 'auto',
      switchOwnerDuringCreate: true,
    });
    expect(ownerSwitched.environment.setDraftPermissionMode).not.toHaveBeenCalled();

    const remoteUntouched = await submit({
      deviceId: 'remote-mac',
      submittedPermissionMode: 'auto',
    });
    expect(remoteUntouched.environment.setDraftPermissionMode).not.toHaveBeenCalled();
    expect(remoteUntouched.invokeRemote).not.toHaveBeenCalledWith(
      'remote-mac',
      'maker:apply-new-maker-draft-pref',
      expect.anything(),
    );

    const remoteOverridden = await submit({
      deviceId: 'remote-mac',
      remoteDraftPermissionForDevice: 'bypassPermissions',
      submittedPermissionMode: 'bypassPermissions',
      remoteStoredPermission: 'ask',
    });
    expect(remoteOverridden.environment.setDraftPermissionMode).toHaveBeenCalledExactlyOnceWith('bypassPermissions');
    expect(remoteOverridden.environment.rememberRemoteDraftPermission).toHaveBeenCalledExactlyOnceWith(
      'remote-mac',
      'bypassPermissions',
    );
    expect(remoteOverridden.invokeRemote).toHaveBeenCalledWith(
      'remote-mac',
      'maker:apply-new-maker-draft-pref',
      [{ active: true, permissionMode: 'bypassPermissions' }],
    );

    const remotePluginOverridden = await submit({
      deviceId: 'remote-mac',
      activePluginEngine: engineWithBypass,
      remoteDraftPermissionForDevice: 'bypassPermissions',
      submittedPermissionMode: 'bypassPermissions',
      remoteStoredPermission: 'ask',
    });
    expect(remotePluginOverridden.environment.setDraftPermissionMode).toHaveBeenCalledExactlyOnceWith('bypassPermissions');
    expect(remotePluginOverridden.environment.rememberRemoteDraftPermission).toHaveBeenCalledExactlyOnceWith(
      'remote-mac',
      'bypassPermissions',
    );
    expect(remotePluginOverridden.invokeRemote).toHaveBeenCalledWith(
      'remote-mac',
      'maker:apply-new-maker-draft-pref',
      [{ active: true, permissionMode: 'bypassPermissions' }],
    );

    const remoteGoalOverridden = await submit({
      entry: 'goal',
      deviceId: 'remote-mac',
      remoteDraftPermissionForDevice: 'bypassPermissions',
      submittedPermissionMode: 'bypassPermissions',
      remoteStoredPermission: 'ask',
    });
    expect(remoteGoalOverridden.environment.setDraftPermissionMode).toHaveBeenCalledExactlyOnceWith('bypassPermissions');
    expect(remoteGoalOverridden.invokeRemote).toHaveBeenCalledWith(
      'remote-mac',
      'maker:apply-new-maker-draft-pref',
      [{ active: true, permissionMode: 'bypassPermissions' }],
    );

    const remoteFixedOverride = await submit({
      deviceId: 'remote-mac',
      remoteFixedPermission: 'bypassPermissions',
      submittedPermissionMode: 'bypassPermissions',
      remoteStoredPermission: 'ask',
    });
    expect(remoteFixedOverride.environment.setDraftPermissionMode).not.toHaveBeenCalled();
    expect(remoteFixedOverride.environment.rememberRemoteDraftPermission).toHaveBeenCalledExactlyOnceWith(
      'remote-mac',
      'bypassPermissions',
    );
    expect(remoteFixedOverride.invokeRemote).toHaveBeenCalledWith(
      'remote-mac',
      'maker:apply-new-maker-draft-pref',
      [{ active: true, permissionMode: 'bypassPermissions' }],
    );

    const sharedPeer = sharedTaskHostPeer('st-1', 'peer-1');
    const sharedPeerSend = await submit({
      deviceId: sharedPeer,
      remoteDraftPermissionForDevice: 'bypassPermissions',
      submittedPermissionMode: 'bypassPermissions',
      remoteStoredPermission: 'ask',
    });
    expect(sharedPeerSend.environment.setDraftPermissionMode).not.toHaveBeenCalled();
    expect(sharedPeerSend.environment.rememberRemoteDraftPermission).not.toHaveBeenCalled();
    expect(sharedPeerSend.invokeRemote).not.toHaveBeenCalledWith(
      sharedPeer,
      'maker:apply-new-maker-draft-pref',
      expect.anything(),
    );

    const navigateOnRemoteFailure = vi.fn();
    const failedRemote = await submit({
      deviceId: 'remote-mac',
      remoteDraftPermissionForDevice: 'bypassPermissions',
      submittedPermissionMode: 'bypassPermissions',
      remoteStoredPermission: 'ask',
      createRemote: async () => { throw new Error('remote create failed'); },
      navigate: navigateOnRemoteFailure,
    });
    expect(failedRemote.environment.setDraftPermissionMode).not.toHaveBeenCalled();
    expect(failedRemote.invokeRemote).not.toHaveBeenCalledWith(
      'remote-mac',
      'maker:apply-new-maker-draft-pref',
      expect.anything(),
    );
    const [failedPreview] = failedRemote.remoteProjectsStore.setCreationPreview.mock.calls.at(-1)!;
    await failedPreview.editAfterFailure();
    expect(navigateOnRemoteFailure).toHaveBeenLastCalledWith(
      '/cc-agent/new',
      expect.objectContaining({
        state: expect.objectContaining({
          remotePermissionSelection: { deviceId: 'remote-mac', permissionMode: 'bypassPermissions' },
        }),
      }),
    );

    const failedRemotePlugin = await submit({
      deviceId: 'remote-mac',
      activePluginEngine: engineWithBypass,
      remoteDraftPermissionForDevice: 'bypassPermissions',
      submittedPermissionMode: 'bypassPermissions',
      remoteStoredPermission: 'ask',
      createRemote: async () => { throw new Error('remote plugin create failed'); },
      navigate: navigateOnRemoteFailure,
    });
    expect(failedRemotePlugin.environment.setDraftPermissionMode).not.toHaveBeenCalled();
    expect(failedRemotePlugin.invokeRemote).not.toHaveBeenCalledWith(
      'remote-mac',
      'maker:apply-new-maker-draft-pref',
      expect.anything(),
    );
    const failedPluginPreview = failedRemotePlugin.remoteProjectsStore.setCreationPreview.mock.calls.at(-1)![0];
    await failedPluginPreview.editAfterFailure();
    expect(navigateOnRemoteFailure).toHaveBeenLastCalledWith(
      '/cc-agent/new',
      expect.objectContaining({
        state: expect.objectContaining({
          remotePermissionSelection: { deviceId: 'remote-mac', permissionMode: 'bypassPermissions' },
        }),
      }),
    );

    const askOnlyPluginEngine: ActivePluginEngine = {
      ...syntheticPluginEngine,
      engine: {
        ...syntheticPluginEngine.engine,
        permissionModes: [{ id: 'ask', displayName: 'Default' }],
        defaultPermissionMode: 'ask',
      },
      permissionMode: 'ask',
    };
    const fixedDowngradedPlugin = await submit({
      deviceId: 'remote-mac',
      activePluginEngine: askOnlyPluginEngine,
      remoteFixedPermission: 'bypassPermissions',
      submittedPermissionMode: 'bypassPermissions',
      remoteStoredPermission: 'auto',
    });
    expect(fixedDowngradedPlugin.environment.rememberRemoteDraftPermission).not.toHaveBeenCalled();
    expect(fixedDowngradedPlugin.invokeRemote).not.toHaveBeenCalledWith(
      'remote-mac',
      'maker:apply-new-maker-draft-pref',
      expect.anything(),
    );

    const rejectedWriteBack = await submit({
      deviceId: 'remote-mac',
      remoteDraftPermissionForDevice: 'bypassPermissions',
      submittedPermissionMode: 'bypassPermissions',
      remoteStoredPermission: 'ask',
      applyDraftPrefReject: true,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(rejectedWriteBack.environment.rememberRemoteDraftPermission).toHaveBeenCalledExactlyOnceWith(
      'remote-mac',
      'bypassPermissions',
    );
    expect(rejectedWriteBack.environment.rollbackRemoteDraftPermission).toHaveBeenCalledExactlyOnceWith(
      'remote-mac',
      77,
    );

    const providerPeer = providerShareHostPeer('ps-1', 'peer-1');
    const providerPeerSend = await submit({
      deviceId: providerPeer,
      remoteDraftPermissionForDevice: 'bypassPermissions',
      submittedPermissionMode: 'bypassPermissions',
      remoteStoredPermission: 'ask',
    });
    expect(providerPeerSend.environment.setDraftPermissionMode).not.toHaveBeenCalled();
    expect(providerPeerSend.environment.rememberRemoteDraftPermission).not.toHaveBeenCalled();
    expect(providerPeerSend.invokeRemote).not.toHaveBeenCalledWith(
      providerPeer,
      'maker:apply-new-maker-draft-pref',
      expect.anything(),
    );

    const remoteGoalOwnerSwitched = await submit({
      entry: 'goal',
      deviceId: 'remote-mac',
      remoteDraftPermissionForDevice: 'bypassPermissions',
      submittedPermissionMode: 'bypassPermissions',
      remoteStoredPermission: 'ask',
      switchOwnerDuringCreate: true,
    });
    expect(remoteGoalOwnerSwitched.environment.rememberCreatedWorkspace).not.toHaveBeenCalled();
    expect(remoteGoalOwnerSwitched.environment.rememberRemoteDraftPermission).not.toHaveBeenCalled();

    const computeMirroredPlugin = runInNewContext(executable('mirroredControlledPluginEngineMemo'), {
      controlledPluginEnginesAllowed: true,
      remoteDraftState: {
        status: 'ready',
        value: {
          permissionMode: 'plan',
          selectedPluginEngine: { providerId: 'acp-plugin:agy:agy', modelId: 'gemini-4-neon' },
        },
      },
      isPluginEnginePermissionModeId,
    });
    expect(computeMirroredPlugin()).toEqual({ providerId: 'acp-plugin:agy:agy', modelId: 'gemini-4-neon' });
    const computeMirroredPluginBypass = runInNewContext(executable('mirroredControlledPluginEngineMemo'), {
      controlledPluginEnginesAllowed: true,
      remoteDraftState: {
        status: 'ready',
        value: {
          permissionMode: 'bypassPermissions',
          selectedPluginEngine: { providerId: 'acp-plugin:agy:agy', modelId: 'gemini-4-neon' },
        },
      },
      isPluginEnginePermissionModeId,
    });
    expect(computeMirroredPluginBypass()).toEqual({
      providerId: 'acp-plugin:agy:agy',
      modelId: 'gemini-4-neon',
      permissionMode: 'bypassPermissions',
    });
  });
});

describe('a merged source route attached to a local plugin engine', () => {
  const names = ['restrictedDraftPluginEngine', 'sourcePinnedForRouting', 'sourceRoutesImplicit', 'unresolvedDraftPluginEngine',
    'activeModelGroup', 'implicitDraftSourceRoute', 'effectiveDisplayModelGroup', 'pluginEngineModelIssue', 'localModelIssue'];
  const found = new Map<string, string>();
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && names.includes(node.name.text) && node.initializer) {
      const memo = ts.isCallExpression(node.initializer) && node.initializer.expression.getText(source) === 'useMemo';
      found.set(node.name.text, memo
        ? `(${(node.initializer as ts.CallExpression).arguments[0]!.getText(source)})()` : node.initializer.getText(source));
    }
    ts.forEachChild(node, collect);
  };
  collect(source);
  const declared = names.filter((name) => found.has(name));
  const pageCode = ts.transpileModule(`${declared.map((name) => `const ${name} = ${found.get(name)};`).join('\n')}
    ({ activeModelGroup, effectiveDisplayModelGroup, localModelIssue });`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

  const local = syntheticPluginEngine.engine;
  const saved = { providerId: local.providerId, modelId: syntheticPluginEngine.modelId };
  const others = [{ id: 'other', displayName: 'Other' }];
  const merged = { type: 'route' as const, id: 'src:merged' };
  const config: ModelGroupsConfig = { routes: [
    { id: merged.id, name: 'Merged', strategy: 'order', parent: { id: 'merged', name: 'Merged' }, candidates: [
      { agentKind: 'acp', providerId: saved.providerId, model: saved.modelId }, { agentKind: 'pi', providerId: 'custom:other', model: 'other' }] },
    { id: 'src:builtin', name: 'Built-in', strategy: 'order', parent: { id: 'builtin', name: 'Built-in' }, candidates: [
      { agentKind: 'pi', providerId, model: modelId }] },
  ] };
  const routed: ModelGroupResolveResult = {
    outcome: 'routed', groupName: 'Merged', modelName: modelId, sourceName: 'Other', why: 'order', quota: null, trace: [],
    route: { agentKind: 'pi', providerId, model: modelId },
  };
  const unavailable: ModelGroupResolveResult = { outcome: 'unavailable', groupName: 'Merged', trace: [] };
  const open = async (options: {
    engine?: Partial<ActivePluginEngine['engine']>; selection?: typeof saved | null; modelGroup?: typeof merged | null;
    entry?: 'send' | 'goal'; route?: ModelGroupResolveResult;
  }) => {
    const engine = { ...local, ...options.engine };
    const selection = options.selection === undefined ? saved : options.selection;
    const modelGroup = options.modelGroup === undefined ? merged : options.modelGroup;
    const activePluginEngine = resolveActivePluginEngine([engine], selection, 'default');
    const draft = { deviceLinkDeviceId: null, remoteHostId: null, remoteModelChoice: undefined, modelGroup,
      pluginEngine: selection, pluginEngineSourcePinned: false, sourcePinned: false };
    const page = runInNewContext(pageCode, {
      draft, activePluginEngine, restrictedPluginEngine, pluginEngineChoices: [engine],
      controlledPluginEnginesAllowed: false, pluginEnginesAllowed: true, dlPluginEngine: null, rememberedPluginEngineDeviceId: undefined,
      activeDraftModelGroupSelection: modelGroup, isDraftSourcePinned: draftStore.isDraftSourcePinned,
      modelGroupsAllowed: true, modelGroupsConfig: config, devicesModelGroups: new Map(), isDeviceLinkDraft: false,
      effectiveRemoteHostId: null, effectiveAgentDeviceId: null, activePluginModel: null, usesDeviceCatalog: false,
      attachedSourceRouteForPluginEngine, implicitSourceRouteSelection, isLocalCustomModelGroupSelection, findModelGroupRoute,
      chatInitialProviderId: providerId, draftInitialModel: modelId, localPluginEnginePending: false,
      savedPluginEngineIssue: draftEffort.savedPluginEngineIssue, savedDraft: { defaultTupleSelectionCustomized: false },
      localAlternate: null, activeRestoredWorkdir: null,
    }) as { activeModelGroup: typeof merged | null; effectiveDisplayModelGroup: typeof merged | null; localModelIssue: string | null };
    const result = await submit({
      entry: options.entry, activePluginEngine, activeModelGroup: page.activeModelGroup, sourceRoutes: config,
      sourcePinnedDraft: draft, modelGroupRoute: options.route ?? routed, localModelIssueText: page.localModelIssue ?? undefined,
    });
    return { page, result };
  };

  it.each((['send', 'goal'] as const).flatMap((entry) => [
    { entry, list: 'an empty list', models: [], modelGroup: merged, route: routed },
    { entry, list: 'an empty list and no route source', models: [], modelGroup: merged, route: unavailable },
    { entry, list: 'other models only', models: others, modelGroup: merged, route: routed },
    { entry, list: 'other models only and no route source', models: others, modelGroup: merged, route: unavailable },
    { entry, list: 'an implicit built-in route', models: [], modelGroup: null, route: unavailable },
  ]))('does not create a $entry with another provider when the engine is restricted with $list', async ({ entry, models, modelGroup, route }) => {
    const { page, result } = await open({ entry, engine: { models, defaultModelAllowed: false }, modelGroup, route });
    expect(page).toEqual({ activeModelGroup: null, effectiveDisplayModelGroup: null, localModelIssue: 'source' });
    expect(result.ipcCreate).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
    if (entry === 'send') expect(result.toastWarning).toHaveBeenCalledWith('source');
    else expect(result.errors[0]).toMatchObject({ message: 'source' });
  });

  it.each([
    { state: 'the restricted list offers the model again', engine: { defaultModelAllowed: false } },
    { state: 'an unrestricted list has not arrived', engine: { models: [] } },
  ])('routes through the attached sources when $state', async ({ engine }) => {
    const { page, result } = await open({ engine });
    expect(page).toEqual({ activeModelGroup: merged, effectiveDisplayModelGroup: merged, localModelIssue: null });
    expect(result.ipcCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentKind: 'pi', providerId, model: modelId }));
  });

  it('keeps the saved engine model when a listed route has no available source', async () => {
    const { result } = await open({ engine: { defaultModelAllowed: false }, route: unavailable });
    expect(result.ipcCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      agentKind: 'acp', providerId: saved.providerId, model: saved.modelId,
    }));
  });

  it.each([
    { choice: 'a listed engine model', selection: { ...saved, modelId: 'other' }, modelGroup: null, created: { agentKind: 'acp', providerId: saved.providerId, model: 'other' } },
    { choice: 'the merged route itself', selection: null, modelGroup: merged, created: { agentKind: 'pi', providerId, model: modelId } },
    { choice: 'a built-in model', selection: null, modelGroup: null, created: { agentKind: 'pi', providerId, model: modelId } },
  ])('accepts a manual change to $choice while the engine is restricted', async ({ selection, modelGroup, created }) => {
    const { page, result } = await open({ engine: { models: others, defaultModelAllowed: false }, selection, modelGroup });
    expect(page.localModelIssue).toBeNull();
    expect(result.ipcCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(created));
  });

  it('leaves the existing routing of an uninstalled or suspended engine unchanged', async () => {
    const { page } = await open({ engine: { models: [], defaultModelAllowed: false, availability: { state: 'unavailable' } } });
    expect(page).toEqual({ activeModelGroup: merged, effectiveDisplayModelGroup: merged, localModelIssue: null });
  });
});

describe('custom smart route with an ACP plugin engine preview', () => {
  const names = ['restrictedDraftPluginEngine', 'sourcePinnedForRouting', 'sourceRoutesImplicit', 'unresolvedDraftPluginEngine',
    'activeModelGroup', 'implicitDraftSourceRoute', 'effectiveDisplayModelGroup', 'pluginEngineModelIssue', 'localModelIssue'];
  const found = new Map<string, string>();
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && names.includes(node.name.text) && node.initializer) {
      const memo = ts.isCallExpression(node.initializer) && node.initializer.expression.getText(source) === 'useMemo';
      found.set(node.name.text, memo
        ? `(${(node.initializer as ts.CallExpression).arguments[0]!.getText(source)})()` : node.initializer.getText(source));
    }
    ts.forEachChild(node, collect);
  };
  collect(source);
  const declared = names.filter((name) => found.has(name));
  const pageCode = ts.transpileModule(`${declared.map((name) => `const ${name} = ${found.get(name)};`).join('\n')}
    ({ activeModelGroup, effectiveDisplayModelGroup, localModelIssue });`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

  const local = syntheticPluginEngine.engine;
  const saved = { providerId: local.providerId, modelId: syntheticPluginEngine.modelId };
  const custom = { type: 'route' as const, id: 'custom:acp-first' };
  const merged = { type: 'route' as const, id: 'src:merged' };
  const config: ModelGroupsConfig = { routes: [
    { id: custom.id, name: 'Gemini First', strategy: 'order', candidates: [
      { agentKind: 'acp', providerId: saved.providerId, model: saved.modelId },
      { agentKind: 'pi', providerId, model: modelId },
    ] },
    { id: merged.id, name: 'Merged', strategy: 'order', parent: { id: 'merged', name: 'Merged' }, candidates: [
      { agentKind: 'acp', providerId: saved.providerId, model: saved.modelId },
    ] },
  ] };
  const routedBuiltin: ModelGroupResolveResult = {
    outcome: 'routed', groupName: 'Gemini First', modelName: modelId, sourceName: 'Fallback', why: 'order', quota: null, trace: [],
    route: { agentKind: 'pi', providerId, model: modelId },
  };
  const routedAcp: ModelGroupResolveResult = {
    outcome: 'routed', groupName: 'Gemini First', modelName: saved.modelId, sourceName: 'Gemini', why: 'order', quota: null, trace: [],
    route: { agentKind: 'acp', providerId: saved.providerId, model: saved.modelId },
  };
  const unavailable: ModelGroupResolveResult = { outcome: 'unavailable', groupName: 'Gemini First', trace: [] };

  const openCustom = async (options: {
    engine?: Partial<ActivePluginEngine['engine']>;
    selection?: { providerId: string; modelId: string; deviceId?: string } | null;
    entry?: 'send' | 'goal';
    route?: ModelGroupResolveResult | null;
    routesConfig?: ModelGroupsConfig;
    deviceId?: string;
    dlPluginEngine?: PluginEngineSelection | null;
  } = {}) => {
    const engine = { ...local, ...options.engine };
    const selection: { providerId: string; modelId: string; deviceId?: string } | null =
      options.selection === undefined ? saved : options.selection;
    const routesConfig = options.routesConfig ?? config;
    const isRemote = Boolean(options.deviceId);
    const activePluginEngine = resolveActivePluginEngine([engine], isRemote ? (options.dlPluginEngine ?? null) : selection, 'default');
    const rememberedPluginEngineDeviceId = isRemote ? undefined : selection?.deviceId;
    const draft = { deviceLinkDeviceId: options.deviceId ?? null, remoteHostId: null, remoteModelChoice: undefined, modelGroup: custom,
      pluginEngine: selection, pluginEngineSourcePinned: false, sourcePinned: false };
    const page = runInNewContext(pageCode, {
      draft, activePluginEngine, restrictedPluginEngine, pluginEngineChoices: [engine],
      controlledPluginEnginesAllowed: isRemote, pluginEnginesAllowed: !isRemote, dlPluginEngine: options.dlPluginEngine ?? null, rememberedPluginEngineDeviceId,
      activeDraftModelGroupSelection: custom, isDraftSourcePinned: draftStore.isDraftSourcePinned,
      modelGroupsAllowed: true, modelGroupsConfig: routesConfig, devicesModelGroups: new Map(), isDeviceLinkDraft: isRemote,
      effectiveRemoteHostId: null, effectiveAgentDeviceId: null, activePluginModel: null, usesDeviceCatalog: isRemote,
      attachedSourceRouteForPluginEngine, implicitSourceRouteSelection, isLocalCustomModelGroupSelection, findModelGroupRoute,
      chatInitialProviderId: providerId, draftInitialModel: modelId, localPluginEnginePending: false,
      savedPluginEngineIssue: draftEffort.savedPluginEngineIssue, savedDraft: { defaultTupleSelectionCustomized: false },
      localAlternate: null, activeRestoredWorkdir: null,
    }) as { activeModelGroup: typeof custom | null; effectiveDisplayModelGroup: typeof custom | null; localModelIssue: string | null };
    const resolvedRoute = options.route === undefined ? routedBuiltin : options.route;
    const result = await submit({
      entry: options.entry,
      deviceId: options.deviceId,
      dlPluginEngine: options.dlPluginEngine,
      activePluginEngine,
      activeModelGroup: page.activeModelGroup,
      sourceRoutes: routesConfig,
      sourcePinnedDraft: draft,
      rememberedPluginEngineDeviceId,
      resolveDraftModelGroupImpl: async () => resolvedRoute,
      localModelIssueText: page.localModelIssue ?? undefined,
    });
    return { page, result };
  };

  it('keeps the custom route binding over implicit merged routes and routes through resolveDraftModelGroup', async () => {
    const { page, result } = await openCustom({ route: routedAcp });
    expect(page).toEqual({ activeModelGroup: custom, effectiveDisplayModelGroup: custom, localModelIssue: null });
    expect(result.environment.resolveDraftModelGroup).toHaveBeenCalledWith(custom, expect.any(Object));
    expect(result.environment.bindModelGroupSession).toHaveBeenCalledWith(expect.any(String), custom, routedAcp.route);
  });

  it('does not send with a disabled ACP preview candidate and preserves the custom route binding', async () => {
    const disabledConfig: ModelGroupsConfig = { routes: [
      { id: custom.id, name: 'Gemini First', strategy: 'order', candidates: [
        { agentKind: 'acp', providerId: saved.providerId, model: saved.modelId, off: true },
        { agentKind: 'pi', providerId, model: modelId },
      ] },
    ] };
    const fallback = await openCustom({ routesConfig: disabledConfig, route: routedBuiltin });
    expect(fallback.page).toEqual({ activeModelGroup: custom, effectiveDisplayModelGroup: custom, localModelIssue: null });
    expect(fallback.result.environment.resolveDraftModelGroup).toHaveBeenCalledWith(custom, expect.any(Object));
    expect(fallback.result.ipcCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentKind: 'pi', providerId, model: modelId }));
    expect(fallback.result.environment.bindModelGroupSession).toHaveBeenCalledWith(expect.any(String), custom, routedBuiltin.route);

    const allUnavailable = await openCustom({ routesConfig: disabledConfig, route: unavailable });
    expect(allUnavailable.result.ipcCreate).not.toHaveBeenCalled();
    expect(allUnavailable.result.sendMessage).not.toHaveBeenCalled();
    expect(allUnavailable.result.clearDraft).not.toHaveBeenCalled();
    expect(allUnavailable.result.toastError).toHaveBeenCalledWith('newChat.modelSelector.source.emptyTitle');
  });

  it.each(['send', 'goal'] as const)('continues to other candidates when the remote ACP preview source is offline (%s)', async (entry) => {
    const { page, result } = await openCustom({
      entry,
      selection: { ...saved, deviceId: 'offline-mac' },
      route: routedBuiltin,
    });
    expect(page).toEqual({ activeModelGroup: custom, effectiveDisplayModelGroup: custom, localModelIssue: null });
    expect(result.toastWarning).not.toHaveBeenCalled();
    expect(result.environment.resolveDraftModelGroup).toHaveBeenCalledWith(custom, expect.any(Object));
    expect(result.ipcCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentKind: 'pi', providerId, model: modelId }));
  });

  it('continues to other candidates when the local ACP preview engine is restricted', async () => {
    const { page, result } = await openCustom({
      engine: { models: [], defaultModelAllowed: false },
      route: routedBuiltin,
    });
    expect(page).toEqual({ activeModelGroup: custom, effectiveDisplayModelGroup: custom, localModelIssue: null });
    expect(result.ipcCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentKind: 'pi', providerId, model: modelId }));
  });

  it.each(['send', 'goal'] as const)('blocks %s explicitly when every candidate in the custom route is unavailable instead of falling back to an old built-in model', async (entry) => {
    for (const selection of [{ ...saved, deviceId: 'offline-mac' }, saved] as const) {
      const { page, result } = await openCustom({
        entry,
        selection,
        route: unavailable,
      });
      expect(page).toEqual({ activeModelGroup: custom, effectiveDisplayModelGroup: custom, localModelIssue: null });
      expect(result.ipcCreate).not.toHaveBeenCalled();
      expect(result.sendMessage).not.toHaveBeenCalled();
      expect(result.clearDraft).not.toHaveBeenCalled();
      if (entry === 'send') expect(result.toastError).toHaveBeenCalledWith('newChat.modelSelector.source.emptyTitle');
      else expect(String(result.errors.at(-1))).toContain('newChat.modelSelector.source.emptyTitle');
    }
  });

  it.each(
    (['send', 'goal'] as const).flatMap((entry) => [
      { entry, kind: 'missing', route: { outcome: 'missing' as const, groupName: 'Gemini First', trace: [] } },
      { entry, kind: 'null', route: null },
    ]),
  )('blocks $entry explicitly when custom route resolution returns $kind instead of falling back to an old built-in model', async ({ entry, route }) => {
    const { page, result } = await openCustom({ entry, route });
    expect(page).toEqual({ activeModelGroup: custom, effectiveDisplayModelGroup: custom, localModelIssue: null });
    expect(result.ipcCreate).not.toHaveBeenCalled();
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.clearDraft).not.toHaveBeenCalled();
    if (entry === 'send') expect(result.toastError).toHaveBeenCalledWith('newChat.modelSelector.source.emptyTitle');
    else expect(String(result.errors.at(-1))).toContain('newChat.modelSelector.source.emptyTitle');
  });

  it('keeps remote draft routing untouched when a controlled device route shares an id with a local custom route', async () => {
    const remoteUnavailablePlugin = { providerId: saved.providerId, modelId: saved.modelId, deviceId: 'offline-peer' };
    const { page, result } = await openCustom({
      entry: 'send',
      deviceId: 'host',
      dlPluginEngine: remoteUnavailablePlugin,
      route: routedBuiltin,
    });
    expect(page.activeModelGroup).toBeNull();
    expect(result.toastWarning).toHaveBeenCalledWith('newChat.pluginEngines.unavailable');
    expect(result.environment.resolveDraftModelGroup).not.toHaveBeenCalled();
    expect(result.ipcCreate).not.toHaveBeenCalled();

    const remoteActiveResult = await submit({
      entry: 'send',
      deviceId: 'host',
      activeModelGroup: custom,
      activePluginEngine: syntheticPluginEngine,
      dlPluginEngine: saved,
      sourceRoutes: config,
      resolveDraftModelGroupImpl: async () => routedBuiltin,
    });
    expect(remoteActiveResult.environment.resolveDraftModelGroup).toHaveBeenCalledWith(
      merged,
      expect.objectContaining({ draftDeviceId: 'host' }),
    );
    expect(remoteActiveResult.environment.resolveDraftModelGroup).not.toHaveBeenCalledWith(custom, expect.anything());
  });
});

describe('custom smart route picked with a built-in model', () => {
  const builtinFirst: ModelGroupsConfig = { routes: [
    { id: 'r1', name: 'Saved', strategy: 'order', candidates: [{ agentKind: 'pi', providerId, model: 'another-model' }] },
  ] };
  const unavailable: ModelGroupResolveResult = { outcome: 'unavailable', groupName: 'Saved', trace: [{
    agentKind: 'pi', providerId, model: 'another-model', modelName: 'Another', sourceName: 'S', state: 'skipped', why: 'limited', quota: null,
  }] };
  const group = { type: 'route' as const, id: 'r1' };
  it.each((['send', 'goal'] as const).flatMap((entry) => [
    { entry, where: 'local', kind: 'unavailable', route: unavailable, remoteHostId: undefined },
    { entry, where: 'local', kind: 'null', route: null, remoteHostId: undefined },
    { entry, where: 'ssh', kind: 'unavailable', route: unavailable, remoteHostId: 'ssh-host' },
  ]))('keeps the existing fallback for $entry on $where when resolution returns $kind', async ({ entry, route, remoteHostId }) => {
    const result = await submit({
      entry, remoteHostId, providerId: 'independent', providers: [provider(), provider('independent')],
      sourceRoutes: builtinFirst, activeModelGroup: group, resolveDraftModelGroupImpl: async () => route,
    });
    expect({ toast: result.toastError.mock.calls, errors: result.errors.map(String) }).toEqual({ toast: [], errors: [] });
    expect(result.ipcCreate).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'independent' }));
  });
});

describe('the Lead default handed to a new-task team before the first send', () => {
  const names = ['restrictedDraftPluginEngine', 'sourcePinnedForRouting', 'sourceRoutesImplicit', 'unresolvedDraftPluginEngine',
    'activeModelGroup', 'implicitDraftSourceRoute', 'effectiveDisplayModelGroup', 'workerLeadVendor', 'workerLead'];
  const found = new Map<string, string>();
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && names.includes(node.name.text) && node.initializer) {
      const memo = ts.isCallExpression(node.initializer) && node.initializer.expression.getText(source) === 'useMemo';
      found.set(node.name.text, memo
        ? `(${(node.initializer as ts.CallExpression).arguments[0]!.getText(source)})()` : node.initializer.getText(source));
    }
    ts.forEachChild(node, collect);
  };
  collect(source);
  const leadCode = ts.transpileModule(`${names.map((name) => `const ${name} = ${found.get(name)};`).join('\n')}
    ({ effectiveDisplayModelGroup, workerLead });`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

  const engine = syntheticPluginEngine.engine;
  const merged = { type: 'route' as const, id: 'src:merged-anthropic' };
  const pluginMerged = { type: 'route' as const, id: 'src:merged-agy' };
  const custom = { type: 'route' as const, id: 'custom:fast' };
  const config: ModelGroupsConfig = { routes: [
    { id: merged.id, name: 'Anthropic', strategy: 'order', parent: { id: 'merged-anthropic', name: 'Anthropic' }, candidates: [
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5' },
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', agentDeviceId: 'device-studio' }] },
    { id: pluginMerged.id, name: 'Antigravity', strategy: 'order', parent: { id: 'merged-agy', name: 'Antigravity' }, candidates: [
      { agentKind: 'acp', providerId: engine.providerId, model: syntheticPluginEngine.modelId }] },
    { id: custom.id, name: 'Fast', strategy: 'order', candidates: [
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5' }] },
  ] };
  const lead = (options: {
    providerId?: string; modelGroup?: { type: 'route'; id: string; deviceId?: string } | null; sourcePinned?: boolean;
    remoteHostId?: string | null; modelGroupsAllowed?: boolean; plugin?: { deviceId?: string }; agentDeviceId?: string | null;
  } = {}) => {
    const modelGroup = options.modelGroup ?? null;
    const pluginEngine = options.plugin ? { ...syntheticPluginEngine, engine: { ...engine, ...options.plugin } } : null;
    const draft = { vendor: 'claude-code', deviceLinkDeviceId: null, remoteHostId: options.remoteHostId ?? null, remoteModelChoice: undefined,
      modelGroup, pluginEngine: pluginEngine && { providerId: engine.providerId, modelId: pluginEngine.modelId },
      pluginEngineSourcePinned: options.plugin ? options.sourcePinned ?? false : undefined, sourcePinned: options.sourcePinned ?? false };
    const deviceConfig: ModelGroupsConfig = { routes: config.routes.slice(0, 1) };
    return runInNewContext(leadCode, {
      draft, activePluginEngine: pluginEngine, restrictedPluginEngine, pluginEngineChoices: [engine],
      controlledPluginEnginesAllowed: false, pluginEnginesAllowed: true, dlPluginEngine: null, rememberedPluginEngineDeviceId: undefined,
      activeDraftModelGroupSelection: modelGroup, isDraftSourcePinned: draftStore.isDraftSourcePinned,
      modelGroupsAllowed: options.modelGroupsAllowed ?? true, modelGroupsConfig: config, isDeviceLinkDraft: false,
      devicesModelGroups: new Map([['device-studio', { config: deviceConfig, unsupported: false }]]),
      effectiveRemoteHostId: options.remoteHostId ?? null, effectiveAgentDeviceId: options.agentDeviceId ?? null, activePluginModel: null,
      attachedSourceRouteForPluginEngine, implicitSourceRouteSelection, isLocalCustomModelGroupSelection, findModelGroupRoute,
      chatInitialProviderId: options.providerId ?? 'anthropic', draftInitialModel: 'claude-opus-5-5', draftInitialEffort: 'high',
      effectiveFastMode: false, normalizeDbAgentKind, leadDefaultFromDraft,
    }) as { effectiveDisplayModelGroup: { id: string } | null; workerLead: ReturnType<typeof leadDefaultFromDraft> };
  };

  it.each([
    { name: 'an explicitly picked merged route', options: { modelGroup: merged }, route: merged.id },
    { name: 'an explicitly picked custom route', options: { modelGroup: custom }, route: custom.id },
    { name: 'a source inside a merged route', options: {}, route: merged.id },
    { name: 'a source on another computer inside a merged route', options: { agentDeviceId: 'device-studio' }, route: merged.id },
    { name: 'a plugin engine inside a merged route', options: { plugin: {} }, route: pluginMerged.id },
  ])('hands the route the first send binds for $name to the team Lead and its members', ({ options, route }) => {
    const { effectiveDisplayModelGroup, workerLead } = lead(options);
    expect(effectiveDisplayModelGroup?.id).toBe(route);
    expect(workerLead.model?.modelGroup).toBe(route);
  });

  it.each([
    { name: 'a source outside every merged route', options: { providerId: 'openai' } },
    { name: 'a source the user pinned', options: { sourcePinned: true } },
    { name: 'a plugin engine source the user pinned', options: { plugin: {}, sourcePinned: true } },
    { name: 'a plugin engine on another computer outside the merged route', options: { plugin: { deviceId: 'device-studio' } } },
    { name: 'a task on an SSH host', options: { remoteHostId: 'ssh-host' } },
    { name: 'a host without model groups', options: { modelGroupsAllowed: false } },
    { name: 'a route picked on another computer', options: { modelGroup: { ...merged, deviceId: 'device-studio' } } },
  ])('keeps the team Lead on its single source for $name', ({ options }) => {
    expect(lead(options).workerLead.model).not.toHaveProperty('modelGroup');
  });
});
