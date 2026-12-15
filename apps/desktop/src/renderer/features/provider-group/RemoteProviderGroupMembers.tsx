import { ChevronRight, Monitor } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  isDeviceLinkDirectoryStopped,
  isDeviceLinkPermissionDeniedError,
} from '@/features/device-link/deviceLinkDirectoryGuard';
import { isWindowHidden } from '@/lib/hiddenAnimationGate';
import { cn } from '@/lib/utils';

import { readProviderGroupAppVersion } from '../../../shared/providerGroup';
import type {
  ProviderGroupConfig,
  ProviderGroupMember,
  ProviderGroupMemberStatus,
  ProviderGroupView,
} from '../../../shared/providerGroup';
import { providerShareComputerName, useProviderShareOwnerNameOf } from '../provider-share/providerShareNames';
import { GroupMemberQuota, groupMemberQuotaTarget } from './GroupMemberQuota';
import { GroupMemberDetailsButton, GroupMemberVersion } from './GroupMemberVersion';
import {
  groupProviderGroupItems,
  memberStatusText,
  providerGroupAccountName,
  providerGroupDeviceVersion,
  useProviderGroupQuotaExpansion,
} from './providerGroupPresentation';

const REFRESH_INTERVAL_MS = 15_000;

interface ViewRequestStart {
  wall: number;
  mono: number;
}

interface ViewBudget {
  wallUntil: number;
  monoUntil: number;
}

function viewBudget(view: ProviderGroupView, startedAt: ViewRequestStart): ViewBudget | undefined {
  const remaining = view.providerContinuity?.remainingMs;
  if (typeof remaining !== 'number' || !Number.isFinite(remaining)) return undefined;
  return {
    wallUntil: startedAt.wall + remaining,
    monoUntil: startedAt.mono + remaining,
  };
}

function budgetRemainingMs(budget: ViewBudget): number {
  return Math.max(0, Math.min(budget.wallUntil - Date.now(), budget.monoUntil - performance.now()));
}

function budgetExpired(budget: ViewBudget): boolean {
  return Date.now() >= budget.wallUntil || performance.now() >= budget.monoUntil;
}

interface MemberSnapshot {
  status: ProviderGroupMemberStatus;
  budget?: ViewBudget;
  expired: boolean;
}

function liveSnapshot(snapshot: MemberSnapshot | undefined) {
  if (snapshot?.budget && budgetExpired(snapshot.budget)) snapshot.expired = true;
  return snapshot && !snapshot.expired ? snapshot.status : undefined;
}

