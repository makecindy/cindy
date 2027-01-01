import type { GhostPipeDispatcher } from './pipeDispatcher.js';

export interface GhostExecutionPipePorts {
  dispatcher(): GhostPipeDispatcher;
  fetch(id: string, payload: unknown): Promise<unknown>;
  network?(id: string, payload: unknown): Promise<unknown>;
  files(id: string, payload: unknown, current: () => boolean): Promise<unknown>;
  library(id: string, payload: unknown): Promise<unknown>;
  download(id: string, payload: unknown, current: () => boolean): Promise<unknown>;
  node(id: string, payload: unknown, current: () => boolean): Promise<unknown>;
  hostTools?(id: string, payload: unknown, current: () => boolean): Promise<unknown>;
  warn(message: string, details: Record<string, unknown>): void;
}

export function createGhostExecutionPipe(ports: GhostExecutionPipePorts) {
  return (id: string, payload: unknown, current: () => boolean): Promise<unknown> | undefined => {
    const type = (payload as { type?: unknown } | null)?.type;
    if (!['tool-ack', 'tool-result', 'tool-progress', 'fetch-request', 'network-request', 'fs-request', 'library-request', 'download-request', 'node-request', 'host-tool-request'].includes(String(type))) return undefined;
    if (!current()) return Promise.reject(new Error('PLUGIN_PAGE_UNAVAILABLE'));
    if (type === 'host-tool-request') return ports.hostTools?.(id, payload, current) ?? Promise.reject(new Error('UNSUPPORTED_CAPABILITY'));
    if (type === 'tool-ack') {
      const ack = payload as {callId?:unknown; executionId?:unknown};
      const dispatcher = ports.dispatcher();
      if (typeof ack.callId !== 'string' || !dispatcher.acceptEvidence(id,ack.callId,ack.executionId)) return Promise.resolve({ok:false});
      return dispatcher.pendingReceipt(ack.callId)?.then(() => ({ ok: true })) ?? Promise.resolve({ ok: true });
    }
    if (type === 'tool-result' || type === 'tool-progress') {
      const dispatcher = ports.dispatcher();
      const outcome = type === 'tool-result' ? dispatcher.handleToolResult(id, payload) : dispatcher.handleToolProgress(id, payload);
      if (!outcome.accepted) ports.warn(`ghost ${type} rejected`, { id, reason: outcome.reason });
      const callId = (payload as {callId?:unknown}).callId;
      const receipt = outcome.accepted && typeof callId === 'string' && dispatcher.pendingReceipt?.(callId);
      if (receipt) return receipt.then(() => ({ ok: true }));
      return Promise.resolve({ ok: true });
    }
    if (type === 'fetch-request') return ports.fetch(id, payload);
    if (type === 'network-request') return ports.network?.(id, payload) ?? Promise.reject(new Error('UNSUPPORTED_CAPABILITY'));
    if (type === 'fs-request') return ports.files(id, payload, current);
    if (type === 'library-request') return ports.library(id, payload);
    if (type === 'download-request') return ports.download(id, payload, current);
    return ports.node(id, payload, current);
  };
}
