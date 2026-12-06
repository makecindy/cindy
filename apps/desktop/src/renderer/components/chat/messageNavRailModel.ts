/**
 * messageNavRailModel
 * ---------------------------------------------------------------------------
 * MessageNavRail(左缘"提问导航条")的纯逻辑层:条目派生 / 当前提问判定 /
 * 空间与窗口规划。全部为无 DOM 依赖的纯函数,按 scrollAnchoringDetect /
 * viewportFillDetect 的既有惯例拆出,在 node 环境直接单测。
 *
 * 组件侧(MessageNavRail.tsx)只负责测量与渲染:把 DOM 几何量喂进来,拿结果画。
 */

import type { ChatMessage } from '@/hooks/useCCAgentChat';
import { isHookSchedulerOrigin, isRealAutomationOrigin } from '@/lib/messageAutomationOrigin';
import { stripChatQuoteMarkerLines } from '@/lib/chatQuotes';
import { isOwnImSender, parseOrcaCommunicationContent, resolveUserDisplayText } from './userMessageDisplayText';

export interface NavRailEntry {
  /** user 消息的 clientId,同时是 data-message-client-id 锚点值。 */
  id: string;
  /** 预览署名读取的来源字段（取自原消息）；导航投影逐字段比较，历史行换成浅拷贝时仍复用。 */
  sender: Pick<ChatMessage,
    'sourceDevice' | 'sourcePlugin' | 'automationOrigin' | 'hookSource' | 'sharedAuthorName' | 'createdAt'
  >;
  orcaSource?: 'lead' | 'worker';
  isOwn: boolean;
  /** scheduler 注入的自动化提问;导航条用更短的刻度与手动提问区分。 */
  isAutomation?: boolean;
  /**
   * 提问的预览（本人最多两行，其他来源一行）。不是原文首行:user 消息可能带 composer 引用标记行
   * (`> <!-- cindy-composer-quote -->`),直接截原文会把内部标记裸奔进
   * 预览卡(2026-07-28 验收实锤)。派生时先经 resolveUserDisplayText 取
   * 显示文本(hook / Orca 消息与气泡正文同源),再剥引用标记行,并优先取
   * 用户自己的话(引用块之外的首个非空行)。content 已由 store 归一成可见
   * 正文,不做二次 parseUserContent(提问本身是 JSON 字面量会被解空丢刻度,
   * PR #830 review)。
   */
  preview: string;
  /**
   * 纯附件且取不到任何文件名时(粘贴截图无 originalName),preview 为空、
   * 这里记附件数,组件用 i18n 文案("附件 N 件")兜底渲染预览与 aria ——
   * 纯附件提问是真实提问,必须有刻度(PR #830 review 回归修复)。
   */
  attachmentsOnly?: number;
  /**
   * 该轮最终回答的摘要(已压平空白、截断)。agent 对话里大量提问是
   * "继续 / 不对,重来"这类不含识别信息的短指令,回答摘要才是用户认出
   * "这根刻度是哪一轮"的主载体 — 它是识别的必需品,不是装饰。
   * 取本轮最后一条非空 assistant 正文:前面的开工叙述会随最终回答覆盖。
   * 回答尚未产生(流式中 / 被打断)时为 undefined,预览卡只显示提问行。
   */
  answerExcerpt?: string;
}

/**
 * 少于这个数量不出导航条。设计依据:少于 4 轮的对话通常一两屏内看完,
 * "地图"没有价值;且用提问数(而非内容高度)做门槛,流式输出把回答撑长时
 * 门槛判定不抖动,导航条不会闪现/消失。
 */
export const NAV_RAIL_MIN_ENTRIES = 4;

/**
 * 点击刻度后,目标提问顶边停在滚动容器顶下方这么多像素。
 * 轮次跳转的目的是"重读这一轮":视口应恰好框住 提问 → 回答,上一轮的
 * 尾巴一行都不该露。所以不走消息通用锚点的 scroll-mt-20(那 80px 是给
 * 搜索跳转留上文语境用的,是另一个任务),改由跳转侧手动计算滚动位置。
 */
export const NAV_RAIL_JUMP_TOP_OFFSET_PX = 12;

/**
 * "当前提问"阈值线距容器顶的偏移。必须大于 NAV_RAIL_JUMP_TOP_OFFSET_PX:
 * 跳转落定后目标自身恰好压线成为当前项,刻度加深不漂移到上一条。
 */
