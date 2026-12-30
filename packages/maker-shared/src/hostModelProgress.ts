import type { HostIpcOwnerStamp } from './hostIpcRegistry.js';

export type ModelProgressKind = 'pull' | 'install';
export type ModelProgressFrame = {
  type: 'host_model_progress';
  kind: ModelProgressKind;
  documentId: string;
  streamId: string;
  operationId: string;
  ownerStamp: HostIpcOwnerStamp;
  progress: Record<string, unknown>;
};

const phases = {
  pull: ['starting', 'manifest', 'downloading', 'verifying', 'writing', 'success', 'error', 'paused', 'cancelled'],
  install: ['resolving', 'downloading', 'verifying', 'extracting', 'starting', 'success', 'error', 'cancelled'],
};
const text = (value: unknown, max: number) => typeof value === 'string' && value.length <= max;
const number = (value: unknown, max = Number.MAX_SAFE_INTEGER) =>
  value === undefined || (typeof value === 'number' && value >= 0 && value <= max);

function valid(frame: ModelProgressFrame, download: (value: unknown) => boolean) {
  const { kind, progress: value } = frame;
  if (!value || typeof value !== 'object' || (kind !== 'pull' && kind !== 'install')) return false;
  const keys = ['done', 'phase', 'completed', 'total', 'percent', 'bytesPerSecond', 'error', 'download',
    ...(kind === 'pull' ? ['name', 'status'] : ['version'])];
  return Object.keys(value).every(key => keys.includes(key))
    && typeof value.done === 'boolean' && typeof value.phase === 'string' && phases[kind].includes(value.phase)
    && number(value.completed) && number(value.total) && number(value.percent, 100) && number(value.bytesPerSecond)
    && (value.error === undefined || text(value.error, 2048)) && (value.download === undefined || download(value.download))
    && (kind === 'pull' ? text(value.name, 512) && text(value.status, 1024) : value.version === undefined || text(value.version, 128));
}

export function bindModelProgress(streamId: string, owner: HostIpcOwnerStamp, signal: AbortSignal,
  current: () => boolean, download: (value: unknown) => boolean) {
  const targets = new Map<string, (value: ModelProgressFrame) => void>();
  signal.addEventListener('abort', () => targets.clear(), { once: true });
  return {
    subscribe(documentId: string, operationId: string, kind: ModelProgressKind, lifetime: AbortSignal,
      receive: (value: Record<string, unknown>) => void) {
      if (!current() || lifetime.aborted || targets.has(operationId)) throw new Error('Invalid model operation');
      const deliver = (frame: ModelProgressFrame) => {
        if (frame.kind === kind && frame.documentId === documentId && !lifetime.aborted) receive(frame.progress);
      };
      const off = () => {
        lifetime.removeEventListener('abort', off);
        if (targets.get(operationId) === deliver) targets.delete(operationId);
      };
      targets.set(operationId, deliver);
      lifetime.addEventListener('abort', off, { once: true });
      return off;
    },
    receive(frame: Record<string, unknown>) {
      const value = frame as ModelProgressFrame;
      if (value.type !== 'host_model_progress' || value.streamId !== streamId || !current()
        || value.ownerStamp?.dataOwnerId !== owner.dataOwnerId || value.ownerStamp?.ownerGeneration !== owner.ownerGeneration
        || !valid(value, download)) return;
      targets.get(value.operationId)?.(value);
    },
  };
}
