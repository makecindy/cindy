import {
  parseCloud as parse,
  cloudOwnedInstancesSchema as listSchema,
  projectCloudInstance,
} from './ownedInstances';
import type { z } from 'zod';
import {
  cloudMaintenanceEditSchema,
  cloudUpgradeStatusSchema,
  cloudUpgradeReceiptSchema,
  cloudMaintenanceViewSchema,
  type CloudMaintenanceEdit,
} from '../../shared/cloudInstanceControl';
import type { CloudClientCaller } from './cloudSessionOperationsCore';
import { isCloudRefusal } from '../../shared/cloudSettingsErrors';
import { CloudClientError, type CloudClientHttp, type CloudClientIdentity } from './transport';

const MAX_UNCONFIRMED_UPGRADES = 256;
const MAX_SUPERSEDED_UPGRADES = 256;

export function createCloudInstanceOperations(deps: {
  identity(): CloudClientIdentity | null;
  http: CloudClientHttp;
}) {
  const active = new Map<AbortController, number>();
  const mutations = new Set<string>();
  const unconfirmed = new Map<string, string>();
  const superseded = new Set<string>();
  async function perform<T>(
    caller: CloudClientCaller,
    deviceId: string,
    write: boolean,
    run: (
      call: (path: string, method?: 'GET' | 'POST' | 'PATCH', body?: unknown) => Promise<unknown>,
      target: z.infer<typeof listSchema>['instances'][number],
      owned: z.infer<typeof listSchema>['instances'],
      ownerKey: string,
      inScope: () => boolean,
    ) => Promise<T>,
  ) {
    caller.assertCurrent();
    const identity = deps.identity();
    if (!identity) throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED');
    const key = JSON.stringify([identity.key, deviceId]);
    if ((write && mutations.has(key)) || active.size >= 32)
      throw new CloudClientError('CLOUD_SETTINGS_BUSY');
    const controller = new AbortController();
    const check = () => {
      caller.assertCurrent();
      if (controller.signal.aborted || deps.identity()?.key !== identity.key)
        throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED');
    };
    active.set(controller, caller.id);
    if (write) mutations.add(key);
    const call = async (path: string, method: 'GET' | 'POST' | 'PATCH' = 'GET', body?: unknown) => {
      check();
      const result = await deps.http.request(
        deps.identity()!,
        path,
        method,
        body,
        controller.signal,
        check,
      );
      check();
      return result;
    };
    try {
      const list = parse(listSchema, await call('/instance-login/api/manage/instances'));
      const matches = list.instances.filter((v) => v.deviceId === deviceId);
      if (
        matches.length !== 1 ||
        matches[0]!.status.deviceId !== deviceId ||
        matches[0]!.status.instanceId !== matches[0]!.instanceId ||
        matches[0]!.status.desiredState === 'deleted'
      )
        throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED');
      const inScope = () => {
        try {
          check();
          return true;
        } catch {
          return false;
        }
      };
      const result = await run(call, matches[0]!, list.instances, identity.key, inScope);
      check();
      return result;
    } finally {
      active.delete(controller);
      if (write) mutations.delete(key);
    }
  }
  const maintenancePath = (id: string) => `/instances/${encodeURIComponent(id)}/maintenance`;
  return {
    perform,
    upgrade(caller: CloudClientCaller, deviceId: string, requestId: string) {
      return perform(caller, deviceId, true, async (call, target, owned, ownerKey, inScope) => {
        const path = `${maintenancePath(target.instanceId)}/upgrade`;
        const current = parse(cloudUpgradeStatusSchema, await call(path));
        if (current.instanceId !== target.instanceId)
          throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED');
        const attempt = JSON.stringify([ownerKey, target.instanceId, requestId]);
        const release = JSON.stringify([ownerKey, target.instanceId, current.latestReleaseTag]);
        const pending = [...unconfirmed].filter(([, value]) => {
          const [owner, instance] = JSON.parse(value) as [string, string];
          return owner === ownerKey && instance === target.instanceId;
        });
        if (
          unconfirmed.has(attempt) ||
          superseded.has(attempt) ||
          pending.some(([, value]) => value === release) ||
          (pending.length > 0 && current.operation?.active)
        )
          throw new CloudClientError('CLOUD_SETTINGS_SAVE_UNCONFIRMED');
        if (current.operation?.active) return current.operation;
        if (!current.manualUpgrade) throw new CloudClientError('CLOUD_SETTINGS_UNSUPPORTED');
        if (
          !current.updateAvailable ||
          target.status.desiredState !== 'running' ||
          target.status.runtimeState !== 'running' ||
          target.status.loginRequired ||
          target.status.upgrade.state === 'verifying' ||
          projectCloudInstance(target, owned).resourceChanging
        )
          throw new CloudClientError('CLOUD_SETTINGS_CONFLICT');
        if (unconfirmed.size >= MAX_UNCONFIRMED_UPGRADES)
          throw new CloudClientError('CLOUD_SETTINGS_BUSY');
        unconfirmed.set(attempt, release);
        try {
          const receipt = parse(cloudUpgradeReceiptSchema, await call(path, 'POST', { requestId }));
          unconfirmed.delete(attempt);
          for (const [key] of pending) {
            unconfirmed.delete(key);
            superseded.add(key);
          }
          for (const key of superseded) {
            if (superseded.size <= MAX_SUPERSEDED_UPGRADES) break;
            superseded.delete(key);
          }
          return receipt.operation;
        } catch (error) {
          if (
            error instanceof CloudClientError &&
            ([
              'CLOUD_SETTINGS_SCOPE_CHANGED',
              'CLOUD_SETTINGS_CONFLICT',
              'CLOUD_SETTINGS_UNSUPPORTED',
              'CLOUD_SETTINGS_BUSY',
              'CLOUD_SETTINGS_NOT_READY',
            ].includes(error.code) || isCloudRefusal(error.code))
          ) {
            if (error.code !== 'CLOUD_SETTINGS_SCOPE_CHANGED' || inScope()) unconfirmed.delete(attempt);
            throw error;
          }
          throw new CloudClientError('CLOUD_SETTINGS_SAVE_UNCONFIRMED');
        }
      });
    },
    power(caller: CloudClientCaller, deviceId: string, action: 'wake' | 'sleep') {
      return perform(caller, deviceId, true, async (call, target) => {
        const desired = action === 'wake' ? 'running' : 'stopped';
        if (target.status.desiredState === desired) return;
        try {
          if (action === 'wake')
            await call('/instance-login/api/manage/instances/wake', 'POST', {
              instanceId: target.instanceId,
            });
          else
            await call(
              `/instance-login/api/manage/instances/${encodeURIComponent(target.instanceId)}/stop`,
              'POST',
              {},
            );
        } catch (error) {
          if (
            error instanceof CloudClientError &&
            (error.code === 'CLOUD_SETTINGS_SCOPE_CHANGED' || isCloudRefusal(error.code))
          )
            throw error;
          throw new CloudClientError('CLOUD_SETTINGS_SAVE_UNCONFIRMED');
        }
      });
    },
    policy(caller: CloudClientCaller, deviceId: string, raw: CloudMaintenanceEdit) {
      const change = parse(cloudMaintenanceEditSchema, raw);
      return perform(caller, deviceId, true, async (call, target) => {
        const path = maintenancePath(target.instanceId);
        const current = parse(cloudMaintenanceViewSchema, await call(path));
        if (current.instanceId !== target.instanceId)
          throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED');
        if (
          current.revision !== change.revision ||
          current.defaultsRevision !== change.defaultsRevision
        )
          throw new CloudClientError('CLOUD_SETTINGS_CONFLICT');
        if (current.raw.scheduledTaskPolicy !== 'protect')
          throw new CloudClientError('CLOUD_SETTINGS_UNSUPPORTED');
        try {
          const saved = parse(
            cloudMaintenanceViewSchema,
            await call(path, 'PATCH', { ...change, scheduledTaskPolicy: 'protect' }),
          );
          if (saved.instanceId !== target.instanceId)
            throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED');
          return saved;
        } catch (error) {
          if (
            error instanceof CloudClientError &&
            ['CLOUD_SETTINGS_SCOPE_CHANGED', 'CLOUD_SETTINGS_CONFLICT'].includes(error.code)
          )
            throw error;
          throw new CloudClientError('CLOUD_SETTINGS_SAVE_UNCONFIRMED');
        }
      });
    },
    invalidate(callerId?: number) {
      for (const [controller, id] of active)
        if (callerId === undefined || id === callerId) controller.abort();
    },
  };
}
