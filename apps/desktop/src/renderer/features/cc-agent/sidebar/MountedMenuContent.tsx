import type { ReactNode } from 'react';

export function MountedMenuContent({ children }: { children: () => ReactNode }) {
  return children();
}
