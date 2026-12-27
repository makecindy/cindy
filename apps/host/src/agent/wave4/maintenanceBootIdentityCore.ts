import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { isOriginalBoot, isOriginalMachine, type MaintenanceMachine } from '../../maintenance-exit-proof.js';
import type { IndependentRecoveryEvidence } from '../../maintenance-observer.js';

const BOOT_IDENTITY_RE = /^[0-9a-f][0-9a-f-]{15,63}$/;

function normalizeBootIdentity(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  return BOOT_IDENTITY_RE.test(value) ? value : null;
}

export function readOsBootIdentity(
  platform: NodeJS.Platform = process.platform,
  readers: {
    readLinux?: () => string;
    readDarwin?: () => string;
  } = {},
): string | null {
  try {
    if (platform === 'linux') {
      return normalizeBootIdentity((readers.readLinux ?? (() => fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8')))());
    }
    if (platform === 'darwin') {
      return normalizeBootIdentity((readers.readDarwin ?? (() => execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
        encoding: 'utf8',
        timeout: 5_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })))());
    }
  } catch {
    return null;
  }
  return null;
}

const BOOT_CLOCK_SLACK_MS = 1_000;

const MACHINE_IDENTITY_RE = /^[0-9a-f][0-9a-f-]{15,63}$/;

export function readOsMachineIdentity(
  platform: NodeJS.Platform = process.platform,
  readers: {
    readLinux?: () => string;
    readDarwin?: () => string;
  } = {},
): string | null {
  try {
    if (platform === 'linux') {
      const read = readers.readLinux ?? (() => {
        for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
          try {
            return fs.readFileSync(file, 'utf8');
          } catch {
            continue;
          }
        }
        return '';
      });
      const value = read().trim().toLowerCase();
      return MACHINE_IDENTITY_RE.test(value) ? value : null;
    }
    if (platform === 'darwin') {
      const output = (readers.readDarwin ?? (() => execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
        encoding: 'utf8',
        timeout: 5_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })))();
      const value = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(output)?.[1]?.trim().toLowerCase() ?? '';
      return MACHINE_IDENTITY_RE.test(value) ? value : null;
    }
  } catch {
    return null;
  }
  return null;
}

export function maintenanceMachineFromOsBoot(
  machineId: string,
  osBootIdentity: string,
  bootStartedAtMs: number,
): MaintenanceMachine {
  return { machineId, bootId: `os-boot:${osBootIdentity}`, bootStartedAtMs };
}

export function createRebootRecoveryEvidence(machine: MaintenanceMachine): IndependentRecoveryEvidence {
  return {
    async group() {
      return null;
    },
    async boot(stamp) {
      const bootStartedAtMs = machine.bootStartedAtMs;
      if (bootStartedAtMs === undefined || !Number.isFinite(bootStartedAtMs)
        || stamp.startedAtMs + BOOT_CLOCK_SLACK_MS >= bootStartedAtMs
        || !isOriginalMachine(stamp, machine) || isOriginalBoot(stamp, machine)) return null;
      return {
        generation: stamp.generation,
        confirmedFullBoot: true,
        bothForceQuit: true,
        observationIrrecoverable: true,
      };
    },
  };
}
