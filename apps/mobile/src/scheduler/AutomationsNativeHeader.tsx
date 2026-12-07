import { useWallpaper } from '@/theme/wallpaper';
import { Pressable, StyleSheet } from 'react-native';
import { Plus } from 'lucide-react-native';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { SimpleStackHeader } from '@/platform/chrome/SimpleStackHeader';
import { iconSize, iconStroke, spacing, useTheme, useThemedStyles } from '@/theme';

export interface AutomationsNativeHeaderProps {
  title: string;
  createLabel: string;
  searchPlaceholder: string;
  query: string;
  searchResetToken: number;
  canCreate: boolean;
  syncing?: boolean;
  showSearch: boolean;
  onBack(): void;
  onCreate(): void;
  onQueryChange(next: string): void;
}

/** Non-iOS platforms keep the inline search input inside the directory body. */
export const usesNativeAutomationsSearchBar = false;

export function AutomationsNativeHeader({
  title,
  createLabel,
  canCreate,
  syncing,
  onBack,
  onCreate,
}: AutomationsNativeHeaderProps) {
  const wallpaper = useWallpaper();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return (
    <SimpleStackHeader
      wallpaper={wallpaper}
      title={title}
      titleTestID="automations.title"
      backTestID="automations.back"
      syncing={syncing}
      onBack={onBack}
      right={
        canCreate ? (
          <Pressable
            accessibilityLabel={createLabel}
            accessibilityRole="button"
            hitSlop={spacing.sm}
            onPress={onCreate}
            style={({ pressed }) => [styles.headerAddButton, pressed && styles.pressed]}
            testID="automations.headerCreate"
          >
            <Plus color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
          </Pressable>
        ) : undefined
      }
    />
  );
}

const makeStyles = () =>
  StyleSheet.create({
    headerAddButton: {
      alignItems: 'center',
      height: 44,
      justifyContent: 'center',
      width: 44,
    },
    pressed: mobileInteractionStyles.pressed,
  });
