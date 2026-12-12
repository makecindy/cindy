import { useEffect, useRef, useState } from 'react';

import { FileTypeTile } from '@/components/ui/file-type-tile';
import type { AttachedFile } from '@/lib/fileTypes';
import { createLogger } from '@/lib/logger';

const log = createLogger('AttachmentTypeThumb');

const THUMB_PX = 40;

interface Thumb {
  url: string;
  isIcon: boolean;
}

const THUMB_CACHE_LIMIT = 64;
const thumbCache = new Map<string, Thumb>();

const REVALIDATE_MIN_INTERVAL_MS = 30_000;
const revalidateSubscribers = new Set<() => void>();
let lastRevalidateAt = 0;
let trailingTimer: ReturnType<typeof setTimeout> | null = null;
let focusListenerBound = false;

const REVALIDATE_BATCH_SIZE = 6;
const REVALIDATE_BATCH_GAP_MS = 120;

function broadcastRevalidate(): void {
  lastRevalidateAt = Date.now();
  const queue = [...revalidateSubscribers];
  const pump = () => {
    const batch = queue.splice(0, REVALIDATE_BATCH_SIZE);
    for (const notify of batch) {
      if (revalidateSubscribers.has(notify)) notify();
    }
    if (queue.length > 0) setTimeout(pump, REVALIDATE_BATCH_GAP_MS);
  };
  pump();
}

function requestRevalidate(): void {
  const elapsed = Date.now() - lastRevalidateAt;
  if (elapsed >= REVALIDATE_MIN_INTERVAL_MS) {
    if (trailingTimer) {
      clearTimeout(trailingTimer);
      trailingTimer = null;
    }
    broadcastRevalidate();
    return;
  }
  if (trailingTimer) return;
  trailingTimer = setTimeout(() => {
    trailingTimer = null;
    broadcastRevalidate();
  }, REVALIDATE_MIN_INTERVAL_MS - elapsed);
}

function ensureFocusListener(): void {
  if (focusListenerBound || typeof window === 'undefined') return;
  focusListenerBound = true;
  window.addEventListener('focus', requestRevalidate);
}

function rememberThumb(key: string, value: Thumb): void {
  if (thumbCache.size >= THUMB_CACHE_LIMIT && !thumbCache.has(key)) {
    const oldest = thumbCache.keys().next();
    if (!oldest.done) thumbCache.delete(oldest.value);
  }
  thumbCache.delete(key);
  thumbCache.set(key, value);
}

async function looksLikeIconBitmap(dataUrl: string): Promise<boolean> {
  try {
    const img = new Image();
    img.src = dataUrl;
    await img.decode();
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) return false;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: false });
    if (!ctx) return false;
    ctx.drawImage(img, 0, 0);
    const { data } = ctx.getImageData(0, 0, w, h);
    const alphaAt = (x: number, y: number) => data[(y * w + x) * 4 + 3];
    const midX = w >> 1;
    const midY = h >> 1;
    const samples: [number, number][] = [
      [0, midY], [w - 1, midY], [midX, 0], [midX, h - 1],
      [0, 0], [w - 1, 0], [0, h - 1], [w - 1, h - 1],
    ];
    return samples.every(([x, y]) => alphaAt(x, y) < 8);
  } catch {
    return false;
  }
}

export function AttachmentTypeThumb({
  file,
  onByteSize,
}: {
  file: AttachedFile;
  onByteSize?: (bytes: number) => void;
}) {
  const filePath = file.path && !file.path.startsWith('clipboard://') ? file.path : null;
  const [thumb, setThumb] = useState<Thumb | null>(() =>
    filePath ? (thumbCache.get(filePath) ?? null) : null,
  );
  const onByteSizeRef = useRef(onByteSize);
  onByteSizeRef.current = onByteSize;

  const [revalidateTick, setRevalidateTick] = useState(0);
  useEffect(() => {
    if (!filePath) return;
    ensureFocusListener();
    const notify = () => setRevalidateTick((n) => n + 1);
    revalidateSubscribers.add(notify);
    return () => {
      revalidateSubscribers.delete(notify);
    };
  }, [filePath]);

  useEffect(() => {
    if (!filePath) {
      setThumb(null);
      return;
    }
    const cached = thumbCache.get(filePath) ?? null;
    setThumb(cached);
    let cancelled = false;
    void (async () => {
      try {
        const result = await window.electronAPI.getFileThumbnail({
          path: filePath,
          size: THUMB_PX * 2,
          revalidate: revalidateTick > 0,
        });
        if (cancelled) return;
        if (result) onByteSizeRef.current?.(result.byteSize);
        if (!result?.dataUrl) {
          thumbCache.delete(filePath);
          setThumb(null);
          return;
        }
        const next: Thumb = {
          url: result.dataUrl,
          isIcon: await looksLikeIconBitmap(result.dataUrl),
        };
        rememberThumb(filePath, next);
        if (!cancelled) setThumb(next);
      } catch (err) {
        log.debug('file thumbnail unavailable', { error: String(err) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [filePath, revalidateTick]);

  if (thumb) {
    return (
      <img
        src={thumb.url}
        alt=""
        aria-hidden
        className="rounded-lg"
        style={{
          width: '100%',
          height: '100%',
          objectFit: thumb.isIcon ? 'contain' : 'cover',
          objectPosition: 'top center',
          outline: thumb.isIcon ? undefined : '1px solid var(--border-default)',
          outlineOffset: '-1px',
        }}
        draggable={false}
      />
    );
  }

  return <FileTypeTile name={file.name} mimeType={file.mimeType} />;
}
