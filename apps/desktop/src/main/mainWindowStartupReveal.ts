export type StartupRevealTrigger = 'ready-to-show' | 'load-timeout';

export interface StartupRevealWindow {
  isDestroyed(): boolean;
}

export interface StartupRevealOptions {
  window: StartupRevealWindow;
  reveal: (trigger: StartupRevealTrigger) => void;
  schedule: (callback: () => void, delayMs: number) => unknown;
  cancel: (handle: unknown) => void;
  fallbackDelayMs: number;
}

export interface StartupReveal {
  onReadyToShow(): void;
  onDidFinishLoad(): void;
}

export function createStartupReveal(options: StartupRevealOptions): StartupReveal {
  let revealed = false;
  let fallbackHandle: unknown;

  const reveal = (trigger: StartupRevealTrigger): void => {
    if (revealed) return;
    revealed = true;
    if (fallbackHandle !== undefined) {
      options.cancel(fallbackHandle);
      fallbackHandle = undefined;
    }
    if (options.window.isDestroyed()) return;
    options.reveal(trigger);
  };

  return {
    onReadyToShow: () => reveal('ready-to-show'),
    onDidFinishLoad: () => {
      if (revealed || fallbackHandle !== undefined) return;
      fallbackHandle = options.schedule(() => {
        fallbackHandle = undefined;
        reveal('load-timeout');
      }, options.fallbackDelayMs);
    },
  };
}
