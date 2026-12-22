import { AppState } from 'react-native';
import type { ComposerRichInputHandle } from './ComposerRichInput';

const PICKER_RETURN_MS = 500;

export function scheduleAndroidAttachmentPickerFocus(
  input: Pick<ComposerRichInputHandle, 'focus'>,
  isCurrentEditor: () => boolean,
  requestFrame: (callback: () => void) => void,
): () => void {
  let canceled = false;
  let didReturn = AppState.currentState === 'active';
  const returnBy = Date.now() + PICKER_RETURN_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const isCurrent = () => !canceled && isCurrentEditor() && AppState.currentState === 'active';
  const dispose = () => {
    if (canceled) return;
    canceled = true;
    clearTimeout(timer);
    subscription.remove();
  };
  const schedule = () => requestFrame(() => {
    if (isCurrent()) input.focus({ isCurrent });
    else dispose();
  });
  const subscription = AppState.addEventListener('change', (state) => {
    if (canceled) return;
    if (didReturn) {
      if (state !== 'active') dispose();
    } else if (state === 'active') {
      if (Date.now() >= returnBy || !isCurrentEditor()) { dispose(); return; }
      didReturn = true;
      clearTimeout(timer);
      schedule();
    }
  });
  if (didReturn) schedule();
  else timer = setTimeout(dispose, PICKER_RETURN_MS);
  return dispose;
}
