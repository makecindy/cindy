import { StyleSheet } from 'react-native';
import { MonitorOff } from 'lucide-react-native';
import { LinkedMobileDeviceIcon } from '@/device-link/MobileDeviceIcon';
import { useTheme, useThemedStyles } from '@/theme';
import { iconSize, iconStroke } from '@/theme/tokens';
import type { HomeProjectMachineIdentity } from './homeProjectMachineIdentity';

/**
 * 项目行尾的设备图标（与桌面 #15103 ProjectNode 对齐）：
 * - 按设备分组或单设备范围内且在线时隐藏（设备段头/顶栏已表明归属）；
 * - 远端断连时保留 MonitorOff 警示图标；
 * - 未按设备分组的多设备视图下展示对应设备的硬件/自定义图标，不再赘写整段设备名。
 */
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
