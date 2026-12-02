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

/** Native SwiftUI search field for the workspace picker. */
export function WorkspaceSearchField(p: WorkspaceSearchFieldProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  // 组字输入(拼音/假名)期间 onTextChange 是异步的:原生控件已比 JS 值新,不能按
  // 「JS 值不同就回写」同步 —— 会把旧文本塞回控件、提前提交组字。useNativeTextDraft
  // 用 typed ref 区分输入回传与外部替换,输入中只由原生控件决定文本。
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
