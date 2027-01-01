import { useContext, useEffect, useRef, useState, type MouseEvent, type ReactElement, type ReactNode } from 'react';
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
import { MACHINE_LOCAL, isMachineSelected } from '@/features/device-link/selectedMachineStore';
import { useAppNotRunningDevices } from '@/features/device-link/appNotRunningDevicesStore';
import { useMachineSwitcher } from '@/features/device-link/useMachineSwitcher';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { splitDeviceChips } from './deviceChips';
import { DeviceLampsContext } from './deviceLampsContext';
import { MENU_ITEM_CLASS } from './menuStyles';
import { useEnsureConversationListVisible } from './useEnsureConversationListVisible';

interface DeviceChip {
  id: string;
  name: string;
  offline: boolean;
  rejected: boolean;
  statusLabel?: string;
}

const CHIP_CLASS = cn(
  'inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-full px-1.5 text-xs',
  'hover:bg-sidebar-item-hover',
  'transition-colors duration-[var(--motion-fast)] motion-reduce:transition-none',
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
);
const CHIP_SELECTED_CLASS = 'font-medium text-[var(--sidebar-item-active-foreground)]';
const CHIP_IDLE_CLASS = 'text-[var(--sidebar-list-muted)] hover:text-[var(--sidebar-nav-text)]';
const CHIP_MUTED_CLASS = 'text-[var(--text-placeholder)] hover:text-[var(--text-tertiary)]';

const CHIP_NAME_CLASS = cn(
  'grid min-w-0',
  "after:invisible after:col-start-1 after:row-start-1 after:block after:truncate after:font-medium after:content-[attr(data-name)]",
);

function ChipName({ name }: { name: string }): ReactNode {
  return (
    <span className={CHIP_NAME_CLASS} data-name={name}>
      <span className="col-start-1 row-start-1 truncate">{name}</span>
    </span>
  );
}

interface DeviceLamp {
  hint: string;
  dot: ReactNode;
}

function DeviceTip({
  chip,
  hint,
  side,
  onEscapeKeyDown,
  children,
}: {
  chip: DeviceChip;
  hint: string | undefined;
  side: 'bottom' | 'right';
  onEscapeKeyDown?: () => void;
  children: ReactElement;
}): ReactNode {
  return (
    <Tip
      text={hint ?? chip.name}
      controlledOpen={hint ? undefined : false}
      resetHoverOnControlChange
      side={side}
      onEscapeKeyDown={onEscapeKeyDown}
    >
      {children}
    </Tip>
  );
}

function OverflowDeviceItem({
  chip,
  lamp,
  onDismiss,
  onPick,
}: {
  chip: DeviceChip;
  lamp: DeviceLamp | null;
  onDismiss: () => void;
  onPick: (additive: boolean) => void;
}): ReactNode {
  const modifierHeldRef = useRef(false);
  const muted = chip.offline || chip.rejected;
  return (
    <DeviceTip chip={chip} hint={lamp?.hint} side="right" onEscapeKeyDown={onDismiss}>
      <DropdownMenuItem
        aria-description={lamp?.hint}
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
        {lamp?.dot}
        {chip.statusLabel && (
          <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{chip.statusLabel}</span>
        )}
      </DropdownMenuItem>
    </DeviceTip>
  );
}

