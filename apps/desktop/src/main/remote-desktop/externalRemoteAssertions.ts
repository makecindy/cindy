const UU_REASON = 'UURemote Disable Display Sleep';
const YOSEI_REASON = 'Yosei: a device is showing this display';
const APPLE_REASON = 'Remote user is connected';
const ASSERTION = /^pid (\d+)\((.+?)\):\s*\[(0x[\da-fA-F]+)\]\s+(\d+):([0-5]\d):([0-5]\d)\s+(\w+)\s+named:\s*"(.*)"$/;
const METADATA = /^(?:Timeout will fire in |Details:|Localized=|Resources:|Created for PID:)/;
const KERNEL = /^(?:Kernel Assertions:\s+0x[\da-f]+(?:=|\s|$)|No kernel assertions\.?$)/i;

export function parseExternalRemoteAssertions(
  stdout: string,
): { uu: boolean; yosei: boolean; apple: boolean; appleActive: boolean } | null {
  if (typeof stdout !== 'string' || /[\0\uFFFD]/.test(stdout)) return null;
  const lines = stdout.split(/\r?\n/).map((line) => line.trim());
  const header = lines.indexOf('Assertion status system-wide:');
  const owners = lines.indexOf('Listed by owning process:');
  const end = lines.findIndex((line) => KERNEL.test(line));
  if (
    header < 0 || owners <= header || end <= owners ||
    header !== lines.lastIndexOf('Assertion status system-wide:') ||
    owners !== lines.lastIndexOf('Listed by owning process:')
  ) return null;

  const summary = new Map<string, boolean>();
  for (const line of lines.slice(header + 1, owners)) {
    if (!line) continue;
    const entry = /^(\w+)\s+([01])$/.exec(line);
    if (!entry || summary.has(entry[1])) return null;
    summary.set(entry[1], entry[2] === '1');
  }

  let uu = false;
  let yosei = false;
  const connected = new Map<string, number>();
  const active = new Map<string, number>();
  let displaySleepHeld = false;
  let systemSleepHeld = false;
  const ids = new Set<string>();
  for (const line of lines.slice(owners + 1, end)) {
    if (!line || (ids.size && METADATA.test(line))) continue;
    const entry = ASSERTION.exec(line);
    if (!entry) return null;
    const [, pid, owner, id, hours, minutes, seconds, type, reason] = entry;
    if (ids.has(id)) return null;
    ids.add(id);
    const display = type === 'PreventUserIdleDisplaySleep' || type === 'NoDisplaySleepAssertion';
    const system = type === 'PreventSystemSleep';
    displaySleepHeld ||= display;
    systemSleepHeld ||= system;
    if (owner === 'UURemoteServer' && (display || reason === UU_REASON)) {
      if (type !== 'PreventUserIdleDisplaySleep' || reason !== UU_REASON) return null;
      uu = true;
    }
    if (owner === 'Yosei' && (display || reason === YOSEI_REASON)) {
      if (type !== 'PreventUserIdleDisplaySleep' || reason !== YOSEI_REASON) return null;
      yosei = true;
    }
    if (owner !== 'screensharingd') continue;
    const age = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
    if (!Number.isSafeInteger(age)) return null;
    if (system || reason === APPLE_REASON) {
      if (!system || reason !== APPLE_REASON) return null;
      connected.set(pid, Math.max(connected.get(pid) ?? 0, age));
    } else if (type === 'UserIsActive' && reason === 'Remote user active') {
      active.set(pid, Math.min(active.get(pid) ?? Infinity, age));
    }
  }
  if (
    summary.get('PreventUserIdleDisplaySleep') !== displaySleepHeld ||
    summary.get('PreventSystemSleep') !== systemSleepHeld
  ) return null;
  const appleActive = [...connected].some(([pid, age]) => (active.get(pid) ?? Infinity) <= age);
  return { uu, yosei, apple: connected.size > 0, appleActive };
}
