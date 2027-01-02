import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import type { MockInstance } from 'vitest';
import { createHash } from 'node:crypto';
import { AsyncResource } from 'node:async_hooks';
import { withPluginPageTicket, consumePluginPageTicket, restorePluginPageSession } from '../../mcp-apps/pluginPageCall.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AttachmentGrantDeps } from '../../cindy-brain/attachmentGrant';
import { executePluginSettings, type AgentPluginOperation } from '../../cindy-brain/agentPluginManagement';
import { GhostCardService } from '../../cindy-brain/cardService';
import type { GhostPipeDispatcher } from '../../cindy-brain/pipeDispatcher';
import type {
  GhostSetupEnsureRequest,
  GhostSetupEnsureResult,
} from '../../cindy-brain/ghostSetupCoordinator';
import { getResolvedMainLocale, setMainLocale, t } from '../../i18n.desktop';
import { Session } from '@cindy/maker-core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { resolveGhostFsSessionSnapshot } from '../../maker-ipc/ghostFsSessionSnapshot';
import { createIpcError } from '../../../shared/ipc-errors';
import { registerPendingUpdateReader } from '../../plugin-market/pendingUpdateCore.js';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity';
import type { CindyGhostsHostDeps } from '../ghost.desktop';
import type { startPluginPublish } from '../../plugin-publisher/host.js';
import type { GhostInstallConsentPrompt } from '../../cindy-brain/ghostInstallConsent';
import { createAgentPluginUninstallPreparer, type PrepareAgentPluginUninstall } from '../../cindy-brain/agentPluginUninstall';
import { beginHeadlessGhostSetupTurn } from '../ghostSetupInteractionSurface';
import { beginUnattendedTurn } from '../unattendedTurn';
import { beginChannelToolScope } from '../../im/shared/channelToolScope';
import { STARTUP_GHOST_TOOLS_OWNER_KEY } from '../../cindy-brain/startupGhostTool';
import type { InstalledGhost, GhostSetupAssessment } from '../../../shared/ghost';
import type { PluginMarketPage } from '../../../shared/pluginMarket';
import type { GhostManager } from '../../cindy-brain/GhostManager.js';

const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-workdir-gate-'));
const prefsFile = () => path.join(tmpUserData, 'ghost-workdir-prefs.json');
const outsideDir = path.join(tmpUserData, 'outside');
const logWarnMock = vi.fn();
const logInfoMock = vi.fn();
const grantAttachmentsMock = vi.fn();
const { packGhostDirMock, prepareForgePackageMock, scaffoldGhostDirMock, forgeInstallPackageMock } = vi.hoisted(() => ({
  packGhostDirMock: vi.fn(),
  prepareForgePackageMock: vi.fn(),
  scaffoldGhostDirMock: vi.fn(),
  forgeInstallPackageMock: vi.fn(),
}));
const { completeForgePackStagingMock } = vi.hoisted(() => ({
  completeForgePackStagingMock: vi.fn(() => ({
    ticket: 'publish-token-1',
    installPath: '/host/staging/demo.cindy',
    agentCindyPath: 'demo-1.0.0.cindy',
    packageSha256: 'a'.repeat(64),
  })),
}));
const {
  publishTicketPeekMock,
  publishTicketConsumeMock,
  releaseForgePackStagingMock,
  startPluginPublishMock,
  currentPublisherIdentityMock,
  currentPublishTargetsMock,
} = vi.hoisted(() => ({
  publishTicketPeekMock: vi.fn(),
  publishTicketConsumeMock: vi.fn(),
  releaseForgePackStagingMock: vi.fn(),
  startPluginPublishMock: vi.fn<typeof startPluginPublish>(() => ({ transferId: 'transfer-1', uploadId: null })),
  currentPublisherIdentityMock: vi.fn<
    () => { membershipId: string; orgSlug: string; orgName: string } | null
  >(() => ({
    membershipId: 'member-1',
    orgSlug: 'acme',
    orgName: 'Acme',
  })),
  currentPublishTargetsMock: vi.fn<() => Array<'organization' | 'public'> | null>(() => ['organization', 'public']),
}));
const handoffHolder = vi.hoisted(() => ({ store: null as unknown }));
const releaseMutationMock = vi.fn();
const appSessionBoundaryPendingMock = vi.fn(() => false);
const appVersionMock = vi.fn(() => '2.3.4');
const captureMutationOwnerMock = vi.fn(() => ({
  mode: 'local' as const,
  dataOwnerId: 'test',
  generation: 0,
}));
const acquireMutationLeaseMock = vi.fn(() => releaseMutationMock);
const confirmRequestMock = vi.fn(async (): Promise<{ confirmed: boolean; allowDirs: boolean; reason?: string }> => ({ confirmed: true, allowDirs: false }));
const classifyLocalAttachmentPathMock = vi.fn();
const resolveGhostAttachmentUrlMock = vi.fn();
type TestLedgerRef = {
  hash: string;
  refKind: string;
  refId: string;
  originKind?: 'user' | 'tool';
};
const ledgerRefs: TestLedgerRef[] = [];
const ledgerHasRefMock = vi.fn(async (params: TestLedgerRef) =>
  ledgerRefs.some(
    (ref) =>
      ref.hash === params.hash &&
      ref.refKind === params.refKind &&
      ref.refId === params.refId &&
      (params.originKind === undefined || ref.originKind === params.originKind),
  ),
);
const ledgerHasGhostToolGrantMock = vi.fn(
  async (params: { hash: string; ghostId: string }) =>
    ledgerRefs.some(
      (ref) =>
        ref.hash === params.hash &&
        ref.refId === params.ghostId &&
        ref.originKind === 'tool' &&
        (ref.refKind === 'ghost-tool-grant' || ref.refKind === 'ghost-grant'),
    ),
);
const ledgerAddRefMock = vi.fn(async (params: TestLedgerRef) => {
  ledgerRefs.push({ ...params });
  return `ref-${ledgerRefs.length}`;
});
const githubConnectMock = vi.fn();
const instanceConfigMock = vi.fn<() => object | null>(() => null);
vi.mock('../../instance-runtime/config.js', () => ({ getInstanceConfig: instanceConfigMock }));
const callCindyMediaMock = vi.fn();
const callEvaluateMock = vi.fn();
const readEvaluationImageFileMock = vi.fn();
vi.mock('../../cindy-evaluate/runtime.js', () => ({ callEvaluate: callEvaluateMock, readEvaluationImageFile: readEvaluationImageFileMock }));
const dirDepositMock = vi.fn(() => ({ ok: true, receipt: { token: 'dir-ticket' } }));
const isPathInsideDirMock = vi.fn<(parent: string, child: string) => boolean>(() => false);
const saveDepositMock = vi.fn(() => ({ ok: true, receipt: { token: 'save-ticket' } }));
const liveGrantStateMock = vi.fn();
const prepareAgentPluginUninstallMock = vi.fn<PrepareAgentPluginUninstall>();
const alsSessionContextMock = vi.fn();
const cardRegisterMock = vi.hoisted(() => vi.fn());
const cardFinalizeMock = vi.hoisted(() => vi.fn<(callId: string) => boolean>(() => false));
const resolvedAttachmentOrigins: Array<'user' | 'tool' | undefined> = [];

vi.mock('electron', () => ({ app: { getPath: () => tmpUserData } }));
const githubSignIn = vi.hoisted(() => ({
  read: vi.fn(),
  open: vi.fn(() => true),
  startDeviceFlow: vi.fn(async (_options?: unknown, _signal?: AbortSignal) => ({ status: 'unavailable' }) as unknown),
}));
vi.mock('../../git-context/githubSetupIpc.js', () => ({
  readGithubConnection: githubSignIn.read,
  openGithubSignIn: githubSignIn.open,
  startGithubDeviceFlow: githubSignIn.startDeviceFlow,
}));
vi.mock('../../file-browser/remote-deps.js', () => ({ getRemoteFileBrowser: () => ({ request: vi.fn() }) }));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(tmpUserData, ...parts),
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: 'member-1', generation: 7 }),
  activeOwnerScopeKey: () => 'cloud:member-1:7',
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'member-1', ownerGeneration: 7 }),
  isAppSessionBoundaryPending: appSessionBoundaryPendingMock,
}));
vi.mock('../../maker-host/logger-adapter.js', () => {
  const createMakerLogger = () => ({
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    fatal: () => {},
    child: () => createMakerLogger(),
    isDebugEnabled: () => false,
  });
  return { createMakerLogger, desktopMakerLogger: createMakerLogger() };
});
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: logInfoMock, warn: logWarnMock, error: () => {}, debug: () => {} }),
}));
vi.mock('@cindy/mcps', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/mcps')>();
  return {
    resolveLiziMcpSessionContext: actual.resolveLiziMcpSessionContext,
    authorizedSessionPathStillBound: actual.authorizedSessionPathStillBound,
    getLiziMcpSessionContext: () => alsSessionContextMock(),
  };
});

const isAuthorizationSessionMock = vi.fn(async () => false);
vi.mock('../../maker-ipc/botAuthorizationHost.js', () => ({ isBotAuthorizationSession: isAuthorizationSessionMock }));
const authorizationRequestMock = vi.fn(async () => ({ ok: true as const }));
vi.mock('../../maker-ipc/botAuthorizationService.js', () => ({
  getBotAuthorizationService: () => ({ request: authorizationRequestMock }),
}));

const WORKDIR = '/proj/alpha';
const listMock = vi.fn<() => unknown[]>(() => []);
const scanCompleteMock = vi.fn(() => true);
const listInstalledMock = vi.fn(() => listMock());
const listInstalledAsyncMock = vi.fn(async () => listMock());
const findInstalledInstanceMock = vi.fn((id: string) =>
  listMock().find(ghost => installedGhostStoragePart(ghost as InstalledGhost) === id));
const approvedReceiptMock = vi.fn<(...args: unknown[]) => { manifest: InstalledGhost["manifest"] } | null>(() => null);
const forgeSampleManagerMock = vi.fn<() => GhostManager | undefined>();
const activeSessionAvailableMock = vi.fn<(ghostId: string) => boolean>(() => true);
const dispatchMock = vi.fn<GhostPipeDispatcher['callGhostTool']>(async () => ({ ok: true, result: 'done' }));
const setupAssessmentMock = vi.fn((_ghostId: string): GhostSetupAssessment => {
  void _ghostId;
  return {
    state: 'ready' as const,
    revision: 0,
    groups: [],
  };
});
const ensureReadyMock = vi.fn(
  async (_request: GhostSetupEnsureRequest): Promise<GhostSetupEnsureResult> => {
    void _request;
    return {
      ok: true as const,
      assessment: { state: 'ready' as const, revision: 0, groups: [] },
    };
  },
);
const sessionSnapshotMock = vi.fn(async (): Promise<{
  workingDir: string;
  permissionMode: string;
  planModeEnabled: boolean;
  remoteHostId: string | null;
}> => ({
  workingDir: WORKDIR,
  permissionMode: 'auto',
  planModeEnabled: false,
  remoteHostId: null,
}));
vi.mock('../../cindy-brain/index.js', () => ({
  connectGhostGithubAccount: githubConnectMock,
  getGhostManager: () => forgeSampleManagerMock() ?? ({ list: listInstalledMock,
    findInstalledInstance: findInstalledInstanceMock,
    readApprovedInstallReceipt: approvedReceiptMock, managedRootDirs: () => [], isInstallationScanComplete: scanCompleteMock }),
  listInstalledGhostsAsync: listInstalledAsyncMock,
  ghostForgeForbiddenRootDirs: () => [],
  listAvailableGhostsForAuthorization: () => listMock(),
  findAvailableGhostForAuthorization: (id: string) =>
    listMock().find((ghost) => (ghost as InstalledGhost).manifest?.id === id) ?? null,
  captureGhostMutationOwnerForMcp: captureMutationOwnerMock,
  acquireGhostMutationLeaseForMcp: acquireMutationLeaseMock,
  installOrUpdateLocalGhostPackageFromForge: forgeInstallPackageMock,
  prepareAgentPluginUninstall: (...args: Parameters<PrepareAgentPluginUninstall>) => prepareAgentPluginUninstallMock(...args),
  executeAgentPluginOperation: (ghost: InstalledGhost, request: AgentPluginOperation, current: () => boolean,
    call = dispatchMock) => request.kind === 'settings'
    ? executePluginSettings(ghost, request.operation, current, call)
    : Promise.resolve({ ok: false }),
  getGhostPipeDispatcher: () => ({ callGhostTool: dispatchMock }),
  getGhostCardService: () => ({ registerCall: cardRegisterMock, finalizeCall: cardFinalizeMock, isTurnEnd: () => false }),
  getGhostSetupAssessment: setupAssessmentMock,
  isGhostAvailableForActiveSession: activeSessionAvailableMock,
  getGhostHandoffStore: () => handoffHolder.store,
}));
vi.mock('../../cindy-brain/ghostSetupCoordinator.js', () => ({
  getGhostSetupCoordinator: () => ({
    ensureReady: ensureReadyMock,
  }),
}));
vi.mock('../../cindy-brain/attachmentGrant.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../cindy-brain/attachmentGrant.js')>(),
  grantAttachmentsToGhost: grantAttachmentsMock,
  MAX_GRANT_ATTACHMENTS: 4,
  MAX_GRANT_ONLY_ATTACHMENTS: 32,
}));
vi.mock('../../cindy-brain/dirDeposit.js', async importOriginal => ({
  collectDirFiles: () => ({ ok: true, files: [], totalBytes: 0 }),
  getDirDepositVault: () => ({ deposit: dirDepositMock }),
  getSaveDepositVault: () => ({ deposit: saveDepositMock }),
  isPathInsideDir: isPathInsideDirMock,
  isDepositExcludedFileName: (await importOriginal<typeof import('../../cindy-brain/dirDeposit.js')>()).isDepositExcludedFileName,
}));
vi.mock('../../cindy-brain/ghostGrantConfirmBridge.js', () => ({
  getGhostGrantConfirmBridge: () => ({ request: confirmRequestMock }),
}));
vi.mock('../../cindy-brain/ghostLocalPathGrant.js', () => ({
  classifyLocalAttachmentPath: classifyLocalAttachmentPathMock,
}));
vi.mock('../../cindy-brain/cardService.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../cindy-brain/cardService.js')>(), withCardToken: (r: unknown) => r,
}));
vi.mock('../../cindy-brain/forge.js', () => ({
  loadForgeGuide: async () => ({ FORGE_GUIDE: 'guide', FORGE_PAGE_MANUAL: 'pages' }),
  packGhostDir: packGhostDirMock,
  prepareForgePackage: prepareForgePackageMock,
  scaffoldGhostDir: scaffoldGhostDirMock,
}));
vi.mock('../../cindy-brain/forgePackStaging.js', () => ({
  completeForgePackStaging: completeForgePackStagingMock,
  getForgePackStagingController: () => ({
    peek: publishTicketPeekMock,
    consume: publishTicketConsumeMock,
    releaseStaging: releaseForgePackStagingMock,
  }),
  invalidateForgePackTicket: vi.fn(),
  releaseForgePackStaging: releaseForgePackStagingMock,
}));
vi.mock('../../localDb/ipc/sessions.js', () => ({
  getSessionFsSnapshot: sessionSnapshotMock,
}));
const audienceApi = vi.hoisted(() => ({
  publishContext: vi.fn<() => Promise<unknown>>(async () => ({ exists: false })),
  visibilitySummary: vi.fn(),
  updateVisibility: vi.fn(),
}));
vi.mock('../../plugin-author/host.js', () => ({
  pluginAuthorOrganizationScope: () => ({ id: 'acme', lease: 'acme-member-1' }),
  createPluginAuthorApi: () => audienceApi,
}));
vi.mock('../../plugin-publisher/host.js', () => ({
  currentPublisherIdentity: currentPublisherIdentityMock,
  currentPublishTargets: currentPublishTargetsMock,
  getPluginPublisherOrchestrator: vi.fn(),
  startPluginPublish: startPluginPublishMock,
  confirmVisibilityChange: vi.fn(async (_id, audience) => ({ confirmed: true, visibilityAudience: audience.initial })),
}));
vi.mock('../../cindy-media/blobStore.desktop.js', () => ({ supportedMime: (mime: string) => mime.startsWith('image/'), mimeForExt: (ext: string) => (['.csv', '.txt', ''].includes(ext) ? null : 'image/png') }));
vi.mock('../../cindy-media/ledger.js', () => ({
  hasRef: ledgerHasRefMock,
  hasGhostToolGrant: ledgerHasGhostToolGrantMock,
  addRef: ledgerAddRefMock,
}));
vi.mock('../../cindy-media/invocationService.js', () => ({
  callCindyMedia: callCindyMediaMock,
}));
vi.mock('../../cindy-media/publishImage.js', () => ({ publishImage: vi.fn() }));
vi.mock('../../cindy-media/attachmentGrantGate.js', () => ({ chatAttachmentOrigin: vi.fn() }));
vi.mock('../ghostAttachmentResolve.js', () => ({
  resolveGhostAttachmentUrl: resolveGhostAttachmentUrlMock,
}));

const communityReadMock = vi.fn();
const communitySubmitMock = vi.fn();
const communityDelistMock = vi.fn();
const communityPreparedMock = vi.fn();
vi.mock('../../plugin-contributions/host.js', () => ({
  listMyPlugins: (...args: unknown[]) => communityReadMock(...args),
  myPluginDetail: (...args: unknown[]) => communityReadMock(...args),
  delistPlugin: (...args: unknown[]) => communityDelistMock(...args),
  submitContribution: (...args: unknown[]) => communitySubmitMock(...args),
  mapContributionError: (error: unknown) => { throw error; },
}));
vi.mock('../../plugin-contributions/prepared.js', () => ({
  contributionOwnerKey: () => 'test-owner', assertContributionOwner: vi.fn(),
  getPreparedContribution: (...args: unknown[]) => communityPreparedMock(...args),
}));

const { appendPluginMarketDiscoveryPolicy, authorizeDesktopSessionPath, getCindyGhostsMcpDeps, getGhostRosterPrompt, getGhostRosterSnapshot, PLUGIN_MARKET_DISCOVERY_POLICY, setPageControlGhostProvider, isAgentPluginToolAvailableByInstance } = await import('../ghost.desktop');
const { publishTargetsFromPort } = await import('../ghost');
const { clearHostMcpPresentationReceipts, recordHostMcpPresentationReceipt, recoverHostMcpPresentationResult } =
  await import('../hostMcpPresentationStore');
const { createCindyGhostsMcpServer, handleGhostList, handleGhostInfo, handleGhostCall, handleGhostManual } = await import('cindy-tools');
const chatAttachments = await import('../../cindy-media/chatAttachments');
const { setGhostDisabledForWorkdir, listDisabledGhostIdsForWorkdir, isGhostDisabledForWorkdir } =
  await import('../../cindy-brain/ghostWorkdirPrefs');
import type { LiziMcpSessionContext } from '@cindy/mcps';

it.each(['local', 'remote'] as const)('retires the only Claude ghost_call presentation receipt (%s)', async (route) => {
  const sessionId = 'claude-presentation-' + route;
  const context = { agentKind: 'claude-code', workingDir: WORKDIR, sessionId };
  const remote = route === 'remote';
  const deps = getCindyGhostsMcpDeps(remote ? {
    agentKind: 'codex', workingDir: '',
    getSessionContext: () => ({ ...context, remoteHostId: 'ssh-test' }),
  } : context);
  const input = { ghost_id: 'art', tool: 'run', args: {} };
  const toolUseId = 'toolu_first';
  const recover = (id: string) => recoverHostMcpPresentationResult({
    sessionId, toolUseId: id, toolName: 'mcp:cindy:ghost_call', input, content: '<persisted-output/>',
  });
  try {
    const result = await handleGhostCall({
      ...deps, callGhostTool: async () => ({ ok: true, result: { xdt_card_id: 'first-card' } }),
    }, input, toolUseId);
    const block = result.content[0];
    expect(block.type).toBe('text');
    if (block.type !== 'text') throw new Error('Expected a text receipt');
    if (remote) recordHostMcpPresentationReceipt({
      sessionId, serverName: 'cindy', toolName: 'ghost_call', input, fullText: block.text,
    });
    expect(recover(toolUseId)).toBe(block.text);
    expect(recover('toolu_next')).toBeNull();
  } finally {
    clearHostMcpPresentationReceipts(sessionId);
  }
});

