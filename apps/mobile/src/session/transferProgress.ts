import { formatByteSize } from "@/session/filePreview";

export interface TransferProgress {
  loaded: number;
  total: number;
  bytesPerSecond: number | null;
}

export function createTransferProgressMeter(
  windowMs = 3000,
  now: () => number = Date.now,
) {
  let samples: Array<{ at: number; loaded: number }> = [];
  return (loaded: number, total: number): TransferProgress => {
    const at = now();
    const last = samples[samples.length - 1];
    if (last && (loaded < last.loaded || at - last.at > windowMs)) samples = [];
    samples.push({ at, loaded });
    while (samples.length > 2 && at - samples[1].at >= windowMs)
      samples.shift();
    const first = samples[0];
    const elapsed = at - first.at;
    return {
      loaded,
      total,
      bytesPerSecond:
        elapsed >= 500 ? ((loaded - first.loaded) * 1000) / elapsed : null,
    };
  };
}

export function transferPercent(
  progress: Pick<TransferProgress, "loaded" | "total">,
): number {
  if (!(progress.total > 0)) return 0;
  return Math.max(
    0,
    Math.min(100, Math.floor((progress.loaded / progress.total) * 100)),
  );
}

export function formatTransferSize(
  progress: Pick<TransferProgress, "loaded" | "total">,
): string {
  const loaded = formatByteSize(progress.loaded);
  if (!loaded) return "";
  return progress.total > 0 ? `${loaded} / ${formatByteSize(progress.total)}` : loaded;
}

export function formatTransferProgress(progress: TransferProgress): string {
  const percent = `${transferPercent(progress)}%`;
  if (progress.bytesPerSecond === null) return percent;
  const speed = formatByteSize(Math.round(progress.bytesPerSecond));
  return speed ? `${percent} · ${speed}/s` : percent;
}
