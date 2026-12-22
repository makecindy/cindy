import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Pause,
  Play,
  RotateCcw,
  X,
  Download,
  Music,
  Maximize2,
  Minimize2,
  Monitor,
  Smartphone,
  Check,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { columns, rankTimes, startScrub, widePlotOffset } from './recapGestures';
import { Slider } from '@/components/ui/slider';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { RECAP_FPS, recapScenes, sceneDuration, type YearRecap, type RecapScene } from './yearRecap';
import { recapThemes, type RecapTheme } from './recapThemes';
import { MODEL_ROWS, cursorPosition, storyFrames, storyWords } from './recapStory';

import { RecapBreakdown } from './RecapBreakdown';
import { createRecapMovie } from './recapMovie';
import './recapStudio.css';

function clockTime(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}
function Cover({
  theme,
  data,
  selected,
  choose,
  disabled,
}: {
  theme: RecapTheme;
  data: YearRecap;
  selected: boolean;
  choose: () => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLCanvasElement>(null);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    const canvas = ref.current!;
    let live = true;
    const temp = document.createElement('canvas');
    void createRecapMovie(temp, data, true, theme, true)
      .then((movie) => {
        try {
          if (!live) return;
          movie.draw({ title: '', value: '', note: '' }, 0, 1950, '');
          const top =
            temp.width === 960
              ? theme === 'story'
                ? 545
                : 498
              : theme === 'prism'
                ? 30
                : theme === 'lanterns'
                  ? 184
                  : 106;
          canvas
            .getContext('2d')
            ?.drawImage(temp, 0, top, temp.width, (temp.width * 141) / 240, 0, 0, 240, 141);
        } finally {
          movie.dispose?.();
          temp.width = temp.height = 1;
        }
      })
      .catch(() => {
        if (live) setUnavailable(true);
      });
    return () => {
      live = false;
    };
  }, [theme, data]);
  if (unavailable) return null;
  return (
    <button data-settings-search-action="Choose a recap visual theme"
      type="button"
      title={t('usageHistory.recap.' + theme)}
      aria-pressed={selected}
      disabled={disabled}
      onClick={choose}
      className="relative min-w-0 rounded-lg text-center text-12 font-medium disabled:opacity-60"
    >
      <canvas
        ref={ref}
        width={240}
        height={141}
        aria-hidden="true"
        className={
          'block w-full rounded-lg ring-offset-2 ring-offset-[var(--surface-elevated)] ' +
          (selected ? 'ring-2 ring-[var(--text-primary)]' : 'hover:ring-1 hover:ring-[var(--border-default)]')
        }
      />
      <span className="mt-1.5 block truncate">{t('usageHistory.recap.' + theme)}</span>
      {selected && (
        <span className="absolute right-1 top-1 rounded-full bg-[var(--surface)] p-0.5 text-[var(--text-primary)]">
          <Check size={13} />
        </span>
      )}
    </button>
  );
}

