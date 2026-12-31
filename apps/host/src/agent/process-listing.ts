const START_LIMIT_MS = 100_000;

let endBy = START_LIMIT_MS;

export function limitStopListings(limitMs: number) { endBy = performance.now() + limitMs; }

export async function listProcesses<T>(list: (timeoutMs: number) => Promise<T>, timeoutMs: number, stepsAfterMs = 1_000): Promise<T> {
  try { return await list(timeoutMs); }
  catch (error) {
    const secondMs = Math.floor(Math.min(timeoutMs * 2, endBy - stepsAfterMs - performance.now()));
    if ((error as { killed?: boolean } | null)?.killed !== true || secondMs <= timeoutMs) throw error;
    console.warn('cindy-host process listing timed out; trying once more');
    return list(secondMs);
  }
}
