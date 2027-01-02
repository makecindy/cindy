import type { ClientRequest, RequestOptions } from 'node:http';
import type { Socket } from 'node:net';

type HandshakeOptions = RequestOptions & { createConnection(options: RequestOptions): Socket };

export class FeishuHandshakeAgent {
  private readonly pending = new Map<ClientRequest, ReturnType<typeof setTimeout>>();
  private closed = false;

  constructor(private readonly timeoutMs: number) {}

  addRequest(request: ClientRequest, options: HandshakeOptions): void {
    if (this.closed) throw new Error('FEISHU_CONNECTION_CLOSED');
    const socket = options.createConnection(options);
    const timer = setTimeout(() => this.fail(request, 'FEISHU_HANDSHAKE_TIMEOUT'), this.timeoutMs);
    timer.unref();
    this.pending.set(request, timer);
    const settle = () => this.settle(request);
    request.once('upgrade', settle);
    request.once('close', settle);
    request.onSocket(socket);
  }

  close(): void {
    this.closed = true;
    for (const request of [...this.pending.keys()]) this.fail(request, 'FEISHU_CONNECTION_CLOSED');
  }

  private settle(request: ClientRequest): void {
    clearTimeout(this.pending.get(request));
    this.pending.delete(request);
  }

  private fail(request: ClientRequest, reason: string): void {
    this.settle(request);
    request.emit('error', new Error(reason));
    request.destroy();
  }
}
