import {
  ClipboardList,
  CodeXml,
  Hand,
  Shield,
  Sparkles,
  LockOpen,
  type LucideIcon,
} from 'lucide-react-native';
import { i18n } from '@/i18n';
import type { ThemeColors } from '@/theme';

export type PermissionAccent = 'neutral' | 'auto' | 'bypass';

export interface PermissionPresentation {
  Icon: LucideIcon;
  label: string;
  description: string;
  accent: PermissionAccent;
}

interface PermissionPresentationMeta {
  Icon: LucideIcon;
  labelKey: string;
  accent: PermissionAccent;
}

const PRESENTATION_META: Record<string, PermissionPresentationMeta> = {
  default: { Icon: Hand, labelKey: 'interaction.permission.mode.default', accent: 'neutral' },
  ask: { Icon: Hand, labelKey: 'interaction.permission.mode.default', accent: 'neutral' },
  acceptEdits: { Icon: CodeXml, labelKey: 'interaction.permission.mode.acceptEdits', accent: 'neutral' },
  plan: { Icon: ClipboardList, labelKey: 'interaction.permission.mode.plan', accent: 'neutral' },
  auto: { Icon: Sparkles, labelKey: 'interaction.permission.mode.auto', accent: 'neutral' },
  bypassPermissions: { Icon: LockOpen, labelKey: 'interaction.permission.mode.bypass', accent: 'neutral' },
};

export function permissionPresentation(id: string, fallbackLabel?: string): PermissionPresentation {
  const meta = PRESENTATION_META[id];
  if (!meta) return { Icon: Shield, label: fallbackLabel || id, description: '', accent: 'neutral' };
  const descriptionId = id === 'ask' ? 'default' : id === 'bypassPermissions' ? 'bypass' : id;
  return {
    Icon: meta.Icon,
    label: i18n.t(meta.labelKey),
    description: i18n.t(`interaction.permission.description.${descriptionId}`),
    accent: meta.accent,
  };
}

export function permissionAccentColor(accent: PermissionAccent, colors: ThemeColors): string {
  if (accent === 'auto') return colors.permAutoAccent;
  if (accent === 'bypass') return colors.statusAccent;
  return colors.textSecondary;
}
