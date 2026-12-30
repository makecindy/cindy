import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { ExternalLink, QrCode } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ImageQrResolution } from '@cindy/maker-shared/image-qr-code';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { decodeImageQr } from '@/lib/decodeImageQr';
import { toast } from '@/lib/toast';

interface ImageMenuPosition {
  x: number;
  y: number;
  load: string;
  qr?: ImageQrResolution;
}

export function useImageContextMenu(src: string, load = src) {
  const [position, setPosition] = useState<ImageMenuPosition | null>(null);
  const pending = useRef<AbortController | null>(null);
  const closeMenu = useCallback(() => {
    pending.current?.abort();
    setPosition(null);
  }, []);

  useEffect(() => () => pending.current?.abort(), [load]);

  async function openMenu(event: MouseEvent, hasActions: boolean, resolveSrc?: () => Promise<string | undefined>) {
    event.preventDefault();
    event.stopPropagation();
    pending.current?.abort();
    const anchor = { x: event.clientX, y: event.clientY, load };
    setPosition(hasActions ? anchor : null);
    if (!src) return;

    const request = new AbortController();
    pending.current = request;
    const owner = getDataOwnerGeneration();
    const current = () => !request.signal.aborted && isDataOwnerGenerationCurrent(owner);
    if (!hasActions) {
      const cancel = () => request.abort();
      const options = { capture: true, signal: request.signal };
      window.addEventListener('pointerdown', cancel, options);
      window.addEventListener('keydown', cancel, options);
      window.addEventListener('blur', cancel, options);
    }
    try {
      const effectiveSrc = resolveSrc ? await resolveSrc() : src;
      if (!effectiveSrc || !current()) return;
      const qr = await decodeImageQr(effectiveSrc);
      if (qr && current()) setPosition({ ...anchor, qr });
    } catch {
      return;
    } finally {
      request.abort();
      if (pending.current === request) pending.current = null;
    }
  }

  return { menuPos: position?.load === load ? position : null, openMenu, closeMenu };
}

export function ImageQrMenuItems({ qr }: { qr: ImageQrResolution }) {
  const { t } = useTranslation();
  const { openLink, text, copyKind } = qr;

  async function open() {
    if (!openLink) return;
    try {
      const response = await window.electronAPI.openExternal(openLink.url);
      if (!response.success) toast.error(t('inputHandoff.qr.openFailed'));
    } catch {
      toast.error(t('inputHandoff.qr.openFailed'));
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t('inputHandoff.qr.copied'));
    } catch {
      toast.error(t('inputHandoff.qr.copyFailed'));
    }
  }

  return (
    <>
      {openLink && (
        <DropdownMenuItem onSelect={() => void open()}>
          <ExternalLink className="mr-2 h-4 w-4" />
          {t('inputHandoff.qr.open', { site: openLink.site })}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem onSelect={() => void copy()}>
        <QrCode className="mr-2 h-4 w-4" />
        {t(copyKind === 'link' ? 'inputHandoff.qr.copyLink' : 'inputHandoff.qr.copyText')}
      </DropdownMenuItem>
    </>
  );
}
