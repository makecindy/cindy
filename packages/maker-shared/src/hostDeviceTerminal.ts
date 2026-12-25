import type { HostIpcOwnerStamp } from './hostIpcRegistry.js';

export type TerminalFrame = { generation: number; instance: string } &
  ({ chunk: string } | { exit: { code: number | null; signal: string | null } });

export function bindDeviceTerminal(streamId: string, owner: HostIpcOwnerStamp, signal: AbortSignal, current: () => boolean) {
  const targets = new Map<string, (output: TerminalFrame) => void>();
  signal.addEventListener('abort', () => targets.clear(), { once: true });
  return {
    subscribe(id: string, document: AbortSignal, send: (output: TerminalFrame) => void) {
      if (!current() || signal.aborted || document.aborted || targets.has(id)) throw new Error('Terminal unavailable');
      targets.set(id, send);
      document.addEventListener('abort', () => {
        if (targets.get(id) === send) targets.delete(id);
      }, { once: true, signal });
    },
    receive(frame: Record<string, unknown>) {
      const { documentId, ownerStamp, output } = frame;
      if (signal.aborted || frame.streamId !== streamId || typeof documentId !== 'string' || !current() ||
          !ownerStamp || typeof ownerStamp !== 'object' || !('dataOwnerId' in ownerStamp) ||
          ownerStamp.dataOwnerId !== owner.dataOwnerId || !('ownerGeneration' in ownerStamp) ||
          ownerStamp.ownerGeneration !== owner.ownerGeneration || !output || typeof output !== 'object' ||
          !('instance' in output) || typeof output.instance !== 'string' ||
          !('generation' in output) || typeof output.generation !== 'number') return;
      const { instance, generation } = output;
      if ('chunk' in output && typeof output.chunk === 'string') {
        targets.get(documentId)?.({ instance, generation, chunk: output.chunk });
      } else if ('exit' in output && output.exit && typeof output.exit === 'object') {
        const exit = output.exit;
        if ('code' in exit && (exit.code === null || typeof exit.code === 'number') &&
            'signal' in exit && (exit.signal === null || typeof exit.signal === 'string'))
          targets.get(documentId)?.({ instance, generation, exit: { code: exit.code, signal: exit.signal } });
      }
    },
  };
}
