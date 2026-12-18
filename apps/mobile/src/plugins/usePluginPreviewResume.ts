import { useEffect, useEffectEvent, useState } from 'react';
import type { AppState, AppStateStatus } from 'react-native';
import native from '../../modules/cindy-html-preview/src/CindyHtmlPreviewModule';

const RESUME_TIMEOUT_MS = 10_000;

export function canPausePreview(state: typeof AppState.currentState) {
  return state === 'inactive' || (state === 'background' && native?.retainsPreviewOnBackground === true);
}

export function usePluginPreviewResume(id: string | undefined, expire: () => void) {
  const [suspended, setSuspended] = useState<string>();
  const [resuming, setResuming] = useState(false);
  const onTimeout = useEffectEvent(expire);
  const onAppState = useEffectEvent((state: AppStateStatus) => {
    if (state === 'background' && native?.retainsPreviewOnBackground && id) {
      setSuspended(id);
      setResuming(false);
    } else if (state === 'active' && id) {
      setResuming(true);
    }
  });
  useEffect(() => {
    if (!suspended) return;
    if (suspended !== id) {
      setSuspended(undefined);
      return;
    }
    if (!resuming) return;
    const timer = setTimeout(onTimeout, RESUME_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [id, resuming, suspended]);
  const onReceipt = useEffectEvent(() => setSuspended(undefined));
  return { onAppState, onReceipt, reconnecting: !!id && suspended === id };
}
