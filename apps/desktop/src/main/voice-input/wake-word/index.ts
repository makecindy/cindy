import { app, ipcMain } from 'electron';

import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer.js';
import { subscribeBotProfilesChanged } from '../../maker-ipc/botProfilesChangedSignal.js';
import {
  onAppSessionCommitted,
  onAppSessionInvalidated,
  onAppSessionStable,
} from '../../appSessionState.js';
import { onCurrentDbClientInstalled } from '../../localDb/client/current.js';
import type { VoiceInputSettings } from '../../../shared/voiceInputData.js';
import { companionHomes } from '../../companion-cloud/homes.js';
import { WAKE_WORD_CHANNELS, type WakeWordTiming } from '../../../shared/wakeWordIpc.js';
import {
  getWakeWordService,
  isWakeWordMainWindowSender,
  parseCaptureErrorPayload,
} from './service.js';

let registered = false;

export function registerWakeWordIpc(deps: { getSettings(): VoiceInputSettings }): void {
  if (registered) return;
  registered = true;
  const service = getWakeWordService();
  service.applySettings(deps.getSettings());
  subscribeBotProfilesChanged(() => service.applySettings(deps.getSettings()));
  companionHomes.onChange(() => service.applySettings(deps.getSettings()));
  onCurrentDbClientInstalled(() => service.applySettings(deps.getSettings()));
  onAppSessionInvalidated(() => service.setPaused('account', true));
  const refreshAfterAccountTransition = () => {
    service.applySettings(deps.getSettings(), { resumeAccount: true });
  };
  onAppSessionCommitted(refreshAfterAccountTransition);
  onAppSessionStable(refreshAfterAccountTransition);

  ipcMain.handle(WAKE_WORD_CHANNELS.getStatus, (event) => {
    assertTrustedAppRendererEvent(event);
    return service.getStatus();
  });

  ipcMain.on(WAKE_WORD_CHANNELS.audio, (event, payload: unknown) => {
    if (!isWakeWordMainWindowSender(event.sender)) return;
    service.feed(payload);
  });

  ipcMain.on(WAKE_WORD_CHANNELS.timing, (event, timing: WakeWordTiming) => {
    if (!isWakeWordMainWindowSender(event.sender)) return;
    if (!timing || typeof timing !== 'object') return;
    service.recordTiming(timing);
  });

  ipcMain.on(WAKE_WORD_CHANNELS.captureError, (event, payload: unknown) => {
    if (!isWakeWordMainWindowSender(event.sender)) return;
    const failure = parseCaptureErrorPayload(payload);
    if (!failure) return;
    service.captureFailed(failure.message, failure.epoch);
  });

  app.once('before-quit', () => service.shutdown());
}

export { getWakeWordService } from './service.js';
