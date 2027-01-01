import type { ReactNode } from "react";

export interface ShareImageNativeButtonProps {
  label: string;
  disabled: boolean;
  onPress(): void;
  children: ReactNode;
  variant?: "primary" | "secondary";
  testID?: string;
}

export function ShareImageNativeButton({
  children,
}: ShareImageNativeButtonProps) {
  return <>{children}</>;
}
