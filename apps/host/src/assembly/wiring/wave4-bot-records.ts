import type { SharedWiringServices } from './services.js';

type Memory = NonNullable<SharedWiringServices['agentGraph']>['maker']['makerMemory'];

export type Wave4BotRecordsServices = Pick<SharedWiringServices, 'admission' | 'hostLog'> & {
  readonly agentGraph: { maker: { makerMemory: Memory } } | null;
  readonly inputQueue: SharedWiringServices['inputQueue'];
};

export function wireWave4BotRecords(ports: Wave4BotRecordsServices) {
  return { botRecordsWriter: {
    lease: () => ports.admission,
    memory: () => ports.agentGraph?.maker.makerMemory,
    refresh: (session: string) => ports.inputQueue.refreshCompanionResources(session),
    get log() { return ports.hostLog; },
  } };
}
