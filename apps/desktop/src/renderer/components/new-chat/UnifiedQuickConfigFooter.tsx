import { Laptop, Plus, Settings2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { deviceDisplayName } from '@/lib/deviceName';
import { cn } from '@/lib/utils';

/**
 * 底栏左侧:本机目录 =「配置模型」入口;远程控制另一台电脑 = 那台电脑的名字。
 * `manage` 存在时右侧给「管理供应商」,经 Device Link 打开那台电脑的远程设置 → 模型供应商。
 */
export type UnifiedQuickConfigLeading =
  | { kind: 'connect'; disabled?: boolean; onClick: () => void }
  | {
      kind: 'device';
      deviceId: string;
      name: string | null;
      manage?: { disabled?: boolean; onClick: () => void };
    };

/**
 * UnifiedQuickConfigFooter —— 对话入口的统一模型面板底栏。
 *
 * 只放一个入口:本机目录的「配置模型」,或远程控制时那台电脑的名字。推理强度与速度不在这里调
 * (2026-11-30 用户裁决):它们在每一行行尾的强度标、行的配置浮层与输入框胶囊右侧的强度按钮里,
 * 三处是同一份控件(EffortQuickMenu)。
 *
 * 宽度:底栏本身不参与撑宽面板(`w-0 min-w-full`);电脑名放不下时截断。
 */
export function UnifiedQuickConfigFooter({ leading }: { leading: UnifiedQuickConfigLeading | null }) {
  const { t } = useTranslation();
  const connect = leading?.kind === 'connect' ? leading : null;
  return (
    <div
      data-model-quick-config
      className={cn(
        'relative flex h-10 shrink-0 items-center gap-2 border-t border-[var(--model-dropdown-border)] px-3.5',
        // 不参与面板撑宽(同列表顶部警示行的写法):宽度基数 0,终局吃满已定的面板宽。
        'w-0 min-w-full',
      )}
    >
      {connect && (
        <button
          type="button"
          disabled={connect.disabled}
          onClick={connect.onClick}
          className={cn(
            '-ml-1.5 flex h-7 min-w-0 items-center gap-2 whitespace-nowrap rounded-full pl-1.5 pr-2 text-13 font-medium text-[var(--text-secondary)]',
            'transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
            'hover:bg-[var(--model-item-hover)] hover:text-[var(--text-primary)]',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            'disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent',
          )}
        >
          <Plus size={14} className="shrink-0" />
          <span className="truncate">{t('newChat.modelSelector.source.connect')}</span>
        </button>
      )}
      {leading?.kind === 'device' && (
        <DeviceLabel deviceId={leading.deviceId} name={leading.name} manage={leading.manage} />
      )}
    </div>
  );
}

/**
 * 远程控制另一台电脑时,列表里是**那台电脑**的模型:底栏左侧写明是哪台,用户才不会把
 * 「那台没有这个供应商」误会成「我的供应商没了」。电脑名本身只读;右侧「管理供应商」打开那台
 * 电脑的远程设置(离线时置灰,远程设置连不上)。
 * 在线状态读共享的设备目录单例(机器切换器同一份,不额外发请求)。
 */
function DeviceLabel({
  deviceId,
  name: knownName,
  manage,
}: {
  deviceId: string;
  name: string | null;
  manage?: { disabled?: boolean; onClick: () => void };
}) {
  const { t } = useTranslation();
  const devices = useDeviceLinkDeviceList();
  const device = devices?.find((candidate) => candidate.deviceId === deviceId);
  const name = deviceDisplayName(deviceId, knownName ?? device?.name, devices ?? []);
  // 目录还没到 = 不知道,不谎报离线。
  const offline = device ? !device.online : false;
  const hint = t('newChat.modelSelector.unified.deviceCatalog', { device: name });
  const offlineLabel = t('taskMove.offline');
  return (
    <>
      <DeviceName hint={hint} name={name} offline={offline} offlineLabel={offlineLabel} />
      {manage && (
        <button
          type="button"
          data-quick-config-manage-providers
          disabled={manage.disabled || offline}
          onClick={manage.onClick}
          aria-label={t('newChat.modelSelector.unified.manageDeviceProvidersAria', { device: name })}
          className={cn(
            '-mr-1.5 ml-auto flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2 text-13 font-medium text-[var(--text-secondary)]',
            'transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
            'hover:bg-[var(--model-item-hover)] hover:text-[var(--text-primary)]',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            'disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent',
          )}
        >
          <Settings2 size={14} aria-hidden className="shrink-0" />
          {t('newChat.modelSelector.unified.manageDeviceProviders')}
        </button>
      )}
    </>
  );
}

function DeviceName({
  hint,
  name,
  offline,
  offlineLabel,
}: {
  hint: string;
  name: string;
  offline: boolean;
  offlineLabel: string;
}) {
  return (
    <span
      data-quick-config-device
      title={hint}
      aria-label={offline ? `${hint} · ${offlineLabel}` : hint}
      role="note"
      className="flex h-7 min-w-[14px] shrink items-center gap-1.5 whitespace-nowrap text-13 font-medium text-[var(--text-secondary)]"
    >
      <Laptop size={14} aria-hidden className={cn('shrink-0', offline && 'text-[var(--text-tertiary)]')} />
      <span className={cn('min-w-0 truncate', offline && 'text-[var(--text-tertiary)]')}>{name}</span>
      {offline && (
        <span className="shrink-0 font-normal text-[var(--text-tertiary)]">· {offlineLabel}</span>
      )}
    </span>
  );
}
