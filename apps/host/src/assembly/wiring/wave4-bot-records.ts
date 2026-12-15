import type { SharedWiringServices } from './services.js';

import type { ReviewModel } from '../../../../desktop/src/main/maker-ipc/botReviewCore.js';

type AgentGraph = NonNullable<SharedWiringServices['agentGraph']>;
type Memory = AgentGraph['maker']['makerMemory'];
type ReviewSource = Pick<AgentGraph, 'maker' | 'autoReview'>;

function isReviewSource(graph: unknown): graph is ReviewSource {
  return typeof graph === 'object' && graph !== null && 'maker' in graph && 'autoReview' in graph;
}

export type Wave4BotRecordsServices = Pick<SharedWiringServices, 'admission' | 'hostLog' | 'captureWave4'> & {
  readonly agentGraph: { maker: { makerMemory: Memory } } | null;
  readonly inputQueue: SharedWiringServices['inputQueue'];
};

export function wireWave4BotRecords(ports: Wave4BotRecordsServices) {
  return { botRecordsWriter: {
    lease: () => ports.admission,
    memory: () => ports.agentGraph?.maker.makerMemory,
    review: (async (prompt, options) => {
      if (!isReviewSource(ports.agentGraph)) throw new Error('Review unavailable');
      const { autoReview, maker } = ports.agentGraph;
      return autoReview.oneShot.requestUtilityText(maker, prompt, options);
    }) satisfies ReviewModel,
    refresh: (session: string) => ports.inputQueue.refreshCompanionResources(session),
    operation: (request: Parameters<SharedWiringServices['captureWave4']>[0], channel: string) =>
      ports.captureWave4(request)?.operation('records', channel) ?? null,
    get log() { return ports.hostLog; },
  } };
}
