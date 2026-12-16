import type { BackendKind, BackendRequest, BackendResult, BrowserBackend } from './types.js';

interface RouterLogger {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
}

export class BackendRouter implements BrowserBackend {
  get kind(): BackendKind {
    return this.current.kind;
  }

  private current: BrowserBackend;

  constructor(initial: BrowserBackend, private readonly logger: RouterLogger) {
    this.current = initial;
  }

  call(request: BackendRequest): Promise<BackendResult> {
    return this.current.call(request);
  }

  getCurrentBackendKind(): BackendKind {
    return this.current.kind;
  }

  getBackendIdentity(): object {
    return this.current;
  }

  async probeActiveControl(options?: { ensureHost?: boolean }): Promise<void> {
    await this.current.probeControl?.(options);
  }

  async setBackend(next: BrowserBackend): Promise<void> {
    if (this.current === next) return;
    const previous = this.current;
    next.activate?.();
    this.current = next;
    this.logger.info('browser backend switched', {
      from: previous.kind,
      to: next.kind,
    });
    try {
      await previous.dispose();
    } catch (err) {
      this.logger.warn('outgoing backend dispose threw (ignored)', err);
    }
  }

  async restartBackend(next: BrowserBackend): Promise<void> {
    if (this.current === next) return;
    const previous = this.current;
    if (previous.kind !== next.kind) {
      throw new Error(`browser backend restart kind mismatch: ${previous.kind} -> ${next.kind}`);
    }
    try {
      await previous.dispose();
    } catch (err) {
      this.logger.warn('restarted backend dispose threw (ignored)', err);
    }
    this.current = next;
    this.logger.info('browser backend restarted', { kind: next.kind });
  }

  async dispose(): Promise<void> {
    try {
      await this.current.dispose();
    } catch (err) {
      this.logger.warn('active backend dispose threw (ignored on quit path)', err);
    }
  }
}