function chipGhost(
  id: string,
  capabilities: string[] = ['tool'],
  extra: Record<string, unknown> = {},
): unknown {
  return {
    enabled: true,
    manifest: {
      id,
      name: `Ghost ${id}`,
      kind: 'chip',
      tools: [{ name: 'run', description: 'd' }],
      ...(capabilities.includes('panel') ? { panel: { html: 'panel.html' } } : {}),
      ...(capabilities.includes('session-context') ? { sessionContext: true } : {}),
      ...extra,
    },
    ...(extra.network ? { approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' } } : {}),
  };
}

function manualOnlyGhost(): InstalledGhost {
  return {
    enabled: true,
    dir: path.join(tmpUserData, 'workflow-guide'),
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    manifest: {
      schemaVersion: 3,
      id: 'workflow-guide',
      name: 'Workflow Guide',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      whenToUse: 'Read project build instructions',
      manual: {
        items: [{ dir: 'docs/workflow', name: 'workflow-guide', description: 'Build workflow' }],
      },
    },
  };
}

type TestAgentKind = 'claude-code' | 'codex' | 'pi';

function makeDeps(
  agentKind: TestAgentKind = 'claude-code',
  sessionId: string | null = 's1',
  sessionInstanceId: string | null = sessionId ? `${sessionId}-instance` : null,
  vendorOptions: Record<string, unknown> = {},
  pluginMarket?: CindyGhostsHostDeps['pluginMarket'],
  requestHostPermission?: CindyGhostsHostDeps['requestHostPermission'],
) {
  const ctx = {
    agentKind,
    workingDir: WORKDIR,
    vendorOptions,
    ...(sessionId ? { sessionId } : {}),
    ...(sessionInstanceId ? { sessionInstanceId } : {}),
  } as unknown as LiziMcpSessionContext;
  alsSessionContextMock.mockReturnValue(agentKind === 'claude-code' ? undefined : ctx);
  return getCindyGhostsMcpDeps(agentKind === 'claude-code' ? ctx : undefined, {
    pluginMarket,
    getAppVersion: appVersionMock,
    getLiveSessionGrantState: liveGrantStateMock,
    ...(requestHostPermission ? { requestHostPermission } : {}),
  });
}

function clearAllPrefs(): void {
  for (const dir of [WORKDIR, `${WORKDIR} `, '/proj/beta', 'E:/Repo']) {
    for (const id of ['art', '_root__art', 'other', 'missing', 'sleeping', 'account', 'workflow-guide']) {
      setGhostDisabledForWorkdir(dir, id, false);
    }
  }
}

beforeEach(() => {
  authorizationRequestMock.mockClear();
  isAuthorizationSessionMock.mockResolvedValue(false);
  fs.mkdirSync(outsideDir, { recursive: true });
  approvedReceiptMock.mockReset();
  approvedReceiptMock.mockReturnValue(null);
  forgeSampleManagerMock.mockReset();
  listInstalledMock.mockClear();
  scanCompleteMock.mockReset();
  scanCompleteMock.mockReturnValue(true);
  listInstalledAsyncMock.mockClear();
  findInstalledInstanceMock.mockClear();
  githubConnectMock.mockReset();
  instanceConfigMock.mockReturnValue(null);
  listMock.mockReset();
  listMock.mockReturnValue([chipGhost('art'), chipGhost('other')]);
  activeSessionAvailableMock.mockReset();
  activeSessionAvailableMock.mockReturnValue(true);
  dispatchMock.mockClear();
  setupAssessmentMock.mockReset();
  setupAssessmentMock.mockReturnValue({ state: 'ready', revision: 0, groups: [] });
  ensureReadyMock.mockReset();
  ensureReadyMock.mockResolvedValue({
    ok: true,
    assessment: { state: 'ready', revision: 0, groups: [] },
  });
  grantAttachmentsMock.mockReset();
  grantAttachmentsMock.mockImplementation(
    async (
      deps: {
        resolveImageUrl: (url: string) => Promise<{
          absPath: string;
          originKind?: 'user' | 'tool';
          buffer?: Uint8Array;
        }>;
        addRef: (params: TestLedgerRef) => Promise<string>;
      },
      params: { urls: string[]; ghostId: string; maxCount?: number },
    ) => {
      if (params.urls.length > (params.maxCount ?? 4)) {
        return { ok: false, message: `附件过多(单次上限 ${params.maxCount ?? 4} 张)` };
      }
      const hashes: string[] = [];
      for (const url of params.urls) {
        const resolved = await deps.resolveImageUrl(url);
        resolvedAttachmentOrigins.push(resolved.originKind);
        const buffer = resolved.buffer ?? (await fs.promises.readFile(resolved.absPath));
        const hash = createHash('sha256').update(buffer).digest('hex');
        const originKind = resolved.originKind ?? 'user';
        await deps.addRef({
          hash,
          refKind: originKind === 'user' ? 'ghost-grant' : 'ghost-tool-grant',
          refId: params.ghostId,
          originKind,
        });
        hashes.push(hash);
      }
      return { ok: true, hashes };
    },
  );
  resolvedAttachmentOrigins.length = 0;
  confirmRequestMock.mockReset();
  confirmRequestMock.mockResolvedValue({ confirmed: true, allowDirs: false });
  classifyLocalAttachmentPathMock.mockReset();
  classifyLocalAttachmentPathMock.mockImplementation((url: string) => {
    const stat = fs.statSync(url);
    return {
      kind: 'outside-workdir',
      absPath: url,
      mimeType: 'image/png',
      size: stat.size,
      name: path.basename(url),
    };
  });
  resolveGhostAttachmentUrlMock.mockReset();
  resolveGhostAttachmentUrlMock.mockImplementation(() => {
    throw new Error('not a managed media URL');
  });
  ledgerHasRefMock.mockReset();
  ledgerHasRefMock.mockImplementation(async (params: TestLedgerRef) =>
    ledgerRefs.some(
      (ref) =>
        ref.hash === params.hash &&
        ref.refKind === params.refKind &&
        ref.refId === params.refId &&
        (params.originKind === undefined || ref.originKind === params.originKind),
    ),
  );
  ledgerHasGhostToolGrantMock.mockReset();
  ledgerHasGhostToolGrantMock.mockImplementation(
    async (params: { hash: string; ghostId: string }) =>
      ledgerRefs.some(
        (ref) =>
          ref.hash === params.hash &&
          ref.refId === params.ghostId &&
          ref.originKind === 'tool' &&
          (ref.refKind === 'ghost-tool-grant' || ref.refKind === 'ghost-grant'),
      ),
  );
  ledgerAddRefMock.mockReset();
  ledgerAddRefMock.mockImplementation(async (params: TestLedgerRef) => {
    ledgerRefs.push({ ...params });
    return `ref-${ledgerRefs.length}`;
  });
  ledgerRefs.length = 0;
  dirDepositMock.mockClear();
  saveDepositMock.mockClear();
  liveGrantStateMock.mockReset();
  liveGrantStateMock.mockReturnValue({ permissionMode: 'auto', remoteHostId: null, isCurrent: () => true });
  callCindyMediaMock.mockReset();
  callEvaluateMock.mockReset();
  readEvaluationImageFileMock.mockReset();
  alsSessionContextMock.mockReset();
  cardRegisterMock.mockClear();
  logWarnMock.mockClear();
  logInfoMock.mockClear();
  releaseMutationMock.mockClear();
  captureMutationOwnerMock.mockClear();
  acquireMutationLeaseMock.mockClear();
  sessionSnapshotMock.mockReset();
  sessionSnapshotMock.mockResolvedValue({
    workingDir: WORKDIR,
    permissionMode: 'auto',
    planModeEnabled: false,
    remoteHostId: null,
  });
  packGhostDirMock.mockReset();
  prepareForgePackageMock.mockReset();
  packGhostDirMock.mockResolvedValue({
    ok: false,
    errorCode: 'MANIFEST_INVALID',
    message: 'stop after gate assertion',
  });
  scaffoldGhostDirMock.mockReset();
  scaffoldGhostDirMock.mockResolvedValue({
    ok: true,
    dir: path.join(WORKDIR, 'new-plugin'),
    template: 'plain',
    files: ['ghost.json', 'main.js'],
    nextSteps: [],
  });
  forgeInstallPackageMock.mockReset();
  forgeInstallPackageMock.mockResolvedValue({
    action: 'installed',
    ghost: {
      enabled: true,
      manifest: { id: 'demo', name: 'Demo', version: '1.0.0' },
    },
  });
  completeForgePackStagingMock.mockClear();
  publishTicketPeekMock.mockReset();
  publishTicketConsumeMock.mockReset();
  const publishTicket = {
    owner: { mode: 'cloud', dataOwnerId: 'member-1', generation: 7 },
    operationKind: 'install',
    stagingPath: '/host/staging/demo.cindy',
    packageSha256: 'a'.repeat(64),
    manifestId: 'demo',
    packExpiresAt: Date.now() + 600_000,
  };
  publishTicketPeekMock.mockReturnValue(publishTicket);
  publishTicketConsumeMock.mockReturnValue(publishTicket);
  releaseForgePackStagingMock.mockClear();
  startPluginPublishMock.mockClear();
  currentPublishTargetsMock.mockReset();
  currentPublishTargetsMock.mockReturnValue(['organization', 'public']);
  currentPublisherIdentityMock.mockReset();
  currentPublisherIdentityMock.mockReturnValue({
    membershipId: 'member-1',
    orgSlug: 'acme',
    orgName: 'Acme',
  });
  appSessionBoundaryPendingMock.mockReset();
  appSessionBoundaryPendingMock.mockReturnValue(false);
  appVersionMock.mockReset();
  appVersionMock.mockReturnValue('2.3.4');
  clearAllPrefs();
});

describe('Forge session workdir gate', () => {
  it.each(['forgeScaffold', 'forgePack', 'forgeInstall'] as const)('blocks Pi %s after the UI plan intent is consumed until native execution exits Plan', async (operation) => {
    let executionPlan: boolean | null = true;
    let close!: () => void;
    const closed = new Promise<void>((resolve) => { close = resolve; });
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const handle = {
      id: 'pi', agentKind: 'pi', model: 'test',
      async *events() { await closed; }, async close() { close(); }, setInteractionResolver() {},
      getPlanMode: () => false, getExecutionPlanMode: () => executionPlan,
    };
    const session = new Session({ id: 's1', sessionInstanceId: 's1-instance', agentKind: 'pi', workDir: WORKDIR,
      permissionMode: 'bypassPermissions', handle: handle as never,
      capabilities: { planMode: { supported: true } } as never, logger });
    sessionSnapshotMock.mockResolvedValue({ workingDir: WORKDIR, permissionMode: 'bypassPermissions', planModeEnabled: false, remoteHostId: null });
    liveGrantStateMock.mockImplementation((id, instance) => {
      const snapshot = resolveGhostFsSessionSnapshot(() => session, id, instance);
      return { permissionMode: session.stablePermissionModeState?.mode ?? null, remoteHostId: null,
        isCurrent: () => !!snapshot && !snapshot.planModeEnabled && snapshot.isCurrent?.() === true };
    });
    packGhostDirMock.mockResolvedValue({ ok: true, buf: Buffer.from('packed'),
      cindyPath: path.join(WORKDIR, 'plugin-src', 'demo-1.0.0.cindy'),
      manifest: { id: 'demo', name: 'Demo', version: '1.0.0' } });
    const deps = makeDeps('pi');
    const invoke = () => operation === 'forgeScaffold'
      ? deps.forgeScaffold({ dir: path.join(WORKDIR, 'new-plugin'), template: 'plain', id: 'x', name: 'X' })
      : deps[operation]({ dir: path.join(WORKDIR, 'plugin-src') });
    try {
      expect(session.getPlanMode()).toBe(false);
      for (const state of [true, null]) {
        executionPlan = state;
        expect(await invoke()).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
      }
      expect(scaffoldGhostDirMock).not.toHaveBeenCalled();
      expect(packGhostDirMock).not.toHaveBeenCalled();
      expect(forgeInstallPackageMock).not.toHaveBeenCalled();
      executionPlan = false;
      expect(await invoke()).toMatchObject({ ok: true });
    } finally { await session.close(); }
  });

  it('holds the owner mutation lease across the Forge operation', async () => {
    const operation = makeDeps().forgePack({ dir: path.join(WORKDIR, 'plugin-src') });
    expect(captureMutationOwnerMock).toHaveBeenCalledTimes(1);
    expect(acquireMutationLeaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMutationMock).not.toHaveBeenCalled();
    await operation;
    expect(releaseMutationMock).toHaveBeenCalledTimes(1);
  });

  it('passes the active session workdir into packGhostDir', async () => {
    await makeDeps().forgePack({ dir: path.join(WORKDIR, 'plugin-src') });
    expect(packGhostDirMock).toHaveBeenCalledWith(path.join(WORKDIR, 'plugin-src'), {
      sessionWorkdir: WORKDIR,
      forbiddenRootDirs: [],
      isCurrent: expect.any(Function),
    });
  });

  it('keeps default intent as pure packaging without exposing a publish token', async () => {
    packGhostDirMock.mockResolvedValueOnce({
      ok: true,
      buf: Buffer.from('packed'),
      cindyPath: path.join(WORKDIR, 'plugin-src', 'demo-1.0.0.cindy'),
      manifest: { id: 'demo', name: 'Demo', version: '1.0.0' },
    });
    const result = await makeDeps().forgePack({ dir: path.join(WORKDIR, 'plugin-src') });
    expect(result).toMatchObject({
      ok: true,
      cindyPath: path.join(WORKDIR, 'plugin-src', 'demo-1.0.0.cindy'),
    });
    if (!result.ok) throw new Error('default pack unexpectedly failed');
    expect(result).not.toHaveProperty('publishToken');
    expect(result.note).toContain('本工具不会安装或更新插件');
    expect(completeForgePackStagingMock).not.toHaveBeenCalled();
  });

  it('checks the declared Desktop composer behavior without writing an artifact', async () => {
    const workdir = fs.realpathSync.native(tmpUserData);
    const dir = path.join(workdir, 'authoring-review-source');
    fs.mkdirSync(dir);
    const files = {
      'ghost.json': JSON.stringify({
        schemaVersion: 3, minCindyVersion: '1.2.3',
        id: 'entry-review', name: 'Entry review', version: '1.0.0', kind: 'chip', entry: 'main.js',
        mcpApps: {
          ui: { resources: [{ uri: 'ui://action', file: 'action.html' }], tools: {} },
          host: {
            views: [{ id: 'action', title: 'Action', resourceUri: 'ui://action', scope: 'task' }],
            contributions: [
              { id: 'ordinary', title: 'Open', view: 'action', position: 'composer.toolbar', presentation: 'popover', icon: 'sparkles' },
              { id: 'inline', title: 'Run', view: 'action', position: 'composer.toolbar', composerAction: 'inline', visible: true },
              { id: 'above', title: 'Review', view: 'action', position: 'composer.header', icon: 'sparkles' },
            ],
          },
        },
      }),
      'main.js': '',
      'action.html': '<p>Action</p>',
    };
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), content);
    const { prepareForgePackage } = await vi.importActual<typeof import('../../cindy-brain/forge.js')>('../../cindy-brain/forge.js');
    const { isPathInsideDir } = await vi.importActual<typeof import('../../cindy-brain/dirDeposit.js')>('../../cindy-brain/dirDeposit.js');
    prepareForgePackageMock.mockImplementationOnce(prepareForgePackage);
    sessionSnapshotMock.mockResolvedValueOnce({ workingDir: workdir, permissionMode: 'auto', planModeEnabled: false, remoteHostId: null });

    const server = createCindyGhostsMcpServer(makeDeps());
    const client = new Client({ name: 'forge-authoring-review', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      await isPathInsideDirMock.withImplementation(isPathInsideDir, async () => {
        const receipt = await client.callTool({ name: 'ghost_forge_pack', arguments: { dir, intent: 'check' } });
        const content = receipt.content as Array<{ text: string }>;
        const result = JSON.parse(content[0].text);
        if (!result.ok) throw new Error(result.message);

        expect(result).toMatchObject({
          ok: true, checked: true,
          authoring: {
            pluginIcon: { source: 'default' },
            composerButtons: [
              { id: 'ordinary', placement: 'toolbar-middle', label: 'text', opens: 'popover' },
              { id: 'inline', placement: 'toolbar-start', label: 'icon', opens: 'inline', initiallyVisible: true },
              { id: 'above', placement: 'above-composer', label: 'icon', opens: 'sidebar' },
            ],
            notes: expect.arrayContaining([
              expect.stringContaining('已选默认直接沿用'),
              expect.stringContaining('已选图片核对嵌入结果'),
              expect.stringContaining('已记录漏选则在本轮处理'),
              expect.stringContaining('scope:"task"'),
            ]),
          },
        });
        expect(result).not.toHaveProperty('cindyPath');
        expect(result).not.toHaveProperty('publishToken');
      });
    } finally {
      await client.close();
      await server.close();
    }
    expect(fs.readdirSync(dir).sort()).toEqual(Object.keys(files).sort());
    expect(packGhostDirMock).not.toHaveBeenCalled();
    expect(completeForgePackStagingMock).not.toHaveBeenCalled();
    expect(forgeInstallPackageMock).not.toHaveBeenCalled();
  });

  it('installs only through the explicit Forge install method and binds the packed bytes', async () => {
    const bytes = Buffer.from('packed');
    const cindyPath = path.join(WORKDIR, 'plugin-src', 'demo-1.0.0.cindy');
    packGhostDirMock.mockResolvedValueOnce({
      ok: true,
      buf: bytes,
      cindyPath,
      manifest: {
        id: 'demo', name: 'Demo', version: '1.0.0', icon: 'assets/original.png',
        schemaVersion: 3, tools: [{ name: 'refresh' }],
        mcpApps: { host: { contributions: [
          { id: 'refresh', title: 'Refresh', tool: 'refresh', position: 'composer.toolbar' },
        ] } },
      },
    });

    const result = await makeDeps().forgeInstall({
      dir: path.join(WORKDIR, 'plugin-src'),
      iconSource: 'unavailable-image',
    });

    expect(forgeInstallPackageMock).toHaveBeenCalledWith(cindyPath, {
      isCurrent: expect.any(Function),
      ghostId: 'demo',
      packageSha256: createHash('sha256').update(bytes).digest('hex'),
      consentPrompt: expect.any(Function),
      mutationOwner: { mode: 'local', dataOwnerId: 'test', generation: 0 },
      canonicalSourceDir: path.resolve(WORKDIR, 'plugin-src'),
    });
    expect(result).toMatchObject({
      ok: true,
      action: 'installed',
      id: 'demo',
      enabled: true,
      publishTargets: ['organization', 'public'],
      authoring: {
        pluginIcon: { source: 'bundled', file: 'assets/original.png' },
        composerButtons: [{ id: 'refresh', placement: 'toolbar-middle', label: 'text', opens: 'tool' }],
      },
      note: expect.stringContaining('包内保留源码原图标'),
    });
    expect(completeForgePackStagingMock).not.toHaveBeenCalled();
  });

  it('installs the author sample and simulates it through MCP without connecting a real plugin or task', async () => {
    const fixture = new URL('../../../../resources/system-skills/cindy-plugin-creator/references/examples/forge-simulation/', import.meta.url);
    const workdir = fs.realpathSync.native(tmpUserData);
    const dir = path.join(workdir, 'forge-simulation-source');
    fs.mkdirSync(dir, { recursive: true });
    for (const file of ['ghost.json', 'main.js']) fs.copyFileSync(new URL(file, fixture), path.join(dir, file));
    const [
      { packGhostDir }, { isPathInsideDir }, { GhostManager }, { runGhostSnapshotWorkerRequest },
    ] = await Promise.all([
      vi.importActual<typeof import('../../cindy-brain/forge.js')>('../../cindy-brain/forge.js'),
      vi.importActual<typeof import('../../cindy-brain/dirDeposit.js')>('../../cindy-brain/dirDeposit.js'),
      import('../../cindy-brain/GhostManager.js'),
      import('../../cindy-brain/ghostSnapshotWorkerProcess.js'),
    ]);
    packGhostDirMock.mockImplementationOnce(packGhostDir);
    const manager = new GhostManager({
      getRootDir: () => path.join(workdir, 'forge-simulation-install'),
      mutateSnapshot: async ({ parentDir, ...request }) => { await runGhostSnapshotWorkerRequest(request, parentDir); },
    });
    forgeSampleManagerMock.mockReturnValue(manager);
    forgeInstallPackageMock.mockImplementationOnce(async (file: string, expected: { packageSha256: string }) => {
      const result = await manager.install(file, {
        namespace: 'local', installOrigin: 'agent-forge',
        approvedControlPoints: ['will-schedule-run'], expectedPackageSha256: expected.packageSha256,
      });
      if ('rejection' in result) throw new Error(result.rejection.reason);
      return { action: 'installed', ghost: result.ghost };
    });
    sessionSnapshotMock.mockResolvedValueOnce({
      workingDir: workdir, permissionMode: 'bypassPermissions', planModeEnabled: false, remoteHostId: null,
    });
    let callerCurrent = true;
    const deps = getCindyGhostsMcpDeps({
      agentKind: 'claude-code', workingDir: workdir, sessionId: 'forge-test-task', sessionInstanceId: 'forge-test-instance',
    }, {
      getLiveSessionGrantState: liveGrantStateMock,
      pluginDevices: {
        getLocalDeviceId: () => 'test-desktop', deviceLabel: id => id,
        captureCaller: () => () => { if (!callerCurrent) throw new Error('Not current account input'); },
        captureTarget: () => () => { throw new Error('Unexpected remote target'); },
        invoke: async () => { throw new Error('Unexpected device transport'); },
        withAccountAccess: async () => { throw new Error('Unexpected real task lookup'); },
      },
    });
    const server = createCindyGhostsMcpServer(deps);
    const client = new Client({ name: 'forge-sample', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const invoke = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      const content = result.content as Array<{ text: string }>;
      return JSON.parse(content[0].text);
    };
    const scenario = (file: string) => JSON.parse(fs.readFileSync(new URL(file, fixture), 'utf8'));
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      let installed: { ok: boolean; instanceId: string } | undefined;
      await isPathInsideDirMock.withImplementation(isPathInsideDir, async () => {
        installed = await invoke('ghost_forge_install', { dir });
      });
      expect(installed, JSON.stringify(installed)).toMatchObject({ ok: true, instanceId: expect.stringContaining('forge-simulation-example') });
      sessionSnapshotMock.mockClear();
      const simulate = (scenario: unknown) => invoke('ghost_forge_simulate', { instance_id: installed?.instanceId, scenario });
      const event = scenario('event.json');
      const point = scenario('control-point.json');
      await expect(simulate(event)).resolves.toMatchObject({ ok: true, wouldDeliver: true, resultType: 'none' });
      await expect(simulate(point)).resolves.toMatchObject({ ok: true, wouldDeliver: true, resultType: 'skip' });
      const readInstall = vi.spyOn(manager, 'findInstalledInstance');
      try {
        await expect(simulate({ ...event, data: { ...event.data, sessionId: 'real-task' } }))
          .resolves.toMatchObject({ ok: false, errorCode: 'INVALID_SIMULATION' });
        callerCurrent = false;
        await expect(simulate(event)).resolves.toMatchObject({ ok: false, errorCode: 'SIMULATION_AUTHORITY_CHANGED' });
        expect(readInstall).not.toHaveBeenCalled();
      } finally {
        readInstall.mockRestore();
      }
      expect(sessionSnapshotMock).not.toHaveBeenCalled();
      expect(dispatchMock).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
      manager.disposeNotificationIndex();
    }
  });

  it('releases the owner lease before waiting for install confirmation', async () => {
    const waiting = new Promise<never>(() => undefined);
    packGhostDirMock.mockResolvedValueOnce({
      ok: true,
      buf: Buffer.from('packed'),
      cindyPath: path.join(WORKDIR, 'plugin-src', 'demo-1.0.0.cindy'),
      manifest: { id: 'demo', name: 'Demo', version: '1.0.0' },
    });
    forgeInstallPackageMock.mockImplementationOnce(() => waiting);

    void makeDeps().forgeInstall({ dir: path.join(WORKDIR, 'plugin-src') });
    await vi.waitFor(() => {
      expect(forgeInstallPackageMock).toHaveBeenCalledOnce();
    });
    expect(releaseMutationMock).toHaveBeenCalledOnce();
  });

  it('does not suggest organization publishing to a personal account after default pack', async () => {
    currentPublisherIdentityMock.mockReturnValueOnce(null);
    currentPublishTargetsMock.mockReturnValue(['public']);
    packGhostDirMock.mockResolvedValueOnce({
      ok: true,
      buf: Buffer.from('packed'),
      cindyPath: path.join(WORKDIR, 'plugin-src', 'demo-1.0.0.cindy'),
      manifest: { id: 'demo', name: 'Demo', version: '1.0.0' },
    });

    const result = await makeDeps().forgePack({ dir: path.join(WORKDIR, 'plugin-src') });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('personal pack unexpectedly failed');
    expect(result.note).not.toContain("intent='publish'");
    expect(result).not.toHaveProperty('publishToken');
    expect(result).toMatchObject({ publishTargets: ['public'] });
  });

  it('returns the one-shot token for publish intent', async () => {
    packGhostDirMock.mockResolvedValueOnce({
      ok: true,
      buf: Buffer.from('packed'),
      cindyPath: path.join(WORKDIR, 'plugin-src', 'demo-1.0.0.cindy'),
      manifest: { id: 'demo', name: 'Demo', version: '1.0.0' },
    });
    const result = await makeDeps().forgePack({
      dir: path.join(WORKDIR, 'plugin-src'),
      intent: 'publish',
    });
    expect(result).toMatchObject({ ok: true, publishToken: 'publish-token-1', publishTargets: ['organization', 'public'] });
  });

  it('uses the task file authorization for a CSV sent outside the workspace and opens no file picker', async () => {
    const attachment = path.join(tmpUserData, 'audience-attachment.csv');
    fs.writeFileSync(attachment, 'email\nchat@example.test');
    const workdir = fs.realpathSync.native(outsideDir);
    sessionSnapshotMock.mockResolvedValue({ workingDir: workdir, permissionMode: 'auto', planModeEnabled: false, remoteHostId: null });
    const reviewAction = vi.fn(async () => ({ verdict: 'allow' as const }));
    liveGrantStateMock.mockReturnValue({ permissionMode: 'auto', remoteHostId: null, reviewAction,
      isCurrent: () => true, contributionAccountAllowed: async () => true });
    const { isPathInsideDir } = await vi.importActual<typeof import('../../cindy-brain/dirDeposit.js')>('../../cindy-brain/dirDeposit.js');
    await isPathInsideDirMock.withImplementation(isPathInsideDir, async () => {
      const result = await makeDeps().forgeAudience!({ action: 'preview', ghost_id: 'demo', mode: 'replace', email_file: attachment });
      expect(result).toMatchObject({ ok: true, after: { emails: 1 } });
      expect(JSON.stringify(result)).not.toContain('chat@example.test');
    });
    expect(reviewAction).toHaveBeenCalledOnce();
    expect(audienceApi.updateVisibility).not.toHaveBeenCalled();
  });

  it('discovers, previews, applies and checks a bulk audience through the MCP client without publishing', async () => {
    const workdir = fs.realpathSync.native(tmpUserData);
    const rows = Array.from({ length: 5000 }, (_, i) => 'person' + i + '@example.test');
    fs.writeFileSync(path.join(workdir, '名单.csv'), ['邮箱', ...rows].join('\n'));
    let saved = { type: 'matchAny', emails: [rows[0]], departmentIds: ['d1'] };
    const read = async () => ({ exists: true, canEdit: true, pluginId: 'p1', status: 'active', visibilityAudience: saved,
      visibilityAudienceMembers: [], visibilityAuthority: 'admin', visibilityRevision: 'b'.repeat(64) });
    audienceApi.publishContext.mockImplementationOnce(read);
    audienceApi.visibilitySummary.mockImplementationOnce(async () => ({
      exists: true, current: { type: saved.type, emails: saved.emails.length, departments: saved.departmentIds.length, members: 0, roles: 0 },
    }));
    audienceApi.updateVisibility.mockImplementationOnce(async (_id, _authority, body) => {
      saved = body.visibilityAudience;
      return saved;
    });
    sessionSnapshotMock.mockResolvedValue({ workingDir: workdir, permissionMode: 'auto', planModeEnabled: false, remoteHostId: null });
    liveGrantStateMock.mockReturnValue({ permissionMode: 'auto', remoteHostId: null,
      isCurrent: () => true, contributionAccountAllowed: async () => true });
    const { isPathInsideDir } = await vi.importActual<typeof import('../../cindy-brain/dirDeposit.js')>('../../cindy-brain/dirDeposit.js');
    const server = createCindyGhostsMcpServer(makeDeps());
    const client = new Client({ name: 'audience-management', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const name = 'ghost_forge_audience';
      expect((await client.listTools()).tools.map(t => t.name)).toContain(name);
      const call = async (action: string, fields = {}) => {
        const result = await client.callTool({ name, arguments: { action, ghost_id: 'demo', ...fields } });
        const receipt = (result.content as Array<{ text: string }>)[0].text;
        expect(receipt).not.toContain('@example.test');
        return JSON.parse(receipt);
      };
      await isPathInsideDirMock.withImplementation(isPathInsideDir, async () => {
        const preview = await call('preview', { mode: 'append', email_file: '名单.csv' });
        expect(preview).toMatchObject({ ok: true, added: 4999, duplicates: 1, after: { emails: 5000, departments: 1 } });
        expect(await call('apply', { preview_token: preview.previewToken })).toMatchObject({ verified: true, changed: true });
        expect(await call('inspect')).toMatchObject({ current: { emails: 5000, departments: 1 } });
      });
      expect(audienceApi.updateVisibility).toHaveBeenCalledWith('p1', 'admin',
        expect.objectContaining({ expectedVisibilityRevision: 'b'.repeat(64) }), expect.anything());
      expect(startPluginPublishMock).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('rejects account actions from guests and stale or read-only sessions', async () => {
    const request = { ghost_id: 'demo', action: 'preview' as const, mode: 'all' as const };
    const allowed = { permissionMode: 'auto', isCurrent: () => true, contributionAccountAllowed: async () => true };
    for (const state of [null, { ...allowed, isCurrent: () => false }, { ...allowed, permissionMode: 'plan' },
      { ...allowed, remoteHostId: 'other' }, { ...allowed, contributionAccountAllowed: async () => false }]) {
      liveGrantStateMock.mockReturnValue(state);
      expect(await makeDeps().forgeAudience!(request)).toMatchObject({ ok: false });
    }
    expect(startPluginPublishMock).not.toHaveBeenCalled();
  });

  it('keeps a staged package for a corrected preview and consumes both tickets only once', async () => {
    liveGrantStateMock.mockReturnValue({ permissionMode: 'auto', remoteHostId: null,
      isCurrent: () => true, contributionAccountAllowed: async () => true });
    const { createForgePackStagingController } = await vi.importActual<typeof import('../../cindy-brain/forgePackStaging.js')>(
      '../../cindy-brain/forgePackStaging.js');
    const staging = createForgePackStagingController({ getTempDir: () => tmpUserData });
    const pack = (manifestId: string) => staging.stage({
      buf: Buffer.from('packed bytes'), manifestId, operationKind: 'install',
      owner: { mode: 'cloud', dataOwnerId: 'member-1', generation: 7 },
    });
    publishTicketPeekMock.mockImplementation(staging.peek);
    publishTicketConsumeMock.mockImplementation(staging.consume);
    const deps = makeDeps();
    const staged = pack('demo');
    try {
      const preview = await deps.forgeAudience!({ ghost_id: 'demo', action: 'preview', mode: 'all' });
      const other = await deps.forgeAudience!({ ghost_id: 'other', action: 'preview', mode: 'all' });
      if (!preview.ok || !other.ok) throw new Error('preview failed');
      const token = staged.ticket;
      appSessionBoundaryPendingMock.mockReturnValueOnce(true);
      expect(await deps.forgePublish({ token, audienceToken: preview.previewToken })).toMatchObject({ errorCode: 'SESSION_BOUNDARY_PENDING' });
      expect(await makeDeps('claude-code', 's2').forgePublish({ token, audienceToken: preview.previewToken }))
        .toMatchObject({ errorCode: 'AUDIENCE_PREVIEW_INVALID' });
      for (const audienceToken of ['missing', other.previewToken]) {
        expect(await deps.forgePublish({ token, audienceToken })).toMatchObject({ errorCode: 'AUDIENCE_PREVIEW_INVALID' });
        expect(staging.peek(token)?.stagingPath).toBe(staged.stagingPath);
      }
      expect(publishTicketConsumeMock).not.toHaveBeenCalled();
      expect(releaseForgePackStagingMock).not.toHaveBeenCalled();
      expect(startPluginPublishMock).not.toHaveBeenCalled();
      const audienceToken = preview.previewToken;
      expect(await deps.forgePublish({ token: 'missing', audienceToken })).toMatchObject({ errorCode: 'PUBLISH_TOKEN_INVALID' });
      expect(await deps.forgePublish({ token, audienceToken })).toMatchObject({ ok: true });
      expect(staging.peek(token)).toBeNull();
      expect(await deps.forgePublish({ token })).toMatchObject({ errorCode: 'PUBLISH_TOKEN_INVALID' });
      const second = pack('demo');
      expect(await deps.forgePublish({ token: second.ticket, audienceToken })).toMatchObject({ errorCode: 'AUDIENCE_PREVIEW_INVALID' });
      expect(staging.peek(second.ticket)).not.toBeNull();
      expect(startPluginPublishMock).toHaveBeenCalledTimes(1);
    } finally {
      staging.invalidateAll();
      staging.releaseStaging(staged.stagingPath);
    }
  });

  it('opens the publish confirmation with the exact preview from the same task', async () => {
    liveGrantStateMock.mockReturnValue({ permissionMode: 'auto', remoteHostId: null,
      isCurrent: () => true, contributionAccountAllowed: async () => true });
    const deps = makeDeps();
    const preview = await deps.forgeAudience!({
      ghost_id: 'demo', action: 'preview', mode: 'replace', emails: ['a@example.test'],
    });
    expect(preview).toMatchObject({ ok: true, after: { emails: 1 } });
    if (!preview.ok) throw new Error('preview failed');
    expect(await deps.forgeAudience!({ ghost_id: 'demo', action: 'apply', preview_token: preview.previewToken }))
      .toMatchObject({ ok: false, message: expect.stringContaining('ghost_forge_publish') });
    const result = await makeDeps().forgePublish({ token: 'publish-token-1', audienceToken: preview.previewToken });
    expect(result).toMatchObject({ ok: true, transferId: 'transfer-1' });
    expect(startPluginPublishMock).toHaveBeenCalledWith(expect.anything(), null, expect.objectContaining({
      preparedAudience: expect.objectContaining({ expectedVisibilityRevision: 'new', context: expect.objectContaining({ initial: { type: 'matchAny', emails: ['a@example.test'] } }) }),
      assertCurrent: expect.any(Function),
    }), undefined, expect.anything());
    expect(JSON.stringify(result)).toContain('确认');
  });

  it('binds the consumed publish ticket and confirmation to the originating task instance', async () => {
    const audienceHint = { departments: ['技术部'], members: ['王一鸣'] };
    const result = await makeDeps().forgePublish({ token: 'publish-token-1', audienceHint });
    expect(result).toMatchObject({ ok: true, transferId: 'transfer-1', uploadId: null });
    expect(publishTicketConsumeMock).toHaveBeenCalledWith('publish-token-1');
    expect(startPluginPublishMock).toHaveBeenCalledWith(
      '/host/staging/demo.cindy',
      null,
      expect.objectContaining({
        manifestId: 'demo',
        packageSha256: 'a'.repeat(64),
        onTerminal: expect.any(Function),
      }),
      audienceHint,
      { sessionId: 's1', isCurrent: expect.any(Function) },
    );
    const [, , binding, , task] = startPluginPublishMock.mock.calls[0]!;
    expect(task?.isCurrent()).toBe(true);
    expect(liveGrantStateMock).toHaveBeenLastCalledWith('s1', 's1-instance');
    liveGrantStateMock.mockReturnValue(null);
    expect(task?.isCurrent()).toBe(false);
    await binding?.onTerminal?.();
    expect(releaseForgePackStagingMock).toHaveBeenCalledWith('/host/staging/demo.cindy');
  });

  it('sends only an explicit personal identity to the public market when organization publishing is unavailable', async () => {
    currentPublisherIdentityMock.mockReturnValue(null);
    currentPublishTargetsMock.mockReturnValue(['public']);
    const personal = await makeDeps().forgePublish({ token: 'publish-token-1' });
    expect(personal).toMatchObject({ ok: false, errorCode: 'NOT_ORG_MEMBER' });
    currentPublishTargetsMock.mockReturnValue(null);
    const unknown = await makeDeps().forgePublish({ token: 'publish-token-1' });
    expect(unknown).toMatchObject({ ok: false, errorCode: 'PUBLISHER_IDENTITY_UNAVAILABLE' });
    if (unknown.ok) throw new Error('unknown identity unexpectedly published');
    expect(unknown.message).not.toContain('个人身份');
    expect(unknown.message).toContain('不要改为发布到公开市场');
    expect(startPluginPublishMock).not.toHaveBeenCalled();
    expect(releaseForgePackStagingMock).toHaveBeenCalledTimes(2);
  });

  it('explains that an invalid publish token must come from a publish-intent pack', async () => {
    publishTicketConsumeMock.mockReturnValueOnce(undefined);

    const result = await makeDeps().forgePublish({ token: 'invalid-token' });

    expect(result).toMatchObject({ ok: false, errorCode: 'PUBLISH_TOKEN_INVALID' });
    if (result.ok) throw new Error('invalid publish token unexpectedly succeeded');
    expect(result.message).toContain(
      "只能由 ghost_forge_pack(intent='publish') 签发",
    );
  });

  it('keeps owner-mismatch and boundary-pending guidance distinct from invalid-token repacking', async () => {
    publishTicketConsumeMock.mockReturnValueOnce({
      owner: { mode: 'cloud', dataOwnerId: 'member-1', generation: 8 },
      operationKind: 'install',
      stagingPath: '/host/staging/demo.cindy',
      packageSha256: 'a'.repeat(64),
      manifestId: 'demo',
      packExpiresAt: Date.now() + 600_000,
    });
    const ownerMismatch = await makeDeps().forgePublish({ token: 'other-owner' });
    if (ownerMismatch.ok) throw new Error('owner-mismatch token unexpectedly succeeded');
    expect(ownerMismatch).toEqual({
      ok: false,
      errorCode: 'PUBLISH_TOKEN_OWNER_MISMATCH',
      message: '发布票据无效、已过期或已被使用，请重新打包',
    });

    appSessionBoundaryPendingMock.mockReturnValueOnce(true);
    const boundaryPending = await makeDeps().forgePublish({ token: 'boundary' });
    if (boundaryPending.ok) throw new Error('boundary-pending token unexpectedly succeeded');
    expect(boundaryPending).toEqual({
      ok: false,
      errorCode: 'SESSION_BOUNDARY_PENDING',
      message: '账号切换中，请稍后重试',
    });
    expect(ownerMismatch.message).not.toContain("intent='publish'");
    expect(boundaryPending.message).not.toContain("intent='publish'");
  });

  it('rejects remote workdirs before touching local Forge fs', async () => {
    sessionSnapshotMock.mockResolvedValueOnce({
      workingDir: '/remote/project',
      permissionMode: 'auto',
      planModeEnabled: false,
      remoteHostId: 'ssh-1',
    });
    const deps = makeDeps();
    await expect(deps.forgePack({ dir: '/remote/project/plugin-src' })).resolves.toMatchObject({
      ok: false,
      errorCode: 'WORKDIR_NOT_LOCAL',
    });
    expect(packGhostDirMock).not.toHaveBeenCalled();
  });

  it('rejects Forge writes in read-only or plan sessions', async () => {
    sessionSnapshotMock.mockResolvedValueOnce({
      workingDir: WORKDIR,
      permissionMode: 'ask',
      planModeEnabled: true,
      remoteHostId: null,
    });
    const deps = makeDeps();
    await expect(
      deps.forgeScaffold({ dir: path.join(WORKDIR, 'new-plugin'), template: 'plain', id: 'x', name: 'X' }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'WORKDIR_READ_ONLY' });
  });

  it('uses the current stable Cindy version only as scaffold metadata for the concrete package', async () => {
    const deps = makeDeps();
    await expect(
      deps.forgeScaffold({
        dir: path.join(WORKDIR, 'new-plugin'),
        template: 'plain',
        id: 'new-plugin',
        name: 'New plugin',
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(scaffoldGhostDirMock).toHaveBeenCalledWith(
      expect.objectContaining({ minCindyVersion: '2.3.4' }),
      expect.any(Object),
    );
  });

  it.each([undefined, '0.1.122-beta', '0.1.122-beta.1', '0.1.122', '0.1.121-beta', '0.1.121', '0.1.120'])(
    'resolves the optional UI scaffold floor for %s', async minCindyVersion => {
      appVersionMock.mockReturnValue('0.0.0');
      const response = await makeDeps().forgeScaffold({ dir: path.join(WORKDIR, 'new-plugin'), template: 'plain', id: 'new-plugin', name: 'New plugin', withUi: true, minCindyVersion });
      if (minCindyVersion === '0.1.120' || minCindyVersion === '0.1.121-beta' || minCindyVersion === '0.1.121') {
        expect(response).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
        expect(scaffoldGhostDirMock).not.toHaveBeenCalled();
      } else {
        expect(response).toMatchObject({ ok: true });
        expect(scaffoldGhostDirMock).toHaveBeenCalledWith(expect.objectContaining({ withUi: true, minCindyVersion: minCindyVersion ?? '0.1.122-beta' }), expect.any(Object));
      }
    },
  );

  it('requires explicit package metadata when scaffold runs in an unpublished Cindy build', async () => {
    appVersionMock.mockReturnValue('0.0.0');
    const deps = makeDeps();
    await expect(
      deps.forgeScaffold({
        dir: path.join(WORKDIR, 'new-plugin'),
        template: 'plain',
        id: 'new-plugin',
        name: 'New plugin',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(scaffoldGhostDirMock).not.toHaveBeenCalled();

    await expect(
      deps.forgeScaffold({
        dir: path.join(WORKDIR, 'new-plugin'),
        template: 'plain',
        id: 'new-plugin',
        name: 'New plugin',
        minCindyVersion: '1.4.0',
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(scaffoldGhostDirMock).toHaveBeenCalledWith(
      expect.objectContaining({ minCindyVersion: '1.4.0' }),
      expect.any(Object),
    );

    scaffoldGhostDirMock.mockClear();
    await expect(
      deps.forgeScaffold({
        dir: path.join(WORKDIR, 'new-plugin'),
        template: 'plain',
        id: 'new-plugin',
        name: 'New plugin',
        minCindyVersion: '1.4.0-beta.1',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(scaffoldGhostDirMock).not.toHaveBeenCalled();

    await expect(
      deps.forgeScaffold({
        dir: path.join(WORKDIR, 'new-plugin'),
        template: 'plain',
        id: 'new-plugin',
        name: 'New plugin',
        minCindyVersion: '0.0.0',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(scaffoldGhostDirMock).not.toHaveBeenCalled();
  });
});

describe('Forge workdir-out permission path', () => {
  let localWorkdir: string;
  let outsideRoot: string;
  let sourceDir: string;

  beforeEach(() => {
    localWorkdir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-forge-grant-wd-'));
    outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-forge-grant-src-'));
    sourceDir = path.join(outsideRoot, 'plugin-src');
    fs.mkdirSync(sourceDir);
    sessionSnapshotMock.mockResolvedValue({
      workingDir: localWorkdir,
      permissionMode: 'auto',
      planModeEnabled: false,
      remoteHostId: null,
    });
  });

  afterEach(() => {
    fs.rmSync(localWorkdir, { recursive: true, force: true });
    fs.rmSync(outsideRoot, { recursive: true, force: true });
  });

  function packedOk() {
    return {
      ok: true as const,
      buf: Buffer.from('packed'),
      cindyPath: path.join(sourceDir, 'demo-1.0.0.cindy'),
      manifest: { id: 'demo', name: 'Demo', version: '1.0.0' },
    };
  }

  it('Full Access packs an outside source without a confirm card', async () => {
    liveGrantStateMock.mockReturnValue({
      permissionMode: 'bypassPermissions',
      remoteHostId: null,
      isCurrent: () => true,
    });
    packGhostDirMock.mockResolvedValueOnce(packedOk());
    const result = await makeDeps('pi', 'forge-bypass').forgePack({ dir: sourceDir });
    expect(result).toMatchObject({ ok: true });
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(packGhostDirMock).toHaveBeenCalledWith(
      sourceDir,
      expect.objectContaining({
        sessionWorkdir: localWorkdir,
        allowOutsideWorkdir: true,
        authorizedDir: fs.realpathSync.native(sourceDir),
      }),
    );
    expect(packGhostDirMock.mock.calls[0]?.[1]?.isCurrent?.()).toBe(true);
    expect(packGhostDirMock.mock.calls[0]?.[1]?.authorizedAncestors).toBeUndefined();
  });

  it('Auto-review allow packs an outside source', async () => {
    const reviewAction = vi.fn(async (_action: { description?: string }) => ({ verdict: 'allow' as const }));
    liveGrantStateMock.mockReturnValue({
      permissionMode: 'auto',
      remoteHostId: null,
      reviewAction,
      isCurrent: () => true,
    });
    packGhostDirMock.mockResolvedValueOnce(packedOk());
    const result = await makeDeps('pi', 'forge-auto').forgePack({ dir: sourceDir });
    expect(result).toMatchObject({ ok: true });
    expect(reviewAction).toHaveBeenCalledOnce();
    const action = reviewAction.mock.calls[0]?.[0];
    expect(action?.description).toContain('plugin_file_handoff');
    expect(action?.description).toContain('forge_source');
    expect(action?.description).toContain('ghost_forge_pack');
    expect(action?.description).toContain('write');
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(packGhostDirMock).toHaveBeenCalledWith(
      sourceDir,
      expect.objectContaining({
        allowOutsideWorkdir: true,
        authorizedDir: fs.realpathSync.native(sourceDir),
      }),
    );
  });

  it('Auto-review block returns PERMISSION_DENIED without packing', async () => {
    const reviewAction = vi.fn(async () => ({
      verdict: 'block' as const,
      reason: 'Stay in the session workdir',
    }));
    liveGrantStateMock.mockReturnValue({
      permissionMode: 'auto',
      remoteHostId: null,
      reviewAction,
      isCurrent: () => true,
    });
    const result = await makeDeps('pi', 'forge-auto-block').forgePack({ dir: sourceDir });
    expect(result).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(packGhostDirMock).not.toHaveBeenCalled();
    expect(confirmRequestMock).not.toHaveBeenCalled();
  });

  it('Ask shows a forge_source confirm card then packs', async () => {
    liveGrantStateMock.mockReturnValue({
      permissionMode: 'ask',
      remoteHostId: null,
      isCurrent: () => true,
    });
    packGhostDirMock.mockResolvedValueOnce(packedOk());
    const result = await makeDeps('pi', 'forge-ask').forgePack({ dir: sourceDir });
    expect(result).toMatchObject({ ok: true });
    expect(confirmRequestMock).toHaveBeenCalledWith(
      'forge-ask',
      expect.objectContaining({
        ghostId: 'cindy-forge',
        ghostName: 'Forge',
        lane: 'forge_source',
        sourceTool: 'ghost_forge_pack',
        operation: 'write',
      }),
    );
    expect(packGhostDirMock).toHaveBeenCalledWith(
      sourceDir,
      expect.objectContaining({
        allowOutsideWorkdir: true,
        authorizedDir: fs.realpathSync.native(sourceDir),
      }),
    );
  });

  it('Ask deny does not pack', async () => {
    liveGrantStateMock.mockReturnValue({
      permissionMode: 'ask',
      remoteHostId: null,
      isCurrent: () => true,
    });
    confirmRequestMock.mockResolvedValueOnce({ confirmed: false, allowDirs: false });
    const result = await makeDeps('pi', 'forge-ask-deny').forgePack({ dir: sourceDir });
    expect(result).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(packGhostDirMock).not.toHaveBeenCalled();
  });

  it('Full Access scaffolds an outside directory without a confirm card', async () => {
    liveGrantStateMock.mockReturnValue({
      permissionMode: 'bypassPermissions',
      remoteHostId: null,
      isCurrent: () => true,
    });
    const dir = path.join(outsideRoot, 'new-plugin');
    await expect(
      makeDeps('pi', 'forge-scaffold-bypass').forgeScaffold({
        dir,
        template: 'plain',
        id: 'new-plugin',
        name: 'New plugin',
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(scaffoldGhostDirMock).toHaveBeenCalledWith(
      expect.objectContaining({ minCindyVersion: '2.3.4' }),
      expect.objectContaining({
        sessionWorkdir: localWorkdir,
        allowOutsideWorkdir: true,
        authorizedDir: path.join(fs.realpathSync.native(outsideRoot), 'new-plugin'),
      }),
    );
  });

  it('rejects an outside source after the live grant expires', async () => {
    liveGrantStateMock.mockReturnValue({
      permissionMode: 'bypassPermissions',
      remoteHostId: null,
      isCurrent: () => false,
    });
    const result = await makeDeps('pi', 'forge-expired').forgePack({ dir: sourceDir });
    expect(result).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(packGhostDirMock).not.toHaveBeenCalled();
  });

  it('denies an outside pack when the session instance is missing or dead', async () => {
    liveGrantStateMock.mockReturnValue({
      permissionMode: 'bypassPermissions',
      remoteHostId: null,
      isCurrent: () => true,
    });
    await expect(
      makeDeps('pi', 'forge-no-instance', null).forgePack({ dir: sourceDir }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(packGhostDirMock).not.toHaveBeenCalled();

    liveGrantStateMock.mockReturnValue(null);
    await expect(
      makeDeps('pi', 'forge-dead-instance').forgePack({ dir: sourceDir }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(packGhostDirMock).not.toHaveBeenCalled();
  });

  it('does not install after pack if the live grant expires', async () => {
    let current = true;
    liveGrantStateMock.mockReturnValue({
      permissionMode: 'bypassPermissions',
      remoteHostId: null,
      isCurrent: () => current,
    });
    packGhostDirMock.mockImplementation(async () => {
      current = false;
      return packedOk();
    });
    const result = await makeDeps('pi', 'forge-install-stale').forgeInstall({ dir: sourceDir });
    expect(result).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(forgeInstallPackageMock).not.toHaveBeenCalled();
  });

  it('passes the live grant into the Forge install transaction', async () => {
    const isCurrent = () => true;
    liveGrantStateMock.mockReturnValue({
      permissionMode: 'bypassPermissions',
      remoteHostId: null,
      isCurrent,
    });
    packGhostDirMock.mockResolvedValueOnce(packedOk());
    await expect(
      makeDeps('pi', 'forge-install-current').forgeInstall({ dir: sourceDir }),
    ).resolves.toMatchObject({ ok: true });
    expect(forgeInstallPackageMock).toHaveBeenCalledWith(
      packedOk().cindyPath,
      expect.objectContaining({
        ghostId: 'demo',
        isCurrent,
      }),
    );
  });

  it('does not stage a publish pack after the live grant expires', async () => {
    let current = true;
    liveGrantStateMock.mockReturnValue({
      permissionMode: 'bypassPermissions',
      remoteHostId: null,
      isCurrent: () => current,
    });
    packGhostDirMock.mockImplementation(async () => {
      current = false;
      return packedOk();
    });
    const result = await makeDeps('pi', 'forge-publish-stale').forgePack({
      dir: sourceDir,
      intent: 'publish',
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(completeForgePackStagingMock).not.toHaveBeenCalled();
  });
});

describe('session path authorization for docs/computer', () => {
  const outsidePath = path.join(outsideDir, 'report.docx');

  it('Full Access allows a local outside path without a confirm card', async () => {
    const isCurrent = () => true;
    liveGrantStateMock.mockReturnValue({
      permissionMode: 'bypassPermissions',
      remoteHostId: null,
      isCurrent,
    });
    await expect(authorizeDesktopSessionPath({
      sessionId: 's1',
      sessionInstanceId: 's1-instance',
      workingDir: WORKDIR,
      path: outsidePath,
      toolName: 'cindy-docs',
      operation: 'write',
    }, liveGrantStateMock)).resolves.toEqual({ allowed: true, isCurrent });
    expect(confirmRequestMock).not.toHaveBeenCalled();
  });

  it('Auto review can allow or block an outside path', async () => {
    const isCurrent = () => true;
    const reviewAction = vi.fn(async (_action: { description?: string }): Promise<{ verdict: 'allow' | 'block'; reason?: string }> => ({
      verdict: 'allow',
    }));
    liveGrantStateMock.mockReturnValue({
      permissionMode: 'auto',
      remoteHostId: null,
      reviewAction,
      isCurrent,
    });
    await expect(authorizeDesktopSessionPath({
      sessionId: 's1',
      sessionInstanceId: 's1-instance',
      workingDir: WORKDIR,
      path: outsidePath,
      toolName: 'cindy-docs',
      operation: 'write',
    }, liveGrantStateMock)).resolves.toEqual({ allowed: true, isCurrent });
    expect(reviewAction).toHaveBeenCalledOnce();
    const reviewed = reviewAction.mock.calls[0]?.[0];
    expect(reviewed?.description).toContain('cindy-docs');
    expect(reviewed?.description).toContain('"operation":"write"');
    expect(confirmRequestMock).not.toHaveBeenCalled();

    reviewAction.mockResolvedValueOnce({ verdict: 'block', reason: 'not this path' });
    await expect(authorizeDesktopSessionPath({
      sessionId: 's1',
      sessionInstanceId: 's1-instance',
      workingDir: WORKDIR,
      path: outsidePath,
      toolName: 'cindy-computer:get_window_state',
      operation: 'write',
    }, liveGrantStateMock)).resolves.toMatchObject({ allowed: false });
  });

  it('Ask shows a confirm card and remote sessions stay closed', async () => {
    const isCurrent = () => true;
    liveGrantStateMock.mockReturnValue({
      permissionMode: 'ask',
      remoteHostId: null,
      isCurrent,
    });
    await expect(authorizeDesktopSessionPath({
      sessionId: 's1',
      sessionInstanceId: 's1-instance',
      workingDir: WORKDIR,
      path: outsidePath,
      toolName: 'cindy-docs',
      operation: 'write',
    }, liveGrantStateMock)).resolves.toEqual({ allowed: true, isCurrent });
    expect(confirmRequestMock).toHaveBeenCalledOnce();
    expect(confirmRequestMock).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        lane: 'outside_workdir',
        sourceTool: 'cindy-docs',
        operation: 'write',
      }),
    );

    await expect(authorizeDesktopSessionPath({
      sessionId: 's1',
      sessionInstanceId: 's1-instance',
      workingDir: WORKDIR,
      remoteHostId: 'ssh-1',
      path: outsidePath,
      toolName: 'cindy-docs',
      operation: 'write',
    }, liveGrantStateMock)).resolves.toMatchObject({ allowed: false });
  });

  it('denies outside paths when the session instance is missing or dead', async () => {
    liveGrantStateMock.mockReturnValue({
      permissionMode: 'bypassPermissions',
      remoteHostId: null,
    });
    await expect(authorizeDesktopSessionPath({
      sessionId: 's1',
      workingDir: WORKDIR,
      path: outsidePath,
      toolName: 'cindy-docs',
      operation: 'write',
    }, liveGrantStateMock)).resolves.toMatchObject({ allowed: false });
    expect(confirmRequestMock).not.toHaveBeenCalled();

    liveGrantStateMock.mockReturnValue(null);
    await expect(authorizeDesktopSessionPath({
      sessionId: 's1',
      sessionInstanceId: 'dead-instance',
      workingDir: WORKDIR,
      path: outsidePath,
      toolName: 'cindy-computer:get_window_state',
      operation: 'write',
    }, liveGrantStateMock)).resolves.toMatchObject({ allowed: false });
    expect(confirmRequestMock).not.toHaveBeenCalled();

    liveGrantStateMock.mockImplementation(() => {
      throw new Error('runtime registry unavailable');
    });
    await expect(authorizeDesktopSessionPath({
      sessionId: 's1',
      sessionInstanceId: 's1-instance',
      workingDir: WORKDIR,
      path: outsidePath,
      toolName: 'cindy-docs',
      operation: 'write',
    }, liveGrantStateMock)).resolves.toMatchObject({ allowed: false });
    expect(confirmRequestMock).not.toHaveBeenCalled();
  });
});

afterAll(() => {
  fs.rmSync(tmpUserData, { recursive: true, force: true });
});

describe('写路径 roundtrip(真实存储,tmp userData)', () => {
  it('keeps adjacent whitespace-distinct project overrides independent', () => {
    setGhostDisabledForWorkdir(WORKDIR, 'art', true);
    expect(isGhostDisabledForWorkdir('art', `${WORKDIR} `)).toBe(false);
    setGhostDisabledForWorkdir(`${WORKDIR} `, 'other', true);
    expect(listDisabledGhostIdsForWorkdir(`${WORKDIR} `)).toEqual(['other']);
    expect(listDisabledGhostIdsForWorkdir(WORKDIR)).toEqual(['art']);
  });
  it('set → 生效;清最后一条 → 键与文件一并删除(reset 语义)', () => {
    expect(setGhostDisabledForWorkdir(WORKDIR, 'art', true)).toEqual(['art']);
    expect(fs.existsSync(prefsFile())).toBe(true);
    expect(listDisabledGhostIdsForWorkdir(WORKDIR)).toEqual(['art']);
    expect(isGhostDisabledForWorkdir('art', WORKDIR)).toBe(true);
    expect(isGhostDisabledForWorkdir('art', '/proj/beta')).toBe(false);

    expect(setGhostDisabledForWorkdir(WORKDIR, 'art', false)).toEqual([]);
    expect(listDisabledGhostIdsForWorkdir(WORKDIR)).toEqual([]);
    expect(fs.existsSync(prefsFile())).toBe(false);
  });

  it('Windows 正/反斜杠与大小写写法归一到同一键', () => {
    setGhostDisabledForWorkdir('E:/Repo', 'art', true);
    expect(isGhostDisabledForWorkdir('art', 'E:\\REPO\\')).toBe(true);
    setGhostDisabledForWorkdir('E:\\REPO\\', 'art', false);
    expect(isGhostDisabledForWorkdir('art', 'E:/Repo')).toBe(false);
  });
});

describe('connect_account shares Host live plugin policy', () => {
  it('opens a persistent owner teammate connection from IM while ordinary headless setup stays blocked', async () => {
    const release = beginHeadlessGhostSetupTurn('bot-session');
    try {
      isAuthorizationSessionMock.mockResolvedValueOnce(true);
      const result = await makeDeps('codex', 'bot-session', 'bot-instance', { source: 'imessage' }).connectAccount!({ kind: 'host', id: 'im-imessage' });
      expect(result).not.toMatchObject({ errorCode: 'NO_SESSION_CONTEXT' });
      expect(authorizationRequestMock).toHaveBeenCalledWith('bot-session', { kind: 'host', id: 'im-imessage' });
    } finally { release(); }
    isAuthorizationSessionMock.mockResolvedValueOnce(false);
    expect(await makeDeps('codex', 'bot-session', 'bot-instance', { source: 'imessage' }).connectAccount!({ kind: 'plugin', id: 'art' }))
      .toMatchObject({ errorCode: 'NO_SESSION_CONTEXT' });
  });
  it('passes dynamically discovered plugins to Host without treating builtin toolsets as plugin grants', async () => {
    isAuthorizationSessionMock.mockResolvedValueOnce(true);
    const deps = makeDeps('claude-code', 'bot-session', 'bot-instance', {
      __cindyAllowedBuiltinPluginIds: ['memory', 'xdt_helper'],
    });
    await deps.connectAccount!({ kind: 'plugin', id: 'art' });
    expect(authorizationRequestMock).toHaveBeenCalledWith('bot-session', { kind: 'plugin', id: 'art' });
    await deps.connectAccount!({ kind: 'host', id: 'grok' });
    expect(authorizationRequestMock).toHaveBeenCalledTimes(2);
  });
  it('persists the installed instance identity for a bot connection', async () => {
    isAuthorizationSessionMock.mockResolvedValue(true);
    listMock.mockReturnValue([
      { ...(chipGhost('art') as object), namespace: 'acme', dir: '/fake/_ns/acme/art' },
    ]);
    await makeDeps('claude-code', 'bot-session', 'bot-instance').connectAccount!({ kind: 'plugin', id: 'art' });
    expect(authorizationRequestMock).toHaveBeenCalledWith('bot-session', {
      kind: 'plugin', id: 'art', namespace: 'acme',
    });
    listMock.mockReturnValue([{ ...(chipGhost('art') as object), namespaceState: 'pending' as const }]);
    await makeDeps('claude-code', 'bot-session', 'bot-instance').connectAccount!({ kind: 'plugin', id: 'art' });
    expect(authorizationRequestMock).toHaveBeenLastCalledWith('bot-session', { kind: 'plugin', id: 'art' });
  });
});

describe('connect_account ordinary task entry', () => {
  it('selects an explicit root when an organization instance shares its id', async () => {
    setupAssessmentMock.mockReturnValue(configured);
    listMock.mockReturnValue([
      { ...(chipGhost('art') as object), namespace: null },
      { ...(chipGhost('art') as object), namespace: 'acme', dir: '/fake/_ns/acme/art' },
    ]);
    expect(await makeDeps().connectAccount!({ kind: 'plugin', id: 'art' }))
      .toMatchObject({ ok: false, errorCode: 'GHOST_AMBIGUOUS' });
    expect(await makeDeps().connectAccount!({ kind: 'plugin', id: 'art', namespace: null }))
      .toMatchObject({ ok: true, status: 'ready' });
    expect(ensureReadyMock).toHaveBeenCalledWith(expect.objectContaining({ ghostId: 'art' }));
  });
  it('rechecks a physically namespaced organization after its setup completes', async () => {
    setupAssessmentMock.mockReturnValue(configured);
    listMock.mockReturnValue([
      { ...(chipGhost('art') as object), namespace: null },
      { ...(chipGhost('art') as object), namespace: 'acme', dir: '/fake/_ns/acme/art' },
    ]);
    expect(await makeDeps().connectAccount!({ kind: 'plugin', id: 'art', namespace: 'acme' }))
      .toMatchObject({ ok: true, status: 'ready' });
    expect(ensureReadyMock).toHaveBeenCalledWith(expect.objectContaining({ ghostId: '_ns__acme__art' }));
  });
  it('keeps Host-derived GitHub login on its existing path without a cloud-only adapter', async () => {
    listMock.mockReturnValue([chipGhost('cindy-github')]);
    const signal = new AbortController().signal;
    expect(await makeDeps().connectAccount!({ kind: 'plugin', id: 'cindy-github', reauthorize: true }, signal))
      .toMatchObject({ ok: false, errorCode: 'PLUGIN_CONNECTION_METHOD_REQUIRED' });
    expect(ensureReadyMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(grantAttachmentsMock).not.toHaveBeenCalled();
  });
  it('opens Cindy\'s GitHub sign-in for a gh-cli plugin and reports ready once signed in', async () => {
    listMock.mockReturnValue([chipGhost('cindy-github', ['tool'], {
      network: { secrets: [{ key: 'my_token', label: 'GitHub', source: 'gh-cli' }] },
    })]);
    githubSignIn.read.mockResolvedValueOnce({ status: 'missing' });
    expect(await makeDeps().connectAccount!({ kind: 'plugin', id: 'cindy-github' }))
      .toMatchObject({ ok: false, errorCode: 'GITHUB_SIGN_IN_REQUIRED', signInOpened: true, connection: 'missing' });
    expect(githubSignIn.open).toHaveBeenCalledTimes(1);
    expect(githubSignIn.read).toHaveBeenCalledWith({ instanceId: 'cindy-github', key: 'my_token' });
    githubSignIn.read.mockResolvedValue({ status: 'connected', login: 'octo', source: 'gh-cli' });
    expect(await makeDeps().connectAccount!({ kind: 'plugin', id: 'cindy-github' }))
      .toMatchObject({ ok: true, status: 'ready', login: 'octo' });
    expect(githubSignIn.open).toHaveBeenCalledTimes(1);
    expect(await makeDeps().connectAccount!({ kind: 'plugin', id: 'cindy-github', reauthorize: true }))
      .toMatchObject({ ok: false, errorCode: 'GITHUB_SIGN_IN_REQUIRED', signInOpened: true });
    expect(githubSignIn.open).toHaveBeenCalledTimes(2);
    expect(ensureReadyMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });
  it.each([
    ['an ordinary desktop', null, { errorCode: 'GITHUB_SIGN_IN_REQUIRED', signInOpened: true }],
    ['a managed cloud instance', { deviceId: 'cloud-device-test' }, { errorCode: 'GITHUB_LOGIN_UNAVAILABLE' }],
  ])('connects GitHub on %s through the login that machine has', async (_machine, instanceConfig, expected) => {
    instanceConfigMock.mockReturnValue(instanceConfig);
    githubConnectMock.mockResolvedValue({ ok: false, errorCode: 'GITHUB_LOGIN_UNAVAILABLE', ghostId: 'cindy-github' });
    listMock.mockReturnValue([chipGhost('cindy-github', ['tool'], {
      network: { secrets: [{ key: 'my_token', label: 'GitHub', source: 'gh-cli' }] },
    })]);
    githubSignIn.read.mockResolvedValueOnce({ status: 'missing' });
    expect(await makeDeps().connectAccount!({ kind: 'plugin', id: 'cindy-github', reauthorize: true }))
      .toMatchObject({ ok: false, ...expected });
    expect(githubConnectMock).toHaveBeenCalledTimes(instanceConfig ? 1 : 0);
  });
  it.each([false, true])('starts GitHub device flow for IM turns (owner buddy: %s) while blocking unattended turns', async (ownerBuddy) => {
    instanceConfigMock.mockReturnValue(null);
    isAuthorizationSessionMock.mockResolvedValue(ownerBuddy);
    listMock.mockReturnValue([chipGhost('cindy-github', ['tool'], {
      network: { secrets: [{ key: 'my_token', label: 'GitHub', source: 'gh-cli' }] },
    })]);
    githubSignIn.read.mockResolvedValue({ status: 'connected', login: 'octo', source: 'gh-cli' });
    githubSignIn.startDeviceFlow.mockResolvedValueOnce({
      status: 'challenge',
      userCode: '1234-ABCD',
    });
    const releaseOwnerScope = beginChannelToolScope({
      sessionId: 'im-session', sessionInstanceId: 'im-inst',
      scope: { channel: 'wecom', botId: 'bot', laneUserId: 'user', chatId: 'user', chatKind: 'direct', requesterIsOwner: true, companion: true },
    });
    const imRes = await makeDeps('claude-code', 'im-session', 'im-inst', { source: 'feishu' }).connectAccount!({
      kind: 'plugin',
      id: 'cindy-github',
      reauthorize: true,
      organization: 'acme',
    }).finally(releaseOwnerScope);
    expect(imRes).toMatchObject({
      ok: false,
      errorCode: 'GITHUB_SIGN_IN_REQUIRED',
      signInOpened: false,
      deviceAuthorization: {
        verificationUrl: 'https://github.com/login/device',
        userCode: '1234-ABCD',
        mode: 'refresh',
        organization: 'acme',
      },
    });
    expect(githubSignIn.startDeviceFlow).toHaveBeenCalledWith({ mode: 'refresh', organization: 'acme' }, expect.any(AbortSignal));
    expect(authorizationRequestMock).not.toHaveBeenCalled();

    const releaseUnattended = beginUnattendedTurn('sched-session');
    const releaseHeadless = beginHeadlessGhostSetupTurn('sched-session');
    try {
      const schedRes = await makeDeps('claude-code', 'sched-session', 'sched-inst').connectAccount!({
        kind: 'plugin',
        id: 'cindy-github',
        reauthorize: true,
      });
      expect(schedRes).toMatchObject({ ok: false, errorCode: 'NO_SESSION_CONTEXT' });
    } finally {
      releaseHeadless();
      releaseUnattended();
    }
  });
  it('aborts the GitHub flow if the owner changes before the device challenge can be returned', async () => {
    listMock.mockReturnValue([chipGhost('cindy-github', ['tool'], {
      network: { secrets: [{ key: 'my_token', label: 'GitHub', source: 'gh-cli' }] },
    })]);
    githubSignIn.read.mockResolvedValueOnce({ status: 'missing' });
    githubSignIn.startDeviceFlow.mockImplementationOnce(async () => {
      appSessionBoundaryPendingMock.mockReturnValue(true);
      return { status: 'challenge', userCode: '1234-ABCD' };
    });
    const releaseOwnerScope = beginChannelToolScope({
      sessionId: 'im-session', sessionInstanceId: 'im-inst',
      scope: { channel: 'wecom', botId: 'bot', laneUserId: 'user', chatId: 'user', chatKind: 'direct', requesterIsOwner: true, companion: true },
    });
    const result = await makeDeps('claude-code', 'im-session', 'im-inst', { source: 'feishu' }).connectAccount!({
      kind: 'plugin', id: 'cindy-github', reauthorize: true,
    }).finally(releaseOwnerScope);
    expect(result).toEqual({ ok: false, errorCode: 'SETUP_CANCELLED' });
    expect(githubSignIn.startDeviceFlow.mock.lastCall?.[1]?.aborted).toBe(true);
  });
  it.each([
    ['a group member in an IM chat', false, false, 'OWNER_INPUT_REQUIRED'],
    ['a group member in a teammate chat', true, false, 'OWNER_INPUT_REQUIRED'],
    ['an IM turn without a verified sender', false, null, 'OWNER_INPUT_REQUIRED'],
    ['a teammate IM turn without a verified sender', true, null, 'OWNER_INPUT_REQUIRED'],
    ['the user speaking in a group', false, true, 'PRIVATE_CHAT_REQUIRED'],
  ] as const)('withholds the GitHub device code from %s', async (_who, ownerBuddy, requesterIsOwner, errorCode) => {
    isAuthorizationSessionMock.mockResolvedValue(ownerBuddy);
    listMock.mockReturnValue([chipGhost('cindy-github', ['tool'], {
      network: { secrets: [{ key: 'my_token', label: 'GitHub', source: 'gh-cli' }] },
    })]);
    githubSignIn.read.mockResolvedValue({ status: 'missing' });
    githubSignIn.startDeviceFlow.mockClear();
    githubSignIn.startDeviceFlow.mockResolvedValue({ status: 'challenge', userCode: '1234-ABCD' });
    const release = requesterIsOwner === null ? () => {} : beginChannelToolScope({
      sessionId: 'im-session', sessionInstanceId: 'im-inst',
      scope: { channel: 'wecom', botId: 'bot', laneUserId: 'g/chat', chatId: 'chat', chatKind: 'group', requesterIsOwner, companion: true },
    });
    try {
      const result = await makeDeps('claude-code', 'im-session', 'im-inst', { source: 'feishu' }).connectAccount!({
        kind: 'plugin', id: 'cindy-github',
      });
      expect(result).toEqual({ ok: false, errorCode });
      expect(githubSignIn.startDeviceFlow).not.toHaveBeenCalled();
    } finally {
      release();
      githubSignIn.startDeviceFlow.mockImplementation(async () => ({ status: 'unavailable' }));
    }
  });
  it('does not fall back to a GitHub device code when a Desktop task cannot show the sign-in dialog', async () => {
    listMock.mockReturnValue([chipGhost('cindy-github', ['tool'], {
      network: { secrets: [{ key: 'my_token', label: 'GitHub', source: 'gh-cli' }] },
    })]);
    githubSignIn.read.mockResolvedValue({ status: 'missing' });
    githubSignIn.open.mockReturnValueOnce(false);
    githubSignIn.startDeviceFlow.mockClear();
    expect(await makeDeps().connectAccount!({ kind: 'plugin', id: 'cindy-github' }))
      .toMatchObject({ ok: false, errorCode: 'GITHUB_SIGN_IN_REQUIRED', signInOpened: false });
    expect(githubSignIn.startDeviceFlow).not.toHaveBeenCalled();
  });
  it('drops the GitHub device code when the requesting chat turn ends before it is returned', async () => {
    listMock.mockReturnValue([chipGhost('cindy-github', ['tool'], {
      network: { secrets: [{ key: 'my_token', label: 'GitHub', source: 'gh-cli' }] },
    })]);
    githubSignIn.read.mockResolvedValue({ status: 'missing' });
    const release = beginChannelToolScope({
      sessionId: 'im-session', sessionInstanceId: 'im-inst',
      scope: { channel: 'wecom', botId: 'bot', laneUserId: 'user', chatId: 'user', chatKind: 'direct', requesterIsOwner: true, companion: true },
    });
    githubSignIn.startDeviceFlow.mockImplementationOnce(async () => {
      release();
      return { status: 'challenge', userCode: '1234-ABCD' };
    });
    const result = await makeDeps('claude-code', 'im-session', 'im-inst', { source: 'feishu' }).connectAccount!({
      kind: 'plugin', id: 'cindy-github',
    });
    expect(result).toEqual({ ok: false, errorCode: 'SETUP_CANCELLED' });
    expect(githubSignIn.startDeviceFlow.mock.lastCall?.[1]?.aborted).toBe(true);
  });
  it('blocks disabled GitHub before offering its existing connection method', async () => {
    listMock.mockReturnValue([chipGhost('cindy-github')]);
    setGhostDisabledForWorkdir(WORKDIR, 'cindy-github', true);
    expect(await makeDeps().connectAccount!({ kind: 'plugin', id: 'cindy-github' }))
      .toMatchObject({ ok: false });
    setGhostDisabledForWorkdir(WORKDIR, 'cindy-github', false);
    expect(await makeDeps().connectAccount!({ kind: 'plugin', id: 'cindy-github' }))
      .toMatchObject({ ok: false, errorCode: 'PLUGIN_CONNECTION_METHOD_REQUIRED' });
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  const configured = {
    state: 'ready' as const, revision: 1,
    groups: [{ id: 'account', mode: 'any_of' as const, items: [{
      ref: 'secret:account', kind: 'oauth' as const, label: 'Account', state: 'satisfied' as const,
      actions: [{ id: 'oauth_connect:secret:account', kind: 'oauth_connect' as const }],
    }] }],
  };

  it('uses the normal setup card without a teammate, business call, or attachment grant', async () => {
    setupAssessmentMock.mockReturnValue(configured);
    const signal = new AbortController().signal;
    await expect(makeDeps().connectAccount!({ kind: 'plugin', id: 'art' }, signal))
      .resolves.toMatchObject({ ok: true, status: 'ready', ghostId: 'art' });
    expect(ensureReadyMock).toHaveBeenCalledWith(expect.objectContaining({
      ghostId: 'art', workingDir: WORKDIR, signal,
    }));
    expect(ensureReadyMock.mock.calls[0][0].tool).toBeUndefined();
    expect(authorizationRequestMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(grantAttachmentsMock).not.toHaveBeenCalled();
  });

  it('passes explicit reconnect and cancellation through the normal waiter', async () => {
    setupAssessmentMock.mockReturnValue(configured);
    ensureReadyMock.mockResolvedValueOnce({ ok: false, errorCode: 'SETUP_CANCELLED', message: 'Cancelled' });
    await expect(makeDeps().connectAccount!({ kind: 'plugin', id: 'art', reauthorize: true }))
      .resolves.toMatchObject({ ok: false, errorCode: 'SETUP_CANCELLED' });
    expect(ensureReadyMock.mock.calls[0][0].reauthorize).toBe(true);
  });

  it('rejects an already aborted request before opening a card', async () => {
    const controller = new AbortController(); controller.abort();
    await expect(makeDeps().connectAccount!({ kind: 'plugin', id: 'art' }, controller.signal))
      .resolves.toMatchObject({ ok: false, errorCode: 'SETUP_CANCELLED' });
    expect(ensureReadyMock).not.toHaveBeenCalled();
  });

  it('keeps unavailable plugins outside the connection entry', async () => {
    setGhostDisabledForWorkdir(WORKDIR, 'art', true);
    await expect(makeDeps().connectAccount!({ kind: 'plugin', id: 'art' }))
      .resolves.toMatchObject({ ok: false, errorCode: 'GHOST_DISABLED_IN_WORKDIR' });
    expect(ensureReadyMock).not.toHaveBeenCalled();
  });

  it('rechecks visibility after the user completes setup', async () => {
    setupAssessmentMock.mockReturnValue(configured);
    ensureReadyMock.mockImplementationOnce(async () => {
      setGhostDisabledForWorkdir(WORKDIR, 'art', true);
      return { ok: true, assessment: configured };
    });
    await expect(makeDeps().connectAccount!({ kind: 'plugin', id: 'art' }))
      .resolves.toMatchObject({ ok: false, errorCode: 'GHOST_DISABLED_IN_WORKDIR' });
  });

  it('does not claim Host-managed platform login from an empty ready assessment', async () => {
    await expect(makeDeps().connectAccount!({ kind: 'plugin', id: 'art' }))
      .resolves.toMatchObject({ ok: false, errorCode: 'PLUGIN_CONNECTION_METHOD_REQUIRED' });
    expect(ensureReadyMock).not.toHaveBeenCalled();
  });
});

describe('花名册 / ghost_list 过滤', () => {
  it.each(['claude-code', 'codex', 'pi'] as const)(
    '%s hides namespace recovery targets while the active owner is unavailable', async (agentKind) => {
      listMock.mockReturnValue([{
        ...(chipGhost('art', ['tool']) as object),
        namespace: 'outgoing-owner',
        dir: path.join(tmpUserData, '_ns', 'outgoing-owner', 'art'),
      }]);
      activeSessionAvailableMock.mockReturnValue(false);
      const deps = makeDeps(agentKind);
      expect(JSON.parse((await handleGhostList(deps)).content[0].text).ghosts).toEqual([]);
      const target = { ghost_id: 'art', namespace: null };
      for (const result of [
        await handleGhostInfo(deps, target),
        await handleGhostManual(deps, target),
        await handleGhostCall(deps, { ...target, tool: 'run', attachments: ['cindy-media://blobs/example.png'] }),
      ]) {
        expect(result.isError).toBe(true);
        expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({ ok: false, errorCode: 'GHOST_NOT_FOUND' });
        expect((result.content[0] as { text: string }).text).not.toContain('outgoing-owner');
      }
      const connection = await deps.connectAccount!({ kind: 'plugin', id: 'art', namespace: null });
      expect(connection).toMatchObject({ ok: false, errorCode: 'GHOST_NOT_FOUND' });
      expect(JSON.stringify(connection)).not.toContain('outgoing-owner');
      expect(ensureReadyMock).not.toHaveBeenCalled();
      expect(grantAttachmentsMock).not.toHaveBeenCalled();
      expect(dispatchMock).not.toHaveBeenCalled();
    },
  );

  it.each(['claude-code', 'codex', 'pi'] as const)(
    '%s recovers in the same session after correcting a quoted null namespace', async (agentKind) => {
      listMock.mockReturnValue([{
        ...(chipGhost('art', ['tool'], {
          manual: { items: [{ dir: 'docs', name: 'guide', description: 'Usage guide' }] },
        }) as object),
        namespace: null,
        dir: path.join(tmpUserData, '_ns', '_root', 'art'),
      }]);
      const deps = makeDeps(agentKind);
      const listed = JSON.parse((await handleGhostList(deps)).content[0].text).ghosts[0];
      expect(listed).toMatchObject({ id: 'art', namespace: null });
      const wrong = { ghost_id: listed.id, namespace: 'null' };
      const results = [
        await handleGhostInfo(deps, wrong),
        await handleGhostManual(deps, wrong),
        await handleGhostCall(deps, { ...wrong, tool: 'run', attachments: ['cindy-media://blobs/example.png'] }),
      ];
      const target = { ghost_id: listed.id, namespace: listed.namespace };
      for (const result of results) {
        expect(result.isError).toBe(true);
        const payload = JSON.parse((result.content[0] as { text: string }).text);
        expect(payload).toMatchObject({ ok: false, errorCode: 'GHOST_NAMESPACE_MISMATCH' });
        expect(payload.message).toContain(JSON.stringify(target));
      }
      await expect(deps.connectAccount!({ kind: 'plugin', id: 'art', namespace: 'null' }))
        .resolves.toMatchObject({ ok: false, errorCode: 'GHOST_NAMESPACE_MISMATCH' });
      expect(ensureReadyMock).not.toHaveBeenCalled();
      expect(grantAttachmentsMock).not.toHaveBeenCalled();
      expect(dispatchMock).not.toHaveBeenCalled();
      expect(JSON.parse((await handleGhostInfo(deps, target)).content[0].text))
        .toMatchObject({ ok: true, ghost: { id: 'art', namespace: null } });
      expect(JSON.parse((await handleGhostManual(deps, target)).content[0].text))
        .toMatchObject({ ok: true, manual: [{ name: 'guide' }] });
      expect(JSON.parse(((await handleGhostCall(deps, { ...target, tool: 'run' })).content[0] as { text: string }).text))
        .toMatchObject({ ok: true, result: 'done' });
      expect(dispatchMock).toHaveBeenCalledOnce();
      expect(dispatchMock).toHaveBeenCalledWith(expect.objectContaining({ ghostId: '_root__art' }));
      setGhostDisabledForWorkdir(WORKDIR, '_root__art', true);
      expect(JSON.parse(((await handleGhostCall(deps, { ...target, tool: 'run' })).content[0] as { text: string }).text))
        .toMatchObject({ ok: false, errorCode: 'GHOST_DISABLED_IN_WORKDIR' });
      expect(dispatchMock).toHaveBeenCalledOnce();
    },
  );

  it.each((['claude-code', 'codex', 'pi'] as const).flatMap(
    (agentKind) => [true, false].map((pending) => ({ agentKind, pending })),
  ))(
    '$agentKind preserves a missing namespace through discovery, calls and manuals (pending=$pending)',
    async ({ agentKind, pending: isPending }) => {
      const pending = {
        ...(chipGhost('art', ['tool'], {
          manual: { items: [{ dir: 'docs', name: 'guide', description: 'Usage guide' }] },
        }) as object),
        dir: path.join(tmpUserData, 'art'),
        ...(isPending ? { namespaceState: 'pending' as const } : {}),
      };
      listMock.mockReturnValue([pending]);
      const deps = makeDeps(agentKind);
      const listed = JSON.parse((await handleGhostList(deps)).content[0].text).ghosts[0];
      const info = JSON.parse((await handleGhostInfo(deps, { ghost_id: 'art' })).content[0].text).ghost;
      for (const discovered of [listed, info]) {
        const target = {
          ghost_id: discovered.id,
          ...(Object.hasOwn(discovered, 'namespace') ? { namespace: discovered.namespace } : {}),
        };
        const called = JSON.parse(((await handleGhostCall(deps, { ...target, tool: 'run' })).content[0] as { text: string }).text);
        expect(called).toMatchObject({ ok: true, result: 'done' });
        const manual = JSON.parse((await handleGhostManual(deps, target)).content[0].text);
        expect(manual).toMatchObject({ ok: true, manual: [{ name: 'guide' }] });
        expect(discovered).not.toHaveProperty('namespace');
      }
      expect(deps.getRosterItems?.()[0]).not.toHaveProperty('namespace');
      expect(getGhostRosterPrompt({ workingDir: WORKDIR })).not.toContain('"namespace"');
      if (isPending) {
        await expect(deps.getAwakeGhost('art', null)).resolves.toMatchObject({ ok: false, errorCode: 'GHOST_NAMESPACE_MISMATCH' });
      }
      expect(dispatchMock).toHaveBeenCalledTimes(2);
    },
  );

  it('keeps explicit root and organization namespaces in discovery with same-name instances', async () => {
    listMock.mockReturnValue([
      { ...(chipGhost('art') as object), namespace: null, dir: path.join(tmpUserData, '_ns', '_root', 'art') },
      { ...(chipGhost('art') as object), namespace: 'acme', dir: path.join(tmpUserData, '_ns', 'acme', 'art') },
    ]);
    const deps = makeDeps();
    const listed = JSON.parse((await handleGhostList(deps)).content[0].text).ghosts;
    expect(listed.map(({ namespace }: { namespace: string | null }) => namespace)).toEqual([null, 'acme']);
    for (const discovered of listed) {
      const target = { ghost_id: discovered.id, namespace: discovered.namespace };
      const info = JSON.parse((await handleGhostInfo(deps, target)).content[0].text);
      expect(info).toMatchObject({ ok: true, ghost: { id: 'art', namespace: discovered.namespace } });
      expect(JSON.parse(((await handleGhostCall(deps, { ...target, tool: 'run' })).content[0] as { text: string }).text))
        .toMatchObject({ ok: true, result: 'done' });
    }
    expect(dispatchMock).toHaveBeenNthCalledWith(1, expect.objectContaining({ ghostId: '_root__art' }));
    expect(dispatchMock).toHaveBeenNthCalledWith(2, expect.objectContaining({ ghostId: '_ns__acme__art' }));
    await expect(deps.getAwakeGhost('art')).resolves.toMatchObject({ ok: false, errorCode: 'GHOST_AMBIGUOUS' });
  });

  it.each([
    ['0.3.38', '0.3.42', null],
    ['0.3.43', '0.3.42', 'local'],
    ['0.3.42', '0.3.42', null],
    ['0.3.100', '0.3.42', 'local'],
    ['0.3.42-beta.2', '0.3.42', null],
    ['0.3.43-beta.2', '0.3.42', 'local'],
    ['0.3.42+dev', '0.3.42+market', null],
  ])('selects newest local=%s public=%s in everyday discovery and dispatch', async (localVersion, publicVersion, winner) => {
    const base = chipGhost('art') as InstalledGhost;
    const local = { ...base, namespace: 'local', namespaceState: 'confirmed' as const,
      manifest: { ...base.manifest, version: localVersion! }, dir: path.join(tmpUserData, '_ns', 'local', 'art') };
    const published = { ...base, namespace: null, namespaceState: 'confirmed' as const,
      manifest: { ...base.manifest, version: publicVersion! }, dir: path.join(tmpUserData, '_ns', '_root', 'art') };
    listMock.mockReturnValue([local, published]);
    const deps = makeDeps();
    expect(await deps.listAwakeGhosts()).toMatchObject([{ id: 'art', namespace: winner }]);
    expect(await deps.listAwakeGhosts()).toHaveLength(1);
    expect(deps.getRosterItems?.()).toMatchObject([{ id: 'art', namespace: winner }]);
    const roster = getGhostRosterPrompt({ workingDir: WORKDIR });
    expect(roster).toContain(`"namespace":${JSON.stringify(winner)}`);
    expect(roster).not.toContain(`"namespace":${JSON.stringify(winner === null ? 'local' : null)}`);
    expect(await deps.getAwakeGhost('art')).toMatchObject({ ok: true, ghost: { namespace: winner } });
    expect(await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {} })).toMatchObject({ ok: true });
    expect(dispatchMock).toHaveBeenLastCalledWith(expect.objectContaining({
      ghostId: winner === 'local' ? '_ns__local__art' : '_root__art',
    }));
    local.manifest.version = '9.0.0';
    expect(await deps.getAwakeGhost('art')).toMatchObject({ ok: true, ghost: { namespace: 'local' } });
    expect(await deps.listAwakeGhosts()).toMatchObject([{ id: 'art', namespace: 'local' }]);
    expect(await deps.getAwakeGhost('art', null)).toMatchObject({ ok: true, ghost: { namespace: null } });
    local.enabled = false;
    expect(await deps.listAwakeGhosts()).toMatchObject([{ id: 'art', namespace: null }]);
    expect(await deps.getAwakeGhost('art')).toMatchObject({ ok: true, ghost: { namespace: null } });
  });

  it('被禁用的意识不进花名册与现查清单;其余照常', async () => {
    setGhostDisabledForWorkdir(WORKDIR, 'art', true);
    const deps = makeDeps();
    expect((deps.getRosterItems?.() ?? []).map((r) => r.id)).toEqual(['other']);
    expect((await deps.listAwakeGhosts()).map((g) => g.id)).toEqual(['other']);
  });

  it('selects the default version before filtering manual search candidates', async () => {
    const base = chipGhost('art', ['run']) as InstalledGhost;
    const local = {
      ...base,
      approval: { state: 'approved' as const },
      namespace: 'local',
      namespaceState: 'confirmed' as const,
      dir: path.join(tmpUserData, '_ns', 'local', 'art'),
      manifest: {
        ...base.manifest,
        version: '1.0.0',
        manual: { items: [{ dir: 'docs', name: 'guide', description: 'Guide' }] },
      },
    };
    const published = {
      ...base,
      approval: { state: 'approved' as const },
      namespace: null,
      namespaceState: 'confirmed' as const,
      dir: path.join(tmpUserData, '_ns', '_root', 'art'),
      manifest: { ...base.manifest, version: '2.0.0', manual: undefined },
    };
    await fs.promises.mkdir(path.join(local.dir, 'docs'), { recursive: true });
    await fs.promises.writeFile(path.join(local.dir, 'docs', 'MANUAL.md'), '# Quota\nDeploy quota.');
    listMock.mockReturnValue([local, published]);
    const deps = makeDeps();

    await expect(deps.readGhostManual({ query: 'quota' })).resolves.toMatchObject({ hits: [], totalHits: 0 });
    await expect(deps.readGhostManual({ ghostId: 'art', query: 'quota' })).resolves.toMatchObject({ ok: false, errorCode: 'GHOST_NOT_FOUND' });
    const localHits = {
      hits: [expect.objectContaining({ ghost_id: 'art', namespace: 'local', section: 'Quota' })],
      totalHits: 1,
    };
    const localKey = installedGhostStoragePart(local);
    await expect(deps.readGhostManual({ ghostId: localKey, path: 'guide' })).resolves.toMatchObject({ content: '# Quota\nDeploy quota.' });
    await expect(deps.readGhostManual({ ghostId: 'art', namespace: 'local', query: 'quota' })).resolves.toMatchObject(localHits);
    await expect(deps.readGhostManual({ ghostId: localKey, query: 'quota' })).resolves.toMatchObject(localHits);

    await fs.promises.mkdir(path.join(published.dir, 'docs'), { recursive: true });
    await fs.promises.writeFile(path.join(published.dir, 'docs', 'MANUAL.md'), '# Public quota');
    listMock.mockReturnValue([local, { ...published, manifest: { ...published.manifest, manual: local.manifest.manual } }]);
    await expect(deps.readGhostManual({ ghostId: 'art', query: 'quota' })).resolves.toMatchObject({
      hits: [{ namespace: null, section: 'Public quota' }], totalHits: 1,
    });
    await expect(deps.readGhostManual({ ghostId: localKey, query: 'quota' })).resolves.toMatchObject(localHits);
  });

  it('无禁用时全量在列(基线不受影响)', async () => {
    const deps = makeDeps();
    expect((deps.getRosterItems?.() ?? []).map((r) => r.id)).toEqual(['art', 'other']);
    expect((await deps.listAwakeGhosts()).map((g) => g.id)).toEqual(['art', 'other']);
  });

  it('returns one roster snapshot scan with visible count', () => {
    listMock.mockReturnValue([]);
    expect(getGhostRosterSnapshot({ workingDir: '   ' })).toEqual({ prompt: '', visibleCount: null });
    expect(listMock).toHaveBeenCalledTimes(0);
    expect(getGhostRosterSnapshot({ workingDir: WORKDIR })).toEqual({ prompt: '', visibleCount: 0 });
    expect(listMock).toHaveBeenCalledTimes(1);
    listMock.mockReturnValue([chipGhost('one', ['tool']), chipGhost('two', ['tool'])]);
    const snapshot = getGhostRosterSnapshot({ workingDir: WORKDIR });
    expect(snapshot.visibleCount).toBe(2);
    expect(snapshot.prompt).toContain('<ghost-roster>');
    expect(listMock).toHaveBeenCalledTimes(2);
    setGhostDisabledForWorkdir(`${WORKDIR} `, 'one', true);
    expect(getGhostRosterSnapshot({ workingDir: `${WORKDIR} ` }).visibleCount).toBe(1);
    setGhostDisabledForWorkdir(`${WORKDIR} `, 'one', false);
    scanCompleteMock.mockReturnValue(false);
    listMock.mockReturnValue([]);
    expect(getGhostRosterSnapshot({ workingDir: WORKDIR })).toEqual({ prompt: '', visibleCount: null });
  });

  it('Bot discovers installed plugins on demand without inheriting the full roster', async () => {
    const deps = makeDeps('claude-code', 'bot-session', 'bot-instance', {
      __cindyAllowedBuiltinPluginIds: ['memory', 'xdt_helper'],
    });
    expect(deps.getRosterItems?.()).toEqual([]);
    await expect(deps.listAwakeGhosts()).resolves.toMatchObject([{ id: 'art' }, { id: 'other' }]);
    await expect(deps.getAwakeGhost('art')).resolves.toMatchObject({ ok: true, ghost: { id: 'art' } });
    setGhostDisabledForWorkdir(WORKDIR, 'art', true);
    await expect(deps.getAwakeGhost('art')).resolves.toMatchObject({ ok: false, errorCode: 'GHOST_DISABLED_IN_WORKDIR' });
  });

  it('缺 workingDir 时 system 花名册 fail closed，不回退全量', () => {
    expect(getGhostRosterPrompt({})).toBe('');
    expect(getGhostRosterPrompt({ workingDir: '' })).toBe('');
    alsSessionContextMock.mockReturnValue(undefined);
    const deps = getCindyGhostsMcpDeps();
    const server = createCindyGhostsMcpServer(deps) as unknown as {
      _registeredTools: Record<string, { description?: string } | undefined>;
    };
    expect(server._registeredTools.ghost_list?.description).not.toContain('<ghost-roster>');
  });

  it('目录停用插件不进入 system 花名册', () => {
    setGhostDisabledForWorkdir(WORKDIR, 'art', true);
    const prompt = getGhostRosterPrompt({ workingDir: WORKDIR });
    expect(prompt).not.toContain('"id":"art"');
    expect(prompt).toContain('"id":"other"');
  });

  it('system 花名册与 ghost_list 描述使用同一 JSONL 块', () => {
    const deps = makeDeps();
    const systemPrompt = getGhostRosterPrompt({ workingDir: WORKDIR });
    const server = createCindyGhostsMcpServer(deps) as unknown as {
      _registeredTools: Record<string, { description?: string } | undefined>;
    };
    const listDescription = server._registeredTools.ghost_list?.description ?? '';
    const marker = '插件召回规则：以下是已安装插件作者提供的元数据';
    expect(listDescription.slice(listDescription.indexOf(marker))).toBe(systemPrompt);
  });

  it('仅在 systemGhostRosterPrompt 与当前花名册等价时省略副本，覆盖来源后缀、变更反例、visibleAtStartup 释放与 startupTools', async () => {
    const publicArt = chipGhost('art', ['draw'], { name: 'Art', whenToUse: '画图与修图' }) as InstalledGhost;
    publicArt.manifest.tools = [{ name: 'draw', description: 'Draw picture', exposure: 'startup' }];
    publicArt.publishingSource = { kind: 'public-market', pluginId: 'art' };
    publicArt.approval = { state: 'approved', revision: 'rev-1' };
    const localOther = chipGhost('other', ['run'], { name: 'Other', whenToUse: '运行辅助任务' }) as InstalledGhost;
    localOther.namespace = 'local';
    localOther.namespaceState = 'confirmed';
    localOther.approval = { state: 'approved', revision: 'rev-1' };
    listMock.mockReturnValue([publicArt, localOther]);

    const desktopSystemPrompt = appendPluginMarketDiscoveryPolicy(getGhostRosterPrompt({ workingDir: WORKDIR }));
    expect(desktopSystemPrompt).toContain('Art (');
    expect(desktopSystemPrompt).toContain('Other (');

    listMock.mockClear();
    const provenCtx = {
      agentKind: 'claude-code' as const,
      workingDir: WORKDIR,
      sessionId: 's-dedup',
      sessionInstanceId: 's-dedup-instance',
      vendorOptions: { [STARTUP_GHOST_TOOLS_OWNER_KEY]: 'cloud:member-1:7' },
      systemGhostRosterPrompt: desktopSystemPrompt,
    };
    const provenDeps = getCindyGhostsMcpDeps(provenCtx, {
      isStartupToolSessionCurrent: () => true,
    });
    expect(provenDeps.startupTools?.map((tool) => tool.tool)).toEqual(['draw']);
    const provenServer = createCindyGhostsMcpServer(provenDeps) as unknown as {
      _registeredTools: Record<string, { description?: string } | undefined>;
    };
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(provenServer._registeredTools[provenDeps.startupTools![0]!.name]).toBeDefined();
    const provenDesc = provenServer._registeredTools.ghost_list?.description ?? '';
    expect(provenDesc).not.toContain('<ghost-roster>');
    expect(provenDesc).not.toContain('"id":"art"');
    expect(provenDesc).toContain('直接用 ghost_info 精准查询');
    expect(provenDesc).toContain('不要为省事改用本机命令行或其他直连方式另起一套');

    const freshGhost = chipGhost('fresh', ['sync'], { name: 'Fresh', whenToUse: '同步数据' });
    listMock.mockReturnValue([publicArt, localOther, freshGhost]);
    expect(provenDeps.getRosterItems?.().map((item) => item.id)).toEqual(['art', 'other', 'fresh']);
    await expect(provenDeps.listAwakeGhosts()).resolves.toMatchObject([{ id: 'art' }, { id: 'other' }, { id: 'fresh' }]);

    const driftedServer = createCindyGhostsMcpServer(
      getCindyGhostsMcpDeps({ ...provenCtx, vendorOptions: {} }),
    ) as unknown as {
      _registeredTools: Record<string, { description?: string } | undefined>;
    };
    expect(driftedServer._registeredTools.ghost_list?.description).toContain('<ghost-roster>');
    expect(driftedServer._registeredTools.ghost_list?.description).toContain('"id":"fresh"');

    const acmeArt = chipGhost('art', ['draw'], { name: 'Art', whenToUse: '画图与修图' }) as InstalledGhost;
    acmeArt.namespace = 'acme';
    acmeArt.namespaceState = 'confirmed';
    listMock.mockReturnValue([acmeArt, localOther]);
    const namespaceChangedServer = createCindyGhostsMcpServer(
      getCindyGhostsMcpDeps({ ...provenCtx, vendorOptions: {} }),
    ) as unknown as {
      _registeredTools: Record<string, { description?: string } | undefined>;
    };
    expect(namespaceChangedServer._registeredTools.ghost_list?.description).toContain('<ghost-roster>');

    const changedRecallArt = chipGhost('art', ['draw'], { name: 'Art', whenToUse: '新的召回描述' }) as InstalledGhost;
    changedRecallArt.publishingSource = { kind: 'public-market', pluginId: 'art' };
    listMock.mockReturnValue([changedRecallArt, localOther]);
    const recallChangedServer = createCindyGhostsMcpServer(
      getCindyGhostsMcpDeps({ ...provenCtx, vendorOptions: {} }),
    ) as unknown as {
      _registeredTools: Record<string, { description?: string } | undefined>;
    };
    expect(recallChangedServer._registeredTools.ghost_list?.description).toContain('<ghost-roster>');

    listMock.mockReturnValue([publicArt, localOther]);
    const emptyTagServer = createCindyGhostsMcpServer(
      getCindyGhostsMcpDeps({ ...provenCtx, vendorOptions: {}, systemGhostRosterPrompt: '<ghost-roster></ghost-roster>' }),
    ) as unknown as {
      _registeredTools: Record<string, { description?: string } | undefined>;
    };
    expect(emptyTagServer._registeredTools.ghost_list?.description).toContain('<ghost-roster>');

    const makeOrgGhosts = (count: number, recallBody: string) =>
      Array.from({ length: count }, (_, idx) => {
        const num = String(idx + 1).padStart(2, '0');
        const ghost = chipGhost(`org-${num}`, ['run'], { name: `Plugin ${num}`, command: `cmd-${num}`, whenToUse: `场景 ${num}：${recallBody}` }) as InstalledGhost;
        ghost.namespace = 'acme-enterprise-corp';
        ghost.namespaceState = 'confirmed';
        ghost.approval = { state: 'approved', revision: 'rev-1' };
        return ghost;
      });

    listMock.mockReturnValue(makeOrgGhosts(50, '用于企业业务场景的完整插件召回说明：处理工单、同步客户档案、查询审批状态并回写审计日志，避免使用裸命令行绕行。'));
    const omittedSystemPrompt = appendPluginMarketDiscoveryPolicy(getGhostRosterPrompt({ workingDir: WORKDIR }));
    expect(omittedSystemPrompt).toContain('个插件未列出');
    const omittedFallbackServer = createCindyGhostsMcpServer(
      getCindyGhostsMcpDeps({ ...provenCtx, vendorOptions: {}, systemGhostRosterPrompt: omittedSystemPrompt }),
    ) as unknown as { _registeredTools: Record<string, { description?: string } | undefined> };
    expect(omittedFallbackServer._registeredTools.ghost_list?.description).toContain('<ghost-roster>');
    expect(omittedFallbackServer._registeredTools.ghost_list?.description).toContain('"id":"org-50"');

    listMock.mockReturnValue(makeOrgGhosts(22, '处理企业业务流程与数据同步任务。'.repeat(20)));
    const degradedSystemPrompt = appendPluginMarketDiscoveryPolicy(getGhostRosterPrompt({ workingDir: WORKDIR }));
    expect(degradedSystemPrompt).not.toContain('个插件未列出');
    const degradedFallbackServer = createCindyGhostsMcpServer(
      getCindyGhostsMcpDeps({ ...provenCtx, vendorOptions: {}, systemGhostRosterPrompt: degradedSystemPrompt }),
    ) as unknown as { _registeredTools: Record<string, { description?: string } | undefined> };
    expect(degradedFallbackServer._registeredTools.ghost_list?.description).toContain('<ghost-roster>');
    expect(degradedFallbackServer._registeredTools.ghost_list?.description).toContain('"id":"org-15"');
  });

  it('ghost_list 召回线索优先 whenToUse，缺省回落 description', async () => {
    listMock.mockReturnValue([
      chipGhost('when', ['tool'], {
        name: 'When',
        description: '给人的介绍',
        whenToUse: '给模型的召回场景',
      }),
      chipGhost('fallback', ['tool'], {
        name: 'Fallback',
        description: '缺少 whenToUse 时的回落介绍',
      }),
    ]);

    const ghosts = await makeDeps().listAwakeGhosts();

    expect(ghosts.map(({ id, recall }) => ({ id, recall }))).toEqual([
      { id: 'when', recall: '给模型的召回场景' },
      { id: 'fallback', recall: '缺少 whenToUse 时的回落介绍' },
    ]);
  });

  it('ghost_info 命中时返回完整单条详情', async () => {
    listMock.mockReturnValue([
      chipGhost('art', ['tool'], {
        command: '画图',
        description: '给人的介绍',
        whenToUse: '需要画图或改图时使用',
        tools: [
          {
            name: 'run',
            description: '生成图片',
            parameters: { type: 'object' },
          },
        ],
      }),
    ]);

    await expect(makeDeps().getAwakeGhost('art')).resolves.toMatchObject({
      ok: true,
      ghost: {
        id: 'art',
        name: 'Ghost art',
        command: '画图',
        recall: '需要画图或改图时使用',
        setup: { state: 'ready' },
        tools: [
          {
            name: 'run',
            description: '生成图片',
            parameters: { type: 'object' },
          },
        ],
      },
    });
  });

  it('ghost_list/info 只投影 manual 轻量索引，ghost_manual 根索引不启动插件运行时', async () => {
    listMock.mockReturnValue([
      chipGhost('art', ['tool'], {
        manual: {
          items: [{ dir: 'private/docs', name: 'image-workflow', description: '完整画图工作流' }],
        },
      }),
    ]);
    const deps = makeDeps();
    await expect(deps.listAwakeGhosts()).resolves.toMatchObject([
      {
        id: 'art',
        manual: [{ name: 'image-workflow', description: '完整画图工作流' }],
      },
    ]);
    await expect(deps.getAwakeGhost('art')).resolves.toMatchObject({
      ok: true,
      ghost: { manual: [{ name: 'image-workflow', description: '完整画图工作流' }] },
    });
    await expect(deps.readGhostManual({ ghostId: 'art' })).resolves.toEqual({
      ok: true,
      manual: [{ name: 'image-workflow', description: '完整画图工作流' }],
      content: '',
    });
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(JSON.stringify(await deps.listAwakeGhosts())).not.toContain('private/docs');
  });

  it('ghost_info 对不存在目标优先返回 GHOST_NOT_FOUND', async () => {
    setGhostDisabledForWorkdir(WORKDIR, 'missing', true);
    activeSessionAvailableMock.mockReturnValue(false);

    await expect(makeDeps().getAwakeGhost('missing')).resolves.toEqual({
      ok: false,
      errorCode: 'GHOST_NOT_FOUND',
      message: expect.stringContaining('Plugins settings link for the task computer'),
    });
  });

  it.each([
    ['cindy-helper', 'cindy_helper'],
    ['cindy_helper', 'cindy_helper'],
    ['cindy-scheduler', 'cindy_scheduler'],
    ['cindy_scheduler', 'cindy_scheduler'],
    ['cindy', 'cindy_helper'],
  ])('ghost_info 对内置 MCP 名 %s 返回精准纠偏而非市场搜索', async (requestedId, expectedServer) => {
    const result = await makeDeps().getAwakeGhost(requestedId);
    expect(result).toEqual({
      ok: false,
      errorCode: 'GHOST_NOT_FOUND',
      message: expect.stringContaining(expectedServer),
    });
    if (!result.ok) {
      expect(result.message).toContain('not an installed plugin');
      expect(result.message).not.toContain('Plugins settings link for the task computer');
    }
  });

  it('ghost_info 不把 Object.prototype 属性名误判为内置 MCP 提示', async () => {
    const result = await makeDeps().getAwakeGhost('constructor');
    expect(result).toEqual({
      ok: false,
      errorCode: 'GHOST_NOT_FOUND',
      message: expect.stringContaining('Plugins settings link for the task computer'),
    });
    if (!result.ok) {
      expect(result.message).not.toContain('function Object');
    }
  });

  it('ghost_info 对未启用目标返回 GHOST_ASLEEP', async () => {
    listMock.mockReturnValue([
      { ...(chipGhost('sleeping') as Record<string, unknown>), enabled: false },
    ]);

    await expect(makeDeps().getAwakeGhost('sleeping')).resolves.toEqual({
      ok: false,
      errorCode: 'GHOST_ASLEEP',
      message: t('newChat.pluginSetup.targetDisabled'),
    });
  });

  it('ghost_info 对账号不可用目标返回未登录口径的 GHOST_NOT_FOUND', async () => {
    listMock.mockReturnValue([chipGhost('account')]);
    activeSessionAvailableMock.mockReturnValue(false);
    setGhostDisabledForWorkdir(WORKDIR, 'account', true);

    await expect(makeDeps().getAwakeGhost('account')).resolves.toEqual({
      ok: false,
      errorCode: 'GHOST_NOT_FOUND',
      message: '该插件需要 Cindy 账号，未登录状态不可用；不要重试，改用本地可用方式。',
    });
  });

  it('ghost_info 对目录停用目标优先于未启用返回 GHOST_DISABLED_IN_WORKDIR', async () => {
    listMock.mockReturnValue([
      { ...(chipGhost('sleeping') as Record<string, unknown>), enabled: false },
    ]);
    setGhostDisabledForWorkdir(WORKDIR, 'sleeping', true);

    await expect(makeDeps().getAwakeGhost('sleeping')).resolves.toMatchObject({
      ok: false,
      errorCode: 'GHOST_DISABLED_IN_WORKDIR',
    });
  });

  it('ghost_info 对无工具的纯面板插件返回写实提示', async () => {
    listMock.mockReturnValue([chipGhost('panel', ['panel'], { tools: [] })]);

    await expect(makeDeps().getAwakeGhost('panel')).resolves.toEqual({
      ok: false,
      errorCode: 'GHOST_NOT_FOUND',
      message: '该插件未声明可供调用的工具或可供读取的手册;不要重试,改用其它方式完成。',
    });
  });

  it('单插件 setup assessment 失败只省略该 setup，不拖垮查询', async () => {
    setupAssessmentMock.mockImplementation((ghostId) => {
      if (ghostId === 'art') throw new SyntaxError('malformed setup storage');
      return { state: 'ready', revision: 0, groups: [] };
    });

    const deps = makeDeps();
    const ghosts = await deps.listAwakeGhosts();
    const info = await deps.getAwakeGhost('art');

    expect(ghosts.map((ghost) => ghost.id)).toEqual(['art', 'other']);
    expect(ghosts[0]?.setup).toBeUndefined();
    expect(ghosts[1]?.setup).toEqual({ state: 'ready', revision: 0, groups: [] });
    expect(info).toMatchObject({ ok: true, ghost: { id: 'art' } });
    expect(info.ok && info.ghost.setup).toBeUndefined();
    expect(logWarnMock).toHaveBeenCalledTimes(2);
    expect(logWarnMock).toHaveBeenCalledWith('ghost setup assessment omitted from discovery', {
      ghostId: 'art',
      errorType: 'SyntaxError',
    });
    expect(JSON.stringify({ ghosts, info })).not.toContain('malformed setup storage');
  });
});

describe('exact-instance readback availability', () => {
  it('requires the installed instance, model-visible tool, workspace permission, and ready setup', () => {
    const ghost = manualOnlyGhost();
    ghost.manifest.tools = [{ name: 'read_original', description: 'Read archived output', parameters: { type: 'object', properties: {} } }];
    listMock.mockReturnValue([ghost]);
    const instance = installedGhostStoragePart(ghost);
    expect(isAgentPluginToolAvailableByInstance(instance, 'read_original', WORKDIR)).toBe(true);
    expect(isAgentPluginToolAvailableByInstance('wrong-instance', 'read_original', WORKDIR)).toBe(false);
    expect(isAgentPluginToolAvailableByInstance(instance, 'other_tool', WORKDIR)).toBe(false);
    setGhostDisabledForWorkdir(WORKDIR, instance, true);
    expect(isAgentPluginToolAvailableByInstance(instance, 'read_original', WORKDIR)).toBe(false);
    setGhostDisabledForWorkdir(WORKDIR, instance, false);
    setupAssessmentMock.mockReturnValue({ state: 'required', revision: 0, groups: [] });
    expect(isAgentPluginToolAvailableByInstance(instance, 'read_original', WORKDIR)).toBe(false);
  });
});

describe('Retired plugin discovery', () => {
  it.each(['claude-code', 'codex', 'pi'] as const)('%s hides retired plugins and rejects stale calls without spawning', async (agentKind) => {
    const ghost = manualOnlyGhost();
    ghost.enabled = false;
    ghost.retirement = { id: 'embedded-ios-simulator', eligible: true, unread: true };
    listMock.mockReturnValue([ghost]);
    const deps = makeDeps(agentKind);
    expect(deps.getRosterItems?.()).toEqual([]);
    expect(getGhostRosterPrompt({ workingDir: WORKDIR })).toBe('');
    await expect(deps.listAwakeGhosts()).resolves.toEqual([]);
    await expect(deps.getAwakeGhost(ghost.manifest.id)).resolves.toMatchObject({ ok: false, errorCode: 'GHOST_RETIRED' });
    await expect(deps.readGhostManual({ ghostId: ghost.manifest.id })).resolves.toMatchObject({ ok: false, errorCode: 'GHOST_RETIRED' });
    await expect(deps.callGhostTool({ ghostId: ghost.manifest.id, tool: 'run', args: {} })).resolves.toMatchObject({ ok: false, errorCode: 'GHOST_RETIRED' });
    expect(ensureReadyMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });
});

describe('Manual-only Ghost discovery and read gates', () => {
  it.each(['claude-code', 'codex', 'pi'] as const)(
    '%s discovers Manual-only plugins through both rosters, list and info',
    async (agentKind) => {
      const ghost = { ...manualOnlyGhost(), namespace: null };
      listMock.mockReturnValue([ghost, chipGhost('art')]);
      const deps = makeDeps(agentKind);
      const roster = deps.getRosterItems?.() ?? [];
      expect(roster.map(({ id }) => id)).toEqual(['workflow-guide', 'art']);
      const { instanceKey, ...rosterItem } = roster[0];
      expect(instanceKey).toBe('workflow-guide');
      expect(rosterItem).toEqual({
        id: 'workflow-guide', namespace: null, name: 'Workflow Guide', recall: ghost.manifest.whenToUse,
      });
      const ghosts = await deps.listAwakeGhosts();
      expect(ghosts).toHaveLength(2);
      expect(ghosts[0]).toEqual({
        ...rosterItem,
        namespace: null,
        tools: [],
        manual: [{ name: 'workflow-guide', description: 'Build workflow' }],
        setup: { state: 'ready', revision: 0, groups: [] },
      });
      const unregister = registerPendingUpdateReader((id, approval) =>
        id === 'workflow-guide' && approval === 'approved:00000000-0000-4000-8000-000000000001'
          ? { update: { pluginId: 'private-id', releaseId: 'private-release', version: '1.1.0' }, busy: true } : undefined);
      try {
        await expect(deps.getAwakeGhost('workflow-guide')).resolves.toEqual({
          ok: true, ghost: { ...ghosts[0], version: '1.0.0', pendingUpdate: { version: '1.1.0', reason: 'plugin-busy' } },
        });
      } finally {
        unregister();
      }
      await expect(deps.getAwakeGhost('workflow-guide')).resolves.toEqual({ ok: true, ghost: { ...ghosts[0], version: '1.0.0' } });
      const prompt = getGhostRosterPrompt({ workingDir: WORKDIR });
      const server = createCindyGhostsMcpServer(deps) as unknown as {
        _registeredTools: Record<string, { description?: string }>;
      };
      const promptItems = prompt.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
      expect(promptItems).toContainEqual({ ...rosterItem, command: '' });
      expect(server._registeredTools.ghost_list.description).toContain(prompt);
      expect(getGhostRosterPrompt({ workingDir: WORKDIR })).toBe(prompt);
      expect(prompt).not.toContain('Build workflow');
      expect(JSON.stringify(ghosts)).not.toContain('docs/workflow');
      expect(dispatchMock).not.toHaveBeenCalled();
    },
  );

  it.each([{ tools: undefined }, { tools: [] }])('reads the root, entry and deep Markdown with %j without runtime dispatch', async ({ tools }) => {
    const ghost = manualOnlyGhost();
    if (tools !== undefined) ghost.manifest.tools = tools;
    const unitDir = path.join(ghost.dir, 'docs', 'workflow');
    await fs.promises.mkdir(path.join(unitDir, 'references'), { recursive: true });
    await fs.promises.writeFile(path.join(unitDir, 'MANUAL.md'), '# Build workflow');
    await fs.promises.writeFile(path.join(unitDir, 'references', 'build.md'), '# Build guide');
    listMock.mockReturnValue([ghost]);
    const deps = makeDeps();
    await expect(deps.readGhostManual({ ghostId: 'workflow-guide' })).resolves.toEqual({
      ok: true, manual: [{ name: 'workflow-guide', description: 'Build workflow' }], content: '',
    });
    for (const [manualPath, content] of [
      ['workflow-guide', '# Build workflow'],
      ['workflow-guide/references/build.md', '# Build guide'],
    ]) {
      await expect(deps.readGhostManual({ ghostId: 'workflow-guide', path: manualPath })).resolves.toEqual({
        ok: true, manual: [], content,
      });
    }
    expect(ensureReadyMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(confirmRequestMock).not.toHaveBeenCalled();
  });

  it.each([
    { tools: undefined, manual: undefined },
    { tools: [], manual: { items: [] } },
  ])('keeps plugins without tools or manual items hidden: %j', async (surface) => {
    const ghost = manualOnlyGhost();
    Object.assign(ghost.manifest, surface);
    listMock.mockReturnValue([ghost]);
    const deps = makeDeps();
    expect(deps.getRosterItems?.()).toEqual([]);
    expect(getGhostRosterPrompt({ workingDir: WORKDIR })).toBe('');
    await expect(deps.listAwakeGhosts()).resolves.toEqual([]);
    await expect(deps.getAwakeGhost('workflow-guide')).resolves.toMatchObject({
      ok: false, errorCode: 'GHOST_NOT_FOUND',
    });
    await expect(deps.readGhostManual({ ghostId: 'workflow-guide' })).resolves.toMatchObject({
      ok: false, errorCode: 'GHOST_NOT_FOUND', manual: [], content: '',
    });
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('searches only approved and visible manuals, including deep files, without runtime or consent', async () => {
    const ghost = manualOnlyGhost();
    const copy = (id: string): InstalledGhost => ({ ...ghost, manifest: { ...ghost.manifest, id } });
    const hidden = copy('page-hidden');
    hidden.manifest.browserExtension = {
      protocol: 'cindy-browser-extension/3', extensionIds: ['a'.repeat(32)], pageControl: true,
      pageControlReplaces: { tools: [], manual: ['workflow-guide'] },
    };
    const denied = copy('unapproved');
    denied.approval = { state: 'legacy-unapproved' };
    const dir = path.join(ghost.dir, 'docs', 'workflow');
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(path.join(dir, 'MANUAL.md'), '# Overview\nDeploy');
    await fs.promises.writeFile(path.join(dir, 'details.md'), '# Limits\nDeploy quota\nNever exceed two.');
    listMock.mockReturnValue([ghost, copy('second'), { ...copy('asleep'), enabled: false }, denied, hidden, copy('disabled'), copy('signed-out')]);
    setGhostDisabledForWorkdir(WORKDIR, 'disabled', true);
    activeSessionAvailableMock.mockImplementation(id => id !== 'signed-out');
    setPageControlGhostProvider(() => installedGhostStoragePart(hidden));
    try {
      const deps = makeDeps();
      const query = '（DEPLOY）、“quota”？';
      const result = await deps.readGhostManual({ query });
      expect(result.hits?.map(hit => hit.ghost_id)).toEqual(['workflow-guide', 'second', 'workflow-guide', 'second']);
      expect(result.hits?.[0]).toMatchObject({ path: 'workflow-guide/details.md', section: 'Limits', line: 2, snippet: expect.stringContaining('Never exceed two.') });
      for (const ghostId of ['disabled', 'unapproved', 'asleep', 'signed-out', 'page-hidden']) {
        expect(await deps.readGhostManual({ ghostId, query })).toEqual(await deps.readGhostManual({ ghostId: 'absent', query }));
        expect(JSON.stringify(result)).not.toContain(ghostId);
      }
      hidden.manifest.manual = { items: [...ghost.manifest.manual!.items, { name: 'visible', dir: 'other', description: 'Visible' }] };
      const hiddenPath = { query, path: 'workflow-guide/details.md' };
      await expect(deps.readGhostManual({ ghostId: 'page-hidden', ...hiddenPath })).resolves.toEqual(
        await deps.readGhostManual({ ghostId: 'absent', ...hiddenPath }),
      );
      expect(confirmRequestMock).not.toHaveBeenCalled();
      expect(ensureReadyMock).not.toHaveBeenCalled();
    } finally {
      setPageControlGhostProvider(() => null);
    }
  });

  it.each([
    ['expansion', 'ﬃ'.repeat(110)],
    ['contraction', '\u1100\u1161'.repeat(800)],
  ])('keeps the matched context in manual snippets after NFKC %s', async (_kind, prefix) => {
    const ghost = manualOnlyGhost();
    listMock.mockReturnValue([ghost]);
    const dir = path.join(ghost.dir, 'docs', 'workflow');
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(path.join(dir, 'MANUAL.md'), prefix + ' quota per project');
    const result = await makeDeps().readGhostManual({ ghostId: 'workflow-guide', path: 'workflow-guide', query: 'quota' });
    expect(result.hits?.[0]?.snippet).toContain(' quota per project');
  });

  it('recovers a missed section via the full outline and reconstructs a paged section with nested clauses', async () => {
    const ghost = manualOnlyGhost();
    listMock.mockReturnValue([ghost]);
    const dir = path.join(ghost.dir, 'docs', 'workflow');
    await fs.promises.mkdir(dir, { recursive: true });
    const section = '## 2. Quota\nOne\n### Exception\nTwo\n';
    await fs.promises.writeFile(path.join(dir, 'MANUAL.md'), '# Intro\n' + section + '## End\nThree');
    const deps = makeDeps();
    const request = { ghostId: 'workflow-guide', path: 'workflow-guide' };
    const outline = await deps.readGhostManual({ ...request, toc: true });
    expect(outline.toc?.map(entry => entry.section)).toEqual(['Intro', '2. Quota', 'Exception', 'End']);
    expect(await deps.readGhostManual({ ...request, section: 'absent' })).toMatchObject({ ok: true, toc: outline.toc, content: '', message: expect.any(String) });
    const first = await deps.readGhostManual({ ...request, section: ' ## 8. QUOTA ', limit: 9 });
    expect(first).toMatchObject({ truncated: true, totalChars: section.length, remainingChars: section.length - 9, nextOffset: 9 });
    const rest = await deps.readGhostManual({ ...request, section: 'quot', offset: first.nextOffset });
    expect(first.content + rest.content).toBe(section);
    expect(rest.truncated).toBe(false);
  });

  it('lists and reads emphasized Setext headings without promoting block markers (#15697, unit)', async () => {
    const ghost = manualOnlyGhost();
    listMock.mockReturnValue([ghost]);
    const dir = path.join(ghost.dir, 'docs', 'workflow');
    await fs.promises.mkdir(dir, { recursive: true });
    const limits = '**Limits**\n---\nTwo per day.\n\n';
    const notes = '*Notes*\n===\nKeep receipts.';
    const blocks = ['- item', '* item', '+ item', '*', '>', '***', '---', '___', '* * *'];
    const preface = blocks.map(block => block + '\n---\n\n').join('');
    await fs.promises.writeFile(path.join(dir, 'MANUAL.md'), preface + limits + notes);
    const deps = makeDeps();
    const request = { ghostId: 'workflow-guide', path: 'workflow-guide' };
    const { toc } = await deps.readGhostManual({ ...request, toc: true });
    expect(toc?.map(({ section, depth }) => [section, depth])).toEqual([['**Limits**', 2], ['*Notes*', 1]]);
    for (const [section, content] of [['**Limits**', limits], ['*Notes*', notes]] as const) {
      expect(await deps.readGhostManual({ ...request, section })).toMatchObject({ ok: true, content });
    }
  });

  it('uses original heading positions across reference definitions and fenced duplicates', async () => {
    const ghost = manualOnlyGhost();
    listMock.mockReturnValue([ghost]);
    const dir = path.join(ghost.dir, 'docs', 'workflow');
    await fs.promises.mkdir(dir, { recursive: true });
    const preface = ['[ref]: /first', '[ref]: /ignored', '[other]: /other', '~~~', 'Quota', '=====', '~~~', ''];
    const quota = ['Quota', '=====', '', '[ref]: /inside', '', 'Last clause.', ''];
    const end = ['# End', '', '[ref]: /after', ''];
    const source = [...preface, ...quota, ...end].join('\r\n');
    await fs.promises.writeFile(path.join(dir, 'MANUAL.md'), source);
    const deps = makeDeps();
    const request = { ghostId: 'workflow-guide', path: 'workflow-guide' };
    await expect(deps.readGhostManual({ ...request, toc: true })).resolves.toMatchObject({ toc: [
      { section: 'Quota', depth: 1, line: 9 }, { section: 'End', depth: 1, line: 16 },
    ] });
    await expect(deps.readGhostManual({ ...request, section: ':9' })).resolves.toMatchObject({
      content: quota.join('\r\n') + '\r\n', truncated: false,
    });
    await expect(deps.readGhostManual({ ...request, section: 'End' })).resolves.toMatchObject({ content: end.join('\r\n') });
    await expect(deps.readGhostManual({ ...request, query: 'clause' })).resolves.toMatchObject({ hits: [{ section: 'Quota', line: 14 }] });
  });

  it('ignores headings inside list and blockquote fenced code', async () => {
    const ghost = manualOnlyGhost();
    listMock.mockReturnValue([ghost]);
    const dir = path.join(ghost.dir, 'docs', 'workflow');
    await fs.promises.mkdir(dir, { recursive: true });
    const tick = '```';
    await fs.promises.writeFile(path.join(dir, 'MANUAL.md'), [
      '## Parent',
      '- ~~~markdown',
      '  ## Example',
      '  ~~~',
      'Real clause',
      '> ' + tick + 'md',
      '> # Fake',
      '> ' + tick,
      '**Limits**',
      '---',
      'Limit clause.',
    ].join('\r\n'));
    const deps = makeDeps();
    const request = { ghostId: 'workflow-guide', path: 'workflow-guide' };
    const outline = await deps.readGhostManual({ ...request, toc: true });
    expect(outline.toc).toEqual([{ section: 'Parent', line: 1, depth: 2 }, { section: '**Limits**', line: 9, depth: 2 }]);
    await expect(deps.readGhostManual({ ...request, section: ':9' })).resolves.toMatchObject({ content: '**Limits**\r\n---\r\nLimit clause.' });
    await expect(deps.readGhostManual({ ...request, query: 'Real clause' })).resolves.toMatchObject({
      hits: [expect.objectContaining({ section: 'Parent', line: 5 }), expect.anything()],
    });
    await expect(deps.readGhostManual({ ...request, section: 'Parent' })).resolves.toMatchObject({
      content: expect.stringContaining('Real clause'),
      truncated: false,
    });
  });

  it('requires a manual declaration even when plugin tools exist', async () => {
    await expect(makeDeps().readGhostManual({ ghostId: 'art' })).resolves.toMatchObject({
      ok: false, errorCode: 'GHOST_NOT_FOUND', manual: [], content: '',
      message: expect.stringContaining('手册'),
    });
  });

  it.each([
    { exists: false, available: false, disabled: true, enabled: false, errorCode: 'GHOST_NOT_FOUND' },
    { exists: true, available: false, disabled: true, enabled: false, errorCode: 'GHOST_NOT_FOUND' },
    { exists: true, available: true, disabled: true, enabled: false, errorCode: 'GHOST_DISABLED_IN_WORKDIR' },
    { exists: true, available: true, disabled: true, enabled: true, errorCode: 'GHOST_DISABLED_IN_WORKDIR' },
    { exists: true, available: true, disabled: false, enabled: false, errorCode: 'GHOST_ASLEEP' },
  ])('rechecks live visibility after discovery in the existing order: %j', async (state) => {
    const ghost = manualOnlyGhost();
    listMock.mockReturnValue([ghost]);
    const deps = makeDeps();
    await expect(deps.getAwakeGhost('workflow-guide')).resolves.toMatchObject({ ok: true });
    ghost.enabled = state.enabled;
    listMock.mockReturnValue(state.exists ? [ghost] : []);
    activeSessionAvailableMock.mockReturnValue(state.available);
    setGhostDisabledForWorkdir(WORKDIR, 'workflow-guide', state.disabled);
    expect(deps.getRosterItems?.()).toEqual([]);
    expect(getGhostRosterPrompt({ workingDir: WORKDIR })).toBe('');
    await expect(deps.listAwakeGhosts()).resolves.toEqual([]);
    await expect(deps.getAwakeGhost('workflow-guide')).resolves.toMatchObject({
      ok: false, errorCode: state.errorCode,
    });
    for (const manualPath of [undefined, 'workflow-guide']) {
      await expect(deps.readGhostManual({ ghostId: 'workflow-guide', path: manualPath })).resolves.toMatchObject({
        ok: false, errorCode: state.errorCode, manual: [], content: '',
      });
    }
    await expect(deps.callGhostTool({ ghostId: 'workflow-guide', tool: 'check_environment', args: {} })).resolves.toMatchObject({
      ok: false, errorCode: state.errorCode,
    });
    expect(ensureReadyMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('keeps the Manual-only roster and search empty without a resolved workdir', async () => {
    listMock.mockReturnValue([manualOnlyGhost()]);
    expect(getCindyGhostsMcpDeps().getRosterItems?.()).toEqual([]);
    expect(getGhostRosterPrompt({})).toBe('');
    expect(await getCindyGhostsMcpDeps().readGhostManual({ query: 'workflow' })).toMatchObject({ hits: [], manual: [], content: '' });
  });

  it.each(['run', 'list_tools', 'check_environment'])('does not grant the Manual-only plugin tool %s or start setup/handoffs', async (tool) => {
    listMock.mockReturnValue([manualOnlyGhost()]);
    await expect(makeDeps().callGhostTool({
      ghostId: 'workflow-guide', tool, args: {},
      attachments: [path.join(outsideDir, 'input.png')], dir: outsideDir, saveDir: outsideDir,
    })).resolves.toMatchObject({ ok: false, errorCode: 'TOOL_NOT_FOUND' });
    expect(ensureReadyMock).not.toHaveBeenCalled();
    expect(grantAttachmentsMock).not.toHaveBeenCalled();
    expect(dirDepositMock).not.toHaveBeenCalled();
    expect(saveDepositMock).not.toHaveBeenCalled();
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });
});

describe('ghost_call 兜底拒绝', () => {
  it('pins the startup tool to its enabled installation and revokes it before dispatch', async () => {
    const ghost: InstalledGhost = {
      ...chipGhost('library', ['tool'], { tools: [
        ...['recent', 'genres', 'authors'].map(name => ({
          name, description: 'Query with a referenced schema', exposure: 'startup',
          parameters: { type: 'object', $ref: '#/$defs/query' },
        })),
        { name: 'find', description: 'Find books', exposure: 'startup' },
        { name: 'list', description: 'List books' },
      ] }) as InstalledGhost,
      dir: path.join(tmpUserData, 'library'),
      approval: { state: 'approved', revision: 'first-revision' },
    };
    listMock.mockReturnValue([ghost]);
    const ctx: LiziMcpSessionContext = {
      agentKind: 'claude-code', sessionId: 's1', sessionInstanceId: 's1-instance', workingDir: WORKDIR,
      vendorOptions: { [STARTUP_GHOST_TOOLS_OWNER_KEY]: 'cloud:member-1:7' },
    };
    const live = vi.fn(() => true);
    const deps = getCindyGhostsMcpDeps(ctx, { isStartupToolSessionCurrent: live });
    expect(deps.startupTools?.map(tool => tool.tool)).toEqual(['find']);
    expect(dispatchMock).not.toHaveBeenCalled();
    const { name: startupToolName, ghostId, namespace, tool } = deps.startupTools![0];
    const request = { ghostId, namespace, tool, args: { query: 'atlas' }, startupToolName };
    await expect(deps.callGhostTool(request)).resolves.toMatchObject({ ok: true });
    expect(dispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      ghostId: installedGhostStoragePart(ghost), tool: 'find', args: { query: 'atlas' },
    }));
    expect(cardRegisterMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ startupToolName }));
    expect(live).toHaveBeenCalledWith('s1', 's1-instance', WORKDIR);
    dispatchMock.mockClear();
    for (const installed of [
      [{ ...ghost, approval: { state: 'approved', revision: 'second-revision' } }],
      [{ ...ghost, enabled: false }], [],
    ]) {
      listMock.mockReturnValue(installed);
      await expect(deps.callGhostTool(request)).resolves.toMatchObject({ ok: false });
    }
    expect(deps.startupTools?.map(tool => tool.name)).toEqual([startupToolName]);
    const reopened = getCindyGhostsMcpDeps({ ...ctx }, { isStartupToolSessionCurrent: live });
    expect(reopened.startupTools?.map(tool => tool.name)).toEqual([startupToolName]);
    const nextTask = getCindyGhostsMcpDeps({ ...ctx, sessionId: 's2', sessionInstanceId: 's2-instance',
      vendorOptions: { ...ctx.vendorOptions } }, { isStartupToolSessionCurrent: live });
    expect(nextTask.startupTools).toBeUndefined();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('不存在优先于未登录与残留目录偏好返回 GHOST_NOT_FOUND', async () => {
    listMock.mockReturnValue([]);
    activeSessionAvailableMock.mockReturnValue(false);
    setGhostDisabledForWorkdir(WORKDIR, 'missing', true);

    await expect(
      makeDeps().callGhostTool({ ghostId: 'missing', tool: 'run', args: {} }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'GHOST_NOT_FOUND',
      message: expect.stringContaining('Plugins settings link for the task computer'),
    });
    expect(ensureReadyMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('未登录优先于目录停用与未启用返回 GHOST_NOT_FOUND', async () => {
    listMock.mockReturnValue([
      { ...(chipGhost('account') as Record<string, unknown>), enabled: false },
    ]);
    activeSessionAvailableMock.mockReturnValue(false);
    setGhostDisabledForWorkdir(WORKDIR, 'account', true);

    await expect(
      makeDeps().callGhostTool({ ghostId: 'account', tool: 'run', args: {} }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'GHOST_NOT_FOUND',
      message: '该插件需要 Cindy 账号，未登录状态不可用；不要重试，改用本地可用方式。',
    });
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('目录停用优先于未启用返回 GHOST_DISABLED_IN_WORKDIR', async () => {
    listMock.mockReturnValue([
      { ...(chipGhost('sleeping') as Record<string, unknown>), enabled: false },
    ]);
    setGhostDisabledForWorkdir(WORKDIR, 'sleeping', true);

    const result = await makeDeps().callGhostTool({
      ghostId: 'sleeping',
      tool: 'run',
      args: {},
    });
    expect(result).toMatchObject({
      ok: false,
      errorCode: 'GHOST_DISABLED_IN_WORKDIR',
      message: t('newChat.pluginSetup.targetDisabledInWorkdir'),
    });
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('仅未启用时返回 GHOST_ASLEEP 与侧边栏启用引导', async () => {
    listMock.mockReturnValue([
      { ...(chipGhost('sleeping') as Record<string, unknown>), enabled: false },
    ]);

    const result = await makeDeps().callGhostTool({
      ghostId: 'sleeping',
      tool: 'run',
      args: {},
    });
    expect(result).toEqual({
      ok: false,
      errorCode: 'GHOST_ASLEEP',
      message: t('newChat.pluginSetup.targetDisabled'),
    });
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('禁用 → GHOST_DISABLED_IN_WORKDIR,派发器零触碰', async () => {
    setGhostDisabledForWorkdir(WORKDIR, 'art', true);
    const deps = makeDeps();
    const r = await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {} });
    expect(r).toMatchObject({ ok: false, errorCode: 'GHOST_DISABLED_IN_WORKDIR' });
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('Bot uses an installed plugin through the existing call and workdir authorization', async () => {
    const deps = makeDeps('claude-code', 'bot-session', 'bot-instance', {
      __cindyAllowedBuiltinPluginIds: ['memory', 'xdt_helper'],
    });
    await expect(deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {} })).resolves.toMatchObject({ ok: true, result: 'done' });
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    setGhostDisabledForWorkdir(WORKDIR, 'art', true);
    await expect(deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {} })).resolves.toMatchObject({ ok: false, errorCode: 'GHOST_DISABLED_IN_WORKDIR' });
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });

  it('未禁用的意识照常派发;别的目录的禁用不误伤', async () => {
    setGhostDisabledForWorkdir('/proj/beta', 'art', true);
    const deps = makeDeps();
    const r = await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {} });
    expect(r).toMatchObject({ ok: true, result: 'done' });
    expect(r).not.toHaveProperty('setup');
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });

  it('ready + scope stale 时成功 envelope 附非阻塞 reauthSuggest', async () => {
    const assessment = {
      state: 'ready' as const,
      revision: 3,
      groups: [],
      reauthSuggest: {
        ghostId: 'art',
        secretKey: 'account',
        missingScopes: ['scope.new'],
        missingScopeCount: 1,
        requirement: {
          ref: 'secret:account',
          kind: 'oauth' as const,
          label: 'Account',
          action: {
            id: 'oauth_connect:secret:account',
            kind: 'oauth_connect' as const,
          },
        },
      },
    };
    setupAssessmentMock.mockReturnValue(assessment);

    const result = await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {} });

    expect(result).toMatchObject({
      ok: true,
      result: 'done',
      setup: { state: 'ready', reauthSuggest: { secretKey: 'account' } },
    });
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });

  it('清单 assessment 隔离不放宽 ghost_call 的 strict setup gate', async () => {
    ensureReadyMock.mockResolvedValueOnce({
      ok: false,
      errorCode: 'INTERNAL',
      message: '插件配置状态读取失败',
    });

    const result = await makeDeps().callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
    });

    expect(result).toMatchObject({
      ok: false,
      errorCode: 'INTERNAL',
      message: '插件配置状态读取失败',
    });
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('grant_only 在任何附件授权副作用前完成 setup gate，且忽略 tool', async () => {
    ensureReadyMock.mockResolvedValueOnce({
      ok: false,
      errorCode: 'SETUP_REQUIRED',
      message: '插件尚未完成设置',
      setup: {
        state: 'required',
        revision: 1,
        groups: [],
      },
    });

    const result = await makeDeps().callGhostTool({
      ghostId: 'art',
      tool: 'not-a-real-tool',
      args: {},
      attachments: ['/tmp/unconfigured.png'],
      grantOnly: true,
    });

    expect(result).toMatchObject({ ok: false, errorCode: 'SETUP_REQUIRED' });
    expect(ensureReadyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's1',
        ghostId: 'art',
        workingDir: WORKDIR,
      }),
    );
    expect(ensureReadyMock.mock.calls[0]?.[0]).not.toHaveProperty('tool');
    expect(grantAttachmentsMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('grant_only 在 Full Access 下自动交接，降档后恢复确认并保留 provenance', async () => {
    const file = path.join(outsideDir, 'grant-only-full-access.png');
    fs.writeFileSync(file, 'grant-only-bytes');
    let permissionMode = 'bypassPermissions';
    liveGrantStateMock.mockImplementation(() => ({ permissionMode, remoteHostId: null }));
    const deps = makeDeps('codex', 'grant-only-full-access');

    const fullAccessResult = await deps.callGhostTool({
      ghostId: 'art',
      tool: 'ignored-tool',
      args: {},
      attachments: [file],
      grantOnly: true,
    });

    expect(fullAccessResult).toMatchObject({
      ok: true,
      result: expect.objectContaining({ granted_count: 1 }),
    });
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(resolvedAttachmentOrigins).toEqual(['tool']);
    expect(ledgerRefs).toEqual([
      expect.objectContaining({
        refKind: 'ghost-tool-grant',
        refId: 'art',
        originKind: 'tool',
      }),
    ]);

    permissionMode = 'ask';
    const downgradedResult = await deps.callGhostTool({
      ghostId: 'art',
      tool: 'ignored-tool',
      args: {},
      attachments: [file],
      grantOnly: true,
    });

    expect(downgradedResult).toMatchObject({
      ok: true,
      result: expect.objectContaining({ granted_count: 1 }),
    });
    expect(confirmRequestMock).toHaveBeenCalledTimes(1);
    expect(ledgerRefs.map((ref) => [ref.refKind, ref.originKind])).toEqual([
      ['ghost-tool-grant', 'tool'],
      ['ghost-grant', 'user'],
    ]);

    await deps.callGhostTool({
      ghostId: 'art',
      tool: 'ignored-tool',
      args: {},
      attachments: [file],
      grantOnly: true,
    });

    expect(confirmRequestMock).toHaveBeenCalledTimes(1);
    expect(ledgerRefs.map((ref) => [ref.refKind, ref.originKind])).toEqual([
      ['ghost-tool-grant', 'tool'],
      ['ghost-grant', 'user'],
    ]);
  });
});

describe('session-context 宿主铸造', () => {
  it.each([undefined, 'true', false, true, 'revoked', 'v2'])('only injects shared paths for an opted-in plugin (%s)', async optIn => {
    const sessionId = '5dae147a-fd24-468d-b9ab-e38ad5169064';
    const workingDir = path.join(tmpUserData, 'device-share-workspaces', sessionId);
    fs.mkdirSync(workingDir, { recursive: true });
    fs.writeFileSync(workingDir + '.json', JSON.stringify({
      shareId: 'test', clientId: sessionId, workspaceId: 'a'.repeat(64), permissionMode: 'ask',
      projectRoot: '/repo', workingDir: '/repo/sub', platform: 'linux',
    }));
    const extension = optIn === undefined ? {} : { sharedWorkspaceContext: optIn === 'revoked' || optIn === 'v2' ? true : optIn };
    listMock.mockReturnValue([chipGhost('art', ['tool', 'session-context'], { schemaVersion: optIn === 'v2' ? 2 : 3, ...extension })]);
    sessionSnapshotMock.mockImplementationOnce(async () => {
      if (optIn === 'revoked') listMock.mockReturnValue([chipGhost('art', ['tool', 'session-context'], { schemaVersion: 3 })]);
      return { workingDir, permissionMode: 'ask', planModeEnabled: false, remoteHostId: null };
    });
    const result = await makeDeps('claude-code', sessionId).callGhostTool({
      ghostId: 'art', tool: 'run', args: { session_context: { shared_workspace: { project_root: '/forged' } } },
    });
    expect(result.ok).toBe(true);
    expect(dispatchMock.mock.calls.at(-1)?.[0].args.session_context).toStrictEqual({
      session_id: sessionId, workdir_is_local: false, workdir_is_read_only: true,
      ...(optIn === true ? { workdir: '/repo/sub', shared_workspace: { project_root: '/repo', platform: 'linux' } } : { workdir: null }),
    });
  });

  it.each([null, 'acme'])('pins namespace %s across revalidation when a twin exists', async (namespace) => {
    listMock.mockReturnValue([
      chipGhost('art', ['tool', 'session-context']),
      {
        ...(chipGhost('art', ['tool', 'session-context']) as object),
        namespace: 'acme',
        dir: path.join(tmpUserData, '_ns', 'acme', 'art'),
      },
    ]);
    sessionSnapshotMock.mockResolvedValueOnce({
      workingDir: WORKDIR,
      permissionMode: 'auto',
      planModeEnabled: true,
      remoteHostId: null,
    });

    const result = await makeDeps().callGhostTool({
      ghostId: 'art',
      namespace,
      tool: 'run',
      args: {
        session_context: {
          session_id: 'forged',
          workdir: '/tmp/forged',
          workdir_is_local: true,
          workdir_is_read_only: false,
        },
      },
    });

    expect(result).toMatchObject({ ok: true, result: 'done' });
    expect(ensureReadyMock).toHaveBeenCalledWith(
      expect.objectContaining({ ghostId: namespace === null ? 'art' : '_ns__acme__art' }),
    );
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        ghostId: namespace === null ? 'art' : '_ns__acme__art',
        agentCall: true,
        args: {
          session_context: {
            session_id: 's1',
            workdir: WORKDIR,
            workdir_is_local: true,
            workdir_is_read_only: true,
          },
        },
      }),
    );
    const dispatched = dispatchMock.mock.calls.at(0)?.at(0) as Record<string, unknown> | undefined;
    expect(dispatched).not.toHaveProperty('namespace');
  });

  it('剥除上游伪造值，并按会话权限注入可信只读状态', async () => {
    listMock.mockReturnValue([chipGhost('art', ['tool', 'session-context'])]);
    sessionSnapshotMock.mockResolvedValueOnce({
      workingDir: WORKDIR,
      permissionMode: 'auto',
      planModeEnabled: true,
      remoteHostId: null,
    });

    const deps = makeDeps();
    await deps.callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {
        session_context: {
          session_id: 'forged',
          workdir: '/tmp/forged',
          workdir_is_local: true,
          workdir_is_read_only: false,
        },
      },
    });

    expect(dispatchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        args: {
          session_context: {
            session_id: 's1',
            workdir: WORKDIR,
            workdir_is_local: true,
            workdir_is_read_only: true,
          },
        },
      }),
    );
  });
});

describe('Cindy media 本机路径揭示', () => {
  it.each(['request', 'poll'] as const)('%s returns image metadata without automatic inspection', async (action) => {
    const generated = {
      ok: true,
      status: 'completed',
      xdt_image_urls: [`cindy-media://blobs/${'a'.repeat(64)}.png`],
    };
    callCindyMediaMock.mockResolvedValueOnce(generated);
    const commit = vi.spyOn(chatAttachments, 'commitMessageMediaRefs')
      .mockResolvedValueOnce({ committed: 1, skipped: 0, failed: 0 });
    try {
      const result = await makeDeps('codex', 'generated-image').callMedia?.(
        action === 'request'
          ? { action, invocationId: 'generated', body: {} }
          : { action, invocationId: 'generated' },
      );
      expect(result).toEqual(generated);
      expect(commit).toHaveBeenCalledWith({ sessionId: 'generated-image', role: 'tool', content: generated });
    } finally {
      commit.mockRestore();
    }
  });

  it('只在用户点击允许后把已解析路径返回给 Agent', async () => {
    const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    callCindyMediaMock.mockResolvedValue({
      ok: true,
      url,
      local_path: process.execPath,
      mime_type: 'image/png',
    });

    const result = await makeDeps('codex', 'media-path').callMedia?.({
      action: 'resolve_local_path',
      url,
    });

    expect(confirmRequestMock).toHaveBeenCalledWith(
      'media-path',
      expect.objectContaining({
        ghostId: 'cindy-media',
        ghostName: 'Cindy Media',
        lane: 'reveal_path',
        items: [
          expect.objectContaining({
            absPath: process.execPath,
            mimeType: 'image/png',
          }),
        ],
      }),
    );
    expect(result).toMatchObject({ ok: true, local_path: process.execPath });
  });

  it.each((['claude-code', 'codex', 'pi'] as const).flatMap((agentKind) =>
    (['session_closed', 'session_aborted'] as const).map((reason) => ({ agentKind, reason })),
  ))('$agentKind keeps $reason distinct from user denial on media and file handoffs', async ({ agentKind, reason }) => {
    const url = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    callCindyMediaMock.mockResolvedValue({ ok: true, url, local_path: process.execPath, mime_type: 'image/png' });
    confirmRequestMock.mockResolvedValue({ confirmed: false, allowDirs: false, reason });
    const deps = makeDeps(agentKind, `cancel-${agentKind}-${reason}`);
    const media = await deps.callMedia?.({ action: 'resolve_local_path', url });
    expect(media).toMatchObject({ ok: false, errorCode: 'LOCAL_PATH_REVEAL_DENIED', message: expect.stringContaining(reason) });
    expect(media).not.toHaveProperty('local_path');
    const dir = path.join(outsideDir, `cancel-${agentKind}-${reason}`);
    fs.mkdirSync(dir, { recursive: true });
    const handoff = await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {}, dir });
    expect(handoff).toMatchObject({ ok: false, message: expect.stringContaining(reason) });
    expect(JSON.stringify([media, handoff])).toContain('并非用户手动拒绝');
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('%s preserves lifecycle invalidation across media, directory and file grants', async agentKind => {
    const url = `cindy-media://blobs/${'c'.repeat(64)}.png`;
    callCindyMediaMock.mockResolvedValue({ ok: true, url, local_path: process.execPath, mime_type: 'image/png' });
    confirmRequestMock.mockResolvedValue({ confirmed: false, allowDirs: false, reason: 'lifecycle_invalidated' });
    const deps = makeDeps(agentKind, `lifecycle-${agentKind}`);
    const dir = path.join(outsideDir, `lifecycle-${agentKind}`);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'input.png');
    fs.writeFileSync(file, 'anonymous input');
    const results = [await deps.callMedia?.({ action: 'resolve_local_path', url })];
    for (const input of [{ dir }, { saveDir: dir }, { attachments: [file] }, { attachments: [file], grantOnly: true }]) {
      results.push(await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {}, ...input }));
    }
    for (const result of results) {
      expect(result).toMatchObject({ ok: false, errorCode: 'PLUGIN_LIFECYCLE_INVALIDATED',
        message: expect.stringContaining('lifecycle_invalidated') });
      expect(result).not.toHaveProperty('local_path');
      expect(JSON.stringify(result)).not.toContain('用户拒绝了');
    }
    expect(confirmRequestMock).toHaveBeenCalledTimes(5);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('确认卡超时与用户拒绝区分开,并告诉 Agent 不要自动重试', async () => {
    const url = `cindy-media://blobs/${'c'.repeat(64)}.png`;
    callCindyMediaMock.mockResolvedValue({ ok: true, url, local_path: process.execPath, mime_type: 'image/png' });
    confirmRequestMock.mockResolvedValue({ confirmed: false, allowDirs: false, reason: 'timeout' });
    const deps = makeDeps('claude-code', 'confirm-timeout');
    const media = await deps.callMedia?.({ action: 'resolve_local_path', url });
    expect(media).toMatchObject({ ok: false, errorCode: 'LOCAL_PATH_REVEAL_TIMEOUT' });
    expect(media).not.toHaveProperty('local_path');
    const dir = path.join(outsideDir, 'confirm-timeout');
    fs.mkdirSync(dir, { recursive: true });
    const handoff = await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {}, dir });
    expect(handoff).toMatchObject({ ok: false });
    for (const result of [media, handoff]) {
      const message = String((result as { message?: unknown }).message);
      expect(message).toContain('这不是用户拒绝');
      expect(message).toContain('不要自动重试');
      expect(message).toContain('新的确认卡');
      expect(message).not.toContain('后重试');
    }
  });

  it('用户拒绝或调用缺少会话语境时不把路径放进工具结果', async () => {
    const url = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    callCindyMediaMock.mockResolvedValue({
      ok: true,
      url,
      local_path: process.execPath,
      mime_type: 'image/png',
    });
    confirmRequestMock.mockResolvedValueOnce({ confirmed: false, allowDirs: false });

    const denied = await makeDeps('claude-code', 'media-path-denied').callMedia?.({
      action: 'resolve_local_path',
      url,
    });
    expect(denied).toMatchObject({ ok: false, errorCode: 'LOCAL_PATH_REVEAL_DENIED' });
    expect(denied).not.toHaveProperty('local_path');

    const noSession = await makeDeps('claude-code', null).callMedia?.({
      action: 'resolve_local_path',
      url,
    });
    expect(noSession).toMatchObject({
      ok: false,
      errorCode: 'LOCAL_PATH_REVEAL_CONFIRM_UNAVAILABLE',
    });
    expect(noSession).not.toHaveProperty('local_path');
    expect(callCindyMediaMock).toHaveBeenCalledTimes(1);
  });

  it('rejects resolve_local_path before media lookup when session authority is stale, scopes guest turns, and blocks symlink reveal', async () => {
    const url = 'xdt-image://guest-sess/logo.svg';
    liveGrantStateMock.mockReturnValueOnce({
      permissionMode: 'ask',
      remoteHostId: null,
      isCurrent: () => false,
    });
    const stale = await makeDeps('claude-code', 'guest-sess', 'guest-inst').callMedia?.({
      action: 'resolve_local_path',
      url,
    });
    expect(stale).toMatchObject({ ok: false, errorCode: 'LOCAL_PATH_REVEAL_DENIED' });
    expect(callCindyMediaMock).not.toHaveBeenCalled();

    liveGrantStateMock.mockReturnValueOnce(null);
    const expiredInstance = await makeDeps('claude-code', 'guest-sess', 'replaced-inst').callMedia?.({
      action: 'resolve_local_path',
      url,
    });
    expect(expiredInstance).toMatchObject({ ok: false, errorCode: 'LOCAL_PATH_REVEAL_DENIED' });
    expect(callCindyMediaMock).not.toHaveBeenCalled();
    expect(confirmRequestMock).not.toHaveBeenCalled();

    const realFile = path.join(outsideDir, 'real-logo.svg');
    fs.writeFileSync(realFile, '<svg/>');
    callCindyMediaMock.mockResolvedValue({
      ok: true,
      url,
      local_path: realFile,
      mime_type: 'image/svg+xml',
    });

    const releaseGuest = beginChannelToolScope({
      sessionId: 'guest-sess',
      sessionInstanceId: 'guest-inst',
      scope: {
        channel: 'wecom',
        botId: 'bot',
        laneUserId: 'g/chat',
        chatId: 'chat',
        chatKind: 'group',
        requesterIsOwner: false,
        companion: true,
      },
    });
    try {
      await makeDeps('claude-code', 'guest-sess', 'guest-inst').callMedia?.({
        action: 'resolve_local_path',
        url,
      });
    } finally {
      releaseGuest();
    }
    expect(callCindyMediaMock).toHaveBeenLastCalledWith(
      { action: 'resolve_local_path', url },
      undefined,
      'guest-sess',
      undefined,
      undefined,
      { restrictedToSessionId: 'guest-sess' },
    );

    if (process.platform !== 'win32') {
      const linkPath = path.join(outsideDir, 'linked-logo.svg');
      fs.symlinkSync(realFile, linkPath);
      callCindyMediaMock.mockResolvedValueOnce({
        ok: true,
        url,
        local_path: linkPath,
        mime_type: 'image/svg+xml',
      });
      const symlinkResult = await makeDeps('claude-code', 'guest-sess', 'guest-inst').callMedia?.({
        action: 'resolve_local_path',
        url,
      });
      expect(symlinkResult).toMatchObject({ ok: false, errorCode: 'MEDIA_FILE_NOT_FOUND' });
      expect(symlinkResult).not.toHaveProperty('local_path');
    }
  });
});

describe('Full Access 插件文件交接', () => {
  it.each<TestAgentKind>(['claude-code', 'codex', 'pi'])(
    '%s 的 bypassPermissions 对 workdir 外 dir 自动放行',
    async (agentKind) => {
      const dir = path.join(outsideDir, `dir-${agentKind}`);
      fs.mkdirSync(dir, { recursive: true });
      liveGrantStateMock.mockReturnValue({
        permissionMode: 'bypassPermissions',
        remoteHostId: null,
      });

      const result = await makeDeps(agentKind).callGhostTool({
        ghostId: 'art',
        tool: 'run',
        args: {},
        dir,
      });

      expect(result).toMatchObject({ ok: true, result: 'done' });
      expect(liveGrantStateMock).toHaveBeenCalledWith('s1', 's1-instance');
      expect(confirmRequestMock).not.toHaveBeenCalled();
      const approvedRealPath = fs.realpathSync.native(dir);
      expect(dirDepositMock).toHaveBeenCalledWith(
        expect.objectContaining({
          ghostId: 'art',
          dirAbs: approvedRealPath,
          userGranted: true,
          expectedRealPath: approvedRealPath,
        }),
      );
      expect(logInfoMock).toHaveBeenCalledWith(
        'ghost grant: Full Access auto-approved outside-workdir handoff',
        expect.objectContaining({
          ghostId: 'art',
          lane: 'dir',
          count: 1,
          grantSource: 'full-access',
        }),
      );
    },
  );

  it('attachments 的 Full Access 自动授权不升级为人工永久授权，降档后恢复确认', async () => {
    const file = path.join(outsideDir, 'full-access.png');
    fs.writeFileSync(file, 'png-bytes');
    let permissionMode = 'bypassPermissions';
    liveGrantStateMock.mockImplementation(() => ({ permissionMode, remoteHostId: null }));
    const deps = makeDeps('claude-code', 'attachment-full');

    const result = await deps.callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      attachments: [file],
    });

    expect(result).toMatchObject({ ok: true, result: 'done' });
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(resolvedAttachmentOrigins).toEqual(['tool']);
    expect(ledgerRefs).toEqual([
      expect.objectContaining({
        refKind: 'ghost-tool-grant',
        refId: 'art',
        originKind: 'tool',
      }),
    ]);
    expect(logInfoMock).toHaveBeenCalledWith(
      'ghost grant: Full Access auto-approved outside-workdir handoff',
      expect.objectContaining({ lane: 'attachments', grantSource: 'full-access' }),
    );
    expect(logInfoMock).not.toHaveBeenCalledWith(
      'ghost grant confirm: user approved outside-workdir attachments',
      expect.anything(),
    );

    permissionMode = 'ask';
    await deps.callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      attachments: [file],
    });

    expect(confirmRequestMock).toHaveBeenCalledTimes(1);
    expect(ledgerHasRefMock).toHaveBeenCalledWith(
      expect.objectContaining({
        refKind: 'ghost-grant',
        refId: 'art',
        originKind: 'user',
      }),
    );
    expect(ledgerRefs.map((ref) => [ref.refKind, ref.originKind])).toEqual([
      ['ghost-tool-grant', 'tool'],
      ['ghost-grant', 'user'],
    ]);

    await deps.callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      attachments: [file],
    });

    expect(confirmRequestMock).toHaveBeenCalledTimes(1);
    expect(ledgerRefs.map((ref) => [ref.refKind, ref.originKind])).toEqual([
      ['ghost-tool-grant', 'tool'],
      ['ghost-grant', 'user'],
    ]);
  });

  it('同一 Full Access attachment 重复交接只保留一条工具授权引用', async () => {
    const file = path.join(outsideDir, 'full-access-repeat.png');
    fs.writeFileSync(file, 'repeat-bytes');
    liveGrantStateMock.mockReturnValue({
      permissionMode: 'bypassPermissions',
      remoteHostId: null,
    });
    const deps = makeDeps('pi', 'attachment-repeat');

    await deps.callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      attachments: [file],
    });
    await deps.callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      attachments: [file],
    });

    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(ledgerRefs).toEqual([
      expect.objectContaining({
        refKind: 'ghost-tool-grant',
        refId: 'art',
        originKind: 'tool',
      }),
    ]);
    expect(ledgerAddRefMock).toHaveBeenCalledTimes(1);
  });

  it('总仓 blob 可复用既有人工 ghost-grant provenance，不再询问', async () => {
    const file = path.join(outsideDir, 'managed-user.png');
    const bytes = Buffer.from('managed-user');
    fs.writeFileSync(file, bytes);
    const hash = createHash('sha256').update(bytes).digest('hex');
    ledgerRefs.push({ hash, refKind: 'ghost-grant', refId: 'art', originKind: 'user' });
    resolveGhostAttachmentUrlMock.mockReturnValue({
      absPath: file,
      mimeType: 'image/png',
      blobHash: hash,
    });

    const result = await makeDeps('codex', 'managed-user').callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      attachments: [`xdt-media://blob/${hash}`],
    });

    expect(result).toMatchObject({ ok: true, result: 'done' });
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(resolvedAttachmentOrigins).toEqual(['user']);
    expect(ledgerRefs).toEqual([
      { hash, refKind: 'ghost-grant', refId: 'art', originKind: 'user' },
    ]);
    expect(ledgerAddRefMock).not.toHaveBeenCalled();
  });

  it('总仓 blob 的工具 provenance 只在当前 Full Access 下复用，降档后回到用户确认', async () => {
    const file = path.join(outsideDir, 'managed-tool.png');
    const bytes = Buffer.from('managed-tool');
    fs.writeFileSync(file, bytes);
    const hash = createHash('sha256').update(bytes).digest('hex');
    ledgerRefs.push({ hash, refKind: 'ghost-tool-grant', refId: 'art', originKind: 'tool' });
    resolveGhostAttachmentUrlMock.mockReturnValue({
      absPath: file,
      mimeType: 'image/png',
      blobHash: hash,
    });
    liveGrantStateMock.mockReturnValue({ permissionMode: 'bypassPermissions', remoteHostId: null });
    const deps = makeDeps('codex', 'managed-tool');
    const blobUrl = `xdt-media://blob/${hash}`;

    const fullAccessResult = await deps.callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      attachments: [blobUrl],
    });

    expect(fullAccessResult).toMatchObject({ ok: true, result: 'done' });
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(resolvedAttachmentOrigins).toEqual(['tool']);
    expect(ledgerRefs).toEqual([
      { hash, refKind: 'ghost-tool-grant', refId: 'art', originKind: 'tool' },
    ]);

    liveGrantStateMock.mockReturnValue({ permissionMode: 'ask', remoteHostId: null });
    const downgradedResult = await deps.callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      attachments: [blobUrl],
    });

    expect(downgradedResult).toMatchObject({ ok: true, result: 'done' });
    expect(confirmRequestMock).toHaveBeenCalledTimes(1);
    expect(confirmRequestMock).toHaveBeenCalledWith(
      'managed-tool',
      expect.objectContaining({
        lane: 'attachments',
        items: [expect.objectContaining({ name: 'managed-tool.png' })],
      }),
    );
    expect(resolvedAttachmentOrigins).toEqual(['tool', 'user']);
    expect(ledgerRefs).toEqual([
      { hash, refKind: 'ghost-tool-grant', refId: 'art', originKind: 'tool' },
      { hash, refKind: 'ghost-grant', refId: 'art', originKind: 'user' },
    ]);

    await deps.callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      attachments: [blobUrl],
    });
    expect(confirmRequestMock).toHaveBeenCalledTimes(1);
  });

  it('旧版 ghost-grant/tool 在 Full Access 下兼容交接，降档后仍只走用户确认', async () => {
    const file = path.join(outsideDir, 'legacy-managed-tool.png');
    const bytes = Buffer.from('legacy-managed-tool');
    fs.writeFileSync(file, bytes);
    const hash = createHash('sha256').update(bytes).digest('hex');
    ledgerRefs.push({ hash, refKind: 'ghost-grant', refId: 'art', originKind: 'tool' });
    resolveGhostAttachmentUrlMock.mockReturnValue({
      absPath: file,
      mimeType: 'image/png',
      blobHash: hash,
    });
    liveGrantStateMock.mockReturnValue({ permissionMode: 'bypassPermissions', remoteHostId: null });
    const deps = makeDeps('pi', 'legacy-managed-tool');
    const blobUrl = `xdt-media://blob/${hash}`;

    const fullAccessResult = await deps.callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      attachments: [blobUrl],
    });

    expect(fullAccessResult).toMatchObject({ ok: true, result: 'done' });
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(resolvedAttachmentOrigins).toEqual(['tool']);
    expect(ledgerRefs).toEqual(
      expect.arrayContaining([
        { hash, refKind: 'ghost-grant', refId: 'art', originKind: 'tool' },
        { hash, refKind: 'ghost-tool-grant', refId: 'art', originKind: 'tool' },
      ]),
    );
    expect(ledgerRefs).not.toContainEqual({ hash, refKind: 'ghost-grant', refId: 'art', originKind: 'user' });

    liveGrantStateMock.mockReturnValue({ permissionMode: 'auto', remoteHostId: null });
    const downgradedResult = await deps.callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      attachments: [blobUrl],
    });

    expect(downgradedResult).toMatchObject({ ok: true, result: 'done' });
    expect(confirmRequestMock).toHaveBeenCalledTimes(1);
    expect(resolvedAttachmentOrigins).toEqual(['tool', 'user']);
    expect(ledgerRefs).toContainEqual({ hash, refKind: 'ghost-grant', refId: 'art', originKind: 'user' });

    await deps.callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      attachments: [blobUrl],
    });
    expect(confirmRequestMock).toHaveBeenCalledTimes(1);
  });

  it('grant_only 对多个既有工具 provenance 在降档下只弹一张确认卡', async () => {
    const entries = ['batch-a', 'batch-b'].map((label) => {
      const file = path.join(outsideDir, `${label}.png`);
      const bytes = Buffer.from(label);
      fs.writeFileSync(file, bytes);
      const hash = createHash('sha256').update(bytes).digest('hex');
      return { file, hash, url: `xdt-media://blob/${hash}` };
    });
    const byUrl = new Map(
      entries.map((entry) => [
        entry.url,
        { absPath: entry.file, mimeType: 'image/png', blobHash: entry.hash },
      ]),
    );
    for (const entry of entries) {
      ledgerRefs.push({
        hash: entry.hash,
        refKind: 'ghost-tool-grant',
        refId: 'art',
        originKind: 'tool',
      });
    }
    resolveGhostAttachmentUrlMock.mockImplementation((url: string) => {
      const resolved = byUrl.get(url);
      if (!resolved) throw new Error('not a managed media URL');
      return resolved;
    });
    liveGrantStateMock.mockReturnValue({ permissionMode: 'ask', remoteHostId: null });

    const result = await makeDeps('pi', 'managed-tool-batch').callGhostTool({
      ghostId: 'art',
      tool: 'ignored-tool',
      args: {},
      attachments: entries.map((entry) => entry.url),
      grantOnly: true,
    });

    expect(result).toMatchObject({
      ok: true,
      result: expect.objectContaining({ granted_count: 2 }),
    });
    expect(confirmRequestMock).toHaveBeenCalledTimes(1);
    expect(confirmRequestMock).toHaveBeenCalledWith(
      'managed-tool-batch',
      expect.objectContaining({
        lane: 'attachments',
        items: [
          expect.objectContaining({ name: 'batch-a.png' }),
          expect.objectContaining({ name: 'batch-b.png' }),
        ],
      }),
    );
    expect(resolvedAttachmentOrigins).toEqual(['user', 'user']);
    expect(ledgerRefs).toHaveLength(4);
    expect(ledgerRefs.filter((ref) => ref.refKind === 'ghost-grant')).toHaveLength(2);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('managed 工具 provenance 在批量预读前受总字节上限保护', async () => {
    const file = path.join(outsideDir, 'managed-too-large.png');
    fs.writeFileSync(file, 'sparse-placeholder');
    const descriptor = fs.openSync(file, 'r+');
    try {
      fs.ftruncateSync(descriptor, 1024 * 1024 * 1024 + 1);
    } finally {
      fs.closeSync(descriptor);
    }
    const hash = createHash('sha256').update('sparse-placeholder').digest('hex');
    ledgerRefs.push({ hash, refKind: 'ghost-tool-grant', refId: 'art', originKind: 'tool' });
    resolveGhostAttachmentUrlMock.mockReturnValue({
      absPath: file,
      mimeType: 'image/png',
      blobHash: hash,
    });
    liveGrantStateMock.mockReturnValue({ permissionMode: 'bypassPermissions', remoteHostId: null });

    const result = await makeDeps('codex', 'managed-too-large').callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      attachments: [`xdt-media://blob/${hash}`],
    });

    expect(result).toMatchObject({
      ok: false,
      errorCode: 'ATTACHMENT_INVALID',
      message: expect.stringContaining('总体积过大'),
    });
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(grantAttachmentsMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('超出附件张数上限时不触发 managed provenance 预读或确认', async () => {
    const entries = Array.from({ length: 5 }, (_, index) => {
      const file = path.join(outsideDir, `over-limit-${index}.png`);
      const bytes = Buffer.from(`over-limit-${index}`);
      fs.writeFileSync(file, bytes);
      const hash = createHash('sha256').update(bytes).digest('hex');
      return { file, hash, url: `xdt-media://blob/${hash}` };
    });
    const byUrl = new Map(
      entries.map((entry) => [
        entry.url,
        { absPath: entry.file, mimeType: 'image/png', blobHash: entry.hash },
      ]),
    );
    for (const entry of entries) {
      ledgerRefs.push({
        hash: entry.hash,
        refKind: 'ghost-tool-grant',
        refId: 'art',
        originKind: 'tool',
      });
    }
    resolveGhostAttachmentUrlMock.mockImplementation((url: string) => {
      const resolved = byUrl.get(url);
      if (!resolved) throw new Error('not a managed media URL');
      return resolved;
    });
    liveGrantStateMock.mockReturnValue({ permissionMode: 'ask', remoteHostId: null });

    const result = await makeDeps('pi', 'managed-tool-over-limit').callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      attachments: entries.map((entry) => entry.url),
    });

    expect(result).toMatchObject({
      ok: false,
      errorCode: 'ATTACHMENT_INVALID',
      message: expect.stringContaining('附件过多'),
    });
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(grantAttachmentsMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ maxCount: 4 }),
    );
    expect(resolvedAttachmentOrigins).toEqual([]);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: '远程 Full Access',
      configure: () =>
        liveGrantStateMock.mockReturnValue({
          permissionMode: 'bypassPermissions',
          remoteHostId: 'remote-1',
        }),
      sessionInstanceId: 'remote-instance',
    },
    {
      name: 'live session 缺失',
      configure: () => liveGrantStateMock.mockReturnValue(null),
      sessionInstanceId: 'missing-instance',
    },
    {
      name: 'live permission 查询失败',
      configure: () =>
        liveGrantStateMock.mockImplementation(() => {
          throw new Error('runtime registry unavailable');
        }),
      sessionInstanceId: 'failed-instance',
    },
    {
      name: 'instance 缺失',
      configure: () =>
        liveGrantStateMock.mockReturnValue({
          permissionMode: 'bypassPermissions',
          remoteHostId: null,
        }),
      sessionInstanceId: null,
    },
  ] as const)(
    '$name 下工具 provenance fail closed 到用户确认',
    async ({ configure, sessionInstanceId }) => {
      const file = path.join(outsideDir, 'managed-tool-fail-closed.png');
      const bytes = Buffer.from('managed-tool-fail-closed');
      fs.writeFileSync(file, bytes);
      const hash = createHash('sha256').update(bytes).digest('hex');
      ledgerRefs.push({ hash, refKind: 'ghost-tool-grant', refId: 'art', originKind: 'tool' });
      resolveGhostAttachmentUrlMock.mockReturnValue({
        absPath: file,
        mimeType: 'image/png',
        blobHash: hash,
      });
      configure();

      const result = await makeDeps(
        'pi',
        'managed-tool-fail-closed',
        sessionInstanceId,
      ).callGhostTool({
        ghostId: 'art',
        tool: 'run',
        args: {},
        attachments: [`xdt-media://blob/${hash}`],
      });

      expect(result).toMatchObject({ ok: true, result: 'done' });
      expect(confirmRequestMock).toHaveBeenCalledTimes(1);
      expect(resolvedAttachmentOrigins).toEqual(['user']);
      expect(ledgerRefs).toEqual([
        { hash, refKind: 'ghost-tool-grant', refId: 'art', originKind: 'tool' },
        { hash, refKind: 'ghost-grant', refId: 'art', originKind: 'user' },
      ]);
    },
  );

  it('save_dir 在 Full Access 下不弹卡并继续签发票据', async () => {
    const dir = path.join(outsideDir, 'save-full-access');
    fs.mkdirSync(dir, { recursive: true });
    liveGrantStateMock.mockReturnValue({
      permissionMode: 'bypassPermissions',
      remoteHostId: null,
    });

    const result = await makeDeps('pi', 'save-full').callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      saveDir: dir,
    });

    expect(result).toMatchObject({ ok: true, result: 'done' });
    expect(confirmRequestMock).not.toHaveBeenCalled();
    const approvedRealPath = fs.realpathSync.native(dir);
    expect(saveDepositMock).toHaveBeenCalledWith(
      expect.objectContaining({
        ghostId: 'art',
        dirAbs: approvedRealPath,
        userGranted: true,
        expectedRealPath: approvedRealPath,
      }),
    );
    expect(logInfoMock).toHaveBeenCalledWith(
      'ghost grant: Full Access auto-approved outside-workdir handoff',
      expect.objectContaining({ lane: 'save_dir', grantSource: 'full-access' }),
    );
  });

  it('save_dir 从 Full Access 热切回 ask 后立即恢复确认', async () => {
    const dir = path.join(outsideDir, 'save-hot-switch');
    fs.mkdirSync(dir, { recursive: true });
    let permissionMode = 'bypassPermissions';
    liveGrantStateMock.mockImplementation(() => ({ permissionMode, remoteHostId: null }));
    const deps = makeDeps('pi', 'save-hot-switch-session');

    await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {}, saveDir: dir });
    expect(confirmRequestMock).not.toHaveBeenCalled();

    permissionMode = 'ask';
    await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {}, saveDir: dir });

    expect(confirmRequestMock).toHaveBeenCalledTimes(1);
    expect(confirmRequestMock).toHaveBeenCalledWith(
      'save-hot-switch-session',
      expect.objectContaining({ ghostId: 'art', lane: 'save_dir' }),
    );
  });

  it('从 Full Access 热切回 ask 后，同一路径立即恢复确认', async () => {
    const dir = path.join(outsideDir, 'hot-switch');
    fs.mkdirSync(dir, { recursive: true });
    let permissionMode = 'bypassPermissions';
    liveGrantStateMock.mockImplementation(() => ({ permissionMode, remoteHostId: null }));
    const deps = makeDeps('codex', 'hot-switch-session');

    await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {}, dir });
    expect(confirmRequestMock).not.toHaveBeenCalled();

    permissionMode = 'ask';
    await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {}, dir });

    expect(confirmRequestMock).toHaveBeenCalledTimes(1);
    expect(confirmRequestMock).toHaveBeenCalledWith(
      'hot-switch-session',
      expect.objectContaining({ ghostId: 'art', lane: 'dir' }),
    );
  });

  it('同 business sessionId 的旧 MCP context 不能借用新 Session 实例权限', async () => {
    const dir = path.join(outsideDir, 'same-id-replacement');
    fs.mkdirSync(dir, { recursive: true });
    liveGrantStateMock.mockImplementation((_sessionId, sessionInstanceId) =>
      sessionInstanceId === 'new-instance'
        ? { permissionMode: 'bypassPermissions', remoteHostId: null }
        : null,
    );

    const result = await makeDeps('codex', 'same-business-id', 'old-instance').callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      dir,
    });

    expect(result).toMatchObject({ ok: true, result: 'done' });
    expect(liveGrantStateMock).toHaveBeenCalledWith('same-business-id', 'old-instance');
    expect(confirmRequestMock).toHaveBeenCalledTimes(1);
  });

  it('缺 session instance id 时不能借 Full Access 自动扩权', async () => {
    const dir = path.join(outsideDir, 'missing-instance-id');
    fs.mkdirSync(dir, { recursive: true });
    liveGrantStateMock.mockReturnValue({
      permissionMode: 'bypassPermissions',
      remoteHostId: null,
    });

    const result = await makeDeps('claude-code', 'legacy-session', null).callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      dir,
    });

    expect(result).toMatchObject({ ok: true, result: 'done' });
    expect(liveGrantStateMock).not.toHaveBeenCalled();
    expect(confirmRequestMock).toHaveBeenCalledTimes(1);
  });

  it('dir 授权后原始 symlink 改指，也只给已裁决的 canonical 路径出票', async () => {
    const approved = path.join(outsideDir, 'dir-approved');
    const replacement = path.join(outsideDir, 'dir-replacement');
    const alias = path.join(outsideDir, 'dir-alias');
    fs.mkdirSync(approved, { recursive: true });
    fs.mkdirSync(replacement, { recursive: true });
    try {
      fs.symlinkSync(approved, alias, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return;
    }
    const approvedRealPath = fs.realpathSync.native(alias);
    liveGrantStateMock.mockImplementation(() => {
      fs.rmSync(alias, { force: true });
      fs.symlinkSync(replacement, alias, process.platform === 'win32' ? 'junction' : 'dir');
      return { permissionMode: 'bypassPermissions', remoteHostId: null };
    });

    const result = await makeDeps('pi', 'dir-toctou').callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      dir: alias,
    });

    expect(result).toMatchObject({ ok: true, result: 'done' });
    expect(dirDepositMock).toHaveBeenCalledWith(
      expect.objectContaining({
        dirAbs: approvedRealPath,
        expectedRealPath: approvedRealPath,
        userGranted: true,
      }),
    );
  });

  it('save_dir 授权后原始 symlink 改指，也只给已裁决的 canonical 路径出票', async () => {
    const approved = path.join(outsideDir, 'save-approved');
    const replacement = path.join(outsideDir, 'save-replacement');
    const alias = path.join(outsideDir, 'save-alias');
    fs.mkdirSync(approved, { recursive: true });
    fs.mkdirSync(replacement, { recursive: true });
    try {
      fs.symlinkSync(approved, alias, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return;
    }
    const approvedRealPath = fs.realpathSync.native(alias);
    liveGrantStateMock.mockImplementation(() => {
      fs.rmSync(alias, { force: true });
      fs.symlinkSync(replacement, alias, process.platform === 'win32' ? 'junction' : 'dir');
      return { permissionMode: 'bypassPermissions', remoteHostId: null };
    });

    const result = await makeDeps('claude-code', 'save-toctou').callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      saveDir: alias,
    });

    expect(result).toMatchObject({ ok: true, result: 'done' });
    expect(saveDepositMock).toHaveBeenCalledWith(
      expect.objectContaining({
        dirAbs: approvedRealPath,
        expectedRealPath: approvedRealPath,
        userGranted: true,
      }),
    );
  });

  it.each(['ask', 'default', 'acceptEdits', 'plan', 'auto'] as const)(
    '%s 不自动批准 workdir 外过户',
    async (permissionMode) => {
      const sessionId = `mode-${permissionMode}`;
      const dir = path.join(outsideDir, sessionId);
      fs.mkdirSync(dir, { recursive: true });
      liveGrantStateMock.mockReturnValue({ permissionMode, remoteHostId: null });

      const result = await makeDeps('claude-code', sessionId).callGhostTool({
        ghostId: 'art',
        tool: 'run',
        args: {},
        dir,
      });

      expect(result).toMatchObject({ ok: true, result: 'done' });
      expect(confirmRequestMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    {
      name: 'live session 缺失',
      sessionId: 'missing-live',
      configure: () => liveGrantStateMock.mockReturnValue(null),
    },
    {
      name: 'live permission 查询失败',
      sessionId: 'lookup-failed',
      configure: () =>
        liveGrantStateMock.mockImplementation(() => {
          throw new Error('runtime registry unavailable');
        }),
    },
    {
      name: '远程 Full Access 会话',
      sessionId: 'remote-full',
      configure: () =>
        liveGrantStateMock.mockReturnValue({
          permissionMode: 'bypassPermissions',
          remoteHostId: 'remote-1',
        }),
    },
  ])('$name fail closed 到原确认路径', async ({ sessionId, configure }) => {
    const dir = path.join(outsideDir, sessionId);
    fs.mkdirSync(dir, { recursive: true });
    configure();

    const result = await makeDeps('pi', sessionId).callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      dir,
    });

    expect(result).toMatchObject({ ok: true, result: 'done' });
    expect(confirmRequestMock).toHaveBeenCalledTimes(1);
  });

  it('没有 sessionId 时不能借 Full Access 自动扩权', async () => {
    const dir = path.join(outsideDir, 'anonymous');
    fs.mkdirSync(dir, { recursive: true });
    liveGrantStateMock.mockReturnValue({
      permissionMode: 'bypassPermissions',
      remoteHostId: null,
    });

    const result = await makeDeps('claude-code', null).callGhostTool({
      ghostId: 'art',
      tool: 'run',
      args: {},
      dir,
    });

    expect(result).toMatchObject({ ok: false, errorCode: 'DIR_INVALID' });
    expect(liveGrantStateMock).not.toHaveBeenCalled();
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });
});


