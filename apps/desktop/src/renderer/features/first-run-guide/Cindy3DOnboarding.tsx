import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { WINDOW_DRAG_STYLE } from '@/components/layout/windowDrag';

import type { Cindy3DStage } from './cindy-3d/stage.js';
import './cindy-3d/Cindy3DOnboarding.css';

const wordmarkLight = new URL('./cindy-3d/assets/cindy-standard-white.png', import.meta.url).href;
const wordmarkDark = new URL('./cindy-3d/assets/cindy-standard-black.png', import.meta.url).href;
const lightPosters = [
  new URL('./cindy-3d/assets/poster-1.png', import.meta.url).href,
  new URL('./cindy-3d/assets/poster-2.png', import.meta.url).href,
  new URL('./cindy-3d/assets/poster-3.png', import.meta.url).href,
  new URL('./cindy-3d/assets/poster-4.png', import.meta.url).href,
];
const darkPosters = [
  new URL('./cindy-3d/assets/poster-1-dark.png', import.meta.url).href,
  new URL('./cindy-3d/assets/poster-2-dark.png', import.meta.url).href,
  new URL('./cindy-3d/assets/poster-3-dark.png', import.meta.url).href,
  new URL('./cindy-3d/assets/poster-4-dark.png', import.meta.url).href,
];

export interface Cindy3DOnboardingPage {
  title: string;
  description: string;
}

export interface Cindy3DOnboardingCopy {
  pages: readonly Cindy3DOnboardingPage[];
  themeToLight: string;
  themeToDark: string;
  skip: string;
  pagesLabel: string;
  navigationLabel: string;
  pageLabel: (page: number, title: string) => string;
  next: string;
  start: string;
  demo: string;
  stopDemo: string;
  back: string;
}

interface Cindy3DOnboardingProps {
  copy: Cindy3DOnboardingCopy;
  onSkip: () => void;
  onComplete: () => void;
}

interface DragState {
  pointer: number;
  start: number;
  origin: number;
  initial: number;
  stamp: number;
}

interface MotionState {
  from: number;
  start: number;
  duration: number;
}

const bounded = (value: number, pages: number) => Math.max(0, Math.min(value, pages - 1));

function prefersReducedMotion(): MediaQueryList | null {
  return typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;
}

function ThemeGlyph() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path className="moon" d="M20.5 14.2A9 9 0 0 1 9.8 3.5a9 9 0 1 0 10.7 10.7Z" />
      <g className="sun">
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" />
      </g>
    </svg>
  );
}

function NextGlyph() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 12h16m-7-7 7 7-7 7" />
    </svg>
  );
}

