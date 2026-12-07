import {
  BookOpen,
  CalendarDays,
  ChartColumn,
  Code,
  ContactRound,
  FilePen,
  FilePenLine,
  FileText,
  Globe,
  MessageCircle,
  PenLine,
  Podcast,
  Puzzle,
  SquarePen,
  TabletSmartphone,
  Workflow,
  type LucideIcon,
} from 'lucide-react';

import { DatabaseStackIcon } from '@/components/sidebar/DatabaseStackIcon';
import { FolderOpenMotionIcon } from '@/components/sidebar/FolderOpenMotionIcon';
import { ImageSunriseIcon } from '@/components/sidebar/ImageSunriseIcon';
import type { GhostMainViewDecl, GhostMainViewIcon } from '../../shared/ghost';

export const MAIN_VIEW_ICONS = {
  puzzle: Puzzle,
  globe: Globe,
  code: Code,
  folder: FolderOpenMotionIcon,
  database: DatabaseStackIcon,
  'chart-column': ChartColumn,
  image: ImageSunriseIcon,
  'message-circle': MessageCircle,
  'calendar-days': CalendarDays,
  'tablet-smartphone': TabletSmartphone,
  'contact-round': ContactRound,
  podcast: Podcast,
  workflow: Workflow,
  'file-pen': FilePen,
  'file-pen-line': FilePenLine,
  'file-text': FileText,
  'square-pen': SquarePen,
  'pen-line': PenLine,
  'book-open': BookOpen,
} satisfies Record<GhostMainViewIcon, LucideIcon> & Record<string, LucideIcon>;

export type MainViewIconName = keyof typeof MAIN_VIEW_ICONS;

function isMainViewIconName(name: unknown): name is MainViewIconName {
  return typeof name === 'string' && Object.hasOwn(MAIN_VIEW_ICONS, name);
}

export function mainViewIconName(view?: GhostMainViewDecl): MainViewIconName {
  if (isMainViewIconName(view?.preferredIcon)) return view.preferredIcon;
  return isMainViewIconName(view?.icon) ? view.icon : 'puzzle';
}
