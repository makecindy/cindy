import type { ReactNode } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import { Button, ContextMenu, Host, RNHostView } from '@expo/ui/swift-ui';
import { disabled, tint } from '@expo/ui/swift-ui/modifiers';
import { useTheme } from '@/theme';
import type { RowActionContextMenuProps } from './RowActionContextMenu';

export function RowActionContextMenu({
  actions,
  layout = 'row',
  style,
  children,
}: RowActionContextMenuProps): ReactNode {
  const { colors, mode } = useTheme();

  if (actions.length === 0) {
    return <>{children({})}</>;
  }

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
          {actions.map(action => (
            <Button
              key={action.id}
              label={action.label}
              systemImage={action.image}
              modifiers={[tint(action.disabled ? colors.textPlaceholder : colors.textPrimary), disabled(action.disabled === true)]}
              onPress={action.onPress}
            />
          ))}
        </ContextMenu.Items>
      </ContextMenu>
    </Host>
  );
}
