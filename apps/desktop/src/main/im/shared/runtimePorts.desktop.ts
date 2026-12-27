import { t } from '../../i18n.desktop.js';
import { resolveSafe as resolveImage } from '../../imageCacheStore.desktop.js';
import { resolveSafe as resolveMedia } from '../../cindy-media/blobStore.desktop.js';
import { getMaker } from '../../maker-host/index.js';
import { getDesktopProviderService } from '../../maker-host/createDesktopProviderService.js';
import * as sessionControl from '../../maker-ipc/register.js';
import { enqueueDurableWrite, recordStartupError, redactToolInputForUntrustedBoundary } from '../../messagePersistBroadcaster.desktop.js';
import { readImDefaultSettings } from '../defaultSettingsStore.js';
import { persistDispatchError, persistUserMessage } from '../messagePersistence.js';
import { discordIm, feishuIm, getDesktopCcPrefs, telegramIm } from '../index.js';
import { resolveLenientSessionRoute, resolveNewTaskDefaultModelRoute } from '../../maker-host/model-route-guard-live.js';
import { listPluginEngineViews, listPluginEngineViewsForAdmission } from '../../maker-ipc/pluginEnginesIpc.js';
import { readDeviceProviderViews } from '../../remote-agent/controller/deviceCatalog.js';
import { readRemotePluginEngines } from '../../remote-agent/controller/deviceCatalog.desktop.js';
import { remoteBackgroundInvoke } from '../../device-link/index.js';
import { runOutsideDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { runOutsideTaskActionContext } from '../../maker-ipc/taskActionAuthorization.js';
import { isPlaceholderDeviceName, readLastKnownDeviceNames } from '../../device-link/settings-store.desktop.js';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare.js';
import { agentHandoffPending } from '../../maker-ipc/agentHandoffPendingSingleton.js';
import { readInterruptedTurnAutoResumeSettings } from '../../maker-host/interrupted-turn-auto-resume-store.js';
import { readXdGatewayApiKey } from './apiKey.js';
import { createImCompanionRouteDeps } from './imBotBindingRuntime.js';
import { broadcastSessionCreated, broadcastSessionPatched } from './sessionBroadcast.js';
import { regionalClientGate } from '../regionalClientHandoff.js';
import { bindImRuntimePorts } from './runtimePorts.js';
import { PLUGIN_ENGINES_INVOKE, parseOfferedPluginEngines } from '../../../shared/pluginEngines.js';
import { readImRemoteProviderRoute } from '../remoteProviderRoute.js';
import { materializeTaskImageText } from '../../cindy-media/taskImageDelivery.js';
import { getModelVisibilityOverride, waitForModelVisibilityMirror } from '../../maker-host/model-visibility-mirror.js';
import { tryGetDbClient } from '../../localDb/client/current.js';
import { readAutoReviewHistoryPage } from '../../localDb/ipc/messages.js';

export function bindDesktopImRuntime(): void {
  bindImRuntimePorts({
    runInbound(channel, operation, source) {
      if (channel !== 'feishu' || source !== 'teammate') return regionalClientGate.runInbound(channel, operation, source);
      return regionalClientGate.runInbound(channel, check =>
        runOutsideTaskActionContext(() => runOutsideDeviceLinkInvokeContext(() => operation(check))), source);
    },
    personalTransport: channel => channel === 'discord' ? discordIm : channel === 'feishu' ? feishuIm
      : channel === 'telegram' ? telegramIm : undefined,
    maker: () => getMaker(),
    createSession: options => sessionControl.bootstrapImSession(options),
    listProviders: allowSideEffects => getDesktopProviderService().listProviders({ allowSideEffects }),
    async prepareModelVisibility() {
      await waitForModelVisibilityMirror();
      return getModelVisibilityOverride;
    },
    readDefaults: channel => readImDefaultSettings(channel),
    sessionControl,
    persistDispatchError: (id, content) => persistDispatchError(id, content),
    persistUserMessage: input => persistUserMessage(input),
    recordStartupError: (...args) => recordStartupError(...args),
    readAutoReviewHistory: async (sessionId) => {
      if (!tryGetDbClient()) return [];
      return readAutoReviewHistoryPage(sessionId);
    },
    enqueueDurableWrite: (_sessionId, label, write) => enqueueDurableWrite(label, write),
    redactToolInputForUntrustedBoundary: (...args) => redactToolInputForUntrustedBoundary(...args),
    resolveImageUrl: url => (url.startsWith('cindy-media://') ? resolveMedia(url) : resolveImage(url)).absPath,
    materializeTaskImageText: (...args) => materializeTaskImageText(...args),
    getTaskDefaults: () => getDesktopCcPrefs() ?? undefined,
    resolveLenientSessionRoute: (...args) => resolveLenientSessionRoute(...args),
    resolveNewTaskDefaultModelRoute: (...args) => resolveNewTaskDefaultModelRoute(...args),
    listPluginEngineViews: () => listPluginEngineViews(),
    listPluginEngineViewsForAdmission: providerId => listPluginEngineViewsForAdmission(providerId),
    readRemoteProviderViews: deviceId => readDeviceProviderViews(remoteBackgroundInvoke, deviceId),
    readRemoteProviderRoute: route => readImRemoteProviderRoute(route),
    async readRemotePluginEngines(deviceId, showRemoteError) {
      if (!showRemoteError) return readRemotePluginEngines(deviceId);
      const reply = await remoteBackgroundInvoke(deviceId, PLUGIN_ENGINES_INVOKE.LIST, [{ includeIcons: false }]);
      if (!reply.ok) {
        throw new Error(reply.error?.message || '无法读取远程电脑上的插件引擎列表。请稍后重试。');
      }
      return parseOfferedPluginEngines(reply.result);
    },
    resolveDeviceName(deviceId) {
      if (!deviceId || isProviderShareAgentDeviceId(deviceId)) return null;
      try {
        const raw = readLastKnownDeviceNames()[deviceId];
        const trimmed = typeof raw === 'string' ? raw.trim() : '';
        return trimmed && !isPlaceholderDeviceName(trimmed) ? trimmed : null;
      } catch {
        return null;
      }
    },
    readGatewayKey: () => readXdGatewayApiKey(),
    interruptedTurnsResume: () => readInterruptedTurnAutoResumeSettings().enabled,
    pendingHandoff: agentHandoffPending,
    translate: key => t(key),
    sessionCreated: id => broadcastSessionCreated(id),
    sessionPatched: (...args) => broadcastSessionPatched(...args),
    companionRoutes: target => createImCompanionRouteDeps(target),
  });
}
