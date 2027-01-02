import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { defaultBotRotation, isBotRotationSettings, type BotRotationSettings } from '../../../shared/botRotationSettings';
import { Button } from '@/components/ui/button';
import { SettingsCard, SettingsRow } from '@/components/ui/settings-rows';
import { collaborationSettings } from './CollaborationSection.settings-search';
import { DefaultOverrideControls } from './DefaultOverrideControls';
import { SettingsTextInput } from './SettingsTextInput';
import { useSettingDefinition } from './useSettingDefinition';

const fields = ['softMessages', 'hardMessages', 'softBytes', 'hardBytes', 'idleMinutes', 'intervalMinutes', 'contextTokens'] as const;

export type RotationDraft = Partial<Record<keyof BotRotationSettings, { text: string }>>;

export function BotRotationSettingsCard({ value, save, draft, setDraft }: {
  draft: RotationDraft;
  setDraft: React.Dispatch<React.SetStateAction<RotationDraft>>;
  value?: BotRotationSettings;
  save: (value: BotRotationSettings | null) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const rotation = useSettingDefinition(collaborationSettings.rotation);
  const id = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const settings = value ?? defaultBotRotation;
  const text = (key: keyof BotRotationSettings) => draft[key]?.text ?? String(settings[key] ?? '');
  const next = Object.fromEntries(fields
    .filter(key => key !== 'contextTokens' || text(key) !== '')
    .map(key => [key, Number(text(key))]));
  const valid = isBotRotationSettings(next);
  const dirty = Object.keys(draft).length > 0;
  const commit = async (limits: BotRotationSettings | null) => {
    setBusy(true);
    try {
      if (await save(limits)) setDraft({});
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsCard>
      <SettingsRow
        title={<Button {...rotation.anchorProps} {...rotation.controlProps} variant="secondary" size="sm" aria-expanded={open} aria-controls={id}
          onClick={() => setOpen(!open)}>{rotation.title}</Button>}
        hint={rotation.description}
        trailing={<DefaultOverrideControls isCustomized={!!value || dirty} disabled={busy}
          showCustomizedBadge={!!value} label={t('settings.collaboration.rotation.reset')}
          onReset={() => value ? void commit(null) : setDraft({})} />}
        wrap
      />
      <div id={id} hidden={!open}>
        {open && fields.map(key => (
          <SettingsRow key={key} wrap
            title={<label htmlFor={id + key}>{t(`settings.collaboration.rotation.${key}`)}</label>}
            trailing={<SettingsTextInput {...rotation.controlProps} id={id + key} type="number" min={1} size="md"
              className="w-36 shrink-0" disabled={busy} value={text(key)}
              onChange={raw => setDraft(prev => ({ ...prev, [key]: { text: raw } }))} />}
          />
        ))}
        <SettingsRow title={!valid && <span role="alert">{t('settings.collaboration.rotation.invalid')}</span>}
          trailing={<Button data-settings-search-action="Save the edited companion chat rotation thresholds"
            size="sm" disabled={busy || !valid || !dirty}
            onClick={() => valid && void commit(next)}>{t('pluginUi.save')}</Button>} />
      </div>
    </SettingsCard>
  );
}
