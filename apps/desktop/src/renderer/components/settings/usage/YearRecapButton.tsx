import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Pause,
  Play,
  RotateCcw,
  Sparkles,
  X,
  Gift,
  Download,
  Music,
  Monitor,
  Smartphone,
  Check,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { columns, rankTimes, startScrub } from './recapGestures';
import { Slider } from '@/components/ui/slider';
import { Select } from '@/components/ui/select';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { useWindowShown } from '@/hooks/useWindowVisible';
import type { UsageHistoryPayload } from '@/hooks/useUsageHistory';
import { USAGE_DEVICE_ALL, USAGE_DEVICE_LOCAL } from './UsageDeviceSelect';
import {
  RECAP_FPS,
  buildYearRecaps,
  recapScenes,
  sceneDuration,
  type YearRecap,
  type RecapScene,
} from './yearRecap';
import { recapThemes, type RecapTheme } from './recapThemes';
import { getCachedProvidersSnapshot, hasProvidersSnapshotLoadFailed } from '@/lib/providersSnapshotStore';
import {
  MODEL_ROWS,
  analyzeYear,
  currentConnections,
  cursorPosition,
  storyFrames,
  storyWords,
} from './recapStory';
import { createRecapMovie } from './recapMovie';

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
          const top = temp.width === 960 ? 498 : theme === 'prism' ? 30 : theme === 'lanterns' ? 184 : 106;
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
    <button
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
          'block w-full rounded-lg ring-offset-2 ring-offset-[var(--surface)] ' +
          (selected ? 'ring-2 ring-[var(--text-primary)]' : 'opacity-80 hover:opacity-100')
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

