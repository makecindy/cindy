import { ipcRenderer } from 'electron';
import type { VoiceInputDataSnapshot } from '../shared/voiceInputData';

export function createVoiceInputDataSnapshot() {
  let current: VoiceInputDataSnapshot | undefined;
  let readError: unknown;
  const replace = (snapshot: VoiceInputDataSnapshot) => { current = snapshot; readError = undefined; };
  const refresh = () => {
    current = undefined;
    try {
      replace(ipcRenderer.sendSync('voice-input:data:get') as VoiceInputDataSnapshot);
    } catch (error) {
      readError = error;
    }
  };
  refresh();
  ipcRenderer.on('voice-input:data-changed', (_event, snapshot: VoiceInputDataSnapshot) => replace(snapshot));
  ipcRenderer.on('auth:state-change', refresh);
  return { read: () => {
    if (!current) throw readError ?? new Error('Voice input data snapshot unavailable');
    return current;
  }, replace };
}
