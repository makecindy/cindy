import { z } from 'zod';
import { action } from './define.js';
import { PLUGIN_ENGINE_EFFORTS, PLUGIN_ENGINE_NAME_MAX } from '../pluginEngines.js';
import { MAX_MODEL_GROUP_RESERVE_PERCENT } from '../modelGroups.js';
import {
  REMOTE_AGENT_GUEST_RETENTION_DAYS_MAX, REMOTE_AGENT_IDLE_MINUTES_MAX, REMOTE_AGENT_LIMIT_MAX,
} from '../remoteAgentLimits.js';

const none = z.strictObject({});
const id = z.string().trim().min(1).max(256);
const provider = z.strictObject({ providerId: id });
const switched = z.strictObject({ providerId: id, enabled: z.boolean() });
const engine = z.strictObject({ key: id });
const ollamaModel = z.strictObject({ name: z.string().trim().min(1).max(400).describe('Ollama 库名或 Hugging Face GGUF 模型页链接。') });
const llamaFile = z.strictObject({ repo: z.string().trim().min(3).max(200), file: z.string().trim().min(1).max(240) });
const tokens = z.number().int().min(1).max(1e12).nullable().describe('最近 30 天输入加输出的 Token 上限；null 为不限。');
const loosen = z.boolean().describe('提高或取消现有上限时为 true，收紧时为 false；与实际不符会被拒绝。');
const limit = z.number().int().min(1).max(REMOTE_AGENT_LIMIT_MAX).optional();
const link = z.strictObject({ link: z.string().trim().min(1).max(4096) });
const member = z.strictObject({ memberId: id });
const name = z.string().min(1).max(200).describe('读取结果里的名字，用于让用户确认；与实际不符会被拒绝。');
const request = z.strictObject({ requestId: id });
const received = z.strictObject({ shareId: id });
const days = z.enum(['1', '3', '7']).default('3').describe('只看最近几天用过的任务。');

const enabling = (args: { enabled: boolean }) => args.enabled ? 'confirm' : 'change';
const loosening = (args: { loosen: boolean }) => args.loosen ? 'confirm' : 'change';

