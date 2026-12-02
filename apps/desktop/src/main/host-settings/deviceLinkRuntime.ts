/**
 * Device Link adapter for remote device settings (`device-link:remote-settings:v1`).
 *
 * Serves same-account controllers on any Cindy Desktop (Mac, Windows, Linux desktop,
 * or cloud host) over Device Link without depending on CIS. Reuses the exact same
 * host-settings domain/revision/operationId journal and management ticket engine as
 * Cloud Cindy's web transport, fenced by both owner generation and remote-control access.
 */
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import {
  DEVICE_REMOTE_SETTINGS_VERSION,
  parseDeviceRemoteSettingsRequest,
  type DeviceRemoteSettingsOpenReply,
} from '@cindy/device-link';
import { HOST_SETTINGS_DOMAINS, type SettingsOwnerStamp } from '../../shared/hostSettings.js';
import { settingsWebCommandSchema, type SettingsWebCommand, type SettingsWebResult } from '../../shared/settingsWeb.js';
import type { DeviceRemoteSettingsRemoteHandler } from '../device-link/dispatch.js';
import type { HostSettingsCaller } from './index.js';
import { executeDeviceManagement } from './managementRuntime.js';
import { assertSettingsOwner, currentSettingsOwner } from './personalization.js';
import { executeHostSettingsCoreCommand } from './webRuntime.js';

export interface DeviceRemoteSettingsPorts {
  runtimeId: string;
  runtimeKind?: 'desktop' | 'host';
  domains: readonly string[];
  managementV1: boolean;
  cpuCores(): number;
  currentOwner(): SettingsOwnerStamp | null;
  assertOwner(owner: SettingsOwnerStamp): void;
  executeCore(
    caller: HostSettingsCaller,
    command: Extract<SettingsWebCommand, { kind: 'read' | 'readBatch' | 'update' | 'receipt' }>,
    assertCurrent: () => void,
  ): Promise<SettingsWebResult>;
  executeManage?(
    controllerDeviceId: string,
    command: Extract<SettingsWebCommand, { kind: 'manage' }>['command'],
    assertCurrent: () => void,
  ): Promise<Extract<SettingsWebResult, { ok: true; management: unknown }>['management']>;
}

export function createDeviceRemoteSettingsHandler(
  ports: DeviceRemoteSettingsPorts,
): DeviceRemoteSettingsRemoteHandler {
  return {
    async handle(raw, controllerDeviceId, assertAccessCurrent) {
      assertAccessCurrent();
      const request = parseDeviceRemoteSettingsRequest(raw);
      if (!request) {
        throw new Error('[CLOUD_SETTINGS_INVALID_RESPONSE] invalid remote settings request');
      }
      const owner = ports.currentOwner();
      if (!owner) {
        throw new Error('[CLOUD_SETTINGS_SCOPE_CHANGED] no signed-in owner');
      }
      const assertCurrent = () => {
        assertAccessCurrent();
        try {
          ports.assertOwner(owner);
        } catch {
          throw new Error('[CLOUD_SETTINGS_SCOPE_CHANGED] owner changed');
        }
      };

      if (request.op === 'open') {
        const cores = ports.cpuCores();
        const reply: DeviceRemoteSettingsOpenReply = {
          version: DEVICE_REMOTE_SETTINGS_VERSION,
          runtimeId: ports.runtimeId,
          ownerGeneration: owner.ownerGeneration,
          domains: [...ports.domains],
          managementV1: ports.managementV1 && typeof ports.executeManage === 'function',
          ...(cores > 0 ? { resourceCpuCores: cores } : {}),
          ...(ports.runtimeKind ? { runtimeKind: ports.runtimeKind } : {}),
        };
        return reply;
      }

      const parsed = settingsWebCommandSchema.safeParse(request.command);
      if (!parsed.success) {
        return { ok: false, code: 'INVALID_PARAMS' } satisfies SettingsWebResult;
      }
      const command = parsed.data;
      // Channel / remote-desktop / ICE commands travel over native Device Link channels directly.
      if (command.kind === 'channel' || command.kind === 'desktop' || command.kind === 'desktopIce') {
        return { ok: false, code: 'UNSUPPORTED_CAPABILITY' } satisfies SettingsWebResult;
      }
      if (command.kind === 'manage') {
        if (!ports.managementV1 || !ports.executeManage) {
          return { ok: false, code: 'MANAGEMENT_UNAVAILABLE' } satisfies SettingsWebResult;
        }
        try {
          const management = await ports.executeManage(controllerDeviceId, command.command, assertCurrent);
          assertCurrent();
          return { ok: true, management } as SettingsWebResult;
        } catch (error) {
          const msg = error instanceof Error ? error.message : '';
          const code = /^[A-Z_]{1,64}$/u.test(msg) ? msg : 'MANAGEMENT_FAILED';
          return { ok: false, code } satisfies SettingsWebResult;
        }
      }

      const caller: HostSettingsCaller = {
        id: `device-link:${controllerDeviceId}`,
        assertCurrent,
      };
      return ports.executeCore(caller, command, assertCurrent);
    },
  };
}

export function createDesktopDeviceRemoteSettingsHandler(): DeviceRemoteSettingsRemoteHandler {
  return createDeviceRemoteSettingsHandler({
    runtimeId: randomUUID(),
    runtimeKind: 'desktop',
    domains: HOST_SETTINGS_DOMAINS,
    managementV1: true,
    cpuCores: () => os.cpus().length,
    currentOwner: currentSettingsOwner,
    assertOwner: assertSettingsOwner,
    executeCore: executeHostSettingsCoreCommand,
    executeManage: (controllerDeviceId, command, assertCurrent) =>
      executeDeviceManagement(controllerDeviceId, command, assertCurrent),
  });
}
