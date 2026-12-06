import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { LiziMcpSessionContext } from '../types.js';
import { errorPayload, okPayload } from './_payload.js';

const id = z.string().min(1).max(256);
const agent = z.enum(['claude-code', 'codex', 'pi']);
const endpoint = z.string().url().max(2048).refine(value => {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && url.origin.length <= 512 && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}, 'Use a public endpoint without credentials, query or fragment');
const interruptCodex = z.boolean().optional().describe('Only after the owner agrees to interrupt running local Codex work; call from Claude Code or Pi.');
const connectionModel = z.strictObject({ id, name: z.string().min(1).max(256).optional(),
  mode: z.enum(['chat', 'image_generation', 'video_generation', 'audio_speech', 'audio_transcription', 'realtime']).optional().describe('按用户资料声明型号类型；realtime 对话需声明 audio 输入与输出，账号权限需实际验证。图片/视频 Guide 可通过 manage_media_guide 补齐。'),
  modalities: z.strictObject({ input: z.array(z.enum(['text', 'image', 'video', 'audio'])).min(1).max(4),
    output: z.array(z.enum(['text', 'image', 'video', 'audio'])).min(1).max(4) }).optional().describe('实际输入/输出能力；图片编辑或图生视频须声明 image 输入。媒体能力独立于聊天图片输入和 supportsImageGeneration。'),
});
const connectionRuntime = z.strictObject({
  baseUrl: endpoint, modelsUrl: endpoint.optional(),
  wireProtocol: z.enum(['anthropic-messages', 'openai-responses', 'openai-chat', 'google-generative-ai']),
  supportsImageGeneration: z.boolean().optional().describe('Codex Responses hosted image tool; separate from the standalone Images API.'),
  imageApi: z.literal('openai-images').optional().describe('Standalone Images API for this runtime. Other runtimes keep their own API declarations and credentials; Guide execution selects its connection explicitly.'),
  videoApi: z.enum(['xai-videos', 'minimax-videos', 'openai-videos']).optional(),
  models: z.array(connectionModel).max(2000),
});
export const providerConnectionChange = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('presets') }),
  z.strictObject({ action: z.literal('read'), providerId: id }),
  z.strictObject({ action: z.literal('create'), name: z.string().trim().min(1).max(60),
    presetId: id.optional(), authMethod: z.enum(['apiKey', 'none']).optional(),
    runtimes: z.strictObject({ 'claude-code': connectionRuntime.optional(), codex: connectionRuntime.optional(), pi: connectionRuntime.optional() }).optional(),
    interruptCodex,
  }),
  z.strictObject({ action: z.literal('setRuntime'), providerId: id, agent, runtime: connectionRuntime, interruptCodex }),
  z.strictObject({ action: z.literal('remove'), providerId: id, interruptCodex }),
  z.strictObject({ action: z.literal('setKey'), providerId: id, agent, interruptCodex }),
  z.strictObject({ action: z.literal('refreshModels'), providerId: id, agent, interruptCodex }),
  z.strictObject({ action: z.literal('setModels'), providerId: id, agent, models: z.array(connectionModel).max(2000), interruptCodex }),
  z.strictObject({ action: z.literal('test'), providerId: id, agent }),
]);
const target = z.strictObject({ providerId: id, agent: z.enum(['claude-code', 'codex', 'pi']), modelId: id });
const guideEvidence = z.strictObject({ kind: z.enum(['documentation', 'curl', 'prompt']) });
export const mediaGuideChange = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('get'), source: z.enum(['auto', 'official']).optional() }),
  z.strictObject({ action: z.literal('validate'), guide: z.record(z.string(), z.unknown()) }),
  z.strictObject({ action: z.literal('save'), guide: z.record(z.string(), z.unknown()), expectedRevision: z.string().min(1).max(128).nullable(), evidence: guideEvidence.optional() }),
]);
const quote = z.strictObject({ currency: z.enum(['USD', 'CNY']), inputPerMtok: z.number().nonnegative(),
  outputPerMtok: z.number().nonnegative(), cacheReadPerMtok: z.number().nonnegative().nullable().optional(),
  cacheCreatePerMtok: z.number().nonnegative().nullable().optional() });
