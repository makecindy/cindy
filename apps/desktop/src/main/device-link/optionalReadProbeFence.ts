import { throwIpcError } from '../utils/ipcValidate';

export const MAX_SETTLED_PROBE_FENCES = 4096;
export const MAX_PROBE_TOKEN_LENGTH = 128;

interface OptionalReadProbeFenceEntry {
  deviceId: string;
  closeEpoch: number;
}

export interface OptionalReadProbeAdmission {
  capturedCloseEpoch?: number;
  release?: () => void;
}

export interface OptionalReadProbeFence {
  admit(
    windowKey: string | number,
    deviceId: string,
    scheduling: unknown,
  ): OptionalReadProbeAdmission;
  clearWindow(windowKey: string | number): void;
}

/**
 * 主进程侧可选只读单飞探测的 closeEpoch 围栏：
 * 当多窗口中窗口 A 触发 closeLink 翻代而窗口 B 的 leader 回包抢在 PEER_LINK_CLOSED 之前到达时，
 * 跟随者携带的 origin probe token 仍可在此被主进程权威拦截，杜绝跨 closeEpoch 重开已关闭链路。
 */
export function createOptionalReadProbeFence(
  getCloseEpoch: (deviceId: string) => number,
): OptionalReadProbeFence {
  const inFlightByWindow = new Map<string | number, Map<string, OptionalReadProbeFenceEntry>>();
  const settledByWindow = new Map<string | number, Map<string, OptionalReadProbeFenceEntry>>();

  function parseProbeHint(scheduling: unknown): { token?: string; followToken?: string } | null {
    if (!scheduling || typeof scheduling !== 'object' || !('optionalReadProbe' in scheduling)) {
      return null;
    }
    const raw = (scheduling as { optionalReadProbe?: unknown }).optionalReadProbe;
    if (!raw || typeof raw !== 'object') return null;
    const rawToken = (raw as { token?: unknown }).token;
    const rawFollow = (raw as { followToken?: unknown }).followToken;
    const token =
      typeof rawToken === 'string' && rawToken.length > 0 && rawToken.length <= MAX_PROBE_TOKEN_LENGTH
        ? rawToken
        : undefined;
    const followToken =
      typeof rawFollow === 'string' && rawFollow.length > 0 && rawFollow.length <= MAX_PROBE_TOKEN_LENGTH
        ? rawFollow
        : undefined;
    if (!token && !followToken) return null;
    return { token, followToken };
  }

  function recordSettled(
    windowKey: string | number,
    token: string,
    entry: OptionalReadProbeFenceEntry,
  ): void {
    let settled = settledByWindow.get(windowKey);
    if (!settled) {
      settled = new Map<string, OptionalReadProbeFenceEntry>();
      settledByWindow.set(windowKey, settled);
    }
    if (settled.has(token)) {
      settled.delete(token);
    } else if (settled.size >= MAX_SETTLED_PROBE_FENCES) {
      settled.delete(settled.keys().next().value!);
    }
    settled.set(token, entry);
  }

  return {
    admit(windowKey, deviceId, scheduling) {
      const hint = parseProbeHint(scheduling);
      if (!hint) return {};
      const currentEpoch = getCloseEpoch(deviceId);
      let fenceEpoch = currentEpoch;
      if (hint.followToken) {
        const followed =
          inFlightByWindow.get(windowKey)?.get(hint.followToken) ??
          settledByWindow.get(windowKey)?.get(hint.followToken);
        if (followed) {
          if (followed.deviceId !== deviceId || followed.closeEpoch !== currentEpoch) {
            throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'link closed while waiting for capability probe');
          }
          fenceEpoch = followed.closeEpoch;
        } else if (currentEpoch > 0) {
          throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'link closed while waiting for capability probe');
        }
      }
      if (!hint.token) {
        return { capturedCloseEpoch: fenceEpoch };
      }
      let inFlight = inFlightByWindow.get(windowKey);
      if (!inFlight) {
        inFlight = new Map<string, OptionalReadProbeFenceEntry>();
        inFlightByWindow.set(windowKey, inFlight);
      }
      const existing = inFlight.get(hint.token);
      if (existing && (existing.deviceId !== deviceId || existing.closeEpoch !== fenceEpoch)) {
        throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'link closed while waiting for capability probe');
      }
      const entry: OptionalReadProbeFenceEntry = { deviceId, closeEpoch: fenceEpoch };
      inFlight.set(hint.token, entry);
      let released = false;
      return {
        capturedCloseEpoch: fenceEpoch,
        release: () => {
          if (released) return;
          released = true;
          const map = inFlightByWindow.get(windowKey);
          if (map && map.get(hint.token!) === entry) {
            map.delete(hint.token!);
            if (map.size === 0) inFlightByWindow.delete(windowKey);
            recordSettled(windowKey, hint.token!, entry);
          }
        },
      };
    },
    clearWindow(windowKey) {
      inFlightByWindow.delete(windowKey);
      settledByWindow.delete(windowKey);
    },
  };
}