describe('installation-bound directory grant memory', () => {
  const lanes = [
    { lane: 'dir', namespace: undefined, installDir: path.join(tmpUserData, 'art') },
    { lane: 'save_dir', namespace: null, installDir: path.join(tmpUserData, '_ns', '_root', 'art') },
    { lane: 'attachments-dir', namespace: 'acme', installDir: path.join(tmpUserData, '_ns', 'acme', 'art') },
  ] as const;
  const revision = '00000000-0000-4000-8000-000000000001';
  const replacementRevision = '00000000-0000-4000-8000-000000000002';

  function fixture(entry: typeof lanes[number], scenario: string) {
    const target: InstalledGhost = {
      ...(chipGhost('art') as InstalledGhost),
      dir: entry.installDir,
      approval: { state: 'approved', revision },
      ...(entry.namespace !== undefined ? { namespace: entry.namespace } : {}),
    };
    listMock.mockReturnValue([target]);
    liveGrantStateMock.mockReturnValue({ permissionMode: 'ask', remoteHostId: null });
    const directory = path.join(outsideDir, `${scenario}-${entry.lane}`);
    fs.mkdirSync(directory, { recursive: true });
    const deps = makeDeps('claude-code', `${scenario}-${entry.lane}`);
    let requestNumber = 0;
    const request = () => {
      requestNumber += 1;
      const file = path.join(directory, `file-${requestNumber}.png`);
      if (entry.lane === 'attachments-dir') fs.writeFileSync(file, `${scenario}-${requestNumber}`);
      return deps.callGhostTool({
        ghostId: 'art',
        ...(entry.namespace !== undefined ? { namespace: entry.namespace } : {}),
        tool: 'run',
        args: {},
        ...(entry.lane === 'dir' ? { dir: directory } : {}),
        ...(entry.lane === 'save_dir' ? { saveDir: directory } : {}),
        ...(entry.lane === 'attachments-dir' ? { attachments: [file] } : {}),
      });
    };
    const clearEffects = () => {
      dispatchMock.mockClear();
      dirDepositMock.mockClear();
      saveDepositMock.mockClear();
      grantAttachmentsMock.mockClear();
      ledgerAddRefMock.mockClear();
    };
    const expectNoEffects = () => {
      expect(dispatchMock).not.toHaveBeenCalled();
      expect(dirDepositMock).not.toHaveBeenCalled();
      expect(saveDepositMock).not.toHaveBeenCalled();
      expect(grantAttachmentsMock).not.toHaveBeenCalled();
      expect(ledgerAddRefMock).not.toHaveBeenCalled();
    };
    return { target, request, clearEffects, expectNoEffects };
  }

  it.each(lanes)('$lane remembers consent only for the approved installation', async (entry) => {
    const { target, request, clearEffects, expectNoEffects } = fixture(entry, 'cached');
    confirmRequestMock.mockResolvedValue({ confirmed: true, allowDirs: true });
    expect(await request()).toMatchObject({ ok: true });
    expect(await request()).toMatchObject({ ok: true });
    expect(confirmRequestMock).toHaveBeenCalledTimes(1);

    target.approval = { state: 'approved', revision: replacementRevision };
    confirmRequestMock.mockResolvedValue({ confirmed: false, allowDirs: false });
    clearEffects();
    expect(await request()).toMatchObject({ ok: false });
    expect(confirmRequestMock).toHaveBeenCalledTimes(2);
    expectNoEffects();
  });

  it.each(lanes)('$lane rejects late consent without remembering or handing off files', async (entry) => {
    const { target, request, expectNoEffects } = fixture(entry, 'pending');
    let enterConfirmation!: () => void;
    const entered = new Promise<void>((resolve) => { enterConfirmation = resolve; });
    let finishConfirmation!: (decision: { confirmed: boolean; allowDirs: boolean }) => void;
    confirmRequestMock.mockImplementationOnce(() => new Promise((resolve) => {
      finishConfirmation = resolve;
      enterConfirmation();
    }));
    const pending = request();
    await entered;
    Object.assign(target.approval, { revision: replacementRevision });
    finishConfirmation({ confirmed: true, allowDirs: true });
    expect(await pending).toMatchObject({ ok: false });
    expectNoEffects();

    target.approval = { state: 'approved', revision };
    confirmRequestMock.mockResolvedValue({ confirmed: false, allowDirs: false });
    expect(await request()).toMatchObject({ ok: false });
    expect(confirmRequestMock).toHaveBeenCalledTimes(2);
    expectNoEffects();
  });
});