export const appModelConfiguration = z.discriminatedUnion('setting', [
  z.strictObject({ setting: z.literal('visible'), value: z.boolean().nullable() }),
  z.strictObject({ setting: z.literal('contextLimit'), value: z.number().int().min(1000).max(100_000_000).nullable() }),
  z.strictObject({ setting: z.literal('compactionPercent'), value: z.number().int().min(50).max(90).nullable() }),
  z.strictObject({ setting: z.literal('imageInput'), value: z.boolean().nullable() }),
  z.strictObject({ setting: z.literal('price'), value: quote.nullable() }),
]);
/** A provider whose accounts Cindy manages: a subscription provider or a plugin engine provider. */
const accountProviderId = z.string().regex(/^(?:[a-z0-9_-]{1,40}|acp-plugin:[A-Za-z0-9._-]{1,200}:[a-z][a-z0-9-]{0,31}(?:~[a-z0-9]{8})?)$/);
export const appProviderChange = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('rename'), providerId: id, name: z.string().trim().min(1).max(128) }),
  z.strictObject({ action: z.literal('resetName'), providerId: id }),
  z.strictObject({ action: z.literal('order'), providerIds: z.array(id).min(1).max(512) }),
  z.strictObject({ action: z.literal('visibility'), providerId: id, disabled: z.boolean(), modelIds: z.array(id).min(1).max(512).optional() }),
  z.strictObject({ action: z.literal('resetVisibility'), providerId: id }),
  z.strictObject({ action: z.literal('rediscover'), providerId: id }),
  z.strictObject({ action: z.literal('remove'), providerId: id }),
  z.strictObject({ action: z.literal('restore'), providerId: id }),
  // 2026-11-13: any provider that holds subscription accounts (built-in, created by Cindy, or a
  // legacy Codex connection); the host resolves it and rejects others with the settings page's checks.
  // 2026-11-23: also plugin engine providers (acp-plugin:…). Never a secret: keys are typed on the
  // computer that has the plugin, in its own window.
  z.strictObject({ action: z.literal('subscriptionAccounts'), providerId: accountProviderId,
    command: z.strictObject({
      action: z.enum(['read', 'add', 'create', 'login', 'cancel', 'remove', 'configure', 'place', 'merge', 'remove-provider', 'reorder']),
      accountId: id.optional(),
      // reorder: every account id read returned for this provider, in the new order (Settings drag handle).
      accountIds: z.array(id).min(2).max(512).refine(values => new Set(values).size === values.length).optional(), loginKey: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/).optional(),
      methodId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/).optional(),
      target: accountProviderId.nullable().optional(),
      // Same strategies as smart routes; the four former names are still accepted and converted on the computer.
      strategy: z.enum(['expiring', 'order', 'rotate', 'weighted', 'drain', 'headroom', 'least', 'round', 'weight', 'usage']).optional(),
      paused: z.boolean().optional(), limit: z.number().int().min(1).max(16).nullable().optional(), weight: z.number().int().min(1).max(100).optional(),
      label: z.string().trim().min(1).max(64).nullable().optional(),
    }) }),
]);
// Same limits and choices as Settings → Smart routing (apps/desktop/src/shared/modelGroups.ts MODEL_GROUP_LIMITS).
const routeId = z.string().trim().min(1).max(64);
const routeName = z.string().trim().min(1).max(40).describe('路由名称，最多 40 字。');
const routeNote = z.string().max(300).describe('用途说明（最多 300 字）。');
const routeStrategy = z.enum(['expiring', 'order', 'rotate', 'cheapest', 'drain', 'headroom', 'weighted'])
  .describe('选法：expiring=自动（默认），order=按顺序，cheapest=最省钱，rotate=轮流，drain=用完再换，headroom=余量最多，weighted=按权重。');
const routeEffort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
const sourceTier = z.enum(['primary', 'secondary', 'fallback']).describe('「自动」选法下的档位：primary 主力（默认）、secondary 备用、fallback 兜底。');
const sourceWeight = z.number().int().min(1).max(1000).describe('「按权重」选法下的权重，1–1000，默认 1。');
const sourceLocation = z.string().trim().min(1).max(256)
  .describe('另一台电脑或分享来的来源：取 list_available_models 的 provider_device_id；本机省略。');