export const NAV_RAIL_ACTIVE_FUDGE_PX = 40;

/** 回答摘要的最大长度(预览卡 CSS 再做 3 行 clamp,这里只防超长字符串)。 */
export const NAV_RAIL_EXCERPT_MAX_CHARS = 200;

/** 本人提问的预览与刻度读屏文案使用同一长度预算。 */
export const NAV_RAIL_PROMPT_MAX_CHARS = 160;

/**
 * 空闲补页的目标提问数。导航条是"整段对话的地图",而老会话打开时只加载
 * 尾部切片 —— 尾部提问太少时地图没法用。8 = 出场门槛(4)的两倍:不止
 * "勉强出现",而是一张有导航价值的近期地图,通常一页历史就能凑齐。
 */
export const NAV_RAIL_BACKFILL_TARGET_ENTRIES = 8;

/**
 * 空闲补页的轮数预算(每轮 = 一次 onLoadMore 翻页)。超大会话的内存兜底:
 * 预算用完仍不足 8 条就到此为止,更早的地图随用户上滚自然补齐。
 * "打开会话即拥有全量地图"需要独立的提问索引查询(与消息加载解耦),
 * 涉及主进程与远程隧道路由,留作后续方向,不在本改动内。
 */
export const NAV_RAIL_BACKFILL_MAX_ROUNDS = 3;

/**
 * 是否还需要为导航条补一页历史。纯判定,由 MessageStream 在空闲期调用;
 * 翻页动作本身沿现有 onLoadMore 通道(F-SYNC-2 滚动补偿协议照走)。
 */
export function shouldBackfillForNavRail(input: {
  entryCount: number;
  hasMoreMessages: boolean;
  isLoadingMore: boolean;
  rounds: number;
}): boolean {
  if (!input.hasMoreMessages || input.isLoadingMore) return false;
  if (input.rounds >= NAV_RAIL_BACKFILL_MAX_ROUNDS) return false;
  return input.entryCount < NAV_RAIL_BACKFILL_TARGET_ENTRIES;
}

/**
 * 内容列左侧留白至少这么宽才有导航条的位置。
 * 组成:左缘留白 8px + 刻度触达区 24px + 与内容列的安全间距 12px。
 * 不够宽(窄窗口 / 嵌入式小面板)时整条隐藏,绝不压在气泡上。
 */
export const NAV_RAIL_MIN_GUTTER_PX = 44;

/** 每根刻度占用的纵向空间(2px 线 + 7px 间距)。实测验收结论:9px 紧凑但
 *  单根可辨认;14px 被否(松散难看)。调整前先实机看效果再动。
 *  窗化后恒用这个纵距,不再压缩:更小的间距刻度粘连不可点,压缩本身就是墙。 */
export const NAV_RAIL_TICK_PITCH_PX = 9;

/** 一窗最多几根刻度。超过这个数,即便视口很高也不再增加 —— 导航条是
 *  "附近的几句",不是全量索引;50 根以内才能一眼扫完并逐个点到。 */
export const NAV_RAIL_MAX_TICKS = 50;

/**
 * 刻度带可用高度低于这个值时导航条不出场(与横向留白门槛同级的纵向门槛)。
 * 极矮视口 / 输入 overlay 占满高度时,连出场门槛条数的刻度都摆不下,
 * 硬渲染会溢出压到输入区(PR #830 review)。取值 = 门槛条数 × 标准纵距。
 */
export const NAV_RAIL_MIN_AVAIL_HEIGHT_PX = NAV_RAIL_MIN_ENTRIES * NAV_RAIL_TICK_PITCH_PX;

/**
 * 从已加载的 messages 派生导航条目(每条真实提问一根刻度)。
 *
 * 过滤规则与 PrevMessageJumpChip 的 userMessageIds 同源,再加一条:
 * - isSyntheticTrigger:合成指令行渲染 null,没有可滚动的锚点;
 * - systemCardType:user 位次上的系统卡(compact / learn …),不是用户提问。
 *
 * 回答摘要只属于最近一根可见刻度。一根刻度下可以有多个 SDK turn:
 * 封轮(turnCompleted / 费用 / 用量,含空 wrap-up)提交当前候选;封轮后的
 * 未收尾进度只暂存,要等下一次封轮才提交。合成续跑 / 系统卡 user 行结束
 * 整根刻度归属;steer 插话不是边界。
 *
 * 注意输入是全量已加载 messages 而非 visibleRenderItems —— 导航条要覆盖
 * 整段已加载历史,渲染窗口外的目标由跳转侧扩窗解决(见 MessageStream 的
 * rail-jump layout effect)。更早的未加载 DB 分页(hasMoreMessages)不在
 * 条目里,随用户上滚加载后自然补齐。
 */
