import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ImageLightbox } from '@/components/chat/ImageLightbox';
import { PreviewHostScope } from '@/components/chat/AttachmentCollectionContext';
import { toLocalFileUrl } from '@/lib/localPathResolver';
import { cn } from '@/lib/utils';

import { OpenInSystemActions } from './OpenInSystemActions';
import { basename, formatBytes, formatMtime, joinPath } from './lib/fileMeta';

export interface ImagePreviewProps {
  workdir: string;
  relPath: string;
  size: number;
  mtimeMs: number;
  sessionId?: string;
  hostId?: string;
  src?: string;
  remote?: boolean;
}

export function ImagePreview({
  workdir,
  relPath,
  size,
  mtimeMs,
  sessionId,
  hostId,
  src: providedSrc,
  remote = false,
}: ImagePreviewProps) {
  const { t } = useTranslation();
  const name = basename(relPath);
  const absPath = joinPath(workdir, relPath);
  const src = providedSrc ?? toLocalFileUrl(absPath);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-4 px-8 py-6">
      <div className="flex min-h-0 w-full flex-1 items-center justify-center overflow-hidden">
        <img
          src={src}
          alt={name}
          className={cn(
            'min-h-0 min-w-0 max-h-full max-w-full rounded-lg object-contain',
            'bg-[var(--surface-chip-alt)]',
            'cursor-pointer transition-opacity hover:opacity-90',
          )}
          onClick={() => setLightboxOpen(true)}
        />
      </div>
      {lightboxOpen ? (
        <PreviewHostScope.Provider value={hostId ?? null}>
          <ImageLightbox src={src} sessionId={sessionId} onClose={() => setLightboxOpen(false)} />
        </PreviewHostScope.Provider>
      ) : null}
      <div className="shrink-0 text-xs text-[var(--text-secondary)]">
        {name} · {formatBytes(size)} ·{' '}
        {t('ccAgent.workdirBrowse.unrenderable.modifiedAt', { time: formatMtime(mtimeMs) })}
      </div>
      {!remote && <OpenInSystemActions absPath={absPath} className="shrink-0" />}
    </div>
  );
}
