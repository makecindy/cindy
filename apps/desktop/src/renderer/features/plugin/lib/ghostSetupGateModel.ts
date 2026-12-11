import type { GhostSetupStatus } from '../../../../shared/ghost';

type Translator = (key: string, options?: Record<string, unknown>) => string;

export function formatSetupGateDescription(status: GhostSetupStatus, t: Translator): string {
  const anySep = t('settings.ghosts.setupGate.anySeparator');
  const groupSep = t('settings.ghosts.setupGate.groupSeparator');
  if (status.missingGroups.length > 0) {
    const items = [
      ...status.missingGroups.map((group) => group.map((item) => item.label).join(anySep)),
      ...status.reauth.map((item) => item.label),
    ].join(groupSep);
    return t('settings.ghosts.setupGate.descriptionMissing', { items });
  }
  const items = status.reauth.map((item) => item.label).join(groupSep);
  return t('settings.ghosts.setupGate.descriptionReauth', { items });
}
