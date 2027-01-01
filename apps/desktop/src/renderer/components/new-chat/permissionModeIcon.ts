import { ClipboardList, CodeXml, Hand, LockOpen, Sparkles } from 'lucide-react';

const PERMISSION_ICONS: Record<string, typeof Hand> = {
  ask: Hand,
  default: Hand,
  acceptEdits: CodeXml,
  plan: ClipboardList,
  auto: Sparkles,
  bypassPermissions: LockOpen,
};

export function permissionModeIcon(mode: string) {
  return PERMISSION_ICONS[mode] ?? Hand;
}
