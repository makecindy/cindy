import { performance } from 'node:perf_hooks';

export interface StartupTimingLogger {
  debug?(message: string, fields: Record<string, unknown>): void;
}

export interface StartupExecServerStats {
  shortcutEnabled: boolean;
  ancestorLevels: number;
  connections: number;
  answered: number;
  forwarded: number;
}

export interface StartupPersonalCacheStats {
  mode: 'full' | 'incremental';
  cachedFiles: number;
  inlineFiles: number;
  cachedBytes: number;
  inlineBytes: number;
  fallback?: true;
}

export interface StartupPayloadStats {
  uploadBytes?: number;
  chunks?: number;
  fieldBytes?: Record<string, number>;
  personalCache?: StartupPersonalCacheStats;
}

const OPEN_PAYLOAD_SIZE_FIELDS = [
  'options',
  'workspace',
  'projectFiles',
  'ancestorFiles',
  'importFiles',
  'personal',
] as const;

export function openPayloadFieldBytes(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const sizes: Record<string, number> = {};
  for (const key of OPEN_PAYLOAD_SIZE_FIELDS) {
    try {
      const field = (value as Record<string, unknown>)[key];
      const json = field === undefined ? undefined : JSON.stringify(field);
      if (json !== undefined) sizes[key] = Buffer.byteLength(json, 'utf8');
    } catch {
    }
  }
  return sizes;
}

export function remoteAgentStartupTiming(
  log: StartupTimingLogger | undefined,
  context: {
    side: 'controller' | 'transport' | 'host';
    kind: string;
    sessionId?: string;
    runId?: string;
    reconnect?: boolean;
  },
) {
  const started = performance.now();
  const stagesMs: Record<string, number> = {};
  const refs = {
    side: context.side,
    kind: context.kind,
    ...(context.sessionId ? { sessionRef: context.sessionId.slice(0, 8) } : {}),
    ...(context.runId ? { runRef: context.runId.slice(0, 8) } : {}),
    ...(context.reconnect !== undefined ? { reconnect: context.reconnect } : {}),
  };
  const emit = (fields: Record<string, unknown>) => {
    try {
      log?.debug?.('remote agent startup timing', { ...refs, ...fields });
    } catch {
    }
  };
  return {
    async measure<T>(stage: string, operation: () => Promise<T>): Promise<T> {
      const begin = performance.now();
      emit({ stage, status: 'started', elapsedMs: Math.round(begin - started) });
      let status = 'failed';
      try {
        const result = await operation();
        status = 'ok';
        return result;
      } finally {
        const durationMs = Math.max(0, Math.round(performance.now() - begin));
        stagesMs[stage] = (stagesMs[stage] ?? 0) + durationMs;
        emit({ stage, status, durationMs, elapsedMs: Math.round(performance.now() - started) });
      }
    },
    finish(status: 'ok' | 'failed', execServer?: StartupExecServerStats, payload?: StartupPayloadStats) {
      emit({
        stage: 'total',
        status,
        durationMs: Math.round(performance.now() - started),
        stagesMs: { ...stagesMs },
        ...(execServer ? { execServer: { ...execServer } } : {}),
        ...(payload
          ? { payload: { ...payload, ...(payload.fieldBytes ? { fieldBytes: { ...payload.fieldBytes } } : {}) } }
          : {}),
      });
    },
  };
}
