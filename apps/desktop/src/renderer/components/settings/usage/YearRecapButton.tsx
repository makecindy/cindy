import { lazy, Suspense, useMemo, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Gift, Sparkles, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import type { UsageHistoryPayload } from '@/hooks/useUsageHistory';
import { getCachedProvidersSnapshot, hasProvidersSnapshotLoadFailed } from '@/lib/providersSnapshotStore';
import { USAGE_DEVICE_ALL, USAGE_DEVICE_LOCAL } from './UsageDeviceSelect';
import { buildYearRecaps, type YearRecap } from './yearRecap';
import { analyzeYear, currentConnections } from './recapStory';

const RecapStudio = lazy(() => import('./RecapStudio'));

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
  const [focused, setFocused] = useState(false);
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
          setFocused(false);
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
            onEscapeKeyDown={(e) => {
              if (focused) {
                e.preventDefault();
                setFocused(false);
              }
            }}
            className={
              focused
                ? 'modal-panel max-h-full w-full max-w-[1280px] overflow-auto p-4'
                : 'modal-panel max-h-full w-full max-w-[920px] overflow-auto p-4 sm:p-5'
            }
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
            <Suspense
              fallback={
                <div
                  className="h-64 animate-pulse motion-reduce:animate-none rounded-lg bg-[var(--surface-chip)]"
                  aria-busy="true"
                />
              }
            >
              <RecapStudio
                key={current.year}
                exporting={setBusy}
                focused={focused}
                setFocused={setFocused}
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
            </Suspense>
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
