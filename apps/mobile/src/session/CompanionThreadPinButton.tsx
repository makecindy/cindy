import { Pin } from 'lucide-react-native';
import { iconSize, useTheme } from '@/theme';
import { CHAT_HEADER_GLYPH_STROKE } from './ChatIdentityHeader';
import { HomeHeaderGlassButton } from './HomeHeaderGlassButton';

export function CompanionThreadPinButton({ pinned, label, disabled, onPress }: {
  pinned: boolean;
  label: string;
  disabled: boolean;
  onPress(): void;
}) {
  const { colors } = useTheme();
  return (
    <HomeHeaderGlassButton testID="companion.thread.pin" disabled={disabled} accessibilityLabel={label} onPress={onPress}>
      <Pin size={iconSize.lg} strokeWidth={CHAT_HEADER_GLYPH_STROKE} color={colors.textPrimary}
        fill={pinned ? colors.textPrimary : 'none'} />
    </HomeHeaderGlassButton>
  );
}
