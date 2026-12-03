import type { ReactNode } from "react";
import type { CommonViewModifierProps } from '@expo/ui/swift-ui';
export interface ComposerNativeRowProps extends CommonViewModifierProps {
  leading?: ReactNode;
  accessory?: ReactNode;
  /** 行尾、配置按钮之前的一个系统菜单(如模型行的强度按钮)：自己接管点按，不触发这一行的 onPress。 */
  quickMenu?: ReactNode;
  optionsIcon?: ReactNode;
  selectionIcon?: ReactNode;
  title: string;
  titleAccessory?: ReactNode;
  subtitleContent?: ReactNode;
  subtitle?: string;
  selected?: boolean;
  disabled?: boolean;
  onPress(): void;
  onOptions?(): void;
  optionsLabel?: string;
  testID?: string;
}
export function ComposerNativeRow(_props: ComposerNativeRowProps) {
  return null;
}