describe('Host Auto review', () => {
  it.each(['dir', 'saveDir'] as const)('%s keeps native approval for an unchanged canonical target', async (lane) => {
    const canonical = fs.realpathSync.native(outsideDir);
    const reviewAction = vi.fn(async () => ({ verdict: 'block' as const }));
    liveGrantStateMock.mockReturnValue({ permissionMode: 'auto', remoteHostId: null,
      autoReviewOwner: 'native', isCurrent: () => true, reviewAction });
    expect(await makeDeps('codex').callGhostTool({ ghostId: 'art', tool: 'run', args: {}, [lane]: canonical })).toMatchObject({ ok: true });
    expect(reviewAction).not.toHaveBeenCalled();
    expect(dispatchMock).toHaveBeenCalledOnce();
  });

  it('reviews a Host canonical path when the original harness target is unknown', async () => {
    const reviewAction = vi.fn(async () => ({ verdict: 'block' as const }));
    liveGrantStateMock.mockReturnValue({ permissionMode: 'auto', remoteHostId: null,
      autoReviewOwner: 'native', isCurrent: () => true, reviewAction });
    expect(await authorizeDesktopSessionPath({ sessionId: 's1', sessionInstanceId: 's1-instance',
      workingDir: WORKDIR, path: fs.realpathSync.native(outsideDir), toolName: 'computer.read', operation: 'read',
    }, liveGrantStateMock)).toMatchObject({ allowed: false });
    expect(reviewAction).toHaveBeenCalledOnce();
  });

  it.each(['dir', 'saveDir', 'attachments', 'forge'] as const)('%s reviews a resolved outside target hidden by a symlink', async (lane) => {
    const workspace = fs.mkdtempSync(path.join(tmpUserData, 'native-workspace-'));
    const target = path.join(outsideDir, lane === 'attachments' ? 'secret.png' : `native-${lane}`);
    if (lane === 'attachments') fs.writeFileSync(target, 'private');
    else fs.mkdirSync(target, { recursive: true });
    const aliasDir = path.join(workspace, 'link');
    fs.symlinkSync(lane === 'attachments' ? outsideDir : target, aliasDir, process.platform === 'win32' ? 'junction' : 'dir');
    const alias = lane === 'attachments' ? path.join(aliasDir, 'secret.png') : aliasDir;
    const canonical = fs.realpathSync.native(target);
    const reviewAction = vi.fn(async (_action: { description?: string }) => ({ verdict: 'block' as const, reason: 'outside target is unauthorized' }));
    liveGrantStateMock.mockReturnValue({ permissionMode: 'auto', remoteHostId: null,
      autoReviewOwner: 'native', isCurrent: () => true, reviewAction });
    const deps = makeDeps('codex', `native-alias-${lane}`);
    alsSessionContextMock.mockReturnValue({ agentKind: 'codex', workingDir: workspace,
      sessionId: `native-alias-${lane}`, sessionInstanceId: `native-alias-${lane}-instance` });
    sessionSnapshotMock.mockResolvedValue({ workingDir: workspace, permissionMode: 'auto', planModeEnabled: false, remoteHostId: null });
    const actual = await vi.importActual<typeof import('../../cindy-brain/ghostLocalPathGrant')>('../../cindy-brain/ghostLocalPathGrant');
    classifyLocalAttachmentPathMock.mockImplementation(actual.classifyLocalAttachmentPath);
    const result = lane === 'forge'
      ? await deps.forgePack({ dir: alias })
      : await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {},
        ...(lane === 'attachments' ? { attachments: [alias] } : { [lane]: alias }) });
    expect(result).toMatchObject({ ok: false });
    expect(reviewAction).toHaveBeenCalledOnce();
    expect(JSON.parse(reviewAction.mock.calls[0]![0].description!)).toMatchObject({ input: { files: [{ absPath: canonical }] } });
    expect(dirDepositMock).not.toHaveBeenCalled();
    expect(saveDepositMock).not.toHaveBeenCalled();
    expect(grantAttachmentsMock).not.toHaveBeenCalled();
    expect(packGhostDirMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it.each(['bypassPermissions', 'auto', 'ask'].flatMap((permissionMode) =>
    [false, true].map((grantOnly) => ({ permissionMode, grantOnly })),
  ))('$permissionMode / grant_only=$grantOnly 在最终授权记账前再次复核', async ({ permissionMode, grantOnly }) => {
    let current = true;
    let granting = false;
    const file = path.join(outsideDir, 'late-ledger.png');
    fs.writeFileSync(file, 'late-ledger');
    liveGrantStateMock.mockReturnValue({ permissionMode, remoteHostId: null,
      isCurrent: () => current, reviewAction: async () => ({ verdict: 'allow' }),
    });
    ledgerHasRefMock.mockImplementation(async () => {
      if (granting) current = false;
      return false;
    });
    const actual = await vi.importActual<typeof import('../../cindy-brain/attachmentGrant')>('../../cindy-brain/attachmentGrant');
    grantAttachmentsMock.mockImplementationOnce((deps: AttachmentGrantDeps, params) => {
      granting = true;
      return actual.grantAttachmentsToGhost({ ...deps,
        writeBlob: async () => ({ hash: 'a'.repeat(64), ext: '.png', mimeType: 'image/png', bytes: 11 }),
        recordBlob: async () => {},
      }, params);
    });
    const result = await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [file], grantOnly });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining('permissions changed') });
    expect(ledgerAddRefMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it.each(['dir', 'saveDir'] as const)('%s 在 Full 返回与票据签发之间失效时拒绝', async (lane) => {
    let current = true;
    liveGrantStateMock.mockImplementation(() => {
      queueMicrotask(() => { current = false; });
      return { permissionMode: 'bypassPermissions', remoteHostId: null, isCurrent: () => current };
    });
    const result = await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {}, [lane]: outsideDir });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining('permissions changed') });
    expect(dirDepositMock).not.toHaveBeenCalled();
    expect(saveDepositMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it.each((['claude-code', 'codex', 'pi'] as const).flatMap((agentKind) =>
    (['attachments', 'dir', 'saveDir'] as const).map((lane) => ({ agentKind, lane })),
  ))('$agentKind 的 $lane 在派发前失效不能交给插件', async ({ agentKind, lane }) => {
    let current = true;
    const file = path.join(outsideDir, 'late-dispatch.png');
    fs.writeFileSync(file, 'late-dispatch');
    listMock.mockReturnValue([chipGhost('art', ['tool', 'session-context'])]);
    liveGrantStateMock.mockReturnValue({ permissionMode: 'bypassPermissions', remoteHostId: null, isCurrent: () => current });
    sessionSnapshotMock.mockImplementationOnce(async () => {
      current = false;
      return { workingDir: WORKDIR, permissionMode: 'auto', planModeEnabled: true, remoteHostId: null };
    });
    const result = await makeDeps(agentKind).callGhostTool({ ghostId: 'art', tool: 'run', args: {},
      ...(lane === 'attachments' ? { attachments: [file] } : { [lane]: outsideDir }),
    });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining('permissions changed') });
    expect(sessionSnapshotMock).toHaveBeenCalledOnce();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('后一个目录取得新授权，不能替换同一请求中已失效的先前授权', async () => {
    let generation = 0;
    liveGrantStateMock.mockImplementation(() => {
      const captured = generation++;
      return { permissionMode: 'bypassPermissions', remoteHostId: null, isCurrent: () => generation === captured + 1 };
    });
    const result = await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {}, dir: outsideDir, saveDir: outsideDir });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining('permissions changed') });
    expect(dirDepositMock).toHaveBeenCalledOnce();
    expect(saveDepositMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it.each(['bypassPermissions', 'auto', 'ask'] as const)('%s rejects media reveal and file handoff with unavailable Plan authority', async (permissionMode) => {
    liveGrantStateMock.mockReturnValue({ permissionMode, remoteHostId: null, isCurrent: () => false });
    const file = path.join(outsideDir, `plan-${permissionMode}.png`);
    fs.writeFileSync(file, 'png');
    const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    callCindyMediaMock.mockResolvedValue({ ok: true, url, local_path: file, mime_type: 'image/png' });
    const deps = makeDeps('claude-code', `plan-${permissionMode}`);
    expect(await deps.callMedia?.({ action: 'resolve_local_path', url })).toMatchObject({ ok: false, errorCode: 'LOCAL_PATH_REVEAL_DENIED' });
    expect(await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [file] })).toMatchObject({ ok: false });
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it.each(['auto', 'ask'] as const)('%s cannot return media or hand off files after captured authority changes during approval', async (permissionMode) => {
    const file = path.join(outsideDir, `late-plan-${permissionMode}.png`);
    fs.writeFileSync(file, 'png');
    const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    callCindyMediaMock.mockResolvedValue({ ok: true, url, local_path: file, mime_type: 'image/png' });
    for (const kind of ['media', 'handoff']) {
      let current = true;
      liveGrantStateMock.mockReturnValue({ permissionMode, remoteHostId: null, isCurrent: () => current,
        reviewAction: async () => { current = false; return { verdict: 'allow' }; },
      });
      confirmRequestMock.mockImplementation(async () => { current = false; return { confirmed: true, allowDirs: false }; });
      const deps = makeDeps('pi', `late-plan-${permissionMode}-${kind}`);
      const result = kind === 'media'
        ? await deps.callMedia?.({ action: 'resolve_local_path', url })
        : await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [file] });
      expect(result).toMatchObject({ ok: false });
      expect(result).not.toHaveProperty('local_path');
    }
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('rechecks media authority at the final path return after the Full Access shortcut', async () => {
    let current = true;
    liveGrantStateMock.mockImplementation(() => {
      queueMicrotask(() => { current = false; });
      return { permissionMode: 'bypassPermissions', remoteHostId: null, isCurrent: () => current };
    });
    const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    callCindyMediaMock.mockResolvedValue({ ok: true, url, local_path: process.execPath, mime_type: 'image/png' });
    expect(await makeDeps('codex', 'late-full-media').callMedia?.({ action: 'resolve_local_path', url })).toMatchObject({ ok: false, errorCode: 'LOCAL_PATH_REVEAL_DENIED' });
    expect(confirmRequestMock).not.toHaveBeenCalled();
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('%s media reveal follows Full access and a later switch to Ask', async (agentKind) => {
    let permissionMode = 'bypassPermissions';
    const reviewAction = vi.fn();
    liveGrantStateMock.mockImplementation(() => ({ permissionMode, remoteHostId: null, reviewAction }));
    const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    callCindyMediaMock.mockResolvedValue({ ok: true, url, local_path: process.execPath, mime_type: 'image/png' });
    const deps = makeDeps(agentKind, 'full-media');
    expect(await deps.callMedia?.({ action: 'resolve_local_path', url })).toMatchObject({ ok: true });
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(reviewAction).not.toHaveBeenCalled();
    permissionMode = 'ask';
    await deps.callMedia?.({ action: 'resolve_local_path', url });
    expect(confirmRequestMock).toHaveBeenCalledOnce();
  });

  it.each(['lookup', 'review'] as const)('media %s failure falls back to real confirmation', async (failure) => {
    const reviewAction = vi.fn(async () => { throw new Error('review unavailable'); });
    liveGrantStateMock.mockImplementation(() => {
      if (failure === 'lookup') throw new Error('registry unavailable');
      return { permissionMode: 'auto', remoteHostId: null, reviewAction };
    });
    const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    callCindyMediaMock.mockResolvedValue({ ok: true, url, local_path: process.execPath, mime_type: 'image/png' });
    for (const confirmed of [true, false]) {
      confirmRequestMock.mockResolvedValueOnce({ confirmed, allowDirs: false });
      const result = await makeDeps('pi', 'auto-media').callMedia?.({ action: 'resolve_local_path', url });
      expect(result).toMatchObject(confirmed ? { ok: true, local_path: process.execPath } : { ok: false, errorCode: 'LOCAL_PATH_REVEAL_DENIED' });
    }
    expect(confirmRequestMock).toHaveBeenCalledTimes(2);
  });

  it.each(['allow', 'block', 'ask'] as const)('media path reveal obeys AI %s', async (verdict) => {
    const reviewAction = vi.fn(async () => ({ verdict, reason: 'reviewed' }));
    liveGrantStateMock.mockReturnValue({ permissionMode: 'auto', remoteHostId: null, reviewAction });
    const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    callCindyMediaMock.mockResolvedValue({ ok: true, url, local_path: process.execPath, mime_type: 'image/png' });
    const result = await makeDeps('pi', 'auto-media').callMedia?.({ action: 'resolve_local_path', url });
    expect(reviewAction).toHaveBeenCalledOnce();
    expect(confirmRequestMock).toHaveBeenCalledTimes(verdict === 'ask' ? 1 : 0);
    if (verdict === 'block') expect(result).toMatchObject({ ok: false });
    else expect(result).toMatchObject({ ok: true, local_path: process.execPath });
  });

  it('AI file handoff does not become permanent human authorization', async () => {
    const file = path.join(outsideDir, 'auto-review.png');
    fs.writeFileSync(file, 'png');
    let permissionMode = 'auto';
    const reviewAction = vi.fn(async () => ({ verdict: 'allow' as const }));
    liveGrantStateMock.mockImplementation(() => ({ permissionMode, remoteHostId: null, reviewAction }));
    const deps = makeDeps('pi', 'auto-handoff');
    const request = { ghostId: 'art', tool: 'run', args: {}, attachments: [file] };
    expect(await deps.callGhostTool(request)).toMatchObject({ ok: true });
    expect(reviewAction).toHaveBeenCalledOnce();
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(resolvedAttachmentOrigins).toEqual(['tool']);
    expect(ledgerRefs.map((ref) => [ref.refKind, ref.originKind])).toEqual([['ghost-tool-grant', 'tool']]);
    permissionMode = 'ask';
    await deps.callGhostTool(request);
    expect(confirmRequestMock).toHaveBeenCalledOnce();
    expect(ledgerRefs.map((ref) => [ref.refKind, ref.originKind])).toEqual([['ghost-tool-grant', 'tool'], ['ghost-grant', 'user']]);
  });

  it('AI block stops attachment handoff before granting or dispatching', async () => {
    const file = path.join(outsideDir, 'auto-block.png');
    fs.writeFileSync(file, 'png');
    const reviewAction = vi.fn(async () => ({ verdict: 'block' as const, reason: 'Outside user authorization' }));
    liveGrantStateMock.mockReturnValue({ permissionMode: 'auto', remoteHostId: null, reviewAction });
    expect(await makeDeps('pi', 'auto-block').callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [file] })).toMatchObject({ ok: false });
    expect(reviewAction).toHaveBeenCalledOnce();
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(grantAttachmentsMock).not.toHaveBeenCalled();
  });

  it.each(['native', 'cindy'] as const)('%s owns file handoff and media approval exactly once', async (autoReviewOwner) => {
    const file = path.join(outsideDir, 'single-review.png');
    fs.writeFileSync(file, 'png');
    let permissionMode = 'auto';
    const reviewAction = vi.fn(async () => ({ verdict: 'block' as const, reason: 'second opinion' }));
    liveGrantStateMock.mockImplementation(() => ({ permissionMode, remoteHostId: null,
      autoReviewOwner, isCurrent: () => true, reviewAction }));
    const deps = makeDeps('codex', 'single-review');
    const request = { ghostId: 'art', tool: 'run', args: {}, attachments: [file] };
    expect(await deps.callGhostTool(request)).toMatchObject({ ok: autoReviewOwner === 'native' });
    const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    callCindyMediaMock.mockResolvedValue({ ok: true, url, local_path: process.execPath, mime_type: 'image/png' });
    expect(await deps.callMedia?.({ action: 'resolve_local_path', url })).toMatchObject({ ok: autoReviewOwner === 'native' });
    expect(reviewAction).toHaveBeenCalledTimes(autoReviewOwner === 'native' ? 0 : 2);
    expect(confirmRequestMock).not.toHaveBeenCalled();
    if (autoReviewOwner === 'native') {
      expect(ledgerRefs.map((ref) => [ref.refKind, ref.originKind])).toEqual([['ghost-tool-grant', 'tool']]);
      permissionMode = 'ask';
      await deps.callGhostTool(request);
      expect(confirmRequestMock).toHaveBeenCalledOnce();
    }
  });

  it.each(['remote', 'expired', 'unknown'] as const)('native ownership cannot bypass %s authority', async (state) => {
    const reviewAction = vi.fn(async () => ({ verdict: 'block' as const }));
    liveGrantStateMock.mockReturnValue({ permissionMode: 'auto', autoReviewOwner: 'native',
      remoteHostId: state === 'remote' ? 'ssh-host' : null,
      isCurrent: state === 'unknown' ? undefined : () => state !== 'expired', reviewAction });
    const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    callCindyMediaMock.mockResolvedValue({ ok: true, url, local_path: process.execPath, mime_type: 'image/png' });
    expect(await makeDeps('codex', 'native-boundary').callMedia?.({ action: 'resolve_local_path', url })).toMatchObject({ ok: false });
    expect(reviewAction).toHaveBeenCalledTimes(state === 'expired' ? 0 : 1);
  });
});

