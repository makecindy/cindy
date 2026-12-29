import type { ServerResponse } from 'node:http';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { TerminalOutput } from '../../../desktop/src/main/host-window-adapters/m10TerminalHandoff.js';
import { getHostDocumentLifetime } from './document-lifetime.js';

interface TerminalStream {
  streamId: string;
  signal: AbortSignal;
  assertCurrent(): void;
  deliver(output: TerminalOutput): void;
}

const streams = new WeakMap<AbortSignal, TerminalStream>();

export function registerTerminalStream(response: ServerResponse, stream: {
  id: string; current(owner: HostIpcOwnerStamp): boolean;
}, life: { id: string; signal: AbortSignal; assertCurrent(): void }, owner: HostIpcOwnerStamp, authorized: () => boolean) {
  const assertCurrent = () => {
    life.signal.throwIfAborted();
    life.assertCurrent();
    if (!stream.current(owner) || response.destroyed || response.writableEnded || !authorized())
      throw new Error('Terminal stream expired');
  };
  streams.set(life.signal, {
    streamId: stream.id, signal: life.signal, assertCurrent,
    deliver(output) {
      assertCurrent();
      if (response.writableLength > 1024 * 1024) throw new Error('Terminal stream stalled');
      const frame = { type: 'host_device_terminal', documentId: life.id, streamId: stream.id, ownerStamp: owner, output };
      response.write('data: ' + JSON.stringify(frame) + '\n\n');
    },
  });
}

export function terminalStream(context: object) {
  return streams.get(getHostDocumentLifetime(context));
}
