/**
 * 把 Token 计量接到 `will-model-request` 接缝上。
 *
 * 计量对「插件处理前」与「处理后」两个请求体各跑一次特征，相减即折叠节省量。
 * 两类调用方看到的体不同，这里统一还原成真实发送文本的特征计数：
 * - Claude Code / Codex：宿主自己外置，原文在主进程内存里，`outRequest` 已还原。
 * - Pi：bridge 已把超长字符串换成 `__cindy_retained__` 占位符，原文由宿主
 *   retention 托管。若不还原，一次折叠几万字符的载荷只会被算成约 35 个字符。
 *
 * 占位符按「特征计数」缓存而不是按原文缓存：原文只读一次、算完就丢，
 * 重复请求不再碰盘，堆上也不会长期持有几 MB 的历史文本。
 * 计数与归属者绑定（Codex 第 24 轮）：插件可能把别的会话保留清单里的 token
 * 回显进本会话请求，token 本身不携带归属信息，纯 token 键的缓存命中会
 * 绕过 retention 读路径的归属校验，把 A 的特征算进 B 的配对。
 *
 * 读盘与计数都在正式走查前的预热阶段完成（warmRetainedCounts，分片让步）：
 * 正式走查只查缓存，主循环里既没有磁盘读，也没有整段保留文本的同步计数
 * （Codex 第 18 轮：两者会被占位符数量放大成请求路径阻塞）。
 */
import type { ToolResultRetention } from '../../cindy-brain/toolResultRetention.js';
import { tokenMeter, type TokenMeterRouteKey } from './index.js';
import {
  countTextAsync,
  emptyFeatureCounts,
  featureCountsOfRequestBodyAsync,
  isDataUri,
  MEDIA_BLOCK_TYPES,
  SKIP_KEYS,
  type FeatureCounts,
} from './features.js';

const RETAINED_PREFIX = '__cindy_retained__:';
const RETAINED_TOKEN_PATTERN = /^[0-9a-f]{16}$/;
// 计数每条约 10 个数字，不需要按字符封顶；只防异常堆积。
const CACHE_ENTRIES = 1024;

/** 缓存键绑定归属者：同名 token 在不同会话下绝不共享计数。 */
function retainedCacheKey(ownerId: string | undefined, token: string): string {
  return `${ownerId ?? ''}\u0000${token}`;
}

/**
 * 占位符特征计数缓存。
 *
 * 同一回合里每个请求都带着完整历史，同一批 token 会被反复计数；按条数封顶，
 * 逐出最旧的一条。计数只与内容有关，token 是逐点随机的，跨会话碰撞可忽略。
 */
const retainedCountsCache = new Map<string, FeatureCounts>();

/** 测试用：清空占位符计数缓存。 */
export function resetRetainedCountsCache(): void {
  retainedCountsCache.clear();
}

/** 块间/片间让步：把主循环让给事件队列的其他工作。 */
const baselineYield = async (): Promise<void> => {
  await new Promise<void>((resolve) => setImmediate(resolve));
};

/** 按条数封顶，逐出最旧的计数（原文从不进缓存）。 */
function evictRetainedCache(): void {
  while (retainedCountsCache.size > CACHE_ENTRIES) {
    const oldest = retainedCountsCache.keys().next();
    if (oldest.done) break;
    retainedCountsCache.delete(oldest.value);
  }
}

/**
 * 计量准入：会话挂了任一 payload 域或 companion 域的 will-model-request 插件才计量。
 * companion-only 挂载的 payload 改写会被 runtimeControl 回写到主请求（data.request），
 * 折叠真实发生——漏计会丢整轮 usage.requests[] 与校准样本（Codex round-23）。
 */
export function shouldMeterRequest(
  targets?: readonly unknown[],
  companionPayloadTargets?: readonly unknown[],
): boolean {
  return Boolean(targets?.length || companionPayloadTargets?.length);
}

/**
 * 单个占位符的预热：读原文一次，分块流入计数、块间让步；文本到此用完，只留计数。
 * 结果同时进本请求的本地表（local）与全局缓存：全局缓存逐出伤不到当前请求。
 */
