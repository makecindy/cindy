import { z } from 'zod';
import { CLASSICAL_REPLY_STYLES, type ClassicalReplyStyleId } from '@cindy/maker-shared/classical-reply';
import { DEFAULT_ORCA_COLLABORATION_SETTINGS, parseRemoteWorkerDefault } from '@cindy/maker-shared/orca-team';
import { action } from './define.js';
import { SUPPORTED_LOCALES } from '../locale.js';
import { SPEECH_PROTOCOLS } from '../speechProtocols.js';
import { WORKLOUDER_CODEX_AGENT_SOURCES, WORKLOUDER_CODEX_AUTO_DIM_OPTIONS, WORKLOUDER_MODELS } from '../workLouderCodex.js';
import { GAMEPAD_FAMILIES } from '../xboxGamepad.js';

const none = z.strictObject({});
const some = <T extends z.ZodRawShape>(shape: T) => z.strictObject(shape)
  .refine(value => Object.keys(value).length > 0, '至少给出一个要修改的字段');
const id = z.string().min(1).max(256);
const word = z.string().trim().min(1).max(120);
const count = z.number().int().positive();
const agent = z.enum(['claude-code', 'codex', 'pi']);
const layout = z.record(z.string(), z.unknown()).describe('先从读取结果取完整 layout，改好后整份传回。');
const styleIds = CLASSICAL_REPLY_STYLES.lzh.map(style => style.id) as [ClassicalReplyStyleId, ...ClassicalReplyStyleId[]];
const { workerSoftLimit, workerHardLimit } = DEFAULT_ORCA_COLLABORATION_SETTINGS;

