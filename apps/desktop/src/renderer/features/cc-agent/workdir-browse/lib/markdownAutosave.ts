export interface MarkdownAutosaveOptions {
  delayMs: number;
  isSaving: () => boolean;
  save: () => void;
}

export interface MarkdownAutosaveHandle {
  schedule(): void;
  cancel(): void;
  setPaused(paused: boolean): void;
}

export function createMarkdownAutosave(opts: MarkdownAutosaveOptions): MarkdownAutosaveHandle {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let paused = false;
  let pending = false;
  const clearTimer = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const fire = (): void => {
    timer = null;
    if (opts.isSaving()) {
      timer = setTimeout(fire, opts.delayMs);
      return;
    }
    pending = false;
    opts.save();
  };

  return {
    schedule() {
      pending = true;
      clearTimer();
      if (!paused) timer = setTimeout(fire, opts.delayMs);
    },
    cancel() {
      pending = false;
      clearTimer();
    },
    setPaused(next) {
      if (paused === next) return;
      paused = next;
      clearTimer();
      if (pending && !paused) timer = setTimeout(fire, opts.delayMs);
    },
  };
}

export function normalizeBaseline(raw: string): string {
  return raw.includes('\r') ? raw.replace(/\r\n/g, '\n') : raw;
}