const sourceAccount = z.string().regex(/^[a-zA-Z0-9:._-]{1,128}$/).describe('账号槽位；只能原样保留 get 返回的值。');
const candidateKnobs = {
  off: z.boolean().optional().describe('true = 暂时不用这个来源，保留在列表里。'),
  weight: sourceWeight.optional(), tier: sourceTier.optional(),
  effort: routeEffort.optional().describe('这个来源单独的推理强度；省略 = 跟随路由。'),
};
const routeCandidate = z.union([
  z.strictObject({
    agent: z.enum(['claude-code', 'codex', 'pi', 'acp']).describe('acp = 插件引擎（providerId 为 list_available_models.plugin_engines[].provider_id）。'),
    providerId: z.string().trim().min(1).max(256), model: z.string().trim().min(1).max(256).describe('型号 id；插件引擎可传 default 由引擎选择。'),
    agentDeviceId: sourceLocation.optional(), accountId: sourceAccount.optional(), ...candidateKnobs,
  }),
  z.strictObject({
    mergedRouteId: routeId.describe('整个合并供应商在某个模型上的那一条：取 list_available_models.merged_provider_routes[].id 或 get 返回的 models[].mergedRouteId。'),
    ...candidateKnobs,
  }),
  z.strictObject({
    mergedSource: z.strictObject({ routeId, model: z.string().trim().min(1).max(256) }).describe('原样回传 get 返回的 mergedSource。'),
    ...candidateKnobs,
  }),
]);
const routeException = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('image').describe('消息带图片时只用能看图的来源；每条路由最多一条。') }),
  z.strictObject({
    type: z.literal('hours'), from: z.number().int().min(0).max(23), to: z.number().int().min(0).max(23).describe('本机整点 [from, to)，可跨午夜，不能与 from 相同。'),
    days: z.array(z.number().int().min(0).max(6)).max(7).optional().describe('生效的星期（0=周日…6=周六）；省略 = 每天。'),
    routeId: routeId.describe('这个时段改走的另一条自定义路由 id（不能是自己，也不能是合并供应商路由）。'),
  }),
]);
const routeExceptions = z.array(routeException).max(8).describe('例外的完整列表（整体替换，最多 8 条）；传 [] 清空。');
const routeCandidates = z.array(routeCandidate).max(16).describe('来源的完整有序列表（整体替换，最多 16 个，不能重复）；改动前先用 get 读取现有来源再整体回传。');
const mergedMember = z.strictObject({
  providerId: z.string().trim().min(1).max(256), agentDeviceId: sourceLocation.optional(), accountId: sourceAccount.optional(),
  off: z.boolean().optional(), weight: sourceWeight.optional(), tier: sourceTier.optional(),
});
const mergedMembers = z.array(mergedMember).max(16)
  .describe('成员的完整有序列表（整体替换，最多 16 个）；先用 get 读取。自动合成的路由只能调整顺序、off、weight、tier，不能增删成员。');
