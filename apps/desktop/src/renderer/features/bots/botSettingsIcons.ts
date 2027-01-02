import { AudioLines, Brain, Clock3, FileText, FolderOpen, History, Image, Info, MessageCircle, Settings2, Sparkles, UserRound, type LucideIcon } from 'lucide-react';

export const botSettingsIcons = {
  profile: Info,
  personality: UserRound,
  workRules: FileText,
  wallpaper: Image,
  memory: Brain,
  projects: FolderOpen,
  model: Sparkles,
  voice: AudioLines,
  capabilities: Settings2,
  channels: MessageCircle,
  routines: Clock3,
  history: History,
  advanced: FolderOpen,
} satisfies Record<string, LucideIcon>;
