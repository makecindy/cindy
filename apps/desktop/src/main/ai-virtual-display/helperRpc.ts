import { AiVirtualDisplayError } from './types';

export interface HelperRpcProcess {
  pid?: number;
  stdin: NodeJS.WritableStream & {
    end(): void;
    on(event: string, listener: (...args: unknown[]) => void): unknown;
  };
  stdout: NodeJS.ReadableStream & {
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
    off(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  };
  stderr?: { resume(): void };
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
}

const DEFAULT_MAX_LINE_BYTES = 32_768;

interface PendingRequest {
  reqId: number;
  resolve: (reply: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Line-delimited JSON RPC client for long-lived helper processes (macOS
 * CoreGraphics helper and Linux Hyprland helper).
 *
 * Maintains one persistent stdout reader per child process and tags every
 * request with a monotonic `reqId`, so late replies from timed-out commands are
 * drained and discarded rather than settling subsequent commands.
 */
export class HelperRpcClient {
  private buffer = '';
  private nextReqId = 1;
  private hasTimedOut = false;
  private closed = false;
  private active: PendingRequest | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  private readonly onData: (chunk: Buffer | string) => void;
  private readonly onExit: () => void;

  constructor(
    private readonly child: HelperRpcProcess,
    private readonly label: string,
    private readonly timeoutMs: number,
  ) {
    this.onExit = () => {
      this.failAndClose(
        new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_UNAVAILABLE',
          `${this.label} exited unexpectedly.`,
        ),
      );
    };
    this.onData = (chunk: Buffer | string) => {
      this.handleChunk(chunk);
    };

    child.stdout.on('data', this.onData);
    child.on('exit', this.onExit);
    child.on('error', this.onExit);
  }

  private failAndClose(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.detachListeners();
    const pending = this.active;
    this.active = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }

  private detachListeners(): void {
    this.child.stdout.off('data', this.onData);
    this.child.off('exit', this.onExit);
    this.child.off('error', this.onExit);
  }

  private handleChunk(chunk: Buffer | string): void {
    if (this.closed) return;
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (this.buffer.length > DEFAULT_MAX_LINE_BYTES) {
      this.buffer = '';
      this.failAndClose(
        new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_UNAVAILABLE',
          `${this.label} reply exceeded maximum line size.`,
        ),
      );
      return;
    }

    while (true) {
      const nl = this.buffer.indexOf('\n');
      if (nl === -1) break;
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;

      const pending = this.active;
      if (!pending) {
        // Drain late/orphan output emitted while no request is waiting.
        continue;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        this.active = null;
        clearTimeout(pending.timer);
        pending.reject(
          new AiVirtualDisplayError(
            'VIRTUAL_DISPLAY_UNAVAILABLE',
            `Invalid JSON reply from ${this.label}.`,
          ),
        );
        continue;
      }

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.active = null;
        clearTimeout(pending.timer);
        pending.reject(
          new AiVirtualDisplayError(
            'VIRTUAL_DISPLAY_UNAVAILABLE',
            `Malformed reply from ${this.label}.`,
          ),
        );
        continue;
      }

      const record = parsed as Record<string, unknown>;
      const replyReqId = record.reqId;
      if (replyReqId !== undefined) {
        if (replyReqId !== pending.reqId) {
          // Discard late reply belonging to an earlier (timed-out) request.
          continue;
        }
      } else if (this.hasTimedOut) {
        // After any timeout, untagged replies cannot be safely correlated.
        continue;
      }

      this.active = null;
      clearTimeout(pending.timer);
      pending.resolve(record);
    }
  }

  send(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const run = (): Promise<Record<string, unknown>> =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        if (this.closed) {
          reject(
            new AiVirtualDisplayError(
              'VIRTUAL_DISPLAY_UNAVAILABLE',
              `${this.label} exited unexpectedly.`,
            ),
          );
          return;
        }

        const reqId = this.nextReqId++;
        const timer = setTimeout(() => {
          if (this.active?.reqId !== reqId) return;
          this.active = null;
          this.hasTimedOut = true;
          reject(
            new AiVirtualDisplayError(
              'VIRTUAL_DISPLAY_UNAVAILABLE',
              `Timed out waiting for ${this.label}.`,
            ),
          );
        }, this.timeoutMs);
        timer.unref();

        this.active = { reqId, resolve, reject, timer };
        try {
          this.child.stdin.write(`${JSON.stringify({ ...payload, reqId })}\n`);
        } catch {
          if (this.active?.reqId === reqId) {
            this.active = null;
            clearTimeout(timer);
          }
          reject(
            new AiVirtualDisplayError(
              'VIRTUAL_DISPLAY_UNAVAILABLE',
              `${this.label} stdin write failed.`,
            ),
          );
        }
      });

    const next = this.queue.catch(() => undefined).then(run);
    this.queue = next;
    return next;
  }

  dispose(): void {
    this.failAndClose(
      new AiVirtualDisplayError(
        'VIRTUAL_DISPLAY_UNAVAILABLE',
        `${this.label} was closed.`,
      ),
    );
  }
}
