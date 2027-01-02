import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DownloadMeter } from '@/components/ui/download-meter';
import { FileTypeTile } from '@/components/ui/file-type-tile';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import type { DownloadProgress } from '../../../shared/downloadProgress';

const STATUS_DELAY_MS = 300;

export function RemoteFileWaiting({
  name,
  coverUrl,
  progress,
}: {
  name: string;
  coverUrl?: string;
  progress?: DownloadProgress;
}) {
  const { t } = useTranslation();
  const [cover, setCover] = useState<{ url: string; loaded: boolean } | null>(null);
  const [statusVisible, setStatusVisible] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setStatusVisible(true), STATUS_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  const current = cover?.url === coverUrl ? cover : null;
  const label = t('chat.remoteFile.fetching');
  return (
    <div
      data-remote-file-waiting
      className="flex h-full w-full min-w-0 flex-col items-center justify-center gap-6 px-6"
    >
      <div
        className={cn(
          'relative flex w-full items-center justify-center',
          coverUrl && 'h-[min(46vh,420px)]',
        )}
      >
        {coverUrl && current?.loaded !== false ? (
          <img
            src={coverUrl}
            alt=""
            draggable={false}
            className={cn('max-h-full max-w-full rounded-xl object-contain', !current && 'invisible')}
            onLoad={() => setCover({ url: coverUrl, loaded: true })}
            onError={() => setCover({ url: coverUrl, loaded: false })}
          />
        ) : null}
        {current?.loaded ? null : (
          <span className={cn('grid place-items-center', coverUrl && 'absolute inset-0')}>
            <FileTypeTile name={name} />
          </span>
        )}
      </div>
      <div className={cn('min-h-14 w-full max-w-[320px]', !statusVisible && 'invisible')}>
        {progress ? (
          <DownloadMeter label={label} progress={progress} />
        ) : (
          <div
            role="status"
            className="flex items-center justify-center gap-2 text-12 text-[var(--text-secondary)]"
          >
            <Spinner size={14} />
            {label}
          </div>
        )}
      </div>
    </div>
  );
}
