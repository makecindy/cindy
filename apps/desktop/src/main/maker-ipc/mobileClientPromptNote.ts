import {
  buildClientDeviceNote,
  type MessageSourceDevice,
  type MessageSourceHostDevice,
} from '@cindy/maker-shared/message-source';

/**
 * 远程设备来源 —— 盖章、透传、以及逐轮追加到**发给 agent 的 wire 消息**上的 `[客户端说明]`。
 *
 * 为什么需要:同一个桌面会话既可能在电脑上用,也可能被手机或另一台电脑远程控制。
 * 模型无从得知这一轮用户在哪台设备上;产出 HTML 之类可预览成品时,自包含单文件在手机上
 * 体验明显更好(多文件产物的同目录资源要逐个回取,见 mobile 的 htmlLocalResources)。
 * 说明只陈述事实(哪台设备、操作的是哪台电脑,名字一律配 id),怎么做交给模型判断;
 * 手机额外保留产出偏好。本机输入不盖章,也就没有这段说明。
 *
 * ── 为什么不进 system prompt(重要,别"优化"回去) ─────────────────────────
 * docs/dev-rules/maker-core-and-agent-behavior.md:
 *  - §3.1:prompt cache 命中依赖请求前缀逐字节稳定,**易变内容只能进 per-call
 *    userPrompt 段**。控制端会中途切换(在电脑上开的会话,走开后用手机继续),放进
 *    system 前缀既拖缓存率,又会在切换后变成陈旧信息反过来误导模型。
 *  - §4:system prompt 任何改动都要仓库维护者显式确认。本机制刻意不碰它。
 * 追加在 wire 消息上,与 IM 渠道说明(hook-control/outbound.buildHookPromptNote)
 * 及引擎交接前缀(agentHandoff.prependHandoffToUserMessage)同一层、同一套语义:
 * **只进喂给 agent 的内容,不进落库/显示的用户消息原话。**
 * 「逐轮」不等于每轮都重复一份:同一原生上下文里内容没变就不再前置(wireNoteMemory.ts),
 * 换窗、原生压缩、/clear 之后整体重发一次——长对话里几十份一模一样的说明只占窗口。
 *
 * ── 与代码职责的分界(§2 能用代码保证的不甩给 prompt) ────────────────────
 * 「产出物在手机上打不开」已经由代码解决:手机端能渲染 HTML 并把同目录资源取回来。
 * 所以这里**不写**「不要给本地路径」——路径在手机上是可点可渲染的,那样写会和已有
 * 能力打架。手机说明只补一句「路径要配结论」(见 MOBILE_PATH_PREFERENCE 为何不再写自包含单文件)。
 *
 * 设备来源只用于归属展示与这段说明,**不是**任何信任 / 权限判据。
 */

/**
 * 旧版手机说明里的产出偏好(固定文本),只给没有设备信息的旧队列项用,保持原样。
 *
 * 措辞约束:
 *  - 用「优先」而不是「必须」:用户明确要多文件产物时不该被这条挡住;
 *  - 不解释机制细节,只给可执行的产出偏好。
 */
const MOBILE_OUTPUT_PREFERENCE =
  '产出 HTML 等可预览成品时**优先做成自包含单文件**:样式与脚本内联,'
  + '图片用 data: URI 或公网地址,避免拆成需要同目录资源的多文件产物;'
  + '用户明确要求多文件时照常产出。'
  + '给出文件路径时同时给出结论或内容摘要,不要只回一个路径。';

/**
 * 手机说明里设备事实之后的那句。2026-11-30 起只保留「路径要配结论」:原先那句「产出 HTML 等
 * 可预览成品时优先做成自包含单文件」实测会把本该在对话里用组件画的界面(看板、商品页)
 * 推成另交一个 HTML 文件;同目录资源手机端已能取回,这句的收益不抵误导。界面怎么排,由模型
 * 看设备事实自己定(回答说明里让它先适配用户此刻所在的设备)。
 */
const MOBILE_PATH_PREFERENCE = '给出文件路径时同时给出结论或内容摘要,不要只回一个路径。';

/**
 * 旧版手机说明:只在队列项带 `fromMobileClient` 却没有设备信息时使用(老崩溃快照、
 * 平台已知但还没盖设备章的旧路径),保持升级前后同一条消息的说明不变。
 *
 * 首句必须声明这不是用户消息,否则模型会把它当请求来回应或复述(IM 渠道说明踩过)。
 */
export function buildMobileClientPromptNote(): string {
  return (
    '[客户端说明] 以下为系统每轮自动追加的环境说明,不是用户发来的消息;'
    + '回复时不要把它当作用户的请求,也不要引用、复述或据此臆测用户意图。'
    + '本轮请求来自手机客户端(小屏、远程查看被控电脑上的文件)。'
    + MOBILE_OUTPUT_PREFERENCE
  );
}

