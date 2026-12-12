import { useTranslation } from 'react-i18next';
import { Button, HStack, Image, TextField } from '@expo/ui/swift-ui';
import {
  accessibilityLabel,
  autocorrectionDisabled,
  buttonStyle,
  disabled,
  foregroundStyle,
  frame,
  labelStyle,
  submitLabel,
  textInputAutocapitalization,
} from '@expo/ui/swift-ui/modifiers';
import { useNativeTextDraft } from './nativeTextDraft';
import { iconSize, spacing, useTheme } from '@/theme';

export interface WorkspaceSearchFieldProps {
  value: string;
  placeholder: string;
  disabled?: boolean;
  onChange(value: string): void;
}

export function WorkspaceSearchField(p: WorkspaceSearchFieldProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const draft = useNativeTextDraft(p.value, p.onChange);
  const clear = () => {
    draft.text.set('');
    p.onChange('');
  };
  return (
    <HStack spacing={spacing.sm} modifiers={[frame({ maxWidth: Infinity, minHeight: 44 })]}>
      <Image systemName="magnifyingglass" size={iconSize.lg}
        modifiers={[foregroundStyle(colors.textSecondary)]} />
      <TextField
        text={draft.text}
        onTextChange={draft.onTextChange}
        placeholder={p.placeholder}
        modifiers={[
          accessibilityLabel(p.placeholder),
          autocorrectionDisabled(),
          textInputAutocapitalization('never'),
          submitLabel('search'),
          disabled(!!p.disabled),
          frame({ maxWidth: Infinity, minHeight: 44 }),
        ]}
        testID="newSession.workspaceSearch"
      />
      {p.value ? <Button
        label={t('devices.detail.search.clearA11y')}
        systemImage="xmark.circle.fill"
        onPress={clear}
        modifiers={[
          labelStyle('iconOnly'),
          buttonStyle('plain'),
          disabled(!!p.disabled),
          frame({ width: 44, height: 44 }),
        ]}
        testID="newSession.workspaceSearchClear"
      /> : null}
    </HStack>
  );
}
