import { Maximize2 } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { ContextSheetToggleRow } from '@/session/ContextSheet';
import { useSendOriginalImagesPreference } from '@/session/originalImagePreference';
import { iconSize, iconStroke, useTheme } from '@/theme';

export function OriginalImageToggleRow({
  disabled,
  testID,
}: {
  disabled?: boolean;
  testID?: string;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const { enabled, setEnabled } = useSendOriginalImagesPreference();
  return (
    <ContextSheetToggleRow
      disabled={disabled}
      icon={<Maximize2 color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
      label={t('session.common.originalImage')}
      onValueChange={setEnabled}
      testID={testID}
      value={enabled}
    />
  );
}
