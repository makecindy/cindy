import { useCallback, useEffect, useRef, useState } from 'react';
import { createComposerKeyboardVoice, type ComposerKeyboardVoiceActions, type ComposerVoiceShortcutEvent } from './composerKeyboardVoice';

export function useComposerKeyboardVoice(actions: ComposerKeyboardVoiceActions) {
  const latest = useRef(actions);
  latest.current = actions;
  const [handle] = useState(createComposerKeyboardVoice);
  useEffect(() => () => handle({ phase: 'cancel' }, latest.current), [handle]);
  return useCallback((event: ComposerVoiceShortcutEvent) => handle(event, latest.current), [handle]);
}
