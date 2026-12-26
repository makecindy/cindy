import { Folder, Gamepad2, Globe, Monitor, PanelsTopLeft, Smartphone } from 'lucide-react-native';
import type { TaskShortcut } from './taskShortcuts';

export function taskShortcutIcon(icon: TaskShortcut['icon']) {
  switch (icon) {
    case 'desktop': return Monitor;
    case 'files': return Folder;
    case 'screen': return Smartphone;
    case 'gamepad': return Gamepad2;
    case 'globe': return Globe;
    case 'panel': return PanelsTopLeft;
  }
}
