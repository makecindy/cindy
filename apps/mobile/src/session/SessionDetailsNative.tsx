import type { ReactNode } from "react";
import type { ScrollViewProps } from "react-native";

export interface SessionDetailsNativeProps {
  visible: boolean;
  title: string;
  backLabel: string;
  onClose(): void;
  onClosed?: () => void;
  onBack?: () => void;
  children: ReactNode;
  footer?: ReactNode;
  pinnedTop?: ReactNode;
  renderScrollContent?: (props: Pick<ScrollViewProps, "style" | "contentContainerStyle" | "keyboardShouldPersistTaps" | "testID">) => ReactNode;
  contentPaddingTop?: number;
}

export interface SessionDetailsTrailingAction {
  label: string;
  testID: string;
  systemImage?: 'xmark';
  disabled?: boolean;
  danger?: boolean;
  onPress(): void;
}

export interface SessionDetailsAction {
  icon?: import("lucide-react-native").LucideIcon;
  label: string;
  testID: string;
  disabled?: boolean;
  danger?: boolean;
  trailingAction?: SessionDetailsTrailingAction;
  onPress(): void;
}

export function SessionDetailsNative(_props: SessionDetailsNativeProps) {
  return null;
}
export function SessionDetailsNativeHeading(
  _props: Pick<SessionDetailsNativeProps, 'title' | 'backLabel' | 'onBack'>,
) {
  return null;
}
export function SessionDetailsNativeActions(_props: {
  actions: SessionDetailsAction[];
}) {
  return null;
}