/**
 * 本轮发给模型的 `[客户端说明]`;本机输入(无设备来源、也不是旧手机标记)返回 null。
 *
 *  - 有设备来源:`buildClientDeviceNote`(首句同样声明「不是用户消息」),手机再接「路径要配结论」;
 *    另一台电脑只说设备事实。
 *  - 只有旧 `fromMobileClient` 标记:沿用旧版手机说明。
 *
 * 「逐字节稳定」在这里指**对同一台设备稳定**:设备名与 id 不随轮次变化,不含时间戳 /
 * 计数器等易变量;换一台设备操作时说明随之变化,这本来就是它要传达的事实。
 */
export function buildClientEnvironmentNote(params: {
  device?: MessageSourceDevice;
  host?: MessageSourceHostDevice;
  legacyMobile?: boolean;
}): string | null {
  if (params.device) {
    const deviceNote = buildClientDeviceNote(params.device, params.host);
    return params.device.platform === 'mobile' ? `${deviceNote}${MOBILE_PATH_PREFERENCE}` : deviceNote;
  }
  return params.legacyMobile ? buildMobileClientPromptNote() : null;
}

function singleTextContent(message: unknown): string | null {
  if (typeof message === 'string') return message;
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const [part, ...rest] = content;
  if (!part || typeof part !== 'object' || Array.isArray(part)) return null;
  const { type, text } = part as { type?: unknown; text?: unknown };
  if (type !== 'text' && type !== 'input_text' && type !== 'output_text') return null;
  if (typeof text !== 'string') return null;
  // 引用文件时队列消息是 `[text, mention…]`（agentInputQueue 的 buildMakerUserMessage）：
  // mention 只是元数据，正文仍在第一块，Claude 侧折叠回纯文本时命令仍在开头。
  // 图片 / 文件块不算 —— 它们会把正文挤出开头，那种消息照旧加说明。
  const metadataOnly = rest.every((block) => (
    block !== null && typeof block === 'object' && !Array.isArray(block)
    && (block as { type?: unknown }).type === 'mention'
  ));
  return metadataOnly ? text : null;
}

/**
 * 原生命令必须位于消息开头；环境说明不能抢占这个位置。
 * Claude 旁路 /compact、Learn 技能调用，以及当前会话命令清单里的命令与 Skill
 * （含 `disable-model-invocation: true` 的 Skill —— 模型看不到它，但用户手打 `/name` 能派发）；
 * Pi 与插件引擎的 slash 输入交由各自的命令发现处理。
 *
 * `sessionCommandNames` 由会话从引擎自己的命令清单读出，未知时（远端或不支持上报）
 * 传 undefined：那时不认任何自定义命令，保持加说明的旧行为。
 */
export function shouldPrependMobileClientPromptNote(
  message: unknown,
  agentKind: string,
  sessionCommandNames?: readonly string[],
): boolean {
  const text = singleTextContent(message);
  // Pi owns command discovery. Leave slash inputs intact so its runtime can
  // execute installed commands (or treat unknown ones as literal text). A plugin
  // engine's `/<skill>` is expanded by maker-core before the engine sees it
  // (acp/skill-invocation.ts, same opening text), and the engine reads its own commands.
  if (agentKind === 'pi') {
    const content = message && typeof message === 'object'
      ? (message as { content?: unknown }).content : null;
    const parts = Array.isArray(content) ? content : [];
    const firstText = parts.find((part) => part?.type === 'text' && typeof part.text === 'string')?.text;
    return !(text ?? firstText ?? '').trimStart().startsWith('/');
  }
  // Plugin ACP engines execute leading `/command` inputs natively; keep them at
  // the start of the prompt, while still allowing multi-segment paths (`/tmp/...`).
  if (agentKind === 'acp') {
    const content = message && typeof message === 'object'
      ? (message as { content?: unknown }).content : null;
    const parts = Array.isArray(content) ? content : [];
    const firstText = parts.find((part) => part?.type === 'text' && typeof part.text === 'string')?.text;
    return !/^\s*\/[A-Za-z][A-Za-z0-9_-]*(?::[A-Za-z][A-Za-z0-9_-]*)?(?:\s|$)/.test(text ?? firstText ?? '');
  }
  if (agentKind !== 'claude-code') return true;
  if (text === null) return true;
  // Learn's exact-path pin is expanded at the provider boundary, where the
  // command must still lead the input. Keep its aliases free of wire notes.
  if (isBuiltinHeadCommand(text)) {
    return false;
  }
  return !startsWithSessionCommand(text, sessionCommandNames);
}

