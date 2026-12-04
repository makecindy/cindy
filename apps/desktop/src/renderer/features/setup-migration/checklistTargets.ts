/**
 * Where each one-time setup item is done on this computer. Routes reuse the existing
 * Settings tabs; nothing here performs the setup itself.
 */
import type { SetupMigrationChecklistItem } from '../../../shared/setupMigration';
import { BUILTIN_KEY_NAMES, checklistRoute } from './checklistRoute';

export { BUILTIN_KEY_NAMES, checklistRoute };

export async function openChecklistRoute(item: SetupMigrationChecklistItem): Promise<void> {
  // The global migration host lives outside RouterProvider. Read the app router on
  // demand to avoid an eager cycle through its Settings route and this checklist.
  const { router } = await import('@/router');
  const target = checklistRoute(item);
  const { pathname, search, hash } = router.state.location;
  // Reopen even at the same URL: saved tab/search state must not override the
  // explicit destination, and repeated steps should not add browser-Back stops.
  await router.navigate(target, { replace: target === `${pathname}${search}${hash}`, state: null });
}