export function deriveNavRailEntries(messages: readonly ChatMessage[]): NavRailEntry[] {
  const entries: NavRailEntry[] = [];
  let lastOwnsAnswers = false;
  let lastExcerptSealed = false;
  let pendingAnswers: ChatMessage[] = [];
  let committedExcerpt: string | null = null;

  const excerptFromPending = (): string | null => {
    for (let i = pendingAnswers.length - 1; i >= 0; i--) {
      const excerpt = normalizeExcerpt(pendingAnswers[i].content);
      if (excerpt) return excerpt;
    }
    return null;
  };

  const commitPendingIfAny = () => {
    const excerpt = excerptFromPending();
    if (excerpt) committedExcerpt = excerpt;
    pendingAnswers = [];
  };

  const applyToLastEntry = () => {
    const last = entries[entries.length - 1];
    if (last) {
      const live = lastExcerptSealed ? null : excerptFromPending();
      const excerpt = live ?? committedExcerpt;
      if (excerpt) last.answerExcerpt = excerpt;
    }
    pendingAnswers = [];
    committedExcerpt = null;
  };

  const closeAnswerTurn = () => {
    applyToLastEntry();
    lastOwnsAnswers = false;
    lastExcerptSealed = false;
  };

  for (const m of messages) {
    if (m.role === 'user') {
      // 运行中插话(steer)不是新一轮问答:MessageStream 的轮次语义也不把
      // 它当边界,算成刻度会把进行中的回答错挂到插话名下(PR #830 review)。
      if (m.delivery === 'steer') continue;
      if (m.isSyntheticTrigger || m.systemCardType) {
        closeAnswerTurn();
        continue;
      }
      // 预览来源按序:显示文本(hook 消息取 userText / 剥 <thread_context>,
      // Orca 通信行解包 JSON,与 UserMessage 气泡正文同源,见
      // userMessageDisplayText.ts;PR #830 review)→ ChatMessage 顶层
      // images/files 字段的附件名(store 入库时已把封装解到顶层,content 即
      // 可见正文,PR #830 review)。
      const orca = parseOrcaCommunicationContent(m.content);
      const fromHookChannel = Boolean(m.hookSource) && isHookSchedulerOrigin(m.automationOrigin);
      // 群请求 / 话题插话照聊天署名写发言人：队友点名 Cindy 时同样带 groupRequest
      // （chatServer 只给主人原话加核实戳），渲染侧没有可靠的本人标记。
      const isOwn = !orca && !m.sourcePlugin && !m.sharedAuthorName
        && (!m.automationOrigin || fromHookChannel) && isOwnImSender(m.hookSource?.origin);
      let preview = promptPreviewLine(resolveUserDisplayText(m, orca), isOwn);
      const attachmentNames = [
        ...(m.images ?? []).map((image) =>
          'originalName' in image ? image.originalName : undefined,
        ),
        ...(m.files ?? []).map((file) => file.name),
      ].filter((name): name is string => Boolean(name));
      if (!preview) preview = attachmentNames.join(' · ');
      if (isOwn) preview = preview.slice(0, NAV_RAIL_PROMPT_MAX_CHARS);
      const attachmentCount = (m.images?.length ?? 0) + (m.files?.length ?? 0);
      closeAnswerTurn();
      if (preview || attachmentCount > 0) {
        entries.push({
          id: m.clientId,
          preview,
          ...(!preview && { attachmentsOnly: attachmentCount }),
          sender: m,
          orcaSource: orca?.orcaSource,
          isOwn,
          isAutomation: isRealAutomationOrigin(m.automationOrigin),
        });
        lastOwnsAnswers = true;
      }
      continue;
    }
    if (!lastOwnsAnswers) continue;
    if (m.role !== 'assistant' || m.systemCardType) continue;
    const sealed = isSealedAssistantAnswer(m);
    if (m.content.trim().length > 0) pendingAnswers.push(m);
    if (sealed) {
      commitPendingIfAny();
      lastExcerptSealed = true;
    }
  }
  applyToLastEntry();
  return entries;
}

