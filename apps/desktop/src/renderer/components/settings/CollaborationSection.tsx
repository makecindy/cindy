import { BotRotationSettingsCard, type RotationDraft } from './BotRotationSettingsCard';
import type { BotRotationSettings } from '../../../shared/botRotationSettings';
import { collaborationSettings } from './CollaborationSection.settings-search';

import { useState, useEffect, useId, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { DEFAULT_ORCA_COLLABORATION_SETTINGS, type OrcaCollaborationSettings, type OrcaRemoteWorkerDefault } from '@cindy/maker-shared/orca-team';
import { RemoteWorkerModelField } from './RemoteWorkerModelField';
import { toast } from '@/lib/toast';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { useOrcaPeerCollabSettings } from '@/features/cc-agent/useOrcaPeerCollabSettings';
import { DefaultOverrideControls } from './DefaultOverrideControls';
import { SettingsTextInput } from './SettingsTextInput';

interface CollaborationSettings extends OrcaCollaborationSettings {
  isCustomized?: boolean;
  botRotation?: BotRotationSettings;
}

type WorkerLimitKey = 'workerSoftLimit' | 'workerHardLimit';
type CollaborationSettingKey = WorkerLimitKey | 'workerIdleReleaseMinutes';

function WorkerLimitInput({ id, setting, settings, persist, resetControls }: {
  id: string;
  setting: WorkerLimitKey;
  settings: CollaborationSettings;
  persist: (key: WorkerLimitKey, value: number) => void;
  resetControls: React.RefObject<HTMLDivElement | null>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const min = setting === 'workerSoftLimit' ? 1 : settings.workerSoftLimit;
  const max = setting === 'workerSoftLimit' ? settings.workerHardLimit : 20;
  const commit = (raw: number) => {
    setDraft(null);
    if (!Number.isInteger(raw) || raw <= 0) return;
    const value = Math.max(min, Math.min(max, raw));
    if (value !== settings[setting]) persist(setting, value);
  };

  return (
    <SettingsTextInput
      data-setting-id={collaborationSettings[setting].id}
      id={id}
      aria-describedby={`${id}-hint`}
      type="number"
      min={min}
      max={max}
      value={draft ?? String(settings[setting])}
      onChange={(text) => {
        const raw = Number(text);
        const canAppendDigit = raw * 10 <= max;
        if (!Number.isInteger(raw) || raw < min || canAppendDigit) setDraft(text);
        else commit(raw);
      }}
      onBlur={(event) => {
        if (resetControls.current?.contains(event.relatedTarget)) setDraft(null);
        else if (draft !== null) commit(Number(draft));
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') event.currentTarget.blur();
        if (event.key === 'Escape' && draft !== null) {
          event.stopPropagation();
          setDraft(null);
        }
      }}
      size="md"
      className="w-24 shrink-0"
    />
  );
}

export function CollaborationSection() {
  const { t } = useTranslation();
  const translate = useRef(t);
  translate.current = t;
  const [settings, setSettings] = useState<CollaborationSettings | null>(null);
  const [rotationDraft, setRotationDraft] = useState<RotationDraft>({});
  const peerCollab = useOrcaPeerCollabSettings(true);
  const peerCollabVisible = peerCollab.settings?.envMode === 'on';
  const peerCollabRefresh = peerCollab.refresh;
  useEffect(() => {
    if (!peerCollabVisible) return;
    const onFocus = () => { void peerCollabRefresh(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [peerCollabVisible, peerCollabRefresh]);
  const revision = useRef(0);
  const mounted = useRef(false);
  const latestKeyRequest = useRef<Partial<Record<CollaborationSettingKey | 'remoteWorkerModel' | 'botRotation', number>>>({});
  const lastResetRequest = useRef(0);
  const lastFailedRequest = useRef(0);
  const unreportedFailures = useRef(new Set<number>());
  const confirmed = useRef<{ request: number; settings: CollaborationSettings } | null>(null);
  const unconfirmed = useRef<number | null>(null);

  const confirm = useCallback((request: number, next: CollaborationSettings) => {
    if (confirmed.current && request < confirmed.current.request) return;
    confirmed.current = { request, settings: next };
    if (request === revision.current) {
      unconfirmed.current = null;
      setSettings(next);
    } else if (unconfirmed.current === revision.current) {
      setSettings(next);
    }
    const hasUnreported = request > lastResetRequest.current
      && [...unreportedFailures.current].some((failed) => failed < request && failed > lastResetRequest.current);
    if (hasUnreported) {
      unreportedFailures.current.clear();
      if (mounted.current) toast.error(translate.current('localAgent.saveFailed'));
    }
  }, []);

  const recover = useCallback(async (
    request: number,
    owner: ReturnType<typeof getDataOwnerGeneration>,
    errorKey: 'localAgent.saveFailed' | 'settings.defaults.restoreFailed',
  ) => {
    const current = () => request === revision.current && isDataOwnerGenerationCurrent(owner);
    if (!current()) return;
    lastFailedRequest.current = request;
    unreportedFailures.current.clear();
    toast.error(translate.current(errorKey));
    try {
      const saved = await window.electronAPI.localDb.orcaWorkflows.getCollaborationSettings();
      if (current()) confirm(request, saved as CollaborationSettings);
    } catch {
      if (!current()) return;
      unconfirmed.current = request;
      setSettings(confirmed.current?.settings ?? DEFAULT_ORCA_COLLABORATION_SETTINGS);
    }
  }, [confirm]);

  useEffect(() => {
    mounted.current = true;
    const owner = getDataOwnerGeneration();
    const request = revision.current;
    const current = () => request === revision.current && isDataOwnerGenerationCurrent(owner);
    void window.electronAPI.localDb.orcaWorkflows
      .getCollaborationSettings?.()
      .then((s) => {
        const c = s as CollaborationSettings;
        if (current() && c && typeof c.workerSoftLimit === 'number') confirm(request, c);
      })
      .catch(() => {
        if (current()) setSettings({ ...DEFAULT_ORCA_COLLABORATION_SETTINGS });
      });
    return () => {
      mounted.current = false;
      revision.current++;
    };
  }, [confirm]);

  const beginSave = (key: CollaborationSettingKey | 'remoteWorkerModel' | 'botRotation') => {
    const previous = latestKeyRequest.current[key];
    if (previous !== undefined) unreportedFailures.current.delete(previous);
    const request = ++revision.current;
    latestKeyRequest.current[key] = request;
    const owner = getDataOwnerGeneration();
    const fail = async () => {
      if (!mounted.current || !isDataOwnerGenerationCurrent(owner)) return;
      if (request === revision.current) {
        await recover(request, owner, 'localAgent.saveFailed');
        return;
      }
      if (request !== latestKeyRequest.current[key] || request <= lastResetRequest.current || request <= lastFailedRequest.current) return;
      if (confirmed.current && confirmed.current.request > request) {
        toast.error(translate.current('localAgent.saveFailed'));
      } else {
        unreportedFailures.current.add(request);
      }
    };
    return { request, owner, fail };
  };

  const persist = (key: CollaborationSettingKey, value: number) => {
    const { request, owner, fail } = beginSave(key);
    setSettings((prev) => (prev ? { ...prev, [key]: value, isCustomized: true } : prev));
    void window.electronAPI.localDb.orcaWorkflows
      .setCollaborationSetting?.(key, value)
      .then((next) => {
        if (isDataOwnerGenerationCurrent(owner)) confirm(request, next as CollaborationSettings);
      })
      .catch(fail);
  };

  if (!settings) {
    return (
      <div className="py-8 text-center text-13 text-[var(--text-tertiary)]">
        {t('settings.collaboration.loading')}
      </div>
    );
  }

  const effectiveSettings: CollaborationSettings = peerCollabVisible && peerCollab.settings?.isCustomized
    ? { ...settings, isCustomized: true }
    : settings;

  return (
    <CollaborationSectionView
      settings={effectiveSettings}
      persist={persist}
      peerCollabField={peerCollabVisible && peerCollab.settings ? (
        <Switch
          data-setting-id={collaborationSettings.peerCollab.id}
          aria-label={t(collaborationSettings.peerCollab.titleKey)}
          checked={peerCollab.settings.effectiveEnabled}
          disabled={peerCollab.saving}
          onCheckedChange={(checked) => {
            const owner = getDataOwnerGeneration();
            void peerCollab.setEnabled(checked).then((result) => {
              if (!isDataOwnerGenerationCurrent(owner)) return;
              if (!result.ok) {
                toast.error(translate.current('localAgent.saveFailed'));
                void peerCollab.refresh();
              }
            });
          }}
        />
      ) : undefined}
      rotationField={
        <BotRotationSettingsCard draft={rotationDraft} setDraft={setRotationDraft} value={settings.botRotation} save={async (limits) => {
          const { request, owner, fail } = beginSave('botRotation');
          try {
            const next = await window.electronAPI.localDb.orcaWorkflows.setCollaborationSetting('botRotation', limits);
            if (!isDataOwnerGenerationCurrent(owner)) return false;
            confirm(request, next as CollaborationSettings);
            return true;
          } catch {
            await fail();
            return false;
          }
        }} />
      }
      modelField={
        <RemoteWorkerModelField
          value={settings.remoteWorkerModel}
          onChange={async (choice: OrcaRemoteWorkerDefault | null) => {
            const { request, owner, fail } = beginSave('remoteWorkerModel');
            try {
              const next = await window.electronAPI.localDb.orcaWorkflows.setCollaborationSetting('remoteWorkerModel', choice);
              if (isDataOwnerGenerationCurrent(owner)) confirm(request, next as CollaborationSettings);
              return true;
            } catch {
              await fail();
              return false;
            }
          }}
        />
      }
      reset={() => {
        const request = ++revision.current;
        lastResetRequest.current = request;
        unreportedFailures.current.clear();
        const owner = getDataOwnerGeneration();
        const shouldResetPeerCollab = Boolean(peerCollabVisible && peerCollab.settings?.effectiveEnabled);
        void Promise.all([
          window.electronAPI.localDb.orcaWorkflows.resetCollaborationSettings?.(),
          shouldResetPeerCollab ? peerCollab.setEnabled(false) : Promise.resolve({ ok: true as const }),
        ])
          .then(([next, peerResult]) => {
            if (!isDataOwnerGenerationCurrent(owner)) return;
            if (next) confirm(request, next as CollaborationSettings);
            if (shouldResetPeerCollab && !peerResult.ok) {
              toast.error(translate.current('settings.defaults.restoreFailed'));
              void peerCollab.refresh();
              return;
            }
            if ((latestKeyRequest.current.botRotation ?? 0) > request) return;
            setRotationDraft(current => {
              const remaining = { ...current };
              for (const key of Object.keys(rotationDraft) as (keyof RotationDraft)[]) {
                if (current[key] === rotationDraft[key]) delete remaining[key];
              }
              return remaining;
            });
            if (request !== revision.current) return;
            toast.success(t('settings.defaults.restored'));
          })
          .catch(() => {
            if (!mounted.current || !isDataOwnerGenerationCurrent(owner) || request !== lastResetRequest.current) return;
            if (request !== revision.current) {
              toast.error(translate.current('settings.defaults.restoreFailed'));
              return;
            }
            void recover(request, owner, 'settings.defaults.restoreFailed');
          });
      }}
    />
  );
}

export function CollaborationSectionView({
  settings,
  persist,
  reset,
  headingStatus,
  rotationField,
  modelField,
  peerCollabField,
}: {
  settings: CollaborationSettings;
  persist: (key: CollaborationSettingKey, value: number) => void;
  reset: () => void;
  headingStatus?: React.ReactNode;
  rotationField?: React.ReactNode;
  modelField?: React.ReactNode;
  peerCollabField?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const idPrefix = useId();
  const resetControls = useRef<HTMLDivElement>(null);

  return (
    <SettingsSection
      title={t('settings.collaboration.title')}
      action={
        headingStatus ??
        <div ref={resetControls} className="flex min-h-[30px] items-center">
          <DefaultOverrideControls
            isCustomized={Boolean(settings.isCustomized)}
            onReset={reset}
          />
        </div>
      }
    >
      <SettingsCard>
        {peerCollabField && <SettingsRow
          title={<span id={collaborationSettings.peerCollab.targetId}>{t(collaborationSettings.peerCollab.titleKey)}</span>}
          hint={t(collaborationSettings.peerCollab.descriptionKey)}
          trailing={peerCollabField}
        />}
        {modelField && <SettingsRow
          title={<span id={collaborationSettings.remoteWorkerModel.targetId}>{t(collaborationSettings.remoteWorkerModel.titleKey)}</span>}
          hint={t(collaborationSettings.remoteWorkerModel.descriptionKey)}
          wrap
          trailing={modelField}
        />}
        <SettingsRow
          title={
            <label id={collaborationSettings.workerSoftLimit.targetId} htmlFor={`${idPrefix}-soft`}>
              {t(collaborationSettings.workerSoftLimit.titleKey)}
            </label>
          }
          hint={<span id={`${idPrefix}-soft-hint`}>{t(collaborationSettings.workerSoftLimit.descriptionKey)}</span>}
          trailing={
            <WorkerLimitInput
              id={`${idPrefix}-soft`}
              setting="workerSoftLimit"
              settings={settings}
              persist={persist}
              resetControls={resetControls}
            />
          }
        />

        <SettingsRow
          title={
            <label id={collaborationSettings.workerHardLimit.targetId} htmlFor={`${idPrefix}-hard`}>
              {t(collaborationSettings.workerHardLimit.titleKey)}
            </label>
          }
          hint={<span id={`${idPrefix}-hard-hint`}>{t(collaborationSettings.workerHardLimit.descriptionKey)}</span>}
          trailing={
            <WorkerLimitInput
              id={`${idPrefix}-hard`}
              setting="workerHardLimit"
              settings={settings}
              persist={persist}
              resetControls={resetControls}
            />
          }
        />

        <SettingsRow
          title={
            <label id={collaborationSettings.idleRelease.targetId} htmlFor={`${idPrefix}-idle`}>
              {t(collaborationSettings.idleRelease.titleKey)}
            </label>
          }
          hint={<span id={`${idPrefix}-idle-hint`}>{t(collaborationSettings.idleRelease.descriptionKey)}</span>}
          trailing={
            <SettingsTextInput data-setting-id={collaborationSettings.idleRelease.id}
              id={`${idPrefix}-idle`}
              aria-describedby={`${idPrefix}-idle-hint`}
              type="number"
              min={0}
              max={120}
              value={String(settings.workerIdleReleaseMinutes)}
              onChange={(text) => {
                const raw = Number(text);
                const v = Math.max(0, Math.min(120, Number.isFinite(raw) ? Math.trunc(raw) : 0));
                persist('workerIdleReleaseMinutes', v);
              }}
              size="md"
              className="w-24 shrink-0"
            />
          }
        />
      </SettingsCard>
      {rotationField}
    </SettingsSection>
  );
}
