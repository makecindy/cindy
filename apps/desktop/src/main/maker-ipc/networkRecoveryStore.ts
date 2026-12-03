import type {
  AgentInputNetworkRecoveryReason,
  AgentInputQueuedMessage,
} from '../../shared/agentInputQueue.js';
import { sanitizeQueuedMessageForPersistence } from '../../shared/agentInputQueue.js';
import { isRestorableQueuedMessage } from '../localDb/agentInputQueueSnapshots.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';

export interface NetworkRecoverySnapshot {
  kind: 'active-turn' | 'queue-head';
  item: AgentInputQueuedMessage;
  error: string;
  errorReason?: string;
}

export interface SavedNetworkRecoveryWait extends NetworkRecoverySnapshot {
  id: string;
  sessionId: string;
  reason: AgentInputNetworkRecoveryReason;
  agentDeviceId?: string | null;
  firstFailedAt: number;
  expiresAt: number;
  onlineAttempts: number;
  savedAt: number;
  route: string;
  startupInterruptedAt?: number;
}

/** Reuse the owner-scoped atomic file store, including its cross-process lock. */
export function createNetworkRecoveryStore(options: {
  filePath(): string;
  scopeKey(): string;
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}) {
  const writes = new Set<Promise<unknown>>();
  function track<T>(write: Promise<T>): Promise<T> {
    writes.add(write);
    void write.then(() => writes.delete(write), () => writes.delete(write));
    return write;
  }
  const file = createOverrideSettingsFile<{ waits: Record<string, SavedNetworkRecoveryWait> }>({
    ...options,
    label: 'network-recovery',
    defaults: { waits: {} },
    maxBytes: 16 * 1024 * 1024,
    preserveUnreadableFile: true,
    logLoadedValue: false,
    logReadErrorDetails: false,
    normalize(raw) {
      const source = (raw as { waits?: unknown } | null)?.waits;
      const waits: Record<string, SavedNetworkRecoveryWait> = {};
      if (source && typeof source === 'object' && !Array.isArray(source)) {
        for (const [sid, value] of Object.entries(source)) {
          const v = value as SavedNetworkRecoveryWait | null;
          if (
            !v ||
            v.sessionId !== sid ||
            typeof v.id !== 'string' ||
            !v.id ||
            !['active-turn', 'queue-head'].includes(v.kind) ||
            typeof v.error !== 'string' ||
            (v.errorReason !== undefined && typeof v.errorReason !== 'string') ||
            typeof v.route !== 'string' ||
            (v.reason !== 'network' && v.reason !== 'remote-device') ||
            !Number.isFinite(v.firstFailedAt) ||
            v.firstFailedAt <= 0 ||
            !Number.isFinite(v.expiresAt) ||
            v.expiresAt <= 0 ||
            !Number.isFinite(v.savedAt) ||
            (v.startupInterruptedAt !== undefined &&
              (!Number.isFinite(v.startupInterruptedAt) || v.startupInterruptedAt <= 0 || v.kind !== 'queue-head')) ||
            !Number.isInteger(v.onlineAttempts) ||
            v.onlineAttempts < 0 ||
            (v.agentDeviceId !== undefined &&
              v.agentDeviceId !== null &&
              typeof v.agentDeviceId !== 'string') ||
            !isRestorableQueuedMessage(v.item) ||
            v.item.sharedTaskAuthor
          ) {
            continue;
          }
          Object.defineProperty(waits, sid, {
            enumerable: true,
            configurable: true,
            writable: true,
            value: { ...v, item: sanitizeQueuedMessageForPersistence(v.item) },
          });
        }
      }
      return { waits };
    },
  });
  return {
    async flush() {
      await Promise.all([...writes]);
    },
    readAll() {
      file.invalidateIfChanged();
      return Object.values(file.read().waits);
    },
    readAllStrict() {
      return Object.values(file.readStrict().waits);
    },
    async save(value: SavedNetworkRecoveryWait, isCurrent = () => true): Promise<boolean> {
      let saved = false;
      await track(
        file.updateAtomic((current) => {
          if (!isCurrent()) return { waits: current.value.waits };
          saved = true;
          return {
            waits: {
              ...current.value.waits,
              [value.sessionId]: {
                ...value,
                item: sanitizeQueuedMessageForPersistence(value.item),
              },
            },
          };
        }),
      );
      return saved;
    },
    /** Delete before dispatch: a second instance or restart cannot replay a claimed turn. */
    async take(sessionId: string, id: string): Promise<boolean> {
      let taken = false;
      await track(
        file.updateAtomic((current) => {
          const waits = { ...current.value.waits };
          if (waits[sessionId]?.id === id) {
            delete waits[sessionId];
            taken = true;
          }
          return { waits };
        }),
      );
      return taken;
    },
  };
}