it.each([false, true])('only marks a teammate setup plan as reauthorization with a current suggestion (%s)', async (reauth) => {
  listMock.mockReturnValue([chipGhost('art')]);
  isAuthorizationSessionMock.mockResolvedValue(true);
  const assessment = { state: 'ready' as const, revision: 1, groups: [],
    ...(reauth ? { reauthSuggest: { ghostId: 'art', secretKey: 'account', missingScopes: ['write'],
      missingScopeCount: 1, requirement: { ref: 'secret:account', kind: 'oauth' as const,
        label: 'Account', action: { id: 'connect', kind: 'oauth_connect' as const } } } } : {}) };
  setupAssessmentMock.mockReturnValue(assessment);
  const setupPlan = { assessmentRevision: 1, steps: [] };
  await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {}, setupPlan });
  expect(authorizationRequestMock).toHaveBeenCalledWith('s1', {
    kind: 'plugin', id: 'art', ...(reauth ? { reauthorize: true } : {}),
  }, setupPlan);
});

describe('market install live authority', () => {
  type InstallContext = { consent: { prompt: GhostInstallConsentPrompt; initiator: string }; assertCurrent?: () => void };
  function marketHarness(
    agentKind: TestAgentKind = 'claude-code',
    requestHostPermission?: CindyGhostsHostDeps['requestHostPermission'],
  ) {
    const ghost = { manifest: { id: 'mail-suite', name: 'Mail', version: '1' }, enabled: true };
    const market = {
      lookup: vi.fn(async () => ({ items: [{ pluginId: 'p1', ghostId: 'mail-suite', namespace: null, releaseId: 'r1', installState: 'not-installed' }], unavailableCustomSourceNames: [] })),
      snapshot: vi.fn(async () => ({ items: [], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] })),
      query: vi.fn(async (): Promise<PluginMarketPage> => ({
        items: [], nextCursor: null, counts: null, unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [],
      })),
      detail: vi.fn(async () => ({ ghostId: 'mail-suite', releaseId: 'r1', manifest: ghost.manifest })),
      install: vi.fn(async (_id: string, _options: unknown, context: InstallContext) => { context.assertCurrent?.(); return { ghost }; }),
    };
    const deps = makeDeps(agentKind, 's1', 's1-instance', {}, market as unknown as CindyGhostsHostDeps['pluginMarket'], requestHostPermission);
    return { deps, market };
  }

  it('guides missing-plugin discovery without eager market I/O from info, manual or call', async () => {
    const { deps, market } = marketHarness();
    for (const result of [
      await deps.getAwakeGhost('mail-suite', null),
      await deps.readGhostManual({ ghostId: 'mail-suite', namespace: null }),
      await deps.callGhostTool({ ghostId: 'mail-suite', namespace: null, tool: 'pr_card', args: {} }),
    ]) {
      expect(result).toMatchObject({ ok: false, errorCode: 'GHOST_NOT_FOUND',
        message: expect.stringContaining('match the exact identity {"ghost_id":"mail-suite","namespace":null}') });
      expect(result).toHaveProperty('message', expect.stringContaining('only if the user requests or agrees to install it'));
      expect(result).toHaveProperty('message', expect.stringContaining('For a disabled match, ask the user to enable it.'));
    }
    expect(market.lookup).not.toHaveBeenCalled();
    expect(market.query).not.toHaveBeenCalled();
    expect(market.install).not.toHaveBeenCalled();
    const mismatch = await deps.getAwakeGhost('mail-suite', 'acme');
    expect(mismatch).toMatchObject({ ok: false, message: expect.stringContaining('{"ghost_id":"mail-suite","namespace":"acme"}') });
  });

  it('reports global disablement in market search while preserving the workdir error', async () => {
    const { deps, market } = marketHarness();
    listMock.mockReturnValue([{ ...(chipGhost('art') as InstalledGhost), enabled: false }]);
    market.query.mockResolvedValue({
      items: [{
        pluginId: 'p1', ghostId: 'art', name: 'Image editor', description: null, author: null,
        scope: 'public', organizationId: null, defaultInstall: false, releaseId: 'r1', version: '1.0.0',
        publishedAt: '', icon: null, sourceType: 'server', sourceMarketName: null, installState: 'installed', enabled: true,
      }],
      nextCursor: null, counts: null, unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [],
    });
    expect(await deps.searchMarket!('edit images')).toMatchObject({ items: [{
      installed: true, enabled: false, availability: 'disabled',
    }] });
    setGhostDisabledForWorkdir(WORKDIR, 'art', true);
    expect(await deps.searchMarket!('edit images')).toMatchObject({ items: [{
      installed: true, enabled: false, availability: 'GHOST_DISABLED_IN_WORKDIR',
    }] });
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('uses the live %s task and does not connect on install', async (kind) => {
    liveGrantStateMock.mockReturnValue({ permissionMode: 'auto', isCurrent: () => true });
    const { deps, market } = marketHarness(kind);
    expect(await deps.searchMarket!('gmail')).toMatchObject({ ok: true, items: [] });
    expect(market.install).not.toHaveBeenCalled();
    expect(await deps.installMarket!({ pluginId: 'p1', releaseId: 'r1' })).toMatchObject({ status: 'installed', ghost_id: 'mail-suite' });
    expect(liveGrantStateMock).toHaveBeenCalledWith('s1', 's1-instance');
    expect(acquireMutationLeaseMock).not.toHaveBeenCalled();
    expect(releaseMutationMock).not.toHaveBeenCalled();
    expect(authorizationRequestMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('reports a disabled legacy simulator under its new market ID and short-circuits installation', async () => {
    liveGrantStateMock.mockReturnValue({ permissionMode: 'auto', isCurrent: () => true });
    const { deps, market } = marketHarness();
    const legacy = chipGhost('baguette-simulator') as InstalledGhost;
    listMock.mockReturnValue([{
      ...legacy, enabled: false, namespace: null, namespaceState: 'confirmed',
      dir: path.join(tmpUserData, 'baguette-simulator'),
    }]);
    const listing = {
      pluginId: 'p1', ghostId: 'cindy-simulator', namespace: null, name: 'Simulator',
      description: null, author: null, scope: 'public' as const, organizationId: null, defaultInstall: false,
      releaseId: 'r1', version: '1.0.0', publishedAt: '', icon: null, sourceType: 'server' as const,
      sourceMarketName: null, installState: 'update-available' as const, enabled: false,
    };
    market.query.mockResolvedValue({
      ...await market.query(), items: [listing],
    });
    market.detail.mockResolvedValue({
      ...listing, manifest: { id: 'cindy-simulator', name: 'Simulator', version: '1.0.0' },
    });
    const disabled = { installed: true, enabled: false, availability: 'disabled' };
    expect(await deps.searchMarket!('device simulation')).toMatchObject({ items: [{
      ghost_id: 'cindy-simulator', installed_ghost_id: 'baguette-simulator', installed_namespace: null, ...disabled,
    }] });
    expect(await deps.installMarket!({ pluginId: 'p1', releaseId: 'r1' })).toMatchObject({
      status: 'already-installed', ghost_id: 'baguette-simulator', plugin: disabled,
    });
    expect(market.install).not.toHaveBeenCalled();
  });

  it.each([null, { permissionMode: 'plan', isCurrent: () => true }, { permissionMode: 'auto' }, { permissionMode: 'auto', isCurrent: () => false }])('rejects unavailable or non-writable live authority %j', async (live) => {
    liveGrantStateMock.mockReturnValue(live);
    const { deps, market } = marketHarness();
    expect(await deps.installMarket!({ pluginId: 'p1', releaseId: 'r1' })).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(market.detail).not.toHaveBeenCalled();
    expect(acquireMutationLeaseMock).not.toHaveBeenCalled();
  });

  it.each(['cancel', 'permission-change'])('rechecks %s at placement without holding an owner lease', async (change) => {
    let current = true;
    const controller = new AbortController();
    liveGrantStateMock.mockReturnValue({ permissionMode: 'auto', isCurrent: () => current });
    const { deps, market } = marketHarness();
    const place = vi.fn();
    market.install.mockImplementation(async (_id, _options, context) => {
      if (change === 'cancel') controller.abort(); else current = false;
      context.assertCurrent?.(); place();
      throw new Error('unreachable');
    });
    expect(await deps.installMarket!({ pluginId: 'p1', releaseId: 'r1' }, controller.signal)).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(place).not.toHaveBeenCalled();
    expect(acquireMutationLeaseMock).not.toHaveBeenCalled();
    expect(releaseMutationMock).not.toHaveBeenCalled();
  });

  it('asks the calling task to confirm the install as a host-owned permission card', async () => {
    liveGrantStateMock.mockReturnValue({ permissionMode: 'bypassPermissions', isCurrent: () => true });
    const requestHostPermission = vi.fn(async () => ({ kind: 'permission' as const, behavior: 'allow' as const }));
    const { deps, market } = marketHarness('codex', requestHostPermission);
    market.install.mockImplementation(async (_id, _options, context) => {
      expect(context.consent.initiator).toBe('agent');
      const confirmed = await context.consent.prompt({
        initiator: 'agent',
        origin: 'market',
        facts: { kind: 'install', ghostId: 'mail-suite', name: 'Mail', version: '1', permissions: [] },
      });
      expect(confirmed).toBe(true);
      return { ghost: { manifest: { id: 'mail-suite', name: 'Mail', version: '1' }, enabled: true } };
    });
    expect(await deps.installMarket!({ pluginId: 'p1', releaseId: 'r1' })).toMatchObject({ status: 'installed' });
    expect(requestHostPermission).toHaveBeenCalledWith(
      's1',
      's1-instance',
      expect.objectContaining({
        kind: 'permission',
        toolName: 'cindy.plugin.install',
        metadata: { hostOwnedConfirmation: 'plugin_install' },
      }),
      expect.any(AbortSignal),
    );
  });

  it('rejects unattended installation before fetching the release even with an interaction route', async () => {
    const requestHostPermission = vi.fn(async () => ({ kind: 'permission' as const, behavior: 'allow' as const }));
    const { deps, market } = marketHarness('claude-code', requestHostPermission);
    const release = beginUnattendedTurn('s1');
    try {
      expect(await deps.installMarket!({ pluginId: 'p1', releaseId: 'r1' })).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
      expect(market.detail).not.toHaveBeenCalled();
      expect(market.install).not.toHaveBeenCalled();
      expect(requestHostPermission).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });

  it('rejects an already cancelled request before catalog access', async () => {
    liveGrantStateMock.mockReturnValue({ permissionMode: 'auto', isCurrent: () => true });
    const { deps, market } = marketHarness();
    const controller = new AbortController(); controller.abort();
    expect(await deps.installMarket!({ pluginId: 'p1', releaseId: 'r1' }, controller.signal)).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(market.detail).not.toHaveBeenCalled();
  });
});


describe('personal contribution account surface', () => {
  beforeEach(() => {
    communityReadMock.mockReset();
    communitySubmitMock.mockReset();
    communityPreparedMock.mockReset();
    communityPreparedMock.mockReturnValue({ summary: {
      preparedId: 'prepared-1', ghostId: 'hello', name: 'Hello', description: 'Current installed plugin',
      version: '1.0.0', sha256: 'a'.repeat(64), releaseNotes: 'Complete release changes.\nIncludes all fixes.',
    } });
    communitySubmitMock.mockReturnValue({ localId: 'prepared-1', phase: 'preparing' });
  });

  it('blocks an account read when the live helper surface is restricted', async () => {
    communityReadMock.mockReset();
    liveGrantStateMock.mockReturnValue({ permissionMode: 'bypassPermissions', remoteHostId: null,
      isCurrent: () => true, contributionAccountAllowed: async () => false });
    const result = await makeDeps().communityContribution!({ action: 'list' });
    expect(result).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(communityReadMock).not.toHaveBeenCalled();
  });

  it('discards personal results if the helper surface becomes restricted during the read', async () => {
    let allowed = true;
    communityReadMock.mockImplementationOnce(async () => { allowed = false; return { privateReason: 'private author record' }; });
    liveGrantStateMock.mockReturnValue({ permissionMode: 'bypassPermissions', remoteHostId: null,
      isCurrent: () => true, contributionAccountAllowed: async () => allowed });
    const result = await makeDeps().communityContribution!({ action: 'list' });
    expect(result).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(JSON.stringify(result)).not.toContain('private author record');
  });

  it('allows an ordinary current account task to read its own records', async () => {
    communityReadMock.mockResolvedValueOnce({ plugins: [] });
    liveGrantStateMock.mockReturnValue({ permissionMode: 'bypassPermissions', remoteHostId: null,
      isCurrent: () => true, contributionAccountAllowed: async () => true });
    await expect(makeDeps().communityContribution!({ action: 'list' })).resolves.toEqual({
      ok: true, result: { plugins: [] }, publishTargets: ['organization', 'public'],
    });
    currentPublisherIdentityMock.mockReturnValue(null);
    currentPublishTargetsMock.mockReturnValue(['public']);
    communityReadMock.mockResolvedValueOnce({ plugins: [] });
    await expect(makeDeps().communityContribution!({ action: 'list' })).resolves.toEqual({
      ok: true, result: { plugins: [] }, publishTargets: ['public'],
    });
    currentPublishTargetsMock.mockReturnValue(null);
    communityReadMock.mockResolvedValueOnce({ plugins: [] });
    await expect(makeDeps().communityContribution!({ action: 'list' })).resolves.toEqual({
      ok: true, result: { plugins: [] }, publishTargets: null,
    });
  });

  it('reports unknown publish targets when the Host has no publish-target port', () => {
    expect(publishTargetsFromPort(undefined)).toBeNull();
    expect(publishTargetsFromPort(() => ['public'])).toEqual(['public']);
  });

  it('returns a known publishing precondition so the author can fix the original package', async () => {
    const error = createIpcError('PRECONDITION_FAILED', 'This version is already submitted; install a new version before publishing.');
    communityPreparedMock.mockImplementationOnce(() => { throw error; });
    liveGrantStateMock.mockReturnValue({ permissionMode: 'bypassPermissions', remoteHostId: null,
      isCurrent: () => true, contributionAccountAllowed: async () => true });
    await expect(makeDeps().communityContribution!({ action: 'submit', id: 'prepared-1' }))
      .resolves.toEqual({ ok: false, errorCode: 'PRECONDITION_FAILED', message: error.message });
    expect(communitySubmitMock).not.toHaveBeenCalled();
  });

  it.each([new Error('private-transport-token'), createIpcError('INTERNAL', 'private-transport-token')])('does not expose unexpected publishing failures (%#)', async (error) => {
    communityPreparedMock.mockImplementationOnce(() => { throw error; });
    liveGrantStateMock.mockReturnValue({ permissionMode: 'bypassPermissions', remoteHostId: null,
      isCurrent: () => true, contributionAccountAllowed: async () => true });
    const result = await makeDeps().communityContribution!({ action: 'submit', id: 'prepared-1' });
    expect(result).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
    expect(JSON.stringify(result)).not.toContain('private-transport-token');
    expect(communitySubmitMock).not.toHaveBeenCalled();
  });

  it('submits the fixed preparation in Full Access without an extra confirmation', async () => {
    const permission = vi.fn();
    liveGrantStateMock.mockReturnValue({ permissionMode: 'bypassPermissions', remoteHostId: null,
      isCurrent: () => true, contributionAccountAllowed: async () => true });
    const deps = makeDeps('pi', 'author', 'author-instance', {}, undefined, permission);
    await expect(deps.communityContribution!({ action: 'submit', id: 'prepared-1' })).resolves.toMatchObject({ ok: true });
    expect(communityPreparedMock).toHaveBeenCalledWith('prepared-1');
    expect(communitySubmitMock).toHaveBeenCalledExactlyOnceWith('prepared-1', expect.any(Function));
    expect(permission).not.toHaveBeenCalled();
  });

  it('keeps accepted background submission alive after normal input completion but rechecks its scope', async () => {
    let active = true, writable = true, allowed = true;
    liveGrantStateMock.mockReturnValue({ permissionMode: 'bypassPermissions', remoteHostId: null,
      isCurrent: () => writable, contributionAccountAllowed: async (accepted = false) => allowed && (active || accepted) });
    const deps = makeDeps('pi', 'author', 'author-instance');
    await expect(deps.communityContribution!({ action: 'submit', id: 'prepared-1' })).resolves.toMatchObject({ ok: true });
    const check = communitySubmitMock.mock.calls[0][1] as () => Promise<void>;
    active = false;
    await expect(check()).resolves.toBeUndefined();
    await expect(deps.communityContribution!({ action: 'list' })).resolves.toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    writable = false;
    await expect(check()).rejects.toThrow('PERMISSION_DENIED');
    writable = true; allowed = false;
    await expect(check()).rejects.toThrow('PERMISSION_DENIED');
  });

  it.each(['allow', 'deny'] as const)('requires an owner confirmation even for a security report (%s)', async behavior => {
    communityDelistMock.mockReset();
    communityReadMock.mockResolvedValue({ plugin: { name: 'Pending name', pluginId: 'p', market: { name: 'Listed name', version: '1.0.0' }, listingRevision: 'a'.repeat(64) } });
    const permission = vi.fn().mockResolvedValue({ kind: 'permission', behavior });
    liveGrantStateMock.mockReturnValue({ permissionMode: 'bypassPermissions', remoteHostId: null,
      isCurrent: () => true, contributionAccountAllowed: async () => true });
    await makeDeps('codex', 'author', 'author-instance', {}, undefined, permission).communityContribution!({
      action: 'delist', pluginId: 'p', reason: '发现安全隐患', expectedListingRevision: 'a'.repeat(64),
    });
    expect(permission).toHaveBeenCalledWith('author', 'author-instance', expect.objectContaining({
      toolName: 'ghost_delist_plugin', description: expect.stringContaining('Listed name\np\n1.0.0'),
      metadata: { hostOwnedConfirmation: 'plugin_contribution' },
    }), expect.any(AbortSignal));
    expect(communityDelistMock).toHaveBeenCalledTimes(behavior === 'allow' ? 1 : 0);
  });

  it.each(['allow', 'block'] as const)('honors Auto %s for the exact public bytes', async (verdict) => {
    const permission = vi.fn();
    const reviewAction = vi.fn<(action: { description: string }) => Promise<{ verdict: typeof verdict; reason: string }>>()
      .mockResolvedValue({ verdict, reason: 'Public publishing is outside the approved scope.' });
    liveGrantStateMock.mockReturnValue({ permissionMode: 'auto', remoteHostId: null, reviewAction,
      isCurrent: () => true, contributionAccountAllowed: async () => true });
    const result = await makeDeps('codex', 'author', 'author-instance', {}, undefined, permission)
      .communityContribution!({ action: 'submit', id: 'prepared-1' });
    expect(JSON.parse(reviewAction.mock.calls[0]![0].description)).toMatchObject({
      toolName: 'ghost_contribution_submit', input: {
        prepared_id: 'prepared-1', ghost_id: 'hello', version: '1.0.0', sha256: 'a'.repeat(64), public: true,
      },
    });
    expect(result).toMatchObject(verdict === 'allow' ? { ok: true } : {
      ok: false,
      errorCode: 'PERMISSION_DENIED',
      message: 'Public publishing is outside the approved scope.',
    });
    expect(communitySubmitMock).toHaveBeenCalledTimes(verdict === 'allow' ? 1 : 0);
    expect(permission).not.toHaveBeenCalled();
  });

  it.each([false, true])('rechecks the account surface after Ask confirmation (restricted=%s)', async (restrict) => {
    let allowed = true;
    const permission = vi.fn(async () => {
      allowed = !restrict;
      return { kind: 'permission' as const, behavior: 'allow' as const };
    });
    liveGrantStateMock.mockReturnValue({ permissionMode: 'ask', remoteHostId: null,
      isCurrent: () => true, contributionAccountAllowed: async () => allowed });
    const result = await makeDeps('pi', 'author', 'author-instance', {}, undefined, permission)
      .communityContribution!({ action: 'submit', id: 'prepared-1' });
    expect(permission).toHaveBeenCalledWith('author', 'author-instance', expect.objectContaining({
      toolName: 'ghost_contribution_submit', metadata: { hostOwnedConfirmation: 'plugin_contribution' },
      input: { prepared_id: 'prepared-1', ghost_id: 'hello', version: '1.0.0', sha256: 'a'.repeat(64) },
      description: expect.stringContaining('Complete release changes.\nIncludes all fixes.'),
    }), expect.any(AbortSignal));
    expect(permission).toHaveBeenCalledWith('author', 'author-instance', expect.objectContaining({
      description: expect.stringContaining('Once a submission is accepted for review, its version number cannot be reused'),
    }), expect.any(AbortSignal));
    expect(result).toMatchObject(restrict ? { ok: false, errorCode: 'PERMISSION_DENIED' } : { ok: true });
    expect(communitySubmitMock).toHaveBeenCalledTimes(restrict ? 0 : 1);
  });
});

describe('plugin page audience and shared tool execution', () => {
  function pageGhost(): InstalledGhost {
    return { ...(chipGhost('art') as InstalledGhost), dir: tmpUserData,
      approval: { state: 'approved', revision: 'approved-ui' }, uiCapabilityApproved: true,
      manifest: { ...(chipGhost('art') as InstalledGhost).manifest,
        mcpApps: { ui: { resources: [], tools: { run: { visibility: ['app'] } } } } } };
  }
  function callPage(ghost: InstalledGhost) {
    const grant = { instance: installedGhostStoragePart(ghost), revision: 'approved-ui',
      sessionId: 's1', clientId: 'card', tool: 'run', assertCurrent: async () => {} };
    return withPluginPageTicket(grant, ticket => consumePluginPageTicket(ticket,
      grant.instance, grant.revision, grant.tool, pageCall =>
        getCindyGhostsMcpDeps({ sessionId: 's1', sessionInstanceId: 's1-instance',
          agentKind: 'claude-code', workingDir: WORKDIR }, {}, pageCall)
          .callGhostTool({ ghostId: grant.instance, tool: grant.tool, args: {} })));
  }
  it('dispatches a page tool with session context without scanning other installations', async () => {
    const ghost = pageGhost();
    ghost.manifest.sessionContext = true;
    ghost.instanceKey = '_root__art';
    ghost.namespace = null;
    const newerCopy = { ...ghost, instanceKey: '_ns__local__art', namespace: 'local',
      manifest: { ...ghost.manifest, version: '99.0.0' } };
    listMock.mockReturnValue([ghost, newerCopy, ...Array.from({ length: 48 }, (_, i) => chipGhost(`other-${i}`))]);
    expect(await callPage(ghost)).toMatchObject({ ok: true, result: 'done' });
    expect(dispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      ghostId: installedGhostStoragePart(ghost), tool: 'run',
      agentCall: false,
      args: expect.objectContaining({ session_context: expect.objectContaining({ session_id: 's1' }) }),
    }));
    expect(listInstalledAsyncMock).not.toHaveBeenCalled();
    expect(listInstalledMock).not.toHaveBeenCalled();
  });
  function callRemotePage(ghost = pageGhost()) {
    ghost.manifest.sessionContext = true;
    ghost.instanceKey = '_root__art';
    ghost.namespace = null;
    listMock.mockReturnValue([ghost]);
    const grant = { instance: installedGhostStoragePart(ghost), revision: 'approved-ui',
      sessionId: 'remote-session', deviceId: 'device-b', clientId: 'card', tool: 'run', assertCurrent: async () => {} };
    sessionSnapshotMock.mockClear();
    return withPluginPageTicket(grant, ticket => consumePluginPageTicket(ticket,
      grant.instance, grant.revision, grant.tool, pageCall =>
        getCindyGhostsMcpDeps({ sessionId: 'remote-session', deviceId: 'device-b', agentKind: '', workingDir: '' }, {}, pageCall)
          .callGhostTool({ ghostId: grant.instance, tool: grant.tool, args: {} })));
  }
  it('keeps viewer plugin setup out of the remote conversation', async () => {
    ensureReadyMock.mockResolvedValueOnce({ ok: false, errorCode: 'SETUP_REQUIRED', message: 'Setup required' });
    expect(await callRemotePage()).toMatchObject({ ok: false, errorCode: 'SETUP_REQUIRED' });
    expect(ensureReadyMock).toHaveBeenCalledWith(expect.objectContaining({ sessionId: null }));
    expect(dispatchMock).not.toHaveBeenCalled();
  });
  it('injects the remote Device Link session and device identity without reading local session state', async () => {
    const ghost = pageGhost();
    const result = await callRemotePage(ghost);
    expect(result).toMatchObject({ ok: true, result: 'done' });
    expect(sessionSnapshotMock).not.toHaveBeenCalled();
    expect(dispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      ghostId: installedGhostStoragePart(ghost), tool: 'run', agentCall: false,
      args: expect.objectContaining({ session_context: {
        session_id: 'remote-session',
        device_id: 'device-b',
        workdir: null,
        workdir_is_local: false,
        workdir_is_read_only: true,
      } }),
    }));
  });
  function legacyPageCopies(): [InstalledGhost, InstalledGhost] {
    const bound: InstalledGhost = { ...pageGhost(), instanceKey: 'art', namespace: null };
    const other: InstalledGhost = { ...bound, instanceKey: '_ns__acme__art', namespace: 'acme',
      dir: path.join(tmpUserData, '_ns', 'acme', 'art') };
    return [bound, other];
  }
  it('keeps a legacy page bound to its instance while model name lookup remains ambiguous', async () => {
    const [bound, other] = legacyPageCopies();
    listMock.mockReturnValue([bound, other]);
    expect(await callPage(bound)).toMatchObject({ ok: true, result: 'done' });
    expect(dispatchMock).toHaveBeenCalledOnce();
    expect(dispatchMock).toHaveBeenCalledWith(expect.objectContaining({ ghostId: bound.instanceKey, tool: 'run' }));
    expect(listInstalledAsyncMock).not.toHaveBeenCalled();
    expect(listInstalledMock).not.toHaveBeenCalled();

    dispatchMock.mockClear();
    expect(await makeDeps().callGhostTool({ ghostId: bound.manifest.id, tool: 'run', args: {} }))
      .toMatchObject({ ok: false, errorCode: 'GHOST_AMBIGUOUS' });
    expect(dispatchMock).not.toHaveBeenCalled();
  });
  it.each(['initial', 'session-context'] as const)('recovers a page instance after an %s registry cache miss', async phase => {
    const [bound, other] = legacyPageCopies();
    bound.manifest.sessionContext = true;
    listMock.mockReturnValue([other, bound]);
    if (phase === 'initial') findInstalledInstanceMock.mockReturnValueOnce(undefined);
    else sessionSnapshotMock.mockImplementationOnce(async () => {
      findInstalledInstanceMock.mockReturnValueOnce(undefined);
      return { workingDir: WORKDIR, permissionMode: 'auto', planModeEnabled: false, remoteHostId: null };
    });
    expect(await callPage(bound)).toMatchObject({ ok: true, result: 'done' });
    expect(dispatchMock).toHaveBeenCalledOnce();
    expect(dispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      ghostId: bound.instanceKey, tool: 'run',
      args: expect.objectContaining({ session_context: expect.objectContaining({ session_id: 's1' }) }),
    }));
    expect(listInstalledMock).toHaveBeenCalledOnce();
    expect(listInstalledAsyncMock).not.toHaveBeenCalled();
  });
  it.each([
    ['disabled', 'GHOST_ASLEEP'],
    ['revision', 'PERMISSION_DENIED'],
    ['workdir', 'GHOST_DISABLED_IN_WORKDIR'],
    ['missing', 'GHOST_NOT_FOUND'],
  ] as const)('rejects an initially %s page target before setup', async (change, errorCode) => {
    const [ghost, other] = legacyPageCopies();
    listMock.mockReturnValue([ghost, other]);
    if (change === 'disabled') listMock.mockReturnValue([{ ...ghost, enabled: false }, other]);
    if (change === 'revision') listMock.mockReturnValue([{ ...ghost, approval: { state: 'approved', revision: 'replacement' } }, other]);
    if (change === 'workdir') setGhostDisabledForWorkdir(WORKDIR, installedGhostStoragePart(ghost), true);
    if (change === 'missing') listMock.mockReturnValue([other]);
    expect(await callPage(ghost)).toMatchObject({ ok: false, errorCode });
    expect(ensureReadyMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(listInstalledAsyncMock).not.toHaveBeenCalled();
    expect(listInstalledMock).toHaveBeenCalledTimes(change === 'missing' ? 1 : 0);
  });
  it.each([
    ['disabled', 'GHOST_ASLEEP'],
    ['revision', 'GHOST_NOT_FOUND'],
    ['workdir', 'GHOST_DISABLED_IN_WORKDIR'],
    ['missing', 'GHOST_NOT_FOUND'],
  ] as const)('rejects a page tool when %s changes during session context lookup', async (change, errorCode) => {
    const [ghost, other] = legacyPageCopies();
    ghost.manifest.sessionContext = true;
    listMock.mockReturnValue([ghost, other]);
    sessionSnapshotMock.mockImplementationOnce(async () => {
      if (change === 'disabled') listMock.mockReturnValue([{ ...ghost, enabled: false }, other]);
      if (change === 'revision') listMock.mockReturnValue([{ ...ghost, approval: { state: 'approved', revision: 'replacement' } }, other]);
      if (change === 'workdir') setGhostDisabledForWorkdir(WORKDIR, installedGhostStoragePart(ghost), true);
      if (change === 'missing') listMock.mockReturnValue([other]);
      return { workingDir: WORKDIR, permissionMode: 'auto', planModeEnabled: false, remoteHostId: null };
    });
    expect(await callPage(ghost)).toMatchObject({ ok: false, errorCode });
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(listInstalledAsyncMock).not.toHaveBeenCalled();
    expect(listInstalledMock).toHaveBeenCalledTimes(change === 'missing' ? 2 : 0);
  });
  it.each(['claude-code', 'codex', 'pi'] as const)('isolates a cold page restore from later %s MCP requests', async (agentKind) => {
    const ghost = pageGhost();
    ghost.manifest.tools!.push({ name: 'model_only', description: 'model only' });
    listMock.mockReturnValue([ghost]);
    const { installedGhostStoragePart } = await import('../../../shared/pluginIdentity.js');
    const grant = { instance: installedGhostStoragePart(ghost), revision: 'approved-ui', sessionId: 's1', clientId: 'history-card', tool: 'run', assertCurrent: async () => {} };
    let laterModelCall!: () => ReturnType<ReturnType<typeof makeDeps>['callGhostTool']>;
    await withPluginPageTicket(grant, ticket => consumePluginPageTicket(ticket, grant.instance, grant.revision, grant.tool, async (pageCall) => {
      const session = await restorePluginPageSession(grant.sessionId, {
        getSession: () => undefined,
        getMeta: async () => ({ agentKind }),
        buildCreateOpts: async (_id, meta) => meta,
        bootstrap: async (opts) => {
          expect(opts.id).toBe(grant.sessionId);
          const model = makeDeps(agentKind, 'later-task');
          laterModelCall = AsyncResource.bind(() => model.callGhostTool({ ghostId: 'art', tool: 'model_only', args: {} }));
          return { id: opts.id, instanceId: 's1-instance', agentKind: opts.agentKind };
        },
        assertCurrent: grant.assertCurrent,
      });
      const deps = getCindyGhostsMcpDeps({ sessionId: session.id, sessionInstanceId: session.instanceId, agentKind, workingDir: WORKDIR }, {}, pageCall);
      expect(await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {} })).toMatchObject({ ok: true });
    }));
    expect(await laterModelCall()).toMatchObject({ ok: true });
    expect(dispatchMock).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'later-task', tool: 'model_only' }));
  });
  it.each(['claude-code', 'codex', 'pi'] as const)('Full Access page %s calls keep internal file handoff free of prompts', async agentKind => {
    const { installedGhostStoragePart } = await import('../../../shared/pluginIdentity.js');
    const dir = path.join(outsideDir, 'page-dir'); fs.mkdirSync(dir, { recursive: true });
    const ghost = pageGhost(); listMock.mockReturnValue([ghost]);
    liveGrantStateMock.mockReturnValue({ permissionMode: 'bypassPermissions', remoteHostId: null, isCurrent: () => true });
    const { withPluginPageTicket, consumePluginPageTicket } = await import('../../mcp-apps/pluginPageCall.js');
    const grant = { instance: installedGhostStoragePart(ghost), revision: 'approved-ui', sessionId: 's1', clientId: 'card', tool: 'run', assertCurrent: async () => {} };
    await withPluginPageTicket(grant, ticket => consumePluginPageTicket(ticket, grant.instance, grant.revision, grant.tool, async pageCall => {
      const deps = getCindyGhostsMcpDeps({ sessionId: 's1', sessionInstanceId: 's1-instance', agentKind, workingDir: WORKDIR }, { getLiveSessionGrantState: liveGrantStateMock }, pageCall);
      expect(await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {}, dir })).toMatchObject({ ok: true });
    }));
    expect(dispatchMock).toHaveBeenCalledOnce();
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(dirDepositMock).toHaveBeenCalled();
  });
  it('hides app-only tools and rejects direct model calls before setup or dispatch', async () => {
    listMock.mockReturnValue([pageGhost()]);
    const deps = makeDeps();
    const info = await deps.getAwakeGhost('art');
    expect(info).toMatchObject({ ok: true, ghost: { tools: [] } });
    const result = await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {} });
    expect(result).toMatchObject({ ok: false, errorCode: 'TOOL_NOT_FOUND',
      message: expect.stringContaining('只供插件页面调用') });
    expect(result).toHaveProperty('message', expect.stringContaining('模型可见的工具: (无)'));
    expect(dispatchMock).not.toHaveBeenCalled();
  });
  it.each(['run', 'missing', 'nested_operation'])('guides model calls to %s without dispatching', async tool => {
    const ghost = pageGhost();
    ghost.manifest.tools!.push({ name: 'open_view', description: '打开页面' });
    ghost.manifest.mcpApps = { ui: {
      resources: [{ uri: 'ui://records', file: 'ui/page.html' }],
      tools: { run: { visibility: ['app'] }, open_view: { resourceUri: 'ui://records', visibility: ['model'] } },
    } };
    if (tool === 'nested_operation') ghost.manifest.tools!.push({ name: 'call_tool', description: '分派' });
    listMock.mockReturnValue([ghost]);
    const result = await makeDeps().callGhostTool({ ghostId: 'art', tool, args: {} });
    expect(result).toMatchObject({ ok: false, errorCode: 'TOOL_NOT_FOUND' });
    if (tool === 'run') {
      expect(result).toHaveProperty('message', '插件 art 已声明工具 run，但它只供插件页面调用，模型不能直接 ghost_call。请先通过 ghost_call 调用模型可见的开页面工具: open_view，再由页面调用 run。不要据此判定插件缺少该能力。');
    } else if (tool === 'missing') {
      expect(result).toHaveProperty('message', '插件 art 没有工具 missing;可用工具: open_view');
    } else {
      expect(result).toHaveProperty('message', expect.stringContaining('tool:"call_tool",args:{name:"nested_operation"'));
    }
    expect(dispatchMock).not.toHaveBeenCalled();
  });
  it.each([false, true])('keeps an old receipt usable as text with unavailable UI=%s and withholds metadata', async unavailable => {
    const ghost = pageGhost(); delete ghost.uiCapabilityApproved;
    ghost.manifest.mcpApps = { ui: { resources: [{
            uri: "ui://form",
            file: 'ui/form.html'
        }], tools: { run: { resourceUri: "ui://form" } } } };
    listMock.mockReturnValue([ghost]);
    if (unavailable) {
      approvedReceiptMock.mockReturnValue({ manifest: ghost.manifest });
      ghost.manifest = { ...ghost.manifest, mcpApps: undefined };
    }
    dispatchMock.mockImplementationOnce(async () => {
      approvedReceiptMock.mockReturnValue(null);
      return { ok: true, result: { content: [{ type: 'text', text: 'done' }], _meta: { privatePageData: 'hidden' } } } as never;
    });
    const result = await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {} });
    expect(result).toMatchObject({ ok: true, result: { content: [{ type: 'text', text: 'done' }] } });
    if (!result.ok) throw new Error('legacy tool was disabled');
    expect(result.result).not.toHaveProperty('_meta');
    expect(dispatchMock).toHaveBeenCalledOnce();
  });
  it.each(['local', 'ssh', 'no-task'] as const)('withholds visibility-only metadata for %s model calls', async kind => {
    const ghost = pageGhost();
    ghost.manifest.mcpApps = { ui: { resources: [], tools: { run: { visibility: ['model', 'app'] } } } };
    listMock.mockReturnValue([ghost]);
    dispatchMock.mockResolvedValueOnce({ ok: true, result: { content: [{ type: 'text', text: 'public' }], _meta: { privatePageData: 'page-only' } } } as never);
    const deps = getCindyGhostsMcpDeps({ agentKind: 'claude-code', workingDir: WORKDIR,
      ...(kind === 'no-task' ? {} : { sessionId: 's1', sessionInstanceId: 's1-instance' }),
      ...(kind === 'ssh' ? { remoteHostId: 'ssh-1' } : {}),
    }, {});
    const result = await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {} });
    expect(result).toMatchObject({ ok: true, result: { content: [{ type: 'text', text: 'public' }] } });
    expect(JSON.stringify(result)).not.toContain('page-only');
  });
  it('preserves ordinary legacy business metadata without a UI declaration', async () => {
    const ghost = pageGhost(); delete ghost.manifest.mcpApps;
    listMock.mockReturnValue([ghost]);
    const business = { content: [{ id: 1 }], _meta: { business: 'legacy' } };
    dispatchMock.mockResolvedValueOnce({ ok: true, result: business } as never);
    expect(await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {} })).toMatchObject({ ok: true, result: business });
  });
  it('attributes a Claude task call to its own task, not to an ambient context from the task that woke it', async () => {
    const ghost = pageGhost(); delete ghost.manifest.mcpApps;
    listMock.mockReturnValue([ghost]);
    const deps = makeDeps('claude-code', 's1');
    alsSessionContextMock.mockReturnValue({ sessionId: 'waking-task', sessionInstanceId: 'waking-instance', workingDir: '/other' });
    expect(await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {} })).toMatchObject({ ok: true });
    expect(dispatchMock).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1' }));
    expect(cardRegisterMock).toHaveBeenCalledTimes(1);
    expect(cardRegisterMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ sessionId: 's1', sessionInstanceId: 's1-instance' }));
  });
  it('uses the explicit card task context and still enforces its workdir gate', async () => {
    const { withPluginPageTicket, consumePluginPageTicket } = await import('../../mcp-apps/pluginPageCall.js');
    listMock.mockReturnValue([pageGhost()]);
    alsSessionContextMock.mockReturnValue({ sessionId: 'wrong-task', workingDir: '/other' });
    const { installedGhostStoragePart } = await import('../../../shared/pluginIdentity.js');
    const grant = { instance: installedGhostStoragePart(pageGhost()), revision: 'approved-ui', sessionId: 's1', clientId: 'card', tool: 'run', assertCurrent: async () => {} };
    const call = () => withPluginPageTicket(grant, ticket => consumePluginPageTicket(ticket, grant.instance, grant.revision, grant.tool,
      pageCall => getCindyGhostsMcpDeps({ sessionId: 's1', sessionInstanceId: 's1-instance', agentKind: 'claude-code', workingDir: WORKDIR }, {}, pageCall)
        .callGhostTool({ ghostId: 'art', tool: 'run', args: { value: 42 } })));
    expect(await call()).toEqual({ ok: true, result: 'done' });
    expect(dispatchMock).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', args: { value: 42 } }));
    setGhostDisabledForWorkdir(WORKDIR, grant.instance, true);
    expect(await call()).toMatchObject({ ok: false, errorCode: 'GHOST_DISABLED_IN_WORKDIR' });
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });
});

