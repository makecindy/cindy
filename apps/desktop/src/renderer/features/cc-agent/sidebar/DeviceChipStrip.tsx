/**
 * DeviceChipStrip — 「按设备查看」时段头下的一排设备标签。
 * ---------------------------------------------------------------------------
 * 点标签 = 只看这台设备（写同一份设备范围 selectedMachineStore，范围标题随之变化）；
 * Cmd（mac）/ Ctrl（win）+ 点击 = 追加或取消一台，与范围下拉菜单的多选同一习惯。
 *
 * 标签 5 台以内全部直接显示（窄侧栏下自动换行），更多收进「+N」菜单；选中的
 * 设备全部留在常驻位（splitDeviceChips），菜单里同样支持修饰键追加。
 *
 * 状态沿用侧栏既有语言：离线置灰，被对方撤销访问的设备叠禁止标识、点击只提示；
 * 标签右侧的灯与设备段头同一套——未读点（红 error > 蓝 awaiting > 绿 done）优先，
 * 否则有任务在跑时显示呼吸橙点。灯来自 DeviceLampsContext，未提供时不显示。
 */
import { useContext, useRef, type MouseEvent, type ReactNode } from 'react';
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
  'inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-full px-2.5 text-xs',
  'transition-colors duration-[var(--motion-fast)] motion-reduce:transition-none',
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
);
const CHIP_SELECTED_CLASS =
  'bg-sidebar-item-active font-medium text-[var(--sidebar-item-active-foreground)] shadow-[inset_0_0_0_1px_var(--sidebar-item-active-border)]';
const CHIP_IDLE_CLASS =
  'text-[var(--text-secondary)] hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)]';
const CHIP_MUTED_CLASS =
  'text-[var(--text-tertiary)] hover:bg-sidebar-item-hover hover:text-[var(--text-secondary)]';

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

/**
 * 「+N」菜单里的一台设备。点击 = 只看这台（菜单关闭）；Cmd / Ctrl + 点击或回车 = 追加，
 * 菜单保持打开方便连续追加，与常驻标签和范围下拉菜单同一习惯。被拒设备只提示。
 */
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
  // Radix 的 onSelect 不带修饰键，键盘 Enter / Space 还会合成一次不带修饰键的 click；
  // 在真实输入事件上记下修饰键，onSelect 消费后复位（同 MachineSwitcherMenu）。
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
        // 被拒只提示、追加可连续操作：两种情况菜单都保持打开。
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
  const { inline, overflow } = splitDeviceChips(chips, selectedDeviceId);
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
    <div
      role="group"
      aria-label={t('ccAgent.sidebar.deviceView.devices')}
      className="flex flex-wrap gap-1 pt-1.5 pr-0 pl-3"
    >
      {inline.map((chip) => {
        const selected = isMachineSelected(selectedDeviceId, chip.id);
        const muted = chip.offline || chip.rejected;
        return (
          // 名称仍是设备名；「离线」走统一的 Tip（无文案时 Tip 直接渲染按钮本身）。
          <Tip
            key={chip.id}
            text={chip.offline && !chip.rejected ? offlineLabel : null}
            side="bottom"
          >
            <button
              type="button"
              aria-pressed={selected}
              onClick={(event: MouseEvent) => pick(chip, event.metaKey || event.ctrlKey)}
              className={cn(
                CHIP_CLASS,
                selected ? CHIP_SELECTED_CLASS : muted ? CHIP_MUTED_CLASS : CHIP_IDLE_CLASS,
              )}
            >
              {chip.rejected && <Ban size={12} strokeWidth={2} className="shrink-0" aria-hidden />}
              <span className="truncate">{chip.name}</span>
              {!muted && <DeviceLamp lamp={lamps?.get(chip.id)} />}
            </button>
          </Tip>
        );
      })}
      {overflow.length > 0 && (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t('ccAgent.sidebar.deviceView.moreDevices', { count: overflow.length })}
              className={cn(
                CHIP_CLASS,
                'gap-0.5 bg-[var(--surface-chip)] px-2 tabular-nums text-[var(--text-secondary)]',
                'hover:text-[var(--sidebar-nav-text)] data-[state=open]:text-[var(--sidebar-nav-text)]',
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
                lamp={lamps?.get(chip.id)}
                offlineLabel={offlineLabel}
                onPick={(additive) => pick(chip, additive)}
              />
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
