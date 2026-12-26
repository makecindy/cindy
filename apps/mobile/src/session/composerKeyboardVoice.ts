export type ComposerVoiceShortcutEvent =
  | { phase: 'down' }
  | { phase: 'cancel' }
  | { phase: 'interrupt' }
  | { phase: 'up'; duration: number };

export interface ComposerKeyboardVoiceActions {
  active(): boolean;
  start(): Promise<unknown>;
  stop(): void;
  cancel(): void;
}

export function createComposerKeyboardVoice() {
  let held = false;
  let pending: Promise<unknown> | undefined;
  let stopWhenReady = false;
  let owned = false;

  function stop(actions: ComposerKeyboardVoiceActions) {
    if (pending) {
      stopWhenReady = true;
    } else {
      owned = false;
      actions.stop();
    }
  }

  return (event: ComposerVoiceShortcutEvent, actions: ComposerKeyboardVoiceActions) => {
    if (event.phase === 'cancel') {
      held = false;
      const cancelRecording = owned || pending !== undefined;
      pending = undefined;
      stopWhenReady = false;
      if (cancelRecording) actions.cancel();
      owned = false;
    } else if (event.phase === 'down') {
      if (held) return;
      held = true;
      if (pending || actions.active()) {
        stop(actions);
        return;
      }
      const starting = actions.start();
      pending = starting;
      owned = true;
      void starting.then(() => {
        if (pending !== starting) return;
        pending = undefined;
        if (stopWhenReady && actions.active()) actions.stop();
        owned = held && !stopWhenReady && actions.active();
        stopWhenReady = false;
      }, () => {
        if (pending !== starting) return;
        pending = undefined;
        stopWhenReady = false;
        owned = false;
      });
    } else if (held && (event.phase === 'up' || event.phase === 'interrupt')) {
      held = false;
      if (owned && (event.phase === 'interrupt' || event.duration >= 450)) stop(actions);
      else owned = false;
    }
  };
}
