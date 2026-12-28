import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { powerMonitor } from 'electron';
import type { KeepAwakeState } from '../../shared/deviceLinkIpc';
import { keepAwakeController } from './power-blocker';

const exec = promisify(execFile);
let hasBattery = false;

export function getKeepAwakeState(settings: Omit<KeepAwakeState, 'hasBattery'>): KeepAwakeState {
  return {
    keepAwake: settings.keepAwake,
    keepAwakeOnBattery: settings.keepAwakeOnBattery ?? settings.keepAwake,
    hasBattery,
  };
}

async function detectBattery(platform: 'darwin' | 'win32'): Promise<boolean> {
  const options = { timeout: 3_000, maxBuffer: 16_384, windowsHide: true };
  if (platform === 'darwin') {
    const { stdout } = await exec('/usr/bin/pmset', ['-g', 'batt'], options);
    return /\bInternalBattery\b/.test(stdout);
  }
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    '@(Get-CimInstance -ClassName Win32_Battery -ErrorAction Stop).Count'], options);
  return Number(stdout.trim()) > 0;
}

export function watchKeepAwakePowerSource(onBatteryDetected: () => void, platform = process.platform): () => void {
  if (platform !== 'darwin' && platform !== 'win32') return () => {};

  let stopped = false;
  const detect = () => {
    if (stopped || hasBattery) return;
    hasBattery = true;
    onBatteryDetected();
  };
  const onAc = () => keepAwakeController.setOnBattery(false);
  const onBattery = () => {
    keepAwakeController.setOnBattery(true);
    detect();
  };
  const refresh = () => {
    let onBatteryPower: boolean | undefined;
    try {
      onBatteryPower = powerMonitor.isOnBatteryPower();
    } catch {
      onBatteryPower = undefined;
    }
    if (onBatteryPower) onBattery();
    else onAc();
    return typeof onBatteryPower === 'boolean';
  };
  powerMonitor.on('on-ac', onAc);
  powerMonitor.on('on-battery', onBattery);
  powerMonitor.on('resume', refresh);
  if (refresh() && !hasBattery) void detectBattery(platform).then(found => { if (found) detect(); }, () => {});
  return () => {
    stopped = true;
    hasBattery = false;
    powerMonitor.removeListener('on-ac', onAc);
    powerMonitor.removeListener('on-battery', onBattery);
    powerMonitor.removeListener('resume', refresh);
  };
}
