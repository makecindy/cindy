import { Host } from "@expo/ui";
import { Button, Label } from "@expo/ui/swift-ui";
import {
  disabled,
  controlSize,
  foregroundStyle,
  frame,
} from "@expo/ui/swift-ui/modifiers";
import { useTheme } from "@/theme";
import { useNativeGlassButtonStyle } from "@/platform/chrome/nativeGlassButtonStyle.ios";
import type { ShareImageNativeButtonProps } from "./ShareImageNativeButton";

export function ShareImageNativeButton(props: ShareImageNativeButtonProps) {
  const { colors, mode } = useTheme();
  const prominent = props.variant !== "secondary";
  const glassStyle = useNativeGlassButtonStyle({ prominent });
  const foreground = prominent ? colors.ctaText : colors.textPrimary;

  return (
    <Host
      colorScheme={mode}
      {...(prominent ? { seedColor: colors.cta } : {})}
      ignoreSafeArea="all"
      matchContents
      style={{ flexShrink: 0 }}
    >
      <Button
        testID={props.testID ?? "session.shareImage.share"}
        onPress={() => {
          if (!props.disabled) props.onPress();
        }}
        modifiers={[
          ...glassStyle,
          controlSize("large"),
          frame({ minWidth: 112, minHeight: 44 }),
          disabled(props.disabled),
        ]}
      >
        <Label
          title={props.label}
          systemImage={prominent ? "square.and.arrow.up" : "doc.text"}
          modifiers={[foregroundStyle(foreground)]}
        />
      </Button>
    </Host>
  );
}
