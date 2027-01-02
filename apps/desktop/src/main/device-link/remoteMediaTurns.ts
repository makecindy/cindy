import { parseProviderSharePeer, parseSharedTaskPeer } from '@cindy/device-link';

export type RemoteMediaPurpose = 'revalidate' | 'display' | 'requested';

interface Turn {
  purpose: RemoteMediaPurpose;
  recency: number;
  start(): void;
}

interface Lane {
  active: number;
  activeUnrequested: number;
  passedOver: number;
  waiting: Turn[];
}

export interface RemoteMediaTurn {
  want(purpose: RemoteMediaPurpose): void;
  enter(): Promise<void>;
  leave(): void;
  run<T>(work: () => Promise<T>): Promise<T>;
}

const RANK: Record<RemoteMediaPurpose, number> = { revalidate: 0, display: 1, requested: 2 };
const LIMITS = {
  image: { active: 4, unrequested: 3 },
  svgPreview: { active: 2, unrequested: 2 },
} as const;
const OLDEST_TURN_INTERVAL = 4;

const lanes = new Map<string, Lane>();
let recency = 0;

export function remoteMediaTurn(
  ownerScope: string,
  peerId: string,
  initialPurpose: RemoteMediaPurpose,
  kind: keyof typeof LIMITS = 'image',
): RemoteMediaTurn {
  const deviceId = parseSharedTaskPeer(peerId)?.deviceId ?? parseProviderSharePeer(peerId)?.deviceId ?? peerId;
  const key = JSON.stringify([ownerScope, deviceId, kind]);
  const limit = LIMITS[kind];
  let purpose = initialPurpose;
  let queued: { lane: Lane; turn: Turn; withdraw(): void } | undefined;
  let held: { lane: Lane; purpose: RemoteMediaPurpose } | undefined;

  function takeNext(lane: Lane): Turn | undefined {
    const canRun = (turn: Turn) =>
      lane.active < limit.active && (turn.purpose === 'requested' || lane.activeUnrequested < limit.unrequested);
    const oldest = lane.waiting[0];
    let next = lane.passedOver >= OLDEST_TURN_INTERVAL - 1 && oldest && canRun(oldest) ? oldest : undefined;
    if (!next) {
      for (const turn of lane.waiting) {
        if (!canRun(turn)) continue;
        if (!next || RANK[turn.purpose] > RANK[next.purpose]
          || (turn.purpose === next.purpose && turn.recency > next.recency)) next = turn;
      }
    }
    if (!next) return undefined;
    lane.passedOver = next === oldest ? 0 : lane.passedOver + 1;
    lane.waiting.splice(lane.waiting.indexOf(next), 1);
    return next;
  }

  function startWaiting(lane: Lane): void {
    for (let next = takeNext(lane); next; next = takeNext(lane)) {
      lane.active++;
      if (next.purpose !== 'requested') lane.activeUnrequested++;
      next.start();
    }
    if (!lane.active && !lane.waiting.length && lanes.get(key) === lane) lanes.delete(key);
  }

  function enter(): Promise<void> {
    const lane = lanes.get(key) ?? { active: 0, activeUnrequested: 0, passedOver: 0, waiting: [] };
    lanes.set(key, lane);
    return new Promise<void>((resolve, reject) => {
      const turn: Turn = {
        purpose,
        recency: ++recency,
        start: () => {
          queued = undefined;
          held = { lane, purpose: turn.purpose };
          resolve();
        },
      };
      queued = { lane, turn, withdraw: () => reject(new Error('FILE_PEER_CANCELLED')) };
      lane.waiting.push(turn);
      startWaiting(lane);
    });
  }

  function leave(): void {
    if (queued) {
      const { lane, turn, withdraw } = queued;
      queued = undefined;
      const position = lane.waiting.indexOf(turn);
      lane.waiting.splice(position, 1);
      if (position === 0) lane.passedOver = 0;
      withdraw();
      startWaiting(lane);
      return;
    }
    if (!held) return;
    const { lane, purpose: heldAs } = held;
    held = undefined;
    lane.active--;
    if (heldAs !== 'requested') lane.activeUnrequested--;
    startWaiting(lane);
  }

  return {
    enter,
    leave,
    want(wanted) {
      if (RANK[wanted] > RANK[purpose]) purpose = wanted;
      if (!queued) return;
      queued.turn.purpose = purpose;
      queued.turn.recency = ++recency;
      startWaiting(queued.lane);
    },
    async run(work) {
      await enter();
      try {
        return await work();
      } finally {
        leave();
      }
    },
  };
}

export const __testing = { laneCount: () => lanes.size };
