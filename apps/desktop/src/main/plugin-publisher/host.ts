import { onceWebContentsEvent, onWebContentsEvent } from '../webContentsEventHubCore.js';
import { app, type WebContents } from 'electron';

import { getClientEndpoint } from '../clientEndpointsService.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import { pluginAuthorOrganizationScope } from '../plugin-author/host.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getAuthState, onAuthStateChange, refresh } from '../authManager.js';
import {
  getConnectionTokenProvider,
  getGhostManager,
  sendToTrustedAppWindows,
} from '../cindy-brain/index.js';
import { isReservedConnectionPluginSlug } from '../cindy-brain/connectionAudienceResolver.js';
import { createLogger } from '../logger.js';
import { onQuit } from '../lifecycle.js';
import { createDesktopPluginMarketApi } from '../plugin-market/api.desktop.js';
import { createPluginAuthorApi } from '../plugin-author/host.js';
import type { PublisherAudienceHint } from '../../shared/pluginPublisher.js';
import { PluginPublisherApi } from './api.js';
import type { ContributionInstallationBinding } from '../../shared/pluginContributions.js';
import {
  getPreparedContribution,
  prepareInstalledContribution,
  readContributionInstallation,
  releasePreparedContribution,
} from '../plugin-contributions/prepared.js';
import { tapWindowBroadcast } from '../device-link/broadcast-tap.js';
import { MAKER_PUSH } from '../maker-ipc/channels.js';
import { putLocalFile } from './putObject.js';
import type { PluginPublisherConfirmBridge } from './confirmBridge.js';
import type { PluginPublisherSourceBinding } from './orchestrator.js';
import { PLUGIN_PUBLISHER_CONFIRM_CHANNEL, createPluginPublisherRuntime, type PublisherRequester } from './publisherRuntimeCore.js';

export {
  PLUGIN_PUBLISHER_CONFIRM_CHANNEL,
  PLUGIN_PUBLISHER_PROGRESS_CHANNEL,
  publisherAudience,
} from './publisherRuntimeCore.js';

const log = createLogger('plugin-publisher');

const runtime = createPluginPublisherRuntime({
  authState: () => getAuthState(),
  onAuthStateChange: listener => { onAuthStateChange(listener); },
  refresh: () => refresh(),
  ownerStamp: () => getActiveDataOwnerPushStamp(),
  boundaryPending: () => isAppSessionBoundaryPending(),
  marketApi: () => createDesktopPluginMarketApi(),
  tokenProvider: () => getConnectionTokenProvider(),
  inspectPackage: (filePath, manifestSource) => getGhostManager().inspect(filePath, manifestSource),
  isReservedSlug: id => isReservedConnectionPluginSlug(id),
  broadcast: (channel, payload) => sendToTrustedAppWindows(channel, payload),
  onQuit: handler => onQuit('plugin-publisher', handler, 'sync'),
  authorApi: () => createPluginAuthorApi(),
  createApi: deps => new PluginPublisherApi(deps),
  putFile: (handle, options) => putLocalFile(handle, options),
  clientVersion: () => app.getVersion(),
  installed: {
    fetch: (route, options) => serverApiFetch(route, options),
    pluginBaseUrl: () => getClientEndpoint('pluginApiBaseUrl'),
    authBaseUrl: () => getClientEndpoint('authApiBaseUrl'),
    organizationLease: () => pluginAuthorOrganizationScope()?.lease ?? null,
  },
  prepared: {
    readContributionInstallation: (id, expected) => readContributionInstallation(id, expected),
    prepareInstalledContribution: (id, source, expected, assertCurrent) => prepareInstalledContribution(id, source, expected, assertCurrent),
    getPreparedContribution: id => getPreparedContribution(id),
    releasePreparedContribution: id => releasePreparedContribution(id),
  },
  log,
});

const requesters = new WeakMap<WebContents, PublisherRequester>();

function requesterFor(contents: WebContents): PublisherRequester {
  const known = requesters.get(contents);
  if (known) return known;
  const requester: PublisherRequester = {
    get id() { return contents.id; },
    isLive: () => !contents.isDestroyed(),
    send: (channel, payload) => contents.send(channel, payload),
    documentToken: () => contents.mainFrame,
    watchGone(cancel) {
      onceWebContentsEvent(contents, 'destroyed', cancel);
      onWebContentsEvent(contents, 'render-process-gone', cancel);
      onWebContentsEvent(contents, 'did-start-navigation', (details, _url, isSameDocument, isMainFrame) => {
        if ((details.isMainFrame ?? isMainFrame) && !(details.isSameDocument ?? isSameDocument)) cancel();
      });
    },
  };
  requesters.set(contents, requester);
  return requester;
}

export function getPluginPublisherConfirmBridge(): PluginPublisherConfirmBridge {
  return runtime.confirmBridge;
}

export const {
  confirmVisibilityChange,
  currentPublisherIdentity,
  currentPublishTargets,
  createPluginPublisherApi,
  readOwnedPublisherTransfer,
  getPluginPublisherOrchestrator,
} = runtime;

export function trackPublisherConfirmRequester(contents: WebContents): void {
  runtime.trackPublisherConfirmRequester(requesterFor(contents));
}

export function startPluginPublish(
  filePath: string,
  requester: WebContents | null = null,
  sourceBinding?: PluginPublisherSourceBinding,
  audienceHint?: PublisherAudienceHint,
  task?: { sessionId: string; isCurrent(): boolean },
) {
  return runtime.startPluginPublish(filePath, requester ? requesterFor(requester) : null, sourceBinding, audienceHint, task && {
    ...task,
    mobile: ownerStamp => ({
      sessionId: task.sessionId,
      show: request => tapWindowBroadcast(MAKER_PUSH.INTERACTION_REQUEST,
        { sessionId: task.sessionId, request, publisherConfirmation: true }, ownerStamp),
      dismiss: requestId => {
        sendToTrustedAppWindows(PLUGIN_PUBLISHER_CONFIRM_CHANNEL, { dismissed: requestId });
        tapWindowBroadcast(MAKER_PUSH.INTERACTION_DISMISSED,
          { sessionId: task.sessionId, requestId, reason: 'resolved', publisherConfirmation: true }, ownerStamp);
      },
    }),
  });
}

export async function startInstalledPluginPublish(
  instanceId: string,
  expected: ContributionInstallationBinding | undefined,
  requester: WebContents,
) {
  return runtime.startInstalledPluginPublish(instanceId, expected, requesterFor(requester));
}
