import {
  PROVIDER_SHARE_COMMAND_ACTIONS,
  PROVIDER_SHARE_PURE_NODE_ACTIONS,
  type ProviderShareCommandAction,
} from '../../../../desktop/src/main/device-link/providerShareManagementRuntimeCore.js';
import type { ProviderShareLocal } from './providerShareOwnerLocalCore.js';

type PureNodeAction = typeof PROVIDER_SHARE_PURE_NODE_ACTIONS[number];

export type ProviderShareLocalAction = Exclude<ProviderShareCommandAction, PureNodeAction>;

export type ProviderShareLocalRoute =
  | 'owner-view' | 'owner-write' | 'policy' | 'quota' | 'reshare' | 'custody' | 'guest-request' | 'guest-read';

export const PROVIDER_SHARE_COMMAND_ROUTES_NOTES = {
  exhaustive: '每个非纯节点动作恰好归一个本地端口，按表分派而不是按顺序试，两个端口不会同时认领一个动作；新增动作不进表时类型检查失败。',
  guestRead: 'insights、retry-model-catalog、received、received-snapshot 归第 5 单（D8，#23191）的 createHostGuestShareReads，由合装用同一份访问器和统一写权注入。received、received-snapshot 在目录接了设备链路时由目录直接应答，只有收藏恢复和无链路时才走本地端口。',
  policy: '模型权限、成员额度、属主自用额度和运行上限都由 createProviderShareLocalPolicy 认领，它内部再把运行上限交给 createProviderShareRunLimitsLocal。',
  pinned: 'pinShareLocal 让每次本地操作只认一份授权：第一次核对（assertCurrent、prepare 或传入 scope 的检查）时捕获，之后准备、提交和回复核对都只核这一份。分享运行时被替换（成员变化或重连换代次，租约、hold 和策略都没变）后，已在途的操作一律失效，不会被新代次重新授权；没调 captureOwner 的端口（转分享、额度、来宾请求、来宾只读）也一样。调用方检查（发起方）总在授权核对之前。',
} as const;

export const PROVIDER_SHARE_LOCAL_ROUTES = Object.freeze({
  'get-fast-policy': 'owner-view',
  'set-fast-policy': 'owner-view',
  owned: 'owner-view',
  'shared-provider-ids': 'owner-view',
  'own-usage': 'owner-view',
  'usage-history': 'owner-view',
  'create-link': 'owner-write',
  'revoke-link': 'owner-write',
  approve: 'owner-write',
  reject: 'owner-write',
  'set-member': 'owner-write',
  'set-member-note': 'owner-write',
  'get-model-access': 'policy',
  'set-model-access': 'policy',
  'get-member-token-limit': 'policy',
  'set-member-token-limit': 'policy',
  'get-owner-token-limit': 'policy',
  'set-owner-token-limit': 'policy',
  'get-run-limits': 'policy',
  'reset-run-limits': 'policy',
  'set-run-limits': 'policy',
  'quota-account': 'quota',
  'reshare-decide': 'reshare',
  'get-custody': 'custody',
  'set-custody': 'custody',
  preview: 'guest-request',
  'send-request': 'guest-request',
  'get-request': 'guest-request',
  withdraw: 'guest-request',
  'accept-invitation': 'guest-request',
  leave: 'guest-request',
  'set-credential-consent': 'guest-request',
  insights: 'guest-read',
  'retry-model-catalog': 'guest-read',
  received: 'guest-read',
  'received-snapshot': 'guest-read',
} as const satisfies Record<ProviderShareLocalAction, ProviderShareLocalRoute>);

export function providerShareLocalRoute(action: string): ProviderShareLocalRoute | undefined {
  return Object.hasOwn(PROVIDER_SHARE_LOCAL_ROUTES, action)
    ? PROVIDER_SHARE_LOCAL_ROUTES[action as ProviderShareLocalAction]
    : undefined;
}

export function providerShareLocalActions(route: ProviderShareLocalRoute): ProviderShareLocalAction[] {
  return PROVIDER_SHARE_COMMAND_ACTIONS.filter((action): action is ProviderShareLocalAction => providerShareLocalRoute(action) === route);
}

export type ProviderShareLocalPorts = Partial<Record<ProviderShareLocalRoute, ProviderShareLocal>>;

export function composeHostShareLocal(ports: ProviderShareLocalPorts): ProviderShareLocal {
  return (registration, action) => {
    const route = providerShareLocalRoute(action);
    return route ? ports[route]?.(registration, action) : undefined;
  };
}

export function pinShareLocal(local: ProviderShareLocal, capture: () => { check(): void }): ProviderShareLocal {
  return (registration, action) => {
    const port = local(registration, action);
    if (!port) return undefined;
    let grant: { check(): void } | null = null;
    const pinned = () => {
      if (grant) grant.check();
      else grant = capture();
    };
    return {
      registration: port.registration,
      assertCurrent() {
        pinned();
        port.assertCurrent();
      },
      async prepare(raw, scope) {
        scope.assertCurrent();
        pinned();
        const prepared = await port.prepare(raw, { ...scope, assertCurrent() { scope.assertCurrent(); pinned(); } });
        pinned();
        if (!('commit' in prepared)) return prepared;
        return { commit: check => prepared.commit(() => { check(); pinned(); }) };
      },
    };
  };
}
