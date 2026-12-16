export type ImAccountGeneration = number;

let active = true;
let ownership: { key: string; holders: Set<symbol>; releasePorts?: () => void } | undefined;
let generation: ImAccountGeneration = 0;
const inFlightByGeneration = new Map<ImAccountGeneration, Set<Promise<unknown>>>();

const ACCOUNT_SCOPE_CLOSED_CODE = 'IM_ACCOUNT_SCOPE_CLOSED';

export class ImAccountScopeClosedError extends Error {
  readonly code = ACCOUNT_SCOPE_CLOSED_CODE;

  constructor() {
    super('[IM_NOT_READY] IM account changed before operation ran');
    this.name = 'ImAccountScopeClosedError';
  }
}

export function activateImAccountBoundary(): void {
  if (active) return;
  generation += 1;
  active = true;
}

export function deactivateImAccountBoundary(): void {
  if (!active) return;
  const releasePorts = ownership?.releasePorts;
  ownership = undefined;
  active = false;
  generation += 1;
  releasePorts?.();
}

export function releaseImPortsWhenUnowned(key: string, release: () => void) {
  if (ownership?.key === key) ownership.releasePorts = release;
  else release();
}

export function acquireImAccountBoundary(key: string) {
  if (ownership && ownership.key !== key) deactivateImAccountBoundary();
  activateImAccountBoundary();
  ownership ??= { key, holders: new Set() };
  const holder = Symbol();
  ownership.holders.add(holder);
  function release() {
    if (ownership?.holders.delete(holder) && !ownership.holders.size) deactivateImAccountBoundary();
  }
  return { generation, release };
}

export function captureImAccountGeneration(): ImAccountGeneration | null {
  return active ? generation : null;
}

export function isImAccountGenerationCurrent(token: ImAccountGeneration): boolean {
  return active && token === generation;
}

export function runInImAccountGeneration<T>(
  token: ImAccountGeneration,
  operation: () => Promise<T>,
): Promise<T> {
  const tracked = Promise.resolve().then(async () => {
    if (!isImAccountGenerationCurrent(token)) throw new ImAccountScopeClosedError();
    return operation();
  });
  const inFlight = inFlightByGeneration.get(token) ?? new Set<Promise<unknown>>();
  inFlightByGeneration.set(token, inFlight);
  inFlight.add(tracked);
  const remove = (): void => {
    inFlight.delete(tracked);
    if (inFlight.size === 0) inFlightByGeneration.delete(token);
  };
  void tracked.then(remove, remove);
  return tracked;
}

export async function waitForImAccountGenerationIdle(token: ImAccountGeneration): Promise<void> {
  while (true) {
    const inFlight = inFlightByGeneration.get(token);
    if (!inFlight || inFlight.size === 0) return;
    await Promise.allSettled([...inFlight]);
  }
}

export function isImAccountScopeClosedError(error: unknown): boolean {
  return (
    error instanceof ImAccountScopeClosedError ||
    (typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === ACCOUNT_SCOPE_CLOSED_CODE)
  );
}
