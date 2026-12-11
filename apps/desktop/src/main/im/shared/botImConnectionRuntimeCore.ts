import type { BotImConnectionRecord } from '../../../shared/botImConnection';
import type { BotImTransportInstance } from './botImConnectionCore';

export interface LiveInstance {
  record: BotImConnectionRecord;
  transport: BotImTransportInstance;
  offStatus: () => void;
}

export function createBotImConnectionRuntimeCore(warn: (message: string) => void) {
  const instances = new Map<string, LiveInstance>();
  const unconfirmedBotCloses = new Set<LiveInstance>();

  async function closeBotTransport(live: LiveInstance): Promise<boolean> {
    try {
      await live.transport.im.dispose();
      unconfirmedBotCloses.delete(live);
      return true;
    } catch (err) {
      unconfirmedBotCloses.add(live);
      warn(`bot im connection ${live.record.id}: dispose failed: ${String(err)}`);
      return false;
    }
  }

  async function releaseInstance(live: LiveInstance, requireClosed = false): Promise<void> {
    if (!requireClosed) live.offStatus();
    const closed = await closeBotTransport(live);
    if (requireClosed && !closed) return;
    if (requireClosed) live.offStatus();
    live.transport.orchestrator.unregister();
    if (instances.get(live.record.id) === live) instances.delete(live.record.id);
  }

  async function stopBotImConnections(requireClosed = false): Promise<void> {
    for (const live of [...unconfirmedBotCloses]) {
      if (instances.get(live.record.id) !== live) await closeBotTransport(live);
    }
    for (const live of [...instances.values()]) await releaseInstance(live, requireClosed);
    if (requireClosed && unconfirmedBotCloses.size > 0) throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  }

  return { instances, releaseInstance, stopBotImConnections };
}
