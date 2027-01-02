import { callEvaluate, readEvaluationImageFile } from '../cindy-evaluate/runtime.js';
import { resolveSafe as resolveEvaluationImage } from '../imageCacheStore.desktop.js';
import { publishPluginAppResult, pluginModelResult } from '../mcp-apps/pluginCards.js';
import * as community from '../plugin-contributions/host.js';
import { contributionOwnerKey, assertContributionOwner, getPreparedContribution } from '../plugin-contributions/prepared.js';
import { createPluginMarketAgentTools } from '../plugin-market/agentTools.js';
import { createTaskInstallConsentPrompt } from '../cindy-brain/ghostInstallConsentInteraction.js';
import { getBotAuthorizationService } from '../maker-ipc/botAuthorizationService.js';
import { isBotAuthorizationSession } from '../maker-ipc/botAuthorizationHost.js';
import { publishImage } from '../cindy-media/publishImage.js';
import { getSessionFsSnapshot } from '../localDb/ipc/sessions.js';
import { recordPluginFunction, getGhostCardService, connectGhostGithubAccount, getGhostManager, listInstalledGhostsAsync, getGhostPipeDispatcher, getGhostSetupAssessment, getRemoteGhostCallTracker, ghostForgeForbiddenRootDirs, captureGhostMutationOwnerForMcp, acquireGhostMutationLeaseForMcp, installOrUpdateLocalGhostPackageFromForge, isGhostAvailableForActiveSession, getGhostHandoffStore } from '../cindy-brain/index.js';
import { writeForgeScaffoldWithStableParent } from '../cindy-brain/forgeScaffoldCapability.js';
import { createPluginAuthorApi, pluginAuthorOrganizationScope } from '../plugin-author/host.js';
import { confirmVisibilityChange, currentPublisherIdentity, currentPublishTargets, getPluginPublisherOrchestrator, startPluginPublish } from '../plugin-publisher/host.js';
import { ingestMedia } from '../cindy-media/ingest.js';
import { captureMediaRefCompensationScope } from '../cindy-media/refCompensationJournal.desktop.js';
import { downloadToFile } from '../device-link/mediaTransfer.desktop.js';
import * as blobStore from '../cindy-media/blobStore.desktop.js';
import { commitMessageMediaRefs } from '../cindy-media/chatAttachments.js';
import { callCindyMedia } from '../cindy-media/invocationService.js';
import { getVideoSettlementObserver } from '../usage/gatewayVideoSettlementObservation.js';
import { resolveGhostAttachmentUrl } from './ghostAttachmentResolve.js';
import { forkForgeIconConversionHost } from './forgeIconConversionHost.js';
import { t } from '../i18n.desktop.js';
import { openGithubSignIn, readGithubConnection, startGithubDeviceFlow } from '../git-context/githubSetupIpc.js';
import { getInstanceConfig } from '../instance-runtime/config.js';
import { createGhostGateway } from './ghost.js';
import { executeAgentPluginOperation, observeLoadedPluginVersion, prepareAgentPluginUninstall } from '../cindy-brain/index.js';
import { createRemotePluginAgent } from './remotePluginAgent.js';
import { readPluginRosterOptions } from '../plugin-usage/current.js';
import { getRemoteFileBrowser } from '../file-browser/remote-deps.js';
import { captureRemotePluginCallerGuard, getActiveRemotePluginCallService } from '../device-link/remotePluginCallService.js';
export type { GhostGrantLiveSessionState, CindyGhostsHostDeps, RemoteGhostCallRequest, RemoteGhostCallResponse, RemoteGhostManualRequest } from './ghost.js';
export { appendPluginMarketDiscoveryPolicy, PLUGIN_MARKET_DISCOVERY_POLICY } from './ghost.js';