async function readMemberStatuses(
  deviceId: string,
  providerId: string,
  members: ProviderGroupMember[],
  snapshots: Map<string, MemberSnapshot>,
  canApply: () => boolean,
  changed: () => void,
  onReadFailure: () => void,
) {
  const keys = new Set(members.map(member => member.key));
  for (const key of snapshots.keys()) if (!keys.has(key)) snapshots.delete(key);
  const queue = Array.from(keys, memberKey => ({ memberKey, details: !!liveSnapshot(snapshots.get(memberKey)) }));
  queue.sort((a, b) => Number(a.details) - Number(b.details));
  let nextJob = 0;
  const worker = async () => {
    while (canApply() && nextJob < queue.length) {
      const job = queue[nextJob++]!;
      const start = { wall: Date.now(), mono: performance.now() };
      try {
        const row = await window.electronAPI.providerGroup.command({
          action: 'remote-view', deviceId, providerId,
          display: { memberKey: job.memberKey, ...(job.details ? { details: true } : {}) },
        });
        if (!canApply()) return;
        const status = row.members.find(member => member.key === job.memberKey);
        if (status && !row.providerContinuity?.stale) {
          snapshots.set(job.memberKey, { status, budget: viewBudget(row, start), expired: false });
          if (!job.details) queue.push({ ...job, details: true });
        } else {
          snapshots.delete(job.memberKey);
        }
      } catch {
        if (!canApply()) return;
        snapshots.delete(job.memberKey);
        onReadFailure();
      }
      changed();
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
}

function useRemoteProviderGroupView(deviceId: string, providerId: string) {
  const [view, setView] = useState<ProviderGroupView | null>(null);
  const [retired, setRetired] = useState(false);
  const [versions, setVersions] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [failed, setFailed] = useState(false);
  const [memberFailed, setMemberFailed] = useState(false);
  const seq = useRef(0);
  const inFlight = useRef(false);
  const directoryStoppedRef = useRef(false);
  const directoryPermissionDeniedRef = useRef(false);
  const statusRevisionRef = useRef(0);
  const snapshots = useRef(new Map<string, MemberSnapshot>());
  const [revision, setRevision] = useState(0);
  const changed = useCallback(() => setRevision(value => value + 1), []);

  useEffect(() => {
    let remaining = Infinity;
    for (const snapshot of snapshots.current.values()) {
      if (snapshot.budget && !snapshot.expired) remaining = Math.min(remaining, budgetRemainingMs(snapshot.budget));
    }
    if (Number.isFinite(remaining)) {
      const timer = setTimeout(() => {
        for (const snapshot of snapshots.current.values()) liveSnapshot(snapshot);
        changed();
      }, remaining);
      return () => clearTimeout(timer);
    }
  }, [revision, changed]);
  const expiry = useRef<{
    token: number;
    timer: ReturnType<typeof setTimeout> | null;
    wallUntil: number | null;
    monoUntil: number | null;
    expired: boolean;
  }>({ token: 0, timer: null, wallUntil: null, monoUntil: null, expired: false });

  const clearExpiry = useCallback(() => {
    expiry.current.token += 1;
    if (expiry.current.timer !== null) clearTimeout(expiry.current.timer);
    expiry.current.timer = null;
    expiry.current.wallUntil = null;
    expiry.current.monoUntil = null;
    expiry.current.expired = false;
  }, []);

  const viewExpired = () => {
    const row = expiry.current;
    if (row.expired) return true;
    if (row.wallUntil === null || row.monoUntil === null) return false;
    if (Date.now() < row.wallUntil && performance.now() < row.monoUntil) return false;
    row.expired = true;
    return true;
  };

  const reload = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    const current = ++seq.current;
    const owner = getDataOwnerGeneration();
    const requestedAt = { wall: Date.now(), mono: performance.now() };
    const canApply = () => current === seq.current && isDataOwnerGenerationCurrent(owner);
    const statusRevAtStart = statusRevisionRef.current;
    const canMutateDirectoryGate = () => canApply() && statusRevAtStart === statusRevisionRef.current;
    const readVersions = async () => {
      if (directoryStoppedRef.current || directoryPermissionDeniedRef.current) return;
      if (await isDeviceLinkDirectoryStopped()) {
        if (!canMutateDirectoryGate()) return;
        directoryStoppedRef.current = true;
        setVersions(new Map());
        return;
      }
      if (!canMutateDirectoryGate()) return;
      try {
        const { devices } = await window.electronAPI.deviceLink.listDevices();
        if (!canMutateDirectoryGate()) return;
        const next = new Map<string, string>();
        for (const device of devices) {
          const version = readProviderGroupAppVersion(device.appVersion);
          if (version) next.set(device.deviceId, version);
        }
        setVersions(next);
      } catch (err) {
        if (!canMutateDirectoryGate()) return;
        if (isDeviceLinkPermissionDeniedError(err)) {
          directoryPermissionDeniedRef.current = true;
        }
        setVersions(new Map());
      }
    };
    void readVersions();
    try {
      const next = await window.electronAPI.providerGroup.command({ action: 'remote-view', deviceId, providerId, display: 'roster' });
      if (!canApply()) return;
      setMemberFailed(false);
      setView(next);
      setFailed(false);
      clearExpiry();
      const budget = viewBudget(next, requestedAt);
      if (budget) {
        expiry.current.wallUntil = budget.wallUntil;
        expiry.current.monoUntil = budget.monoUntil;
        expiry.current.expired = budgetExpired(budget);
        setRetired(expiry.current.expired);
        const remainingMs = budgetRemainingMs(budget);
        if (!expiry.current.expired && remainingMs > 0) {
          const token = expiry.current.token;
          expiry.current.timer = setTimeout(() => {
            if (expiry.current.token !== token || !isDataOwnerGenerationCurrent(owner)) return;
            expiry.current.timer = null;
            expiry.current.expired = true;
            setRetired(true);
          }, remainingMs);
        }
      } else {
        setRetired(false);
      }
      if (!next.rosterOnly || !next.config || next.providerContinuity?.stale || (budget && budgetExpired(budget))) {
        snapshots.current.clear();
        return;
      }
      await readMemberStatuses(deviceId, providerId, next.config.members, snapshots.current,
        () => canApply() && (!budget || !budgetExpired(budget)), changed, () => setMemberFailed(true));
    } catch {
      if (!canApply()) return;
      setFailed(true);
      snapshots.current.clear();
    } finally {
      if (current === seq.current) inFlight.current = false;
    }
  }, [deviceId, providerId, clearExpiry, changed]);

  useEffect(() => {
    clearExpiry();
    snapshots.current.clear();
    inFlight.current = false;
    directoryStoppedRef.current = false;
    directoryPermissionDeniedRef.current = false;
    statusRevisionRef.current += 1;
    setMemberFailed(false);
    setView(null);
    setRetired(false);
    setVersions(new Map());
    setFailed(false);
    let windowHidden = isWindowHidden();
    let timer: number | undefined;
    const syncVisibility = () => {
      if (windowHidden || document.visibilityState === 'hidden') {
        if (timer === undefined) return;
        window.clearInterval(timer);
        timer = undefined;
        seq.current += 1;
        inFlight.current = false;
      } else if (timer === undefined) {
        timer = window.setInterval(() => void reload(), REFRESH_INTERVAL_MS);
        void reload();
      }
    };
    const offHidden = window.electronAPI.onWindowHiddenChange?.(hidden => {
      windowHidden = hidden;
      syncVisibility();
    });
    const offStatus = window.electronAPI.deviceLink?.onStatusChanged?.((p) => {
      if (
        p.dataPathChangedDeviceId &&
        p.status !== 'stopped' &&
        !directoryStoppedRef.current &&
        !directoryPermissionDeniedRef.current
      ) {
        return;
      }
      statusRevisionRef.current += 1;
      if (p.status === 'stopped') {
        directoryStoppedRef.current = true;
        setVersions(new Map());
        return;
      }
      const wasBlocked = directoryStoppedRef.current || directoryPermissionDeniedRef.current;
      directoryStoppedRef.current = false;
      directoryPermissionDeniedRef.current = false;
      if ((p.status === 'online' || wasBlocked) && !windowHidden && document.visibilityState !== 'hidden') {
        void reload();
      }
    });
    const offOwner = subscribeDataOwnerGeneration(() => {
      seq.current += 1;
      inFlight.current = false;
      statusRevisionRef.current += 1;
      directoryStoppedRef.current = false;
      directoryPermissionDeniedRef.current = false;
      setVersions(new Map());
    });
    document.addEventListener('visibilitychange', syncVisibility);
    syncVisibility();
    return () => {
      offHidden?.();
      offStatus?.();
      offOwner();
      document.removeEventListener('visibilitychange', syncVisibility);
      window.clearInterval(timer);
      clearExpiry();
      seq.current += 1;
    };
  }, [reload, clearExpiry]);

  const expired = retired || viewExpired();
  return { view, versions, failed, memberFailed, expired, snapshots: snapshots.current };
}

