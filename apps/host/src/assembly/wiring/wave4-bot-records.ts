import type { SharedWiringServices } from './services.js';

type Memory = NonNullable<SharedWiringServices['agentGraph']>['maker']['makerMemory'];

export type Wave4BotRecordsServices = Pick<SharedWiringServices, 'admission' | 'hostLog' | 'captureWave4'> & {
  readonly agentGraph: { maker: { makerMemory: Memory } } | null;
  readonly inputQueue: SharedWiringServices['inputQueue'];
};

export function wireWave4BotRecords(ports: Wave4BotRecordsServices) {
  return { botRecordsWriter: {
    lease: () => ports.admission,
    memory: () => ports.agentGraph?.maker.makerMemory,
    refresh: (session: string) => ports.inputQueue.refreshCompanionResources(session),
    operation: (request: Parameters<SharedWiringServices['captureWave4']>[0], channel: string) =>
      ports.captureWave4(request)?.operation('records', channel) ?? null,
    get log() { return ports.hostLog; },
  } };
}