export default function RecapStudio({
  data,
  source,
  exporting,
  focused,
  setFocused,
}: {
  data: YearRecap;
  source: string;
  exporting: (busy: boolean) => void;
  focused: boolean;
  setFocused: (value: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const reduced = useReducedMotion();
  const shown = useWindowShown();
  const canvas = useRef<HTMLCanvasElement>(null);
  const marker = useRef<HTMLSpanElement>(null);
  const coverRevision = useRef(0);
  const time = useRef(0);
  const clockLabel = useRef<HTMLSpanElement>(null);
  const progressStrip = useRef<HTMLSpanElement>(null);
  const [page, setPage] = useState(0);
  const [paused, setPaused] = useState(reduced);
  const [copied, setCopied] = useState<'ready' | 'pending' | 'done' | 'failed'>('ready');
  const [theme, setTheme] = useState<RecapTheme>(data.story ? 'story' : 'mountains');
  const baseScenes = useMemo(
    () =>
      recapScenes(data, i18n.language, {
        title: t('usageHistory.recap.title'),
        first: t('usageHistory.recap.first'),
        active: t('usageHistory.recap.active'),
        cache: t('usageHistory.recap.cache'),
        streak: t('usageHistory.recap.streak'),
        peak: t('usageHistory.recap.peak'),
      }),
    [data, i18n.language, t],
  );
  const scenes: RecapScene[] = useMemo(
    () => storyFrames(data, baseScenes, storyWords(t), i18n.language),
    [data, baseScenes, t, i18n.language],
  );
  const [narrow, setNarrow] = useState(true);
  const [positionIndex, setPositionIndex] = useState(0);
  const last = page === scenes.length - 1;
  const pageStart = scenes.slice(0, page).reduce((a, item) => a + sceneDuration(item), 0);
  const showTime = React.useCallback(
    (ms: number) => {
      const label = clockTime(pageStart + ms);
      if (clockLabel.current && clockLabel.current.textContent !== label)
        clockLabel.current.textContent = label;
      if (progressStrip.current)
        progressStrip.current.style.transform =
          'scaleX(' + Math.min(1, ms / sceneDuration(scenes[page])) + ')';
    },
    [pageStart, page, scenes],
  );
  const scene = scenes[page];
  const visits = scene.chapter?.visits;
  const series = scene.chapter?.kind === 'timeline' ? (visits ?? data.story) : undefined;
  const timeline = series?.timeline;
  const modelTimes = scene.chapter?.kind === 'models' ? data.story?.modelRoll.times : undefined;
  const roll = useMemo(() => rankTimes(theme, modelTimes), [theme, modelTimes]);
  const drag = useRef<{ id: number; move: NonNullable<ReturnType<typeof startScrub>> } | null>(null);
  useEffect(() => {
    drag.current = null;
    if (marker.current) marker.current.hidden = true;
  }, [theme, narrow, page, data]);
  useEffect(() => {
    coverRevision.current++;
    setCopied('ready');
  }, [data, theme, narrow]);
  const seekTimes = roll ?? series?.dayTimes;
  const index = Math.min(positionIndex, (seekTimes?.length ?? 1) - 1);
  const selectedPeriod = timeline?.[index];
  const first = index * columns(theme);
  const visibleModels = roll ? data.story?.models.slice(first, first + MODEL_ROWS) : undefined;
  const hint = visits
    ? t('usageHistory.recap.scrubDays')
    : seekTimes
      ? t('usageHistory.recap.scrub.' + (roll ? 'models' : theme))
      : undefined;
  const positionLabel = selectedPeriod
    ? [
        ...(visits
          ? [selectedPeriod.to, selectedPeriod.tokens.toLocaleString(i18n.language) + ' tokens']
          : selectedPeriod.from === selectedPeriod.to
            ? [selectedPeriod.to]
            : [selectedPeriod.from, selectedPeriod.to]),
        ...selectedPeriod.top.map(
          ({ model, rank, tokens }) =>
            rank +
            ' · ' +
            data.story!.models[model].name +
            ' ' +
            tokens.toLocaleString(i18n.language) +
            ' tokens',
        ),
      ].join(' · ')
    : (visibleModels
        ?.map(
          (m, i) =>
            first + i + 1 + ' · ' + m.name + ' · ' + m.tokens.toLocaleString(i18n.language) + ' tokens',
        )
        .join(' / ') ?? '');
  const spoken = [
    scene.title,
    scene.value,
    scene.note,
    ...(scene.letter ? [...scene.letter.lines, scene.letter.closing] : []),
    ...(scene.stats?.flat() ?? []),
  ];
  if (scene.exact && !spoken.includes(scene.exact)) spoken.push(scene.exact);

  const [music, setMusic] = useState(true);
  const [progress, setProgress] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const job = useRef<AbortController | null>(null);
  const busy = progress !== null;
  useEffect(
    () => () => {
      job.current?.abort();
      job.current = null;
    },
    [],
  );
  async function save() {
    if (job.current) return;
    const control = new AbortController();
    job.current = control;
    exporting(true);
    setPaused(true);
    setFailed(false);
    setProgress(0);
    try {
      const { encodeRecap, downloadRecap } = await import('./recapExport');
      const file = await encodeRecap({
        data,
        scenes,
        source,
        theme,
        portrait: narrow,
        music,
        signal: control.signal,
        progress: (n) => {
          if (job.current === control) setProgress(n);
        },
      });
      if (!control.signal.aborted) downloadRecap(file);
    } catch {
      if (!control.signal.aborted) setFailed(true);
    } finally {
      if (job.current === control) {
        setProgress(null);
        exporting(false);
        job.current = null;
      }
    }
  }
  const [preview, setPreview] = useState<{
    movie: Awaited<ReturnType<typeof createRecapMovie>>;
    data: YearRecap;
    narrow: boolean;
    theme: RecapTheme;
  } | null>(null);
  const movie =
    preview?.data === data && preview.theme === theme && preview.narrow === narrow ? preview.movie : null;
  const [ended, setEnded] = useState(false);

  useEffect(() => {
    if (reduced) setPaused(true);
  }, [reduced]);
  useEffect(() => {
    let active = true;

    setPreview(null);
    let release: (() => void) | undefined;
    void createRecapMovie(canvas.current!, data, narrow, theme)
      .then((next) => {
        if (!active) {
          next.dispose?.();
          return;
        }
        release = next.dispose;
        setPreview({ movie: next, theme, narrow, data });
      })
      .catch(() => {
        if (active) {
          setTheme('mountains');
          setPage(0);
        }
      });
    return () => {
      active = false;
      release?.();
    };
  }, [data, narrow, theme]);
  useLayoutEffect(() => {
    if (!movie || !shown) return;
    const draw = (ms: number) => {
      try {
        if (seekTimes) setPositionIndex(cursorPosition(seekTimes, ms));
        movie.draw(scene, page, ms, source);
      } catch {
        setTheme('mountains');
        setPage(0);
        setPaused(true);
      }
    };
    const pageAt = (ms: number) =>
      roll
        ? Math.floor(
            (ms / sceneDuration(scene)) * (Math.ceil(((roll.length - 1) * columns(theme)) / MODEL_ROWS) + 1),
          )
        : 0;
    const drawCurrent = () => {
      if (roll && reduced && !paused) {
        const pageIndex = pageAt(time.current);
        draw(roll[Math.min(roll.length - 1, (pageIndex * MODEL_ROWS) / columns(theme))]);
      } else if (seekTimes && (paused || reduced)) {
        const index = cursorPosition(seekTimes, time.current);
        draw(seekTimes[index]);
      } else draw(reduced || ended ? sceneDuration(scene) / 2 : time.current);
    };
    drawCurrent();
    showTime(ended ? sceneDuration(scene) : time.current);
    if (ended || paused) return;
    let frame = 0;
    let before = performance.now();
    let nextFrame = before;
    const update = (now: number) => {
      if (now >= nextFrame - 0.5) {
        nextFrame = Math.max(nextFrame + 1000 / RECAP_FPS, now);
        const delta = now - before;
        time.current += delta;
        before = now;
        showTime(time.current);
        if (time.current >= sceneDuration(scene)) {
          time.current = last ? 0 : Math.min(100, time.current - sceneDuration(scene));
          if (last) setEnded(true);
          else setPage(page + 1);
          return;
        }
        if (
          !reduced ||
          pageAt(time.current) !== pageAt(time.current - delta) ||
          (timeline &&
            seekTimes &&
            cursorPosition(seekTimes, time.current) !== cursorPosition(seekTimes, time.current - delta))
        )
          drawCurrent();
      }
      frame = requestAnimationFrame(update);
    };
    frame = requestAnimationFrame(update);
    return () => cancelAnimationFrame(frame);
  }, [
    scene,
    page,
    last,
    shown,
    paused,
    reduced,
    movie,
    source,
    ended,
    seekTimes,
    roll,
    timeline,
    theme,
    showTime,
  ]);

  function seek(to: number, play = false) {
    if (to < 0 || to >= scenes.length) return;
    const target = scenes[to].chapter?.kind;
    const modelStart = target === 'models' ? data.story?.modelRoll.times?.[0] : undefined;
    time.current = play || target === 'timeline' ? 0 : (modelStart ?? sceneDuration(scenes[to]) / 2);
    setEnded(false);
    if (to === page && movie) {
      showTime(time.current);
      if (seekTimes) setPositionIndex(cursorPosition(seekTimes, time.current));
      movie.draw(scene, page, time.current, source);
    }
    setPage(to);
    setPaused(!play);
  }

  function inspectPosition(i: number) {
    if (!seekTimes) return;
    const elapsed = seekTimes[i];
    time.current = elapsed;
    showTime(elapsed);
    setPaused(true);
    setPositionIndex(i);
    try {
      movie?.draw(scene, page, elapsed, source);
    } catch {
      setTheme('mountains');
    }
  }

  function point(event: React.PointerEvent<HTMLCanvasElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    return {
      x: ((event.clientX - bounds.left) * (narrow ? 400 : 800)) / bounds.width,
      y: ((event.clientY - bounds.top) * 500) / bounds.height - (narrow ? 0 : widePlotOffset),
    };
  }
  function indicate(event: React.PointerEvent<HTMLCanvasElement>) {
    const node = marker.current;
    if (!node || !node.parentElement) return;
    const rect = node.parentElement.getBoundingClientRect();
    const dx = event.clientX - rect.left,
      dy = event.clientY - rect.top;
    node.hidden = dx < 0 || dy < 0 || dx > rect.width || dy > rect.height;
    node.style.transform = 'translate3d(' + dx + 'px,' + dy + 'px,0)';
  }
  function begin(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!movie || busy || drag.current || event.button !== 0 || event.isPrimary === false) return;
    if (!seekTimes) {
      togglePlayback();
      return;
    }
    const anchor = point(event);
    const move = startScrub(theme, timeline, seekTimes.length, narrow ? 400 : 496, index, anchor, !!visits);
    if (!move) {
      togglePlayback();
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, move };
    indicate(event);
    inspectPosition(move(anchor));
  }
  function scrub(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!drag.current || drag.current.id !== event.pointerId || busy) return;
    indicate(event);
    const next = drag.current.move(point(event));
    if (seekTimes && time.current !== seekTimes[next]) inspectPosition(next);
  }
  function releaseDrag(event: React.PointerEvent<HTMLCanvasElement>) {
    if (drag.current?.id === event.pointerId) {
      drag.current = null;
      if (marker.current) marker.current.hidden = true;
    }
  }
  async function copyPoster() {
    if (!movie || copied === 'pending' || busy) return;
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
      setCopied('failed');
      return;
    }
    const image = document.createElement('canvas');
    const final = scenes[scenes.length - 1];
    const revision = ++coverRevision.current;
    setCopied('pending');
    try {
      const png = createRecapMovie(image, data, narrow, theme).then((poster) => {
        try {
          poster.draw(final, scenes.length - 1, sceneDuration(final) / 2, source);
          return new Promise<Blob>((resolve, reject) =>
            image.toBlob((blob) => (blob ? resolve(blob) : reject(new Error())), 'image/png'),
          );
        } finally {
          poster.dispose?.();
        }
      });
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      if (revision === coverRevision.current) setCopied('done');
    } catch {
      if (revision === coverRevision.current) setCopied('failed');
    }
  }
  function togglePlayback() {
    if (busy) return;
    if (ended) seek(0, true);
    else setPaused(!paused);
  }
  const toggle = ended
    ? t('usageHistory.recap.replay')
    : paused
      ? t('usageHistory.recap.play')
      : t('usageHistory.recap.pause');
  const Icon = ended ? RotateCcw : paused ? Play : Pause;
  function move(event: React.KeyboardEvent) {
    if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey) return;
    if (event.key === ' ' && event.target === event.currentTarget) {
      event.preventDefault();
      togglePlayback();
      return;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      seek(page + (event.key === 'ArrowLeft' ? -1 : 1));
    }
  }

  const totalMs = scenes.reduce((a, item) => a + sceneDuration(item), 0);
  const recapKey = 'usageHistory.recap.';
  const expandLabel = focused ? t('titleBar.restore') : t('titleBar.maximize');
  return (
    <div className="recap-studio" data-focused={focused || undefined}>
      <div className="recap-viewer" tabIndex={0} role="group" aria-label={scene.title} onKeyDown={move}>
        <div className="recap-stage" aria-busy={!movie}>
          <canvas
            ref={canvas}
            aria-hidden="true"
            onPointerDown={begin}
            onPointerMove={scrub}
            onPointerUp={releaseDrag}
            onLostPointerCapture={releaseDrag}
            onPointerCancel={releaseDrag}
            title={hint ?? scene.exact}
            className="recap-frame"
            style={{
              aspectRatio: narrow ? '4/5' : '8/5',
              touchAction: hint ? 'none' : undefined,
              cursor: busy ? undefined : hint ? 'grab' : 'pointer',
            }}
          />
          <span hidden ref={marker} aria-hidden="true" className="recap-locator" />
          <div className="sr-only" aria-live="polite" aria-atomic="true">
            {spoken.join(' · ')}
          </div>
        </div>
        <div className="flex h-9 items-center justify-between gap-2 pt-3 text-12">
          <div className="flex min-w-0 items-center gap-1">
            <span title={scene.title} className="min-w-0 truncate font-medium text-[var(--text-primary)]">
              {scene.title}
            </span>
            {data.story && ['models', 'timeline', 'engines'].includes(scene.chapter?.kind ?? '') && (
              <RecapBreakdown
                key={page}
                story={data.story}
                title={scene.title}
                engines={scene.chapter?.kind === 'engines'}
                first={first}
                period={selectedPeriod}
                pause={() => setPaused(true)}
                jump={
                  roll
                    ? (row) => inspectPosition(Math.min(roll.length - 1, Math.floor(row / columns(theme))))
                    : undefined
                }
              />
            )}
          </div>
          <span className="shrink-0 tabular-nums text-[var(--text-secondary)]">
            <span ref={clockLabel} />
            {' / ' + clockTime(totalMs)}
          </span>
        </div>
        <div className="recap-strips">
          {scenes.map((item, i) => {
            const label = i + 1 + ' · ' + item.title;
            const active = page === i;
            return (
              <div
                key={i}
                className="relative min-w-0"
                style={{
                  flexGrow:
                    active && seekTimes
                      ? Math.max(10, sceneDuration(item) / 1000)
                      : Math.max(2, sceneDuration(item) / 1000),
                  flexBasis: 0,
                }}
              >
                <button data-settings-search-action="Jump to the selected recap chapter"
                  type="button"
                  aria-label={label}
                  title={label}
                  aria-current={active ? 'step' : undefined}
                  tabIndex={active && seekTimes ? -1 : 0}
                  onClick={() => seek(i)}
                  className={active && seekTimes ? 'sr-only' : 'recap-chapter'}
                >
                  <span>
                    <span
                      ref={active ? progressStrip : undefined}
                      style={{ transform: i < page ? 'none' : 'scaleX(0)' }}
                    />
                  </span>
                </button>
                {active && seekTimes && (
                  <div onKeyDown={(e) => e.stopPropagation()} className="recap-scrubber">
                    <Slider data-settings-search-action="Seek the recap playback position"
                      aria-label={scene.title}
                      aria-valuetext={positionLabel}
                      min={0}
                      max={seekTimes.length - 1}
                      step={1}
                      value={[index]}
                      onValueChange={([i]) => inspectPosition(i)}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div className="flex items-center justify-between gap-1">
          <div className="recap-buttons flex flex-1 items-center gap-1">
            <Button data-settings-search-action="Go to the previous recap chapter"
              tone="quiet"
              className="size-8 p-0"
              aria-label={t(recapKey + 'prev')}
              title={t(recapKey + 'prev')}
              disabled={!page}
              onClick={() => seek(page - 1)}
            >
              <ChevronLeft size={17} />
            </Button>
            <Button data-settings-search-action="Play or pause the year recap"
              autoFocus
              variant="cta"
              className="size-9 p-0"
              aria-label={toggle}
              title={toggle}
              disabled={busy || !movie}
              onClick={togglePlayback}
            >
              <Icon size={15} />
            </Button>
            <Button data-settings-search-action="Go to the next recap chapter"
              tone="quiet"
              className="size-8 p-0"
              aria-label={t(recapKey + 'next')}
              title={t(recapKey + 'next')}
              disabled={last}
              onClick={() => seek(page + 1)}
            >
              <ChevronRight size={17} />
            </Button>
          </div>
          <span className="recap-feedback min-w-0 text-center text-12 leading-snug text-[var(--text-secondary)]">
            {hint || (narrow ? '960 × 1200' : '1280 × 800') + ' · ' + RECAP_FPS + ' FPS'}
          </span>
          <div className="recap-focus flex flex-1 items-center justify-end gap-1">
            {seekTimes && (
              <span className="hidden text-12 tabular-nums text-[var(--text-secondary)] sm:inline">
                {selectedPeriod
                  ? selectedPeriod.to.slice(5).replace('-', '.')
                  : '#' + (first + 1) + '–' + (first + (visibleModels?.length ?? 0))}
              </span>
            )}
            <Button data-settings-search-action="Expand or collapse the recap player"
              className="size-8 p-0"
              tone="quiet"
              aria-label={expandLabel}
              title={expandLabel}
              aria-pressed={focused}
              onClick={() => setFocused(!focused)}
            >
              {focused ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            </Button>
          </div>
        </div>
      </div>
      <div className="recap-side">
        <div className="recap-gallery">
          {recapThemes
            .filter((item) => item !== 'story' || data.story)
            .map((item) => (
              <Cover
                key={item}
                theme={item}
                data={data}
                selected={theme === item}
                disabled={busy}
                choose={() => {
                  if (item !== theme) {
                    setTheme(item);
                    setFailed(false);
                    setCopied('ready');
                  }
                }}
              />
            ))}
        </div>
        <div className="recap-tools">
          <div className="flex items-center gap-1.5">
            {[true, false].map((portrait) => {
              const Label = portrait ? Smartphone : Monitor;
              return (
                <Button data-settings-search-action="Switch the recap between portrait and landscape"
                  key={String(portrait)}
                  className="min-w-0 flex-1 px-2"
                  size="md"
                  aria-pressed={portrait === narrow}
                  disabled={busy}
                  tone={portrait === narrow ? 'default' : 'quiet'}
                  onClick={() => {
                    setNarrow(portrait);
                    setCopied('ready');
                  }}
                >
                  <Label size={15} />
                  <span className="truncate">{t(recapKey + (portrait ? 'portrait' : 'landscape'))}</span>
                </Button>
              );
            })}
          </div>
          <Button data-settings-search-action="Turn recap background music on or off"
            className="recap-music w-full min-w-0 justify-start px-2.5"
            title={t(recapKey + 'music')}
            aria-label={t(recapKey + 'music')}
            aria-pressed={music}
            disabled={busy}
            tone="quiet"
            onClick={() => setMusic(!music)}
          >
            <Music size={15} />
            <span className="recap-audio-label min-w-0 flex-1 truncate text-left">
              {t(recapKey + 'music')}
            </span>
            <span className="recap-audio-check">{music && <Check size={12} />}</span>
          </Button>
          <div className="recap-exports flex items-center gap-2 pt-1">
            <Button data-settings-search-action="Copy the recap poster image"
              className="min-w-0 flex-1 px-2"
              size="lg"
              disabled={busy || !movie}
              onClick={() => void copyPoster()}
              loading={copied === 'pending'}
              title={copied === 'done' ? t('chat.shareImage.copied') : t(recapKey + 'poster')}
              aria-label={copied === 'done' ? t('chat.shareImage.copied') : t(recapKey + 'poster')}
            >
              {copied === 'done' ? <Check size={16} /> : <Copy size={16} />}
              <span aria-live="polite">
                {copied === 'done'
                  ? t('chat.shareImage.copied')
                  : last
                    ? t('chat.shareImage.copy')
                    : t(recapKey + 'poster')}
              </span>
            </Button>
            {busy ? (
              <Button data-settings-search-action="Cancel the recap video export" className="min-w-0 flex-1 px-3" size="lg" onClick={() => job.current?.abort()}>
                <X size={14} />
                <span className="tabular-nums">
                  {t(recapKey + 'cancel')} {progress}%
                </span>
              </Button>
            ) : (
              <Button data-settings-search-action="Save the recap video file"
                className="min-w-0 flex-1 px-3"
                variant="cta"
                size="lg"
                disabled={!movie}
                onClick={() => void save()}
              >
                <Download size={15} />
                <span>{t(recapKey + 'save')}</span>
              </Button>
            )}
          </div>
          {busy && (
            <progress
              className="mt-2 block h-1 w-full"
              max={100}
              value={progress}
              aria-label={t(recapKey + 'save')}
            />
          )}
          {failed && (
            <p role="alert" className="text-13 text-[var(--text-danger)]">
              {t(recapKey + 'exportFailed')}
            </p>
          )}
          {copied === 'failed' && (
            <p role="alert" className="text-13 text-[var(--text-danger)]">
              {t(recapKey + 'copyFailed')}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