interface RemoteProviderGroupMembersProps {
  deviceId: string;
  providerId: string;
  config: ProviderGroupConfig;
}

export function RemoteProviderGroupMembers(props: RemoteProviderGroupMembersProps) {
  const scopeKey = JSON.stringify([props.deviceId, props.providerId]);
  return <RemoteProviderGroupMembersContent key={scopeKey} {...props} />;
}

function RemoteProviderGroupMembersContent({ deviceId, providerId, config }: RemoteProviderGroupMembersProps) {
  const { t } = useTranslation();
  const { view, versions, failed, memberFailed, expired, snapshots } = useRemoteProviderGroupView(deviceId, providerId);
  const roster = expired ? config : view?.config ?? config;
  const members = roster.members;
  const quota = useProviderGroupQuotaExpansion(roster, providerId, deviceId);
  const staleView = failed || expired || view?.providerContinuity?.stale === true;
  const statusOf = (member: ProviderGroupMember) => staleView
    ? undefined
    : view?.rosterOnly ? liveSnapshot(snapshots.get(member.key)) : view?.members.find((m) => m.key === member.key);
  const appVersionOf = (member: ProviderGroupMember) => member.kind === 'local' ? versions.get(deviceId)
    : member.kind === 'device' && member.agentDeviceId ? versions.get(member.agentDeviceId) : undefined;
  return (
    <section
      data-testid="remote-provider-group-members"
      className="shrink-0 border-t px-5 py-3"
      style={{ borderColor: 'var(--settings-theme-card-border)' }}
    >
      <h3 className="pb-2 text-13 font-medium" style={{ color: 'var(--settings-section-title)' }}>
        {t('settings.providers.remote.groupMembersTitle')}
      </h3>
      <div className="overflow-hidden rounded-lg border border-[var(--settings-theme-card-border)]">
        {groupProviderGroupItems(members).map((device, index) => {
          const row = (member: ProviderGroupMember, account?: number) => (
            <MemberRow
              key={member.key}
              member={member}
              quotaOpen={quota.isOpen(member.key)}
              onToggleQuota={() => quota.toggle(member.key)}
              status={statusOf(member)}
              appVersion={appVersionOf(member)}
              first={index === 0}
              account={account}
              ownerDeviceId={deviceId}
            />
          );
          if (device.items.length === 1) return row(device.items[0]);
          return (
            <div
              key={device.key}
              data-testid="remote-provider-group-device"
              className={cn(index > 0 && 'border-t border-[var(--settings-theme-card-border)]')}
            >
              <DeviceHeader
                members={device.items}
                statuses={device.items.map(statusOf)}
                appVersions={device.items.map(appVersionOf)}
              />
              {device.items.map((member, accountIndex) => row(member, accountIndex + 1))}
            </div>
          );
        })}
      </div>
      {(failed || memberFailed) && (
        <p className="mt-2 text-12 leading-[1.5] text-[var(--text-tertiary)]">
          {t('settings.providers.remote.groupMembersFailed')}
        </p>
      )}
    </section>
  );
}

