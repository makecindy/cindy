export interface DeviceIdentityConflict {
  otherDeviceName: string;
  detectedAt: number;
}

export interface DeviceIdentityDirectoryRow {
  deviceId: string;
  isSelf?: boolean;
  selfName?: string | null;
}

export interface DeviceIdentityConflictMonitorDeps {
  selfDeviceId(): string;
  localDeviceNames(): readonly string[];
  readDirectory(): Promise<readonly DeviceIdentityDirectoryRow[]>;
  onChange(conflict: DeviceIdentityConflict | null): void;
  log?: { info(message: string): void; warn(message: string): void };
  now?: () => number;
}

export interface DeviceIdentityConflictMonitor {
  noteReplaced(readDirectory?: DeviceIdentityConflictMonitorDeps['readDirectory']): void;
  current(): DeviceIdentityConflict | null;
  reset(): void;
}

export const DEVICE_IDENTITY_CONFLICT_WINDOW_MS = 10 * 60_000;
const MIN_REPLACEMENTS = 2;
const SAME_REPLACEMENT_MS = 2_000;
const DIRECTORY_SAMPLE_INTERVAL_MS = 60_000;
export const DEVICE_IDENTITY_CONFLICT_QUIET_MS = 15 * 60_000;
const TRUNCATION_SAFE_LENGTH = 64;

function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

function sameReportedName(reported: string, local: string): boolean {
  const a = normalizeName(reported), b = normalizeName(local);
  if (!a || !b) return false;
  if (a === b) return true;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return shorter.length >= TRUNCATION_SAFE_LENGTH && longer.startsWith(shorter);
}

export function createDeviceIdentityConflictMonitor(
  deps: DeviceIdentityConflictMonitorDeps,
): DeviceIdentityConflictMonitor {
  const now = deps.now ?? Date.now;
  let replacedAt: number[] = [];
  let foreignName: { name: string; at: number } | null = null;
  let conflict: DeviceIdentityConflict | null = null;
  let lastSampleAt = Number.NEGATIVE_INFINITY;
  let sampling = false;
  let generation = 0;
  let quietTimer: ReturnType<typeof setTimeout> | null = null;

  const prune = (at: number) => {
    replacedAt = replacedAt.filter((t) => at - t <= DEVICE_IDENTITY_CONFLICT_WINDOW_MS);
    if (foreignName && at - foreignName.at > DEVICE_IDENTITY_CONFLICT_WINDOW_MS) foreignName = null;
  };

  const setConflict = (next: DeviceIdentityConflict | null) => {
    if (conflict === next) return;
    if (conflict && next && conflict.otherDeviceName === next.otherDeviceName) return;
    conflict = next;
    if (next) deps.log?.warn('another computer is using this device identity; asking the user to give this computer a new one');
    else deps.log?.info('device identity conflict no longer observed');
    deps.onChange(next);
  };

  const evaluate = () => {
    const at = now();
    prune(at);
    if (!foreignName) return;
    if (conflict) {
      if (conflict.otherDeviceName !== foreignName.name) {
        setConflict({ otherDeviceName: foreignName.name, detectedAt: conflict.detectedAt });
      }
      return;
    }
    if (replacedAt.length >= MIN_REPLACEMENTS) setConflict({ otherDeviceName: foreignName.name, detectedAt: at });
  };

  const noteDirectory = (rows: readonly DeviceIdentityDirectoryRow[]) => {
    const selfId = deps.selfDeviceId();
    const row = rows.find((candidate) => candidate.isSelf === true)
      ?? rows.find((candidate) => candidate.deviceId === selfId);
    const reported = typeof row?.selfName === 'string' ? row.selfName.trim() : '';
    if (!reported) return;
    if (deps.localDeviceNames().some((local) => sameReportedName(reported, local))) return;
    foreignName = { name: reported, at: now() };
    evaluate();
  };

  const maybeSample = (readDirectory: DeviceIdentityConflictMonitorDeps['readDirectory']) => {
    const at = now();
    if (conflict || sampling || replacedAt.length < MIN_REPLACEMENTS) return;
    if (at - lastSampleAt < DIRECTORY_SAMPLE_INTERVAL_MS) return;
    lastSampleAt = at;
    sampling = true;
    const started = generation;
    void readDirectory().then(
      (rows) => { if (started === generation) noteDirectory(rows); },
      () => { },
    ).finally(() => { if (started === generation) sampling = false; });
  };

  const armQuietClear = () => {
    if (quietTimer) clearTimeout(quietTimer);
    quietTimer = setTimeout(() => {
      quietTimer = null;
      replacedAt = [];
      foreignName = null;
      setConflict(null);
    }, DEVICE_IDENTITY_CONFLICT_QUIET_MS);
    (quietTimer as { unref?: () => void }).unref?.();
  };

  return {
    noteReplaced(readDirectory = deps.readDirectory) {
      const at = now();
      const last = replacedAt[replacedAt.length - 1];
      if (last === undefined || at - last >= SAME_REPLACEMENT_MS) replacedAt.push(at);
      prune(at);
      armQuietClear();
      evaluate();
      maybeSample(readDirectory);
    },
    current: () => conflict,
    reset() {
      generation += 1;
      sampling = false;
      lastSampleAt = Number.NEGATIVE_INFINITY;
      replacedAt = [];
      foreignName = null;
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = null;
      setConflict(null);
    },
  };
}
