import { memo, useContext, useMemo } from "react";
import { Section, Text } from "@expo/ui/swift-ui";
import {
  font,
  foregroundStyle,
  listRowBackground,
} from "@expo/ui/swift-ui/modifiers";
import { useTheme } from "@/theme";
import type { ComposerNativeSectionProps } from "./ComposerNativeSection";
import { ComposerSectionSettingsHeader } from "./composerSectionHeader";
export const ComposerNativeSection = memo(function ComposerNativeSection({
  title,
  header,
  ...props
}: ComposerNativeSectionProps) {
  const { colors } = useTheme();
  const smallHeader = useContext(ComposerSectionSettingsHeader) && !!title;
  const sectionModifiers = useMemo(
    () => [listRowBackground(colors.surfaceTranslucent)],
    [colors.surfaceTranslucent],
  );
  const smallHeaderModifiers = useMemo(
    () => [
      font({ textStyle: "footnote", weight: "semibold" }),
      foregroundStyle(colors.textTertiary),
    ],
    [colors.textTertiary],
  );
  return (
    <Section
      {...props}
      title={header || smallHeader ? undefined : title}
      header={
        header ??
        (smallHeader ? (
          <Text modifiers={smallHeaderModifiers}>
            {title}
          </Text>
        ) : undefined)
      }
      modifiers={sectionModifiers}
    />
  );
});
