import type { Editor } from '@tiptap/react';
import { useEffect, useMemo, useRef } from 'react';
import { useActiveLimitedAppearance, useLimitedAppearanceMascot } from '@/hooks/useLimitedAppearancePreference';
import { WinterMascot } from './WinterMascot';
import { WinterSnowcapArt } from './WinterSnowcapArt';
import { winterReducedMotion } from './winterReducedMotion';
import { watchFocusedWinterWindow } from './winterWindowShown';
import { editorTyping, fieldTyping, type WinterTyping } from './winterTyping';
import type { WinterSnowMessage } from './winterSnow.worker';
import WinterSnowWorker from './winterSnow.worker?worker';
import './winter.css';

export function winterSnowShouldRun(width: number, height: number, shown: boolean, reduced: boolean, software: boolean, wallpaperPlaying: boolean): boolean {
  return width > 0 && height > 0 && shown && !reduced && !software && !wallpaperPlaying;
}

export function WinterSnow() {
  const fieldRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const surface = fieldRef.current;
    const host = surface?.parentElement;
    if (!surface || !host || typeof Worker === 'undefined' || !('transferControlToOffscreen' in HTMLCanvasElement.prototype)) return;

    let worker: Worker;
    try {
      worker = new WinterSnowWorker();
    } catch {
      return;
    }
    let origin = surface.getBoundingClientRect();
    const canvas = document.createElement('canvas');
    canvas.className = 'winter-snow-canvas';
    surface.append(canvas);
    const post = (message: WinterSnowMessage, transfer?: Transferable[]) => {
      if (transfer) worker.postMessage(message, transfer);
      else worker.postMessage(message);
    };
    const reducedQuery = winterReducedMotion(window);
    const hoverQuery = window.matchMedia?.('(any-hover: hover)');
    let pointerFrame = 0;
    let pendingPointer: { x: number; y: number } | null = null;
    let width = origin.width;
    let height = origin.height;
    let software = window.electronAPI?.gpuFallback === true;
    const running = () => winterSnowShouldRun(width, height, view.shown(), reducedQuery.matches, software, document.documentElement.dataset.wallpaperPlaying === 'true');
    const syncRunning = () => {
      const active = running();
      if (!active) {
        pendingPointer = null;
        if (pointerFrame) {
          cancelAnimationFrame(pointerFrame);
          pointerFrame = 0;
        }
      }
      post({ type: 'running', running: active });
    };
    const view = watchFocusedWinterWindow(syncRunning);
    const wallpaperPlayingObserver = new MutationObserver(syncRunning);
    wallpaperPlayingObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-wallpaper-playing'],
    });
    const offscreen = canvas.transferControlToOffscreen();
    let initialized = false;
    const offCompositing = window.electronAPI?.onSoftwareCompositingChanged?.((next) => {
      software = next;
      if (initialized) syncRunning();
    });
    post({ type: 'init', canvas: offscreen, width: origin.width, height: origin.height, running: running() }, [offscreen]);
    initialized = true;

    const refreshOrigin = () => { origin = surface.getBoundingClientRect(); };
    const resize = new ResizeObserver(() => {
      refreshOrigin();
      if (origin.width === width && origin.height === height) return;
      width = origin.width;
      height = origin.height;
      post({ type: 'size', width: origin.width, height: origin.height });
      syncRunning();
    });
    const onPointerMove = (event: PointerEvent) => {
      if (!hoverQuery?.matches || event.pointerType === 'touch' || !running()) return;
      pendingPointer = { x: event.clientX - origin.left, y: event.clientY - origin.top };
      if (!pointerFrame) {
        pointerFrame = requestAnimationFrame(() => {
          pointerFrame = 0;
          if (!pendingPointer || !running()) return;
          post({ type: 'pointer', ...pendingPointer });
          pendingPointer = null;
        });
      }
    };
    const onPointerOff = () => {
      pendingPointer = null;
      if (pointerFrame) {
        cancelAnimationFrame(pointerFrame);
        pointerFrame = 0;
      }
      post({ type: 'pointer-off' });
    };

    resize.observe(surface);
    host.addEventListener('pointermove', onPointerMove, { passive: true });
    host.addEventListener('pointerleave', onPointerOff);
    host.addEventListener('scroll', refreshOrigin, { passive: true });
    window.addEventListener('blur', onPointerOff);
    reducedQuery.addEventListener('change', syncRunning);

    return () => {
      offCompositing?.();
      worker.terminate();
      canvas.remove();
      pendingPointer = null;
      cancelAnimationFrame(pointerFrame);
      resize.disconnect();
      host.removeEventListener('pointermove', onPointerMove);
      host.removeEventListener('pointerleave', onPointerOff);
      host.removeEventListener('scroll', refreshOrigin);
      window.removeEventListener('blur', onPointerOff);
      view.dispose();
      reducedQuery.removeEventListener('change', syncRunning);
      wallpaperPlayingObserver.disconnect();
    };
  }, []);

  return <div aria-hidden="true" className="winter-field" ref={fieldRef} />;
}

function WinterCapLayer({ typing, mascot, busy }: { typing: WinterTyping | null; mascot: boolean; busy: boolean }) {
  const active = useActiveLimitedAppearance() === 'christmas';
  const { shown } = useLimitedAppearanceMascot();
  if (!active) return null;
  return (
    <>
      <WinterSnowcapArt typing={typing} />
      {mascot && shown && <WinterMascot busy={busy} typing={typing} />}
    </>
  );
}

export function WinterCap({ editor, mascot, busy = false }: { editor: Editor | null; mascot: boolean; busy?: boolean }) {
  const typing = useMemo(() => editor ? editorTyping(editor) : null, [editor]);
  return <WinterCapLayer typing={typing} mascot={mascot} busy={busy} />;
}

export function WinterFieldCap({ field, mascot, busy = false }: { field: HTMLElement | null; mascot: boolean; busy?: boolean }) {
  const typing = useMemo(() => field ? fieldTyping(field) : null, [field]);
  return <WinterCapLayer typing={typing} mascot={mascot} busy={busy} />;
}
