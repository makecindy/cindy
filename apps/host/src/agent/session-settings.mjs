import { setSessionEffort, setSessionFastMode } from '../../../desktop/src/main/maker-host/session-effort-store.js';
const appliedSettings = new WeakMap();
const MODEL_SWITCH_REBUILD_ERROR_CODES = new Set([
  'CODEX_MODEL_SWITCH_REQUIRES_REBUILD',
  'CLAUDE_MODEL_SWITCH_REQUIRES_REBUILD',
]);

function isModelSwitchRebuildError(error) {
  return Boolean(error && typeof error === 'object' && MODEL_SWITCH_REBUILD_ERROR_CODES.has(error.code));
}

export function rememberLiveSessionSettings(live, options) {
  appliedSettings.set(live, { ...options, providerId: options.providerId ?? null,
    planModeEnabled: options.planMode });
}

export async function applyQueuedSessionSettings(live, options, stored, control = undefined) {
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
  const storedForApply = typeof desired.model === 'string' && desired.model !== stored?.model
    ? { ...stored, model: desired.model }
    : stored;
  const allowRebuild = control?.allowRebuild === true;
  if (allowRebuild && (typeof patch.model === 'string' || Object.hasOwn(patch, 'providerId'))) {
    const nextModel = patch.model ?? storedForApply?.model;
    const nextModelOptions = Object.hasOwn(patch, 'providerId') ? { providerId: patch.providerId } : undefined;
    if (typeof nextModel === 'string' && await live.requiresModelSwitchRebuild?.(nextModel, nextModelOptions)) {
      return 'rebuild-required';
    }
  }
  try {
    await applyLiveSessionSettings(live, patch, storedForApply);
  } catch (error) {
    if (allowRebuild && isModelSwitchRebuildError(error)) return 'rebuild-required';
    throw error;
  }
  return 'applied';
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
