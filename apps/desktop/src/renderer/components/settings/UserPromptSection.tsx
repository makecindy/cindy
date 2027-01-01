import { personalizationDetailsSettings } from './PersonalizationDetails.settings-search';
import { useSettingDefinition } from './useSettingDefinition';
import { Button } from '@/components/ui/button';
import { SettingsCard, SettingsField, SettingsPageHeader, SettingsSection } from '@/components/ui/settings-rows';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { useUserPrompt } from '@/hooks/useUserPrompt';
import { ensureUserPromptReady, keepCurrentUserPrompt } from '@/lib/userPromptStore';
import { USER_PROMPT_MAX_LENGTH } from '@/lib/userPrompt.constants';
import { toast } from '@/lib/toast';
import { FieldVoiceInputNotice } from '@/voice-input/FieldVoiceInputNotice';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { VoiceInputButton } from '@/voice-input/VoiceInputButton';
import appI18n from 'i18next';

export function UserPromptSection({ onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void }) {
  const { value, setValue, ready, unavailable, revision, ownerKey, legacyConflict } = useUserPrompt();
  const { t } = useTranslation();
  return (
    <>
    <UserPromptEditor
      value={value}
      ready={ready}
      unavailable={unavailable}
      customized={value !== ''}
      revision={revision}
      ownerKey={ownerKey}
      setValue={setValue}
      retryValue={() => ensureUserPromptReady()}
      onDirtyChange={onDirtyChange} protectWhileBusy
    />
    {legacyConflict !== undefined && (
      <SettingsCard>
        <SettingsField title={t('settings.personalization.legacyConflictTitle')} hint={t('settings.personalization.legacyConflictDescription')}>
          <textarea data-settings-search-action="Inspect the preserved legacy prompt during migration conflict resolution" aria-label={t('settings.personalization.legacyConflictTitle')} readOnly value={legacyConflict}
            className="min-h-[132px] w-full resize-y rounded-lg border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] px-4 py-3 text-13 leading-[1.6] text-[var(--settings-input-text)]" />
          <Button data-settings-search-action="Keep the current prompt and acknowledge the legacy conflict" variant="secondary" onClick={() => void keepCurrentUserPrompt().catch(() => toast.error(t('hostSettings.saveFailed')))}>
            {t('settings.personalization.legacyConflictKeep')}
          </Button>
        </SettingsField>
      </SettingsCard>
    )}
    </>
  );
}

export function PersonalizationPageTitle() {
  const { t } = useTranslation();
  return <SettingsPageHeader title={t('settings.personalization.title')} />;
}

export function PersonalizationPage({
  children,
  headingStatus,
}: {
  children: ReactNode;
  headingStatus?: ReactNode;
}) {
  const { t } = useTranslation();
  return <SettingsSection variant="page" title={t('settings.personalization.title')} action={headingStatus}>{children}</SettingsSection>;
}

export interface UserPromptEditorProps {
  value: string;
  ready: boolean;
  unavailable: boolean;
  customized: boolean;
  revision: string | null;
  ownerKey: string;
  setValue(value: string, revision: string): Promise<void> | void;
  resetValue?(revision: string): Promise<void>;
  retryValue?(): Promise<void>;
  onDirtyChange?(dirty: boolean): void; protectWhileBusy?: boolean;
}

