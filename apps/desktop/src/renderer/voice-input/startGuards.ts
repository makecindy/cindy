type VoiceInputPermissionResult =
  | { ok: true; status?: string }
  | { ok: false; status?: string; error: string };

type VoiceInputReadinessResult = Awaited<ReturnType<typeof window.electronAPI.voiceInput.getReadiness>>;

type VoiceInputStartGuardsOptions = {
  requireAccessibility?: boolean;
};

export type VoiceInputStartGuardsResult =
  | {
      ok: true;
      permission: Extract<VoiceInputPermissionResult, { ok: true }>;
      accessibility: Extract<VoiceInputPermissionResult, { ok: true }>;
      readiness: VoiceInputReadinessResult;
      permissionSource: 'cache' | 'capture';
      accessibilitySource: 'async' | 'not-required';
      readinessSource: 'cache' | 'async';
    }
  | {
      ok: false;
      failed: 'permission' | 'accessibility' | 'readiness';
      permission: VoiceInputPermissionResult;
      accessibility: VoiceInputPermissionResult;
      readiness: VoiceInputReadinessResult;
      permissionSource: 'cache' | 'capture';
      accessibilitySource: 'async' | 'not-required';
      readinessSource: 'cache' | 'async';
    };

async function refreshMicrophonePermissionSnapshot(): Promise<VoiceInputPermissionResult> {
  const permissions = await window.electronAPI.voiceInput.getSystemPermissions();
  return permissions.microphone;
}

export async function requestRendererMicrophonePermission(): Promise<VoiceInputPermissionResult> {
  if (!navigator.mediaDevices?.getUserMedia) {
    return window.electronAPI.voiceInput.requestMicrophonePermission();
  }

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    const name = error && typeof error === 'object' && 'name' in error ? error.name : undefined;
    if (name === 'NotFoundError' || name === 'NotReadableError' || name === 'OverconstrainedError' || name === 'AbortError') {
      return { ok: false, status: 'device-unavailable', error: 'Microphone input device unavailable.' };
    }
    await window.electronAPI.voiceInput.setRendererMicrophonePermissionVerified(false);
    const mainResult = await window.electronAPI.voiceInput.requestMicrophonePermission();
    if (mainResult.ok) return mainResult;

    const refreshed = await refreshMicrophonePermissionSnapshot().catch(() => null);
    if (refreshed?.ok) return refreshed;

    return {
      ok: false,
      status: refreshed?.status,
      error:
        refreshed?.error ??
        (error instanceof Error
          ? error.message
          : mainResult.error || 'Microphone permission is required for voice input.'),
    };
  }
  stream.getTracks().forEach((track) => track.stop());
  await window.electronAPI.voiceInput.setRendererMicrophonePermissionVerified(true).catch(() => {});
  const refreshed = await refreshMicrophonePermissionSnapshot().catch(() => null);
  if (refreshed?.status === 'denied' || refreshed?.status === 'restricted') return refreshed;
  return refreshed?.ok ? refreshed : { ok: true, status: 'granted' };
}

export async function resolveVoiceInputStartGuards(
  options: VoiceInputStartGuardsOptions = {},
): Promise<VoiceInputStartGuardsResult> {
  const voiceInput = window.electronAPI.voiceInput;
  const cachedPermission = voiceInput.getMicrophonePermissionCached();
  const overlayChecks = options.requireAccessibility
    ? await voiceInput.getOverlayStartChecks?.()
    : undefined;
  const cachedReadiness = overlayChecks ? overlayChecks.readiness : voiceInput.getReadinessCached();
  const permissionSource = cachedPermission.ok && cachedPermission.status === 'granted'
    ? 'cache' : 'capture';
  const accessibilitySource = options.requireAccessibility ? 'async' : 'not-required';
  const readinessSource = cachedReadiness?.ok ? 'cache' : 'async';

  const permission: VoiceInputPermissionResult = permissionSource === 'cache'
    ? cachedPermission
    : { ok: true, status: 'checked-by-capture' };
  const [readiness, accessibility] = await Promise.all([
    cachedReadiness?.ok ? cachedReadiness : voiceInput.getReadiness(),
    options.requireAccessibility
      ? overlayChecks?.accessibility ?? voiceInput.getSystemPermissions().then((perms) => perms.accessibility)
      : ({ ok: true, status: 'not-required' } as const),
  ]);
  if (!permission.ok) {
    return {
      ok: false,
      failed: 'permission',
      permission,
      accessibility,
      readiness,
      permissionSource,
      accessibilitySource,
      readinessSource,
    };
  }
  if (!accessibility.ok) {
    return {
      ok: false,
      failed: 'accessibility',
      permission,
      accessibility,
      readiness,
      permissionSource,
      accessibilitySource,
      readinessSource,
    };
  }
  if (!readiness.ok) {
    return {
      ok: false,
      failed: 'readiness',
      permission,
      accessibility,
      readiness,
      permissionSource,
      accessibilitySource,
      readinessSource,
    };
  }
  return {
    ok: true,
    permission,
    accessibility,
    readiness,
    permissionSource,
    accessibilitySource,
    readinessSource,
  };
}