async function warmRetainedCount(
  token: string,
  retention: ToolResultRetention,
  ownerId: string | undefined,
  local: Map<string, FeatureCounts>,
): Promise<void> {
  if (local.has(token)) return;
  const meta = retention.meta(token);
  if (!meta) {
    // 保留条目已剪除（selection 更替/回收）：桥接侧只还原当前请求 keptTexts 里的
    // token，这个占位符会以字面量形式发给模型——预热不读它，resolver 也不给它
    // 计数（Codex round-26）。存活判定必须先于缓存：剪除条目的旧缓存计数会被
    // 误当有效值，拿陈旧特征去配对真实用量。
    return;
  }
  const cacheKey = retainedCacheKey(ownerId, token);
  const cached = retainedCountsCache.get(cacheKey);
  if (cached) {
    // 全局缓存命中也进本请求的本地表：请求内 token 可能超过全局缓存容量，
    // 后续预热触发的逐出不能反过来饿死当前请求（Codex round-22）。
    // 命中键带归属者：跨会话回显的 token 不会命中，落到读路径按归属拒绝。
    local.set(token, cached);
    return;
  }
  const owner = ownerId ?? meta.ownerId;
  const counts = emptyFeatureCounts();
  let ok: boolean;
  if (retention.readChunkedAsync) {
    // 分块流入：retention 文件可达数百 MB，整文件物化（Buffer + 全量 UTF-16 串）
    // 峰值接近两倍文件大小；分块把峰值压到单块（Codex round-22）。
    // 中途读失败 resolve false：已计入的分块只是残片，绝不能当完整计数缓存——
    // 低计特征会拿真实用量去训练错误的路由系数（Codex round-23）。
    // data URI 排除语义与内联一致（Codex round-24）：只看首块（字符 0 起）
    // 即可判定，整个保留值为一个 data URI 时按 0 计，与 SKIP_REPLACER 对齐。
    let decided = false;
    let excluded = false;
    ok = await retention.readChunkedAsync(token, owner, async (chunk) => {
      if (!decided) {
        decided = true;
        excluded = isDataUri(chunk);
      }
      if (!excluded) await countTextAsync(counts, chunk, undefined, baselineYield);
    });
  } else {
    // 回退：fake retention 或未提供分块接口的旧实现。
    const text = retention.readFullAsync
      ? await retention.readFullAsync(token, owner)
      : retention.readFull(token, owner);
    if (text === undefined) return;
    ok = true;
    if (!isDataUri(text)) {
      await countTextAsync(counts, text, undefined, baselineYield);
    }
  }
  if (!ok) return;
  local.set(token, counts);
  retainedCountsCache.set(cacheKey, counts);
  evictRetainedCache();
}

/**
 * 正式走查前的预热：对请求体做一次只识别、不计数、无 I/O 的走查收集占位符，
 * 再逐个读原文并分片让步计数。之后 featureCountsOfRequestBodyAsync 的 resolver
 * 只查缓存，主循环里不再有磁盘读，也不会被整段保留文本的同步计数阻塞。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export async function warmRetainedCounts(
  body: Record<string, unknown>,
  retention: ToolResultRetention,
  ownerId: string | undefined,
): Promise<Map<string, FeatureCounts>> {
  const tokens = new Set<string>();
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) collect(item);
      return;
    }
    if (isRecord(value)) {
      const kind = typeof value.type === 'string' ? value.type : undefined;
      // 镜像计量走查（walkContentAsync）在容器处的排除分支：媒体块与 Gemini
      // inlineData/fileData 形态整块不计，里面的占位符永远不会被解析——预热去读
      // 它们的保留文件只是白耗数百 MB 的磁盘 I/O 与主进程 CPU（Codex 第 25 轮）。
      if (kind && MEDIA_BLOCK_TYPES.has(kind)) return;
      if (
        isRecord(value.inlineData) ||
        isRecord(value.inline_data) ||
        isRecord(value.fileData) ||
        isRecord(value.file_data)
      ) {
        return;
      }
      // SKIP_KEYS 与 unknown 序列化口径一致：这些键下的占位符同样不会被解析。
      for (const [key, item] of Object.entries(value)) {
        if (SKIP_KEYS.has(key)) continue;
        collect(item);
      }
      return;
    }
    if (typeof value === 'string' && isRetainedPlaceholder(value)) {
      tokens.add(value.slice(RETAINED_PREFIX.length));
    }
  };
  collect(body);
  const local = new Map<string, FeatureCounts>();
  for (const token of tokens) {
    await warmRetainedCount(token, retention, ownerId, local);
  }
  return local;
}

// 占位符是整串值，不是嵌在更长文本里的片段；识别规则与
// maker-core 的 tool-lifecycle（rehydrateModelRequestPayload）一致。
function isRetainedPlaceholder(value: string): boolean {
  return (
    value.length === RETAINED_PREFIX.length + 16 &&
    value.startsWith(RETAINED_PREFIX) &&
    RETAINED_TOKEN_PATTERN.test(value.slice(RETAINED_PREFIX.length))
  );
}

/**
 * 带占位符还原的特征统计。导出仅供测试：验证 unfilled 只数「识别出的占位符但还原失败」，
 * 普通字符串不算失败。
 *
 * 已声明的精度边界（Greptile 确认）：占位符一侧由还原器加回原文特征，
 * 未外置的一侧仍按 JSON.stringify 后的转义字符计数——两侧是否抵消取决于
 * 请求结构，「同一还原器」本身不保证对称；折叠误差估计已把这个不对称
 * 计入已发布的误差带，不在此处补偿。
 */
