import { createHash } from 'node:crypto';
import type { ModelAccessCredentialSource } from '../../shared/modelAccess.js';


export interface GatewayKeyRejectionDeps {
  canUseCindyGateway(): boolean;
  isSessionBoundaryPending(): boolean;
  getCredentialSource(): ModelAccessCredentialSource | null;
  readCurrentKey(): string | null;
  requestSync(): Promise<unknown>;
  log?: {
    info(message: string): void;
    warn(message: string): void;
  };
  now?(): number;
}

export const CINDY_KEY_REJECTION_RETRIGGER_WINDOW_MS = 5 * 60_000;

export interface GatewayKeyRejectionReporter {
  reportUsedKey(usedKey: string | null | undefined): void;
  reportCurrentKey(): void;
}

export function keyFingerprint(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

interface TriggerRecord {
  fingerprint: string;
  at: number;
}

export function createGatewayKeyRejectionReporter(
  deps: GatewayKeyRejectionDeps,
): GatewayKeyRejectionReporter {
  const now = deps.now ?? Date.now;
  let lastTriggered: TriggerRecord | null = null;
  let lastCurrentKeyTriggered: TriggerRecord | null = null;

  const triggeredRecently = (
    record: TriggerRecord | null,
    fingerprint: string,
    at: number,
  ): boolean => {
    if (!record || record.fingerprint !== fingerprint) return false;
    const elapsed = at - record.at;
    return elapsed >= 0 && elapsed < CINDY_KEY_REJECTION_RETRIGGER_WINDOW_MS;
  };

  const warn = (prefix: string, error: unknown): void => {
    deps.log?.warn(`${prefix}: ${error instanceof Error ? error.message : String(error)}`);
  };

  const currentServerKey = (): string | null => {
    if (!deps.canUseCindyGateway()) return null;
    if (deps.isSessionBoundaryPending()) return null;
    if (deps.getCredentialSource() !== 'server') return null;
    return deps.readCurrentKey() || null;
  };

  const triggerSync = (): void => {
    deps.log?.info('Cindy AI key rejected by gateway, re-syncing credentials');
    void deps.requestSync().catch((error: unknown) => {
      warn('Cindy AI credentials re-sync after key rejection failed', error);
    });
  };

  const guarded = (run: () => void): void => {
    try {
      run();
    } catch (error) {
      warn('Cindy AI key rejection report failed', error);
    }
  };

  return {
    reportUsedKey: (usedKey) => guarded(() => {
      if (!usedKey) return;
      const currentKey = currentServerKey();
      if (!currentKey || currentKey !== usedKey) return;
      const fingerprint = keyFingerprint(usedKey);
      const at = now();
      if (triggeredRecently(lastTriggered, fingerprint, at)) return;
      lastTriggered = { fingerprint, at };
      triggerSync();
    }),
    reportCurrentKey: () => guarded(() => {
      const currentKey = currentServerKey();
      if (!currentKey) return;
      const fingerprint = keyFingerprint(currentKey);
      const at = now();
      if (triggeredRecently(lastTriggered, fingerprint, at)) return;
      if (triggeredRecently(lastCurrentKeyTriggered, fingerprint, at)) return;
      lastCurrentKeyTriggered = { fingerprint, at };
      triggerSync();
    }),
  };
}

export function bearerKeyFromHeaders(headers: HeadersInit | undefined): string | null {
  if (!headers) return null;
  let value: string | null | undefined;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    value = headers.get('authorization');
  } else if (Array.isArray(headers)) {
    value = headers.find(([name]) => name.toLowerCase() === 'authorization')?.[1];
  } else {
    const record = headers as Record<string, string | undefined>;
    const name = Object.keys(record).find((key) => key.toLowerCase() === 'authorization');
    value = name ? record[name] : undefined;
  }
  const match = typeof value === 'string' ? /^Bearer\s+(.+)$/i.exec(value.trim()) : null;
  return match ? match[1].trim() || null : null;
}
