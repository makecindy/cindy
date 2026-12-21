import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Play, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { RecapCat } from '@/assets/RecapCat';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Select } from '@/components/ui/select';
import type { UsageHistoryPayload } from '@/hooks/useUsageHistory';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { readDesktopRecapConnections } from './recapConnections';
import { USAGE_DEVICE_ALL, USAGE_DEVICE_LOCAL } from './UsageDeviceSelect';
import { buildYearRecaps, type YearRecap } from './yearRecap';
import { canInviteToRecap, recapSeason } from '@cindy/maker-shared/recap-invitation';
import { prepareYearRecap } from './recapStory';

const RecapStudio = lazy(() => import('./RecapStudio'));

export function YearRecapButton({
  history,
  device,
  devices = history.devices,
  refreshing,
  loadHistory,
  gift,
}: {
  history: UsageHistoryPayload;
  device: string;
  devices?: UsageHistoryPayload['devices'];
  refreshing: boolean;
  loadHistory?: (crossDevice: boolean) => Promise<UsageHistoryPayload>;
  gift?: { year: number; remember: () => void; hide: () => void };
}) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const years = useMemo(() => buildYearRecaps(history), [history]);
  const [snapshot, setSnapshot] = useState<{
    years: YearRecap[];
    partial: boolean;
    connectionsPartial?: boolean;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const opening = useRef(0);
  useEffect(() => {
    setSnapshot(null);
    return () => {
      opening.current++;
    };
  }, [device]);
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [focused, setFocused] = useState(false);
  const season = gift?.year ?? recapSeason(new Date(history.todayKey + 'T12:00:00'));
  const seasonIndex = years.findIndex((item) => item.year === season);
  const initialIndex = gift ? seasonIndex : Math.max(0, seasonIndex);
  const current = snapshot?.years[index] ?? years[initialIndex];
  const syncing = refreshing || !!history.devicesSyncing;
  if (!current) return null;
  if (gift && !snapshot && (syncing || !canInviteToRecap(current.days.length))) return null;
  const deviceKind =
    device === USAGE_DEVICE_ALL ? 'all' : device === USAGE_DEVICE_LOCAL ? 'self' : 'remote';
  const selected = devices?.find((item) =>
    deviceKind === 'self' ? item.isSelf : item.deviceId === device,
  );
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
  const entry = years[initialIndex] ?? current;
  const incomplete = snapshot?.partial || snapshot?.connectionsPartial || current.desk?.partial;
  const placeholder = (
    <div
      className="h-64 animate-pulse motion-reduce:animate-none rounded-lg bg-[var(--surface-chip)]"
      aria-busy="true"
    />
  );
  const caption = !gift
    ? null
    : partial
      ? t('usageHistory.recap.title')
      : t('usageHistory.recap.daysTogether', { days: entry.days.length });
  return (
    <Dialog.Root
      open={!!snapshot}
      onOpenChange={async (open) => {
        const attempt = ++opening.current;
        const owner = getDataOwnerGeneration();
        const live = () => attempt === opening.current && isDataOwnerGenerationCurrent(owner);
        const crossDevice = deviceKind === 'remote' ||
          (deviceKind === 'all' && devices?.some((item) => !item.isSelf));
        if (open && crossDevice) {
          const accepted = await confirm({
            title: t('usageHistory.recap.watch', { year: entry.year }),
            description: t('usageHistory.recapConsent.description', { source: scope }),
            confirmText: t('usageHistory.recapConsent.agree'),
          });
          if (!accepted || !live()) return;
        }
        let selectedYears = years;
        let selectedIndex = initialIndex;
        let selectedHistory = history;
        if (open && loadHistory) {
          const loaded = await loadHistory(!!crossDevice).catch(() => null);
          if (!loaded || !live()) return;
          selectedHistory = loaded;
          selectedYears = buildYearRecaps(loaded);
          selectedIndex = selectedYears.findIndex(({ year }) => year === entry.year);
          if (selectedIndex < 0) return;
        }
        setLoading(open);
        if (open) {
          setSnapshot({ years: selectedYears, partial });
          const activeDevices = selectedHistory.devices ?? devices;
          const activeScope = loadHistory && !crossDevice ? USAGE_DEVICE_LOCAL : device;
          void readDesktopRecapConnections(activeScope, activeDevices, live).then(
            ({ counts, partial: missing }) => {
              if (attempt !== opening.current) return;
              if (!isDataOwnerGenerationCurrent(owner)) {
                setSnapshot(null);
                setIndex(0);
                setLoading(false);
                return;
              }
              setSnapshot({
                years: selectedYears.map((data) =>
                  prepareYearRecap(data, selectedHistory, counts, deviceKind !== 'all'),
                ),
                partial,
                connectionsPartial: missing,
              });
              setLoading(false);
            },
          );
        } else setSnapshot(null);
        setIndex(open ? selectedIndex : 0);
        if (open) gift?.remember();
        else {
          setBusy(false);
          setFocused(false);
          gift?.hide();
        }
      }}
    >
      <div
        className={`flex max-w-full items-center rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] ${gift ? 'mt-3 self-center pr-1' : ''}`}
      >
        <Dialog.Trigger asChild>
          <Button
            tone="quiet"
            data-settings-search-action="Play a year in review for the selected devices"
            className="group h-auto min-w-0 shrink gap-2 whitespace-normal rounded-xl pl-1 pr-3 text-left text-[var(--text-primary)]"
          >
            <RecapCat compact={!gift} />
            <span
              className={`min-w-0 text-balance py-2 [overflow-wrap:anywhere] ${gift ? 'pr-4 max-sm:pr-1' : 'pr-1'}`}
            >
              <span className={gift ? 'block text-15 font-semibold' : 'block text-13 font-medium'}>
                {gift
                  ? t('usageHistory.recap.invite', { year: entry.year })
                  : t('usageHistory.recap.watch', { year: entry.year })}
              </span>
              {caption && (
                <span className="mt-0.5 block text-12 font-normal text-[var(--text-secondary)]">
                  {caption}
                </span>
              )}
            </span>
            <span
              aria-hidden="true"
              className={`flex shrink-0 items-center border-l border-dashed border-[var(--border-default)] ${gift ? 'h-12 pl-4 max-sm:pl-2' : 'h-6 pl-3'}`}
            >
              <span
                className={`grid place-items-center rounded-full bg-[var(--accent-cta-bg-pure)] text-[var(--accent-pure-cta-fg)] ${gift ? 'size-8' : 'size-5'}`}
              >
                <Play className="ml-0.5" size={gift ? 15 : 10} fill="currentColor" />
              </span>
            </span>
          </Button>
        </Dialog.Trigger>
        {gift && (
          <Button data-settings-search-action="Dismiss the year recap invitation"
            size="sm"
            tone="quiet"
            className="w-7 px-0"
            aria-label={t('titleBar.close')}
            title={t('usageHistory.recap.dismissHint', { page: t('settings.tabs.usage') })}
            onClick={() => {
              gift.remember();
              gift.hide();
            }}
          >
            <X size={14} />
          </Button>
        )}
      </div>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal grid place-items-center p-3">
          <Dialog.Content
            onPointerDownOutside={(e) => e.preventDefault()}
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
                  {incomplete &&
                    t(
                      snapshot?.partial
                        ? 'usageHistory.device.partial'
                        : 'usageHistory.recap.partial',
                    )}
                </Dialog.Description>
              </div>
              {snapshot && snapshot.years.length > 1 && (
                <Select data-settings-search-action="Choose the recap year to play"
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
                <Button data-settings-search-action="Close the year recap player" tone="quiet" aria-label={t('titleBar.close')}>
                  <X size={16} />
                </Button>
              </Dialog.Close>
            </div>
            <Suspense fallback={placeholder}>
              {loading
                ? placeholder
                : snapshot && (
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
                        current.first.replaceAll('-', '.') +
                          ' – ' +
                          current.through.slice(5).replace('-', '.'),
                        t('usageHistory.recap.includesCache'),
                        incomplete ? t('usageHistory.recap.partial') : '',
                      ]
                        .filter(Boolean)
                        .join('   /   ')}
                    />
                  )}
            </Suspense>
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