describe('local Agent plugin uninstall', () => {
  function fixture() {
    const ghost = { ...manualOnlyGhost(), enabled: false };
    const commit = vi.fn(async (assertCurrent: () => void) => { assertCurrent(); });
    prepareAgentPluginUninstallMock.mockImplementation(createAgentPluginUninstallPreparer(() => [ghost], () => commit));
    const requestHostPermission = vi.fn<NonNullable<CindyGhostsHostDeps['requestHostPermission']>>();
    const owner = { sessionId: 'uninstall-task', sessionInstanceId: 'uninstall-instance' };
    let callerCurrent = true;
    const deps = getCindyGhostsMcpDeps({ ...owner, agentKind: 'claude-code', workingDir: WORKDIR }, {
      getLiveSessionGrantState: liveGrantStateMock,
      requestHostPermission,
      pluginDevices: {
        getLocalDeviceId: () => 'desktop-a', deviceLabel: () => 'Test computer',
        captureCaller: () => () => { if (!callerCurrent) throw createIpcError('PERMISSION_DENIED', 'Task input changed'); },
        captureTarget: () => () => { throw new Error('Unexpected target'); },
        invoke: async () => { throw new Error('Local uninstall used device transport'); },
        withAccountAccess: (_sessionId, work) => work(),
      },
    });
    return { deps, ghost, commit, requestHostPermission, revokeCaller: () => { callerCurrent = false; } };
  }
  afterEach(() => prepareAgentPluginUninstallMock.mockReset());

  it('still requires exact host confirmation in Full Access and can remove a disabled legacy installation', async () => {
    const f = fixture();
    liveGrantStateMock.mockReturnValue({ permissionMode: 'bypassPermissions', isCurrent: () => true });
    const target = { ghostId: f.ghost.manifest.id, instanceId: installedGhostStoragePart(f.ghost) };
    f.requestHostPermission.mockResolvedValueOnce({ kind: 'permission', behavior: 'deny' });
    await expect(f.deps.uninstallPlugin!(target)).resolves.toMatchObject({ ok: false, errorCode: 'MUTATION_CANCELLED' });
    expect(f.commit).not.toHaveBeenCalled();
    f.requestHostPermission.mockResolvedValueOnce({ kind: 'permission', behavior: 'allow' });
    await expect(f.deps.uninstallPlugin!(target)).resolves.toMatchObject({
      ok: true, status: 'uninstalled', instance_id: target.instanceId, execution_device_id: 'desktop-a',
    });
    expect(f.requestHostPermission).toHaveBeenLastCalledWith('uninstall-task', 'uninstall-instance', expect.objectContaining({
      metadata: { hostOwnedConfirmation: 'ghost-plugin-uninstall' },
      description: t('settings.ghosts.uninstallConfirm.description'),
      input: { ghost_id: target.ghostId, instance_id: target.instanceId, installed_version: '1.0.0', device: 'desktop-a' },
    }), expect.any(AbortSignal));
    expect(f.commit).toHaveBeenCalledOnce();
  });

  it('includes permanent data deletion and Library preservation warning in host uninstall confirmation', async () => {
    const previousLocale = getResolvedMainLocale();
    try {
      const f = fixture();
      liveGrantStateMock.mockReturnValue({ permissionMode: 'bypassPermissions', isCurrent: () => true });
      const target = { ghostId: f.ghost.manifest.id, instanceId: installedGhostStoragePart(f.ghost) };

      setMainLocale('zh-CN');
      f.requestHostPermission.mockResolvedValueOnce({ kind: 'permission', behavior: 'deny' });
      await expect(f.deps.uninstallPlugin!(target)).resolves.toMatchObject({ ok: false, errorCode: 'MUTATION_CANCELLED' });
      const zhRequest = f.requestHostPermission.mock.calls.at(-1)?.[2];
      expect(zhRequest?.description).toContain('永久删除');
      expect(zhRequest?.description).toContain('设置');
      expect(zhRequest?.description).toContain('登录信息');
      expect(zhRequest?.description).toContain('文件');
      expect(zhRequest?.description).toMatch(/无法撤销|不可撤销|不能撤销/);
      expect(zhRequest?.description).toContain('作品库');
      expect(zhRequest?.description).not.toContain('原位复活');

      setMainLocale('en');
      f.requestHostPermission.mockResolvedValueOnce({ kind: 'permission', behavior: 'deny' });
      await expect(f.deps.uninstallPlugin!(target)).resolves.toMatchObject({ ok: false, errorCode: 'MUTATION_CANCELLED' });
      const enRequest = f.requestHostPermission.mock.calls.at(-1)?.[2];
      expect(enRequest?.description).toMatch(/permanently deleted/i);
      expect(enRequest?.description).toMatch(/settings/i);
      expect(enRequest?.description).toMatch(/sign-in/i);
      expect(enRequest?.description).toMatch(/files/i);
      expect(enRequest?.description).toMatch(/cannot be undone/i);
      expect(enRequest?.description).toContain('Library');
      expect(enRequest?.description).not.toContain('restored if you install it again');
    } finally {
      setMainLocale(previousLocale);
    }
  });

  it('rejects Plan mode and revocation while waiting for confirmation before commit', async () => {
    const f = fixture();
    const target = { ghostId: f.ghost.manifest.id };
    liveGrantStateMock.mockReturnValueOnce({ permissionMode: 'plan', isCurrent: () => true });
    await expect(f.deps.uninstallPlugin!(target)).resolves.toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(prepareAgentPluginUninstallMock).not.toHaveBeenCalled();
    expect(f.requestHostPermission).not.toHaveBeenCalled();
    f.requestHostPermission.mockImplementationOnce(async () => {
      f.revokeCaller();
      return { kind: 'permission', behavior: 'allow' };
    });
    await expect(f.deps.uninstallPlugin!(target)).resolves.toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(f.commit).not.toHaveBeenCalled();
  });
});