/**
 * 与 latestMessageText.logic.isTitleTurnCompleted 同口径:
 * 显式 turnCompleted=false 是失败,不能被费用/用量兜底当成封轮。
 */
function isSealedAssistantAnswer(message: ChatMessage): boolean {
  if (message.turnCompleted === false) return false;
  if (message.turnCompleted === true) return true;
  return (
    (message.turnMoney?.amount ?? 0) > 0 ||
    (typeof message.turnCostUsd === 'number' && message.turnCostUsd > 0) ||
    message.turnUsageDetails !== undefined
  );
}

/**
 * 提问(可见正文)→ 单行预览。无条件剥引用标记行(不赌 quotesEncoded 旗标),
 * 优先取引用块之外用户自己的话;全引用消息退回引用文字本身。
 *
 * 输入按**已归一化的可见正文**处理,不再 parseUserContent:store 侧两条入库
 * 路径(发送存 text / 历史映射存 parsed.text)都已解掉附件封装,附件名在
 * ChatMessage 顶层 images/files。这里再解析一次,提问本身恰好是 JSON 字面量
 * 时(如只输入 `[1,2,3]`)会被误当成附件封装 / SDK content blocks,预览解空、
 * 真实提问丢刻度,出场门槛也被算小(PR #830 review)。
 */
export function promptPreviewLine(visibleText: string, isOwn = false): string {
  const lines = stripChatQuoteMarkerLines(visibleText).split('\n');
  const ownLines = lines.filter((line) => line.trim() && !line.trimStart().startsWith('>'));
  const own = isOwn ? ownLines.join(' ') : ownLines[0];
  const anyLine = lines.find((line) => line.trim()) ?? '';
  const preview = (own || anyLine).replace(/^\s*>\s?/, '').trim();
  return isOwn ? preview.replace(/\s+/g, ' ').slice(0, NAV_RAIL_PROMPT_MAX_CHARS) : preview;
}

/**
 * 摘要净化:剥常见 Markdown 标记 → 压平空白成单行 → 截断到上限。
 * AI 回答几乎都是 Markdown,不剥标记的话预览卡里全是 `**` / 反引号 / 标题井号
 * 这类源码噪音。只做轻量文本级剥离(粗体星号 / 行内代码 / 标题与引用前缀 /
 * 无序列表符 / 链接留文字),不追求完整 Markdown 解析 —— 预览要的是可扫读,
 * 不是保真渲染。下划线不动(文件名 / 标识符里是正文)。
 * 全空白返回空串(调用方按 falsy 丢弃)。
 */
