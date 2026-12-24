import { createHostPluginLibraryBindings } from '../../agent/wave4/plugin43/libraryProductionCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createWave4PluginConfirmationsCore } from '../../agent/wave4/pluginConfirmationsCore.js';
import { createWave4PluginInteractionCore } from '../../agent/wave4/pluginInteractionCore.js';
import { readAuthEndpoints } from '../../auth/endpoints.mjs';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import type { PluginsServices } from './plugins.js';
import type { SharedWiringServices } from './services.js';

export type Wave4PluginInteractionServices = Pick<
  SharedWiringServices,
  | 'account'
  | 'admission'
  | 'agentGraph'
  | 'capturePluginAnswer'
  | 'captureWave4'
  | 'currentGateway'
  | 'eventHub'
  | 'hostLog'
  | 'hostWriteRefusal'
  | 'listProviders'
  | 'pluginWindowPrompts'
  | 'profileDir'
  | 'readPluginInteractionSources'
  | 'readSessionOwnerStamp'
  | 'runtime'
  | 'sessionControlAdmission'
  | 'targetedConfirmations'
  | 'taskWriteAdmission'
> & Pick<PluginsServices, 'layout' | 'plugins'>;

export function wireWave4PluginInteraction(ports: Wave4PluginInteractionServices) {
  let confirmationsCore: ReturnType<typeof createWave4PluginConfirmationsCore> | undefined;
  let library: ReturnType<typeof createHostPluginLibraryBindings> | undefined;
  let interactionCore: ReturnType<typeof createWave4PluginInteractionCore> | undefined;
  const runtime = () => interactionCore ??= createWave4PluginInteractionCore({
    profileDir: ports.profileDir,
    admission: ports.taskWriteAdmission,
    lease: () => ports.sessionControlAdmission ? ports.sessionControlAdmission.current() : ports.admission,
    isHeldForDesktop: () => Boolean(ports.hostWriteRefusal()),
    plugins: () => ports.plugins,
    device: () => ports.readPluginInteractionSources().device,
    gateway: () => ports.readPluginInteractionSources().gateway,
    capturePluginAnswer: (caller, session, request, authorize) => ports.capturePluginAnswer(caller, session, request, authorize),
    captureTaskSource(request, registration, id, instance) {
      const broker = ports.targetedConfirmations;
      const lease = ports.admission;
      const graph = ports.agentGraph;
      const session = graph?.maker.getSession(id);
      if (!broker?.assertEndorsed || !lease || !session || session.instanceId !== instance) return null;
      const assertCurrent = () => {
        if (ports.targetedConfirmations !== broker || ports.admission !== lease || ports.agentGraph !== graph ||
            graph?.maker.getSession(id) !== session || session.id !== id || session.instanceId !== instance || session.getStatus() !== 'active' ||
            registration.document !== request.callerDocument || !broker.assertEndorsed)
          throwIpcError('PERMISSION_DENIED', 'Original plugin task source changed');
        lease.assertCurrent();
        broker.assertEndorsed(registration);
      };
      assertCurrent();
      return { lease, assertCurrent };
    },
    getLiveSession: id => ports.agentGraph?.maker.getSession(id),
    localViews: async () => (await ports.listProviders({ gateway: ports.currentGateway(), ownerId: ports.runtime.owner })).providers,
    localAgents: () => ports.agentGraph?.maker.listAvailableAgents() ?? [],
    pluginBaseUrl: () => readAuthEndpoints(
      ports.account.realm === 'cn' || ports.account.realm === 'global' ? ports.account.realm : resolveHostRegion(),
      ports.layout.configDir,
    ).pluginApiBaseUrl ?? '',
    warn: (message, fields) => ports.hostLog.warn(message, fields),
  });
  return {
    wave4PluginConfirmations() {
      return confirmationsCore ??= createWave4PluginConfirmationsCore({
        admission: ports.taskWriteAdmission,
        lease: () => ports.sessionControlAdmission?.current() ?? ports.admission,
        plugins: () => ports.plugins,
        confirmations: () => ports.targetedConfirmations,
        windowPrompts: () => ports.pluginWindowPrompts ?? null,
        readOwnerStamp: () => ports.readSessionOwnerStamp(),
        publishPush: (channel, payload, ownerStamp) => {
          ports.eventHub.publish({ type: 'plugin_push', channel, payload, ownerStamp });
        },
      });
    },
    captureLibraryOverview(request: HostIpcHandlerContext) {
      return ports.captureWave4(request)?.operation('plugins', 'ghosts:library-overview');
    },
    pluginLibrary() {
      return library ??= createHostPluginLibraryBindings(ports);
    },
    capturePluginInteraction(request: HostIpcHandlerContext) {
      const scope = ports.captureWave4(request)?.scope;
      if (!scope) return null;
      const owner = runtime();
      return {
        cardAction: (raw: unknown) => owner.cardAction(request, scope, raw),
        cardGetRemote: (args: readonly unknown[]) => owner.cardGetRemote(request, scope, args),
        cardPendingSnapshot: () => owner.cardPendingSnapshot(request, scope),
        mailPreview: (args: readonly unknown[]) => owner.mailPreview(request, scope, args),
        recordViewActivation: (raw: unknown) => owner.recordViewActivation(request, scope, raw),
        startTaskRoute: (pluginId: unknown, data: unknown) => owner.startTaskRoute(request, scope, pluginId, data),
        answerPluginCall: (sessionId: unknown, raw: unknown) => owner.answerPluginCallLocal(request, scope, sessionId, raw),
      };
    },
  };
}
