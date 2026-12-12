import { View } from 'react-native';
import { MonitorOff } from 'lucide-react-native';
import { LinkedMobileDeviceIcon } from '@/device-link/MobileDeviceIcon';
import { useTheme } from '@/theme';
import { iconSize, iconStroke } from '@/theme/tokens';

export function HomeRemoteDeviceIcon({
  accessibilityLabel,
  deviceId,
  offline,
  testID,
}: {
  accessibilityLabel?: string;
  deviceId: string;
  offline: boolean;
  testID: string;
}) {
  const { colors } = useTheme();
  return (
    <View
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="image"
      testID={testID}
    >
      {offline ? (
        <MonitorOff color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.thin} />
      ) : (
        <LinkedMobileDeviceIcon
          deviceId={deviceId}
          size={iconSize.md}
          color={colors.textTertiary}
        />
      )}
    </View>
  );
}
