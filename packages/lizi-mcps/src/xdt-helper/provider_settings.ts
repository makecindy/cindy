import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { LiziMcpSessionContext } from '../types.js';
import { errorPayload, okPayload } from './_payload.js';

/**
 * 供应组与供应商级开关：和设置页同一条管理通道(本机命令 / 同账号电脑 provider-group:remote)，
 * 这里只定义 Agent 与插件的入参和错误投影，校验与执行由宿主沿用设置页规则完成。
 */
const device = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/).optional();
const groupProviderId = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
/** 供应商级开关也覆盖插件引擎供应商(acp-plugin:…)；准确取值由宿主校验。 */
const policyProviderId = z.string().trim().min(1).max(256);
const memberKey = z.string().regex(/^[A-Za-z0-9_.:-]{1,300}$/);
const unique = (values: readonly string[]) => new Set(values).size === values.length;
const keys = z.array(memberKey).min(1).max(512).refine(unique, '不能重复');

export const providerGroupMemberUpdate = z.strictObject({
  key: memberKey.describe('组内成员 key，取自 get 的 config.members[].key'),
  paused: z.boolean().optional().describe('true = 暂停给它分新任务(本机成员只暂停接收外部任务)，已有任务不受影响'),
  limit: z.number().int().min(1).max(16).nullable().optional().describe('经本组分到它的并发上限 1-16；null = 不限制'),
  weight: z.number().int().min(1).max(100).optional().describe('权重 1-100，只在组选法为 weighted 时可改'),
}).refine(value => value.paused !== undefined || value.limit !== undefined || value.weight !== undefined, '至少修改一项');

export const providerGroupChange = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('get') }),
  z.strictObject({ action: z.literal('candidates') }),
  z.strictObject({
    action: z.literal('save'),
    strategy: z.enum(['expiring', 'order']).optional()
      .describe('组选法：expiring = 自动(快作废的额度先用)，order = 按顺序；与设置页可选项一致，已存的其它旧选法不改就照旧'),
    autoSwitch: z.boolean().optional().describe('组内成员失败时自动换一台继续'),
    allowFast: z.boolean().optional().describe('经此组运行的任务是否允许 Fast；只在供应商支持 Fast 开关时可改'),
    add: keys.optional().describe('要加入的候选 key，取自 candidates 中未 blocked 的项；没有组时会新建(本机默认在组里)'),
    remove: keys.optional().describe('要移出的成员 key；本机成员不能移出，移出全部请用 delete'),
    update: z.array(providerGroupMemberUpdate).min(1).max(512)
      .refine(values => unique(values.map(value => value.key)), '同一成员只能出现一次').optional(),
    order: keys.optional().describe('保存后全部成员 key 的新顺序；本机所在位置不能和其它电脑互换，同一台电脑的几个账号排在一起'),
  }).refine(value => value.strategy !== undefined || value.autoSwitch !== undefined || value.allowFast !== undefined
    || value.add !== undefined || value.remove !== undefined || value.update !== undefined || value.order !== undefined,
  '至少包含一项修改'),
  z.strictObject({ action: z.literal('delete') }),
]);

/** 以后的供应商级开关(例如 allowCredits)在这里加一个 setting 分支即可。 */
export const providerPolicyChange = z.union([
  z.strictObject({ action: z.literal('get') }),
  z.discriminatedUnion('setting', [
    z.strictObject({ action: z.literal('set'), setting: z.literal('allowFast'), value: z.boolean() }),
    z.strictObject({ action: z.literal('set'), setting: z.literal('shareVisibility'), value: z.strictObject({
      quota: z.boolean().optional(), usage: z.boolean().optional(),
    }).refine(value => value.quota !== undefined || value.usage !== undefined, '至少修改一项') }),
  ]),
]);

export type ProviderGroupChange = z.infer<typeof providerGroupChange>;
export type ProviderPolicyChange = z.infer<typeof providerPolicyChange>;
export type ProviderSettingsRequest = { device?: string; providerId: string } & (
  | { target: 'group'; change: ProviderGroupChange }
  | { target: 'policy'; change: ProviderPolicyChange }
);
export interface ProviderSettingsCallbacks {
  call(input: ProviderSettingsRequest & { callerSessionId?: string }): Promise<Record<string, unknown>>;
}

/** 写入类请求：宿主据此要求任务动作授权，读取不需要。 */
export function isProviderSettingsWrite(request: Pick<ProviderSettingsRequest, 'change'>): boolean {
  return !['get', 'candidates'].includes(request.change.action);
}