export const modelsActions = {
  'providers.read': action('读取供应商的连接、隐藏、图标、允许被远程调用和在哪台电脑运行；给出供应商时还列出可选电脑', 'read',
    z.strictObject({ providerId: id.optional() }), { timeoutMs: 60_000 }),
  'provider.update': action('在模型选择器里隐藏或显示供应商，或更换自建供应商的图标', 'change', z.strictObject({
    providerId: id, hidden: z.boolean().optional(),
    icon: z.string().min(1).max(64).nullable().optional().describe('personal、work 或 providers.read 的 iconOptions；null 恢复默认。'),
  }).refine(({ hidden, icon }) => hidden !== undefined || icon !== undefined, '至少给出一个要修改的字段')),
  'provider.remote-access': action('允许或禁止其他电脑和被分享的人远程调用一个供应商', enabling, switched),
  'provider.run-location': action('选择供应商的新任务在哪台电脑运行', args => args.computerId ? 'confirm' : 'change',
    z.strictObject({ providerId: id, computerId: id.nullable().describe('取 providers.read 的 computers；null 为这台电脑。') }),
    { timeoutMs: 60_000 }),
  'provider.disconnect': action('断开一个供应商，退出它的登录或清除它保存的密钥', 'confirm', z.strictObject({
    providerId: id, interruptRunningTasks: z.boolean().optional().describe('提示需要中断正在运行的任务、且用户同意后才填 true。'),
  }), { timeoutMs: 60_000 }),
  'provider.model-engine': action('指定一个型号用哪个引擎运行：Claude Code、Codex 或 Pi', 'change', z.strictObject({
    providerId: id, modelId: z.string().min(1).max(512), engine: z.enum(['claude-code', 'codex', 'pi']).nullable().describe('null 恢复自动。'),
  })),
  'provider-import.scan': action('查找本机 Claude Code、Codex、CC Switch、Alma、OpenCode 里已有的供应商配置；只报告是否有密钥，不返回密钥', 'change', none, { timeoutMs: 60_000 }),
  'provider-import.add': action('把从本地应用找到的供应商连同密钥导入 Cindy', 'confirm', z.strictObject({
    items: z.array(z.strictObject({ importId: id, name,
      addresses: z.array(z.string().max(2048)).max(20).describe('这一项 endpoints 里的全部 baseUrl，密钥会发往这些地址。') })).min(1).max(20).describe('取 provider-import.scan 中没有 issue 的 items。'),
  }), { timeoutMs: 120_000 }),

  'cindy-ai.read': action('读取 Cindy AI 的同步状态', 'read', none),
  'cindy-ai.sync': action('重新同步 Cindy AI', 'change', none, { timeoutMs: 60_000 }),
  'cindy-ai.rotate-key': action('轮换 Cindy AI 密钥，旧密钥随即失效', 'confirm', none,
    { timeoutMs: 60_000 }),
  'cindy-ai.disconnect': action('断开 Cindy AI，清除这台电脑保存的密钥', 'confirm', none),
  'org-providers.read': action('读取企业提供的供应商的就绪状态', 'read', none),
  'org-providers.retry': action('重新获取企业提供的供应商密钥', 'change', z.strictObject({ pluginId: id.optional() }), { timeoutMs: 60_000 }),

  'plugin-engines.read': action('读取插件提供的引擎：名称、是否隐藏或停用、模型开关、思考强度和远程调用', 'read', none),
  'plugin-engine.update': action('修改插件引擎的名称、隐藏、停用、模型开关和模型的思考强度', args => args.suspended === false ? 'confirm' : 'change', z.strictObject({
    key: id, name: z.string().trim().min(1).max(PLUGIN_ENGINE_NAME_MAX).nullable().optional().describe('null 恢复插件里的名称。'),
    hidden: z.boolean().optional(), suspended: z.boolean().optional(),
    models: z.strictObject({ ids: z.array(id).min(1).max(500), disabled: z.boolean() }).optional(),
    modelEffort: z.strictObject({ id, effort: z.enum(PLUGIN_ENGINE_EFFORTS).nullable() }).optional(),
  }).refine(value => Object.keys(value).length > 1, '至少给出一个要修改的字段')),
  'plugin-engine.remote-access': action('允许或禁止其他电脑远程调用一个插件引擎', enabling, engine.extend({ enabled: z.boolean() })),

  'ollama.read': action('读取本机 Ollama 的状态、已下载模型、推荐模型和下载进度', 'read', none),
  'ollama.connect': action('启动本机 Ollama 并加入供应商', 'change', none, { timeoutMs: 90_000 }),
  'ollama.install': action('下载并安装 Ollama 运行环境；在后台进行，用 ollama.read 查看结果', 'confirm', none),
  'ollama.cancel-install': action('取消正在进行的 Ollama 安装', 'change', none),
  'ollama.download': action('下载或继续下载一个本机模型；在后台进行，用 ollama.read 查看进度', 'change', ollamaModel),
  'ollama.pause-download': action('暂停下载本机模型', 'change', ollamaModel),
  'ollama.cancel-download': action('取消下载本机模型，并删除未完成的部分', 'confirm', ollamaModel),
  'ollama.delete-model': action('从这台电脑删除一个已下载的 Ollama 模型', 'confirm', ollamaModel,
    { timeoutMs: 60_000 }),

  'llamacpp.read': action('读取本机 llama.cpp 的状态、模型和下载进度', 'read', none),
  'llamacpp.find-files': action('查找一个 Hugging Face 仓库里可下载的 GGUF 模型文件', 'read',
    z.strictObject({ repo: llamaFile.shape.repo }), { timeoutMs: 60_000 }),
  'llamacpp.install': action('下载并安装 llama.cpp；在后台进行，用 llamacpp.read 查看结果', 'confirm', none),
  'llamacpp.download': action('下载一个 llama.cpp 模型；在后台进行，用 llamacpp.read 查看进度', 'change', llamaFile),
  'llamacpp.pause-download': action('暂停或继续 llama.cpp 模型下载', 'change', z.strictObject({ paused: z.boolean() })),
  'llamacpp.cancel': action('取消正在进行的 llama.cpp 安装或下载，并删除未完成的部分', 'confirm', none),
  'llamacpp.start': action('启动 llama.cpp 服务', 'change', none, { timeoutMs: 120_000 }),
  'llamacpp.restart': action('重启 llama.cpp 服务并刷新模型，会中断正在进行的生成', 'confirm', none,
    { timeoutMs: 120_000 }),
  'llamacpp.stop': action('停止 llama.cpp 服务，会中断正在进行的生成', 'confirm', none,
    { timeoutMs: 60_000 }),

  'codex-reset.read': action('读取 Codex 用量和可用的额度重置次数', 'read', z.strictObject({ providerId: id.default('openai') }), { timeoutMs: 60_000 }),
  'codex-reset.use': action('使用一次 Codex 额度重置，用掉后不能撤销', 'confirm', z.strictObject({ providerId: id.default('openai') }),
    { timeoutMs: 90_000 }),
  'codex-reset.auto-use': action('开启或关闭自动使用 Codex 额度重置', enabling, z.strictObject({ providerId: id.default('openai'), enabled: z.boolean() }),
    { timeoutMs: 60_000 }),

  'task.thinking': action('开启或关闭一个正在打开的任务的深度思考', 'change', z.strictObject({ taskId: id, enabled: z.boolean() })),

  'routes.read': action('读取智能路由的保留额度、来源和是否允许用 credits 继续', 'read', none),
  'route.reserve': action('设置智能路由的最低保留配额', 'change', z.strictObject({
    routeId: id, percent: z.number().int().min(1).max(MAX_MODEL_GROUP_RESERVE_PERCENT).nullable().describe('null 为不保留。'),
  })),
  'route.credits': action('设置智能路由的一个来源在配额用完后是否用 credits 继续', enabling, z.strictObject({
    routeId: id, source: z.strictObject({ providerId: id, computerId: id.optional(), accountId: id.optional(), model: id.optional(), agent: id.optional() })
      .describe('取 routes.read 的 sources。'), enabled: z.boolean(),
  })),
  'route.alignment.read': action('预览按新设置调整智能路由现有任务来源的方案', 'read', z.strictObject({ routeId: id, days }), { timeoutMs: 60_000 }),
  'route.alignment.apply': action('按方案调整智能路由现有任务的来源，各任务在下一条消息时切换', 'confirm',
    z.strictObject({ routeId: id, planId: id.describe('取 route.alignment.read 的 planId。'), days }),
    { timeoutMs: 60_000 }),
  'route.alignment.undo': action('撤销智能路由里还没切换的任务来源调整', 'change', z.strictObject({ routeId: id }), { timeoutMs: 60_000 }),

  'shares.read': action('读取我分享给别人的供应商、成员、待处理申请和未使用的链接', 'read', none),
  'share.create-link': action('生成一条供应商分享链接，拿到链接的人可以加入使用', 'confirm', provider),
  'share.revoke-link': action('撤销一条未使用的分享链接', 'change', z.strictObject({ linkId: id })),
  'share.approve-request': action('同意一个人使用我分享的供应商', 'confirm', request.extend({
    name, pairingCode: z.string().min(1).max(20).describe('取 shares.read 的 pairingCode，让用户与对方核对。'),
  })),
  'share.reject-request': action('拒绝一个人使用我分享的供应商的申请', 'change', request),
  'share.decide-reshare': action('同意、拒绝或撤回别人经成员的电脑组使用我的供应商', args => args.allowed ? 'confirm' : 'change',
    z.strictObject({ reshareId: id, name, allowed: z.boolean() })),
  'share.remove-member': action('移除一个使用我分享的供应商的人，会停止对方正在运行的任务', 'confirm', member.extend({ name })),
  'share.member-note': action('修改给分享成员的备注', 'change', member.extend({ note: z.string().max(80) })),
  'share.member-limit.read': action('读取一个分享成员的用量上限', 'read', member),
  'share.member-limit.update': action('设置一个分享成员的用量上限', loosening, member.extend({ name, maxTokens: tokens, loosen })),
  'share.own-limit.read': action('读取我的其他电脑调用一个供应商的用量上限', 'read', provider),
  'share.own-limit.update': action('设置我的其他电脑调用一个供应商的用量上限', loosening, provider.extend({ maxTokens: tokens, loosen })),
  'share.run-limits.read': action('读取这台电脑的远程任务上限和闲置收回设置', 'read', none),
  'share.run-limits.update': action('修改这台电脑的远程任务上限、闲置收回和受邀者历史数据保留天数', args =>
    args.loosen || args.guestHistoryDays !== undefined || args.idleMinutes === 0 ? 'confirm' : 'change', z.strictObject({
    loosen, perDevice: limit, total: limit, ownPerDevice: limit, ownTotal: limit,
    idleMinutes: z.number().int().min(0).max(REMOTE_AGENT_IDLE_MINUTES_MAX).optional().describe('0 表示从不收回。'),
    guestHistoryDays: z.number().int().min(1).max(REMOTE_AGENT_GUEST_RETENTION_DAYS_MAX).nullable().optional()
      .describe('自动删除超过这个天数的受邀者历史数据；null 为不删除。'),
  }).refine(value => Object.keys(value).length > 1, '至少给出一个要修改的字段')),
  'share.run-limits.reset': action('把这台电脑的远程任务上限恢复默认', 'confirm', none),
  'share.custody.read': action('读取一个供应商托管给企业后台的状态', 'read', provider),
  'share.custody.update': action('开启或停止把一个供应商托管给企业后台', 'confirm', switched, { confirmSwitch: 'enabled' }),
  'share.export-roster': action('打开系统保存窗口，由用户选择位置导出分享成员名单', 'change', provider, { timeoutMs: 600_000 }),

  'received-shares.read': action('读取别人分享给我的供应商、待启用的邀请、备注和信任状态', 'read', none),
  'received-share.preview-link': action('查看一条供应商分享链接来自谁、分享什么', 'read', link),
  'received-share.join': action('用分享链接加入别人分享的供应商；对话内容会经过并保存在对方电脑', 'confirm', link.extend({ name })),
  'received-share.request-status': action('查看加入分享的申请是否已被同意', 'read', request),
  'received-share.withdraw-request': action('撤回加入分享的申请，链接随之作废', 'change', request),
  'received-share.accept-invitation': action('启用别人邀请我使用的供应商；对话内容会经过并保存在对方电脑', 'confirm', member.extend({ name })),
  'received-share.decline-invitation': action('拒绝别人邀请我使用的供应商', 'change', member),
  'received-share.leave': action('退出别人分享给我的供应商', 'confirm', member.extend({ name })),
  'received-share.trust': action('设置是否信任一个分享：信任后任务读取密钥等敏感信息时不再询问', enabling, received.extend({ name, enabled: z.boolean() })),
  'received-share.note': action('修改给别人分享的供应商的备注', 'change', received.extend({ note: z.string().max(80) })),
  'received-share.refresh-models': action('重新读取别人分享的供应商的模型列表', 'change', received, { timeoutMs: 60_000 }),
};
