import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, BackHandler } from 'react-native';
import type { HoldToTalkOverlaySink } from './useComposerHoldToTalk';

type Transcript = { settled: string; pending: string };
type OverlayUpdate = Parameters<HoldToTalkOverlaySink['update']>[0];

export const EMPTY_VOICE_OVERLAY_UPDATE: OverlayUpdate = {
  settled: '',
  pending: '',
  level: 0,
  phase: 'preparing',
};

export interface MinimizedVoiceOverlay extends Transcript {
  startedAtMs: number;
  expandable?: boolean;
  expand(): void;
  cancel(): void;
  stop(): void;
  interrupt(): void;
  edit(): void;
  send(): void;
}

export function useMinimizedVoiceOverlay(focused = true) {
  const [minimized, setMinimized] = useState<MinimizedVoiceOverlay | null>(null);
  const [keepCardOpen, setKeepCardOpen] = useState(false);
  const current = useRef<MinimizedVoiceOverlay | null>(null);
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const latest = useRef(EMPTY_VOICE_OVERLAY_UPDATE);
  const active = minimized !== null;
  useEffect(() => {
    if (!active) return;
    if (!focused) {
      current.current?.interrupt();
      return;
    }
    const app = AppState.addEventListener('change', (state) => {
      if (state === 'background') current.current?.interrupt();
    });
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      const recording = current.current;
      if (!recording) return false;
      recording.cancel();
      return true;
    });
    return () => {
      app.remove();
      back.remove();
    };
  }, [active, focused]);

  const leave = useCallback(() => {
    current.current = null;
    setMinimized(null);
  }, []);

  const enter = useCallback((actions: Omit<MinimizedVoiceOverlay, keyof Transcript>) => {
    if (current.current) return;
    if (!focusedRef.current) {
      actions.interrupt();
      return;
    }
    const { settled, pending } = latest.current;
    current.current = { ...actions, settled, pending };
    setMinimized(current.current);
  }, []);

  const update = useCallback((input: OverlayUpdate) => {
    latest.current = input;
    const previous = current.current;
    if (!previous || (previous.settled === input.settled && previous.pending === input.pending)) return;
    current.current = { ...previous, settled: input.settled, pending: input.pending };
    setMinimized(current.current);
  }, []);

  const reset = useCallback(() => {
    leave();
    latest.current = EMPTY_VOICE_OVERLAY_UPDATE;
    setKeepCardOpen(false);
  }, [leave]);

  return { minimized, keepCardOpen, setKeepCardOpen, current, latest, enter, leave, update, reset };
}