const NOT_WRITTEN = '未写入；';
export function projectProviderSettingsError(error: unknown): { code: string; message: string } {
  const message = error instanceof Error ? error.message : '';
  const code = /^\[([A-Z_]+)\]/.exec(message)?.[1] ?? message;
  // 宿主在提交前按设置页规则拒绝的修改：说明由本仓代码写死，不含组外数据。
  if (code === 'INVALID_CHANGE') return { code, message: NOT_WRITTEN + message.replace(/^\[INVALID_CHANGE\]\s*/, '') };
  if (code === 'PROVIDER_GROUP_CHANGED') {
    return { code, message: NOT_WRITTEN + '读取后组已被设置页或其他电脑改过。请重新 get，按最新状态再决定是否提交。' };
  }
  if (code === 'UNSUPPORTED_CAPABILITY') {
    return { code, message: '这个供应商没有此设置(设置页同样不显示)，或目标电脑版本过旧需要更新。' };
  }
  const publicCodes = new Set(['NOT_FOUND', 'HOST_NOT_READY', 'PERMISSION_DENIED', 'PRECONDITION_FAILED', 'INVALID_PARAMS',
    'DEVICE_LINK_NOT_CONNECTED', 'DEVICE_LINK_DEVICE_OFFLINE', 'DEVICE_LINK_TIMEOUT', 'REMOTE_AGENT_UNAVAILABLE']);
  return { code: publicCodes.has(code) ? code : 'PROVIDER_SETTINGS_FAILED',
    message: '读取或修改未确认完成。写操作可能已生效，不要自动重发；请先 get 核对该电脑上的当前设置。' };
}

export function registerProviderSettingsTools(registry: XdtHelperToolRegistry, callbacks: ProviderSettingsCallbacks,
  context: () => LiziMcpSessionContext): void {
  const invoke = async (request: ProviderSettingsRequest) => {
    const caller = context();
    if ((!caller.sessionId && caller.hostCaller?.kind !== 'plugin') || caller.remoteHostId)
      return errorPayload('CAPABILITY_NOT_AVAILABLE', '请在任务所在电脑调用；同账号另一台已授权电脑用 device 指定。');
    try {
      return okPayload(await callbacks.call({ ...request, callerSessionId: caller.sessionId }));
    } catch (error) {
      const failure = projectProviderSettingsError(error);
      return errorPayload(failure.code, failure.message);
    }
  };
  registry.register({ name: 'configure_provider_group', category: 'settings',
    description: '查看或修改某个供应商的供应组(账号池)，与设置页「供应组」同一套规则。这是供应商所在电脑上的全局设置，影响所有经此供应商运行的任务，不是单个任务的设置；默认本机，device 可指定同账号已授权的组所在电脑。change.action：get 读组设置与成员状态；candidates 列可加入的同一供应商(你的其他电脑、别人分享给你的)；save 按 get 时的组提交修改(选法、自动换台、Fast、加入/移出成员、成员暂停/并发上限/权重、顺序)，期间组被设置页或其他电脑改过时返回 PROVIDER_GROUP_CHANGED 且不写入，应重新 get；delete 删除整个组。成员 key 取自 get 的 config.members[].key，加入用 candidates 的 key。本机这台电脑上的多个订阅账号用 configure_model_provider 的 subscriptionAccounts 管理。写入未确认完成时可能已生效，不要自动重发，先 get 核对。',
    inputShape: { device, providerId: groupProviderId, change: providerGroupChange },
    handler: input => invoke({ target: 'group', ...input }) });
  registry.register({ name: 'configure_provider_policy', category: 'settings',
    description: '查看或修改某个供应商的供应商级开关，与设置页同一套规则。这是供应商所在电脑上的全局设置，影响所有使用该供应商的任务(包括自己的、共享任务与分享成员)，不是单个任务的设置；默认本机，device 可指定同账号已授权电脑。change.action=get 返回 allowFast(supported=false 表示此供应商没有 Fast 开关)与 shareVisibility(分享成员能否看到额度 quota 与用量 usage)。set：setting=allowFast、value=布尔值，关闭后此订阅账号的任务都用普通模式(Ultrafast 也不例外)，只支持设置页显示该开关的订阅供应商，否则返回 UNSUPPORTED_CAPABILITY；setting=shareVisibility、value={quota?,usage?} 只改给出的项。组级 Fast 用 configure_provider_group。',
    inputShape: { device, providerId: policyProviderId, change: providerPolicyChange },
    handler: input => invoke({ target: 'policy', ...input }) });
}
