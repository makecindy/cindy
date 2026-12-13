import type { ReactNode } from "react";

export interface ShareImageNativeButtonProps {
  label: string;
  disabled: boolean;
  onPress(): void;
  children: ReactNode;
}

export function ShareImageNativeButton({
  children,
}: ShareImageNativeButtonProps) {
  return <>{children}</>;
}