export const customRouteChange = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({
    action: z.literal('get'),
    routeId: routeId.describe('自定义路由或合并供应商路由的 id，取 action="list"。'),
  }),
  z.strictObject({
    action: z.literal('setNote'),
    routeId: z.string().trim().min(1).max(64).describe('自定义路由 ID，取 action="list" 或 list_available_models.custom_routes[].id'),
    note: z.string().max(300).nullable().describe('用途说明（最多 300 字）；传 null 或空字符串清空备注。'),
  }),
  z.strictObject({
    action: z.literal('create'), name: routeName, note: routeNote.optional(),
    strategy: routeStrategy.optional(), effort: routeEffort.optional().describe('路由默认推理强度，默认 medium。'),
    autoSwitch: z.boolean().optional().describe('出问题时自动换来源，默认 true。'),
    candidates: routeCandidates.optional(), exceptions: routeExceptions.optional(),
  }),
  z.strictObject({
    action: z.literal('update'), routeId: routeId.describe('自定义路由 id。'), name: routeName.optional(),
    note: routeNote.nullable().optional().describe('用途说明；null 或空字符串清空，省略不改。'),
    strategy: routeStrategy.optional(), effort: routeEffort.optional(), autoSwitch: z.boolean().optional(),
    candidates: routeCandidates.optional(), exceptions: routeExceptions.optional(),
  }),
  z.strictObject({ action: z.literal('delete'), routeId: routeId.describe('要删除的自定义路由 id。') }),
  z.strictObject({
    action: z.literal('createMerged'), name: routeName, strategy: routeStrategy.optional(), autoSwitch: z.boolean().optional(),
    sources: mergedMembers.optional(), exceptions: routeExceptions.optional(),
  }),
  z.strictObject({
    action: z.literal('updateMerged'), routeId: routeId.describe('合并供应商路由 id（自动合成的以 auto: 开头）。'),
    name: routeName.optional().describe('只能改用户自建的合并路由。'), strategy: routeStrategy.optional(), autoSwitch: z.boolean().optional(),
    hidden: z.boolean().optional().describe('只用于自动合成的路由：true 在选择器里隐藏，false 重新显示。'),
    sources: mergedMembers.optional(), exceptions: routeExceptions.optional(),
  }),
  z.strictObject({ action: z.literal('deleteMerged'), routeId: routeId.describe('用户自建的合并供应商路由 id；自动合成的只能隐藏。') }),
]);
export type AppModelsRequest =
  | { operation: 'mediaGuide'; target: z.infer<typeof target>; change: z.infer<typeof mediaGuideChange> }
  | { operation: 'connection'; change: z.infer<typeof providerConnectionChange> }
  | { operation: 'list'; providerId?: string; agent?: z.infer<typeof agent>; query?: string; offset?: number; limit?: number; catalog?: 'full' }
  | { operation: 'get'; target: z.infer<typeof target> }
  | { operation: 'set'; target: z.infer<typeof target>; change: z.infer<typeof appModelConfiguration> }
  | { operation: 'provider'; change: z.infer<typeof appProviderChange>; catalog?: 'full' }
  | { operation: 'customRoutes'; change: z.infer<typeof customRouteChange> };
export interface AppModelsCallbacks {
  call(input: AppModelsRequest & { callerSessionId: string }, signal?: AbortSignal): Promise<Record<string, unknown>>;
}

