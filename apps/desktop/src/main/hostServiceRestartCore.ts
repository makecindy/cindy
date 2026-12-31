import type { HostServiceRestartMode, HostServiceRestartOutcome } from '../shared/windowSlashCommands.js';
import type { ControlledHostStopResult } from './hostAttachConsistencyCore.js';

export interface DesktopManagedHostTarget {
  readonly profile: string;
  readonly endpoint: { readonly instanceId: string; readonly baseUrl: string; readonly pid: number };
}

export interface HostServiceRestartOfferInput {
  readonly hostClientMode: boolean;
  readonly unattendedService: boolean;
  readonly delegation: { readonly baseUrl: string; readonly instanceId?: string } | null;
  readonly attachment: {
    readonly profile: string;
    readonly instanceId: string;
    readonly baseUrl: string;
    readonly pid: number;
  } | undefined;
  readonly holdConnectionNotice: () => () => void;
}

export function desktopManagedHostTarget(input: HostServiceRestartOfferInput): DesktopManagedHostTarget | null {
  const { attachment, delegation } = input;
  if (!input.hostClientMode || input.unattendedService || !attachment || !delegation) return null;
  if (!attachment.profile || delegation.instanceId !== attachment.instanceId || delegation.baseUrl !== attachment.baseUrl) return null;
  return {
    profile: attachment.profile,
    endpoint: { instanceId: attachment.instanceId, baseUrl: attachment.baseUrl, pid: attachment.pid },
  };
}

export interface ConnectionNoticeGate {
  readonly held: boolean;
  hold(): () => void;
}

export function createConnectionNoticeGate(publishCurrent: () => void): ConnectionNoticeGate {
  let holds = 0;
  return {
    get held() { return holds > 0; },
    hold() {
      holds += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holds -= 1;
        if (holds === 0) publishCurrent();
      };
    },
  };
}

export interface HostStopConditions {
  readonly whenIdle: boolean;
  readonly unlessBusy: boolean;
}

export interface HostServiceRestartDeps {
  readonly stop: (conditions: HostStopConditions) => Promise<ControlledHostStopResult>;
  readonly stoppedCleanly: () => boolean;
  readonly mayReopen: () => boolean;
  readonly holdConnectionNotice: () => () => void;
  readonly reopen: () => void;
  readonly settled: () => void;
  readonly log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
}

export interface HostServiceRestart {
  run(mode: HostServiceRestartMode): Promise<HostServiceRestartOutcome>;
  inProgress(): boolean;
}

function refusedForRunningWork(result: ControlledHostStopResult): boolean {
  return result.status === 'unconfirmed' && (result.reason === 'tasks_running' || result.reason === 'requests_active');
}

export function createHostServiceRestart(deps: HostServiceRestartDeps): HostServiceRestart {
  let inFlight: Promise<HostServiceRestartOutcome> | null = null;
  let reopening = false;

  async function attempt(mode: HostServiceRestartMode): Promise<HostServiceRestartOutcome> {
    if (!deps.mayReopen()) {
      deps.log.info('background service restart declined while Cindy is quitting or updating', { mode });
      return { status: 'unavailable' };
    }
    const release = deps.holdConnectionNotice();
    try {
      return await stopThenReopen(mode);
    } finally {
      if (!reopening) {
        release();
        deps.settled();
      }
    }
  }

  async function stopThenReopen(mode: HostServiceRestartMode): Promise<HostServiceRestartOutcome> {
    const onlyWhenIdle = mode === 'if-idle';
    let result: ControlledHostStopResult;
    try {
      result = await deps.stop({ whenIdle: onlyWhenIdle, unlessBusy: onlyWhenIdle });
    } catch {
      deps.log.warn('background service stop threw', { mode });
      return { status: 'not-stopped' };
    }
    deps.log.info('background service stop finished', {
      mode, status: result.status, ...(result.status === 'unconfirmed' ? { reason: result.reason } : {}),
    });
    if (onlyWhenIdle && refusedForRunningWork(result)) return { status: 'busy' };
    if (result.status !== 'stopped') return { status: 'not-stopped' };
    if (!deps.stoppedCleanly()) {
      deps.log.warn('background service reported stopped but its endpoint or lock remains', { mode });
      return { status: 'not-stopped' };
    }
    if (!deps.mayReopen()) {
      deps.log.info('background service stopped while Cindy is quitting or updating; leaving Cindy closed', { mode });
      return { status: 'unavailable' };
    }
    try {
      deps.reopen();
    } catch {
      deps.log.warn('reopening Cindy after the background service stopped failed', { mode });
      return { status: 'reopen-failed' };
    }
    reopening = true;
    return { status: 'reopening' };
  }

  return {
    run(mode) {
      if (reopening) return Promise.resolve({ status: 'reopening' });
      inFlight ??= attempt(mode).finally(() => { inFlight = null; });
      return inFlight;
    },
    inProgress: () => inFlight !== null || reopening,
  };
}
