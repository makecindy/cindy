import { expect, it } from 'vitest';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current';
import { watchSessionPermissionChanges } from '../sessionPermissionChange';
import { commitSessionPermissionModeWith, createSetSessionPlanMode } from '../sessionPermissionSettings';

it.each(['permission', 'plan'])('does not cancel recovery when %s change is refused', async (mode) => {
  const id = 'review-shared-task';
  const db = { query: async () => [] } as never;
  setCurrentDbClient(db, 'review-owner');
  const watch = watchSessionPermissionChanges(id);
  const refused = new Error('Settings are managed by the owner');
  const ports = {
    maker: { getSession: () => undefined },
    assertPermissionSettingsEditable: async () => { throw refused; },
    markRemoteSettingPersistedInsideHandler() {},
    log: { warn() {} } as never,
  };
  try {
    const change = mode === 'permission'
      ? commitSessionPermissionModeWith({
          ...ports, broadcastSessionPatched() {}, syncBotLinkedLanePermissions: async () => {}, onBotPermissionChanged() {},
        }, id, 'default')
      : createSetSessionPlanMode({ ...ports, persistSessionFields: async () => {} })(id, true);
    await expect(change).rejects.toBe(refused);
    expect(watch.signal.aborted).toBe(false);
  } finally {
    watch.dispose();
    clearCurrentDbClient(db);
  }
});