export function registerAppModelsTools(registry: XdtHelperToolRegistry, callbacks: AppModelsCallbacks,
  context: () => LiziMcpSessionContext): void {
  const invoke = async (input: AppModelsRequest, signal?: AbortSignal) => {
    const ctx = context();
    if (!ctx.sessionId || ctx.remoteHostId) return errorPayload('CAPABILITY_NOT_AVAILABLE', '请在目标电脑的本机任务中管理模型设置。');
    if (input.operation === 'connection' && 'interruptCodex' in input.change && input.change.interruptCodex && ctx.agentKind === 'codex')
      return errorPayload('CODEX_CALLER_WOULD_STOP', '此操作会中断当前 Codex 执行。请用 Claude Code 或 Pi 执行这次连接修改。');
    try {
      signal?.throwIfAborted();
      // 2026-11-28: an Agent gets the compact catalog (providers, then one provider's models by
      // page). A plugin's own code keeps the full catalog shape it was installed against.
      const request = { ...input, callerSessionId: ctx.sessionId,
        ...((input.operation === 'list' || input.operation === 'provider') && ctx.hostCaller?.kind === 'plugin' ? { catalog: 'full' as const } : {}) };
      const result = await (signal ? callbacks.call(request, signal) : callbacks.call(request));
      return result.ok === false ? errorPayload(String(result.errorCode ?? 'MODEL_SETTINGS_FAILED'),
        '操作未完成，请读取当前配置后处理返回的原因。', result) : okPayload(result);
    } catch { return errorPayload('MODEL_SETTINGS_FAILED', '模型设置操作未确认完成。请重新查询；账号变化、组织管理策略或型号已不可用时不能保存。'); }
  };
  registry.register({ name: 'list_model_providers', category: 'settings',
    description: '读取这台电脑的模型供应商与型号，包括停用的供应商和未启用的型号。省略 providerId 返回全部供应商的摘要：准确 ID、连接与启停状态、供应商顺序、各引擎与媒体类别的型号数量。传 providerId 返回该供应商的型号（对话型号按引擎列出，含 mode、modalities、目录窗口 contextWindow、档位、停用与选择器显示状态；媒体型号含 mode、modalities），可用 agent、query 筛选，按 offset、limit 分页，nextOffset 非空表示还有。对话型号设置了窗口覆盖时另列 contextLimitOverride，优先于目录值；用 get_model_configuration 的 context.limit 核对。不返回密钥或鉴权请求头。当前任务选模用任务控制工具，全局默认模型用 get_app_default_model。',
    inputShape: { providerId: id.optional(), agent: agent.optional().describe('只列这个引擎的型号；需要 providerId。'),
      query: z.string().trim().min(1).max(120).optional().describe('按型号 ID 或名称筛选；需要 providerId。'),
      offset: z.number().int().min(0).max(100_000).optional(), limit: z.number().int().min(1).max(200).optional() },
    handler: input => invoke({ operation: 'list', ...input }) });
  registry.register({ name: 'get_model_configuration', category: 'settings',
    description: '读取某个供应商、引擎与模型的选择器显示开关、上下文窗口覆盖、压缩阈值、图片输入与价格覆盖。先从 list_model_providers 取准确身份。',
    inputShape: { target }, handler: input => invoke({ operation: 'get', ...input }) });
  registry.register({ name: 'manage_media_guide', category: 'settings',
    description: '按需获取或补齐媒体调用 Guide。内置媒体来源也支持自定义覆盖，按供应商和型号保存、与聊天引擎无关；沿用原执行器，覆盖其输入参数和说明，不替换托管地址、鉴权或图片传输格式，也不要求 configure_model_connection。Cindy AI（providerId=xd）只能 get 官方 Guide，不允许 validate/save 覆盖。用户自带 HTTP 连接仍按 provider/引擎/model 隔离。每次需要时 get：自定义优先，没有则官方；source=official 明确尝试官方说明，执行连接、账号与计费不变。缺失时根据用户给的文档链接、cURL、示例或提示补齐；自带连接使用声明式 HTTP Guide，内置图片使用原图片适配器的输入格式；缺关键资料再请用户协助，不要让用户编写 JSON。validate 只检查不调用；save 按现有任务权限保存，expectedRevision 使用 get 的 customRevision（首次为 null），evidence 仅填 kind，不传资料原文或凭据，不能伪造 officialDocs。保存后再次 get 自然生效；prepare 固定快照，换 Guide 重新 prepare。实际生成只能通过 cindy.media 并经过当前权限及附件交接，不得用 shell/raw HTTP 绕过。只有真实媒体交付才算验证成功；pending、提交结果未知或已生成但交付失败时恢复原 invocation，不能重复生成。Guide 不得含 host、凭证或执行脚本。',
    inputShape: { target, change: mediaGuideChange }, handler: (input, signal) => invoke({ operation: 'mediaGuide', ...input }, signal) });
  registry.register({ name: 'set_model_configuration', category: 'settings',
    description: '修改用户指定模型的一项高级配置；visible 控制是否在选择器显示，不等于停用；value=null 删除该项覆盖并跟随默认，不影响其它配置。价格只影响本地用量估算，不改供应商实际账单。复用设置页校验与生效逻辑。',
    inputShape: { target, change: appModelConfiguration }, handler: input => invoke({ operation: 'set', ...input }) });
  registry.register({ name: 'configure_model_provider', category: 'settings',
    description: '管理这台电脑的供应商名称（rename 重命名、resetName 恢复内置或新建订阅供应商默认名称）、顺序、开关与模型发现；改动后返回受影响供应商的摘要与型号首页（顺序调整返回全部供应商摘要），其余型号用 list_model_providers 继续读取。subscriptionAccounts 管 Anthropic/OpenAI 订阅账号，providerId 可以是 anthropic/openai 或 list_model_providers 里带 subscriptionAccountPool 的同类供应商（每个供应商只分配自己的账号）：command.action=read 查看该供应商的账号；create（providerId 只能是 anthropic/openai）登录另一个账号并作为单独的新供应商，add 登录另一个账号并加入 providerId 指定的供应商，login 重新登录已有账号，这三者都用官方 CLI 浏览器登录（需唯一 loginKey），cancel 用同一 loginKey；place 把 accountId 移到 target 指定的同类供应商，target=null 为拿出来作为单独供应商；merge 把该供应商的全部账号并入 target；remove-provider 删除 Cindy 新建的订阅供应商，不再使用其账号、保留 CLI 文件。所有订阅账号均可移动和移出；内部账号 ID default 仅标识官方 CLI 目录，不代表优先账号。移动、并入与拿出不改任务与账号的绑定：已有任务继续用原账号；拿出生成的新供应商默认不开远程调用、分享和供应商组。configure 设置策略或账号显示名称（label，传 null 恢复默认）、暂停、并发上限（limit=null 为不限制，未设置过即不限制；达到上限不再分配新任务）、权重；remove 移出指定账号，保留 CLI 文件。reorder 按 accountIds 调整账号先后（须恰好列出 read 返回的该供应商全部账号 id；先后即「按顺序」时先用谁、「自动」同等条件时的先后）。read 的 planTier（Claude）与 planType（Codex）保留上游套餐档位，缺失时不推测。账号 id 来自 read，不收凭证或自定义路径。插件引擎（providerId=acp-plugin:…，来自 list_available_models 的 plugin_engines）在插件声明支持时同样管理账号：add/create/login 用 methodId 选插件的登录方式，只能用浏览器登录类方式（create 需传基础引擎 providerId，登录后直接生成单独供应商）；需要填 Key 的方式请用户在这台电脑的设置页填写。供应商 remove/restore 只管理已断开内置来源的显示。',
    inputShape: { change: appProviderChange }, handler: input => invoke({ operation: 'provider', ...input }) });
  registry.register({ name: 'configure_model_connection', category: 'settings',
    description: '直接配置这台电脑的 API 模型连接，无需 Computer Use。presets 查看模板；create 使用 presetId 或显式 runtimes（模型可先为空），返回新连接 ID；read 查看连接。API key 只由用户通过 Cindy 安全输入卡交给宿主，禁止在参数、对话或文件中传密钥；不同端点分别填写。none 仅用于免密本机服务。setKey 更换指定引擎密钥；setRuntime 设置一个引擎的端点、协议与型号，变更端点时重新安全输入密钥，保留其它引擎；remove 删除该连接及专属凭证，不删历史。refreshModels 获取并合并型号、保留用户覆盖；setModels 设置型号名单；test 经保存路线发最小推理请求，可能计费。保存、目录发现、推理验证分别报告。需要重载且 Codex 正忙时返回 confirmationRequired，不写入；用户同意中断后可从 Claude Code/Pi 使用 interruptCodex=true，不能中断调用工具的 Codex 自己。不支持 SSH；手机可经原有加密代输入卡填写密钥。',
    inputShape: { change: providerConnectionChange }, handler: (input, signal) => invoke({ operation: 'connection', ...input }, signal) });
  registry.register({ name: 'manage_custom_routes', category: 'settings',
    description: '管理这台电脑上的智能路由定义（与设置页「智能路由」同一份配置、同一套校验）。改的是全局路由本身：所有选了这条路由的新任务、新任务默认、自动化和伙伴都会受影响，不是只改当前任务；只想给当前任务换模型或换路由请用 set_session_runtime（Worker 用 create_worker / set_worker_runtime，默认模型用 set_app_default_model，伙伴用 update_teammate_profile）。' +
      'list 列出自定义路由（id、名称、用途说明 note、选法、推理强度、模型）和合并供应商路由 mergedRoutes；get 读取一条路由的完整来源、例外与设置，修改来源前先 get。setNote 修改/清空用途说明。' +
      'create 新建自定义路由（默认选法 expiring、推理强度 medium、自动换来源开）；update 修改名称、note、选法、推理强度、autoSwitch，candidates 与 exceptions 为整体替换；delete 删除路由，别的路由里改走它的时段例外一并删除，已经开始的任务不受影响。' +
      '新加入的本机来源必须是本机模型目录里当前可选的型号（取 list_available_models），其他电脑或分享来的来源按 provider_device_id 原样保存；也可用 mergedRouteId 把整个合并供应商的某个模型作为一个来源。' +
      '合并供应商路由：createMerged / deleteMerged 只用于用户自建的；updateMerged 改选法、autoSwitch、例外与成员顺序/开关/权重/档位，自建的还可改名和增删成员（多账号供应商请在设置页按账号添加），自动合成的（auto:）不能改名、增删成员或删除，只能用 hidden 隐藏或重新显示。只在本机任务中可用。',
    inputShape: { change: customRouteChange }, handler: input => invoke({ operation: 'customRoutes', ...input }) });
}
