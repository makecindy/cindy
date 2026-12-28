export const HOST_PLUGIN_INVOCATION_NOTES = {
  carrier: '生产 Host 的插件运行时自带承载槽，wave4 启动接线随后经 assembly/plugin-invocations.ts 绑定调用链承载，账本、用量观察、派发登记和终止清理都接上，tasks.send 与 targets.send 接受已受理的父调用，tasks 能力报 invocationContext，与桌面一致。槽里还没有承载时派发器不给工具调用登记 invocation，插件传来的父调用 id 无从核对归属、是否受理或是否过期。',
  refusal: '没接承载时，tasks.send 与 targets.send 只要带 invocationId，就在任何确认弹窗、收据、投递和计量之前统一拒绝：插件已持有对应授权时报 UNSUPPORTED_CAPABILITY，否则报 PERMISSION_DENIED。不弹确认，所以不会为一条跑不了的请求授出长期批准；不留收据，同一 requestKey 不带 invocationId 重发照常受理。',
  shape: '只看 send 请求上是否出现 invocationId，不论取值合不合法、指向哪个插件或属主、是否过期或重放，都按同一条路径拒绝；格式校验由各自请求的既有校验负责。',
  boundary: '调用链账本只在接上承载时生效：承载绑定进运行时的槽之后，两条 send 路径在这里一起放开，交给投递槽和任务服务的 prepare 与 accept；没绑定就照旧统一拒绝，不在各自路径里单独放开。',
} as const;

export const HOST_PLUGIN_INVOCATION_UNSUPPORTED_MESSAGE = 'Plugin invocation tracking is unavailable on this computer';

export type HostPluginInvocationRefusal = 'UNSUPPORTED_CAPABILITY' | 'PERMISSION_DENIED';

export function hostPluginInvocationRefusal(
  request: unknown, authorized: () => boolean, carried = false,
): HostPluginInvocationRefusal | null {
  if (carried || !request || typeof request !== 'object') return null;
  const { kind, invocationId } = request as { kind?: unknown; invocationId?: unknown };
  if (kind !== 'send' || invocationId === undefined) return null;
  try {
    return authorized() ? 'UNSUPPORTED_CAPABILITY' : 'PERMISSION_DENIED';
  } catch {
    return 'PERMISSION_DENIED';
  }
}
