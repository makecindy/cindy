import {
  createOwnerInboundJointSession,
  type OwnerInboundJointSession,
  type OwnerInboundJointSessionDeps,
} from '../agent/wave4/providerShareOwnerInboundJointCore.js';

export const HOST_SHARE_OWNER_INBOUND_JOINT_NOTES = {
  dormant: 'B14b 属主来宾合装会话到入站准入的休眠适配：仅导出工厂，不被生产入口加载、不改 main.ts 与生产 device-link.ts。',
  sameInstance: '直接从同一个合装会话取 access、guest、pruneReshares、captureOwner、captureWritable、runtimeKey 与单一 usage.reader()，不新建第二用量写者或第二份转分享存储；assertPluginEngineBudget 复用主干 createShareExecutionBudget.assertTokenLimitAllowed。',
} as const;

export function createHostShareJointInboundSession(
  deps: OwnerInboundJointSessionDeps,
): { live(): OwnerInboundJointSession | null } {
  if (!deps?.joint
    || typeof deps.joint.current !== 'function'
    || (deps.joint.isAttached !== undefined && typeof deps.joint.isAttached !== 'function')
    || typeof deps.joint.authority?.capture !== 'function'
    || typeof deps.joint.usage?.reader !== 'function'
    || typeof deps.ownerScope !== 'function'
    || typeof deps.ownerDeviceId !== 'function'
    || typeof deps.models?.read !== 'function'
    || typeof deps.models?.allows !== 'function'
    || typeof deps.policyRevision !== 'function'
    || typeof deps.modelAvailable !== 'function'
    || (deps.delegation !== undefined && typeof deps.delegation !== 'function')) {
    throw new Error('Owner inbound joint session adapter requires all joint session ports');
  }
  return createOwnerInboundJointSession(deps);
}
