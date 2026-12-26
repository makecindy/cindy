import { pluginTargetRejectionMessage, type PluginTargetStore, type PluginTargetTerminal } from '../cindy-brain/pluginTargetSlot.js';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { createLogger } from '../logger.js';
import { describeErrorChain } from '../utils/errorChain.js';
import { AcceptedCallbackDispatchCancelled, AcceptedInputRejected } from './acceptedCallbackRunner.js';
import type { SessionExecutionIdentity } from './sessionExecutionOwnership.js';

const log = createLogger('plugin-targets');

export async function assertPluginTargetQueuedInput(
  taskId: string,
  item: AgentInputQueuedMessage,
  ports: {
    owner(): object | null;
    store(): PluginTargetStore & { settle(id: string, taskId: string, terminal: PluginTargetTerminal): Promise<void> };
    assertDelivery(taskId: string, clientId: string): Promise<void>;
    execution(): SessionExecutionIdentity;
  },
): Promise<void> {
  const owner = ports.owner();
  try {
    await ports.assertDelivery(taskId, item.clientId);
  } catch (error) {
    if (!owner || ports.owner() !== owner) {
      throw new AcceptedCallbackDispatchCancelled('Plugin target delivery is no longer authorized');
    }
    try {
      await ports.store().settle(item.clientId, taskId, { ...ports.execution(), outcome: 'failed' });
    } catch (settleError) {
      log.warn('Plugin target terminal receipt could not be saved', {
        sessionId: taskId, clientId: item.clientId, error: describeErrorChain(settleError),
      });
    }
    throw new AcceptedInputRejected(pluginTargetRejectionMessage(item.sourcePlugin, error));
  }
}
