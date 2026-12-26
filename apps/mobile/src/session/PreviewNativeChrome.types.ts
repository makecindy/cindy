import { createContext, type ReactNode } from "react";
import type { ButtonProps } from "@expo/ui/swift-ui";

export type PreviewSystemImage = NonNullable<ButtonProps["systemImage"]>;

export const PreviewNativeGroupContext = createContext(false);

export interface NativePreviewButtonProps {
  label: string;
  systemImage: PreviewSystemImage;
  onPress: () => void;
  disabled?: boolean;
  testID?: string;
  hint?: string;
  title?: string;
}

export interface NativePreviewMenuAction {
  key: string;
  label: string;
  onPress: () => void;
  disabled?: boolean;
}

export interface NativePreviewHeaderProps {
  accessory?: ReactNode;
  pageTitle?: ReactNode;
  standalone?: boolean;
  name?: string;
  onClose: () => void;
  closeLabel: string;
  closeDisabled: boolean;
  closeTestID: string;
  moreLabel: string;
  onMenuTouch?: () => void;
  onRailMenu?: (active: boolean) => void;
  actions: readonly NativePreviewMenuAction[];
}
