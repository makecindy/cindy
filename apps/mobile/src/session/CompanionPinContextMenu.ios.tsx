import { useCallback, type ReactNode } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import { Button, ContextMenu, Host, RNHostView } from '@expo/ui/swift-ui';
import { tint } from '@expo/ui/swift-ui/modifiers';
import { useTranslation } from 'react-i18next';
import { useTheme } from '@/theme';
import { useDisclosurePrepare } from './listDisclosureTransition';
import type { CompanionPinContextMenuProps } from './CompanionPinContextMenu';

/**
 * Native iOS SwiftUI ContextMenu anchored to a companion/group row or avatar strip cell.
 * Uses SwiftUI `.contextMenu` rather than `@react-native-menu/menu` (`UIButton`), so normal
 * taps and horizontal swipe/scroll gestures pass directly through to the React Native child.
 */
export function CompanionPinContextMenu({
  pinned,
  enabled,
  onTogglePin,
  onBeforeOpen,
  layout = 'row',
  style,
  children,
}: CompanionPinContextMenuProps): ReactNode {
  const { t } = useTranslation();
  const { colors, mode } = useTheme();
  const prepareDisclosure = useDisclosurePrepare();

  const handlePress = useCallback(() => {
    onBeforeOpen?.();
    prepareDisclosure();
    onTogglePin?.();
  }, [onBeforeOpen, onTogglePin, prepareDisclosure]);

  if (!enabled || !onTogglePin) {
    return <>{children({})}</>;
  }

  const label = t(pinned ? 'devices.companions.unpin' : 'devices.companions.pin');
  const matchContents = layout === 'row' ? ({ vertical: true } as const) : true;
  const hostStyle: StyleProp<ViewStyle> = layout === 'row' ? [{ width: '100%' }, style] : style;

  return (
    <Host
      colorScheme={mode}
      seedColor={colors.textPrimary}
      matchContents={matchContents}
      ignoreSafeArea="all"
      style={hostStyle}
    >
      <ContextMenu>
        <ContextMenu.Trigger>
          <RNHostView matchContents={matchContents} boundedByHost={layout === 'row'}>
            <View collapsable={false} style={layout === 'row' ? { width: '100%' } : undefined}>
              {children({})}
            </View>
          </RNHostView>
        </ContextMenu.Trigger>
        <ContextMenu.Items>
          <Button
            label={label}
            systemImage={pinned ? 'pin.slash' : 'pin'}
            modifiers={[tint(colors.textPrimary)]}
            onPress={handlePress}
          />
        </ContextMenu.Items>
      </ContextMenu>
    </Host>
  );
}
