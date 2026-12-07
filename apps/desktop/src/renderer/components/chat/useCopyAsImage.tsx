import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';
import { blobToDataUrl } from '@/lib/annotationBurnIn';
import { copyPngBlobToClipboard } from '@/lib/rasterizeToImage';
import { createLogger } from '@/lib/logger';
import { extractIpcError, mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { ImageLightbox } from './ImageLightbox';
import { useChatSessionFile } from './ChatSessionFileContext';

const log = createLogger('CopyAsImage');

export interface CopyAsImagePayload {
  blob: Blob;
  plainText?: string;
}

export function useCopyAsImage(getPayload: () => Promise<CopyAsImagePayload>): {
  copiedImage: boolean;
  copyAsImage: () => void;
  canAnnotate: boolean;
  openAnnotate: () => void;
  annotateNode: ReactNode;
} {
  const { t } = useTranslation();
  const { sessionId } = useChatSessionFile();
  const [copiedImage, setCopiedImage] = useState(false);
  const [annotateUrl, setAnnotateUrl] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const pendingRef = useRef(false);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  function copyAsImage() {
    if (pendingRef.current) return;
    pendingRef.current = true;
    let stage: 'rasterize' | 'clipboard' = 'rasterize';
    getPayload()
      .then(({ blob, plainText }) => {
        stage = 'clipboard';
        return copyPngBlobToClipboard(blob, plainText);
      })
      .then(() => {
        setCopiedImage(true);
        if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          setCopiedImage(false);
          copyTimerRef.current = null;
        }, 1500);
      })
      .catch((err) => {
        log.warn('copy as image failed', {
          stage,
          code: extractIpcError(err)?.code ?? 'UNKNOWN',
        });
        toast.error(t(mapIpcErrorToI18nKey(err, { fallback: 'chat.media.copyFailed' })));
      })
      .finally(() => {
        pendingRef.current = false;
      });
  }

  function openAnnotate() {
    if (pendingRef.current) return;
    pendingRef.current = true;
    getPayload()
      .then(({ blob }) => blobToDataUrl(blob))
      .then((dataUrl) => setAnnotateUrl(dataUrl))
      .catch((err) => {
        log.warn('rasterize for annotate failed', {
          error: err instanceof Error ? err.message : String(err),
        });
        toast.error(t('chat.media.copyFailed'));
      })
      .finally(() => {
        pendingRef.current = false;
      });
  }

  const annotateNode =
    annotateUrl != null ? (
      <ImageLightbox
        src={annotateUrl}
        autoAnnotate
        onClose={() => setAnnotateUrl(null)}
        onSourceChangeCancelled={(displayed) => setAnnotateUrl(displayed.src)}
      />
    ) : null;

  return {
    copiedImage,
    copyAsImage,
    canAnnotate: Boolean(sessionId),
    openAnnotate,
    annotateNode,
  };
}
