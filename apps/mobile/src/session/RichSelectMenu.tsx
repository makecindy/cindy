import { type ReactNode } from "react";
import { Pressable, View, type TextStyle } from "react-native";
import { ChevronDown } from "lucide-react-native";
import { Text } from "@/components/AppText";
import { NativePullDownMenu, usesNativePullDownMenu } from "@/platform/chrome/NativePullDownMenu";
import { iconSize, iconStroke, radius, spacing, useTheme, useThemedStyles, type ThemeColors } from "@/theme";

/** An answer's select as a compact menu, like the desktop dropdown. Loaded only when an
 * answer has a select; installs without the native menu show `fallback` (option chips). */
export function RichSelectMenu({ label, placeholder, options, value, onChange, textStyle, buttonTextStyle, fallback }: {
  label: string;
  placeholder: string;
  options: readonly { label: string; value: string }[];
  value: unknown;
  onChange: (value: string) => void;
  textStyle: TextStyle;
  buttonTextStyle: TextStyle;
  fallback: ReactNode;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  if (!usesNativePullDownMenu()) return fallback;
  const current = options.find((option) => option.value === value);
  return (
    <View style={styles.stack}>
      {label ? <Text style={textStyle}>{label}</Text> : null}
      <NativePullDownMenu style={styles.anchor}
        actions={options.map((option, index) => ({ id: String(index), title: option.label, state: option.value === value ? "on" : "off" }))}
        onAction={(index) => { const option = options[Number(index)]; if (option) onChange(option.value); }}>
        <Pressable accessibilityRole="button" accessibilityLabel={label || undefined} accessibilityValue={{ text: current?.label }}
          style={styles.trigger}>
          <Text style={[buttonTextStyle, styles.shrink]} numberOfLines={1}>{current?.label ?? placeholder}</Text>
          <ChevronDown size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textSecondary} accessible={false} />
        </Pressable>
      </NativePullDownMenu>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => ({
  stack: { gap: spacing.sm },
  anchor: { alignSelf: "flex-start" as const, maxWidth: "100%" as const },
  trigger: {
    minHeight: 44,
    flexDirection: "row" as const,
    alignItems: "center" as const,
    gap: spacing.xs,
    paddingHorizontal: spacing.lg,
    backgroundColor: colors.surfaceElevated,
    borderRadius: radius.pill,
  },
  shrink: { flexShrink: 1 },
});
