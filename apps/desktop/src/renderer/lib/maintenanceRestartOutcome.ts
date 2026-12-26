import { extractIpcError } from '@/utils/ipcError';

export type MaintenanceRestartOutcome = 'accepted' | 'refused';
export type MaintenanceRestartWait = MaintenanceRestartOutcome | 'owner-changed';

const RETRYABLE_CODES: ReadonlySet<string> = new Set(['RESULT_UNKNOWN', 'CONNECTION_TIMEOUT']);
const FIRST_PAUSE_MS = 1_000;
const MAX_PAUSE_MS = 30_000;

const pauseFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function waitForMaintenanceRestartOutcome(
  read: () => Promise<{ outcome: MaintenanceRestartOutcome }>,
  alive: () => boolean,
  pause: (ms: number) => Promise<void> = pauseFor,
): Promise<MaintenanceRestartWait | null> {
  let delay = 0;
  while (alive()) {
    try {
      const reply = await read();
      return alive() ? reply.outcome : null;
    } catch (error) {
      const code = extractIpcError(error)?.code ?? '';
      if (code === 'OWNER_CHANGED') return alive() ? 'owner-changed' : null;
      if (!RETRYABLE_CODES.has(code)) return null;
    }
    if (delay) await pause(delay);
    delay = Math.min(MAX_PAUSE_MS, delay ? delay * 2 : FIRST_PAUSE_MS);
  }
  return null;
}
