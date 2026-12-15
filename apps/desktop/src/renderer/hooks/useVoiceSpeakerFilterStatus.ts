import { useCallback, useEffect, useState } from 'react';

import { createLogger } from '@/lib/logger';
import type { VoiceSpeakerFilterStatus } from '../../shared/voiceSpeakerFilter';

const log = createLogger('useVoiceSpeakerFilterStatus');

export function useVoiceSpeakerFilterStatus(enabled = true): {
  status: VoiceSpeakerFilterStatus | null;
  setStatus: (status: VoiceSpeakerFilterStatus) => void;
  refresh: () => void;
} {
  const [status, setStatus] = useState<VoiceSpeakerFilterStatus | null>(null);

  const refresh = useCallback(() => {
    if (!enabled) return;
    void window.electronAPI.voiceInput.speakerFilter
      .getStatus()
      .then(setStatus)
      .catch((error) => {
        log.warn('speaker filter status failed:', error instanceof Error ? error.message : String(error));
      });
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    const unsubscribe = window.electronAPI.voiceInput.speakerFilter.onStatusChanged(setStatus);
    refresh();
    return unsubscribe;
  }, [enabled, refresh]);

  return { status, setStatus, refresh };
}
