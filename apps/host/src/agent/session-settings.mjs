import { setSessionEffort, setSessionFastMode } from '../../../desktop/src/main/maker-host/session-effort-store.js';
const appliedSettings = new WeakMap();

export function rememberLiveSessionSettings(live, options) {
  appliedSettings.set(live, { ...options, providerId: options.providerId ?? null,
    planModeEnabled: options.planMode });
}

export async function applyQueuedSessionSettings(live, options, stored) {
  const previous = appliedSettings.get(live) ?? stored;
  const desired = { ...options, providerId: options.providerId ?? null };
  const current = { ...previous,
    ...(typeof live.model === 'string' ? { model: live.model } : {}),
    ...(live.stablePermissionModeState?.mode ? { permissionMode: live.stablePermissionModeState.mode } : {}),
  };
  const patch = {};
  for (const key of ['model', 'providerId', 'permissionMode', 'effort', 'fastMode']) {
    if (desired[key] !== undefined && desired[key] !== current[key]) patch[key] = desired[key];
  }
  if (Object.hasOwn(patch, 'providerId') && typeof desired.model === 'string') patch.model = desired.model;
  await applyLiveSessionSettings(live, patch, stored);
}

export async function applyLiveSessionSettings(live, patch, stored) {
  if (!live) return;
  const remember = fields => appliedSettings.set(live, { ...(appliedSettings.get(live) ?? stored), ...fields });
  if (typeof patch.permissionMode === 'string') {
    await live.setPermissionMode(patch.permissionMode);
    remember({ permissionMode: patch.permissionMode });
  }
  if (typeof patch.model === 'string' || Object.hasOwn(patch, 'providerId')) {
    await live.setModel(patch.model ?? stored.model, {
      ...(Object.hasOwn(patch, 'providerId') ? { providerId: patch.providerId } : {}),
      ...(typeof patch.effort === 'string' ? { effort: patch.effort } : {}),
    });
    remember({ model: patch.model ?? stored.model,
      ...(Object.hasOwn(patch, 'providerId') ? { providerId: patch.providerId } : {}),
      ...(typeof patch.effort === 'string' ? { effort: patch.effort } : {}) });
    if (typeof patch.effort === 'string' && typeof live.id === 'string') setSessionEffort(live.id, patch.effort);
  } else if (typeof patch.effort === 'string') {
    await live.setEffort(patch.effort);
    if (typeof live.id === 'string') setSessionEffort(live.id, patch.effort);
    remember({ effort: patch.effort });
  }
  if (typeof patch.fastMode === 'boolean' || patch.fastMode === 'ultrafast') {
    await live.setFastMode(patch.fastMode);
    if (typeof live.id === 'string') setSessionFastMode(live.id, patch.fastMode);
    remember({ fastMode: patch.fastMode });
  }
  if (typeof patch.planModeEnabled === 'boolean') {
    await live.setPlanMode(patch.planModeEnabled);
    remember({ planModeEnabled: patch.planModeEnabled });
  }
}
