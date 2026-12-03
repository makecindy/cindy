/**
 * 「远程与分享」页的供应商组一块(docs/product-rules/provider-groups.md §10、设计稿场景 2)：
 * 组内电脑列表(来源、状态、运行数与并发上限)、添加电脑、组策略与自动换电脑。
 *
 * 行结构对所有来源一致，右侧才能真正成列：上限(与按权重时的权重)下拉 → 参与分配开关 →
 * 行内更多操作。`paused` 是同一个布尔值(shared/providerGroup.ts)，本机与远程都用开关表达，
 * 不再按来源分叉成「开关 / 暂停分配按钮」两套控件；暂停的结果由状态行文字说明，不再弹 toast。
 * 「移出组」是罕用且不可逆的操作，收进 `···` 菜单(与 ProvidersSection 的供应商级菜单同模式)；
 * 本机不能移出(§3)，该位置留空占位以保持列宽。
 *
 * 列表按电脑聚合(providerGroupPresentation.ts)：一台电脑只有一个账号时就是一行；有几个账号时先列电脑，
 * 账号收在它下面，上限、开关、移出与额度仍按账号各管各的。
 *
 * 电脑的先后在这里直接拖(2026-11-28 用户裁决：同一个供应商内部怎么分、谁先谁后都在供应商页里设置，智能路由里只写现状)：
 * 两台以上才有手柄；本机与别的电脑各占各的位置(本机那一行不能和别的电脑对调)。一台电脑上的几个账号在它下面各自再排。
 * 先后就是「按顺序」时先用谁，也是「自动」里一样急、一样闲时的先后。
 */
import { ChevronRight, CircleMinus, Monitor, MoreHorizontal } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import type { ProviderView } from '@cindy/model-providers';
import { useTranslation } from 'react-i18next';

import { orderByKeys, SortableSettingsRows } from '@/components/settings/SortableSettingsRows';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { SETTINGS_HINT, SETTINGS_SECTION_TITLE_CLASS, SettingsBlock, SettingsCard, SettingsRow } from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import {
  concurrencyLimitPatch,
  providerGroupDeviceCount,
  type ProviderGroupConfig,
  type ProviderGroupMember,
  type ProviderGroupMemberStatus,
} from '../../../shared/providerGroup';
import type { RouteStrategy } from '../../../shared/routeStrategy';
import { RouteStrategyControl } from '@/components/settings/RouteStrategyControl';
import { providerShareComputerName, useProviderShareOwnerNameOf } from '../provider-share/providerShareNames';
import { GroupMemberQuota, groupMemberQuotaTarget } from './GroupMemberQuota';
import { GroupMemberReshare, reshareSummaryText } from './GroupMemberReshare';
import { GroupMemberDetailsButton, GroupMemberVersion } from './GroupMemberVersion';
import { ProviderGroupAddDialog } from './ProviderGroupAddDialog';
import { ProviderGroupLimitSelect, ProviderGroupWeightSelect } from './ProviderGroupAllocationControls';
import {
  groupProviderGroupItems,
  type ProviderGroupDeviceBucket,
  memberStatusText,
  providerGroupAccountName,
  providerGroupDeviceVersion,
} from './providerGroupPresentation';
import { useProviderGroup } from './useProviderGroup';
import { providerManagementErrorKey } from './providerManagement';

export { memberStatusText };

const MEMBER_MORE_BUTTON =
  'flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';

