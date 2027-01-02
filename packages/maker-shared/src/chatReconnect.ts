export const CHAT_CONNECTION_STABLE_MS = 10_000;

const SERVICE_RESTART_CLOSE_CODE = 1012;
const SERVICE_RESTART_MIN_DELAY_MS = 1_000;
const SERVICE_RESTART_MAX_DELAY_MS = 10_000;

export interface ChatConnectionEnd {
  closeCode?: number;
  healthySince?: number;
}

const between = (minMs: number, maxMs: number) => Math.round(minMs + Math.random() * (maxMs - minMs));

export function serviceRestartDelayMs(closeCode?: number): number {
  return closeCode === SERVICE_RESTART_CLOSE_CODE ? between(SERVICE_RESTART_MIN_DELAY_MS, SERVICE_RESTART_MAX_DELAY_MS) : 0;
}

export function createChatReconnectBackoff({ baseMs, maxMs }: { baseMs: number; maxMs: number }) {
  let attempt = 0;
  return {
    nextDelay({ closeCode, healthySince }: ChatConnectionEnd = {}): number {
      if (healthySince !== undefined && Date.now() - healthySince >= CHAT_CONNECTION_STABLE_MS) attempt = 0;
      const ceilingMs = Math.min(maxMs, baseMs * 2 ** attempt++);
      const backoffMs = between(ceilingMs / 2, ceilingMs);
      return Math.max(backoffMs, serviceRestartDelayMs(closeCode));
    },
    reset(): void { attempt = 0; },
  };
}
