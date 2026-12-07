import type { TFunction } from 'i18next';

export interface BuddySetCandidate {
  id: string;
  name: string;
  device?: string;
}

export function mobileBuddySetCopy(t: TFunction) {
  return {
    new: t('devices.companions.buddySets.new'),
    createTitle: t('devices.companions.buddySets.createTitle'),
    renameTitle: t('devices.companions.buddySets.renameTitle'),
    nameLabel: t('devices.companions.buddySets.nameLabel'),
    namePlaceholder: t('devices.companions.buddySets.namePlaceholder'),
    membersLabel: t('devices.companions.buddySets.membersLabel'),
    save: t('devices.companions.buddySets.save'),
    close: t('devices.companions.buddySets.close'),
    delete: t('devices.companions.buddySets.deleteBuddySet'),
    collapse: t('devices.companions.buddySets.collapse'),
    expand: t('devices.companions.buddySets.expand'),
    limitReached: t('devices.companions.buddySets.limitReached'),
    saveFailed: t('devices.companions.buddySets.saveFailed'),
  };
}