export async function measureRetained(
  body: Record<string, unknown>,
  retention: ToolResultRetention,
  ownerId: string | undefined,
  preRetainedTokens?: ReadonlySet<string>,
): Promise<{ counts: FeatureCounts; unfilled: number }> {
  const local = await warmRetainedCounts(body, retention, ownerId);
  let unfilled = 0;
  const counts = await featureCountsOfRequestBodyAsync(body, (value) => {
    if (!isRetainedPlaceholder(value)) return undefined;
    const token = value.slice(RETAINED_PREFIX.length);
    // 只认本请求预热产物（Codex round-26）：不回退全局缓存——缓存可能来自更早
    // 的请求，其内容与当前线上文本无关（条目剪除后线上是字面量，条目存活的正文
    // 也可能已被替换）。
    const resolved = local.get(token);
    if (!resolved) {
      if (!retention.meta(token)) {
        // 无 meta 且在本请求外部化清单内：桥接持久化失败也保留内存 keptTexts，
        // 派发前用内存把占位符还原回全文（cindy-bridge-source 的本地还原路径）
        // ——线上是原文不是字面量，宿主侧又读不到原文，只能 fail-closed
        // （Codex round-27：35 字符错计会毒化路由拟合）。
        if (preRetainedTokens?.has(token)) {
          unfilled += 1;
          return null;
        }
        // 条目已剪除：桥接侧不会还原，线上就是字面占位符文本 → 返回 undefined，
        // 走查按字面量计数，与线上形态一致；一个陈旧回声不再 fail-closed 整轮样本。
        return undefined;
      }
      // 条目仍存活但预热没拿到（读失败/流中断）：线上是还原后的原文，字面计数会
      // 失真 → 还原不全返回 null（区分于普通字符串的 undefined）：样本按 unfilled
      // 丢弃，35 字符的错计不会外流（round-20 语义按条目活性收窄后的存活分支）。
      unfilled += 1;
      return null;
    }
    return resolved;
  });
  return { counts, unfilled };
}

/**
 * 校准路由键按“实际发出的模型”算。
 *
 * 插件可以改写 `request.model`，而用量的分词器族跟着发送侧走：改写后的模型
 * 与原路由不是同一族，校准必须另立一池。orig 与 sent 是同一次请求的两侧，
 * 整条记录归到发送侧的键，相减才在同一池内。
 */
export function meterRouteFor(
  route: TokenMeterRouteKey,
  sentBody: Record<string, unknown> | undefined,
): TokenMeterRouteKey {
  const sentModel = sentBody?.model;
  if (typeof sentModel !== 'string' || !sentModel || sentModel === route.model) return route;
  return { ...route, model: sentModel };
}