export function UserPromptEditor({
  value,
  ready,
  unavailable,
  customized,
  revision,
  ownerKey,
  setValue,
  resetValue,
  retryValue,
  onDirtyChange, protectWhileBusy = false,
}: UserPromptEditorProps) {
  const { t } = useTranslation();
  const setting = useSettingDefinition(personalizationDetailsSettings.userInstructions);

  const [draft, setDraft] = useState({ value, revision, ownerKey });
  const previousValue = useRef(value);
  const [saving, setSaving] = useState(false);
  const [stoppingVoice, setStoppingVoice] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const savingRef = useRef(false);

  useEffect(() => {
    const previous = previousValue.current;
    previousValue.current = value;
    setDraft((current) =>
      current.ownerKey !== ownerKey || current.value === previous
        ? { value, revision, ownerKey }
        : current,
    );
  }, [value, revision, ownerKey]);

  const currentValue = draft.ownerKey === ownerKey ? draft.value : value;
  const voice = useFieldVoiceInput({
    draftKey: `user-prompt:${ownerKey}`,
    inputRef: textareaRef,
    value: currentValue,
    onChange: (next) =>
      setDraft((current) => ({
        value: next,
        revision: current.value === value ? revision : current.revision,
        ownerKey,
      })),
    disabled: !ready || saving,
  });

  const length = voice.displayText.length;
  const overLimit = length > USER_PROMPT_MAX_LENGTH;
  const dirty = voice.displayText !== value;
  useEffect(() => {
    onDirtyChange?.(dirty || (protectWhileBusy && (voice.isBusy || saving || stoppingVoice)));
  }, [dirty, voice.isBusy, saving, stoppingVoice, onDirtyChange, protectWhileBusy]);
  const conflicted = dirty && draft.revision !== revision;
  const busy = saving || stoppingVoice;
  const canSave = ready && draft.ownerKey === ownerKey && dirty && !overLimit && !busy && !conflicted;

  const handleSave = useCallback(async () => {
    if (!canSave || !draft.revision || savingRef.current) return;
    savingRef.current = true;
    let finalValue = currentValue;
    if (voice.isBusy) {
      setStoppingVoice(true);
      try {
        const stoppedValue = await voice.stop();
        if (stoppedValue === null) {
          savingRef.current = false;
          return;
        }
        finalValue = stoppedValue;
      } finally {
        setStoppingVoice(false);
      }
      if (finalValue.length > USER_PROMPT_MAX_LENGTH || finalValue === value) {
        savingRef.current = false;
        return;
      }
    }
    setSaving(true);
    try {
      await setValue(finalValue, draft.revision);
      toast.success(t('settings.personalization.toast.saved'));
    } catch {
      toast.error(t('hostSettings.saveFailed'));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [canSave, currentValue, draft.revision, setValue, t, value, voice.isBusy, voice.stop]);

  const handleReset = useCallback(async () => {
    if (!resetValue || !ready || !revision || busy) return;
    if (voice.isBusy) void voice.cancel();
    setSaving(true);
    try {
      await resetValue(revision);
      setDraft({ value: '', revision: null, ownerKey });
      toast.success(t('settings.personalization.toast.saved'));
    } catch {
      toast.error(t('hostSettings.saveFailed'));
    } finally {
      setSaving(false);
    }
  }, [ready, revision, busy, resetValue, ownerKey, t, voice.cancel, voice.isBusy]);

  const counter = `${length.toLocaleString(appI18n.language)} / ${USER_PROMPT_MAX_LENGTH.toLocaleString(appI18n.language)}`;

  return (
    <SettingsCard>
      <SettingsField title={setting.title} hint={setting.description}>
        <div
          className={cn(
            'flex flex-col rounded-lg',
            'bg-[var(--settings-input-bg)]',
            'border border-[var(--settings-input-border)]',
            'focus-within:border-[var(--settings-input-border-focus)]',
            'transition-colors',
          )}
        >
          <textarea {...setting.anchorProps} {...setting.controlProps}
            ref={textareaRef}
            value={voice.displayText}
            readOnly={voice.isBusy || (protectWhileBusy && saving)}
            disabled={!ready || (!protectWhileBusy && saving)}
            onChange={(e) =>
              setDraft((current) => ({
                value: e.target.value,
                revision: current.value === value ? revision : current.revision,
                ownerKey,
              }))
            }
            placeholder={t('settings.personalization.placeholder')}
            aria-label={t('settings.personalization.ariaLabel')}
            rows={6}
            className={cn(
              'min-h-[132px] w-full resize-y bg-transparent',
              'px-4 pt-3.5 pb-1',
              'text-13 leading-[1.6] text-[var(--settings-input-text)]',
              'placeholder:font-normal placeholder:text-[var(--settings-input-placeholder)]',
              'outline-none',
            )}
            style={{ userSelect: 'text', WebkitUserSelect: 'text' }}
          />
          <div className="flex items-center justify-end px-2.5 pb-2.5 pt-1">
            <VoiceInputButton {...voice.buttonProps} testId="user-prompt-voice" tipSide="top" />
          </div>
        </div>
        <FieldVoiceInputNotice {...voice.noticeProps} />

        {(unavailable || conflicted) && (
          <p role="status" className="text-13 text-[var(--settings-section-desc)]">
            {t(unavailable ? 'hostSettings.loadFailed' : 'hostSettings.changed')}
          </p>
        )}
        {unavailable && retryValue && <Button data-settings-search-action="Retry loading an unavailable prompt" variant="secondary" size="sm" onClick={() => { void retryValue().catch(() => {}); }}>
          {t('commonUi.retry')}
        </Button>}
        {conflicted && ready && revision && (
          <div className="flex flex-col gap-2">
            <p className="text-13 text-[var(--settings-section-desc)]">{t('settings.personalization.conflictCurrent')}</p>
            <div className="max-h-40 overflow-auto whitespace-pre-wrap break-words text-13 text-[var(--settings-input-text)]">{value || '—'}</div>
            <div className="flex flex-wrap gap-2">
              <Button data-settings-search-action="Replace the prompt draft with the latest saved value" variant="secondary" size="sm" disabled={busy || voice.isBusy}
                onClick={() => setDraft(current => current.ownerKey === ownerKey ? { value, revision, ownerKey } : current)}>
                {t('settings.personalization.conflictUseLatest')}
              </Button>
              <Button data-settings-search-action="Keep the prompt draft when the saved value changed" variant="secondary" size="sm" disabled={busy || voice.isBusy}
                onClick={() => setDraft(current => current.ownerKey === ownerKey ? { ...current, revision } : current)}>
                {t('settings.personalization.conflictKeepMine')}
              </Button>
            </div>
          </div>
        )}
        <div className="flex items-center justify-between gap-3">
          <p
            className={cn(
              'text-12 tabular-nums',
              overLimit
                ? 'text-[var(--settings-error-text)]'
                : 'text-[var(--settings-source-meta)]',
            )}
            style={{ letterSpacing: '0.12px' }}
            aria-live="polite"
          >
            {counter}
            {overLimit ? t('settings.personalization.overLimit') : ''}
          </p>

          <div className="flex items-center gap-2">
            {resetValue && (
              <Button data-settings-search-action="Reset the custom instructions of the Host this page edits"
                variant="secondary"
                onClick={handleReset}
                disabled={!ready || !customized || busy || conflicted}
              >
                {t('hostSettings.reset')}
              </Button>
            )}
            <Button {...setting.controlProps}
              variant="cta"
              size="md"
              compact
              type="button"
              onClick={handleSave}
              disabled={!canSave}
              loading={busy}
            >
              {t('settings.personalization.save')}
            </Button>
          </div>
        </div>
      </SettingsField>
    </SettingsCard>
  );
}
