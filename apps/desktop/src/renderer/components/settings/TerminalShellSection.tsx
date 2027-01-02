import { personalizationDetailsSettings } from './PersonalizationDetails.settings-search';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Select } from '@/components/ui/select';
import { SettingsCard, SettingsField, SettingsSection } from '@/components/ui/settings-rows';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';
import type { AvailableShell, ShellId } from '../../../shared/terminal-bridge';
import { DefaultOverrideControls } from './DefaultOverrideControls';

export function TerminalShellSection() {
  const { t } = useTranslation();

  const [pref, setPref] = useState<ShellId | null>(null);
  const [shells, setShells] = useState<AvailableShell[] | null>(null);
  const [resetting, setResetting] = useState(false);
  const resetPending = useRef(false);
  const savedPref = useRef<ShellId | null>(null);
  const writeRevision = useRef(0);
  const writes = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    let cancelled = false;
    const prefRequest = window.electronAPI.terminal
      .getDefaultShellPref()
      .catch((): ShellId => 'auto');
    const shellsRequest = window.electronAPI.terminal
      .listAvailableShells()
      .catch((): AvailableShell[] => []);

    void Promise.all([prefRequest, shellsRequest]).then(([nextPref, nextShells]) => {
      if (cancelled) return;
      savedPref.current = nextPref;
      setPref(nextPref);
      setShells(nextShells);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const autoTargetLabel = useMemo(() => {
    return shells?.find((s) => s.isAutoDetectTarget)?.displayName ?? '';
  }, [shells]);

  const isCustomized = pref != null && pref !== 'auto';

  const save = useCallback((value: ShellId, reset = false) => {
    const revision = ++writeRevision.current;
    setPref(value);
    const terminal = window.electronAPI.terminal;
    const pending = writes.current.then(async () => {
      try {
        await terminal.setDefaultShellPref(value);
        savedPref.current = value;
        if (reset) toast.success(t('settings.defaults.restored'));
      } catch (err) {
        if (writeRevision.current !== revision) return;
        setPref(savedPref.current);
        toast.error(
          err instanceof Error ? err.message
            : reset ? t('settings.defaults.restoreFailed') : String(err),
        );
      }
    });
    writes.current = pending;
    return pending;
  }, [t]);

  const onChange = useCallback((value: ShellId) => {
    if (!resetPending.current) void save(value);
  }, [save]);

  const onReset = useCallback(async () => {
    if (resetPending.current) return;
    resetPending.current = true;
    setResetting(true);
    try {
      await save('auto', true);
    } finally {
      resetPending.current = false;
      setResetting(false);
    }
  }, [save]);

  if (pref === null || shells === null) return null;

  const autoLabel = autoTargetLabel
    ? t('settings.terminalShell.autoWithTarget', { target: autoTargetLabel })
    : t('settings.terminalShell.auto');
  const unavailablePref =
    pref !== 'auto' && !shells.some((shell) => shell.id === pref) ? pref : null;

  return (
    <TerminalShellSectionView
      pref={pref}
      shells={shells}
      resetting={resetting}
      isCustomized={isCustomized}
      onChange={onChange}
      onReset={onReset}
      autoLabel={autoLabel}
      unavailablePref={unavailablePref}
    />
  );
}

export function TerminalShellSectionView({
  pref,
  shells,
  resetting,
  isCustomized,
  onChange,
  onReset,
  autoLabel,
  unavailablePref,
  headingStatus,
}: {
  pref: ShellId;
  shells: AvailableShell[];
  resetting: boolean;
  isCustomized: boolean;
  onChange: (value: ShellId) => void;
  onReset: () => Promise<void>;
  autoLabel: string;
  unavailablePref: ShellId | null;
  headingStatus?: React.ReactNode;
}) {
  const { t } = useTranslation();

  return (
    <SettingsSection title={t('settings.terminalShell.title')} description={t('settings.terminalShell.description')} action={headingStatus}>
      <SettingsCard>
        <SettingsField
          title={t(personalizationDetailsSettings.terminalShellCardLabel.titleKey)}
          hint={t(personalizationDetailsSettings.terminalShellCardLabel.descriptionKey)}
          action={(
            <DefaultOverrideControls
              isCustomized={isCustomized}
              disabled={resetting}
              onReset={() => void onReset()}
            />
          )}
        >

          <Select
            data-setting-id={personalizationDetailsSettings.terminalShellCardLabel.id}
            label={t('settings.terminalShell.card.selectAria')}
            value={pref}
            onValueChange={(value) => onChange(value as ShellId)}
            disabled={resetting}
            width="full"
            options={[
              { value: 'auto', label: autoLabel },
              ...shells.map((shell) => ({ value: shell.id, label: shell.displayName })),
              ...(unavailablePref
                ? [{ value: unavailablePref, label: t('settings.terminalShell.unavailable', { shell: unavailablePref }) }]
                : []),
            ]}
          />
        </SettingsField>
      </SettingsCard>
    </SettingsSection>
  );
}