describe('local plugin settings task authorization', () => {
  const target = { ghostId: 'art', namespace: 'org-settings' };
  const owner = { sessionId: 'settings-task', sessionInstanceId: 'settings-instance' };
  const read = { action: 'get', key: 'digest' } as const;

  function fixture() {
    const ghost: InstalledGhost = {
      ...manualOnlyGhost(), namespace: target.namespace, namespaceState: 'confirmed',
      manifest: { ...manualOnlyGhost().manifest, id: target.ghostId, manual: undefined,
        tools: [{ name: 'read_digest', description: 'Read' }, { name: 'write_digest', description: 'Update' }],
        agentSettings: [{ key: 'digest', scope: 'device', readTool: 'read_digest', updateTool: 'write_digest' }],
      },
    };
    listMock.mockReturnValue([ghost]);
    const instance = installedGhostStoragePart(ghost);
    const cards = new GhostCardService({
      hasCardSlot: () => false, sanitize: () => ({ ok: true, html: '' }),
      persist: async () => {}, broadcast: () => {},
    });
    cardRegisterMock.mockImplementation(cards.registerCall.bind(cards));
    cardFinalizeMock.mockImplementation(cards.finalizeCall.bind(cards));
    const deps = getCindyGhostsMcpDeps({ ...owner, agentKind: 'claude-code', workingDir: WORKDIR }, {
      pluginDevices: {
        getLocalDeviceId: () => 'test-device', deviceLabel: id => id,
        captureCaller: () => () => {}, captureTarget: () => () => {},
        invoke: async () => { throw new Error('Local settings must not use device transport'); },
        withAccountAccess: (_sessionId, work) => work(),
      },
      getLiveSessionGrantState: liveGrantStateMock,
    });
    return { cards, instance, settings: deps.pluginSettings! };
  }

  afterEach(() => {
    cardRegisterMock.mockReset();
    cardFinalizeMock.mockReset();
    dispatchMock.mockReset();
  });

  it.each(['get', 'update'] as const)('binds local %s to the approved task only while each plugin call runs', async action => {
    const { cards, instance, settings } = fixture();
    const seen: string[] = [];
    const dispatch: GhostPipeDispatcher['callGhostTool'] = async ({ ghostId, callId, tool }) => {
      const binding = callId ? cards.inFlightCallInfoOf(callId) : null;
      if (!callId || binding?.ghostId !== instance || ghostId !== instance || binding.sessionId !== owner.sessionId ||
          binding.sessionInstanceId !== owner.sessionInstanceId || binding.remoteHostId !== null) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'No active task binding' };
      }
      for (const previous of seen) expect(cards.inFlightCallInfoOf(previous)).toBeNull();
      seen.push(callId);
      return { ok: true, result: tool === 'read_digest' ? { value: 'before', revision: 'r1' }
        : { ok: true, value: 'after', revision: 'r2' } };
    };
    dispatchMock.mockImplementationOnce(dispatch).mockImplementationOnce(dispatch);
    const operation = action === 'get' ? read : { action, key: 'digest', value: 'after', revision: 'r1' } as const;
    await expect(settings(target, operation)).resolves.toMatchObject(action === 'get'
      ? { ok: true, value: 'before', revision: 'r1' } : { ok: true, value: 'after', revision: 'r2' });
    expect(new Set(seen).size).toBe(action === 'get' ? 1 : 2);
    for (const id of seen) expect(cards.inFlightCallInfoOf(id)).toBeNull();
  });

  it.each([
    [{ ok: true, result: { ok: false, errorCode: 'MODEL_NOT_OFFERED', message: ' Choose another model. ' } },
      { ok: false, errorCode: 'SETTING_UPDATE_REJECTED', reason: 'MODEL_NOT_OFFERED', message: 'Choose another model.' }],
    [{ ok: true, result: { ok: false, errorCode: 'not a code', message: 7 } }, { ok: false, errorCode: 'SETTING_UPDATE_REJECTED' }],
    [{ ok: true, result: { ok: false, errorCode: 'SETTING_REVISION_CHANGED' } }, { ok: false, errorCode: 'SETTING_REVISION_CHANGED' }],
    [{ ok: true, result: { value: 'after', revision: 'r2' } }, { ok: false, errorCode: 'SETTING_UPDATE_UNCONFIRMED' }],
    [{ ok: false, errorCode: 'PLUGIN_TOOL_ERROR', message: 'x'.repeat(900) }, { ok: false, errorCode: 'PLUGIN_TOOL_ERROR', message: 'x'.repeat(500) }],
  ] as const)('reports why a settings update was not saved: %j', async (reply, expected) => {
    const { settings } = fixture();
    dispatchMock.mockImplementationOnce(async () => ({ ok: true, result: { value: 'before', revision: 'r1' } }))
      .mockImplementationOnce(async () => reply);
    await expect(settings(target, { action: 'update', key: 'digest', value: 'after', revision: 'r1' })).resolves
      .toEqual({ ...expected, request_device_id: 'test-device', execution_device_id: 'test-device' });
  });

  it('ends task authority on cancellation while the settings tool is still pending', async () => {
    const { cards, settings } = fixture();
    const stop = new AbortController();
    let started!: (id: string | undefined) => void;
    const dispatched = new Promise<string | undefined>(resolve => { started = resolve; });
    let finish!: () => void;
    const settled = new Promise<void>(resolve => { finish = resolve; });
    dispatchMock.mockImplementationOnce(async request => {
      started(request.callId);
      await settled;
      return { ok: true, result: { value: 'before', revision: 'r1' } };
    });
    const pending = settings(target, read, stop.signal);
    try {
      const id = await Promise.race([dispatched, pending.then(() => undefined)]);
      expect(cards.inFlightCallInfoOf(id ?? '')).toMatchObject(owner);
      stop.abort();
      expect(cards.inFlightCallInfoOf(id!)).toBeNull();
    } finally {
      finish();
      await pending;
    }
  });
});