export function ProviderGroupSection({ providerId, providerName, deviceId, deviceName, initialConfig, remoteProvider, fastPolicySupported, onConfigChange }: {
  providerId: string;
  providerName: string;
  deviceId?: string;
  deviceName?: string;
  initialConfig?: ProviderGroupConfig | null;
  remoteProvider?: ProviderView;
  fastPolicySupported?: boolean;
  onConfigChange?: (config: ProviderGroupConfig | null) => void;
}) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const group = useProviderGroup(providerId, { live: true, deviceId, initialConfig });
  // 远程页面仍传入供应商详情供上层复用；组策略展示由主干统一采用配额优先规则。
  void remoteProvider;
  const [addOpen, setAddOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const config = group.view?.config ?? null;
  const blocked = saving || group.loading || group.failed;
  useEffect(() => {
    if (group.view) onConfigChange?.(group.view.config);
  }, [group.view, onConfigChange]);
  // A failed or stale source may still provide navigation/config, but its running/cooling/
  // quota values are not live status. Hiding the rows' status keeps the old snapshot from
  // masquerading as current, matching RemoteProviderGroupMembers and SharedProviderGroupStatus.
  const statusStale = group.failed || group.expired
    || group.view?.providerContinuity?.stale === true;
  const statuses = useMemo(
    () => new Map((statusStale ? [] : group.view?.members ?? []).map((status) => [status.key, status])),
    [group.view, statusStale],
  );

  const save = useCallback(
    async (next: ProviderGroupConfig, success?: string): Promise<boolean> => {
      setSaving(true);
      try {
        await group.save(next);
        if (success) toast.success(success);
        return true;
      } catch (error) {
        toast.error(t(providerManagementErrorKey(error, Boolean(deviceId))));
        return false;
      } finally {
        setSaving(false);
      }
    },
    [group, deviceId, t],
  );

  const updateMember = useCallback(
    (key: string, patch: Partial<ProviderGroupMember>) => {
      if (!config) return;
      void save({ ...config, members: config.members.map((m) => (m.key === key ? { ...m, ...patch } : m)) });
    },
    [config, save],
  );

  const removeMember = useCallback(
    async (member: ProviderGroupMember, label: string) => {
      if (!config) return;
      const last = config.members.length === 1;
      const ok = await confirm({
        title: t('providerGroup.member.removeConfirm.title', { name: label }),
        description: last
          ? t('providerGroup.member.removeConfirm.lastDescription', { provider: providerName })
          : t('providerGroup.member.removeConfirm.description'),
        confirmText: t('providerGroup.member.removeConfirm.confirm'),
        confirmVariant: 'destructive',
      });
      if (!ok) return;
      void save(
        { ...config, members: config.members.filter((m) => m.key !== member.key) },
        t('providerGroup.toast.removed', { name: label }),
      );
    },
    [config, confirm, providerName, save, t],
  );

  const ownerNameOf = useProviderShareOwnerNameOf();
  const devices = useMemo(() => groupProviderGroupItems(config?.members ?? []), [config]);
  const isLocalDevice = (device: DeviceBucket | undefined) => device?.items[0]?.kind === 'local';
  const deviceLabel = (device: DeviceBucket) => {
    const status = device.items.map((member) => statuses.get(member.key)).find((item) => item != null);
    return memberNames(t, ownerNameOf, device.items[0], status, deviceId ?? null, deviceName).label;
  };
  // 拖到本机与别的电脑互换位置的顺序不接受(两种各占各的位置)，界面回到原样。落定后同一台电脑的几个账号排在一起，
  // 存下来的先后与看到的一致。
  const reorderDevices = (keys: string[]) => {
    if (!config) return undefined;
    const next = orderByKeys(devices, (device) => device.key, keys);
    if (next.some((device, index) => isLocalDevice(device) !== isLocalDevice(devices[index]))) return undefined;
    return save({ ...config, members: next.flatMap((device) => device.items) });
  };
  // 一台电脑上的几个账号只在它们原来占的那几个位置里换。
  const reorderAccounts = (device: DeviceBucket, keys: string[]) => {
    if (!config) return undefined;
    const next = orderByKeys(device.items, (member) => member.key, keys);
    const slots = device.items.map((item) => config.members.findIndex((member) => member.key === item.key)).sort((a, b) => a - b);
    const members = [...config.members];
    slots.forEach((slot, index) => { members[slot] = next[index]!; });
    return save({ ...config, members });
  };

  const deleteGroup = useCallback(async () => {
    const ok = await confirm({
      title: t('providerGroup.deleteConfirm.title', { provider: providerName }),
      description: t('providerGroup.deleteConfirm.description'),
      confirmText: t('providerGroup.deleteConfirm.confirm'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    setSaving(true);
    try {
      await group.remove();
      toast.success(t('providerGroup.toast.deleted', { provider: providerName }));
    } catch (error) {
      toast.error(t(providerManagementErrorKey(error, Boolean(deviceId))));
    } finally {
      setSaving(false);
    }
  }, [confirm, group, providerName, deviceId, t]);

  return (
    <section className="mt-6 shrink-0" aria-labelledby="provider-group-title" data-testid="provider-group-section">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h3 id="provider-group-title" className={SETTINGS_SECTION_TITLE_CLASS}>
          {t('providerGroup.section.title')}
        </h3>
        {/* 台数按电脑算：一台电脑上的几个账号算一台(与入口的「N 台电脑」一致)。 */}
        {config && <span className="text-13 text-[var(--text-tertiary)]">{providerGroupDeviceCount(config.members)}</span>}
        <span className="flex-1" />
        {config && (
          // Deleting the group is irreversible: danger tone (DESIGN.md §4 destructive actions).
          <Button variant="secondary" size="sm" compact tone="danger" disabled={blocked} onClick={() => void deleteGroup()}>
            {t('providerGroup.section.delete')}
          </Button>
        )}
        <Button variant="primary" size="sm" compact disabled={blocked} onClick={() => setAddOpen(true)}>
          {t('providerGroup.section.addComputer')}
        </Button>
      </div>

      <SettingsCard>
        {!config ? (
          <p className="px-4 py-7 text-center text-13 leading-[1.5] text-[var(--text-secondary)]">
            {group.loading
              ? t('providerGroup.section.loading')
              : group.failed
                ? t(group.errorKey ?? 'providerGroup.section.loadFailed')
                : t('providerGroup.section.empty', { provider: providerName })}
          </p>
        ) : (
          <>
            <SortableSettingsRows<DeviceBucket>
              items={devices}
              getId={(device) => device.key}
              nameOf={deviceLabel}
              onReorder={reorderDevices}
              canMove={(device, index, delta) => isLocalDevice(device) === isLocalDevice(devices[index + delta])}
              busy={blocked}
              listClassName="provider-group-sortable-list"
              rowClassName="provider-group-sortable-row"
              renderRow={(device, index, handle) => {
                const row = (member: ProviderGroupMember, account?: { index: number; handle: ReactNode }) => (
                  <MemberRow
                    key={member.key}
                    member={member}
                    status={statuses.get(member.key)}
                    strategy={config.strategy}
                    first={index === 0}
                    account={account?.index}
                    handle={account ? account.handle : handle}
                    // 电脑那一层有手柄时，收在它下面的账号跟着往右让出同样的宽度，账号名仍对在电脑名下面。
                    indent={account !== undefined && handle != null}
                    disabled={blocked}
                    ownerDeviceId={deviceId ?? null}
                    ownerDeviceName={deviceName}
                    onChange={(patch) => updateMember(member.key, patch)}
                    onRemove={(label) => void removeMember(member, label)}
                  />
                );
                if (device.items.length === 1) return row(device.items[0]);
                return (
                  <div
                    data-testid="provider-group-device"
                    className={cn(index > 0 && 'border-t border-[var(--settings-theme-card-border)]')}
                  >
                    <MemberDeviceHeader
                      members={device.items}
                      statuses={device.items.map((m) => statuses.get(m.key))}
                      ownerDeviceId={deviceId ?? null}
                      ownerDeviceName={deviceName}
                      handle={handle}
                    />
                    <SortableSettingsRows<ProviderGroupMember>
                      items={device.items}
                      getId={(member) => member.key}
                      nameOf={(member, accountIndex) => `${deviceLabel(device)} · ${providerGroupAccountName(member, statuses.get(member.key))
                        ?? t('providerGroup.member.accountFallback', { index: accountIndex + 1 })}`}
                      onReorder={(keys) => reorderAccounts(device, keys)}
                      busy={blocked}
                      listClassName="provider-group-sortable-list"
                      rowClassName="provider-group-sortable-row"
                      renderRow={(member, accountIndex, accountHandle) => row(member, { index: accountIndex + 1, handle: accountHandle })}
                    />
                  </div>
                );
              }}
            />
            {/* 组里的几台电脑之间怎么分就在这里设置(2026-11-28 用户裁决；组在另一台电脑上时存到那台)。本机的组旁边留一个
                去智能路由看整张图的入口；另一台电脑上的组不在这台的智能路由里，不给入口。 */}
            <SettingsBlock>
              <RouteStrategyControl strategy={config.strategy} disabled={blocked} {...(deviceId ? {} : { providerId })}
                className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2"
                onChange={strategy => void save({ ...config, strategy })} />
            </SettingsBlock>
            <SettingsRow
              title={t('providerGroup.autoSwitch.label')}
              hint={t('providerGroup.autoSwitch.description')}
              trailing={
                <Switch
                  checked={config.autoSwitch}
                  disabled={blocked}
                  aria-label={t('providerGroup.autoSwitch.label')}
                  onCheckedChange={(autoSwitch) => void save({ ...config, autoSwitch })}
                />
              }
            />
            {fastPolicySupported && (
              <SettingsRow
                title={t('subscriptionFastPolicy.label')}
                hint={
                  <span className="flex flex-col gap-1">
                    <span>{t('subscriptionFastPolicy.groupHint')}</span>
                    {group.view?.fastPolicyPending && <span role="status">{t('subscriptionFastPolicy.pending')}</span>}
                  </span>
                }
                trailing={
                  <Switch checked={config.allowFast !== false} disabled={blocked} aria-label={t('subscriptionFastPolicy.label')}
                    onCheckedChange={allowFast => void save({ ...config, allowFast })} />
                }
              />
            )}
          </>
        )}
      </SettingsCard>
      {config && group.failed && (
        <p role="status" className={cn('mt-2', SETTINGS_HINT)}>
          {t(group.errorKey ?? 'providerGroup.section.loadFailed')}
        </p>
      )}
      {config && (
        <p className={cn('mt-2', SETTINGS_HINT)}>{t('providerGroup.section.note')}</p>
      )}

      {addOpen && (
        <ProviderGroupAddDialog
          providerId={providerId}
          providerName={providerName}
          deviceId={deviceId}
          config={config}
          onSave={(next, success) => save(next, success)}
          onClose={() => setAddOpen(false)}
        />
      )}
    </section>
  );
}

type DeviceBucket = ProviderGroupDeviceBucket<ProviderGroupMember>;

/** 组内电脑的称呼与来源；只有一个账号的电脑行与多个账号时的电脑这一层共用，排序手柄的读屏名字也用它。 */
function memberNames(
  t: ReturnType<typeof useTranslation>['t'],
  ownerNameOf: ReturnType<typeof useProviderShareOwnerNameOf>,
  member: ProviderGroupMember,
  status: ProviderGroupMemberStatus | undefined,
  ownerDeviceId: string | null = null,
  ownerDeviceName?: string,
) {
  // 分享来的电脑只用分享者的昵称称呼，不用电脑名(provider-sharing.md §6)。
  const ownerName = member.kind === 'share' ? (status?.ownerName ?? ownerNameOf(member.agentDeviceId)) : null;
  const label = member.kind === 'local'
    ? ownerDeviceId ? (ownerDeviceName ?? status?.label ?? member.key) : t('providerGroup.member.local')
    : member.kind === 'share'
      ? providerShareComputerName(t, ownerName)
      : (status?.label ?? member.label ?? member.key);
  const source = member.kind === 'local'
    ? ownerDeviceId ? t('providerGroup.member.sourceDevice') : status?.label
    : member.kind === 'device'
      ? t('providerGroup.member.sourceDevice')
      : t('providerGroup.member.sourceShare', { name: ownerName ?? '' });
  return { ownerName, label, source };
}

function useMemberNames(
  member: ProviderGroupMember,
  status: ProviderGroupMemberStatus | undefined,
  ownerDeviceId: string | null = null,
  ownerDeviceName?: string,
) {
  const { t } = useTranslation();
  return memberNames(t, useProviderShareOwnerNameOf(), member, status, ownerDeviceId, ownerDeviceName);
}

/** 一台电脑上有几个账号时，电脑这一层：只说是哪台、来源与版本，设置都在下面每个账号上。 */
function MemberDeviceHeader({
  members,
  statuses,
  ownerDeviceId,
  ownerDeviceName,
  handle,
}: {
  members: readonly ProviderGroupMember[];
  statuses: readonly (ProviderGroupMemberStatus | undefined)[];
  ownerDeviceId: string | null;
  ownerDeviceName?: string;
  /** 这台电脑的排序手柄(只有一台电脑时为 null)。 */
  handle?: ReactNode;
}) {
  const { t } = useTranslation();
  const { label, source } = useMemberNames(members[0], statuses.find((status) => status != null), ownerDeviceId, ownerDeviceName);
  return (
    <div data-testid="provider-group-device-header" className="flex items-center gap-3 px-4 py-3">
      {handle}
      <span
        aria-hidden="true"
        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]"
      >
        <Monitor size={16} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex flex-wrap items-baseline gap-2 text-13">
          <span className="font-medium text-[var(--text-primary)]">{label}</span>
          <GroupMemberVersion status={providerGroupDeviceVersion(statuses)} />
          {source && <span className="text-12 text-[var(--text-secondary)]">{source}</span>}
        </span>
        <span className="text-12 text-[var(--text-secondary)]">
          {t('providerGroup.member.accountCount', { count: members.length })}
        </span>
      </span>
    </div>
  );
}

function MemberRow({
  member,
  status,
  strategy,
  first,
  account,
  handle,
  indent,
  disabled,
  ownerDeviceId,
  ownerDeviceName,
  onChange,
  onRemove,
}: {
  member: ProviderGroupMember;
  status: ProviderGroupMemberStatus | undefined;
  strategy: RouteStrategy;
  first: boolean;
  /** 同一台电脑上有几个账号时，这是第几个(从 1 起)：行收在电脑下面，只写账号；不传就是一台电脑一行。 */
  account?: number;
  /** 这一行的排序手柄：一台电脑一行时是电脑的，收在电脑下面时是这个账号的；只有一项时为 null。 */
  handle?: ReactNode;
  /** 收在电脑下面的账号：电脑那一层有手柄，这一行跟着让出同样的宽度。 */
  indent?: boolean;
  disabled: boolean;
  ownerDeviceId: string | null;
  ownerDeviceName?: string;
  onChange: (patch: Partial<ProviderGroupMember>) => void;
  onRemove: (label: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const { ownerName, label: computer, source } = useMemberNames(member, status, ownerDeviceId, ownerDeviceName);
  const accountName = account === undefined
    ? null
    : providerGroupAccountName(member, status) ?? t('providerGroup.member.accountFallback', { index: account });
  // 无障碍标签与移出确认用：账号行带上电脑名，同一台电脑的几个账号不会重名。
  const label = accountName === null ? computer : `${computer} · ${accountName}`;
  const ready = status?.state === 'available' || status?.state === 'full';
  const quotaExhausted = status?.state === 'cooling' && status.usageLimit != null;
  const running = status?.running ?? 0;
  // 能用的时候状态词本身就报负载(「空闲」/「N 个任务运行中」)，所以每行永远看得出这台现在跑了几个；
  // 「已满」等于跑满上限，上限就在旁边的下拉里，不必再报一遍数。其余状态(冷却、不在线、已暂停)
  // 上面可能还有在跑的任务，补一段运行数。
  const appendRunning = running > 0 && status != null && status.state !== 'available' && status.state !== 'full';
  const reshare = member.kind === 'share' ? status?.reshare : undefined;
  // 点名称一侧展开这台的剩余额度(2026-10-10 用户要求)；收起时不读。
  const [quotaOpen, setQuotaOpen] = useState(false);
  const quotaId = useId();
  const selfDeviceId = useOptionalAuthDeviceId();
  return (
    <div
      data-testid="provider-group-member"
      data-member-state={status?.state ?? 'loading'}
      className={cn(accountName === null && !first && 'border-t border-[var(--settings-theme-card-border)]')}
    >
      <div className={cn('flex', accountName !== null && 'pl-4')}>
        {/* 收在电脑下面的账号：空出图标那一列，分隔线从账号名起，看得出这几个账号在同一台电脑上。 */}
        {accountName !== null && indent && <span aria-hidden="true" className="w-7 shrink-0" />}
        {accountName !== null && (
          // 手柄自带向左 8px 的收边(为了贴着卡片内边距)，放进图标这一列时抵掉，居中在这一列里。
          <span className="flex w-8 shrink-0 items-center justify-center">{handle && <span className="ml-2 flex">{handle}</span>}</span>
        )}
        <div
          className={cn(
            'flex min-w-0 flex-1 flex-wrap items-center gap-3 py-3',
            accountName === null ? 'px-4' : 'ml-3 border-t border-[var(--settings-theme-card-border)] pr-4',
          )}
        >
          {accountName === null && handle}
          <GroupMemberDetailsButton
            status={status}
            type="button"
            aria-expanded={quotaOpen}
            aria-controls={quotaOpen ? quotaId : undefined}
            onClick={() => setQuotaOpen((open) => !open)}
            className="group -m-1 flex min-w-[200px] flex-1 items-center gap-3 rounded-lg p-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          >
            {/* 组内电脑用设备图标；人像头像留给下方「用量」里真实的人。账号行的图标在电脑那一层。 */}
            {accountName === null && (
              <span
                aria-hidden="true"
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]"
              >
                <Monitor size={16} />
              </span>
            )}
            <span className={cn('flex min-w-0 flex-1 flex-col gap-0.5', member.paused && 'opacity-60')}>
              <span className="flex flex-wrap items-baseline gap-2 text-13">
                <span className="font-medium text-[var(--text-primary)]">{accountName ?? computer}</span>
                {/* 版本与来源属于电脑：账号行不重复，写在电脑那一层。 */}
                {accountName === null && <GroupMemberVersion status={status} />}
                {accountName === null && source && <span className="text-12 text-[var(--text-secondary)]">{source}</span>}
                <ChevronRight
                  aria-hidden="true"
                  size={14}
                  className={cn(
                    'shrink-0 self-center text-[var(--text-tertiary)] transition-transform group-hover:text-[var(--text-secondary)]',
                    quotaOpen && 'rotate-90',
                  )}
                />
              </span>
              <span className="flex flex-wrap items-center gap-1.5 text-12 text-[var(--text-secondary)]">
                <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ background: quotaExhausted ? 'var(--quota-bar-crit)' : ready ? 'var(--remote-status-ready)' : 'var(--remote-status-disconnected)' }}
                  />
                  <span className="min-w-0">{member.kind === 'local' && status?.state === 'paused'
                    ? t('providerGroup.member.status.pausedLocal')
                    : memberStatusText(t, status, i18n.language)}</span>
                </span>
                {/* 运行数是状态，上限是设置：各说一次，不再出现「0 / 10」与下拉里重复同一个上限。 */}
                {appendRunning && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="[font-variant-numeric:tabular-nums]">
                      {t('providerGroup.member.runningCount', { count: running })}
                    </span>
                  </>
                )}
                {/* 分享来的电脑：它的主人是否同意给本机分享的人用(provider-sharing.md §4.3)，展开看每个人。 */}
                {reshare && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span data-testid="provider-group-member-reshare-summary">
                      {reshareSummaryText(t, reshare, ownerName ?? '')}
                    </span>
                  </>
                )}
              </span>
            </span>
          </GroupMemberDetailsButton>
          <div className="flex shrink-0 items-center gap-1.5">
            <ProviderGroupLimitSelect name={label} member={member} disabled={disabled}
              onChange={limit => onChange(concurrencyLimitPatch(limit))} />
            {strategy === 'weighted' && (
              <ProviderGroupWeightSelect name={label} weight={member.weight} disabled={disabled}
                onChange={weight => onChange({ weight })} />
            )}
            <Switch
              checked={!member.paused}
              disabled={disabled}
              aria-label={t(member.kind === 'local' && !ownerDeviceId
                ? 'providerGroup.member.assignLocalAria'
                : 'providerGroup.member.assignAria', { name: label })}
              onCheckedChange={(on) => onChange({ paused: !on })}
            />
            {/* 保留行尾按钮以对齐各行；aria-disabled 让不可移出的电脑仍能通过悬停和键盘聚焦查看原因。 */}
            {member.kind === 'local' ? (
              <Tip text={t('providerGroup.member.removeLocalBlocked')}>
                <button
                  type="button"
                  aria-disabled="true"
                  aria-label={t('providerGroup.member.moreAria', { name: label })}
                  className={cn(MEMBER_MORE_BUTTON, 'cursor-default opacity-40')}
                >
                  <MoreHorizontal size={18} />
                </button>
              </Tip>
            ) : (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Tip text={t('providerGroup.member.moreAria', { name: label })}>
                    <button
                      type="button"
                      aria-label={t('providerGroup.member.moreAria', { name: label })}
                      className={cn(MEMBER_MORE_BUTTON, 'transition-colors hover:bg-[var(--surface-hover)]')}
                    >
                      <MoreHorizontal size={18} />
                    </button>
                  </Tip>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem variant="danger" disabled={disabled} onClick={() => onRemove(label)}>
                    <CircleMinus size={18} className="mr-2.5" />
                    {t('providerGroup.member.remove')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>
      </div>
      {quotaOpen && (
        <GroupMemberQuota
          id={quotaId}
          target={groupMemberQuotaTarget(member, ownerDeviceId, selfDeviceId)}
          offline={status?.state === 'offline'}
        />
      )}
      {quotaOpen && reshare && <GroupMemberReshare summary={reshare} owner={ownerName ?? ''} />}
    </div>
  );
}
