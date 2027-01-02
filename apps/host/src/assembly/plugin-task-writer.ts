import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { assertGhostPrefsWritable } from '../../../desktop/src/main/cindy-brain/ghostPreferenceRelocation.js';
import { getHostPluginErrandStore } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import { capturePluginTaskWriter } from '../agent/m7/pluginTaskRetirementCore.js';
import type { createHostConfirmations } from '../host-confirmations.js';
import type { HostPluginTaskExecutionPorts } from '../plugins/pluginTaskCreationCore.js';
import type { createHostPluginRuntime } from '../plugins/runtime.js';
import { buildWriteAccessDialogCopy, createPluginTaskPermissions, type WriteAccessMode } from './plugin-task-permissions.js';

const DEFAULT_MAIN_WINDOW_CONFIRM_TIMEOUT_MS = 120_000;

type Sources = NonNullable<HostPluginTaskExecutionPorts['taskPermissions']>;
type PermissionAuthority = Omit<Pick<Parameters<typeof createPluginTaskPermissions>[0],
  'owner' | 'profileDir' | 'assertWritable' | 'admission' | 'profileHoldGeneration' | 'confirmations'>, 'confirmations'> & {
  confirmations: Parameters<typeof createPluginTaskPermissions>[0]['confirmations'] & {
    canSelectMainPromptDocument?: () => boolean;
    selectMainPromptDocument?: () => ReturnType<ReturnType<typeof createHostConfirmations>['selectMainPromptDocument']>;
  };
  confirmTimeoutMs?: number;
};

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
  function configuration(id: string) {
    if (installed(id).manifest.showTaskPreferences === false) return null;
    const store = getHostPluginErrandStore();
    store.invalidateIfChanged();
    const cfg = store.readStrict().errand[id] ?? {};
    return { mode: cfg.permissionMode ?? 'ask', revision: JSON.stringify(cfg) };
  }
  const canSelectMain = ports.confirmations.canSelectMainPromptDocument;
  const selectMain = ports.confirmations.selectMainPromptDocument;
  const confirmTimeoutMs = ports.confirmTimeoutMs ?? DEFAULT_MAIN_WINDOW_CONFIRM_TIMEOUT_MS;
  return {
    session: ports.session,
    watchStart: ports.watchStart,
    assertWritable,
    configuration,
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
    canConfirmMainWindow: () => Boolean(selectMain && (canSelectMain ? canSelectMain() : true)),
    ...(selectMain ? {
      async confirmMainWindow(plugin: string, mode: WriteAccessMode, guard: () => void, signal: AbortSignal) {
        if (canSelectMain && !canSelectMain()) return false;
        assertWritable();
        guard();
        const owner = ports.owner();
        const target = selectMain();
        if (!target || target.registration.signal.aborted || !owner?.dataOwnerId
          || !matchesHostIpcOwnerStamp(target.registration.owner, owner)) {
          return false;
        }
        ports.confirmations.assertEndorsed(target.registration);
        const holdAtStart = ports.profileHoldGeneration();
        const dialog = buildWriteAccessDialogCopy({
          plugin,
          pluginName: installed(plugin).manifest.name,
          mode,
          hasConfiguration: configuration(plugin) !== null,
          translate: t,
        });
        const timeout = new AbortController();
        const timer = setTimeout(() => timeout.abort(), confirmTimeoutMs);
        timer.unref?.();
        const combined = AbortSignal.any([target.registration.signal, signal, timeout.signal]);
        let decision: boolean | undefined;
        const assertPromptCurrent = () => {
          if (combined.aborted) throw new Error('PERMISSION_DENIED');
          assertWritable();
          guard();
          if (ports.profileHoldGeneration() !== holdAtStart) throw new Error('PERMISSION_DENIED');
          const currentOwner = ports.owner();
          if (!currentOwner?.dataOwnerId || !matchesHostIpcOwnerStamp(target.registration.owner, currentOwner)) {
            throw new Error('PERMISSION_DENIED');
          }
          ports.confirmations.assertEndorsed(target.registration);
        };
        try {
          assertPromptCurrent();
          const answer = await ports.confirmations.confirmDocument({
            registration: target.registration,
            signal: combined,
            assertCurrent: assertPromptCurrent,
          }, dialog, (registration, confirmed) => {
            if (registration === target.registration) decision = confirmed;
          });
          if (combined.aborted) return false;
          assertPromptCurrent();
          return answer === true && decision === true;
        } finally {
          clearTimeout(timer);
        }
      },
    } : {}),
    bind: (runtime, origins) => createPluginTaskPermissions({
      ...ports, origins, runtime, assertWritable, translate: t, pluginName: id => installed(id).manifest.name,
    }),
  };
}