export function Cindy3DOnboarding({ copy, onSkip, onComplete }: Cindy3DOnboardingProps) {
  const pages = copy.pages;
  const stageRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageViewRef = useRef<Cindy3DStage | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  const frameRef = useRef<((now: number) => void) | undefined>(undefined);
  const drawRequestedRef = useRef(true);
  const positionRef = useRef(0);
  const activeRef = useRef(0);
  const timeRef = useRef(0);
  const previousRef = useRef(0);
  const motionRef = useRef<MotionState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const previewStartRef = useRef<number | null>(null);
  const autoPlayingRef = useRef(false);
  const reducedRef = useRef(false);
  const readyRef = useRef(false);
  const [active, setActive] = useState(0);
  const [position, setPosition] = useState(0);
  const [dark, setDark] = useState(true);
  const [autoPlaying, setAutoPlaying] = useState(false);
  const [reduced, setReduced] = useState(false);
  const [renderMode, setRenderMode] = useState<'loading' | 'webgl' | 'still'>('loading');

  const scheduleFrame = useCallback(() => {
    if (animationFrameRef.current !== null || document.hidden || !frameRef.current) return;
    animationFrameRef.current = window.requestAnimationFrame((now) => {
      animationFrameRef.current = null;
      frameRef.current?.(now);
    });
  }, []);

  const cancelFrame = useCallback(() => {
    if (animationFrameRef.current === null) return;
    window.cancelAnimationFrame(animationFrameRef.current);
    animationFrameRef.current = null;
  }, []);

  const requestDraw = useCallback(() => {
    drawRequestedRef.current = true;
    scheduleFrame();
  }, [scheduleFrame]);

  const updateActive = useCallback((next: number, keepPreview = false) => {
    activeRef.current = next;
    setActive(next);
    if (keepPreview) return;
    previewStartRef.current = null;
    autoPlayingRef.current = false;
    setAutoPlaying(false);
  }, []);

  const go = useCallback(
    (requested: number, speed = 0) => {
      const target = bounded(requested, pages.length);
      const current = positionRef.current;
      updateActive(target);
      const remaining = Math.abs(target - current);
      if (!readyRef.current || reducedRef.current || remaining < 0.001) {
        motionRef.current = null;
        positionRef.current = target;
        setPosition(target);
      } else {
        const duration =
          Math.min(0.46, 0.162 + remaining * 0.174) / (1 + Math.min(0.38, Math.abs(speed) * 0.29));
        motionRef.current = { from: current, start: timeRef.current, duration };
      }
      requestDraw();
    },
    [pages.length, requestDraw, updateActive],
  );

  const goRef = useRef(go);
  goRef.current = go;

  const finishDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointer !== event.pointerId) return;
      const distance = drag.start - event.clientX;
      const speed = distance / Math.max(1, event.timeStamp - drag.stamp);
      const width = stageRef.current?.clientWidth ?? 1;
      const turn =
        event.type === 'pointerup' &&
        (Math.abs(distance) > width * 0.2 || (Math.abs(distance) > 18 && Math.abs(speed) > 0.47));
      dragRef.current = null;
      go(drag.initial + (turn ? Math.sign(distance) : 0), speed);
    },
    [go],
  );

  useEffect(() => {
    const query = prefersReducedMotion();
    const updateReduced = () => {
      const value = query?.matches ?? false;
      reducedRef.current = value;
      setReduced(value);
      if (value && motionRef.current) {
        motionRef.current = null;
        positionRef.current = activeRef.current;
        setPosition(activeRef.current);
      }
      requestDraw();
    };
    updateReduced();
    query?.addEventListener('change', updateReduced);

    const onKeyDown = (event: KeyboardEvent) => {
      if (dragRef.current) return;
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        goRef.current(activeRef.current - 1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        goRef.current(activeRef.current + 1);
      }
    };
    const onVisibilityChange = () => {
      previousRef.current = 0;
      if (document.hidden) cancelFrame();
      else requestDraw();
    };
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      query?.removeEventListener('change', updateReduced);
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [cancelFrame, requestDraw]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const stage = stageRef.current;
    if (!canvas || !stage) return;
    let disposed = false;
    const controller = new AbortController();

    const showStill = () => {
      if (disposed) return;
      readyRef.current = true;
      setRenderMode('still');
      requestDraw();
    };
    const onContextLost = () => {
      controller.abort();
      stageViewRef.current?.dispose();
      stageViewRef.current = null;
      showStill();
    };
    const resize = () => {
      stageViewRef.current?.resize();
      requestDraw();
    };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
    observer?.observe(stage);
    canvas.addEventListener('webglcontextlost', onContextLost, { once: true });
    window.addEventListener('resize', resize);

    const cleanup = () => {
      disposed = true;
      observer?.disconnect();
      canvas.removeEventListener('webglcontextlost', onContextLost);
      window.removeEventListener('resize', resize);
      controller.abort();
      stageViewRef.current?.dispose();
      stageViewRef.current = null;
    };
    if (typeof window.WebGL2RenderingContext !== 'function') {
      showStill();
      return cleanup;
    }

    void import('./cindy-3d/stage.js')
      .then(({ createStage }) => createStage(canvas, pages.length, controller.signal))
      .then((view) => {
        if (controller.signal.aborted) {
          view.dispose();
          return;
        }
        stageViewRef.current = view;
        view.resize();
        readyRef.current = true;
        setRenderMode('webgl');
        requestDraw();
      })
      .catch(showStill);

    return cleanup;
  }, [pages.length, requestDraw]);

  useEffect(() => {
    frameRef.current = (now) => {
      if (!previousRef.current) previousRef.current = now;
      timeRef.current += Math.min(0.09, (now - previousRef.current) / 1000);
      previousRef.current = now;

      if (!dragRef.current) {
        if (autoPlayingRef.current && previewStartRef.current !== null) {
          const elapsed = timeRef.current - previewStartRef.current;
          const next = [1.56, 3.03, 4.49].filter((start) => elapsed >= start).length;
          if (activeRef.current !== next) {
            updateActive(next, true);
            if (reducedRef.current) {
              positionRef.current = next;
              setPosition(next);
              drawRequestedRef.current = true;
            } else {
              motionRef.current = {
                from: positionRef.current,
                start: timeRef.current,
                duration: 0.322,
              };
            }
          }
          if (elapsed > 7.65) {
            previewStartRef.current = null;
            autoPlayingRef.current = false;
            setAutoPlaying(false);
          }
        }
        const motion = motionRef.current;
        if (motion) {
          const fraction = Math.min(1, (timeRef.current - motion.start) / motion.duration);
          const ease = 1 - Math.pow(1 - fraction, 3) * (1 + fraction * 1.44);
          const nextPosition = motion.from + (activeRef.current - motion.from) * ease;
          positionRef.current = nextPosition;
          setPosition(nextPosition);
          if (fraction === 1) motionRef.current = null;
        }
      }

      if (!reducedRef.current || drawRequestedRef.current) {
        drawRequestedRef.current = false;
        stageViewRef.current?.draw(
          positionRef.current,
          reducedRef.current ? 0 : timeRef.current,
          dark,
          reducedRef.current,
        );
      }
      const keepDrawing = renderMode === 'webgl' && !reducedRef.current && !document.hidden;
      if (keepDrawing || motionRef.current !== null || autoPlayingRef.current) scheduleFrame();
      else previousRef.current = 0;
    };
    requestDraw();
    return () => {
      frameRef.current = undefined;
      cancelFrame();
    };
  }, [cancelFrame, dark, renderMode, requestDraw, scheduleFrame, updateActive]);

  const startAutoPlay = () => {
    if (autoPlayingRef.current) {
      go(Math.round(positionRef.current));
      return;
    }
    autoPlayingRef.current = true;
    setAutoPlaying(true);
    previewStartRef.current = timeRef.current;
    motionRef.current = null;
    activeRef.current = 0;
    setActive(0);
    positionRef.current = 0;
    setPosition(0);
    requestDraw();
  };

  const toggleTheme = () => {
    setDark((current) => !current);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0 || dragRef.current) return;
    const target = event.target as HTMLElement;
    if (target.closest('button, dialog')) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    previewStartRef.current = null;
    autoPlayingRef.current = false;
    setAutoPlaying(false);
    motionRef.current = null;
    const origin = positionRef.current;
    activeRef.current = Math.round(origin);
    setActive(Math.round(origin));
    dragRef.current = {
      pointer: event.pointerId,
      start: event.clientX,
      origin,
      initial: Math.round(origin),
      stamp: event.timeStamp,
    };
    requestDraw();
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointer !== event.pointerId || reduced) return;
    const width = stageRef.current?.clientWidth ?? 1;
    const desired = drag.origin + (drag.start - event.clientX) / width;
    const boundedPosition = bounded(desired, pages.length);
    const nextPosition = boundedPosition + (desired - boundedPosition) * 0.14;
    positionRef.current = nextPosition;
    setPosition(nextPosition);
    requestDraw();
  };

  const currentPosters = dark ? darkPosters : lightPosters;
  const welcome = Math.max(0, 1 - Math.abs(position));
  const nextLabel = active === pages.length - 1 ? copy.start : copy.next;
  const demoVisible = active === 0 || autoPlaying;
  const backVisible = active !== 0 && !autoPlaying;

  return (
    <div
      className="cindy-3d-onboarding"
      data-theme={dark ? 'dark' : 'light'}
      data-render={renderMode}
      style={{ '--welcome': welcome } as CSSProperties}
      aria-label={copy.navigationLabel}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onLostPointerCapture={finishDrag}
    >
      <div className="cindy-3d-window-drag" aria-hidden="true" style={WINDOW_DRAG_STYLE} />
      <header>
        <img
          id="wordmark"
          src={dark ? wordmarkLight : wordmarkDark}
          alt="CINDY."
          draggable={false}
        />
        <button
          id="theme"
          type="button"
          aria-label={dark ? copy.themeToLight : copy.themeToDark}
          aria-pressed={dark}
          onClick={toggleTheme}
        >
          <ThemeGlyph />
        </button>
        <button id="skip" type="button" onClick={onSkip}>
          {copy.skip}
        </button>
      </header>

      <section ref={stageRef} id="stage" aria-label={copy.navigationLabel}>
        <canvas ref={canvasRef} id="scene" aria-hidden="true" data-live-projection-preserve-frame="" />
        {currentPosters.map((poster, index) => (
          <div
            key={poster}
            className="still"
            aria-hidden="true"
            style={{
              backgroundImage: 'url("' + poster + '")',
              transform: 'translate3d(' + (index - position) * 100 + '%, 0, 0)',
            }}
          />
        ))}
      </section>

      <section className="caption" aria-live="polite" aria-atomic="true">
        {pages.map((page, index) => (
          <div
            key={page.title}
            aria-hidden={index !== active}
            style={{ transform: 'translate3d(' + (index - position) * 100 + '%, 0, 0)' }}
          >
            {index === active ? (
              <Dialog.Title asChild>
                <h1>{page.title}</h1>
              </Dialog.Title>
            ) : (
              <h1 aria-hidden="true">{page.title}</h1>
            )}
            <p>{page.description}</p>
          </div>
        ))}
      </section>

      <nav id="dots" aria-label={copy.pagesLabel}>
        {pages.map((page, index) => (
          <button
            key={page.title}
            type="button"
            aria-label={copy.pageLabel(index + 1, page.title)}
            aria-current={index === active ? 'step' : undefined}
            style={{ '--amount': Math.max(0, 1 - Math.abs(index - position)) } as CSSProperties}
            onClick={() => go(index)}
          />
        ))}
      </nav>

      <footer>
        <button
          id="next"
          type="button"
          onClick={() => (active === pages.length - 1 ? onComplete() : go(active + 1))}
        >
          <span>{nextLabel}</span>
          <NextGlyph />
        </button>
        <div className="secondary">
          {demoVisible ? (
            <button type="button" onClick={startAutoPlay}>
              {autoPlaying ? copy.stopDemo : copy.demo}
            </button>
          ) : null}
          {backVisible ? (
            <button type="button" onClick={() => go(active - 1)}>
              {copy.back}
            </button>
          ) : null}
        </div>
      </footer>
    </div>
  );
}
