import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Blend, Maximize2, MousePointer2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Slider } from '@/components/ui/slider';
import { Tip } from '@/components/ui/tooltip';
import {
  FLOATING_VIEWER_BAR_HEIGHT,
  type FloatingViewerCommand,
} from '../../../shared/remoteDesktopViewer';

export function FloatingViewerToolbar({
  name,
  live,
  generation,
  interactive,
  onRestore,
  onClose,
  closeLabel,
  onError,
}: {
  name: string;
  live: boolean;
  generation: number;
  interactive: boolean;
  onRestore(): void;
  onClose(): void;
  closeLabel: string;
  onError(): void;
}) {
  const { t } = useTranslation();
  const [opacity, setOpacity] = useState(100);
  const [passThrough, setPassThrough] = useState(false);
  const { platform, remoteDesktopViewer } = window.electronAPI;
  const effects = platform === 'darwin' || platform === 'win32';
  const floating = remoteDesktopViewer.floating;
  const mouseLabel = t(
    passThrough ? 'regionScreenshot.pin.unlock' : 'regionScreenshot.pin.passThrough',
  );
  const restoreLabel = t('remoteDesktop.viewer.restoreWindow');
  useEffect(() => {
    if (!floating || !passThrough || !interactive) return;
    let ignored = false;
    const move = (event: MouseEvent) => {
      const inside =
        event.target instanceof Element &&
        !!event.target.closest('.remote-viewer-floating-surface');
      if (inside === ignored || event.buttons) return;
      ignored = inside;
      void floating(generation, { kind: 'ignoreMouse', enabled: inside }).catch(() => {
        setPassThrough(false);
        onError();
      });
    };
    window.addEventListener('mousemove', move, true);
    return () => {
      window.removeEventListener('mousemove', move, true);
      if (ignored)
        void floating(generation, { kind: 'ignoreMouse', enabled: false }).catch(() => {});
    };
  }, [floating, generation, interactive, onError, passThrough]);
  const changeOpacity = ([percent]: number[]) => {
    const command: FloatingViewerCommand = { kind: 'opacity', percent };
    setOpacity(percent);
    void floating?.(generation, command).catch(onError);
  };

  return (
    <header className="remote-viewer-floating-bar" style={{ height: FLOATING_VIEWER_BAR_HEIGHT }}>
      <span
        className={`remote-viewer-host-dot${live ? ' remote-viewer-host-dot-live' : ''}`}
        aria-hidden
      />
      <span className="remote-viewer-title">{name}</span>
      {effects && (
        <>
          <div
            className="remote-viewer-opacity"
            title={`${t('regionScreenshot.pin.opacity')} · ${opacity}%`}
          >
            <Blend size={14} aria-hidden />
            <Slider
              aria-label={t('regionScreenshot.pin.opacity')}
              aria-valuetext={`${opacity}%`}
              min={30}
              max={100}
              step={5}
              value={[opacity]}
              onValueChange={changeOpacity}
            />
          </div>
          <Tip text={mouseLabel} side="bottom">
            <Button
              variant="secondary"
              tone="quiet"
              className="remote-viewer-tool"
              aria-label={mouseLabel}
              aria-pressed={passThrough}
              onClick={() => setPassThrough(!passThrough)}
            >
              <MousePointer2 size={15} />
            </Button>
          </Tip>
        </>
      )}
      <Tip text={restoreLabel} side="bottom">
        <Button
          variant="secondary"
          tone="quiet"
          className="remote-viewer-tool"
          aria-label={restoreLabel}
          onClick={onRestore}
        >
          <Maximize2 size={15} />
        </Button>
      </Tip>
      <Tip text={closeLabel} side="bottom">
        <Button
          variant="secondary"
          tone="quiet"
          className="remote-viewer-tool"
          aria-label={closeLabel}
          onClick={onClose}
        >
          <X size={16} />
        </Button>
      </Tip>
    </header>
  );
}
