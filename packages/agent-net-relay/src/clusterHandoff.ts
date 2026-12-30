import WebSocket from 'ws';

const MAX_STAGGER_MS = 400;
const BATCH_INTERVAL_MS = 20;
const CLOSE_TIMEOUT_MS = 1_000;

interface HandoffSession {
  principal: { networkId: string };
  ws: {
    readyState: number;
    close(code: number, reason: string): void;
    once(event: 'close', listener: () => void): void;
    off(event: 'close', listener: () => void): void;
  };
}

type Networks = Map<string, string[]>;
interface Batch { networks: Networks; timer: ReturnType<typeof setTimeout> }

export async function withinDeadline(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([work, new Promise<void>(resolve => {
      timer = setTimeout(resolve, ms);
      timer.unref();
    })]);
  } finally { clearTimeout(timer); }
}

export function createClusterHandoff<T extends HandoffSession>(
  sessions: Map<string, T>, owns: (networkId: string) => boolean,
  depart: (session: T, drainRemainingMs: number | undefined, close: (code?: number, reason?: string) => void) => void
    = (_session, _remaining, close) => close(),
) {
  const pending = new Map<string, Batch>();

  function cancel(): void {
    for (const batch of new Set(pending.values())) clearTimeout(batch.timer);
    pending.clear();
  }

  function schedule(windowMs: number, drainMs?: number): void {
    const leaving = drainMs !== undefined;
    const groups: Networks = new Map();
    for (const [id, session] of sessions) {
      const network = session.principal.networkId;
      if (pending.has(network) || (!leaving && owns(network))) continue;
      const ids = groups.get(network);
      if (ids) ids.push(id);
      else groups.set(network, [id]);
    }
    const dispatch = (networks: Networks, remainingMs?: number) => {
      for (const [network, ids] of networks) {
        pending.delete(network);
        if (!leaving && owns(network)) continue;
        for (const id of ids) {
          const session = sessions.get(id);
          if (!session) continue;
          depart(session, remainingMs, (code = 1012, reason = leaving ? 'replica leaving' : 'network moved') => {
            if (sessions.get(id) !== session) return;
            sessions.delete(id);
            session.ws.close(code, reason);
          });
        }
      }
    };
    const slots = Math.min(groups.size, 1 + Math.floor(windowMs / BATCH_INTERVAL_MS));
    const batches = Array.from({ length: slots }, (): Networks => new Map());
    let index = 0;
    for (const [network, ids] of groups) batches[index++ % slots].set(network, ids);
    const deadline = drainMs === undefined ? undefined : performance.now() + drainMs;
    batches.forEach((networks, slot) => {
      if (slot === 0) { dispatch(networks, drainMs); return; }
      const timer = setTimeout(() => {
        dispatch(networks, deadline === undefined ? undefined : Math.max(0, Math.floor(deadline - performance.now())));
      }, slot * BATCH_INTERVAL_MS);
      timer.unref();
      const batch = { networks, timer };
      for (const network of networks.keys()) pending.set(network, batch);
    });
  }

  function move(): void {
    for (const [network, batch] of pending) {
      if (!owns(network)) continue;
      pending.delete(network);
      batch.networks.delete(network);
      if (!batch.networks.size) clearTimeout(batch.timer);
    }
    schedule(MAX_STAGGER_MS);
  }

  async function drain(drainMs?: number): Promise<void> {
    cancel();
    const waiting = new Set([...sessions.values()].map(session => session.ws).filter(ws => ws.readyState !== WebSocket.CLOSED));
    let finish!: () => void;
    const closed = new Promise<void>(resolve => { finish = resolve; });
    function onClose(this: HandoffSession['ws']) {
      waiting.delete(this);
      if (!waiting.size) finish();
    }
    for (const ws of waiting) ws.once('close', onClose);
    const closeMs = Math.min(drainMs || CLOSE_TIMEOUT_MS, CLOSE_TIMEOUT_MS);
    schedule(Math.min(MAX_STAGGER_MS, Math.floor(closeMs / 2)), drainMs ?? CLOSE_TIMEOUT_MS);
    try {
      await Promise.all([
        waiting.size ? withinDeadline(closed, closeMs) : undefined,
        drainMs ? new Promise<void>(resolve => { setTimeout(resolve, drainMs).unref(); }) : undefined,
      ]);
    } finally {
      cancel();
      for (const ws of waiting) ws.off('close', onClose);
    }
  }

  return { move, cancel, drain, isPending: (networkId: string) => pending.has(networkId) };
}
