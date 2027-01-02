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

export function createClusterHandoff<T extends HandoffSession>(sessions: Map<string, T>, owns: (networkId: string) => boolean) {
  const pending = new Map<string, Batch>();

  function cancel(): void {
    for (const batch of new Set(pending.values())) clearTimeout(batch.timer);
    pending.clear();
  }

  function schedule(leaving: boolean, windowMs: number): void {
    const groups: Networks = new Map();
    for (const [id, session] of sessions) {
      const network = session.principal.networkId;
      if (pending.has(network) || (!leaving && owns(network))) continue;
      const ids = groups.get(network);
      if (ids) ids.push(id);
      else groups.set(network, [id]);
    }
    const close = (networks: Networks) => {
      for (const [network, ids] of networks) {
        pending.delete(network);
        if (!leaving && owns(network)) continue;
        for (const id of ids) {
          const session = sessions.get(id);
          if (!session) continue;
          sessions.delete(id);
          session.ws.close(1012, leaving ? 'replica leaving' : 'network moved');
        }
      }
    };
    const slots = Math.min(groups.size, 1 + Math.floor(windowMs / BATCH_INTERVAL_MS));
    const batches = Array.from({ length: slots }, (): Networks => new Map());
    let index = 0;
    for (const [network, ids] of groups) batches[index++ % slots].set(network, ids);
    batches.forEach((networks, slot) => {
      if (slot === 0) { close(networks); return; }
      const timer = setTimeout(() => close(networks), slot * BATCH_INTERVAL_MS);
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
    schedule(false, MAX_STAGGER_MS);
  }

  async function drain(drainMs = 0): Promise<void> {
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
    schedule(true, Math.min(MAX_STAGGER_MS, Math.floor(closeMs / 2)));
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

  return { move, cancel, drain };
}
