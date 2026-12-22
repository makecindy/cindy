import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Spinner } from '@/components/ui/spinner';
import {
  ProviderShareDialog,
  ProviderShareDialogFooter,
  ProviderShareDialogTitle,
} from '@/features/provider-share/ProviderShareDialog';
import { ProviderSharePasteDialog } from '@/features/provider-share/ProviderSharePasteDialog';
import { providerShareComputerName } from '@/features/provider-share/providerShareNames';
import { cn } from '@/lib/utils';
import { providerGroupManagementCommand } from './providerManagement';

import {
  PROVIDER_GROUP_DEFAULT_LIMIT,
  PROVIDER_GROUP_DEFAULT_WEIGHT,
  PROVIDER_GROUP_LOCAL_MEMBER_KEY,
  providerGroupPhysicalDeviceKey,
  type ProviderGroupCandidate,
  type ProviderGroupConfig,
  type ProviderGroupMember,
} from '../../../shared/providerGroup';
import { DEFAULT_ROUTE_STRATEGY } from '../../../shared/routeStrategy';
import { groupProviderGroupItems } from './providerGroupPresentation';
import { Checkbox } from '@/components/ui/checkbox';

type Tab = 'available' | 'link';

export function ProviderGroupAddDialog({
  providerId,
  providerName,
  config,
  deviceId,
  onSave,
  onClose,
}: {
  providerId: string;
  providerName: string;
  config: ProviderGroupConfig | null;
  deviceId?: string;
  onSave: (config: ProviderGroupConfig, success: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<Tab>('available');
  const [candidates, setCandidates] = useState<ProviderGroupCandidate[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    providerGroupManagementCommand({ action: 'candidates', providerId }, deviceId)
      .then((list) => {
        if (alive) setCandidates(list);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [providerId, deviceId]);

  const selectable = useMemo(() => (candidates ?? []).filter((c) => !c.blocked), [candidates]);

  const submit = async () => {
    const chosen = selectable.filter((c) => picked.has(c.key));
    if (chosen.length === 0) return;
    const added: ProviderGroupMember[] = chosen.map((c) => ({
      key: c.key,
      kind: c.kind,
      agentDeviceId: c.agentDeviceId,
      providerId: c.providerId,
      label: c.label,
      providerName: c.providerName,
      ...(c.hostDeviceId ? { hostDeviceId: c.hostDeviceId } : {}),
      limit: PROVIDER_GROUP_DEFAULT_LIMIT,
      weight: PROVIDER_GROUP_DEFAULT_WEIGHT,
      paused: false,
    }));
    const base: ProviderGroupConfig = config ?? {
      strategy: DEFAULT_ROUTE_STRATEGY,
      autoSwitch: true,
      members: [{
        key: PROVIDER_GROUP_LOCAL_MEMBER_KEY,
        kind: 'local',
        agentDeviceId: null,
        providerId,
        providerName,
        limit: PROVIDER_GROUP_DEFAULT_LIMIT,
        weight: PROVIDER_GROUP_DEFAULT_WEIGHT,
        paused: false,
      }],
    };
    const present = new Set(base.members.map(providerGroupPhysicalDeviceKey));
    const devices = new Set(added.map(providerGroupPhysicalDeviceKey));
    const newComputers = devices.size === added.length && [...devices].every((key) => !present.has(key));
    setSaving(true);
    try {
      const saved = await onSave(
        { ...base, members: [...base.members, ...added] },
        t(newComputers ? 'providerGroup.toast.added' : 'providerGroup.toast.addedAccounts', {
          count: added.length,
          provider: providerName,
        }),
      );
      if (saved) onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <ProviderShareDialog open onOpenChange={(open) => { if (!open) onClose(); }} busy={saving} maxWidth={520} testId="provider-group-add-dialog">
        <ProviderShareDialogTitle>{t('providerGroup.add.title', { provider: providerName })}</ProviderShareDialogTitle>
        <div className="mt-4">
          <SegmentedControl
            value={tab}
            onValueChange={(next: Tab) => setTab(next)}
            aria-label={t('providerGroup.add.sourceAria')}
            options={[
              { value: 'available', label: t('providerGroup.add.tabAvailable') },
              { value: 'link', label: t('providerGroup.add.tabLink') },
            ]}
          />
        </div>

        {tab === 'available' ? (
          <>
            <p className="mt-3 text-13 leading-[1.5] text-[var(--confirm-desc)]">
              {t('providerGroup.add.availableDescription')}
            </p>
            <div className="mt-3 overflow-y-auto overscroll-contain rounded-xl border border-[var(--border-default)]">
              {candidates === null && !failed ? (
                <div className="flex items-center justify-center gap-2 px-4 py-7 text-13 text-[var(--text-secondary)]">
                  <Spinner size={14} aria-hidden />
                  {t('providerGroup.add.loading')}
                </div>
              ) : failed ? (
                <p className="px-4 py-7 text-center text-13 text-[var(--text-secondary)]">{t('providerGroup.add.loadFailed')}</p>
              ) : (candidates ?? []).length === 0 ? (
                <p className="px-4 py-7 text-center text-13 leading-[1.5] text-[var(--text-secondary)]">
                  {t('providerGroup.add.empty', { provider: providerName })}
                </p>
              ) : (
                groupProviderGroupItems(candidates ?? []).map((device, index) => {
                  const first = device.items[0];
                  const computer = first.kind === 'share' ? providerShareComputerName(t, first.ownerName) : first.label;
                  const source = first.kind === 'device'
                    ? t('providerGroup.member.sourceDevice')
                    : t('providerGroup.member.sourceShare', { name: first.ownerName ?? '' });
                  const divider = index > 0 && 'border-t border-[var(--border-default)]';
                  const toggle = (key: string) =>
                    setPicked((current) => {
                      const next = new Set(current);
                      if (next.has(key)) next.delete(key);
                      else next.add(key);
                      return next;
                    });
                  if (device.items.length === 1) {
                    return (
                      <CandidateRow
                        key={first.key}
                        candidate={first}
                        checked={first.blocked === 'member' || picked.has(first.key)}
                        disabled={saving}
                        title={computer}
                        detail={[source, first.providerName]}
                        onToggle={() => toggle(first.key)}
                        className={divider}
                      />
                    );
                  }
                  return (
                    <div key={device.key} data-testid="provider-group-candidate-device" className={cn(divider)}>
                      <div className="flex items-center gap-3 px-4 py-2.5">
                        <span aria-hidden="true" className="w-5 shrink-0" />
                        <span className="flex min-w-0 flex-col">
                          <span className="truncate text-13 font-medium text-[var(--text-primary)]">{computer}</span>
                          <span className="truncate text-12 text-[var(--text-secondary)]">
                            {[source, t('providerGroup.member.accountCount', { count: device.items.length })].join(' · ')}
                          </span>
                        </span>
                      </div>
                      {device.items.map((candidate) => (
                        <CandidateRow
                          key={candidate.key}
                          nested
                          candidate={candidate}
                          checked={candidate.blocked === 'member' || picked.has(candidate.key)}
                          disabled={saving}
                          title={candidate.providerName}
                          detail={[]}
                          onToggle={() => toggle(candidate.key)}
                        />
                      ))}
                    </div>
                  );
                })
              )}
            </div>
            <ProviderShareDialogFooter>
              <Button variant="secondary" size="md" disabled={saving} onClick={onClose}>
                {t('providerGroup.add.cancel')}
              </Button>
              <Button
                variant="cta"
                size="md"
                loading={saving}
                disabled={saving || selectable.every((c) => !picked.has(c.key))}
                onClick={() => void submit()}
              >
                {t('providerGroup.add.confirm')}
              </Button>
            </ProviderShareDialogFooter>
          </>
        ) : (
          <>
            <p className="mt-3 text-13 leading-[1.5] text-[var(--confirm-desc)]">
              {deviceId
                ? t('providerGroup.add.remoteLinkDescription')
                : t('providerGroup.add.linkDescription', { provider: providerName })}
            </p>
            <ProviderShareDialogFooter>
              <Button variant="secondary" size="md" onClick={onClose}>
                {t('providerGroup.add.cancel')}
              </Button>
              <Button variant="cta" size="md" disabled={Boolean(deviceId)} onClick={() => setPasteOpen(true)}>
                {t('providerGroup.add.pasteLink')}
              </Button>
            </ProviderShareDialogFooter>
          </>
        )}
      </ProviderShareDialog>
      {pasteOpen && !deviceId && (
        <ProviderSharePasteDialog
          onClose={() => {
            setPasteOpen(false);
            onClose();
          }}
        />
      )}
    </>
  );
}

function CandidateRow({
  candidate,
  nested = false,
  checked,
  disabled,
  title,
  detail,
  onToggle,
  className,
}: {
  candidate: ProviderGroupCandidate;
  nested?: boolean;
  checked: boolean;
  disabled: boolean;
  title: string;
  detail: readonly string[];
  onToggle: () => void;
  className?: string | false;
}) {
  const { t } = useTranslation();
  const member = candidate.blocked === 'member';
  const lines = [...detail, member ? t('providerGroup.add.alreadyMember') : null].filter(Boolean);
  const content = (
    <>
      <span className="flex size-5 shrink-0 items-center justify-center">
        <Checkbox checked={checked} disabled={member || disabled} onChange={onToggle} />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-13 text-[var(--text-primary)]">{title}</span>
        {lines.length > 0 && (
          <span className="truncate text-12 text-[var(--text-secondary)]">{lines.join(' · ')}</span>
        )}
      </span>
    </>
  );
  return (
    <label
      data-testid="provider-group-candidate"
      className={cn(
        'flex w-full text-left transition-colors',
        member ? 'cursor-default opacity-60' : 'cursor-pointer hover:bg-sidebar-item-hover',
        nested ? 'pl-4' : 'items-center gap-3 px-4 py-2.5',
        className,
      )}
    >
      {nested ? (
        <>
          <span aria-hidden="true" className="w-5 shrink-0" />
          <span className="ml-3 flex min-w-0 flex-1 items-center gap-3 border-t border-[var(--border-default)] py-2.5 pr-4">
            {content}
          </span>
        </>
      ) : content}
    </label>
  );
}
