import {
  AI_VIRTUAL_DISPLAY_DEFAULT_HEIGHT,
  AI_VIRTUAL_DISPLAY_DEFAULT_WIDTH,
  parseAiVirtualDisplayRequest,
  type AiVirtualDisplayInfo,
  type AiVirtualDisplayRequest,
  type AiVirtualDisplayResponse,
  type AiVirtualDisplayRouteResult,
  type AiVirtualDisplayStatus,
} from '@cindy/device-link';
import { createLogger } from '../logger';
import {
  AiVirtualDisplayError,
  type AiVirtualDisplayBackend,
  type AiVirtualDisplayCreateOptions,
  type AiVirtualDisplayLaunchEnv,
  type AiVirtualDisplayRouteWindowOptions,
} from './types';

const log = createLogger('ai-virtual-display');

export const DEFAULT_AI_VIRTUAL_DISPLAY_LABEL = 'Cindy AI Canvas';

export interface AiVirtualDisplayBrowserPlacement {
  displayId: string;
  geometry: AiVirtualDisplayInfo['geometry'];
  x11Display?: string;
}

export interface AiVirtualDisplayRequestContext {
  /**
   * Authorization guard re-checked inside the serialized queue turn before
   * executing any operation (and before committing a mutation after async
   * probes), so a controller revoked while an earlier request is in flight
   * cannot run queued mutations.
   */
  assertAuthorized?: () => void;
}

export interface AiVirtualDisplayServiceHooks {
  /**
   * Optional Browser Use integration hook: moves the managed browser window to
   * the AI virtual display bounds without stealing main-screen focus, or checks
   * whether the managed browser has an active window on an Xvfb display.
   */
  routeBrowserToDisplay?: (
    display: AiVirtualDisplayInfo,
    launchEnv: AiVirtualDisplayLaunchEnv | null,
    assertAuthorized?: () => void,
  ) => Promise<AiVirtualDisplayRouteResult>;
}

/**
 * Persistent, independent AI Virtual Display manager.
 *
 * Design invariants:
 *  - Completely decoupled from remote-desktop `fitViewerDisplay` (temporary mirror lease).
 *  - Single-flight lifecycle serialization prevents concurrent create/destroy races.
 *  - Authorization guards are re-verified inside the serialized turn before every mutation.
 *  - Clean backend adapter boundary so future Windows IDD or remote-daemon integrations
 *    can plug in without changing IPC, protocol, or cindy_helper tools.
 */
export class AiVirtualDisplayService {
  private operationTail: Promise<unknown> = Promise.resolve();
  private busy = false;
  private readonly listeners = new Set<(status: AiVirtualDisplayStatus) => void>();

  constructor(
    private readonly backend: AiVirtualDisplayBackend,
    private readonly hooks: AiVirtualDisplayServiceHooks = {},
  ) {}

