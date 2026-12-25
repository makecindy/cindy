import { EventEmitter } from 'node:events';
import { decodeAotMessage, encodeAotMessage } from './jsonlProtocol.js';

export interface HelperParentPort<Data = unknown> {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: Data }) => void): void;
  once(event: 'message', listener: (event: { data: Data }) => void): void;
}

class StdioParentPort extends EventEmitter implements HelperParentPort {
  private buffer = '';

  constructor() {
    super();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      this.buffer += chunk;
      for (let newline = this.buffer.indexOf('\n'); newline >= 0; newline = this.buffer.indexOf('\n')) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (line) this.emitLine(line);
      }
    });
    process.stdin.on('end', () => {
      const pending = this.buffer.trim();
      this.buffer = '';
      if (pending) this.emitLine(pending);
    });
  }

  postMessage(message: unknown): void {
    process.stdout.write(`${encodeAotMessage(message)}\n`);
  }

  private emitLine(line: string): void {
    let value: unknown;
    try {
      value = decodeAotMessage(line);
    } catch {
      return;
    }
    this.emit('message', { data: value });
  }
}

export function resolveHelperParentPort<Data = unknown>(): HelperParentPort<Data> | undefined {
  const native = (process as unknown as { parentPort?: HelperParentPort<Data> }).parentPort;
  if (native) return native;
  if (!process.argv.includes('--stdio')) return undefined;
  return new StdioParentPort() as unknown as HelperParentPort<Data>;
}
