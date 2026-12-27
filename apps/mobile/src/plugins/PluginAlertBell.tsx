import { useRef } from "react";
import { ActivityIndicator, Alert, Pressable, StyleSheet } from "react-native";
import { Bell, BellOff } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { iconSize, useTheme } from "@/theme";
import {
  type PluginAlertControl,
  updatePluginAlert,
} from "@/notifications/pluginAlertGate";

async function allowed() {
  const { isPushSupported, readPushEnabled } =
    await import("@/notifications/pushNotifications");
  if (!isPushSupported() || !(await readPushEnabled())) return false;
  const { default: Notifications } =
    await import("@/notifications/nativeNotifications");
  return (await Notifications.getPermissionsAsync()).status === "granted";
}

export type PluginAlertStatus = { enabled: boolean; busy: boolean };

export function PluginAlertBell({ control, status, onChange }: {
  control: PluginAlertControl;
  status: PluginAlertStatus;
  onChange(status: PluginAlertStatus): void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const { enabled, busy } = status;
  const writing = useRef(false);
  const Icon = enabled ? Bell : BellOff;
  const save = async (next: boolean) => {
    if (busy || writing.current || !control.current()) return;
    writing.current = true;
    let confirmed = enabled;
    onChange({ enabled, busy: true });
    try {
      const result = await updatePluginAlert(control, next, allowed);
      if (result === "saved") confirmed = next;
      if (!control.current()) return;
      if (result === "denied")
        Alert.alert(
          t("settings.notifications.taskDone"),
          t("plugins.notificationsRequired"),
        );
      if (result === "unknown")
        Alert.alert(
          t("plugins.backgroundAlerts"),
          t("plugins.alertUnconfirmed"),
        );
    } finally {
      writing.current = false;
      onChange({ enabled: confirmed, busy: false });
    }
  };
  const choose = () => {
    if (enabled) void save(false);
    else
      Alert.alert(t("plugins.backgroundAlerts"), t("plugins.alertOptIn"), [
        { text: t("plugins.cancel"), style: "cancel" },
        { text: t("plugins.confirm"), onPress: () => void save(true) },
      ]);
  };
  return (
    <Pressable
      style={styles.button}
      accessibilityRole="switch"
      accessibilityLabel={t("plugins.backgroundAlerts")}
      accessibilityState={{ checked: enabled, disabled: busy }}
      disabled={busy}
      onPress={choose}
    >
      {busy ? (
        <ActivityIndicator color={colors.textSecondary} />
      ) : (
        <Icon
          size={iconSize.md}
          color={enabled ? colors.textPrimary : colors.textSecondary}
        />
      )}
    </Pressable>
  );
}
const styles = StyleSheet.create({
  button: {
    width: 44,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
  },
});
