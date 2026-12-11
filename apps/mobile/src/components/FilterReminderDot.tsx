import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { useThemedStyles, type ThemeColors } from "@/theme";
import { radius } from "@/theme/tokens";

export function FilterReminderDot({ offset, testID }: { offset?: StyleProp<ViewStyle>; testID?: string }) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View
      pointerEvents="none"
      accessible={false}
      style={[styles.dot, offset ? styles.positioned : undefined, offset]}
      testID={testID}
    />
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    dot: {
      backgroundColor: colors.statusAccent,
      borderRadius: radius.pill,
      height: 6,
      flexShrink: 0,
      width: 6,
    },
    positioned: { position: "absolute" },
  });
