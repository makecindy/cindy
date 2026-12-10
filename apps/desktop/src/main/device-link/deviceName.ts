import { getInstanceConfig } from '../instance-runtime/config.js';
import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
let resolvedName: string | undefined;
let initialization: Promise<void> | undefined;

export function initializeDeviceName(): Promise<void> {
  initialization ??= readDeviceName().then((name) => {
    resolvedName = name;
  });
  return initialization;
}

export function deviceName(): string {
  return getInstanceConfig()?.deviceName ?? resolvedName ?? hostnameFallback();
}

export function localDeviceNameCandidates(): string[] {
  return [...new Set([deviceName(), hostnameFallback()])];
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
