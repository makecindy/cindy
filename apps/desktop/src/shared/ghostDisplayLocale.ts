import { isLocalePreference, type SupportedLocale } from './locale.js';

export function usesGhostDisplayLocale(channel: string): boolean {
  return channel === 'ghosts:ui-prompts' || channel === 'ghosts:control-points:candidates'
    || channel === 'ghosts:event-sources' || channel === 'ghosts:models:list'
    || channel === 'ghosts:setup-status' || channel === 'ghosts:reusable-accounts';
}

export function usesHostUiLocale(channel: string): boolean {
  return usesGhostDisplayLocale(channel)
    || channel === 'maker:remote-ssh:connect'
    || channel === 'maker:remote-ssh:install-agent'
    || channel === 'maker:remote-ssh:prepare-codex-daemon'
    || channel === 'maker:remote-ssh:list-codex-models'
    || channel === 'local-db:bots:generate-draft'
    || channel === 'ghosts:library-delete'
    || channel === 'ghosts:library-pick-location'
    || channel === 'ghosts:library-reattach-legacy'
    || channel === 'ghosts:library-relocate'
    || channel === 'ghosts:library-revert-default';
}

export function readGhostDisplayLocale(value: unknown): SupportedLocale | undefined {
  return isLocalePreference(value) && value !== 'system' ? value : undefined;
}
