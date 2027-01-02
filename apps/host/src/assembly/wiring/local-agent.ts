import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionCommitted, onAppSessionInvalidated, onAppSessionStable } from '../../../../desktop/src/main/appSessionState.js';
import { createMainI18n } from '../../../../desktop/src/main/i18n.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { localAgentMessageWith } from '../../../../desktop/src/main/local-agent/messagesCore.js';
import { createHostProviderExecutionCheck } from '../../agent/send-preflight.js';
import { createLocalAgentOwner } from '../../agent/wave4/localAgentOwnerCore.js';
import { refuseRemoteLocalAgentRoute } from '../../agent/wave4/localAgentHostCore.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { assembleLocalAgent, captureLocalAgentServices, type LocalAgentServices } from '../local-agent.js';
import type { ProfileModelsServices } from './profile-models.js';
import type { SharedWiringServices } from './services.js';

export type LocalAgentWiringServices = Omit<LocalAgentServices, 'agentGraph'> & Pick<SharedWiringServices,
  'agentGraph' | 'runtime' | 'profileHolds' | 'ownerBoundary' | 'hostLog' | 'currentGateway'
> & Pick<ProfileModelsServices, 'providerConfig' | 'hostProviderGroups' | 'hostProviderBindings'> & {
  readonly layout: { readonly version: string; readonly packaged: boolean };
};

export function wireLocalAgent(services: LocalAgentWiringServices) {
  let i18n: ReturnType<typeof createMainI18n> | undefined;
  type Graph = NonNullable<LocalAgentWiringServices['agentGraph']>;
  const views = new WeakMap<Graph, LocalAgentServices['agentGraph']>();
  const view = (graph: Graph | null) => {
    if (!graph) return null;
    const known = views.get(graph);
    if (known) return known;
    const created = Object.freeze({ maker: graph.maker });
    views.set(graph, created);
    return created;
  };
  const live: LocalAgentServices = {
    get agentGraph() { return view(services.agentGraph); },
    get inputQueue() { return services.inputQueue; },
    get insertSessionMessage() { return services.insertSessionMessage; },
    get pendingHandoff() { return services.pendingHandoff; },
    get eventHub() { return services.eventHub; },
    get sessionControlAdmission() { return services.sessionControlAdmission; },
    hostWriteRefusal: () => services.hostWriteRefusal(),
    readSessionOwnerStamp: () => services.readSessionOwnerStamp(),
    captureWave4: (...args) => services.captureWave4(...args),
  };
  const owner = createLocalAgentOwner({
    generation() {
      const graph = services.agentGraph;
      const stamp = services.readSessionOwnerStamp();
      const lease = services.sessionControlAdmission?.current();
      const db = getCurrentDbClientSnapshot();
      if (!graph || services.runtime.state !== 'ready' || !stamp?.dataOwnerId || !lease || !db ||
          db.userId !== stamp.dataOwnerId || isAppSessionBoundaryPending() || services.hostWriteRefusal()) return null;
      const active = getActiveDataOwnerPushStamp();
      if (active.dataOwnerId !== stamp.dataOwnerId || active.ownerGeneration !== stamp.ownerGeneration) return null;
      const queue = services.inputQueue;
      return [graph, lease, db, stamp.dataOwnerId, stamp.ownerGeneration, queue, queue?.profileHoldGeneration(),
        services.insertSessionMessage];
    },
    async install(signal) {
      const wired = captureLocalAgentServices(live);
      i18n ??= createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
      const { t } = i18n;
      const executable = createHostProviderExecutionCheck({
        hostProviderGroups: services.hostProviderGroups, hostProviderBindings: services.hostProviderBindings,
      });
      const region = resolveHostRegion() as 'global' | 'cn' | 'dev';
      const { packaged, version } = services.layout;
      const agent = await assembleLocalAgent({
        ...wired, signal,
        environment: {
          providers: async () => await services.providerConfig?.publicViewsReadOnly(Boolean(services.currentGateway())) ?? [],
          remoteModels: async () => [],
          async routing(check) {
            check();
            return {
              async resolve(route) {
                check();
                refuseRemoteLocalAgentRoute(route);
                executable(route.sessionId, route.providerId);
                return { providerId: route.providerId };
              },
              track: () => () => {},
            };
          },
          message: code => localAgentMessageWith(t, code),
          warn: code => services.hostLog.warn('local agent request failed', { code }),
          t, version,
        },
        instance: {
          info: { kind: !packaged || region === 'dev' ? 'development' : 'installed', region },
          packaged, personalRuntime: false,
        },
      });
      return { bindings: agent.bindings, registered: agent.registered, close: agent.close };
    },
    subscribe(listener) {
      const offs = [services.profileHolds.subscribe(listener), onAppSessionInvalidated(listener)];
      return () => { for (const off of offs) off(); };
    },
    fence: listener => services.ownerBoundary.onStop(listener),
    resume(listener) {
      const offs = [onAppSessionCommitted(listener), onAppSessionStable(listener)];
      return () => { for (const off of offs) off(); };
    },
    warn: code => services.hostLog.warn('local agent service', { code }),
  });
  return { localAgent: owner };
}
