import { getInstanceConfig } from '../instance-runtime/config.js';
import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import { AGENT_NET_DEVICE_NAME_MAX_LENGTH, normalizeAgentNetReportedName } from '@cindy/device-link';

const execFileAsync = promisify(execFile);
let resolvedName: string | undefined;
let initialization: Promise<void> | undefined;
let devNameSuffix: string | undefined;

export function configureIsolatedDevDeviceName(isolationName: string | null | undefined): void {
  devNameSuffix = isolationName === undefined
    ? undefined
    : isolationName && isolationName.toLowerCase() !== 'dev' ? ` · Dev · ${isolationName}` : ' · Dev';
}

export function initializeDeviceName(): Promise<void> {
  initialization ??= readDeviceName().then((name) => {
    resolvedName = name;
  });
  return initialization;
}

export function deviceName(): string {
  const instanceName = getInstanceConfig()?.deviceName;
  if (instanceName !== undefined) return instanceName;
  const computerName = resolvedName ?? hostnameFallback();
  if (!devNameSuffix) return computerName;
  const budget = AGENT_NET_DEVICE_NAME_MAX_LENGTH - devNameSuffix.length;
  return normalizeAgentNetReportedName(computerName, 'Cindy', budget) + devNameSuffix;
}

export function localDeviceNameCandidates(): string[] {
  const candidates = [deviceName(), hostnameFallback()];
  if (devNameSuffix && resolvedName) candidates.push(resolvedName);
  return [...new Set(candidates)];
}

async function readDeviceName(): Promise<string> {
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('/usr/sbin/scutil', ['--get', 'ComputerName'], {
        encoding: 'utf8',
        timeout: 500,
        killSignal: 'SIGKILL',
        maxBuffer: 16 * 1024,
      });
      const name = stdout.trim();
      if (name) return name;
    } catch {
    }
  }

  return hostnameFallback();
}

function hostnameFallback(): string {
  const name = os
    .hostname()
    .trim()
    .replace(/\.local\.?$/i, '')
    .trim();
  return name || 'Unknown Device';
}