export const mediaActions = {
  'voice.read': action('读取语音输入设置、可用麦克风、快捷键、声音过滤与离线识别模型状态', 'read', none),
  'voice.update': action('修改语音输入：识别语言、麦克风、静音系统声音、提示音、快速启动、文字润色、词典学习与同步、长按说话、只听我的声音、离线识别', args =>
    args.dictionarySyncEnabled === true || args.dictionarySyncEnabled === null
      || args.offlineAsrEnabled === false || args.offlineAsrAlwaysLocal === false ? 'confirm' : 'change', some({
    language: z.enum(['auto', ...SUPPORTED_LOCALES]).optional(),
    microphoneDeviceId: z.string().min(1).max(512).nullable().optional().describe('取 voice.read 的 microphones[].id；null 为系统默认。'),
    muteSystemAudio: z.boolean().optional(), playInteractionSound: z.boolean().optional(),
    fastActivationEnabled: z.boolean().optional(), refinementEnabled: z.boolean().optional(),
    refinementInstructions: z.string().max(1000).optional(), autoDictionaryEnabled: z.boolean().optional(),
    dictionarySyncEnabled: z.boolean().nullable().optional().describe('null 恢复默认。'),
    composerLongPressEnabled: z.boolean().nullable().optional().describe('null 恢复默认。'),
    speakerFilterEnabled: z.boolean().optional().describe('只听我的声音；需要用户本人录过声纹才有效果。'),
    speakerFilterStrictness: z.enum(['relaxed', 'standard', 'strict']).nullable().optional(),
    offlineAsrEnabled: z.boolean().optional(), offlineAsrAlwaysLocal: z.boolean().optional(),
  })),
  'voice.set-shortcut': action('设置或清空语音输入快捷键', 'change', z.strictObject({
    shortcut: z.discriminatedUnion('trigger', [
      z.strictObject({ trigger: z.literal('keyboard'), code: z.string().min(1).max(40).describe('KeyboardEvent.code，例如 KeyK。'),
        meta: z.boolean(), ctrl: z.boolean(), alt: z.boolean(), shift: z.boolean(), fn: z.boolean() }),
      z.strictObject({ trigger: z.literal('modifier'),
        code: z.enum(['MetaLeft', 'MetaRight', 'AltLeft', 'AltRight', 'ControlLeft', 'ControlRight', 'Fn']) }),
    ]).nullable().describe('null 表示不绑定。'),
  })),
  'voice.model-download': action('下载或取消下载声音过滤、离线语音识别模型', 'change', z.strictObject({
    model: z.enum(['speaker-filter', 'offline-asr']), type: z.enum(['start', 'cancel']),
  })),
  'voice.delete-voiceprint': action('删除这台电脑上保存的声纹', 'confirm', none),
  'voice-dictionary.read': action('读取个人语音词典和待确认的候选词', 'read', none),
  'voice-dictionary.add': action('向个人语音词典添加一个或多个词', 'change', z.strictObject({ words: z.array(word).min(1).max(1000) })),
  'voice-dictionary.edit': action('修改个人语音词典里的词和误听写法', 'change', z.strictObject({
    id, text: word, aliases: z.array(word).max(8).describe('容易被听成的写法；整份替换。') })),
  'voice-dictionary.accept-candidate': action('把候选词收进个人语音词典', 'change', z.strictObject({ text: word })),
  'voice-dictionary.remove': action('从个人语音词典删除词或候选词', 'confirm', some({
    ids: z.array(id).min(1).max(1000).optional(), candidate: word.optional(),
  })),
  'voice-history.read': action('读取最近的语音识别记录和用量统计', 'read', z.strictObject({ limit: z.number().int().min(1).max(200).optional() })),
  'voice-history.delete': action('删除语音识别记录', 'confirm', z.strictObject({ ids: z.array(id).min(1).max(200) })),
  'voice-history.reset-usage': action('把语音用量统计清零', 'confirm', none),
  'voice-service.read': action('读取语音识别服务、识别模型、润色模型和可选项', 'read', none),
  'voice-service.update': action('切换语音识别服务、识别模型、润色模型或自定义识别服务', 'confirm', some({
    serviceMode: z.literal('byok').nullable().optional().describe('byok 为自备服务；null 为默认的 Cindy 服务。'),
    asrProvider: id.nullable().optional().describe('取 voice-service.read 的 asrProfiles[].id。'),
    refinerProvider: id.nullable().optional().describe('取 refinerProfiles[].id。'),
    refinerModel: id.nullable().optional(), refinerFallbackProvider: id.nullable().optional(),
    customAsr: z.strictObject({ protocol: z.enum(['openai-realtime', 'qwen-realtime', 'openai-http-batch']),
      websocketUrl: z.string().min(1).max(2048), model: id,
      providerId: id.optional().describe('复用已配置供应商的密钥；取 customAsrReusableProviders[].id。'),
    }).nullable().optional(),
  })),
  'voice-service.reset': action('把语音识别服务恢复默认，并清除自定义识别服务的密钥', 'confirm', none),
  'voice-service.clear-key': action('清除自定义语音识别服务的密钥', 'confirm', none),
  'voice-service.test': action('测试当前语音识别服务能否连通', 'change', none, { timeoutMs: 60_000 }),
  'voice-call.read': action('读取语音对话的方式、档位、模型、音色、逐句朗读和开场白', 'read', none),
  'voice-call.models': action('列出语音对话可用的实时模型和朗读模型', 'read', none, { timeoutMs: 60_000 }),
  'voice-call.voices': action('列出某个朗读模型的音色', 'read', z.strictObject({ providerId: id.optional(), agent: agent.optional(),
    modelId: id, protocol: z.enum(SPEECH_PROTOCOLS).optional() }), { timeoutMs: 60_000 }),
  'voice-call.update': action('修改语音对话：实时或朗读、标准或高级档位、档位音色与语速、逐句朗读、开场白', args =>
    args.tier !== undefined || args.mode !== undefined ? 'confirm' : 'change', some({
    mode: z.enum(['realtime', 'speech']).nullable().optional(), tier: z.enum(['standard', 'pro']).nullable().optional(),
    tierVoice: z.strictObject({ voice: z.string().min(1).max(128).optional(), speed: z.number().min(0.25).max(4).optional() })
      .nullable().optional().describe('需要同时给出 tier。'),
    sentencePlayback: z.boolean().nullable().optional(), openingGreeting: z.boolean().nullable().optional(),
  }).refine(value => value.tierVoice === undefined || Boolean(value.tier), '设置档位音色时需要同时给出 tier')),
  'voice-call.select-model': action('选择语音对话使用的具体模型与音色', 'confirm', z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('realtime'), selection: z.strictObject({ providerId: id, agent: agent.optional(), modelId: id,
      voice: z.string().max(128), protocol: z.enum(['openai-realtime', 'qwen-audio-realtime', 'glm-realtime', 'gemini-live']),
      speed: z.number().min(0.25).max(4).optional() }).nullable() }),
    z.strictObject({ mode: z.literal('speech'), selection: z.strictObject({ providerId: id.optional(), agent: agent.optional(), modelId: id,
      protocol: z.enum(SPEECH_PROTOCOLS).optional(), voice: z.string().min(1).max(128),
      speed: z.number().min(0.25).max(4).optional() }).nullable() }),
  ])),
  'voice-call.reset': action('把语音对话设置恢复默认', 'confirm', none),
  'instructions.read': action('读取自定义指令', 'read', none),
  'instructions.update': action('修改自定义指令', 'confirm', z.strictObject({
    text: z.string().max(8000), expected: z.string().max(8000).describe('instructions.read 返回的原文，避免覆盖别处刚做的修改。'),
  })),
  'memory-care.read': action('读取记忆整理的频率、上次结果和整理记录', 'read', none),
  'memory-care.detail': action('读取某次记忆整理改了什么', 'read', z.strictObject({ runId: id })),
  'memory-care.set-cadence': action('设置自动整理记忆的频率', 'change', z.strictObject({
    cadence: z.enum(['weekly', 'biweekly', 'monthly', 'off']).nullable().describe('null 恢复默认。') })),
  'memory-care.run': action('立即整理一次伙伴记忆，会消耗模型用量', 'change', none, { timeoutMs: 1_800_000 }),
  'memory-care.undo': action('撤销某次记忆整理', 'confirm', z.strictObject({ runId: id })),
  'memory-care.clear': action('清空 Cindy、Claude Code 或 Codex 的全部记忆', 'confirm', z.strictObject({
    target: z.enum(['cindy', 'claude-code', 'codex']) }), { timeoutMs: 120_000 }),
  'terminal-shell.read': action('读取默认终端 Shell 和可选项', 'read', none),
  'terminal-shell.set': action('设置新终端使用的默认 Shell', 'change', z.strictObject({ shell: z.string().min(1).max(40).describe('取 terminal-shell.read 的 available[].id，或 auto。') })),
  'labs.read': action('读取静默重试、对话语义索引和 LSP 代码智能开关', 'read', none),
  'labs.update': action('修改静默重试、对话语义索引和 LSP 代码智能开关', args =>
    args.semanticIndex === true || args.semanticIndex === null ? 'confirm' : 'change', some({
    silentRetry: z.boolean().nullable().optional().describe('null 恢复默认。'),
    semanticIndex: z.boolean().nullable().optional().describe('null 恢复默认。'),
    lsp: z.boolean().optional().describe('只对新任务生效。'),
  })),
  'collaboration.read': action('读取协同上限、空闲释放、远程 Worker 默认模型与伙伴主聊轮换', 'read', none),
  'collaboration.update': action('修改协同上限、空闲释放、远程 Worker 默认模型与伙伴主聊轮换', args =>
    (args.workerSoftLimit ?? 0) > workerSoftLimit || (args.workerHardLimit ?? 0) > workerHardLimit ? 'confirm' : 'change', some({
    workerSoftLimit: z.number().int().min(1).max(20).optional(), workerHardLimit: z.number().int().min(1).max(20).optional(),
    workerIdleReleaseMinutes: z.number().int().min(0).max(120).optional(),
    remoteWorkerModel: z.strictObject({ agent: z.enum(['claude-code', 'codex', 'pi', 'acp']), model: z.string().min(1).max(512),
      effort: z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']).optional(),
      providerId: z.string().max(512).optional() }).refine(value => parseRemoteWorkerDefault(value) !== undefined, '远程 Worker 模型无效').nullable().optional(),
    botRotation: some({ softMessages: count.optional(), hardMessages: count.optional(), softBytes: count.optional(), hardBytes: count.optional(),
      idleMinutes: count.optional(), intervalMinutes: count.optional(), contextTokens: count.nullable().optional() }).nullable().optional().describe('null 恢复默认。'),
  }).refine(value => (value.workerSoftLimit ?? 0) <= (value.workerHardLimit ?? 20), '软上限不能大于硬上限')),
  'collaboration.reset': action('把协同设置恢复默认', 'change', none),
  'teammate-display.read': action('读取伙伴消息的回复对象显示和待办任务打开位置', 'read', none),
  'teammate-display.update': action('修改伙伴消息的回复对象显示和待办任务打开位置', 'change', some({
    showReplyTarget: z.boolean().optional(), pendingTaskOpensIn: z.enum(['split', 'main']).optional() })),
  'reply-style.read': action('读取界面语言为文言时的回复文体', 'read', none),
  'reply-style.set': action('设置界面语言为文言时的回复文体，例如唐诗、宋词、骈文', 'change', z.strictObject({ style: z.enum(styleIds) })),
  'keypad.read': action('读取 Work Louder 键盘的连接、灯光、按键布局和 Codex 占用保护', 'read', none),
  'keypad.detect': action('重新检测 Work Louder 键盘是否连接', 'change', none),
  'keypad.update': action('修改 Work Louder 键盘的启用、灯光、任务来源和按键布局', 'change', z.strictObject({
    model: z.enum(WORKLOUDER_MODELS), settings: some({
      deviceEnabled: z.boolean().optional(), lightingBrightness: z.number().min(0).max(100).optional(),
      lightingAutoDim: z.enum(WORKLOUDER_CODEX_AUTO_DIM_OPTIONS).optional(), agentSource: z.enum(WORKLOUDER_CODEX_AGENT_SOURCES).optional(),
      customAgentKeys: z.array(z.record(z.string(), z.unknown()).nullable()).max(16).optional(),
      singleTapAgentKeys: z.boolean().optional(), layout: layout.optional(),
    }) })),
  'keypad.reset': action('把 Work Louder 键盘设置恢复默认', 'change', z.strictObject({ model: z.enum(WORKLOUDER_MODELS) })),
  'keypad.codex-guard': action('开关或恢复“防止 Codex 占用 Work Louder 键盘”保护', 'change', z.strictObject({ type: z.enum(['enable', 'disable', 'recover']) })),
  'gamepad.read': action('读取游戏手柄的连接和按键布局', 'read', none),
  'gamepad.detect': action('重新检测游戏手柄是否连接', 'change', none),
  'gamepad.update': action('修改游戏手柄的启用和按键布局', 'change', z.strictObject({
    family: z.enum(GAMEPAD_FAMILIES), settings: some({ deviceEnabled: z.boolean().optional(), layout: layout.optional() }) })),
  'gamepad.reset': action('把游戏手柄设置恢复默认', 'change', z.strictObject({ family: z.enum(GAMEPAD_FAMILIES) })),
  'live-view.read': action('读取实况窗口是否打开', 'read', none),
  'live-view.set': action('打开或关闭实况窗口', 'change', z.strictObject({ open: z.boolean() })),
  'beta.read': action('读取是否加入 Beta 测试渠道', 'read', none),
  'beta.set': action('加入或退出 Beta 测试渠道，重启后生效', args => args.enabled ? 'confirm' : 'change',
    z.strictObject({ enabled: z.boolean() }), { timeoutMs: 60_000 }),
};
