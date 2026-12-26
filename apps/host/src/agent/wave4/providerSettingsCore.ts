import { isProviderSettingsWrite, providerGroupChange, type ProviderSettingsRequest, type XdtHelperMcpDeps } from '@cindy/mcps';
import { runProviderSettingsRequest } from '../../../../desktop/src/main/mcp-integrations/providerSettingsTools.js';
import type { ProjectToolPorts } from '../../../../desktop/src/main/mcp-integrations/projectToolCallbacks.js';
import { isProviderGroupProviderId, normalizeProviderGroupConfig } from '../../../../desktop/src/shared/providerGroup.js';
import type { ProviderGroupManagementCommand, ProviderManagementRequest } from '../../../../desktop/src/shared/providerManagement.js';

type Settings = NonNullable<XdtHelperMcpDeps['providerSettings']>;
type GroupRequest = Extract<ProviderManagementRequest, { action: 'manage-group' }>;
type Read = Extract<ProviderGroupManagementCommand, { action: 'get' | 'candidates' }>;
type Write = Exclude<ProviderGroupManagementCommand, Read>;
type Check = () => void;

export interface ProviderSettingsScope {
  assertAccess(): Promise<void>;
  assertCurrent(): void;
}

export interface HostProviderSettingsCommands {
  read(scope: ProviderSettingsScope, command: Read): Promise<unknown>;
  conditionalWrite(scope: ProviderSettingsScope, command: Write): Promise<unknown>;
  captureConnection(deviceId: string): Check;
  remoteManage(scope: ProviderSettingsScope, deviceId: string, request: GroupRequest): Promise<unknown>;
}

export interface ProviderSettingsAccess {
  withAccountDataAccess: ProjectToolPorts['withAccountDataAccess'];
  captureCaller(sessionId: string | undefined, write: boolean): ProviderSettingsScope & {
    readonly plugin: boolean;
    readonly deviceId: string;
  };
}

function unsupported(): never {
  throw new Error('[UNSUPPORTED_CAPABILITY] Provider policy is unavailable');
}

function invalid(): never {
  throw new Error('[INVALID_PARAMS] Invalid provider group request');
}

function normalize(request: ProviderSettingsRequest) {
  if (request.target !== 'group') unsupported();
  if (!isProviderGroupProviderId(request.providerId) ||
      (request.device !== undefined && !/^[A-Za-z0-9_.-]{1,128}$/.test(request.device))) invalid();
  const change = providerGroupChange.safeParse(request.change);
  if (!change.success) invalid();
  if (change.data.action === 'save' && change.data.allowFast !== undefined) unsupported();
  return { target: 'group' as const, providerId: request.providerId, device: request.device, change: change.data };
}

function requireResponse(command: ProviderGroupManagementCommand, value: unknown) {
  if (command.action === 'candidates' && Array.isArray(value)) return value;
  if (command.action !== 'candidates' && value && typeof value === 'object' &&
      'providerId' in value && value.providerId === command.providerId &&
      'members' in value && Array.isArray(value.members) && 'config' in value &&
      (value.config === null || normalizeProviderGroupConfig(value.config, command.providerId) !== null) &&
      (command.action !== 'save-if-current' || value.config !== null) &&
      (command.action !== 'delete-if-current' || value.config === null)) return value;
  throw new Error('[PRECONDITION_FAILED] Invalid provider group response');
}

export function createProviderSettingsCore(commands: HostProviderSettingsCommands, access: ProviderSettingsAccess): Settings {
  return {
    async call({ callerSessionId, ...input }) {
      const request = normalize(input);
      const write = isProviderSettingsWrite(request);
      const caller = access.captureCaller(callerSessionId, write);
      const device = request.device === caller.deviceId ? 'local' : request.device ?? 'local';
      let connection: Check | undefined;
      const check = () => {
        connection?.();
        caller.assertCurrent();
      };
      const result = await access.withAccountDataAccess(callerSessionId, async (assertAccount, assertAccountSync) => {
        const assertCurrent = () => {
          assertAccountSync();
          check();
        };
        const assertAccess = async () => {
          assertCurrent();
          await assertAccount();
          await caller.assertAccess();
          assertCurrent();
        };
        await assertAccess();
        if (device !== 'local') {
          connection = commands.captureConnection(device);
          if (typeof connection !== 'function') throw new Error('[DEVICE_LINK_NOT_CONNECTED]');
        }

        const dispatch = async (management: ProviderManagementRequest) => {
          if (management.action !== 'manage-group') unsupported();
          const { command } = management;
          if (command.providerId !== request.providerId) invalid();
          let active = true;
          const scope: ProviderSettingsScope = {
            assertCurrent() {
              if (!active) throw new Error('[PERMISSION_DENIED] Provider request finished');
              assertCurrent();
            },
            async assertAccess() {
              scope.assertCurrent();
              await assertAccess();
              scope.assertCurrent();
            },
          };
          try {
            await assertAccess();
            scope.assertCurrent();
            const value = device !== 'local'
              ? await commands.remoteManage(scope, device, management)
              : command.action === 'get' || command.action === 'candidates'
                ? await commands.read(scope, command)
                : await commands.conditionalWrite(scope, command);
            assertCurrent();
            return requireResponse(command, value);
          } catch (error) {
            assertCurrent();
            if (error instanceof Error && /^\[INVALID_CHANGE\]/.test(error.message)) {
              throw new Error('[INVALID_CHANGE] 请核对分组设置。');
            }
            throw error;
          } finally {
            active = false;
          }
        };

        return runProviderSettingsRequest({ ...request, device }, {
          local: dispatch,
          remote: (_, management) => dispatch(management),
        }, assertCurrent, caller.plugin);
      });
      check();
      return result;
    },
  };
}
