import { useState, type ReactNode } from 'react';

export function MountOnFirstOpen({ open, children }: { open: boolean; children: () => ReactNode }) {
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  return open || opened ? children() : null;
}