/** 内置命令：无论会话命令清单说什么都不加说明（`/compact` 与 Learn 别名）。 */
function isBuiltinHeadCommand(text: string): boolean {
  return /^\/compact(?:\s|$)/.test(text)
    || /^\/(?:(?:skill|cindy):)?learn(?:\s|$)/i.test(text.trimStart());
}

/**
 * 当前会话能派发的命令名；只对 Claude 且行首是斜杠时去问会话，其余一律 undefined。
 * 读失败/超时同样是 undefined —— 调用方按「不知道」保持加说明的旧行为。
 *
 * 内置命令（`/compact`、Learn 别名）先在这里挡掉：判定不看清单，读了也白等一次
 * SDK 应答（上限 5s），而这段时间发生在进 send/steer 之前，用户会看到发送卡住。
 */
export async function readSessionCommandNamesForInput(
  session: { agentKind: string; readSessionCommandNames?(): Promise<readonly string[] | undefined> | undefined },
  message: unknown,
): Promise<readonly string[] | undefined> {
  if (session.agentKind !== 'claude-code') return undefined;
  const text = singleTextContent(message);
  // 与 `startsWithSessionCommand` 同一个 token 判据：斜杠必须在字节 0、后面跟非空白。
  // 缩进的斜杠（`  /name`）和单独的 `/` 永远命中不了清单，读了只会白等一次 SDK 应答。
  if (text === null || !/^\/\S/.test(text) || isBuiltinHeadCommand(text)) return undefined;
  try {
    return await session.readSessionCommandNames?.();
  } catch {
    return undefined;
  }
}

/**
 * 行首 `/name` 的 name 是否在本会话的命令清单里。斜杠后的整名直接与清单比较，
 * 不另加比引擎更窄的命名限制（SkillHub 允许 `123-review` 这类数字开头的名字，
 * 插件 Skill 会挂成 `cindy-plugin-demo:123-review`）；清单外的相似词（`/compactness`）、
 * 路径（`/tmp/...`）与未注册命令仍按普通消息处理。
 */
export function startsWithSessionCommand(text: string, names?: readonly string[]): boolean {
  if (!names?.length) return false;
  const match = /^\/(\S+)/.exec(text);
  return match !== null && names.includes(match[1]!);
}

/**
 * 消息形态层面的命令判定：只有正文在第一块、其余块都是 mention 元数据时才算命令轮，
 * 带图片 / 文件的消息一律不算（与派发侧 `shouldPrependMobileClientPromptNote` 同一规则）。
 * 重放侧与派发侧共用，避免一边加说明、另一边跳过。
 */
export function isSessionCommandMessage(message: unknown, names?: readonly string[]): boolean {
  const text = singleTextContent(message);
  return text !== null && startsWithSessionCommand(text, names);
}

/**
 * 在 IPC 边界给队列项盖上手机来源(返回新对象,不原地改入参)。
 *
 * **必须无条件覆盖**:`item` 来自 wire,客户端可以自己填 `fromMobileClient: true`。
 * 由被控端按可信来源判据重写(不是手机就删掉该字段),客户端自报一律不生效。
 *
 * 为什么要盖在队列项上:手机会话页的所有发送都走 input:enqueue / input:steer,而
 * drain 派发与 steer 投递都在原 invoke 的 AsyncLocalStorage 之外发生 —— 只在
 * invoke context 里读来源的话,真实使用中几乎永远读不到(review P1 实捉)。
 */
export function stampMobileClientOrigin<T extends { fromMobileClient?: boolean }>(
  item: T,
  fromMobileClient: boolean,
): T {
  if (fromMobileClient) return { ...item, fromMobileClient: true };
  const { fromMobileClient: _ignored, ...rest } = item;
  return rest as T;
}

/**
 * Main-owned input boundary captured at an IPC entry point.  The generation is
 * intentionally carried alongside the wall-clock clear token: two clears can
 * share the same millisecond timestamp, while the generation still proves that
 * a request started before the later clear.
 */
export interface MainOwnedInputBoundaryStamp {
  expectedClearBoundaryMs: number | null;
  expectedInputGeneration: number;
  /** Main-only cancellation scope; never comes from a device-link payload. */
  inputAbortSignal?: AbortSignal;
}

/**
 * Strip fields that are only valid when constructed by main.  The clear token
 * itself remains a valid controller precondition: the IPC boundary validates it
 * before `attachMainOwnedInputBoundary` replaces it with the authoritative host
 * stamp.  Keeping it when no stamp is available also preserves old test harnesses
 * and non-device-link callers.
 */
