import type { BackendKind, BackendRequest, BackendResult, BrowserBackend } from './types.js';
import { BackendRouter } from './router.js';

interface ControllerLogger {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
}

export interface BrowserBackendControllerOptions {
  initialKind: BackendKind;
  externalBackend: BrowserBackend;
  createRsbBackend: () => BrowserBackend;
  createUserBrowserBackend?: () => BrowserBackend;
  persistKind?: (kind: BackendKind) => void;
  logger: ControllerLogger;
}

export class BrowserBackendController implements BrowserBackend {
  private readonly router: BackendRouter;
  private transition: Promise<void> = Promise.resolve();

  constructor(private readonly opts: BrowserBackendControllerOptions) {
    this.router = new BackendRouter(this.createBackend(opts.initialKind), opts.logger);
  }

  get kind(): BackendKind {
    return this.router.kind;
  }

  call(request: BackendRequest): Promise<BackendResult> {
    return this.router.call(request);
  }

  getCurrentBackendKind(): BackendKind {
    return this.router.getCurrentBackendKind();
  }

  getBackendScope(): { lifecycle: object; backend: object } {
    return { lifecycle: this.transition, backend: this.router.getBackendIdentity() };
  }

  probeActiveControl(options?: { ensureHost?: boolean }): Promise<void> {
    return this.router.probeActiveControl(options);
  }

  setKind(
    kind: BackendKind,
    persistKind: ((kind: BackendKind) => void | Promise<void>) | undefined = this.opts.persistKind,
  ): Promise<boolean> {
    return this.runLifecycle(async () => {
      const changed = this.router.getCurrentBackendKind() !== kind;
      const next = changed ? this.createBackend(kind) : undefined;
      await persistKind?.(kind);
      if (next) await this.router.setBackend(next);
      return changed;
    });
  }

  restartEmbedded(): Promise<boolean> {
    return this.runLifecycle(async () => {
      if (this.router.getCurrentBackendKind() !== 'rsb-webview') return false;
      await this.router.restartBackend(this.createBackend('rsb-webview'));
      return true;
    });
  }

  dispose(): Promise<void> {
    return this.runLifecycle(() => this.router.dispose());
  }

  private createBackend(kind: BackendKind): BrowserBackend {
    const backend =
      kind === 'external'
        ? this.opts.externalBackend
        : kind === 'user-browser'
          ? this.createUserBrowserBackend()
          : this.opts.createRsbBackend();
    if (backend.kind !== kind) {
      throw new Error(`browser backend factory returned ${backend.kind} for ${kind}`);
    }
    return backend;
  }

  private createUserBrowserBackend(): BrowserBackend {
    if (!this.opts.createUserBrowserBackend)
      throw new Error('user browser backend factory not configured');
    return this.opts.createUserBrowserBackend();
  }

  runLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.transition.then(operation, operation);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.transition = settled;
    return result.finally(() => {
      this.transition = this.transition.then(() => undefined);
    });
  }
}

export function resolveBackendProfile(
  kind: BackendKind,
  profile: string | undefined,
  managedProfile: () => string,
): string | undefined {
  if (kind === 'rsb-webview') return 'rsb';
  if (kind === 'user-browser') return profile;
  return profile || managedProfile();
}
