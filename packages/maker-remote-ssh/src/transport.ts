import type { Duplex, Readable } from 'node:stream';
import type { EventEmitter } from 'node:events';
import type { ConnectConfig } from 'ssh2';

export interface RemoteChannel extends Duplex {
  stderr: Readable;
  signal(name: string): void;
  close(): void;
}

export interface RemoteClient extends EventEmitter {
  connect(config: ConnectConfig): unknown;
  end(): unknown;
  destroy?(): unknown;
  exec(command: string, options: { env?: Record<string, string>; pty?: boolean | object },
    callback: (error: Error | undefined, channel: RemoteChannel) => void): unknown;
  forwardIn(address: string, port: number, callback: (error: Error | undefined, port: number) => void): unknown;
  unforwardIn(address: string, port: number, callback: (error?: Error | null) => void): unknown;
}

export type ForwardedChannel = Duplex & { close(): unknown };
