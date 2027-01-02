import { ArrowUpRight } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  SettingsCard,
  SettingsRow,
  SettingsSection,
} from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { useOptionalAuthUser } from '@/contexts/AuthContext';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { deviceDisplayName } from '@/lib/deviceName';
import { toast } from '@/lib/toast';
import { mapIpcErrorToIpcAwareKey } from './custodyErrorKey';
import type { ProviderShareCustodyView } from '../../../shared/providerShareCustody';
import type { ProviderShareGate } from './providerShareFormat';

export function ProviderShareCustodySection({
  providerId,
  providerName,
  gate,
  deviceId,
  selfDeviceName,
  existingMembersCount,
  onCustodyChanged,
}: {
  providerId: string;
  providerName: string;
  gate: ProviderShareGate;
  deviceId?: string;
  selfDeviceName: string | null;
  existingMembersCount?: number;
  onCustodyChanged?: () => void;
}) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const descriptionId = useId();
  const user = useOptionalAuthUser();
  const isOrgMember = user?.membershipKind === 'org';
  const owner = getDataOwnerGeneration();
  const [view, setView] = useState<ProviderShareCustodyView | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const viewOwner = useRef(owner);
  const currentView = isDataOwnerGenerationCurrent(viewOwner.current) ? view : null;
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const confirmingRef = useRef(false);
  const confirmAbortRef = useRef<AbortController | null>(null);
  const readingRef = useRef(false);
  const sequence = useRef(0);
  const writes = useRef(0);

  const load = useCallback(async (force = false) => {
    if (!isOrgMember) return;
    if ((readingRef.current && !force) || saving.current) return;
    readingRef.current = true;
    setLoading(true);
    const generation = force ? ++sequence.current : sequence.current;
    const write = writes.current;
    try {
      const next = await window.electronAPI.providerShare.command({
        action: 'get-custody',
        providerId,
      });
      if (
        generation !== sequence.current
        || write !== writes.current
        || !isDataOwnerGenerationCurrent(owner)
      ) {
        return;
      }
      viewOwner.current = owner;
      setView(next);
      setLoadFailed(false);
    } catch {
      if (
        generation !== sequence.current
        || write !== writes.current
        || !isDataOwnerGenerationCurrent(owner)
      ) {
        return;
      }
      setLoadFailed(true);
    } finally {
      readingRef.current = false;
      if (generation === sequence.current && isDataOwnerGenerationCurrent(owner)) {
        setLoading(false);
      }
    }
  }, [isOrgMember, owner, providerId]);

  useEffect(() => {
    if (!isOrgMember) {
      sequence.current += 1;
      confirmAbortRef.current?.abort();
      confirmAbortRef.current = null;
      setView(null);
      setLoadFailed(false);
      return;
    }
    sequence.current += 1;
    setView(null);
    setLoadFailed(false);
    void load();
    const off = window.electronAPI.providerShare.onOwnedChanged(() => {
      void load();
    });
    return () => {
      sequence.current += 1;
      confirmAbortRef.current?.abort();
      confirmAbortRef.current = null;
      off();
    };
  }, [isOrgMember, load]);

  if (!isOrgMember) return null;

  if (!currentView) {
    if (!loadFailed) return null;
    return (
      <SettingsSection
        className="mt-6 shrink-0"
        testId="provider-share-custody"
        headingLevel={3}
        title={t('providerShare.custody.title')}
      >
        <SettingsCard>
          <SettingsRow
            title={t('providerShare.custody.rowTitle')}
            hint={<span id={descriptionId}>{t('providerShare.custody.loadFailed')}</span>}
            trailing={
              <Button
                variant="secondary"
                size="sm"
                compact
                disabled={loading}
                data-testid="provider-share-custody-retry"
                onClick={() => void load(true)}
              >
                {t('providerShare.custody.retry')}
              </Button>
            }
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (currentView.enabled !== true) return null;

  const isRemote = Boolean(deviceId);
  const legacyBlocked = !isRemote && currentView.legacyAllowed === false;
  const activeItem = !isRemote && currentView.item?.status === 'active' ? currentView.item : null;
  const remoteDeviceLabel = isRemote ? deviceDisplayName(deviceId ?? '', selfDeviceName) : '';

  const summaryHint = isRemote
    ? t('providerShare.custody.remoteOnlyHint', { deviceName: remoteDeviceLabel })
    : activeItem
      ? activeItem.collaboratorsCount > 1 && activeItem.collaboratorPreview[0]
        ? t('providerShare.custody.activeSummaryMany', {
            name: activeItem.collaboratorPreview[0].displayName,
            count: activeItem.collaboratorsCount,
          })
        : activeItem.collaboratorsCount === 1 && activeItem.collaboratorPreview[0]
          ? t('providerShare.custody.activeSummaryOne', {
              name: activeItem.collaboratorPreview[0].displayName,
            })
          : t('providerShare.custody.activeSummaryEmpty')
      : legacyBlocked
        ? t('providerShare.custody.legacyDisabledHint')
        : t('providerShare.custody.disabledHint');

  const toggle = async (nextEnabled: boolean) => {
    if (isRemote || saving.current || confirmingRef.current) return;
    const toggleOwner = getDataOwnerGeneration();
    if (!isDataOwnerGenerationCurrent(owner) || !isDataOwnerGenerationCurrent(toggleOwner)) return;
    const generation = sequence.current;
    if (!nextEnabled) {
      confirmAbortRef.current?.abort();
      const controller = new AbortController();
      confirmAbortRef.current = controller;
      confirmingRef.current = true;
      let ok = false;
      try {
        ok = await confirm(
          {
            title: t('providerShare.custody.stopConfirm.title', { provider: providerName }),
            description: t('providerShare.custody.stopConfirm.description'),
            confirmText: t('providerShare.custody.stopConfirm.confirm'),
            confirmVariant: 'destructive',
          },
          controller.signal,
        );
      } finally {
        confirmingRef.current = false;
        if (confirmAbortRef.current === controller) {
          confirmAbortRef.current = null;
        }
      }
      if (
        !ok
        || controller.signal.aborted
        || generation !== sequence.current
        || !isDataOwnerGenerationCurrent(toggleOwner)
        || saving.current
      ) {
        return;
      }
    }
    saving.current = true;
    writes.current += 1;
    setBusy(true);
    let failed = false;
    try {
      const next = await window.electronAPI.providerShare.command({
        action: 'set-custody',
        providerId,
        enabled: nextEnabled,
      });
      if (generation === sequence.current && isDataOwnerGenerationCurrent(toggleOwner)) {
        viewOwner.current = toggleOwner;
        setView(next);
        setLoadFailed(false);
        onCustodyChanged?.();
      }
    } catch (error) {
      failed = true;
      if (generation === sequence.current && isDataOwnerGenerationCurrent(toggleOwner)) {
        toast.error(t(mapIpcErrorToIpcAwareKey(error, nextEnabled ? 'enable' : 'disable')));
      }
    } finally {
      saving.current = false;
      if (generation === sequence.current && isDataOwnerGenerationCurrent(toggleOwner)) {
        setBusy(false);
      }
    }
    if (failed && generation === sequence.current && isDataOwnerGenerationCurrent(toggleOwner)) {
      void load(true);
    }
  };

  const openConsole = async () => {
    const url = currentView.consoleUrl;
    if (!url) {
      toast.error(t('providerShare.custody.openConsoleFailed'));
      return;
    }
    const generation = sequence.current;
    const openOwner = getDataOwnerGeneration();
    try {
      const result = await window.electronAPI.openExternal(url);
      if (result && result.success === false && generation === sequence.current && isDataOwnerGenerationCurrent(openOwner)) {
        toast.error(t('providerShare.custody.openConsoleFailed'));
      }
    } catch {
      if (generation === sequence.current && isDataOwnerGenerationCurrent(openOwner)) {
        toast.error(t('providerShare.custody.openConsoleFailed'));
      }
    }
  };

  return (
    <SettingsSection
      className="mt-6 shrink-0"
      testId="provider-share-custody"
      headingLevel={3}
      title={t('providerShare.custody.title')}
    >
      <SettingsCard>
        <SettingsRow
          title={t('providerShare.custody.rowTitle')}
          hint={
            <span id={descriptionId} className="flex flex-col gap-1">
              <span>{summaryHint}</span>
              {!isRemote && !activeItem && !legacyBlocked && (existingMembersCount ?? 0) > 0 && (
                <span data-testid="provider-share-custody-existing-members-hint">
                  {t('providerShare.custody.existingMembersHint', { count: existingMembersCount })}
                </span>
              )}
              {activeItem && legacyBlocked && (
                <span data-testid="provider-share-custody-legacy-warning">
                  {t('providerShare.custody.legacyDisabledActiveHint')}
                </span>
              )}
            </span>
          }
          trailing={
            isRemote ? undefined : (
              <Switch
                aria-describedby={descriptionId}
                aria-label={t('providerShare.custody.rowTitle')}
                checked={Boolean(activeItem)}
                disabled={busy || (!activeItem && (gate !== 'on' || legacyBlocked))}
                onCheckedChange={(checked) => void toggle(checked)}
              />
            )
          }
        />
        {activeItem && currentView.consoleUrl && (
          <div className="flex items-center justify-end border-t border-[var(--settings-theme-card-border)] px-4 py-2.5">
            <Button
              variant="secondary"
              size="sm"
              compact
              data-testid="provider-share-custody-open-console"
              onClick={() => void openConsole()}
            >
              {t('providerShare.custody.openConsole')}
              <ArrowUpRight size={14} aria-hidden="true" />
            </Button>
          </div>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}
