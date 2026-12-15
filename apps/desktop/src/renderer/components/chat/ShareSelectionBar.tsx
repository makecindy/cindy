import { Button } from '@/components/ui/button';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { useTranslation } from 'react-i18next';

import { blobToDataUrl } from '@/lib/annotationBurnIn';
import { editableTargetConsumesKey } from '@/lib/editableKeyboardTarget';
import { createLogger } from '@/lib/logger';
import { copyPngBlobToClipboard } from '@/lib/rasterizeToImage';
import {
  buildShareImageBlob,
  queryShareableMessageIds,
  SHARE_EXCLUDE_ATTR,
  ShareImageSelectionNotMountedError,
  ShareImageTooLargeError,
} from '@/lib/shareConversationImage';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { useBrandLogo } from '@/hooks/useBrandLogo';
import shareCharacterSrc from '@/assets/cindy-share-character.jpg';
import { isForegroundComposerEscapeLayer, registerComposerEscapeLayer } from './composerEscapeLayers';
import { shareSelectionStore, useShareSelectionCount } from './shareSelectionStore';
import { CheckCircleMark } from '@/components/ui/checkbox';

const log = createLogger('ShareSelectionBar');

interface ShareSelectionBarProps {
  sessionId: string;
  getContentWidth: () => number;
  barWidth: CSSProperties['width'];
}

type BusyKind = 'copy' | 'download';

