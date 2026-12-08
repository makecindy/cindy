import { readProjectDirectories, hasUnreadableProjectDirectories } from './projectDirectoryStore.js';
import { readMutedProjects, hasUnreadableProjectMutes } from './projectNotificationMuteStore.js';
import { readProjectIcons, hasUnreadableProjectIcons } from './projectIconStore.js';

export function readRelocationSettingsKeys(): string[] | null {
  if (hasUnreadableProjectDirectories() || hasUnreadableProjectIcons() || hasUnreadableProjectMutes()) return null;
  const writable = Object.entries(readProjectDirectories())
    .filter(([, directories]) => directories.some(directory => directory.access === 'write'))
    .map(([key]) => key);
  return [...Object.keys(readProjectIcons()), ...readMutedProjects(), ...writable];
}
