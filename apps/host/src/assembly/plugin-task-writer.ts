import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { assertGhostPrefsWritable } from '../../../desktop/src/main/cindy-brain/ghostPreferenceRelocation.js';
import { getHostPluginErrandStore } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import { capturePluginTaskWriter } from '../agent/m7/pluginTaskRetirementCore.js';
import type { HostPluginTaskExecutionPorts } from '../plugins/pluginTaskCreationCore.js';
import type { createHostPluginRuntime } from '../plugins/runtime.js';
import { createPluginTaskPermissions } from './plugin-task-permissions.js';

type Sources = NonNullable<HostPluginTaskExecutionPorts['taskPermissions']>;
type PermissionAuthority = Pick<Parameters<typeof createPluginTaskPermissions>[0],
  'owner' | 'profileDir' | 'assertWritable' | 'admission' | 'profileHoldGeneration' | 'confirmations'>;

export function bindRetiredTaskWriter(ports: PermissionAuthority & Pick<Sources, 'session' | 'publish' | 'watchStart'> & {
  current(): boolean;
  plugin: Awaited<ReturnType<typeof createHostPluginRuntime>>['getGhostReadOnly'];
}): Sources | undefined {
  const lease = ports.admission();
  if (!lease) return;
  let check: ReturnType<typeof capturePluginTaskWriter>;
  try { check = capturePluginTaskWriter(lease, ports.owner); }
  catch { return; }
  if (!check) return;
  const assertWritable = () => {
    if (!ports.current() || ports.admission() !== lease) throw new Error('PERMISSION_DENIED');
    ports.assertWritable();
    check();
  };
  const { t } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  function installed(id: string) {
    const plugin = ports.plugin(id);
    if (!plugin?.enabled || installedGhostStoragePart(plugin) !== id) throw new Error('PERMISSION_DENIED');
    return plugin;
  }
  return {
    session: ports.session,
    watchStart: ports.watchStart,
    configuration(id) {
      if (installed(id).manifest.showTaskPreferences === false) return null;
      const store = getHostPluginErrandStore();
      store.invalidateIfChanged();
      const cfg = store.readStrict().errand[id] ?? {};
      return { mode: cfg.permissionMode ?? 'ask', revision: JSON.stringify(cfg) };
    },
    updateConfiguration(id, mode, guard) {
      const beforePublish = () => {
        guard();
        assertWritable();
        if (installed(id).manifest.showTaskPreferences === false) throw new Error('PERMISSION_DENIED');
        assertGhostPrefsWritable('ghost-errand-prefs.json');
      };
      beforePublish();
      const store = getHostPluginErrandStore();
      store.invalidateIfChanged();
      const { errand } = store.readStrict();
      store.writePatch({ errand: { ...errand, [id]: { ...errand[id], permissionMode: mode } } }, undefined, beforePublish);
    },
    publish: ports.publish,
    bind: (runtime, origins) => createPluginTaskPermissions({
      ...ports, origins, runtime, assertWritable, translate: t, pluginName: id => installed(id).manifest.name,
    }),
  };
}
