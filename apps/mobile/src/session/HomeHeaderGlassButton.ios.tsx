import type { ComponentProps } from "react";
import { NativeChromeButton } from "@/platform/chrome/NativeChromeButton.ios";
import type { HomeHeaderGlassButton as FallbackButton } from "./HomeHeaderGlassButton";

export function HomeHeaderGlassButton({
  accessibilityLabel,
  ...props
}: ComponentProps<typeof FallbackButton>) {
  return <NativeChromeButton {...props} label={accessibilityLabel} />;
}
