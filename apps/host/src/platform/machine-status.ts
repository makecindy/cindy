import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import { buildDeviceInfo, detectDeviceModelLabel } from '../../../desktop/src/main/device-link/deviceInfoCore.js';
import { readLocalMachineStatusCore } from '../../../desktop/src/main/machines/localStatusCore.js';
import { normalizeAgentNetReportedName } from '@cindy/device-link';

const run = promisify(execFile);
const probe = { timeout: 2_000, maxBuffer: 256 * 1024, env: { LC_ALL: 'C' } };

export function readHostDeviceName(): string {
  const suffix = ' · Cindy Host';
  const provisioned = process.env.CINDY_HOST_DEVICE_NAME?.trim();
  if (provisioned) return normalizeAgentNetReportedName(provisioned, 'Cindy Host');
  const host = os.hostname().trim() || 'Unknown Device';
  return `${normalizeAgentNetReportedName(host, 'Unknown Device', 64 - suffix.length)}${suffix}`;
}

export async function readHostDeviceInfo() {
  let version = os.release();
  const [swVersion, modelLabel] = await Promise.all([
    process.platform === 'darwin'
      ? run('/usr/bin/sw_vers', ['-productVersion'], probe)
          .then(({ stdout }) => stdout.trim() || null)
          .catch(() => null)
      : Promise.resolve(null),
    detectDeviceModelLabel(),
  ]);
  if (swVersion) version = swVersion;
  return buildDeviceInfo(version, { modelLabel });
}

async function readMacIdleSeconds(): Promise<number | null> {
  const { stdout } = await run('/usr/sbin/ioreg', ['-r', '-l', '-c', 'IOHIDSystem', '-d', '1'], probe);
  const idle = Number(/^\s*"?HIDIdleTime"?\s*=\s*(\d+)\s*$/m.exec(stdout)?.[1]);
  return Number.isFinite(idle) ? Math.floor(idle / 1_000_000_000) : null;
}

async function readMacOnBattery(): Promise<boolean | null> {
  const { stdout } = await run('/usr/bin/pmset', ['-g', 'batt'], probe);
  const source = /^Now drawing from '([^']+)'/m.exec(stdout)?.[1];
  return source === 'Battery Power' ? true : source === 'AC Power' ? false : null;
}

export function readHostMachineStatus(readRunningTasks: () => number) {
  // The Node process has no Electron powerMonitor. On Mac, read the system
  // facts on demand without starting or writing an Electron profile.
  return readLocalMachineStatusCore({
    readRunningTasks,
    ...(process.platform === 'darwin' && { readIdleSeconds: readMacIdleSeconds, readOnBattery: readMacOnBattery }),
  });
}
