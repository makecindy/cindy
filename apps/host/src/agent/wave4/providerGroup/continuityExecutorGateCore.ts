import { AsyncLocalStorage } from 'node:async_hooks';
import { createGroupContinuityExecutor, type GroupContinuityExecutorDeps } from '../../../../../desktop/src/main/provider-group/continuityExecutor.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { parseGroupContinuityRequest, type GroupContinuityGrant } from '../../../../../desktop/src/shared/providerGroupContinuity.js';
import type { ProviderGroupContinuityGate } from './continuityGrantCore.js';

export const PROVIDER_GROUP_CONTINUITY_EXECUTOR_NOTES = {
  role: '执行一侧：别的电脑把续接授权发到 Host、再由控制端来核验和接纳。复用桌面的 createGroupContinuityExecutor，状态只在内存里。',
  gate: '收授权和接纳都要过本次入站的 assertBeforeCommit（hold、hold 代次、写权、属主、链接）；回包前再核一次，不过就把刚收下的授权作废再拒绝。撤回只需链接当前，hold 下也照收。',
  entries: '每条授权按属主、hold 代次、未 hold 和路由捕获，任一变化即失效，后来的核验和接纳一律拒绝。',
  fast: '接纳时的快速策略绑定只在本次请求的门禁下进行，绑定前后都核；找不到请求门禁就拒绝。',
} as const;

export interface ProviderGroupContinuityExecutorPorts {
  ownerKey(): string;
  holdGeneration(): number;
  isProfileHeld(): boolean;
  captureRoute(origin: string, controller: string, providerId: string): () => boolean;
  inspect: GroupContinuityExecutorDeps['inspect'];
  bindFast(origin: string, grant: GroupContinuityGrant, sessionId: string, current: () => boolean): Promise<void>;
  wall(): number;
  mono(): number;
}

const stale = (message = 'Group continuity request is no longer current'): never => throwIpcError('PRECONDITION_FAILED', message);

export function createProviderGroupContinuityExecutorGate(ports: ProviderGroupContinuityExecutorPorts) {
  let closed = false;
  const active = new AsyncLocalStorage<ProviderGroupContinuityGate>();
  const executor = createGroupContinuityExecutor({
    capture(origin, controller, providerId) {
      const owner = ports.ownerKey(), hold = ports.holdGeneration();
      const route = ports.captureRoute(origin, controller, providerId);
      return () => !closed && !ports.isProfileHeld() && ports.ownerKey() === owner && ports.holdGeneration() === hold && route();
    },
    inspect: grant => ports.inspect(grant),
    async bindFast(origin, grant, sessionId, current) {
      const gate = active.getStore();
      if (!gate) throw new Error('[ACCESS_REVOKED] Group continuity admission has no request gate');
      const live = () => {
        if (!current()) return false;
        try { gate.assertBeforeSend(); return true; } catch { return false; }
      };
      if (!live()) throw new Error('[ACCESS_REVOKED] Group routing context changed');
      await ports.bindFast(origin, grant, sessionId, live);
      if (!live()) throw new Error('[ACCESS_REVOKED] Group routing context changed');
    },
    wall: () => ports.wall(),
    mono: () => ports.mono(),
  });

  async function handle(controller: string, raw: unknown, gate: ProviderGroupContinuityGate): Promise<unknown> {
    const request = parseGroupContinuityRequest(raw);
    if (closed) stale();
    if (request.action === 'continuity-revoke') {
      gate.assertCurrent();
      return executor.handle(controller, raw);
    }
    if (request.action === 'continuity-inspect') {
      gate.assertCurrent();
      const reply = await active.run(gate, () => executor.handle(controller, raw));
      gate.assertCurrent();
      if (closed) stale();
      return reply;
    }
    gate.assertBeforeSend();
    const reply = await active.run(gate, () => executor.handle(controller, raw));
    try {
      if (closed) stale();
      gate.assertBeforeSend();
    } catch (error) {
      if (request.action === 'continuity-prepare') {
        const id = request.grant.id;
        executor.invalidate(entry => entry.origin === controller && entry.grant.id === id);
      }
      throw error;
    }
    return reply;
  }

  return {
    handle,
    invalidateDevice(deviceId: string) {
      return executor.invalidate(entry => entry.origin === deviceId || entry.grant.controller === deviceId);
    },
    invalidateAll() {
      return executor.invalidate(() => true);
    },
    retireStale() {
      return executor.invalidate(entry => !entry.current());
    },
    close() {
      closed = true;
      executor.invalidate(() => true);
    },
  };
}

export type ProviderGroupContinuityExecutorGate = ReturnType<typeof createProviderGroupContinuityExecutorGate>;
