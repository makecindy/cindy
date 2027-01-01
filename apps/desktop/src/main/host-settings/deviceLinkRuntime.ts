import { randomUUID } from 'node:crypto';
import os from 'node:os';
import {
  DEVICE_REMOTE_SETTINGS_VERSION,
  parseDeviceRemoteSettingsRequest,
  type DeviceRemoteSettingsOpenReply,
} from '@cindy/device-link';
import { auxiliaryRouteRefId } from '../../shared/auxiliaryModelChain.js';
import { HOST_SETTINGS_DOMAINS, type SettingsOwnerStamp } from '../../shared/hostSettings.js';
import { settingsWebCommandSchema, type SettingsWebCommand, type SettingsWebResult } from '../../shared/settingsWeb.js';
import type { DeviceRemoteSettingsRemoteHandler } from '../device-link/dispatch.js';
import { inspectRemoteModelGroupName } from '../model-groups/store.js';
import { readModelSettings } from './additionalModels.js';
import type { HostSettingsCaller } from './index.js';
import { executeDeviceManagement } from './managementRuntime.js';
import { assertSettingsOwner, currentSettingsOwner, isManagedCloudInstance } from './personalization.js';
import { executeHostSettingsCoreCommand } from './webRuntime.js';
import { readDeviceAccessEpoch } from '../device-link/deviceAccessFence.js';
import { getUserDataDir } from '../userDataPath.js';

export interface DeviceRemoteSettingsPorts {
  runtimeId: string;
  runtimeKind?: 'desktop' | 'host';
  domains: readonly string[];
  managementV1: boolean;
  cpuCores(): number;
  currentOwner(): SettingsOwnerStamp | null;
  assertOwner(owner: SettingsOwnerStamp): void;
  deviceAccessEpoch?(): string;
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
      const ingressEpoch = (assertAccessCurrent as (() => void) & { deviceAccessEpoch?: string }).deviceAccessEpoch;
      if (ports.deviceAccessEpoch && command.kind === 'update' && command.change.domain === 'personalization' && !ingressEpoch)
        return { ok: false, code: 'UNSUPPORTED_CAPABILITY' } satisfies SettingsWebResult;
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
        ...(ports.deviceAccessEpoch && command.kind === 'update' && command.change.domain === 'personalization'
          ? { remotePersonalizationAuthority: { controller: controllerDeviceId, epoch: ingressEpoch! } } : {}),
      };
      return ports.executeCore(caller, command, assertCurrent);
    },
  };
}

const readDesktopModel: NonNullable<HostSettingsCaller['readDesktopModel']> = async (domain) => {
  const state = await readModelSettings(domain);
  if (domain !== 'subagentModel' || state.status !== 'ready') return state;
  const value = state.value.claudeCode;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.providerId !== null || typeof value.modelId !== 'string') return state;
  const id = auxiliaryRouteRefId(value.modelId);
  if (!id) return state;
  const label = inspectRemoteModelGroupName(id);
  return { ...state, choices: { claudeCode: label ? [{ value, label }] : [] } };
};

export function createDesktopDeviceRemoteSettingsHandler(): DeviceRemoteSettingsRemoteHandler {
  return createDeviceRemoteSettingsHandler({
    runtimeId: randomUUID(),
    runtimeKind: 'desktop',
    domains: HOST_SETTINGS_DOMAINS,
    managementV1: true,
    cpuCores: () => os.cpus().length,
    currentOwner: currentSettingsOwner,
    assertOwner: assertSettingsOwner,
    deviceAccessEpoch: () => readDeviceAccessEpoch(getUserDataDir()),
    executeCore: isManagedCloudInstance()
      ? executeHostSettingsCoreCommand
      : (caller, command, assertCurrent) => executeHostSettingsCoreCommand(
        { ...caller, readDesktopModel }, command, assertCurrent,
      ),
    executeManage: (controllerDeviceId, command, assertCurrent) =>
      executeDeviceManagement(controllerDeviceId, command, assertCurrent),
  });
}
