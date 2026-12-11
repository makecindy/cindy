import type {
  BrowserBackendHealth,
  BrowserBackendHealthReason,
  BrowserBackendRecoveryResult,
} from '../../../shared/browserBackend.js';
import type { BackendKind, BackendRequest, BackendResult } from './types.js';

interface HealthController {
  getCurrentBackendKind(): BackendKind;
  call(request: BackendRequest): Promise<BackendResult>;
  restartEmbedded(): Promise<boolean>;
  probeActiveControl(options?: { ensureHost?: boolean }): Promise<void>;
}

interface HealthLogger {
  info?(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function classifyFailure(
  message: string,
  fallback: BrowserBackendHealthReason,
  errorCode?: string,
): BrowserBackendHealthReason {
  if (
    errorCode === 'BROWSER_RUNTIME_UNAVAILABLE' ||
    /\b(?:disposing|restarting)\b|generation was replaced/i.test(message)
  ) {
    return 'disposing';
  }
  if (/host renderer|tab-op 'probe' timed out|ready timeout/i.test(message)) {
    return 'host-unavailable';
  }
  return fallback;
}

export class BrowserBackendHealthService {
  private lastUserBrowserHealth: string | undefined;
  private recoveryInFlight: {
    ensureHost: boolean;
    promise: Promise<BrowserBackendRecoveryResult>;
  } | null = null;
  private strictVerificationInFlight: Promise<BrowserBackendRecoveryResult> | null = null;

  constructor(
    private readonly controller: HealthController,
    private readonly logger: HealthLogger,
    private readonly hasUserBrowser?: () => boolean,
  ) {}

  async getHealth(): Promise<BrowserBackendHealth> {
    const health = await this.probe();
    if (health.active === 'user-browser') {
      const state = `${health.reason ?? health.status}:${health.errorCode ?? ''}`;
      if (state !== this.lastUserBrowserHealth) {
        this.logger.info?.('user browser settings health changed', {
          previous: this.lastUserBrowserHealth ?? 'unknown', state, errorCode: health.errorCode,
        });
        this.lastUserBrowserHealth = state;
      }
    }
    if (health.status === 'error' && health.active === 'rsb-webview') {
      this.logger.warn('embedded browser health check failed; attempting automatic recovery', {
        reason: health.reason,
        errorCode: health.errorCode,
      });
      return (await this.recoverEmbedded(false)).health;
    }
    return health;
  }

  recover(): Promise<BrowserBackendRecoveryResult> {
    return this.recoverEmbedded(true);
  }

  private recoverEmbedded(ensureHost: boolean): Promise<BrowserBackendRecoveryResult> {
    if (this.strictVerificationInFlight) return this.strictVerificationInFlight;
    const current = this.recoveryInFlight;
    if (current) {
      if (!ensureHost || current.ensureHost) return current.promise;
      const strict = current.promise
        .then((result) => this.verifyAfterPassiveRecovery(result));
      this.strictVerificationInFlight = strict;
      void strict.then(
        () => {
          if (this.strictVerificationInFlight === strict) {
            this.strictVerificationInFlight = null;
          }
        },
        () => {
          if (this.strictVerificationInFlight === strict) {
            this.strictVerificationInFlight = null;
          }
        },
      );
      return strict;
    }
    const promise = this.performRecovery(ensureHost);
    this.recoveryInFlight = { ensureHost, promise };
    void promise.then(
      () => {
        if (this.recoveryInFlight?.promise === promise) this.recoveryInFlight = null;
      },
      () => {
        if (this.recoveryInFlight?.promise === promise) this.recoveryInFlight = null;
      },
    );
    return promise;
  }

  private async verifyAfterPassiveRecovery(
    result: BrowserBackendRecoveryResult,
  ): Promise<BrowserBackendRecoveryResult> {
    if (
      result.health.active !== 'rsb-webview'
      || result.health.reason === 'start-failed'
      || result.health.reason === 'recovery-failed'
    ) {
      return result;
    }
    const health = await this.probe(true);
    return this.recoveryResult(health);
  }

  private async performRecovery(ensureHost: boolean): Promise<BrowserBackendRecoveryResult> {
    try {
      const restarted = await this.controller.restartEmbedded();
      if (!restarted) {
        return { ok: false, health: await this.probe(ensureHost) };
      }
      if (this.controller.getCurrentBackendKind() !== 'rsb-webview') {
        return { ok: false, health: await this.probe(ensureHost) };
      }
      const started = await this.controller.call({ action: 'start' });
      if (!started.ok) {
        this.logger.warn('embedded browser start failed after recovery', {
          errorCode: started.errorCode,
          message: started.message,
        });
        return {
          ok: false,
          health: this.failure('start-failed', started.errorCode),
        };
      }
      const health = await this.probe(ensureHost);
      return this.recoveryResult(health);
    } catch (err) {
      const message = errorText(err);
      this.logger.warn('embedded browser backend recovery failed', { err });
      const fallback = classifyFailure(message, 'recovery-failed');
      return { ok: false, health: this.failure(fallback) };
    }
  }

  private recoveryResult(health: BrowserBackendHealth): BrowserBackendRecoveryResult {
    return {
      ok: health.active === 'rsb-webview' && health.status === 'ready',
      health,
    };
  }

  private isUserBrowserMissing(): boolean {
    try {
      return this.hasUserBrowser?.() === false;
    } catch (err) {
      this.logger.warn('user browser install check failed', { err });
      return false;
    }
  }

  private async probe(ensureHost = false): Promise<BrowserBackendHealth> {
    const active = this.controller.getCurrentBackendKind();
    if (active === 'user-browser') {
      try {
        const status = await this.controller.call({ action: 'status' });
        const data = status.data as { connected?: unknown; configured?: unknown; error?: unknown; reason?: unknown } | undefined;
        if (status.ok && data?.connected === true) return { active, status: 'ready', canRecover: false };
        const errorCode = status.errorCode ?? data?.error;
        const diagnostic = typeof errorCode === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(errorCode)
          ? { errorCode } : {};
        const reason: BrowserBackendHealthReason = !status.ok || data?.error ? 'status-failed'
          : data?.configured === false
            ? data.reason === 'plugin-updating' || data.reason === 'plugin-selection-required'
              ? data.reason : 'plugin-missing'
            : 'extension-disconnected';
        const browserMissing = (reason === 'plugin-missing' || reason === 'extension-disconnected') &&
          this.isUserBrowserMissing();
        return {
          active,
          status: 'error',
          canRecover: false,
          ...diagnostic,
          reason: browserMissing ? 'browser-missing' : reason,
        };
      } catch (err) {
        this.logger.warn('user browser status probe failed', { err });
        return { active, status: 'error', canRecover: false, reason: 'status-failed' };
      }
    }
    if (active !== 'rsb-webview') {
      return { active, status: 'ready', canRecover: false };
    }
    try {
      const status = await this.controller.call({ action: 'status' });
      if (!status.ok) {
        const message = status.message ?? 'browser status check failed';
        this.logger.warn('embedded browser local status check failed', {
          errorCode: status.errorCode,
          message,
        });
        return this.failure(
          classifyFailure(message, 'status-failed', status.errorCode),
          status.errorCode,
        );
      }
      await this.controller.probeActiveControl({ ensureHost });
      return { active, status: 'ready', canRecover: true };
    } catch (err) {
      const message = errorText(err);
      this.logger.warn('embedded browser control-path probe failed', { err });
      return this.failure(classifyFailure(message, 'status-failed'));
    }
  }

  private failure(
    reason: BrowserBackendHealthReason,
    errorCode?: string,
  ): BrowserBackendHealth {
    const active = this.controller.getCurrentBackendKind();
    return {
      active,
      status: 'error',
      canRecover: active === 'rsb-webview',
      reason,
      ...(errorCode ? { errorCode } : {}),
    };
  }
}
