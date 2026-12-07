import { isLocalePreference, type SupportedLocale } from './locale.js';

export function usesGhostDisplayLocale(channel: string): boolean {
  return channel === 'ghosts:ui-prompts' || channel === 'ghosts:control-points:candidates'
    || channel === 'ghosts:event-sources' || channel === 'ghosts:models:list'
    || channel === 'ghosts:setup-status';
}

export function readGhostDisplayLocale(value: unknown): SupportedLocale | undefined {
  return isLocalePreference(value) && value !== 'system' ? value : undefined;
}