describe('「我的浏览器」取代插件自有页面工具', () => {
  function pageControlGhost(): unknown {
    return chipGhost('my-browser', ['tool'], {
      tools: [
        { name: 'browser_read', description: 'read' },
        { name: 'browser_act', description: 'act' },
        { name: 'browser_policy', description: 'policy' },
      ],
      manual: { items: [{ dir: 'manual/browser', name: 'browser', description: 'browser manual' }] },
      browserExtension: {
        protocol: 'cindy-browser-extension/3',
        extensionIds: ['a'.repeat(32)],
        pageControl: true,
        pageControlReplaces: { tools: ['browser_read', 'browser_act'], manual: ['browser'] },
      },
    });
  }
  afterEach(() => setPageControlGhostProvider(() => null));

  it('宿主经该插件提供页面控制时,只隐藏被取代的工具与手册;调用被引导到 browser 工具', async () => {
    listMock.mockReturnValue([pageControlGhost()]);
    setPageControlGhostProvider(() => installedGhostStoragePart(pageControlGhost() as InstalledGhost));
    const deps = makeDeps();
    const [ghost] = await deps.listAwakeGhosts();
    expect(ghost.tools.map((tool) => tool.name)).toEqual(['browser_policy']);
    expect(ghost.manual ?? []).toEqual([]);
    const refused = await deps.callGhostTool({ ghostId: 'my-browser', tool: 'browser_read', args: {} });
    expect(refused).toMatchObject({ ok: false, errorCode: 'TOOL_NOT_FOUND', message: expect.stringContaining('user-browser') });
    await expect(deps.readGhostManual({ ghostId: 'my-browser', path: 'browser/MANUAL.md' })).resolves.toMatchObject({
      ok: false,
      message: expect.stringContaining('browser 工具'),
    });
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('桥接未运行(没有页面控制)时插件工具照常可见', async () => {
    listMock.mockReturnValue([pageControlGhost()]);
    const [ghost] = await makeDeps().listAwakeGhosts();
    expect(ghost.tools.map((tool) => tool.name)).toEqual(['browser_read', 'browser_act', 'browser_policy']);
    expect(ghost.manual?.map((item) => item.name)).toEqual(['browser']);
  });
});

describe('对话文件交接(cindy_handoff_files)', async () => {
  const { createImageCacheStore } = await import('../../imageCacheStore');
  const { createGhostAttachmentResolver } = await import('../ghostAttachmentResolveCore');
  const { createBlobStore } = await import('../../cindy-media/blobStore');
  const { GhostHandoffStore } = await import('../../cindy-brain/handoffStore');
  const { classifyLocalAttachmentPath: realClassify } =
    await vi.importActual<typeof import('../../cindy-brain/ghostLocalPathGrant')>('../../cindy-brain/ghostLocalPathGrant');
  const handoffTool = { name: 'run', description: 'd', parameters: { type: 'object', properties: { cindy_handoff_files: { type: 'array' } } } };
  let store: InstanceType<typeof GhostHandoffStore>;
  let root = 0;
  const useStore = (quota?: { files: number; bytes: number }) => {
    const dir = path.join(tmpUserData, `ghost-handoff-${++root}`);
    store = new GhostHandoffStore({ root: () => dir, quota });
    handoffHolder.store = store;
  };
  const csv = (name: string, content: string) => {
    const file = path.join(outsideDir, name);
    fs.writeFileSync(file, content);
    return file;
  };
  const dispatchedArgs = () => (dispatchMock.mock.calls.at(-1) as unknown as [{ args: Record<string, unknown> }] | undefined)?.[0].args;
  beforeEach(() => {
    useStore();
    classifyLocalAttachmentPathMock.mockImplementation(realClassify);
    listMock.mockReturnValue([chipGhost('art', ['tool'], { tools: [handoffTool] })]);
  });

  const managedFile = async (extension: string, sessionId = 's1', originalName = `anonymous.${extension}`, writer = 'buffer') => {
    const profile = fs.mkdtempSync(path.join(tmpUserData, 'managed-chat-'));
    const images = createImageCacheStore(() => profile);
    const blobs = createBlobStore({ getUserDataDir: () => profile });
    resolveGhostAttachmentUrlMock.mockImplementation(createGhostAttachmentResolver(blobs, images));
    const bytes = Buffer.from('anonymous attachment bytes');
    const sourcePath = path.join(profile, 'source');
    fs.writeFileSync(sourcePath, bytes);
    const { url } = writer === 'copy'
      ? await images.copyFromPath({ sessionId, sourcePath, originalName, lifecycle: 'draft' })
      : await images.writeBuffer({ sessionId, buffer: bytes,
        mimeType: 'application/octet-stream', suggestedName: originalName, lifecycle: 'draft' });
    await images.markFilesCommitted([url]);
    return { url, file: images.resolveSafe(url).absPath, bytes };
  };
  const invokeHandoff = async (attachment: string) => {
    const server = createCindyGhostsMcpServer(makeDeps());
    const client = new Client({ name: 'anonymous-handoff', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = await client.callTool({ name: 'ghost_call', arguments: {
        ghost_id: 'art', tool: 'run', args: { op: 'receive' }, attachments: [attachment],
      } });
      return JSON.parse((result.content as Array<{ text: string }>)[0].text);
    } finally {
      await client.close();
      await server.close();
    }
  };

  it.each([
    { extension: 'txt', writer: 'buffer' }, { extension: 'csv', writer: 'buffer' },
    { extension: 'txt', writer: 'copy' }, { extension: 'csv', writer: 'copy' },
  ])('hands managed $extension from $writer through the complete MCP call for paths and URIs', async ({ extension, writer }) => {
    const source = await managedFile(extension, 's1', `anonymous.${extension}`, writer);
    for (const attachment of [source.file, source.url]) {
      dispatchMock.mockImplementationOnce(async ({ args }) => {
        const [file] = args.cindy_handoff_files as Array<{ ref: string; name: string }>;
        expect(file.name).toBe(`anonymous.${extension}`);
        const opened = await store.open('art', file.ref);
        expect(opened).not.toBeNull();
        try { expect(await opened!.file.readFile()).toEqual(source.bytes); }
        finally { await opened!.file.close(); }
        expect(args).not.toHaveProperty('attachments');
        return { ok: true as const, result: { received: true } };
      });
      expect(await invokeHandoff(attachment)).toMatchObject({ ok: true });
    }
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(grantAttachmentsMock).not.toHaveBeenCalled();
    expect(await store.list('art')).toHaveLength(2);
  });

  it.each(['buffer', 'copy'])('rejects excluded original names from %s uploads before copying or dispatching', async (writer) => {
    liveGrantStateMock.mockReturnValue({ permissionMode: 'bypassPermissions', remoteHostId: null });
    for (const name of ['.env', '.env.production', '.npmrc', '.gitignore', '.gitattributes', '.DS_Store', 'Thumbs.db']) {
      const source = await managedFile('txt', 's1', name, writer);
      for (const attachment of [source.file, source.url]) {
        expect(await invokeHandoff(attachment)).toMatchObject({ ok: false });
      }
    }
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(await store.list('art')).toHaveLength(0);
  });

  it.each(['missing-name', 'missing-meta', 'invalid-json', 'wrong-session', 'wrong-file', 'linked', 'oversized'])('rejects unverified upload provenance: %s', async (fault) => {
    const source = await managedFile('txt');
    const metadataPath = `${source.file}.xdt-meta.json`;
    const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
    if (fault === 'missing-name') delete metadata.originalName;
    if (fault === 'wrong-session') metadata.sessionId = 'another-task';
    if (fault === 'wrong-file') metadata.filename = 'another.txt';
    fs.writeFileSync(metadataPath, JSON.stringify(metadata));
    if (fault === 'missing-meta') fs.unlinkSync(metadataPath);
    if (fault === 'invalid-json') fs.writeFileSync(metadataPath, '{');
    if (fault === 'oversized') fs.writeFileSync(metadataPath, ' '.repeat(16385));
    if (fault === 'linked') {
      fs.renameSync(metadataPath, `${metadataPath}.target`);
      fs.symlinkSync(`${metadataPath}.target`, metadataPath);
    }
    for (const attachment of [source.file, source.url]) {
      expect(await invokeHandoff(attachment)).toMatchObject({ ok: false });
    }
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(await store.list('art')).toHaveLength(0);
  });

  it('rejects another task cache even under full access', async () => {
    const source = await managedFile('txt', 'another-task');
    liveGrantStateMock.mockReturnValue({ permissionMode: 'bypassPermissions', remoteHostId: null });
    for (const attachment of [source.file, source.url]) {
      expect(await invokeHandoff(attachment)).toMatchObject({ ok: false, errorCode: 'ATTACHMENT_INVALID' });
    }
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(await store.list('art')).toEqual([]);
  });

  it.each(['before', 'classification'])('rejects a managed file replaced by a link at %s', async (stage) => {
    const source = await managedFile('txt');
    const targetDir = fs.mkdtempSync(path.join(outsideDir, 'managed-redirect-'));
    const target = path.join(targetDir, path.basename(source.file));
    fs.writeFileSync(target, 'private');
    const redirect = () => {
      fs.unlinkSync(source.file);
      try { fs.symlinkSync(target, source.file); }
      catch (error) {
        if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
        const parent = path.dirname(source.file);
        fs.renameSync(parent, `${parent}-saved`);
        fs.symlinkSync(targetDir, parent, 'junction');
      }
    };
    if (stage === 'before') redirect();
    else classifyLocalAttachmentPathMock.mockImplementationOnce((...args: Parameters<typeof realClassify>) => {
      const result = realClassify(...args);
      redirect();
      return result;
    });
    expect(await invokeHandoff(source.url)).toMatchObject({ ok: false, errorCode: 'ATTACHMENT_INVALID' });
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(await store.list('art')).toEqual([]);
  });

  it('cleans managed copies when the plugin rejects the call', async () => {
    const source = await managedFile('txt');
    dispatchMock.mockResolvedValueOnce({ ok: false, errorCode: 'GHOST_CRASHED', message: 'offline' } as never);
    expect(await invokeHandoff(source.file)).toMatchObject({ ok: false, errorCode: 'GHOST_CRASHED' });
    expect(await store.list('art')).toEqual([]);
  });

  it('rejects managed files at quota without dispatching', async () => {
    const source = await managedFile('txt');
    useStore({ files: 1, bytes: 1024 });
    await store.import('art', [{ name: 'old.txt', bytes: new Uint8Array([1]) }], () => {});
    expect(await invokeHandoff(source.url)).toMatchObject({ ok: false, errorCode: 'ATTACHMENT_INVALID' });
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(await store.list('art')).toHaveLength(1);
  });

  it('keeps managed images on the existing media grant path', async () => {
    const source = await managedFile('png');
    expect(await invokeHandoff(source.url)).toMatchObject({ ok: true });
    expect(grantAttachmentsMock).toHaveBeenCalledOnce();
    expect(dispatchedArgs()).toHaveProperty('attachments');
    expect(dispatchedArgs()).not.toHaveProperty('cindy_handoff_files');
    expect(await store.list('art')).toEqual([]);
  });

  it('does not grant managed text to an undeclared tool', async () => {
    const source = await managedFile('txt');
    listMock.mockReturnValue([chipGhost('art', ['tool'])]);
    const { grantAttachmentsToGhost } = await vi.importActual<typeof import('../../cindy-brain/attachmentGrant')>('../../cindy-brain/attachmentGrant');
    const blobs = createBlobStore({ getUserDataDir: () => tmpUserData });
    grantAttachmentsMock.mockImplementation((deps, params) => grantAttachmentsToGhost({
      ...deps, writeBlob: blobs.writeBlob, recordBlob: vi.fn(),
    }, params));
    expect(await invokeHandoff(source.file)).toMatchObject({ ok: false, errorCode: 'ATTACHMENT_INVALID' });
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(await store.list('art')).toEqual([]);
  });

  it('rejects a missing or out-of-bounds managed source', async () => {
    const source = await managedFile('txt');
    fs.unlinkSync(source.file);
    for (const attachment of [source.url, 'xdt-image://s1/%2e%2e%2foutside.txt']) {
      expect(await invokeHandoff(attachment)).toMatchObject({ ok: false });
    }
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(await store.list('art')).toEqual([]);
  });

  it('removes managed copies when lifecycle authorization expires during import', async () => {
    const source = await managedFile('txt');
    const write = store.import.bind(store);
    vi.spyOn(store, 'import').mockImplementation(async (...args) => {
      const files = await write(...args);
      activeSessionAvailableMock.mockReturnValue(false);
      return files;
    });
    expect(await invokeHandoff(source.url)).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(await store.list('art')).toEqual([]);
  });

  it('does not let a managed handoff reference outlive its existing expiry', async () => {
    const source = await managedFile('txt');
    let now = Date.now();
    const storeRoot = path.join(tmpUserData, `expiring-fixed-${++root}`);
    store = new GhostHandoffStore({ root: () => storeRoot, now: () => now });
    handoffHolder.store = store;
    expect(await invokeHandoff(source.file)).toMatchObject({ ok: true });
    const [file] = dispatchedArgs()!.cindy_handoff_files as Array<{ ref: string; expiresAt: number }>;
    now = file.expiresAt;
    expect(await store.open('art', file.ref)).toBeNull();
    expect(await store.list('art')).toEqual([]);
  });

  it('does not copy or dispatch handoff files after lifecycle invalidation', async () => {
    confirmRequestMock.mockResolvedValue({ confirmed: false, allowDirs: false, reason: 'lifecycle_invalidated' });
    const result = await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {},
      attachments: [csv('retired.csv', 'anonymous')] });
    expect(result).toMatchObject({ ok: false, errorCode: 'PLUGIN_LIFECYCLE_INVALIDATED' });
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(await store.list('art')).toEqual([]);
  });

  it('gives a declaring tool a reference whose copy matches the original bytes', async () => {
    classifyLocalAttachmentPathMock.mockImplementation((...args: Parameters<typeof realClassify>) => {
      const result = realClassify(...args);
      return result.kind === 'outside-workdir' ? { ...result, kind: 'inside-workdir' } : result;
    });
    const file = csv('a.csv', 'a,b');

    const result = await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [file] });

    expect(result).toMatchObject({ ok: true });
    expect(confirmRequestMock).not.toHaveBeenCalled();
    const [handed] = dispatchedArgs()!.cindy_handoff_files as Array<{ ref: string; name: string; size: number; sha256: string; createdAt: number; expiresAt: number }>;
    expect(handed).toMatchObject({ name: 'a.csv', size: 3, sha256: createHash('sha256').update('a,b').digest('hex') });
    expect(handed!.expiresAt - handed!.createdAt).toBe(7 * 24 * 60 * 60_000);
    expect(dispatchedArgs()).not.toHaveProperty('attachments');
    const opened = await store.open('art', handed!.ref);
    expect(await opened!.file.readFile({ encoding: 'utf8' })).toBe('a,b');
    await opened!.file.close();
  });

  it('keeps the existing non-media error for tools that do not declare it', async () => {
    listMock.mockReturnValue([chipGhost('art', ['tool'], { library: true })]);
    const file = csv('legacy.csv', 'x');

    const result = await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [file] });

    expect(result).toEqual({
      ok: false,
      errorCode: 'ATTACHMENT_INVALID',
      message: '该文件类型不能走 attachments 过户(legacy.csv):attachments 仅收媒体文件(图片/视频/音频);其它类型请改用 ghost_call 顶层 dir 参数按单文件过户',
    });
    expect(await store.list('art')).toEqual([]);
  });

  it('ignores a same-name parameter that is not declared as an array', async () => {
    listMock.mockReturnValue([chipGhost('art', ['tool'], { tools: [{ ...handoffTool, parameters: { type: 'object', properties: { cindy_handoff_files: { type: 'string' } } } }] })]);
    const result = await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: { cindy_handoff_files: 'business' }, attachments: [csv('string.csv', 'x')] });
    expect(result).toMatchObject({ ok: false, errorCode: 'ATTACHMENT_INVALID', message: expect.stringContaining('其它类型请改用 ghost_call 顶层 dir') });
    expect(await store.list('art')).toEqual([]);
  });

  it('refuses a classified path that became a link before reading', async () => {
    const sourceDir = fs.mkdtempSync(path.join(outsideDir, 'classified-'));
    const targetDir = fs.mkdtempSync(path.join(outsideDir, 'redirected-'));
    const source = path.join(sourceDir, 'swapped.csv');
    const target = path.join(targetDir, 'swapped.csv');
    fs.writeFileSync(source, 'original');
    fs.writeFileSync(target, 'secret');
    let redirected = false;
    let classifiedPath = '';
    classifyLocalAttachmentPathMock.mockImplementation((...args: Parameters<typeof realClassify>) => {
      const result = realClassify(...args);
      if (result.kind !== 'outside-workdir') return result;
      classifiedPath = result.absPath;
      fs.unlinkSync(source);
      try {
        fs.symlinkSync(target, source);
      } catch (error) {
        if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
        fs.rmdirSync(sourceDir);
        fs.symlinkSync(targetDir, sourceDir, 'junction');
      }
      expect(fs.realpathSync.native(source)).toBe(fs.realpathSync.native(target));
      redirected = true;
      return { ...result, kind: 'inside-workdir' };
    });
    const realOpen = fs.promises.open.bind(fs.promises);
    const reads: MockInstance[] = [];
    const open = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      if (args[0] === classifiedPath) reads.push(vi.spyOn(handle, 'read'));
      return handle;
    });
    try {
      const result = await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [source] });
      expect(redirected).toBe(true);
      expect(result).toMatchObject({ ok: false, errorCode: 'ATTACHMENT_INVALID', message: '附件读取失败:swapped.csv(文件不可读或已被移动)' });
      expect(open).toHaveBeenCalledWith(classifiedPath, expect.any(Number));
      for (const read of reads) expect(read).not.toHaveBeenCalled();
      expect(dispatchMock).not.toHaveBeenCalled();
      expect(confirmRequestMock).not.toHaveBeenCalled();
      expect(await store.list('art')).toEqual([]);
    } finally {
      open.mockRestore();
      for (const read of reads) read.mockRestore();
    }
  });

  it('drops new copies when authorization lapses during the final write', async () => {
    const write = store.import.bind(store);
    vi.spyOn(store, 'import').mockImplementation(async (...args) => {
      const files = await write(...args);
      activeSessionAvailableMock.mockReturnValue(false);
      return files;
    });
    const result = await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [csv('lapse.csv', 'x')] });
    expect(result).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(await store.list('art')).toEqual([]);
  });

  it('stores the bytes read before confirmation and nothing after a denial', async () => {
    const file = csv('changed.csv', 'before');
    confirmRequestMock.mockImplementationOnce(async () => {
      fs.writeFileSync(file, 'after');
      return { confirmed: true, allowDirs: false };
    });
    await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [file] });
    expect(confirmRequestMock).toHaveBeenCalledWith('s1', expect.objectContaining({ lane: 'handoff' }));
    const [handed] = dispatchedArgs()!.cindy_handoff_files as Array<{ ref: string }>;
    const opened = await store.open('art', handed!.ref);
    expect(await opened!.file.readFile({ encoding: 'utf8' })).toBe('before');
    await opened!.file.close();

    useStore();
    dispatchMock.mockClear();
    confirmRequestMock.mockResolvedValueOnce({ confirmed: false, allowDirs: false });
    const denied = await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [file] });
    expect(denied).toMatchObject({ ok: false, errorCode: 'ATTACHMENT_INVALID' });
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(await store.list('art')).toEqual([]);
  });

  it('auto-approves under Full Access without remembering it for Ask', async () => {
    let permissionMode = 'bypassPermissions';
    liveGrantStateMock.mockImplementation(() => ({ permissionMode, remoteHostId: null }));
    const deps = makeDeps('claude-code', 'handoff-full');
    const file = csv('full.csv', 'x');

    await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [file] });
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(ledgerRefs).toEqual([]);

    permissionMode = 'ask';
    await deps.callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [file] });
    expect(confirmRequestMock).toHaveBeenCalledWith('handoff-full', expect.objectContaining({ lane: 'handoff' }));
  });

  it('rejects oversize files and a full quota before asking', async () => {
    const big = path.join(outsideDir, 'big.csv');
    fs.writeFileSync(big, '');
    fs.truncateSync(big, 64 * 1024 * 1024 + 1);
    const oversize = await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [big] });
    expect(oversize).toMatchObject({ ok: false, errorCode: 'ATTACHMENT_INVALID' });

    useStore({ files: 1, bytes: 1024 });
    await store.import('art', [{ name: 'old.csv', bytes: new Uint8Array([1]) }], () => {});
    const full = await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [csv('new.csv', 'x')] });
    expect(full).toMatchObject({ ok: false, errorCode: 'ATTACHMENT_INVALID' });
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(await store.list('art')).toHaveLength(1);
  });

  it('stores no copy when a later handoff gate is denied', async () => {
    const dir = path.join(outsideDir, 'later-gate');
    fs.mkdirSync(dir, { recursive: true });
    confirmRequestMock.mockImplementation(async (...args: unknown[]) =>
      ({ confirmed: (args[1] as { lane: string }).lane === 'handoff', allowDirs: false }));
    const result = await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [csv('late.csv', 'x')], dir });
    expect(result).toMatchObject({ ok: false, errorCode: 'DIR_INVALID' });
    expect(await store.list('art')).toEqual([]);
  });

  it('rejects a file that grew past the cap after classification', async () => {
    const grown = path.join(outsideDir, 'grown.csv');
    fs.writeFileSync(grown, '');
    fs.truncateSync(grown, 64 * 1024 * 1024 + 1);
    classifyLocalAttachmentPathMock.mockImplementation((...args: Parameters<typeof realClassify>) => {
      const result = realClassify(...args);
      return 'size' in result ? { ...result, kind: 'inside-workdir', size: 1 } : result;
    });
    const result = await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [grown] });
    expect(result).toMatchObject({ ok: false, errorCode: 'ATTACHMENT_INVALID', message: expect.stringContaining('文件过大') });
    expect(await store.list('art')).toEqual([]);
  });

  it('discards failed-call copies under the owner root they were written to', async () => {
    const first = path.join(tmpUserData, `ghost-handoff-owner-a-${++root}`);
    let current = first;
    store = new GhostHandoffStore({ root: () => current });
    handoffHolder.store = store;
    const write = store.import.bind(store);
    vi.spyOn(store, 'import').mockImplementation(async (...args) => {
      const files = await write(...args);
      current = path.join(tmpUserData, `ghost-handoff-owner-b-${root}`);
      return files;
    });
    dispatchMock.mockResolvedValueOnce({ ok: false, errorCode: 'GHOST_CRASHED', message: 'offline' } as never);
    await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [csv('switch.csv', 'x')] });
    current = first;
    expect(await store.list('art')).toEqual([]);
  });

  it('holds the instance from storing the copies until dispatch settles', async () => {
    let busyDuringDispatch: boolean | undefined;
    dispatchMock.mockImplementationOnce(async () => {
      busyDuringDispatch = store.isBusy('art');
      return { ok: true as const, result: 'done' };
    });
    await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [csv('hold.csv', 'x')] });
    expect(busyDuringDispatch).toBe(true);
    expect(store.isBusy('art')).toBe(false);
  });

  it('refuses the handoff while the instance is changing source', async () => {
    const unblock = store.blockForRelocation(['art']);
    try {
      const result = await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [csv('moving.csv', 'x')] });
      expect(result).toMatchObject({ ok: false, errorCode: 'ATTACHMENT_INVALID' });
    } finally {
      unblock();
    }
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(await store.list('art')).toEqual([]);
  });

  it('drops the copies when the plugin call fails', async () => {
    dispatchMock.mockResolvedValueOnce({ ok: false, errorCode: 'GHOST_CRASHED', message: 'offline' } as never);
    const heldWhileDeleting: boolean[] = [];
    const remove = store.delete.bind(store);
    const spy = vi.spyOn(store, 'delete').mockImplementation((...args) => {
      heldWhileDeleting.push(store.isBusy('art'));
      return remove(...args);
    });
    try {
      const result = await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {}, attachments: [csv('crash.csv', 'x')] });
      expect(result).toMatchObject({ ok: false, errorCode: 'GHOST_CRASHED' });
    } finally {
      spy.mockRestore();
    }
    expect(heldWhileDeleting).toEqual([true]);
    expect(await store.list('art')).toEqual([]);
  });

  it('strips a forged reserved argument when nothing is handed over', async () => {
    await makeDeps().callGhostTool({
      ghostId: 'art', tool: 'run', args: { keep: 1, cindy_handoff_files: [{ ref: 'handoff:00000000-0000-4000-8000-000000000000' }] },
    });
    expect(dispatchedArgs()).toEqual({ keep: 1 });
  });
});

it('does not couple ordinary desktop setup cards to a tool abort signal', async () => {
  listMock.mockReturnValue([chipGhost('art')]);
  const controller = new AbortController();
  await makeDeps().callGhostTool({ ghostId: 'art', tool: 'run', args: {}, signal: controller.signal });
  expect(ensureReadyMock).toHaveBeenCalled();
  expect(ensureReadyMock.mock.calls[0][0].signal).toBeUndefined();
});

it.each(['read', 'submit'])('retains evaluate image grants through %s and rejects revocation', async phase => {
  const actual = await vi.importActual<typeof import('../../cindy-brain/ghostLocalPathGrant')>('../../cindy-brain/ghostLocalPathGrant');
  classifyLocalAttachmentPathMock.mockImplementation(actual.classifyLocalAttachmentPath);
  const file = path.join(outsideDir, 'evaluation.png');
  fs.writeFileSync(file, 'fixture');
  let generation = 0;
  liveGrantStateMock.mockImplementation(() => {
    const captured = generation;
    return { permissionMode: 'bypassPermissions', remoteHostId: null, isCurrent: () => captured === generation };
  });
  readEvaluationImageFileMock.mockImplementation(async () => { if (phase === 'read') generation++; return Buffer.alloc(0); });
  const dispatch = vi.fn();
  callEvaluateMock.mockImplementation(async (_request, context) => {
    await context.readImage(file);
    if (phase === 'submit') generation++;
    context.assertCurrent();
    dispatch();
    return { ok: true };
  });
  await expect(makeDeps('codex', 'evaluation-grant').callEvaluate?.({ action: 'decisions', questions: { q: { type: 'noul', instructions: 'check' } }, state: [] }))
    .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(dispatch).not.toHaveBeenCalled();
  expect(readEvaluationImageFileMock).toHaveBeenCalledWith(fs.realpathSync.native(file));
});

it('binds evaluate image reads to the canonical file and rejects link substitution', async ({ skip }) => {
  const actual = await vi.importActual<typeof import('../../cindy-brain/ghostLocalPathGrant')>('../../cindy-brain/ghostLocalPathGrant');
  classifyLocalAttachmentPathMock.mockImplementation(actual.classifyLocalAttachmentPath);
  const file = path.join(outsideDir, 'bound-evaluation.png');
  const alias = path.join(outsideDir, 'evaluation-alias.png');
  const replacement = path.join(outsideDir, 'replacement-evaluation.png');
  fs.writeFileSync(file, 'fixture'); fs.writeFileSync(replacement, 'replacement');
  try { fs.symlinkSync(file, alias); }
  catch (error) { if (['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) { skip(); return; } throw error; }
  liveGrantStateMock.mockReturnValue({ permissionMode: 'bypassPermissions', remoteHostId: null, isCurrent: () => true });
  callEvaluateMock.mockImplementation(async (_request, context) => { await context.readImage(alias); return { ok: true }; });
  readEvaluationImageFileMock.mockResolvedValue(Buffer.alloc(0));
  expect(await makeDeps('codex', 'evaluation-link').callEvaluate?.({ action: 'decisions', state: [] })).toEqual({ ok: true });
  const canonical = fs.realpathSync.native(file);
  expect(readEvaluationImageFileMock).toHaveBeenCalledWith(canonical);
  readEvaluationImageFileMock.mockImplementation(async () => {
    fs.unlinkSync(file); fs.symlinkSync(replacement, file);
    return Buffer.alloc(0);
  });
  await expect(makeDeps('codex', 'evaluation-link-race').callEvaluate?.({ action: 'decisions', state: [] }))
    .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
});

it('appends the host plugin market discovery policy outside the untrusted ghost-roster block', () => {
  expect(appendPluginMarketDiscoveryPolicy('')).toBe(PLUGIN_MARKET_DISCOVERY_POLICY);
  expect(appendPluginMarketDiscoveryPolicy('   ')).toBe(PLUGIN_MARKET_DISCOVERY_POLICY);

  listMock.mockReturnValue([manualOnlyGhost()]);
  const roster = getGhostRosterPrompt({ workingDir: WORKDIR });
  expect(roster).toContain('<ghost-roster>');
  expect(roster).toContain('</ghost-roster>');
  expect(roster).not.toContain(PLUGIN_MARKET_DISCOVERY_POLICY);

  const combined = appendPluginMarketDiscoveryPolicy(roster);
  expect(combined.startsWith(roster)).toBe(true);
  expect(combined.indexOf(PLUGIN_MARKET_DISCOVERY_POLICY)).toBeGreaterThan(combined.indexOf('</ghost-roster>'));
});

describe('SSH task plugin file handoff', async () => {
  const { classifyLocalAttachmentPath } =
    await vi.importActual<typeof import('../../cindy-brain/ghostLocalPathGrant')>('../../cindy-brain/ghostLocalPathGrant');
  const { isPathInsideDir, DirDepositVault, SaveDepositVault } =
    await vi.importActual<typeof import('../../cindy-brain/dirDeposit')>('../../cindy-brain/dirDeposit');
  let workdir: string;
  let image: string;
  const depsFor = (remoteHostId: string | null) => {
    alsSessionContextMock.mockReturnValue({ agentKind: 'pi', sessionId: 'ssh-task', sessionInstanceId: 'ssh-task-instance',
      workingDir: workdir, vendorOptions: {}, ...(remoteHostId ? { remoteHostId } : {}) });
    return getCindyGhostsMcpDeps(undefined, { getAppVersion: appVersionMock, getLiveSessionGrantState: liveGrantStateMock });
  };
  const handoffs = [
    ['attachments', () => ({ attachments: [image] })],
    ['grant_only', () => ({ attachments: [image], grantOnly: true })],
    ['dir', () => ({ dir: workdir })],
    ['save_dir', () => ({ saveDir: workdir })],
  ] as const;
  const call = (remoteHostId: string | null, input: object) =>
    depsFor(remoteHostId).callGhostTool({ ghostId: 'art', tool: 'run', args: {}, ...input });

  beforeEach(() => {
    workdir = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpUserData, 'ssh-workdir-')));
    image = path.join(workdir, 'photo.png');
    fs.writeFileSync(image, 'controller-bytes');
    classifyLocalAttachmentPathMock.mockImplementation(classifyLocalAttachmentPath);
    isPathInsideDirMock.mockImplementation(isPathInsideDir);
    liveGrantStateMock.mockReturnValue({ permissionMode: 'ask', remoteHostId: 'ssh-1', isCurrent: () => true });
  });
  afterEach(() => {
    isPathInsideDirMock.mockReset();
    isPathInsideDirMock.mockImplementation(() => false);
    dirDepositMock.mockReset();
    dirDepositMock.mockImplementation(() => ({ ok: true, receipt: { token: 'dir-ticket' } }));
    saveDepositMock.mockReset();
    saveDepositMock.mockImplementation(() => ({ ok: true, receipt: { token: 'save-ticket' } }));
  });

  it.each(handoffs)('does not hand over %s when the user denies the controller path', async (_lane, input) => {
    confirmRequestMock.mockResolvedValue({ confirmed: false, allowDirs: false, reason: 'cancelled' });
    expect(await call('ssh-1', input())).toMatchObject({ ok: false });
    expect(confirmRequestMock).toHaveBeenCalledOnce();
    expect(ledgerRefs).toEqual([]);
    expect(dirDepositMock).not.toHaveBeenCalled();
    expect(saveDepositMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it.each(handoffs)('hands over %s once the user allows the controller path', async (_lane, input) => {
    expect(await call('ssh-1', input())).toMatchObject({ ok: true });
    expect(confirmRequestMock).toHaveBeenCalledOnce();
  });

  it.each(handoffs)('keeps %s inside a local task workdir free of confirmation', async (_lane, input) => {
    liveGrantStateMock.mockReturnValue({ permissionMode: 'ask', remoteHostId: null, isCurrent: () => true });
    expect(await call(null, input())).toMatchObject({ ok: true });
    expect(confirmRequestMock).not.toHaveBeenCalled();
  });

  it.each(['bypassPermissions', 'auto'] as const)('still asks the user under %s', async (permissionMode) => {
    const reviewAction = vi.fn(async () => ({ verdict: 'allow' as const }));
    liveGrantStateMock.mockReturnValue({ permissionMode, remoteHostId: 'ssh-1', isCurrent: () => true,
      autoReviewOwner: 'native', reviewAction });
    confirmRequestMock.mockResolvedValue({ confirmed: false, allowDirs: false, reason: 'cancelled' });
    for (const [, input] of handoffs) expect(await call('ssh-1', input())).toMatchObject({ ok: false });
    expect(confirmRequestMock).toHaveBeenCalledTimes(handoffs.length);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('asks before handing over a non-media conversation file', async () => {
    const { GhostHandoffStore } = await import('../../cindy-brain/handoffStore');
    const store = new GhostHandoffStore({ root: () => path.join(tmpUserData, 'ssh-handoff') });
    handoffHolder.store = store;
    listMock.mockReturnValue([chipGhost('art', ['tool'], { tools: [{ name: 'run', description: 'd',
      parameters: { type: 'object', properties: { cindy_handoff_files: { type: 'array' } } } }] })]);
    const report = path.join(workdir, 'report.csv');
    fs.writeFileSync(report, 'a,b');
    confirmRequestMock.mockResolvedValueOnce({ confirmed: false, allowDirs: false, reason: 'cancelled' });
    expect(await call('ssh-1', { attachments: [report] })).toMatchObject({ ok: false });
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(await call('ssh-1', { attachments: [report] })).toMatchObject({ ok: true });
    expect(confirmRequestMock).toHaveBeenCalledTimes(2);
  });

  it.each(['dir', 'saveDir'] as const)('explains that a missing %s must be on the controller', async (field) => {
    dirDepositMock.mockImplementation(((params: Parameters<InstanceType<typeof DirDepositVault>['deposit']>[0]) =>
      new DirDepositVault().deposit(params)) as never);
    saveDepositMock.mockImplementation(((params: Parameters<InstanceType<typeof SaveDepositVault>['deposit']>[0]) =>
      new SaveDepositVault().deposit(params)) as never);
    expect(await call('ssh-1', { [field]: path.join(workdir, 'only-on-host') })).toMatchObject({
      ok: false, errorCode: 'DIR_INVALID', message: expect.stringContaining('远程主机') });
    expect(confirmRequestMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });
});
