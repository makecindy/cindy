import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { createPortal } from 'react-dom';

import { registerNativeSurfaceOccluder, useNativeSurfaceOccluder } from '@/lib/nativeSurfaceOcclusion';
import { cn } from '@/lib/utils';
import { type ToastItem, getToastSnapshot, subscribeToastStore } from '@/lib/toast';
import { getFileTransferToasts, subscribeFileTransferToasts } from '@/lib/fileTransferToasts';

import { Toast } from './Toast';
import { DownloadToast } from './DownloadToast';

function ToastFadeWrapper({
  item,
  toastId,
  children,
}: {
  item: ToastItem;
  toastId: string;
  children: React.ReactNode;
}) {
  const occluderRef = useNativeSurfaceOccluder<HTMLDivElement>('local');
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    const id = requestAnimationFrame(() => setMounted(true));
    return () => cancelAnimationFrame(id);
  }, []);

  const isVisible = mounted && !item.exiting;

  return (
    <div ref={occluderRef} className="max-w-[calc(100%_-_32px)]" data-toast-id={toastId} data-exiting={item.exiting ? 'true' : undefined}>
      <div
        className={cn(
          'transition-opacity duration-300 ease-out',
          isVisible ? 'opacity-100' : 'opacity-0',
        )}
      >
        {children}
      </div>
    </div>
  );
}

export function ToastContainer() {
  const { t } = useTranslation();
  const items = useSyncExternalStore(subscribeToastStore, getToastSnapshot, getToastSnapshot);
  const transfers = useSyncExternalStore(subscribeFileTransferToasts, getFileTransferToasts, getFileTransferToasts);

  const containerRef = useRef<HTMLDivElement>(null);
  const prevRectsRef = useRef<Map<string, number>>(new Map());
  const hasTransfers = transfers.length > 0;

  useLayoutEffect(() => {
    if (!hasTransfers) return;
    const toast = containerRef.current?.querySelector<HTMLElement>('[data-download-toast]');
    if (toast) return registerNativeSurfaceOccluder(toast, 'local');
  }, [hasTransfers]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const wrappers = container.querySelectorAll<HTMLElement>('[data-toast-id]');
    const prevTops = prevRectsRef.current;

    wrappers.forEach((el) => {
      el.style.transform = '';
      el.style.transition = 'none';
    });

    const naturalTops = new Map<string, number>();
    wrappers.forEach((el) => {
      const id = el.dataset.toastId;
      if (id) naturalTops.set(id, el.getBoundingClientRect().top);
    });

    wrappers.forEach((el) => {
      const id = el.dataset.toastId;
      if (!id) return;
      if (el.dataset.exiting === 'true') return;

      const prevTop = prevTops.get(id);
      if (prevTop === undefined) return;

      const newTop = naturalTops.get(id)!;
      const deltaY = prevTop - newTop;
      if (Math.abs(deltaY) < 1) return;

      el.style.transform = `translateY(${deltaY}px)`;

      requestAnimationFrame(() => {
        el.style.transition = 'transform var(--motion-base) var(--motion-ease-move)';
        el.style.transform = '';
      });
    });

    prevRectsRef.current = naturalTops;
  });

  if (typeof document === 'undefined' || !document.body) return null;

  return createPortal(
    <>
    <div
      ref={containerRef}
      data-toast-container="top-center"
      aria-label={t('commonUi.toastContainer.ariaLabel')}
      className="pointer-events-none fixed inset-x-0 top-5 z-toast flex flex-col items-center gap-2.5"
    >
      <DownloadToast items={transfers} />
      {items.filter(item => item.placement !== 'top-right').map((item) => (
        <ToastFadeWrapper key={item.id} item={item} toastId={item.id}>
          <Toast item={item} />
        </ToastFadeWrapper>
      ))}
    </div>
    <div data-toast-container="top-right" className="pointer-events-none fixed right-6 top-16 z-toast flex w-96 max-w-[calc(100vw_-_48px)] flex-col items-end gap-2.5 [&>div]:max-w-full">
      {items.filter(item => item.placement === 'top-right').map(item => (
        <ToastFadeWrapper key={item.id} item={item} toastId={item.id}>
          <Toast item={item} />
        </ToastFadeWrapper>
      ))}
    </div>
    </>,
    document.body,
  );
}
