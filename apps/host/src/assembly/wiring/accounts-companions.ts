import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { installHostMediaInvocationRuntime } from '../../agent/media-invocation-runtime.js';
import { createHostBotCreationAvatarGenerator } from '../../agent/wave4/botCreationAvatarCore.js';
import { readAuthEndpoints } from '../../auth/endpoints.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import type { BotCreationDraftAssemblyPort } from '../bot-creation-draft.js';
import type { CoreServices } from './core.js';
import type { SharedWiringServices } from './services.js';

export type AccountsCompanionsServices = Pick<
  SharedWiringServices,
  | 'account' | 'accountUser' | 'agentGraph' | 'currentGateway' | 'gatewayMedia' | 'inputQueue' | 'listProviders'
  | 'runtime' | 'serverApi'
> & Pick<CoreServices, 'assertHostIpcWritable'>;

export function wireAccountsCompanions(ports: AccountsCompanionsServices): { botCreationDraft: BotCreationDraftAssemblyPort } {
  const generateAvatar = wireAvatarGeneration(ports);
  return {
    botCreationDraft: {
      capture() {
        const graph = ports.agentGraph;
        const ownerId = ports.runtime.owner;
        if (!graph?.listBotCreationCapabilities) return null;
        const listCapabilities = graph.listBotCreationCapabilities;
        const assertCurrent = () => {
          if (ports.agentGraph !== graph || ports.runtime.owner !== ownerId) {
            throwIpcError('PRECONDITION_FAILED', 'Companion draft runtime changed');
          }
        };
        return {
          assertCurrent,
          async listProviders() {
            assertCurrent();
            const result = await ports.listProviders({ gateway: ports.currentGateway(), ownerId });
            assertCurrent();
            return result.providers;
          },
          listCreationCapabilities(input) {
            assertCurrent();
            return listCapabilities(input);
          },
          requestUtilityText(prompt, options) {
            assertCurrent();
            return graph.autoReview.oneShot.requestUtilityText(graph.maker, prompt, options);
          },
          generateAvatar,
        };
      },
    },
  };
}

function wireAvatarGeneration(ports: AccountsCompanionsServices) {
  const media = ports.gatewayMedia;
  if (!media) return undefined;
  const realm = () => (ports.account.realm ?? resolveHostRegion()) as 'cn' | 'global';
  const imageMediaGate = installHostMediaInvocationRuntime({
    gateway: () => media.captureGateway(),
    account: () => ({ authenticated: ports.account.authenticated, realm: ports.account.realm, userId: ports.accountUser?.id ?? null }),
    serverApi: (path, options) => ports.serverApi(path, options),
    modelAccessApiBaseUrl: () => readAuthEndpoints(realm()).modelAccessApiBaseUrl ?? '',
    billingCurrency: () => media.billingCurrency(),
    assertProfileWritable: () => ports.assertHostIpcWritable(),
    holdGeneration: () => ports.inputQueue.profileHoldGeneration(),
    enqueueSessionWrite: (sessionId, label, write) => ports.inputQueue.imBehindDurableWrites(sessionId, label, write),
  });
  return createHostBotCreationAvatarGenerator({
    callCindyMedia: imageMediaGate.bind(() => ports.assertHostIpcWritable()),
  });
}
