import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';

export const pendingTaskMoves = new Map<string, () => void>();
const inFlightMoves = new Map<string, Promise<void>>();

export function taskMoveKey(sessionId: string, deviceId?: string | null): string {
  return JSON.stringify([deviceId ?? null, sessionId]);
}

export async function dispatchTaskMove(key: string, move: () => Promise<void>): Promise<void> {
  for (let active = inFlightMoves.get(key); active; active = inFlightMoves.get(key)) {
    await active.catch(() => undefined);
  }
  const request = Promise.resolve().then(move);
  inFlightMoves.set(key, request);
  try {
    await request;
  } finally {
    inFlightMoves.delete(key);
  }
}

export async function moveTaskNow(
  sessionId: string,
  deviceId: string | null | undefined,
  move: () => Promise<void>,
): Promise<void> {
  const key = taskMoveKey(sessionId, deviceId);
  const owner = getDataOwnerGeneration();
  pendingTaskMoves.get(key)?.();
  let superseded = false;
  const cancel = () => { superseded = true; };
  pendingTaskMoves.set(key, cancel);
  await dispatchTaskMove(key, async () => {
    if (pendingTaskMoves.get(key) === cancel) pendingTaskMoves.delete(key);
    if (!superseded && isDataOwnerGenerationCurrent(owner)) await move();
  });
}
