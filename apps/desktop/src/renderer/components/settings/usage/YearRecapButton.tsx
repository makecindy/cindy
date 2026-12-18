import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronLeft, ChevronRight, Copy, Pause, Play, RotateCcw, Sparkles, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { useWindowShown } from '@/hooks/useWindowVisible';
import type { UsageHistoryPayload } from '@/hooks/useUsageHistory';
import { buildYearRecaps, recapScenes, RECAP_PAGE_MS, type YearRecap } from './yearRecap';
import { createRecapMovie } from './recapMovie';

function Player({ data, source }: { data: YearRecap; source: string }) {
  const { t, i18n } = useTranslation();
  const reduced = useReducedMotion();
  const shown = useWindowShown();
  const canvas = useRef<HTMLCanvasElement>(null);
  const time = useRef(0);
  const [page, setPage] = useState(0);
  const [paused, setPaused] = useState(reduced);
  const [copied, setCopied] = useState<'ready' | 'pending' | 'done' | 'failed'>('ready');
  const scenes = useMemo(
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
  const last = page === scenes.length - 1;
  const scene = scenes[page];
  const spoken = [scene.title, scene.value, scene.note, ...(scene.stats?.flat() ?? [])];
  if (scene.exact && !spoken.includes(scene.exact)) spoken.push(scene.exact);
  const [narrow, setNarrow] = useState(() => window.innerWidth < 560 && window.innerHeight > 515);
  const [movie, setMovie] = useState<Awaited<ReturnType<typeof createRecapMovie>> | null>(null);
  const [ended, setEnded] = useState(false);

  useEffect(() => {
    const resize = () => setNarrow(window.innerWidth < 560 && window.innerHeight > 515);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  useEffect(() => {
    if (reduced) setPaused(true);
  }, [reduced]);
  useEffect(() => {
    let active = true;

    setMovie(null);
    void createRecapMovie(canvas.current!, data, narrow).then((next) => {
      if (active) setMovie(next);
    });
    return () => {
      active = false;
    };
  }, [data, narrow]);
  useEffect(() => {
    if (!movie || !shown) return;
    const draw = (ms: number) => movie.draw(scene, page, ms, source);
    draw(reduced || ended ? RECAP_PAGE_MS / 2 : time.current);
    if (ended || paused) return;
    let frame = 0;
    let before = performance.now();
    const update = (now: number) => {
      if (now - before >= 1000 / 30) {
        time.current += now - before;
        before = now;
        if (time.current >= RECAP_PAGE_MS) {
          time.current = 0;
          if (last) setEnded(true);
          else setPage(page + 1);
          return;
        }
        if (!reduced) draw(time.current);
      }
      frame = requestAnimationFrame(update);
    };
    frame = requestAnimationFrame(update);
    return () => cancelAnimationFrame(frame);
  }, [scene, page, last, shown, paused, reduced, movie, source, ended]);

  function seek(to: number, play = false) {
    if (to < 0 || to >= scenes.length) return;
    time.current = play ? 0 : RECAP_PAGE_MS / 2;
    setEnded(false);
    setCopied('ready');
    setPage(to);
    setPaused(!play);
  }

  async function copyPoster() {
    const image = canvas.current;
    if (!image || !movie || copied === 'pending') return;
    movie.draw(scene, page, RECAP_PAGE_MS / 2, source);
    setEnded(true);
    setCopied('pending');
    try {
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
    <div onKeyDown={move}>
      <canvas
        title={scene.exact}
        ref={canvas}
        aria-hidden="true"
        className="mx-auto block max-h-[calc(100vh-214px)] w-full rounded-xl object-contain"
        style={{ aspectRatio: narrow ? '4/5' : '8/5' }}
      />
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {spoken.join(' · ')}
      </div>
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
  scope,
  partial,
  deviceKind,
}: {
  history: UsageHistoryPayload;
  scope: string;
  deviceKind: 'self' | 'all' | 'remote';
  partial: boolean;
}) {
  const { t } = useTranslation();
  const years = useMemo(() => buildYearRecaps(history), [history]);
  const [snapshot, setSnapshot] = useState<{ years: YearRecap[]; partial: boolean } | null>(null);
  const [index, setIndex] = useState(0);
  const current = snapshot?.years[index] ?? years[0];
  if (!current) return null;
  return (
    <Dialog.Root
      open={!!snapshot}
      onOpenChange={(open) => {
        setSnapshot(open ? { years, partial } : null);
        setIndex(0);
      }}
    >
      <Dialog.Trigger asChild>
        <Button data-settings-search-action="Play a year in review for the selected devices" size="md">
          <Sparkles size={15} />
          {t('usageHistory.recap.watch', { year: years[0]?.year ?? current.year })}
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal grid place-items-center p-3">
          <Dialog.Content className="modal-panel max-h-full w-full max-w-[820px] overflow-auto p-4">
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
                  width="xs"
                  size="compact"
                  value={String(index)}
                  options={snapshot.years.map((v, i) => ({ label: String(v.year), value: String(i) }))}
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
