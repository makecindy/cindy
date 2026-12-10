import { Folder, FolderOpen, type LucideIcon } from 'lucide-react';

export { pickFileIcon } from '@/components/ui/file-type-icon';

export function pickFolderIcon(expanded: boolean): LucideIcon {
  return expanded ? FolderOpen : Folder;
}