type VersionStatus = Pick<ProviderGroupMemberStatus, 'appVersion' | 'guestSupport'>;

function withAppVersion(
  status: ProviderGroupMemberStatus | undefined,
  appVersion: string | undefined,
): VersionStatus | undefined {
  return status?.appVersion ? status : appVersion ? { ...status, appVersion } : status;
}

function useMemberNames(member: ProviderGroupMember, status: ProviderGroupMemberStatus | undefined) {
  const { t } = useTranslation();
  const ownerNameOf = useProviderShareOwnerNameOf();
  const ownerName = member.kind === 'share' ? (status?.ownerName ?? ownerNameOf(member.agentDeviceId)) : null;
  const label = member.kind === 'share'
    ? providerShareComputerName(t, ownerName)
    : (status?.label ?? member.label ?? member.key);
  const source = member.kind === 'local'
    ? t('providerGroup.member.sourceGroupOwner')
    : member.kind === 'device'
      ? t('providerGroup.member.sourceDevice')
      : t('providerGroup.member.sourceShare', { name: ownerName ?? '' });
  return { label, source };
}

function DeviceHeader({
  members,
  statuses,
  appVersions,
}: {
  members: readonly ProviderGroupMember[];
  statuses: readonly (ProviderGroupMemberStatus | undefined)[];
  appVersions: readonly (string | undefined)[];
}) {
  const { t } = useTranslation();
  const { label, source } = useMemberNames(members[0], statuses.find((status) => status != null));
  const version = providerGroupDeviceVersion(statuses.map((status, index) => withAppVersion(status, appVersions[index])));
  return (
    <div data-testid="remote-provider-group-device-header" className="flex items-center gap-3 px-3 py-2.5">
      <span
        aria-hidden="true"
        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]"
      >
        <Monitor size={14} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 flex-wrap items-baseline gap-2 text-13">
          <span className="truncate font-medium text-[var(--text-primary)]">{label}</span>
          <GroupMemberVersion status={version} />
          <span className="text-12 text-[var(--text-secondary)]">{source}</span>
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
  quotaOpen,
  onToggleQuota,
  status,
  appVersion,
  first,
  account,
  ownerDeviceId,
}: {
  member: ProviderGroupMember;
  quotaOpen: boolean;
  onToggleQuota: () => void;
  status: ProviderGroupMemberStatus | undefined;
  appVersion?: string;
  first: boolean;
  account?: number;
  ownerDeviceId: string;
}) {
  const { t, i18n } = useTranslation();
  const { label, source } = useMemberNames(member, status);
  const accountName = account === undefined
    ? null
    : providerGroupAccountName(member, status) ?? t('providerGroup.member.accountFallback', { index: account });
  const unreachableHere = status?.unreachableHere === true;
  const ready = !unreachableHere && (status?.state === 'available' || status?.state === 'full');
  const quotaExhausted = !unreachableHere && status?.state === 'cooling' && status.usageLimit != null;
  const running = status?.running ?? 0;
  const appendRunning = running > 0 && status != null
    && (unreachableHere || (status.state !== 'available' && status.state !== 'full'));
  const quotaId = useId();
  const selfDeviceId = useOptionalAuthDeviceId();
  const versionStatus = withAppVersion(status, appVersion);
  const content = (
    <>
      {accountName === null && (
        <span
          aria-hidden="true"
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]"
        >
          <Monitor size={14} />
        </span>
      )}
      <span className={cn('flex min-w-0 flex-1 flex-col gap-0.5', member.paused && 'opacity-60')}>
        <span className="flex min-w-0 flex-wrap items-baseline gap-2 text-13">
          <span className="truncate font-medium text-[var(--text-primary)]">{accountName ?? label}</span>
          {accountName === null && <GroupMemberVersion status={versionStatus} />}
          {accountName === null && <span className="text-12 text-[var(--text-secondary)]">{source}</span>}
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
            <span className="min-w-0">
              {unreachableHere
                ? t('providerGroup.member.status.unreachableHere')
                : memberStatusText(t, status, i18n.language)}
            </span>
          </span>
          {appendRunning && (
            <>
              <span aria-hidden="true">·</span>
              <span className="[font-variant-numeric:tabular-nums]">
                {t('providerGroup.member.runningCount', { count: running })}
              </span>
            </>
          )}
        </span>
      </span>
    </>
  );
  return (
    <div
      data-testid="remote-provider-group-member"
      data-member-state={status?.state ?? 'loading'}
      data-unreachable-here={unreachableHere || undefined}
      className={cn(accountName === null && !first && 'border-t border-[var(--settings-theme-card-border)]')}
    >
      <GroupMemberDetailsButton
        status={versionStatus}
        type="button"
        aria-expanded={quotaOpen}
        aria-controls={quotaOpen ? quotaId : undefined}
        onClick={onToggleQuota}
        className={cn(
          'group flex w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
          accountName === null ? 'items-center gap-3 px-3 py-2.5' : 'pl-3',
        )}
      >
        {accountName === null ? content : (
          <>
            <span aria-hidden="true" className="w-7 shrink-0" />
            <span className="ml-3 flex min-w-0 flex-1 items-center gap-3 border-t border-[var(--settings-theme-card-border)] py-2.5 pr-3">
              {content}
            </span>
          </>
        )}
      </GroupMemberDetailsButton>
      {quotaOpen && (
        <GroupMemberQuota
          id={quotaId}
          inset="pl-9"
          target={groupMemberQuotaTarget(member, ownerDeviceId, selfDeviceId)}
          offline={status?.state === 'offline'}
        />
      )}
    </div>
  );
}