const gateway = createGhostGateway({
  readRosterOptions: () => readPluginRosterOptions(),
  callEvaluate: (...args) => callEvaluate(...args),
  readEvaluationImageFile: (...args) => readEvaluationImageFile(...args),
  resolveEvaluationImage: (...args) => resolveEvaluationImage(...args),
  publishPluginAppResult: (...args) => publishPluginAppResult(...args),
  pluginModelResult: (...args) => pluginModelResult(...args),
  community,
  contributionOwnerKey: (...args) => contributionOwnerKey(...args),
  assertContributionOwner: (...args) => assertContributionOwner(...args),
  getPreparedContribution: (...args) => getPreparedContribution(...args),
  createPluginMarketAgentTools: (...args) => createPluginMarketAgentTools(...args),
  createTaskInstallConsentPrompt: (...args) => createTaskInstallConsentPrompt(...args),
  getBotAuthorizationService: (...args) => getBotAuthorizationService(...args),
  isBotAuthorizationSession: (...args) => isBotAuthorizationSession(...args),
  statRemoteDelivery: (host, workdir, relPath) => getRemoteFileBrowser().request(host, 'stat', { workdir, relPath }),
  publishImage: (...args) => publishImage(...args),
  getSessionFsSnapshot: (...args) => getSessionFsSnapshot(...args),
  getGhostCardService: (...args) => getGhostCardService(...args),
  connectGhostGithubAccount: (...args) => getInstanceConfig() ? connectGhostGithubAccount(...args) : Promise.resolve(null),
  getGhostManager: (...args) => getGhostManager(...args),
  observeLoadedPluginVersion: (...args) => observeLoadedPluginVersion(...args),
  executeAgentPluginOperation: (...args) => executeAgentPluginOperation(...args),
  prepareAgentPluginUninstall: (...args) => prepareAgentPluginUninstall(...args),
  createRemotePluginAgent,
  listInstalledGhostsAsync: (...args) => listInstalledGhostsAsync(...args),
  onManualRead: id => recordPluginFunction(id),
  getGhostPipeDispatcher: (...args) => getGhostPipeDispatcher(...args),
  getGhostSetupAssessment: (...args) => getGhostSetupAssessment(...args),
  getRemoteGhostCallTracker: () => getRemoteGhostCallTracker(),
  getRemotePluginCallService: () => getActiveRemotePluginCallService(),
  captureRemotePluginCaller: (context) => captureRemotePluginCallerGuard(context),
  ghostForgeForbiddenRootDirs: (...args) => ghostForgeForbiddenRootDirs(...args),
  captureGhostMutationOwnerForMcp: (...args) => captureGhostMutationOwnerForMcp(...args),
  acquireGhostMutationLeaseForMcp: (...args) => acquireGhostMutationLeaseForMcp(...args),
  installOrUpdateLocalGhostPackageFromForge: (...args) => installOrUpdateLocalGhostPackageFromForge(...args),
  isGhostAvailableForActiveSession: (...args) => isGhostAvailableForActiveSession(...args),
  getGhostHandoffStore: (...args) => getGhostHandoffStore(...args),
  writeForgeScaffoldWithStableParent: (...args) => writeForgeScaffoldWithStableParent(...args),
  forgeAudienceAccess: () => {
    const scope = pluginAuthorOrganizationScope();
    return scope && {
      lease: scope.lease, current: () => pluginAuthorOrganizationScope()?.lease === scope.lease,
      api: createPluginAuthorApi(), confirm: confirmVisibilityChange,
    };
  },
  currentPublisherIdentity: (...args) => currentPublisherIdentity(...args),
  currentPublishTargets: (...args) => currentPublishTargets(...args),
  getPluginPublisherOrchestrator: (...args) => getPluginPublisherOrchestrator(...args),
  startPluginPublish: (...args) => startPluginPublish(...args),
  blobStore,
  pluginMedia: {
    ingestMedia, captureMediaRefCompensationScope,
    captureTransfer: () => ({ downloadToFile, isCurrent: () => true }),
  },
  commitMessageMediaRefs: (...args) => commitMessageMediaRefs(...args),
  callCindyMedia: (request, context, sessionId, observeResponse, _settlementObserver, resolveOptions) =>
    callCindyMedia(request, context, sessionId, observeResponse, getVideoSettlementObserver(), resolveOptions),
  resolveGhostAttachmentUrl: (...args) => resolveGhostAttachmentUrl(...args),
  forkForgeIconConversionHost: (...args) => forkForgeIconConversionHost(...args),
  t: (...args) => t(...args),
  openGithubSignIn: (...args) => openGithubSignIn(...args),
  readGithubConnection: (...args) => readGithubConnection(...args),
  startGithubDeviceFlow: (...args) => startGithubDeviceFlow(...args),
});
export const {
  authorizeDesktopSessionPath,
  setPageControlGhostProvider,
  setSessionGoalActiveProvider,
  getGhostRosterPrompt,
  getGhostRosterSnapshot,
  getCindyGhostsMcpDeps,
  resolveAgentPluginTool,
  isAgentPluginToolAvailableByInstance,
  executeRemoteGhostCall,
  readRemoteGhostManual,
  getRemoteGhostApprovalSnapshot,
  listLocalReadyPluginSnapshots,
} = gateway;
