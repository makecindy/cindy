import { useEffect, useState } from 'react';
import type { MobileVoiceState } from '@/session/mobileVoiceInput';

export const MOBILE_VOICE_PROCESSING_INDICATOR_DELAY_MS = 150;

export function useMobileVoiceProcessingIndicator(
  state: MobileVoiceState,
  { sending = false }: { sending?: boolean } = {},
): {
  showProcessing: boolean;
  stopping: boolean;
} {
  const processing = !sending && (state === 'submitting' || state === 'refining');
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    setVisible(false);
    if (!processing) return;
    const timer = setTimeout(() => setVisible(true), MOBILE_VOICE_PROCESSING_INDICATOR_DELAY_MS);
    return () => clearTimeout(timer);
  }, [processing]);
  const showProcessing = processing && visible;
  return { showProcessing, stopping: processing && !showProcessing };
}
