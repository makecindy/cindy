import { NativePullDownMenu, usesNativePullDownMenu } from '@/platform/chrome';
import { ChoicePickerRow } from '@/session/SettingsGroupRows';
import type { VoicePicker } from './useVoicePickers';

export function VoicePickerRow({ disabled, expanded, onOpen, picker, testID }: {
  disabled: boolean;
  expanded: boolean;
  onOpen(): void;
  picker: VoicePicker;
  testID: string;
}) {
  const { content, label, menu, value } = picker;
  const native = Boolean(menu) && usesNativePullDownMenu();
  const row = (
    <ChoicePickerRow
      disabled={disabled}
      expanded={expanded}
      label={label}
      onPress={native ? () => undefined : onOpen}
      testID={testID}
      value={value}
    />
  );
  if (!native) return row;
  return (
    <NativePullDownMenu
      actions={content.sections.flatMap((section) => section.choices.map((choice) => ({
        id: choice.id,
        state: choice.id === content.selectedId ? 'on' as const : 'off' as const,
        subtitle: choice.detail,
        title: choice.title,
      })))}
      onAction={content.onSelect}
    >
      {row}
    </NativePullDownMenu>
  );
}
