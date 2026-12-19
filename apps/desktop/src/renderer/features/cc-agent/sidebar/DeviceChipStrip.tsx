import { useContext, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import './sidebar-tabs.css';
import { Ban, ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { AttentionDot } from '@/components/sidebar/AttentionDot';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { MACHINE_ALL, MACHINE_LOCAL, isMachineSelected } from '@/features/device-link/selectedMachineStore';
import '@/components/ui/segmented-control.css';
import { useMachineSwitcher } from '@/features/device-link/useMachineSwitcher';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import type { SessionLampAggregate } from '../lib/sessionLampAggregation';
import { splitDeviceChips } from './deviceChips';
import { DeviceLampsContext } from './deviceLampsContext';
import { MENU_ITEM_CLASS } from './menuStyles';
import { useEnsureConversationListVisible } from './useEnsureConversationListVisible';

interface DeviceChip {
  id: string;
  name: string;
  offline: boolean;
  rejected: boolean;
}

const CHIP_CLASS = cn(
  'inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-full px-1.5 text-xs',
  'hover:bg-sidebar-item-hover',
  'transition-colors duration-[var(--motion-fast)] motion-reduce:transition-none',
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
);
const CHIP_SELECTED_CLASS = 'bg-[var(--segmented-selected-bg)] shadow-sm font-medium text-[var(--sidebar-item-active-foreground)]';
const CHIP_IDLE_CLASS = 'text-[var(--sidebar-list-muted)] hover:text-[var(--sidebar-nav-text)]';
const CHIP_MUTED_CLASS = 'text-[var(--text-placeholder)] hover:text-[var(--text-tertiary)]';

const CHIP_NAME_CLASS = cn(
  'grid min-w-0',
  "after:invisible after:col-start-1 after:row-start-1 after:block after:truncate after:font-medium after:content-[attr(data-name)]",
);

function ChipName({ name }: { name: string }): ReactNode {
  return (
    <span className={CHIP_NAME_CLASS} data-name={name}>
      <span className="col-start-1 row-start-1 flex min-w-0" aria-hidden>
        <span className="truncate">{Array.from(name).slice(0, -2).join('')}</span>
        <span className="shrink-0">{Array.from(name).slice(-2).join('')}</span>
      </span>
    </span>
  );
}

function DeviceLamp({ lamp }: { lamp: SessionLampAggregate | undefined }): ReactNode {
  if (!lamp) return null;
  if (lamp.dotTone) return <AttentionDot tone={lamp.dotTone} />;
  if (!lamp.running) return null;
  return (
    <span
      aria-hidden
      className="size-1.5 shrink-0 rounded-full bg-[var(--status-bar-accent)] session-status-breathing"
    />
  );
}

function OverflowDeviceItem({
  chip,
  lamp,
  offlineLabel,
  onPick,
}: {
  chip: DeviceChip;
  lamp: SessionLampAggregate | undefined;
  offlineLabel: string;
  onPick: (additive: boolean) => void;
}): ReactNode {
  const modifierHeldRef = useRef(false);
  const muted = chip.offline || chip.rejected;
  return (
    <DropdownMenuItem
      className={cn(MENU_ITEM_CLASS, muted && 'text-[var(--text-tertiary)]')}
      onClick={(event) => {
        if (event.isTrusted) modifierHeldRef.current = event.metaKey || event.ctrlKey;
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          modifierHeldRef.current = event.metaKey || event.ctrlKey;
        }
      }}
      onSelect={(event) => {
        const additive = modifierHeldRef.current && !chip.rejected;
        modifierHeldRef.current = false;
        if (chip.rejected || additive) event.preventDefault();
        onPick(additive);
      }}
    >
      {chip.rejected && <Ban size={12} strokeWidth={2} className="shrink-0" aria-hidden />}
      <span className="min-w-0 flex-1 truncate">{chip.name}</span>
      {chip.offline && !chip.rejected ? (
        <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{offlineLabel}</span>
      ) : (
        !muted && <DeviceLamp lamp={lamp} />
      )}
    </DropdownMenuItem>
  );
}

export function DeviceChipStrip(): ReactNode {
  const { t } = useTranslation();
  const { devices, selectedDeviceId, select, toggle } = useMachineSwitcher();
  const lamps = useContext(DeviceLampsContext);
  const ensureConversationListVisible = useEnsureConversationListVisible();

  const chips: DeviceChip[] = [
    {
      id: MACHINE_LOCAL,
      name: t('ccAgent.sidebar.machineSwitcher.localMachine'),
      offline: false,
      rejected: false,
    },
    ...devices.map((device) => ({
      id: device.deviceId,
      name: device.name,
      offline: !device.online,
      rejected: device.status === 'rejected',
    })),
  ];
  const strip = useRef<HTMLDivElement>(null);
  const [limit, setLimit] = useState(3);
  const [query, setQuery] = useState('');
  useLayoutEffect(() => {
    const element = strip.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width > 0) setLimit(entry.contentRect.width < 248 ? 2 : 3);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const { inline, overflow } = splitDeviceChips(chips, selectedDeviceId, limit);
  const filtered = overflow.filter(chip => chip.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const overflowSelected = overflow.filter(chip => isMachineSelected(selectedDeviceId, chip.id)).length;
  const overflowLamp = overflow.map(chip => lamps?.get(chip.id)).find(lamp => lamp?.dotTone || lamp?.running);
  const offlineLabel = t('ccAgent.sidebar.deviceGroup.offline');

  const pick = (chip: DeviceChip, additive: boolean) => {
    if (chip.rejected) {
      toast.warning(t('settings.remoteControl.accessRevokedByPeer'));
      return;
    }
    if (additive) toggle(chip.id);
    else select([chip.id]);
    ensureConversationListVisible();
  };

  return (
    <div className="sidebar-tabs sticky top-0 z-raised py-1 pl-3">
    <div
      ref={strip}
      role="group"
      aria-label={t('ccAgent.sidebar.deviceView.devices')}
      className="flex min-w-0 items-center gap-0.5 rounded-full bg-[var(--segmented-track)] p-0.5"
    >
      <button
        type="button"
        aria-pressed={selectedDeviceId === MACHINE_ALL}
        className={cn(CHIP_CLASS, 'shrink-0 justify-center', selectedDeviceId === MACHINE_ALL ? CHIP_SELECTED_CLASS : CHIP_IDLE_CLASS)}
        onClick={() => { select(MACHINE_ALL); ensureConversationListVisible(); }}
      >
        {t('ccAgent.sidebar.machineSwitcher.allMachines')}
      </button>
      {inline.map((chip) => {
        const selected = isMachineSelected(selectedDeviceId, chip.id);
        const muted = chip.offline || chip.rejected;
        return (
          <Tip
            key={chip.id}
            text={chip.offline && !chip.rejected ? chip.name + ' · ' + offlineLabel : chip.name}
            side="bottom"
          >
            <button
              type="button"
              aria-pressed={selected}
              aria-label={chip.name}
              onClick={(event: MouseEvent) => pick(chip, event.metaKey || event.ctrlKey)}
              className={cn(
                CHIP_CLASS,
                'flex-1 justify-center overflow-hidden',
                selected ? CHIP_SELECTED_CLASS : muted ? CHIP_MUTED_CLASS : CHIP_IDLE_CLASS,
              )}
            >
              {chip.rejected && <Ban size={12} strokeWidth={2} className="shrink-0" aria-hidden />}
              <ChipName name={chip.name} />
              {!muted && <DeviceLamp lamp={lamps?.get(chip.id)} />}
            </button>
          </Tip>
        );
      })}
      {overflow.length > 0 && (
        <DropdownMenu modal={false} onOpenChange={() => setQuery('')}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t('ccAgent.sidebar.deviceView.moreDevices', { count: overflow.length })}
              className={cn(
                CHIP_CLASS,
                overflowSelected ? CHIP_SELECTED_CLASS : CHIP_IDLE_CLASS,
                'shrink-0 gap-0.5 tabular-nums',
                'data-[state=open]:bg-sidebar-item-hover data-[state=open]:text-[var(--sidebar-nav-text)]',
              )}
            >
              <span>{t('sidebar.navigation.more')}{overflowSelected ? ' +' + overflowSelected : ''}</span>
              <DeviceLamp lamp={overflowLamp} />
              <ChevronDown size={12} strokeWidth={2} className="shrink-0" aria-hidden />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side="bottom"
            align="end"
            sideOffset={4}
            className="min-w-48 max-w-[340px] max-h-[min(20rem,var(--radix-dropdown-menu-content-available-height))] overflow-y-auto"
          >
            {chips.length >= 7 && (
              <input
                type="search"
                className="sticky top-0 z-raised mb-1 w-full rounded-lg bg-sidebar px-2 py-1 text-xs"
                placeholder={t('ccAgent.search.open')}
                aria-label={t('ccAgent.search.open')}
                value={query}
                onChange={event => setQuery(event.target.value)}
                onKeyDown={event => {
                  if (event.key !== 'Escape' && event.key !== 'ArrowDown') event.stopPropagation();
                }}
              />
            )}
            {filtered.length === 0 && <DropdownMenuItem disabled>{t('ccAgent.search.noResults')}</DropdownMenuItem>}
            {filtered.map((chip) => (
              <OverflowDeviceItem
                key={chip.id}
                chip={chip}
                lamp={lamps?.get(chip.id)}
                offlineLabel={offlineLabel}
                onPick={(additive) => pick(chip, additive)}
              />
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
    </div>
  );
}