export function DeviceChipStrip(): ReactNode {
  const { t } = useTranslation();
  const { devices, selectedDeviceId, select, toggle } = useMachineSwitcher();
  const lamps = useContext(DeviceLampsContext);
  const appNotRunning = useAppNotRunningDevices();
  const ensureConversationListVisible = useEnsureConversationListVisible();
  const [overflowMenuOpen, setOverflowMenuOpen] = useState(false);

  const chips: DeviceChip[] = [
    {
      id: MACHINE_LOCAL,
      name: t('ccAgent.sidebar.machineSwitcher.localMachine'),
      offline: false,
      rejected: false,
    },
    ...devices.map((device) => {
      const rejected = device.status === 'rejected';
      return {
        id: device.deviceId,
        name: device.name,
        offline: !device.online,
        rejected,
        statusLabel: rejected ? undefined
          : !device.online ? t('ccAgent.sidebar.deviceGroup.offline')
            : appNotRunning.has(device.deviceId) ? t('settings.devices.status.appNotRunning') : undefined,
      };
    }),
  ];
  const { inline, overflow } = splitDeviceChips(chips, selectedDeviceId);
  useEffect(() => {
    if (overflow.length === 0) setOverflowMenuOpen(false);
  }, [overflow.length]);
  const lampLabels = {
    done: t('agentIsland.native.summaryUnread'),
    awaiting: t('ccAgent.sidebar.status.needsAttention'),
    error: t('agentIsland.native.error'),
  };
  const lampFor = (chip: DeviceChip): DeviceLamp | null => {
    if (chip.offline || chip.rejected) return null;
    const lamp = lamps?.get(chip.id);
    if (lamp?.dotTone) {
      return { hint: lampLabels[lamp.dotTone], dot: <AttentionDot tone={lamp.dotTone} /> };
    }
    if (!lamp?.running) return null;
    return {
      hint: t('ccAgent.sidebar.status.running'),
      dot: (
        <span
          aria-hidden
          className="size-1.5 shrink-0 rounded-full bg-[var(--status-bar-accent)] session-status-breathing"
        />
      ),
    };
  };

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
    <div
      role="group"
      aria-label={t('ccAgent.sidebar.deviceView.devices')}
      className="flex flex-wrap gap-0.5 pt-1 pr-0 pb-1.5 pl-[18px]"
    >
      {inline.map((chip) => {
        const selected = isMachineSelected(selectedDeviceId, chip.id);
        const muted = chip.offline || chip.rejected;
        const lamp = lampFor(chip);
        const hint = chip.statusLabel ?? lamp?.hint;
        return (
          <DeviceTip
            key={chip.id}
            chip={chip}
            hint={hint}
            side="bottom"
            onEscapeKeyDown={overflowMenuOpen ? () => setOverflowMenuOpen(false) : undefined}
          >
            <button
              type="button"
              aria-pressed={selected}
              aria-description={hint}
              onClick={(event: MouseEvent) => pick(chip, event.metaKey || event.ctrlKey)}
              className={cn(
                CHIP_CLASS,
                selected ? CHIP_SELECTED_CLASS : muted ? CHIP_MUTED_CLASS : CHIP_IDLE_CLASS,
              )}
            >
              {chip.rejected && <Ban size={12} strokeWidth={2} className="shrink-0" aria-hidden />}
              <ChipName name={chip.name} />
              {lamp?.dot}
            </button>
          </DeviceTip>
        );
      })}
      {overflow.length > 0 && (
        <OverflowDeviceMenu
          open={overflowMenuOpen}
          onOpenChange={setOverflowMenuOpen}
          overflow={overflow}
          lampFor={lampFor}
          onPick={pick}
        />
      )}
    </div>
  );
}

function OverflowDeviceMenu({
  open,
  onOpenChange,
  overflow,
  lampFor,
  onPick,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  overflow: DeviceChip[];
  lampFor: (chip: DeviceChip) => DeviceLamp | null;
  onPick: (chip: DeviceChip, additive: boolean) => void;
}): ReactNode {
  const { t } = useTranslation();
  return (
    <DropdownMenu modal={false} open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t('ccAgent.sidebar.deviceView.moreDevices', { count: overflow.length })}
          className={cn(
            CHIP_CLASS,
            CHIP_IDLE_CLASS,
            'gap-0.5 tabular-nums',
            'data-[state=open]:bg-sidebar-item-hover data-[state=open]:text-[var(--sidebar-nav-text)]',
          )}
        >
          <span>+{overflow.length}</span>
          <ChevronDown size={12} strokeWidth={2} className="shrink-0" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="bottom"
        align="start"
        sideOffset={4}
        className="min-w-48 max-w-[340px]"
      >
        {overflow.map((chip) => (
          <OverflowDeviceItem
            key={chip.id}
            chip={chip}
            lamp={lampFor(chip)}
            onDismiss={() => onOpenChange(false)}
            onPick={(additive) => onPick(chip, additive)}
          />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
