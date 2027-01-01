import { createFileDownloadBackground, type FileDownloadBackgroundDeps } from './fileDownloadBackground';

type Progress = (loaded: number, total: number) => void;
interface UploadActivity {
  start(): void;
  track(progress?: Progress): Progress;
  waitForRecovery(): Promise<boolean>;
  finish(success: boolean): void;
}

let prepare: ((size: number, signal?: AbortSignal) => UploadActivity) | undefined;

export function prepareFileUploadActivity(size: number, signal?: AbortSignal) {
  return prepare?.(size, signal);
}

export function installFileUploadBackground(deps: FileDownloadBackgroundDeps) {
  const background = createFileDownloadBackground(deps);
  const running = new Set<{ loaded: number; total: number; finish(success: boolean): void }>();
  const waiting = new Set<(resume: boolean) => void>();
  let lastBackground = 0;
  let failed = false;

  function report() {
    if (!running.size) {
      background.setActivity(null, !failed);
      failed = false;
      return;
    }
    let loaded = 0;
    let total = 0;
    for (const file of running) {
      loaded += file.loaded;
      total += file.total;
    }
    background.setActivity({ loaded, total: Math.max(total, 1), names: [] });
  }

  function create(size: number, signal?: AbortSignal): UploadActivity {
    let attempt = 0;
    let lastForegroundProgress = deps.isBackground() ? -1 : lastBackground;
    let retried = false;
    const file = { loaded: 0, total: size, finish };
    const cancel = () => finish(false);
    function finish(success: boolean) {
      if (!running.delete(file)) return;
      signal?.removeEventListener('abort', cancel);
      failed ||= !success;
      report();
    }
    function start() {
      if (prepare !== create || signal?.aborted || running.has(file)) return;
      running.add(file);
      signal?.addEventListener('abort', cancel, { once: true });
      report();
    }
    return {
      start,
      async waitForRecovery() {
        if (retried || !running.has(file) || prepare !== create || signal?.aborted) return false;
        if (!deps.isBackground() && lastForegroundProgress === lastBackground) return false;
        retried = true;
        attempt++;
        finish(false);
        if (deps.isBackground()) {
          const resume = await new Promise<boolean>(resolve => {
            const settle = (ok: boolean) => {
              waiting.delete(settle);
              signal?.removeEventListener('abort', abort);
              resolve(ok);
            };
            const abort = () => settle(false);
            waiting.add(settle);
            signal?.addEventListener('abort', abort, { once: true });
          });
          if (!resume || signal?.aborted || prepare !== create) return false;
        }
        file.loaded = 0;
        start();
        return running.has(file);
      },
      track(progress) {
        const current = ++attempt;
        let lastPercent = -1;
        return (loaded, total) => {
          if (current !== attempt) return;
          progress?.(loaded, total);
          if (!running.has(file) || !Number.isFinite(loaded)) return;
          if (!deps.isBackground() && loaded > file.loaded) lastForegroundProgress = lastBackground;
          file.loaded = Math.max(0, Math.min(size, loaded));
          const percent = Math.floor(100 * file.loaded / size);
          if (percent === lastPercent) return;
          lastPercent = percent;
          report();
        };
      },
      finish,
    };
  }

  prepare = create;
  return {
    prepareForBackground: background.prepareForBackground,
    setBackground(value: boolean) {
      if (value) {
        lastBackground++;
        background.setBackground(true);
        return;
      }
      queueMicrotask(() => {
        if (prepare !== create || deps.isBackground()) return;
        background.setBackground(false);
        for (const settle of waiting) settle(true);
      });
    },
    dispose() {
      if (prepare === create) prepare = undefined;
      for (const settle of waiting) settle(false);
      for (const file of running) file.finish(false);
    },
  };
}
