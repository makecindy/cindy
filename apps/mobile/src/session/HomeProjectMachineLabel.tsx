import { StyleSheet } from 'react-native';
import { MonitorOff } from 'lucide-react-native';
import { LinkedMobileDeviceIcon } from '@/device-link/MobileDeviceIcon';
import { useTheme, useThemedStyles } from '@/theme';
import { iconSize, iconStroke } from '@/theme/tokens';
import type { HomeProjectMachineIdentity } from './homeProjectMachineIdentity';

export function isHomeProjectMachineLabelVisible(identity?: HomeProjectMachineIdentity): boolean {
  return Boolean(identity && (!identity.hideLabel || identity.disconnected));
}

export function HomeProjectMachineLabel({ identity }: { identity: HomeProjectMachineIdentity }) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  if (!isHomeProjectMachineLabelVisible(identity)) return null;
  if (identity.disconnected) {
    return (
      <MonitorOff
        color={colors.textSecondary}
        size={iconSize.sm}
        strokeWidth={iconStroke.regular}
        style={styles.disconnected}
      />
    );
  }
  return (
    <LinkedMobileDeviceIcon
      deviceId={identity.deviceId}
      name={identity.displayLabel}
      size={iconSize.sm}
      color={colors.textSecondary}
    />
  );
}

const makeStyles = () => StyleSheet.create({
  disconnected: { flexShrink: 0, opacity: 0.75 },
});