export function normalizeExcerpt(raw: string): string {
  return raw
    .replace(/<!--[\s\S]*?-->/g, '') // HTML 注释(含 composer 引用标记)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // 链接/图片留文字
    .replace(/^#{1,6}\s+/gm, '') // 标题前缀
    .replace(/^>\s?/gm, '') // 引用前缀
    .replace(/^[-+]\s+/gm, '') // 无序列表符(星号由下一条统一剥)
    .replace(/[*`]/g, '') // 粗体/斜体星号、行内代码反引号
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAV_RAIL_EXCERPT_MAX_CHARS);
}

/** 过滤时鼠标命中的刻度按完整列表的下标吸附；等距优先更早的提问。 */
export function nearestOwnNavIndex(entries: readonly NavRailEntry[], index: number): number {
  for (let distance = 0; distance < entries.length; distance++) {
    if (entries[index - distance]?.isOwn) return index - distance;
    if (entries[index + distance]?.isOwn) return index + distance;
  }
  return -1;
}

/** 阅读位置按本人轮次归属，和未过滤时的“上一轮”语义一致。 */
export function previousOwnNavIndex(entries: readonly NavRailEntry[], index: number): number {
  for (let i = index; i >= 0; i--) {
    if (entries[i]?.isOwn) return i;
  }
  return -1;
}

/**
 * 判定"当前提问":视口顶端正在阅读的内容归属于哪条提问。
 *
 * 语义 = 最后一条"顶边已越过视口顶部阈值线"的提问(它的回答正被阅读)。
 * 全部都还在阈值线之下(视口停在对话最顶端)时,当前提问 = 第一条。
 *
 * @param topAt 取第 i 条的顶边位置(getBoundingClientRect().top)。
 *   `null` = 该消息在渲染窗口外未挂载。渲染窗口是"锚点 → 末尾"的后缀切片,
 *   未挂载必然在窗口起点之前、也就在视口上方 —— 视作"已越过阈值"。
 * @param thresholdTop 视口顶部阈值线(容器 top + fudge)。fudge 要盖过
 *   scroll-mt-20 的 80px 锚点偏移,跳转落定后目标自身恰好压线变为当前项。
 */
export function pickActiveNavId(
  ids: ReadonlyArray<string>,
  thresholdTop: number,
  topAt: (index: number) => number | null,
): string | null {
  if (ids.length === 0) return null;
  const idx = lastIndexAtOrBelow(ids.length, thresholdTop, topAt, true);
  return idx >= 0 ? ids[idx] : ids[0];
}

/**
 * 二分查找"最后一个顶边不超过 limit 的条目下标"(找不到返回 -1)。
 *
 * 前提:tops 随文档序单调不减,未挂载(null)视作 -∞ 且只出现在前缀
 * (渲染窗口是"锚点 → 末尾"的后缀切片)。每次 topAt 是一次
 * querySelector + getBoundingClientRect 强制布局读,且判定在 rAF 里逐帧
 * 跑 —— 线性反向扫描在"滚动到长会话历史顶部"场景下每帧要测几百个锚点,
 * 二分降到 O(log n)(PR #830 review)。
 */
function lastIndexAtOrBelow(
  count: number,
  limit: number,
  topAt: (index: number) => number | null,
  inclusive: boolean,
): number {
  let lo = 0;
  let hi = count - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const top = topAt(mid) ?? Number.NEGATIVE_INFINITY;
    if (inclusive ? top <= limit : top < limit) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/** 范围判定的底部容差:轮次顶边至少要探进视口底这么多像素才算可见。 */
export const NAV_RAIL_RANGE_BOTTOM_EDGE_PX = 8;

export interface NavRailVisibleRange {
  /** 视口内首个可见轮次的条目下标(含)。 */
  startIndex: number;
  /** 视口内最后一个可见轮次的条目下标(含)。 */
  endIndex: number;
}

/**
 * 判定"当前视口正显示着哪些轮次"(整段高亮用,与单一"当前项"互补:
 * 当前项 = 阅读锚点,加长;可见范围 = 屏上内容的归属轮次,提亮)。
 *
 * 轮次 i 的内容区间 = [top_i, top_{i+1});最后一轮延伸到无穷。与
 * [viewTop, viewBottom) 相交即可见。tops 随文档序单调递增;`null`(渲染
 * 窗口外未挂载)视作 -∞ —— 其轮次内容必在视口上方。
 *
 * 边界语义:调用方传入的应是**有效视口**,即已经扣除容差的边界 ——
 * 顶部与"当前项"共用 NAV_RAIL_ACTIVE_FUDGE_PX(视口顶部的几十像素往往
 * 是上一轮的收尾空白:消息间距 + 跳转落点偏移,一行内容都没露,严格几何
 * 相交会把上一轮误点亮,2026-07-28 实拍验收抓到的缺陷);底部扣
 * NAV_RAIL_RANGE_BOTTOM_EDGE_PX 防 1 像素露头就点亮。顶部与当前项共线的
 * 推论:当前项恒等于亮带首项,加长与提亮两个信号永不打架。
 *
 * 视口整体在第一条提问之前(还没有任何轮次开始)时返回 null。
 */
export function pickVisibleNavRange(
  ids: ReadonlyArray<string>,
  viewTop: number,
  viewBottom: number,
  topAt: (index: number) => number | null,
): NavRailVisibleRange | null {
  const n = ids.length;
  if (n === 0) return null;
  // 末端:最后一个"轮次起点已进入视口底之上"的条目。
  const endIndex = lastIndexAtOrBelow(n, viewBottom, topAt, false);
  if (endIndex < 0) return null;
  // 起端:最后一个"顶边仍在视口顶之上(含压线)"的条目 —— 它以及它之后
  // 到 endIndex 的轮次都有内容落在视口里;不存在时视口从第一条开始。
  const startIndex = Math.min(endIndex, Math.max(0, lastIndexAtOrBelow(n, viewTop, topAt, true)));
  return { startIndex, endIndex };
}

export interface NavRailWindowPlan {
  /** 窗内第一根刻度在 entries 里的下标。 */
  startIndex: number;
  /** 窗内实际渲染的刻度数:占位刻度出现时比 capacity 少一根。 */
  slotCount: number;
  /** 一屏放几格(含"更早还有 N 条"占位)。 */
  capacity: number;
  /** 实际采用的纵距(px/根)。窗化后恒为标准值,不再压缩。 */
  pitchPx: number;
  /** 窗外更早的条目数;≤0 时不存在。>0 时组件渲染"更早还有 N 条"占位刻度。 */
  hiddenBefore: number;
}

/**
 * 纵向空间规划:恒定标准纵距的可滑动窗口。
 *
 * 刻度是导航入口,不是密度图 —— 5px 纵距、2px 高的线既扫不清也点不准,
 * 压缩本身就是墙。所以可用高度只决定"一窗放几根"(上限 NAV_RAIL_MAX_TICKS),
 * 放不下的靠窗口滑动;纵距恒为标准值,不缩、也不撑开(撑开是另一种松散难看)。
 * 窗口在滞回区内不搬动,避免点击/滚动时整条带抖动;
 * 拖动扫描期间用 frozenStart 冻结窗口,由边缘推进逐格平移。
 */
export function planNavRailWindow(input: {
  entryCount: number;
  availableHeightPx: number;
  /** 当前阅读位置的条目下标;null 表示还没测出来。 */
  activeIndex: number | null;
  /** 上一帧的窗口起点(滞回用);null 表示没有历史,重新居中。 */
  anchorStart?: number | null;
  /** 拖动扫描期间的冻结起点:不滞回、不跟随阅读位置。 */
  frozenStart?: number | null;
}): NavRailWindowPlan {
  const capacity = Math.min(
    NAV_RAIL_MAX_TICKS,
    Math.max(
      NAV_RAIL_MIN_ENTRIES,
      Math.floor(Math.max(0, input.availableHeightPx) / NAV_RAIL_TICK_PITCH_PX),
    ),
  );
  // 纵距恒为标准值:条数上限与铺满都交给纵距以外的机制,外观和短会话一致。
  const pitchPx = NAV_RAIL_TICK_PITCH_PX;
  const entryCount = input.entryCount;
  if (entryCount <= capacity) {
    return { startIndex: 0, slotCount: Math.max(0, entryCount), capacity, pitchPx, hiddenBefore: 0 };
  }
  const active =
    input.activeIndex === null
      ? null
      : Math.min(Math.max(0, Math.round(input.activeIndex)), entryCount - 1);
  // 占位刻度吃掉的格子必须和实际刻度数、边缘推进目标共用同一口径:
  // 起点一旦 >0 就多一个占位、少一根刻度。少算这一格会让末窗丢掉最新一条
  // (没有刻度可点、也没有当前位置),边缘推进还会指向没渲染的条目。
  const place = (guess: number): NavRailWindowPlan => {
    let start = Math.max(0, Math.round(guess));
    // 两轮足够收敛:占位出现会让窗口上界再收一格,而起点最多因此回退一格。
    for (let pass = 0; pass < 2; pass += 1) {
      const ticks = capacity - (start > 0 ? 1 : 0);
      const maxStart = Math.max(0, entryCount - ticks);
      // 冻结/拖动期间不追阅读位置:窗口由边缘推进显式平移。
      if (input.frozenStart == null && active !== null && active > start + ticks - 1) {
        start = active - ticks + 1;
      }
      start = Math.min(Math.max(0, start), maxStart);
    }
    const slotCount = Math.max(1, capacity - (start > 0 ? 1 : 0));
    return { startIndex: start, slotCount, capacity, pitchPx, hiddenBefore: start };
  };
  if (input.frozenStart != null) return place(input.frozenStart);
  // 位置未知:贴尾部 —— 刚打开会话先看到最新一轮,和聊天区一致。
  if (active === null) return place(entryCount);
  const margin = Math.max(1, Math.min(8, Math.floor(capacity / 8)));
  // 居中要按占位调整后的刻度数算:起点一旦 >0 就多一个"⋯"、少一根刻度,
  // 按 capacity 居中会让最后那格退到窗外 —— 容量 4 时阅读位置会顶到带尾,
  // 下一条提问没有可点的刻度。
  const half = Math.floor((capacity - 1) / 2);
  if (input.anchorStart != null) {
    const raw = Math.max(0, Math.round(input.anchorStart));
    const anchor = Math.min(raw, Math.max(0, entryCount - (capacity - (raw > 0 ? 1 : 0))));
    const ticks = capacity - (anchor > 0 ? 1 : 0);
    if (active >= anchor + margin && active <= anchor + ticks - 1 - margin) return place(anchor);
  }
  return place(active - half);
}

/**
 * 边缘推进一格:窗口平移 start + dir,并给出这一格该跳到的条目下标。
 *
 * 占位格的口径必须和 planNavRailWindow 同源:首次从 0 向下推进时会多出一个
 * "⋯",刻度数随之少一根 —— 目标要按平移后的窗口算,不能用平移前的刻度数,
 * 否则会指向一条没渲染的条目。
 */
export function stepNavRailWindow(input: {
  start: number;
  dir: number;
  entryCount: number;
  capacity: number;
}): { start: number; targetIndex: number } | null {
  const dir = input.dir < 0 ? -1 : 1;
  const ticksAt = (start: number) => Math.max(1, input.capacity - (start > 0 ? 1 : 0));
  const maxStart = Math.max(
    0,
    input.entryCount - (input.entryCount > input.capacity ? ticksAt(1) : ticksAt(0)),
  );
  const next = Math.min(Math.max(0, input.start + dir), maxStart);
  if (next === input.start) return null;
  const targetIndex = Math.min(
    Math.max(0, input.entryCount - 1),
    dir > 0 ? next + ticksAt(next) - 1 : next,
  );
  return { start: next, targetIndex };
}

/** 刻度带上下缘这么宽的区间内按住,就持续推进窗口。 */
export const NAV_RAIL_SCRUB_EDGE_PX = 12;
/** 指针横向离开刻度带这么多像素后,视为已经不想再扫。 */
export const NAV_RAIL_SCRUB_ESCAPE_PX = 24;

/**
 * 拖动扫描时指针落在哪个推进方向。
 *
 * 推进会把正在拖的那根刻度移出窗口、连带卸掉 pointer capture:指针随后
 * 横向离开刻度带时,再没有事件把方向改回 0,扫描会一路跑到会话尾部。
 * 所以横向超界一律返回 0(Codex review)。
 */
export function pickScrubEdgeDirection(input: {
  clientX: number;
  clientY: number;
  railLeft: number;
  railRight: number;
  bandTop: number;
  bandBottom: number;
  startIndex: number;
  slotCount: number;
  entryCount: number;
}): -1 | 0 | 1 {
  if (
    input.clientX < input.railLeft - NAV_RAIL_SCRUB_ESCAPE_PX ||
    input.clientX > input.railRight + NAV_RAIL_SCRUB_ESCAPE_PX
  ) {
    return 0;
  }
  if (input.clientY <= input.bandTop + NAV_RAIL_SCRUB_EDGE_PX) {
    return input.startIndex > 0 ? -1 : 0;
  }
  if (input.clientY >= input.bandBottom - NAV_RAIL_SCRUB_EDGE_PX) {
    return input.startIndex + input.slotCount < input.entryCount ? 1 : 0;
  }
  return 0;
}

/**
 * 计算刻度线宽度。悬浮或 scrub 时，以目标为中心向两侧逐级收缩 1～3 根；
 * 当前阅读位置仍保留自己的加长反馈，避免交互态覆盖阅读态。
 */
export function planNavRailTickWidth(input: {
  distance: number | null;
  isActive: boolean;
  inView: boolean;
  isAutomation?: boolean;
}): string {
  // 所有状态共享同一条 26px 轨道；hover/scrub 的渐进伸缩由渲染层
  // 的 scaleX 负责，避免普通态出现不一致的横条长度。
  void input;
  return 'w-[26px]';
}

export function planNavRailTickProgress(distance: number | null): number {
  if (distance === null) return 0;
  if (distance === 0) return 1;
  if (distance === 1) return 0.7;
  if (distance === 2) return 0.4;
  if (distance === 3) return 0.2;
  return 0;
}

/**
 * 导航条是否有横向空间:内容列(maxWidth 截断后)左侧的实际留白够不够。
 * 内容列由 mx-auto 居中,留白 = (容器宽 - 内容实际宽) / 2。
 */
export function hasNavRailRoom(containerWidthPx: number, contentMaxWidthPx: number): boolean {
  if (containerWidthPx <= 0) return false;
  const contentWidth = Math.min(containerWidthPx, contentMaxWidthPx);
  return (containerWidthPx - contentWidth) / 2 >= NAV_RAIL_MIN_GUTTER_PX;
}
