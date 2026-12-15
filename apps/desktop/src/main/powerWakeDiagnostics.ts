import { createLogger } from './logger';
import { onPowerMonitorEvent } from './powerMonitorHub.js';

const log = createLogger('power-diagnostics');

export interface PowerMonitorLike {
  on(event: 'suspend' | 'resume' | 'lock-screen' | 'unlock-screen', listener: () => void): unknown;
  removeListener?(
    event: 'suspend' | 'resume' | 'lock-screen' | 'unlock-screen',
    listener: () => void,
  ): unknown;
  off?(
    event: 'suspend' | 'resume' | 'lock-screen' | 'unlock-screen',
    listener: () => void,
  ): unknown;
  listeners?(
    event: 'suspend' | 'resume' | 'lock-screen' | 'unlock-screen',
  ): ReadonlyArray<unknown>;
}

export interface ResponsivenessWindowLike {
  on(event: 'unresponsive' | 'responsive', listener: () => void): unknown;
  isDestroyed(): boolean;
}

export interface PowerEventDiagnosticsDeps {
  powerMonitor: PowerMonitorLike;
  now?: () => number;
  onPowerEvent?: (event: 'suspend' | 'resume', atMs: number) => void;
  logger?: Pick<typeof log, 'info' | 'warn'>;
}

export function installPowerEventDiagnostics(deps: PowerEventDiagnosticsDeps): () => void {
  const now = deps.now ?? (() => Date.now());
  const logger = deps.logger ?? log;
  let suspendedAtMs: number | null = null;
  const reportPowerEvent = (event: 'suspend' | 'resume', atMs: number) => {
    try {
      deps.onPowerEvent?.(event, atMs);
    } catch {}
  };

  const stops = [
    onPowerMonitorEvent(
      'suspend',
      () => {
        suspendedAtMs = now();
        logger.info('system suspend');
        reportPowerEvent('suspend', suspendedAtMs);
      },
      { source: deps.powerMonitor },
    ),
    onPowerMonitorEvent(
      'resume',
      () => {
        const resumedAtMs = now();
        const sleptMs = suspendedAtMs === null ? null : Math.max(0, resumedAtMs - suspendedAtMs);
        suspendedAtMs = null;
        logger.info('system resume', sleptMs === null ? {} : { sleptMs });
        reportPowerEvent('resume', resumedAtMs);
      },
      { source: deps.powerMonitor },
    ),
    onPowerMonitorEvent('lock-screen', () => logger.info('screen locked'), {
      source: deps.powerMonitor,
    }),
    onPowerMonitorEvent('unlock-screen', () => logger.info('screen unlocked'), {
      source: deps.powerMonitor,
    }),
  ];

  return () => {
    for (const stop of stops) stop();
  };
}

export interface WindowResponsivenessDeps {
  now?: () => number;
  logger?: Pick<typeof log, 'error' | 'info'>;
  label: string;
}

export function installWindowResponsivenessDiagnostics(
  win: ResponsivenessWindowLike,
  deps: WindowResponsivenessDeps,
): void {
  const now = deps.now ?? (() => Date.now());
  const logger = deps.logger ?? log;
  let unresponsiveSinceMs: number | null = null;

  win.on('unresponsive', () => {
    if (win.isDestroyed()) return;
    unresponsiveSinceMs = now();
    logger.error(`window unresponsive: label=${deps.label}`);
  });
  win.on('responsive', () => {
    if (win.isDestroyed()) return;
    const stuckMs = unresponsiveSinceMs === null ? null : Math.max(0, now() - unresponsiveSinceMs);
    unresponsiveSinceMs = null;
    logger.info(
      `window responsive again: label=${deps.label}` + (stuckMs === null ? '' : ` stuckMs=${stuckMs}`),
    );
  });
}
