import type { TFunction } from 'i18next';

/** A buddy private-chat row that can be put into a buddy set. */
export interface BuddySetCandidate {
  id: string;
  name: string;
  /** Computer name, only when needed to tell same-name device-level buddies apart. */
  device?: string;
}

/**
 * 「伙伴集」文案:稳定 i18n key，12 种语言的 Desktop / Mobile 资源同步维护。
 * 单独成文件以保持零重依赖:首页组件与表单都能引用而不拖入原生表单链。
 */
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