export interface TokenMeterRecordInput {
  sessionId: string;
  route: TokenMeterRouteKey;
  /** 插件处理前的请求体（Pi 下含占位符）。 */
  origBody: Record<string, unknown> | undefined;
  /** 插件处理后的请求体；`undefined` 表示整轮未改写。 */
  sentBody: Record<string, unknown> | undefined;
  /** Pi 的 `preRetained` 是否非空：决定是否需要用宿主 retention 还原占位符。 */
  restorePlaceholders: boolean;
  /**
   * Pi 桥本请求的外部化清单（仅 token 参与判定）：清单内的占位符即使宿主侧无
   * 条目（持久化失败），线上也会被桥用内存 keptTexts 还原成全文——计量必须
   * fail-closed 而不是按字面量计（Codex round-27）。
   */
  preRetained?: readonly { token?: string }[];
  retention: ToolResultRetention;
  /** 惰性取 ownerId：旁路回调里才读环境，请求关键路径不做可能抛错的调用。 */
  readOwnerId: () => string | undefined;
  /** 请求体带有 `previous_response_id`：上游只发送增量，Token 合计不是全量。 */
  bodyOnly: boolean;
}

/**
 * 异步登记一次请求的计量。
 *
 * 放在 `setImmediate` 里，让请求先发出去：典型请求约 5 ms / 25 万字符，
 * 4 MiB 上限约 65 ms，不应占发送路径。体在该 tick 内不会被调用方改写。
 */
export function scheduleTokenMeterRecord(input: TokenMeterRecordInput): void {
  // request-too-large 等路径下请求体不可见（input.request 缺失）；
  // 零特征样本会教坏路由系数，宁可不计。
  const origBody = input.origBody;
  if (!origBody) return;
  // 本请求外部化 token 集合：只有合法 16 hex 入集，供 resolver 的活性判定
  // 区分「持久化失败的线上还原」与「已剪除的字面量回声」（Codex round-27）。
  const preRetainedTokens = new Set<string>();
  for (const item of input.preRetained ?? []) {
    if (typeof item?.token === 'string' && /^[0-9a-f]{16}$/.test(item.token)) {
      preRetainedTokens.add(item.token);
    }
  }
  // 回合代次在派发时捕获：扫描若跨过回合边界才完成，提交时按此丢弃。
  const epoch = tokenMeter().epochOf(input.sessionId);
  // 先同步占住派发序槽位：让步式扫描可能在回合边界之后才完成，
  // 迟到样本会被代次丢弃，但它的用量行已经随回合配对——不占槽会把
  // 数量错配变成整轮弃样，占槽则让迟到扫描与整回合一起干净地弃样。
  const slot = tokenMeter().reserveRequest(input.sessionId, input.route, epoch);
  if (slot === null) return;
  setImmediate(() => {
    void (async () => {
      try {
        const ownerId = input.readOwnerId();
        const measure = (
          body: Record<string, unknown>,
        ): Promise<{
          counts: FeatureCounts;
          unfilled: number;
        }> => {
          if (!input.restorePlaceholders)
            return featureCountsOfRequestBodyAsync(body).then((counts) => ({
              counts,
              unfilled: 0,
            }));
          return measureRetained(body, input.retention, ownerId, preRetainedTokens);
        };
        const orig = await measure(origBody);
        const sent = input.sentBody === undefined ? orig : await measure(input.sentBody);
        // 占位符还原不全说明我们看不到真实发送文本；这样的样本会系统性低估，宁可不记。
        if (orig.unfilled > 0 || sent.unfilled > 0) return;
        // 扫描期间回合已结束（结算换代）：这些特征属于上一回合，丢弃；
        // 槽位已随那个回合清场，recordRequest 找不到槽也会拒绝。
        if (tokenMeter().epochOf(input.sessionId) !== epoch) return;
        tokenMeter().recordRequest(
          input.sessionId,
          input.route,
          {
            origCounts: orig.counts,
            sentCounts: input.sentBody === undefined ? undefined : sent.counts,
            unchanged: input.sentBody === undefined,
            bodyOnly: input.bodyOnly,
          },
          epoch,
          slot,
        );
      } catch {
        // 计量是旁路：任何失败都不影响请求本身。
      }
    })();
  });
}

/** 请求体是否只带增量（Codex Responses 续接）。 */
export function isIncrementalBody(body: Record<string, unknown> | undefined): boolean {
  if (!body) return false;
  const id = body.previous_response_id;
  return typeof id === 'string' && id.length > 0;
}

export { RETAINED_PREFIX };
