import type { SetupMigrationChecklistItem } from '../../../shared/setupMigration';
import { BUILTIN_KEY_NAMES, checklistRoute } from './checklistRoute';

export { BUILTIN_KEY_NAMES, checklistRoute };

export async function openChecklistRoute(item: SetupMigrationChecklistItem): Promise<void> {
  const { router } = await import('@/router');
  const target = checklistRoute(item);
  const { pathname, search, hash } = router.state.location;
  await router.navigate(target, { replace: target === `${pathname}${search}${hash}`, state: null });
}