  onChanged(listener: (status: AiVirtualDisplayStatus) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChanged(status: AiVirtualDisplayStatus): void {
    for (const listener of this.listeners) {
      try {
        listener(status);
      } catch (err) {
        log.warn('ai-virtual-display status listener threw', err);
      }
    }
  }

  private runExclusive<T>(
    fn: () => Promise<T>,
    context?: AiVirtualDisplayRequestContext,
  ): Promise<T> {
    const next = this.operationTail.catch(() => undefined).then(async () => {
      context?.assertAuthorized?.();
      this.busy = true;
      try {
        return await fn();
      } finally {
        this.busy = false;
      }
    });
    this.operationTail = next;
    return next;
  }

  /** Fast synchronous snapshot of the currently active virtual display (for Browser Use / Remote Desktop). */
  getActiveDisplay(): AiVirtualDisplayInfo | null {
    return this.backend.getActiveDisplay();
  }

  /** Host-internal X11 DISPLAY + XAUTHORITY pair when an Xvfb virtual display is active. */
  getLaunchDisplayEnv(): AiVirtualDisplayLaunchEnv | null {
    return this.backend.getLaunchDisplayEnv?.() ?? null;
  }

  /** Placement hint for Browser Use or headless child processes. */
  getBrowserPlacement(): AiVirtualDisplayBrowserPlacement | null {
    const active = this.backend.getActiveDisplay();
    if (!active) return null;
    return {
      displayId: active.displayId,
      geometry: { ...active.geometry },
      ...(active.x11Display ? { x11Display: active.x11Display } : {}),
    };
  }

  async getStatus(context?: AiVirtualDisplayRequestContext): Promise<AiVirtualDisplayStatus> {
    context?.assertAuthorized?.();
    const probe = await this.backend.probe();
    context?.assertAuthorized?.();
    const active = this.backend.getActiveDisplay();
    return {
      supported: probe.supported,
      platform: probe.platform,
      backend: active?.backend ?? probe.backend,
      active: active !== null,
      display: active,
      ...(probe.unsupportedCode && !active ? { unsupportedCode: probe.unsupportedCode } : {}),
      ...(probe.unsupportedReason && !active ? { unsupportedReason: probe.unsupportedReason } : {}),
      capabilities: { ...probe.capabilities },
    };
  }

  async create(
    options: Partial<AiVirtualDisplayCreateOptions> = {},
    context?: AiVirtualDisplayRequestContext,
  ): Promise<{ status: AiVirtualDisplayStatus; created: boolean }> {
    return this.runExclusive(async () => {
      const existing = this.backend.getActiveDisplay();
      if (existing) {
        const status = await this.getStatus(context);
        return { status, created: false };
      }

      const probe = await this.backend.probe();
      context?.assertAuthorized?.();
      if (!probe.supported) {
        throw new AiVirtualDisplayError(
          probe.unsupportedCode ?? 'VIRTUAL_DISPLAY_UNAVAILABLE',
          probe.unsupportedReason ?? 'AI virtual display is not supported on this computer.',
        );
      }

      const width = options.width ?? AI_VIRTUAL_DISPLAY_DEFAULT_WIDTH;
      const height = options.height ?? AI_VIRTUAL_DISPLAY_DEFAULT_HEIGHT;
      const label = options.label?.trim() || DEFAULT_AI_VIRTUAL_DISPLAY_LABEL;

      await this.backend.create(
        { width, height, label },
        () => {
          log.warn('AI virtual display backend exited unexpectedly');
          void this.getStatus().then((status) => this.emitChanged(status));
        },
        context?.assertAuthorized,
      );

      let status: AiVirtualDisplayStatus;
      try {
        context?.assertAuthorized?.();
        status = await this.getStatus();
        context?.assertAuthorized?.();
      } catch (error) {
        await this.backend.destroy().catch(() => undefined);
        throw error;
      }
      this.emitChanged(status);
      return { status, created: true };
    }, context);
  }

  async destroy(
    context?: AiVirtualDisplayRequestContext,
  ): Promise<{ status: AiVirtualDisplayStatus; destroyed: boolean }> {
    return this.runExclusive(async () => {
      const hadActive = this.backend.getActiveDisplay() !== null;
      await this.backend.destroy();
      const status = await this.getStatus();
      if (hadActive) this.emitChanged(status);
      return { status, destroyed: hadActive };
    }, context);
  }

  async routeWindow(
    request:
      | { target: 'browser' }
      | ({ target: 'window' } & AiVirtualDisplayRouteWindowOptions),
    context?: AiVirtualDisplayRequestContext,
  ): Promise<AiVirtualDisplayRouteResult> {
    return this.runExclusive(async () => {
      const active = this.backend.getActiveDisplay();
      if (!active) {
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_NOT_ACTIVE',
          'AI virtual display is not running. Start it first before routing windows.',
        );
      }

      if (request.target === 'browser') {
        const probe = await this.backend.probe();
        context?.assertAuthorized?.();
        const liveActive = this.backend.getActiveDisplay();
        if (!liveActive) {
          throw new AiVirtualDisplayError(
            'VIRTUAL_DISPLAY_NOT_ACTIVE',
            'AI virtual display is not running. Start it first before routing windows.',
          );
        }
        if (!probe.capabilities.routeBrowser) {
          throw new AiVirtualDisplayError(
            'VIRTUAL_DISPLAY_DEPENDENCY_MISSING',
            probe.unsupportedReason ??
              'Verified browser routing is unavailable on this host because required dependencies are missing.',
          );
        }
        if (!this.hooks.routeBrowserToDisplay) {
          throw new AiVirtualDisplayError(
            'VIRTUAL_DISPLAY_ROUTE_FAILED',
            'Browser Use routing hook is not connected in this host.',
          );
        }
        return this.hooks.routeBrowserToDisplay(
          liveActive,
          this.getLaunchDisplayEnv(),
          context?.assertAuthorized,
        );
      }

      if (!this.backend.routeWindow) {
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_ROUTE_FAILED',
          'Current AI virtual display backend does not support moving arbitrary open windows.',
        );
      }

      context?.assertAuthorized?.();
      return this.backend.routeWindow({
        pid: request.pid,
        windowId: request.windowId,
        title: request.title,
      });
    }, context);
  }

  /** Unified request entry point used by both device-link dispatch and cindy_helper. */
  async handleRequest(
    raw: unknown,
    context?: AiVirtualDisplayRequestContext,
  ): Promise<AiVirtualDisplayResponse> {
    try {
      context?.assertAuthorized?.();
      const request: AiVirtualDisplayRequest = parseAiVirtualDisplayRequest(raw);
      if (this.busy && request.op !== 'status') {
        // Still serialize cleanly; authorization is re-checked inside runExclusive.
      }
      switch (request.op) {
        case 'status':
          return { ok: true, op: 'status', status: await this.getStatus(context) };
        case 'create': {
          const { status, created } = await this.create(
            {
              width: request.width,
              height: request.height,
              label: request.label,
            },
            context,
          );
          return { ok: true, op: 'create', status, created };
        }
        case 'destroy': {
          const { status, destroyed } = await this.destroy(context);
          return { ok: true, op: 'destroy', status, destroyed };
        }
        case 'route-window': {
          const result = await this.routeWindow(
            request.target === 'browser'
              ? { target: 'browser' }
              : {
                  target: 'window',
                  pid: request.pid,
                  windowId: request.windowId,
                  title: request.title,
                },
            context,
          );
          return { ok: true, op: 'route-window', result };
        }
      }
    } catch (error) {
      if (error instanceof AiVirtualDisplayError) {
        return { ok: false, errorCode: error.errorCode, message: error.message };
      }
      const message = error instanceof Error ? error.message : String(error);
      if (message === 'VIRTUAL_DISPLAY_INVALID_PARAMS') {
        return {
          ok: false,
          errorCode: 'VIRTUAL_DISPLAY_INVALID_PARAMS',
          message: 'Invalid AI virtual display request parameters.',
        };
      }
      return {
        ok: false,
        errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE',
        message: message || 'AI virtual display operation failed.',
      };
    }
  }

  async dispose(): Promise<void> {
    try {
      await this.destroy();
    } catch (err) {
      log.warn('Failed to destroy AI virtual display during shutdown', err);
    }
  }
}