export function attachMainOwnedInputBoundary(
  sendOpts: unknown,
  stamp: MainOwnedInputBoundaryStamp | undefined,
): unknown {
  const sanitized = stripMainOnlySendOpts(sendOpts);
  if (!stamp) return sanitized;
  if (!sanitized || typeof sanitized !== 'object' || Array.isArray(sanitized)) {
    return {
      expectedClearBoundaryMs: stamp.expectedClearBoundaryMs,
      expectedInputGeneration: stamp.expectedInputGeneration,
      ...(stamp.inputAbortSignal ? { signal: stamp.inputAbortSignal } : {}),
    };
  }
  return {
    ...(sanitized as Record<string, unknown>),
    expectedClearBoundaryMs: stamp.expectedClearBoundaryMs,
    expectedInputGeneration: stamp.expectedInputGeneration,
    ...(stamp.inputAbortSignal ? { signal: stamp.inputAbortSignal } : {}),
  };
}

const MAIN_ONLY_PERSIST_FIELDS = [
  'botTaskCoordination', 'sharedTaskAuthor', 'origin', 'sourceDevice', 'sourcePlugin', 'sourceGroup',
] as const;
const MAIN_ONLY_SEND_FIELDS = [
  'fromMobileClient',
  'fromDeviceLinkClient',
  'uiLanguage',
  'classicalStyle',
  'expectedInputGeneration',
  'expectedTurnSession',
  'expectedTurnGeneration',
  'inputAbortSignal',
  'signal',
  'reconnectRecovery',
  'onUndispatchedRetry',
  'turnPermissionPolicy',
  'toolsDisabled',
  'origin',
  'sourceDevice',
  'sourcePlugin',
  'sourceGroup',
  'sourceOrigin',
  'sharedTaskAuthor',
] as const;

/**
 * 剥掉 sendOpts 里「只允许 main 写」的字段。
 *
 * `fromMobileClient` 是 coordinator 从队列项透传给 send 事务的内部字段;直连
 * `maker:send` 的 sendOpts 却来自 wire —— 不剥的话客户端自填一个就能让 agent 收到手机
 * 说明。直连路径的来源判据只能是 async context(invoke-context),不看 sendOpts。
 * `turnPermissionPolicy` 同样只能由 Main 的 IM dispatcher 创建；Renderer/device-link
 * 即使伪造相同字段形状，也不能把普通文本升级成已认证 IM 指令。
 *
 * `origin` 只能由宿主 dispatcher / coordinator 构造，wire 不能自报 scheduler
 * 来源并借此恢复历史授权。
 *
 * 消息来源字段(`sourceDevice` / `sourcePlugin` / steer 透传的 `sourceOrigin` /
 * `sharedTaskAuthor`,以及 `persistUserMessage` 里的 `origin` / `sourceDevice` /
 * `sourcePlugin` / `sharedTaskAuthor`)同样只由 main 盖章:它们决定落库标签与发给模型的
 * `[消息来源]` / `[客户端说明]`,客户端自报一律剥掉。直连路径的设备来源由 IPC 边界
 * 按 invoke context 重新盖章。
 *
 * 非对象输入原样返回(事务自己会按 `?? {}` 兜底)。
 */
export function stripMainOnlySendOpts(sendOpts: unknown): unknown {
  if (!sendOpts || typeof sendOpts !== 'object' || Array.isArray(sendOpts)) return sendOpts;
  let opts = sendOpts as Record<string, unknown>;
  const persisted = opts.persistUserMessage;
  if (
    persisted && typeof persisted === 'object' && !Array.isArray(persisted)
    && MAIN_ONLY_PERSIST_FIELDS.some((key) => key in persisted)
  ) {
    const content = { ...(persisted as Record<string, unknown>) };
    for (const key of MAIN_ONLY_PERSIST_FIELDS) delete content[key];
    opts = { ...opts, persistUserMessage: content };
  }
  if (!MAIN_ONLY_SEND_FIELDS.some((key) => key in opts)) return opts;
  const rest = { ...opts };
  for (const key of MAIN_ONLY_SEND_FIELDS) delete rest[key];
  return rest;
}

/**
 * 直连 maker:send / maker:steer 的设备来源盖章:剥掉 wire 值后,只在同账号控制端且
 * 平台已知时写入 main 读到的 `sourceDevice`(返回新对象,不改入参)。
 */
export function stampDirectSendSourceDevice(
  sendOpts: unknown,
  sourceDevice: MessageSourceDevice | undefined,
): unknown {
  const base = sendOpts && typeof sendOpts === 'object' && !Array.isArray(sendOpts)
    ? { ...(sendOpts as Record<string, unknown>) }
    : sendOpts === undefined || sendOpts === null ? {} : undefined;
  if (!base) return sendOpts;
  delete base.sourceDevice;
  if (sourceDevice) base.sourceDevice = { ...sourceDevice };
  return base;
}
