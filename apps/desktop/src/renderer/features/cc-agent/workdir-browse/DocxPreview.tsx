import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import {
  DOCX_PREVIEW_LIMIT,
  DOCX_PREVIEW_LIMIT_MB,
  isDocxPreviewOversize,
  parseDocxDocument,
} from '@/lib/docxPreview';
import { formatBytes } from './lib/fileMeta';
import { useDelayedFlag } from './hooks/useDelayedFlag';
import { UnrenderablePlaceholder } from './UnrenderablePlaceholder';
import './docx-preview.css';

interface DocxPreviewProps {
  filePath: string;
  size: number;
  mtimeMs: number;
  workdir?: string;
  relPath?: string;
  remote?: boolean;
  localCopyPath?: string | null;
}

type PreviewState =
  | { kind: 'loading' }
  | { kind: 'ready'; html: string }
  | { kind: 'error' }
  | { kind: 'oversize' };

export function DocxPreview(props: DocxPreviewProps) {
  return <DocxReader key={JSON.stringify(props)} {...props} />;
}

function DocxReader({ filePath, size, mtimeMs, workdir, relPath, remote = false, localCopyPath = null }: DocxPreviewProps) {
  const { t } = useTranslation();
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<PreviewState>({ kind: 'loading' });
  const showLoading = useDelayedFlag(state.kind === 'loading');

  useEffect(() => {
    let cancelled = false;
    if (size > DOCX_PREVIEW_LIMIT) {
      setState({ kind: 'oversize' });
      return;
    }
    setState({ kind: 'loading' });
    void parseDocxDocument(filePath).then(
      (doc) => {
        if (!cancelled) setState({ kind: 'ready', html: doc.html });
      },
      (error: unknown) => {
        if (!cancelled) {
          setState({
            kind: isDocxPreviewOversize(error) ? 'oversize' : 'error',
          });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [filePath, size, attempt]);

  if (state.kind !== 'ready') {
    if ((state.kind === 'error' || state.kind === 'oversize') && localCopyPath && workdir && relPath) {
      return (
        <UnrenderablePlaceholder
          workdir={workdir}
          relPath={relPath}
          size={size}
          mtimeMs={mtimeMs}
          remote={remote}
          oversize={state.kind === 'oversize'}
          localCopyPath={localCopyPath}
        />
      );
    }
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-3 px-6 text-center text-13 text-[var(--text-secondary)]">
        {state.kind === 'loading' ? (
          showLoading ? (
            <Spinner />
          ) : null
        ) : state.kind === 'oversize' ? (
          <p>
            {t('chat.textLightbox.oversizeBody', {
              size: formatBytes(size),
              limit: DOCX_PREVIEW_LIMIT_MB,
            })}
          </p>
        ) : (
          <>
            <p role="alert">{t('chat.textLightbox.unreadable')}</p>
            <Button variant="secondary" onClick={() => setAttempt((value) => value + 1)}>
              {t('attachmentPreview.retry')}
            </Button>
          </>
        )}
      </div>
    );
  }
  return (
    <div className="docx-preview flex h-full min-h-0 w-full flex-col text-[var(--text-primary)]">
      <div className="min-h-0 flex-1 overflow-auto px-6 py-4 select-text">
        <div className="docx-preview-word mx-auto max-w-4xl" dangerouslySetInnerHTML={{ __html: state.html }} />
      </div>
    </div>
  );
}