export function ShareSelectionBar({
  sessionId,
  getContentWidth,
  barWidth,
}: ShareSelectionBarProps) {
  const { t } = useTranslation();
  const count = useShareSelectionCount();
  const [busy, setBusy] = useState<BusyKind | null>(null);
  const [compactLayout, setCompactLayout] = useState(false);
  const barRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const selectionBeforeSelectAllRef = useRef<string[] | null>(null);
  const logoSrc = useBrandLogo();
  const shareableMessageIds = queryShareableMessageIds(sessionId);
  const selectedVisibleCount =
    shareSelectionStore.getSelectedIdsInOrder(shareableMessageIds).length;
  const allSelected =
    shareableMessageIds.length > 0 &&
    selectedVisibleCount === shareableMessageIds.length &&
    selectedVisibleCount === count;
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const update = () => {
      const nextCompact = bar.getBoundingClientRect().width < 640;
      setCompactLayout((current) => (current === nextCompact ? current : nextCompact));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);

  const toggleAll = useCallback(() => {
    const messageIds = queryShareableMessageIds(sessionId);
    const selectedCount = shareSelectionStore.getSelectedIdsInOrder(messageIds).length;
    const isAllSelected =
      messageIds.length > 0 &&
      selectedCount === messageIds.length &&
      selectedCount === shareSelectionStore.count();
    if (isAllSelected) {
      shareSelectionStore.setSelection(selectionBeforeSelectAllRef.current ?? []);
      selectionBeforeSelectAllRef.current = null;
      return;
    }
    selectionBeforeSelectAllRef.current = shareSelectionStore.getSelectedIds();
    shareSelectionStore.setSelection(messageIds);
  }, [sessionId]);

  const buildBlob = useCallback(async () => {
    const orderedSelectedIds = shareSelectionStore.getSelectedIdsInOrder(
      queryShareableMessageIds(sessionId),
    );
    if (orderedSelectedIds.length !== shareSelectionStore.count()) {
      throw new ShareImageSelectionNotMountedError();
    }
    return buildShareImageBlob({
      sessionId,
      orderedSelectedIds,
      contentWidth: getContentWidth() || 880,
      logoSrc,
      characterSrc: shareCharacterSrc,
    });
  }, [getContentWidth, logoSrc, sessionId]);

  const run = useCallback(
    async (kind: BusyKind) => {
      if (busy || count === 0) return;
      setBusy(kind);
      try {
        const blob = await buildBlob();
        if (kind === 'copy') {
          if (!shareSelectionStore.isActive(sessionId)) return;
          await copyPngBlobToClipboard(blob);
          toast.success(t('chat.shareImage.copied'));
        } else {
          const url = await blobToDataUrl(blob);
          if (!shareSelectionStore.isActive(sessionId)) return;
          const res = await window.electronAPI.saveMediaAs({
            url,
          });
          if (res.canceled) return;
          toast.success(t('chat.shareImage.saved'));
        }
        shareSelectionStore.exit();
      } catch (err) {
        log.warn('share image failed', {
          kind,
          error: err instanceof Error ? err.message : String(err),
        });
        if (!shareSelectionStore.isActive(sessionId)) return;
        toast.error(
          err instanceof ShareImageSelectionNotMountedError
            ? t('chat.shareImage.notMounted')
            : err instanceof ShareImageTooLargeError
              ? t('chat.shareImage.tooLarge')
              : t('chat.shareImage.failed'),
        );
      } finally {
        if (mountedRef.current) setBusy(null);
      }
    },
    [buildBlob, busy, count, sessionId, t],
  );

  useEffect(() => {
    mountedRef.current = true;
    const bar = barRef.current;
    const unregisterLayer = bar ? registerComposerEscapeLayer(bar) : undefined;
    return () => {
      mountedRef.current = false;
      unregisterLayer?.();
    };
  }, []);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented) return;
      if (editableTargetConsumesKey(e.target, e.key)) return;
      if (busy) return;
      if (e.key === 'Escape') {
        if (e.repeat) return;
        const bar = barRef.current;
        if (!bar || !isForegroundComposerEscapeLayer(bar, e)) return;
        e.preventDefault();
        shareSelectionStore.exit();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === 'a' || e.key === 'A')) {
        e.preventDefault();
        toggleAll();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, toggleAll]);

  const disabled = count === 0 || busy !== null;

  return (
    <div
      ref={barRef}
      {...{ [SHARE_EXCLUDE_ATTR]: '' }}
      style={{ width: barWidth }}
      className={cn(
        'border-t border-[var(--border-default)] pt-3',
        compactLayout
          ? 'grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2'
          : 'flex items-center gap-3',
      )}
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={allSelected}
        aria-label={t('chat.shareImage.selectAll')}
        onClick={toggleAll}
        disabled={busy !== null || shareableMessageIds.length === 0}
        className={cn(
          'inline-flex h-8 shrink-0 items-center gap-2 whitespace-nowrap rounded-full border px-3 text-13 font-medium transition-colors',
          'outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          'border-[var(--border-default)] bg-[var(--surface-chip)] text-[var(--text-primary)]',
          'hover:bg-[var(--surface-hover)] disabled:cursor-default disabled:opacity-50',
        )}
      >
        <CheckCircleMark checked={allSelected} size={16} />
        <span>{t('chat.shareImage.selectAll')}</span>
      </button>

      <div className="min-w-0 flex-1">
        <div className="text-14 font-medium leading-tight text-[var(--text-primary)]">
          {t('chat.shareImage.title')}
        </div>
        <div className="mt-0.5 truncate text-12 leading-tight text-[var(--text-secondary)]">
          {t('chat.shareImage.subtitle', { count })}
        </div>
      </div>

      <div
        className={cn(
          'flex items-center gap-2',
          compactLayout ? 'col-span-2 flex-wrap justify-end' : 'shrink-0',
        )}
      >
        <Button
          variant="primary"
          size="lg"
          type="button"
          onClick={() => shareSelectionStore.exit()}
          disabled={busy !== null}
        >
          {t('chat.shareImage.cancel')}
        </Button>
        <Button
          variant="primary"
          size="lg"
          loading={busy === 'download'}
          type="button"
          onClick={() => void run('download')}
          disabled={disabled}>
              {t('chat.shareImage.download')}
            </Button>
        <Button
          variant="cta"
          size="lg"
          loading={busy === 'copy'}
          type="button"
          onClick={() => void run('copy')}
          disabled={disabled}>
              {t('chat.shareImage.copy')}
            </Button>
      </div>
    </div>
  );
}
