const CONTEXT_STATES = ['running', 'suspended', 'closed', 'interrupted'] as const;
const TRACK_READY_STATES = ['live', 'ended'] as const;

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function controlledState<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? value as T
    : null;
}

function trackDiagnostic(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null;
  const track = value as Record<string, unknown>;
  return {
    enabled: typeof track.enabled === 'boolean' ? track.enabled : null,
    muted: typeof track.muted === 'boolean' ? track.muted : null,
    readyState: controlledState(track.readyState, TRACK_READY_STATES),
  };
}

export function captureEventDiagnostic(
  event: string,
  details: Record<string, unknown> = {},
): Record<string, unknown> | null {
  if (event === 'track_ended' || event === 'keep_alive_track_ended') {
    return { event, track: trackDiagnostic(details) };
  }
  if (event === 'audio_frame_stalled') {
    const tracks = Array.isArray(details.tracks)
      ? details.tracks
        .map(trackDiagnostic)
        .filter((track): track is Record<string, unknown> => track !== null)
      : [];
    return {
      event,
      elapsedMs: finiteNumber(details.elapsedMs),
      contextState: controlledState(details.contextState, CONTEXT_STATES),
      tracks,
    };
  }
  if (event === 'context_state_changed') {
    const contextState = controlledState(details.state, CONTEXT_STATES);
    if (!contextState || contextState === 'running') return null;
    return {
      event,
      contextState,
      sampleRate: finiteNumber(details.sampleRate),
    };
  }
  if (event === 'direct_capture_power_release_stop_failed') {
    return { event };
  }
  return null;
}

export function captureEventDebugDetails(
  details: Record<string, unknown> = {},
): Record<string, number | boolean> {
  const fields: Record<string, number | boolean> = {};
  for (const [key, value] of Object.entries(details)) {
    if (typeof value === 'boolean') fields[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) fields[key] = value;
  }
  return fields;
}
