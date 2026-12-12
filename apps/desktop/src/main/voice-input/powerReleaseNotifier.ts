import {
  VOICE_INPUT_POWER_STATE_CHANNEL,
  type VoiceInputPowerReleaseReason,
  type VoiceInputPowerStatePayload,
} from '../../shared/voiceInputPowerIpc';
import { createLogger } from '../logger';
import { onPowerMonitorEvent } from '../powerMonitorHub.js';

const log = createLogger('voice-input-power');

export interface VoicePowerMonitorLike {
  on(event: 'suspend' | 'lock-screen', listener: () => void): unknown;
  removeListener?(event: 'suspend' | 'lock-screen', listener: () => void): unknown;
  off?(event: 'suspend' | 'lock-screen', listener: () => void): unknown;
  listeners?(event: 'suspend' | 'lock-screen'): ReadonlyArray<unknown>;
}

export interface VoiceInputPowerReleaseDeps {
  powerMonitor: VoicePowerMonitorLike;
  releaseActiveShortcut?: () => void;
  broadcast: (channel: string, payload: VoiceInputPowerStatePayload) => void;
  logger?: Pick<typeof log, 'debug'>;
}

export interface VoicePowerBroadcastWindow {
  isDestroyed(): boolean;
  webContents: { send(channel: string, payload: unknown): void };
}

export function broadcastVoiceInputPowerState(
  windows: readonly VoicePowerBroadcastWindow[],
  channel: string,
  payload: VoiceInputPowerStatePayload,
  logger?: Pick<typeof log, 'warn'>,
): void {
  for (const win of windows) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(channel, payload);
    } catch (err) {
      (logger ?? log).warn('broadcast voice input power release failed:', err);
    }
  }
}

export function installVoiceInputPowerRelease(deps: VoiceInputPowerReleaseDeps): () => void {
  const logger = deps.logger ?? log;
  const emit = (reason: VoiceInputPowerReleaseReason): void => {
    logger.debug('voice input keep-alive release broadcast', { reason });
    deps.releaseActiveShortcut?.();
    deps.broadcast(VOICE_INPUT_POWER_STATE_CHANNEL, { reason });
  };

  const stopSuspend = onPowerMonitorEvent('suspend', () => emit('system_suspend'), {
    source: deps.powerMonitor,
  });
  const stopLock = onPowerMonitorEvent('lock-screen', () => emit('screen_locked'), {
    source: deps.powerMonitor,
  });
  return () => {
    stopSuspend();
    stopLock();
  };
}
