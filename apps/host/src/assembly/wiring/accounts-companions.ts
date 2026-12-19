import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { BotCreationDraftAssemblyPort } from '../bot-creation-draft.js';
import type { SharedWiringServices } from './services.js';

export type AccountsCompanionsServices = Pick<
  SharedWiringServices,
  'agentGraph' | 'currentGateway' | 'listProviders' | 'runtime'
>;

export function wireAccountsCompanions(ports: AccountsCompanionsServices): { botCreationDraft: BotCreationDraftAssemblyPort } {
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
        };
      },
    },
  };
}
