export interface BotLinkedProject {
  path: string;
  addedAt: string;
  deviceId?: string;
}

export interface BotProjectOption {
  id: string;
  name: string;
  path: string;
  deviceId?: string;
  linked: boolean;
  available: boolean;
}

export function isWorkbenchTaskSource(source: string | null | undefined): boolean {
  return source == null || source === 'desktop' || source === 'plugin';
}
