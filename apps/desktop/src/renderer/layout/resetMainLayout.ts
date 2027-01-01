import { prepareTabGroupReset } from '@/features/right-sidebar/tabGroups';
import { clearAllRightTabsPreferredWidths } from '@/layout/rightTabsWidthPrefs';

export function resetMainLayout(): Promise<boolean> | false {
  const tabGroups = prepareTabGroupReset();
  if (!tabGroups) return false;
  return window.electronAPI.layout.reset(tabGroups.token).then(({ persisted }) => persisted, () => false).then(persisted => {
    if (!tabGroups.finish(persisted)) return false;
    clearAllRightTabsPreferredWidths();
    return true;
  });
}
