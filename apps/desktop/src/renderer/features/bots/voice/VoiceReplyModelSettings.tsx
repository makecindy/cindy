import { useTranslation } from 'react-i18next';
import { FormField } from '@/components/ui/form-field';
import { Select, type SelectProps } from '@/components/ui/select';
import { SettingsRow } from '@/components/ui/settings-rows';
import {
  isVoiceReplyEffort, type VoiceReplyPreference, type VoiceReplySelection,
} from '@/../shared/voiceReplyModel';

type Props = {
  preference: VoiceReplyPreference;
  companion?: boolean;
  disabled: boolean;
  onChange(selection: VoiceReplySelection | null): void;
};

export function VoiceReplyModelSettings({ preference, companion, disabled, onChange }: Props) {
  const { t } = useTranslation();
  const { selection, options, global } = preference;
  const effective = selection ?? global;
  const selected = options?.find(option => option.pin === effective?.pin);
  const invalidEffort = effective?.reasoningEffort && !selected?.efforts.includes(effective.reasoningEffort)
    ? effective.reasoningEffort : undefined;
  const unavailable = t('bots.voiceMode.replyModel.unavailable');
  const automatic = t('bots.voiceMode.replyModel.automatic');
  const primary = t('bots.voiceMode.replyModel.primary');
  const inherited = options?.find(option => option.pin === global?.pin);
  const inheritedLabel = !global ? primary : !inherited ? unavailable :
    [inherited.label, global.reasoningEffort ? t(`effortLevels.${global.reasoningEffort}`) : automatic].join(' · ');
  const follow = companion ? t('bots.voiceMode.companionOverride.followGlobalMode', { mode: inheritedLabel }) : primary;
  const issue = options === null ? t('bots.voiceMode.replyModel.loadError')
    : effective && (!selected || invalidEffort) ? t('bots.voiceMode.errors.replyModelUnavailable')
    : !options.length ? t('bots.voiceMode.replyModel.empty') : undefined;

  const field = (props: SelectProps, hint?: string, error?: string) => companion ? (
    <FormField label={props.label} hint={hint} error={error}>
      {control => <Select {...props} {...control} width="full" truncateOptions />}
    </FormField>
  ) : (
    <SettingsRow
      wrap
      title={props.label}
      hint={error ? <span role="status" className="text-[var(--error-fg)]">{error}</span> : hint}
      trailing={
        <div className="w-[320px] max-w-full">
          <Select {...props} width="full" truncateOptions />
        </div>
      }
    />
  );

  return (
    <>
      {field({
        label: t('bots.voiceMode.replyModel.label'),
        disabled: disabled || (!selection && !options?.length),
        value: selection ? selected?.pin ?? 'unavailable' : 'inherit',
        options: [
          { value: 'inherit', label: follow },
          ...(selection && !selected ? [{ value: 'unavailable', label: unavailable, disabled: true }] : []),
          ...(options ?? []).map(({ pin, label }) => ({ value: pin, label })),
        ],
        onValueChange: pin => onChange(pin === 'inherit' ? null : { pin }),
      }, t('bots.voiceMode.replyModel.hint'), issue)}
      {selection && selected && (selected.efforts.length > 0 || invalidEffort) ? field({
        label: t('bots.voiceMode.replyModel.effort'),
        disabled,
        value: selection.reasoningEffort ?? 'auto',
        options: [
          { value: 'auto', label: automatic },
          ...(invalidEffort ? [{ value: invalidEffort, label: unavailable, disabled: true }] : []),
          ...selected.efforts.map(value => ({ value, label: t(`effortLevels.${value}`) })),
        ],
        onValueChange: value => onChange(isVoiceReplyEffort(value)
          ? { pin: selection.pin, reasoningEffort: value } : { pin: selection.pin }),
      }) : null}
    </>
  );
}