function Player({
  data,
  source,
  exporting,
}: {
  data: YearRecap;
  source: string;
  exporting: (busy: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const reduced = useReducedMotion();
  const shown = useWindowShown();
  const canvas = useRef<HTMLCanvasElement>(null);
  const time = useRef(0);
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
  const scene = scenes[page];
  const timeline = scene.chapter?.kind === 'timeline' ? data.story?.timeline : undefined;
  const modelTimes = scene.chapter?.kind === 'models' ? data.story?.modelRoll.times : undefined;
  const roll = useMemo(() => rankTimes(theme, modelTimes), [theme, modelTimes]);
  const drag = useRef<{ id: number; move: NonNullable<ReturnType<typeof startScrub>> } | null>(null);
  useEffect(() => {
    drag.current = null;
  }, [theme, narrow, page, data]);
  const seekTimes = roll ?? (timeline && data.story?.dayTimes);
  const index = Math.min(positionIndex, (seekTimes?.length ?? 1) - 1);
  const selectedPeriod = timeline?.[index];
  const first = index * columns(theme);
  const visibleModels = roll ? data.story?.models.slice(first, first + MODEL_ROWS) : undefined;
  const hint = seekTimes ? t('usageHistory.recap.scrub.' + (roll ? 'models' : theme)) : undefined;
  const positionLabel = selectedPeriod
    ? [
        selectedPeriod.from,
        selectedPeriod.to,
        ...selectedPeriod.top.map(
          ({ model, rank }) =>
            rank +
            ' · ' +
            data.story!.models[model].name +
            ' ' +
            (selectedPeriod.shares[model] * 100).toFixed(1) +
            '%',
        ),
      ].join(' · ')
    : (visibleModels
        ?.map(
          (m, i) =>
            first + i + 1 + ' · ' + m.name + ' · ' + m.tokens.toLocaleString(i18n.language) + ' tokens',
        )
        .join(' / ') ?? '');
  const spoken = [scene.title, scene.value, scene.note, ...(scene.stats?.flat() ?? [])];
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
  const [movie, setMovie] = useState<Awaited<ReturnType<typeof createRecapMovie>> | null>(null);
  const [ended, setEnded] = useState(false);

  useEffect(() => {
    if (reduced) setPaused(true);
  }, [reduced]);
  useEffect(() => {
    let active = true;

    setMovie(null);
    let release: (() => void) | undefined;
    void createRecapMovie(canvas.current!, data, narrow, theme)
      .then((next) => {
        if (!active) {
          next.dispose?.();
          return;
        }
        release = next.dispose;
        setMovie(next);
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
  useEffect(() => {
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
        if (time.current >= sceneDuration(scene)) {
          time.current = 0;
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
  }, [scene, page, last, shown, paused, reduced, movie, source, ended, seekTimes, roll, timeline, theme]);

  function seek(to: number, play = false) {
    if (to < 0 || to >= scenes.length) return;
    const target = scenes[to].chapter?.kind;
    const modelStart = target === 'models' ? data.story?.modelRoll.times?.[0] : undefined;
    time.current = play || target === 'timeline' ? 0 : (modelStart ?? sceneDuration(scenes[to]) / 2);
    setEnded(false);
    setCopied('ready');
    setPage(to);
    setPaused(!play);
  }

  function inspectPosition(i: number) {
    if (!seekTimes) return;
    const elapsed = seekTimes[i];
    setCopied('ready');
    time.current = elapsed;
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
      y: ((event.clientY - bounds.top) * 500) / bounds.height,
    };
  }
  function begin(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!seekTimes || !movie || busy || drag.current || event.button !== 0) return;
    const anchor = point(event);
    const move = startScrub(theme, timeline, seekTimes.length, narrow ? 400 : 496, index, anchor);
    if (!move) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, move };
    inspectPosition(move(anchor));
  }
  function scrub(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!drag.current || drag.current.id !== event.pointerId || busy) return;
    const next = drag.current.move(point(event));
    if (seekTimes && time.current !== seekTimes[next]) inspectPosition(next);
  }
  function releaseDrag(event: React.PointerEvent<HTMLCanvasElement>) {
    if (drag.current?.id === event.pointerId) drag.current = null;
  }
  async function copyPoster() {
    const image = canvas.current;
    if (!image || !movie || copied === 'pending') return;
    setEnded(true);
    setCopied('pending');
    try {
      movie.draw(scene, page, sceneDuration(scene) / 2, source);
      const png = new Promise<Blob>((resolve, reject) =>
        image.toBlob((blob) => (blob ? resolve(blob) : reject(new Error())), 'image/png'),
      );
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      setCopied('done');
    } catch {
      setCopied('failed');
    }
  }

  const toggle = last
    ? t('usageHistory.recap.replay')
    : paused
      ? t('usageHistory.recap.play')
      : t('usageHistory.recap.pause');
  const Icon = last ? RotateCcw : paused ? Play : Pause;
  function move(event: React.KeyboardEvent) {
    if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      seek(page + (event.key === 'ArrowLeft' ? -1 : 1));
    }
  }

  return (
    <div>
      <div className="mx-auto grid max-w-[644px] grid-cols-4 gap-2.5 px-1 pb-3 sm:grid-cols-[repeat(auto-fit,minmax(69px,1fr))]">
        {recapThemes
          .filter((item) => item !== 'story' || data.story)
          .map((item) => (
            <Cover
              key={item}
              theme={item}
              data={data}
              selected={item === theme}
              disabled={busy}
              choose={() => {
                if (theme !== item) {
                  setTheme(item);
                  setFailed(false);
                  setCopied('ready');
                }
              }}
            />
          ))}
      </div>
      <div onKeyDown={move} className={narrow ? 'mx-auto max-w-[492px]' : undefined}>
        <canvas
          onPointerDown={begin}
          onPointerMove={scrub}
          onPointerUp={releaseDrag}
          onLostPointerCapture={releaseDrag}
          onPointerCancel={releaseDrag}
          title={hint ?? scene.exact}
          ref={canvas}
          aria-hidden="true"
          className="mx-auto block max-h-[max(180px,calc(100vh-460px))] sm:max-h-[max(180px,calc(100vh-388px))] w-auto max-w-full rounded-xl object-contain"
          style={{
            aspectRatio: narrow ? '4/5' : '8/5',
            touchAction: hint ? 'none' : undefined,
            cursor: hint ? 'grab' : undefined,
          }}
        />
        <div className="sr-only" aria-live="polite" aria-atomic="true">
          {spoken.join(' · ')}
        </div>
        {hint && <div className="pt-1 text-center text-12 text-[var(--text-secondary)]">{hint}</div>}
        {seekTimes && (
          <div
            className="mx-auto flex max-w-[420px] items-center gap-3 pt-2 text-12 text-[var(--text-secondary)]"
            onKeyDown={(e) => e.stopPropagation()}
          >
            <span>{timeline ? timeline[0].from.slice(5) : '#' + (first + 1)}</span>
            <Slider
              aria-label={scene.title}
              aria-valuetext={positionLabel}
              className="flex-1"
              min={0}
              max={seekTimes.length - 1}
              step={1}
              value={[index]}
              onValueChange={([i]) => inspectPosition(i)}
            />
            <span>
              {timeline
                ? timeline[timeline.length - 1].to.slice(5)
                : '#' + (first + (visibleModels?.length ?? 0))}
            </span>
          </div>
        )}
        <div className="flex gap-1">
          {scenes.map((item, index) => (
            <button
              type="button"
              key={index}
              className="flex h-7 flex-1 items-center"
              aria-label={index + 1 + ' · ' + item.title}
              aria-current={index === page ? 'step' : undefined}
              onClick={() => seek(index)}
            >
              <span
                className={
                  index <= page
                    ? 'h-1 w-full rounded-full bg-[var(--text-primary)]'
                    : 'h-1 w-full rounded-full bg-[var(--border-default)]'
                }
              />
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button
            tone="quiet"
            aria-label={t('usageHistory.recap.prev')}
            disabled={!page}
            onClick={() => seek(page - 1)}
          >
            <ChevronLeft size={17} />
          </Button>
          <Button
            autoFocus
            aria-label={toggle}
            title={toggle}
            onClick={() => (last ? seek(0, true) : setPaused(!paused))}
          >
            <Icon size={15} />
          </Button>
          <Button
            tone="quiet"
            aria-label={t('usageHistory.recap.next')}
            disabled={last}
            onClick={() => seek(page + 1)}
          >
            <ChevronRight size={17} />
          </Button>
          {last && (
            <Button
              variant="cta"
              disabled={!movie}
              onClick={() => void copyPoster()}
              loading={copied === 'pending'}
            >
              <Copy size={14} />
              <span aria-live="polite">
                {copied === 'done' ? t('chat.shareImage.copied') : t('chat.shareImage.copy')}
              </span>
            </Button>
          )}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-center gap-2 border-t border-[var(--border-default)] pt-3">
        <Button
          size="sm"
          aria-pressed={narrow}
          disabled={busy}
          tone={narrow ? 'default' : 'quiet'}
          onClick={() => {
            setNarrow(true);
            setCopied('ready');
          }}
        >
          <Smartphone size={14} />
          {t('usageHistory.recap.portrait')}
        </Button>
        <Button
          size="sm"
          aria-pressed={!narrow}
          disabled={busy}
          tone={!narrow ? 'default' : 'quiet'}
          onClick={() => {
            setNarrow(false);
            setCopied('ready');
          }}
        >
          <Monitor size={14} />
          {t('usageHistory.recap.landscape')}
        </Button>
        <Button
          size="sm"
          aria-pressed={music}
          disabled={busy}
          tone={music ? 'default' : 'quiet'}
          onClick={() => setMusic(!music)}
        >
          <Music size={14} />
          {t('usageHistory.recap.music')}
          {music && <Check size={12} />}
        </Button>
        {busy ? (
          <Button onClick={() => job.current?.abort()}>
            <X size={13} />
            {t('usageHistory.recap.cancel')} {progress}%
          </Button>
        ) : (
          <Button variant="cta" disabled={!movie} onClick={() => void save()}>
            <Download size={15} />
            {t('usageHistory.recap.save')}
          </Button>
        )}
      </div>
      {busy && (
        <progress
          className="mt-2 block h-1 w-full"
          max={100}
          value={progress}
          aria-label={t('usageHistory.recap.save')}
        />
      )}
      {failed && (
        <p role="alert" className="mt-2 text-center text-13 text-[var(--text-danger)]">
          {t('usageHistory.recap.exportFailed')}
        </p>
      )}
      {copied === 'failed' && (
        <p role="alert" className="text-13 text-[var(--text-danger)]">
          {t('usageHistory.recap.copyFailed')}
        </p>
      )}
    </div>
  );
}

export function YearRecapButton({
  history,
  device,
  devices = history.devices,
  refreshing,
  gift,
}: {
  history: UsageHistoryPayload;
  device: string;
  devices?: UsageHistoryPayload['devices'];
  refreshing: boolean;
  gift?: { year: number; remember: () => void; hide: () => void };
}) {
  const { t } = useTranslation();
  const years = useMemo(() => buildYearRecaps(history), [history]);
  const [snapshot, setSnapshot] = useState<{ years: YearRecap[]; partial: boolean } | null>(null);
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const initialIndex = gift ? years.findIndex((item) => item.year === gift.year) : 0;
  const current = snapshot?.years[index] ?? years[initialIndex];
  const syncing = refreshing || !!history.devicesSyncing;
  if (!current || (gift && !snapshot && syncing)) return null;
  const deviceKind = device === USAGE_DEVICE_ALL ? 'all' : device === USAGE_DEVICE_LOCAL ? 'self' : 'remote';
  const selected = devices?.find((item) => (deviceKind === 'self' ? item.isSelf : item.deviceId === device));
  const scope =
    deviceKind === 'remote'
      ? (selected?.name ?? t('usageHistory.device.label'))
      : t('usageHistory.device.' + deviceKind);
  const partial =
    !!history.stale ||
    syncing ||
    (deviceKind === 'all'
      ? !!devices?.some((item) => item.status !== 'ok')
      : !!selected && selected.status !== 'ok');
  return (
    <Dialog.Root
      open={!!snapshot}
      onOpenChange={(open) => {
        if (open) {
          const connections =
            deviceKind === 'remote' || hasProvidersSnapshotLoadFailed()
              ? undefined
              : currentConnections(getCachedProvidersSnapshot());
          setSnapshot({
            years: years.map((data) => {
              const story = analyzeYear(data, history, connections);
              if (story && deviceKind !== 'all') story.computers = 1;
              return { ...data, story };
            }),
            partial,
          });
        } else setSnapshot(null);
        setIndex(open ? initialIndex : 0);
        if (open) gift?.remember();
        else {
          setBusy(false);
          gift?.hide();
        }
      }}
    >
      {gift ? (
        <div className="mt-3 flex max-w-full items-center gap-1 self-center rounded-xl border border-[var(--border-default)] bg-[var(--surface-chip)] p-1">
          <Dialog.Trigger asChild>
            <Button tone="quiet" size="md">
              <Gift size={16} />
              <span className="truncate">{t('usageHistory.recap.invite', { year: gift.year })}</span>
            </Button>
          </Dialog.Trigger>
          <Button
            size="sm"
            tone="quiet"
            aria-label={t('titleBar.close')}
            onClick={() => {
              gift.remember();
              gift.hide();
            }}
          >
            <X size={14} />
          </Button>
        </div>
      ) : (
        <Dialog.Trigger asChild>
          <Button data-settings-search-action="Play a year in review for the selected devices" size="md">
            <Sparkles size={15} />
            {t('usageHistory.recap.watch', { year: years[0]?.year ?? current.year })}
          </Button>
        </Dialog.Trigger>
      )}
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal grid place-items-center p-3">
          <Dialog.Content
            onPointerDownOutside={(e) => {
              if (busy) e.preventDefault();
            }}
            className="modal-panel max-h-full w-full max-w-[736px] overflow-auto p-4"
          >
            <div className="mb-3 flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <Dialog.Title className="text-16 font-medium text-[var(--text-primary)]">
                  {t('usageHistory.recap.watch', { year: current.year })}
                </Dialog.Title>
                <Dialog.Description className="text-12 text-[var(--text-secondary)]">
                  <span className="block truncate">{scope}</span>
                  {snapshot?.partial && t('usageHistory.device.partial')}
                </Dialog.Description>
              </div>
              {snapshot && snapshot.years.length > 1 && (
                <Select
                  label={t('usageHistory.recap.year')}
                  disabled={busy}
                  width="xs"
                  size="compact"
                  value={String(index)}
                  options={snapshot.years.map((v, i) => ({
                    label: String(v.year),
                    value: String(i),
                  }))}
                  onValueChange={(value) => setIndex(Number(value))}
                />
              )}
              <Dialog.Close asChild>
                <Button tone="quiet" aria-label={t('titleBar.close')}>
                  <X size={16} />
                </Button>
              </Dialog.Close>
            </div>
            <Player
              key={current.year}
              exporting={setBusy}
              data={current}
              source={[
                deviceKind === 'remote'
                  ? t('usageHistory.recap.remote')
                  : t('usageHistory.device.' + deviceKind),
                current.first.replaceAll('-', '.') + ' – ' + current.through.slice(5).replace('-', '.'),
                t('usageHistory.recap.includesCache'),
                snapshot?.partial ? t('usageHistory.recap.partial') : '',
              ]
                .filter(Boolean)
                .join('   /   ')}
            />
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
