import { markdownPreviewText } from '../../../../shared/markdownPreviewText';

const PREVIEW_CACHE_MAX_ENTRIES = 512;
const PREVIEW_CACHE_MAX_CODE_UNITS = 1_000_000;
const LONG_PREVIEW_MIN_LENGTH = 16_384;

export function createHistoryPreviewCache() {
  const entries = new Map<string, string>();
  let remaining = PREVIEW_CACHE_MAX_CODE_UNITS;
  const store = (source: string, text: string) => {
    const size = source.length + text.length;
    if (entries.size < PREVIEW_CACHE_MAX_ENTRIES && size <= remaining) {
      entries.set(source, text);
      remaining -= size;
    }
    return text;
  };

  return (source: string, projectLong?: (source: string) => Promise<string | null>) => {
    const cached = entries.get(source);
    if (cached !== undefined) return cached;
    if (source.length >= LONG_PREVIEW_MIN_LENGTH && projectLong) {
      return projectLong(source).then((text) => (text === null ? null : store(source, text)));
    }
    return store(source, markdownPreviewText(source));
  };
}

export function createLongHistoryPreviewReader(signal: AbortSignal) {
  let worker: Worker | undefined;
  let unavailable = typeof Worker === 'undefined';
  let pending: ((value: string | null) => void) | undefined;
  const stop = () => {
    worker?.terminate();
    worker = undefined;
    pending?.(null);
    pending = undefined;
    signal.removeEventListener('abort', stop);
  };
  const fail = () => {
    unavailable = true;
    stop();
  };
  const read = async (source: string) => {
    if (signal.aborted) return null;
    if (unavailable) return markdownPreviewText(source);
    try {
      if (!worker) {
        worker = new Worker(new URL('./sessionHistoryPreview.worker.ts', import.meta.url), {
          type: 'module',
        });
        signal.addEventListener('abort', stop, { once: true });
        worker.onmessage = (event: MessageEvent<string>) => {
          pending?.(event.data);
          pending = undefined;
        };
        worker.onerror = (event) => {
          event.preventDefault();
          fail();
        };
        worker.onmessageerror = fail;
      }
      const result = new Promise<string | null>((resolve) => {
        pending = resolve;
      });
      worker.postMessage(source);
      const text = await result;
      if (text !== null || signal.aborted) return text;
    } catch {
      fail();
    }
    return markdownPreviewText(source);
  };
  return { read, stop };
}
