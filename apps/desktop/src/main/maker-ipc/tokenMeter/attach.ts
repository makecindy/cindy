/**
 * 把 Token 计量接到 `will-model-request` 接缝上。
 *
 * 计量对「插件处理前」与「处理后」两个请求体各跑一次特征，相减即折叠节省量。
 * 两类调用方看到的体不同，这里统一还原成真实发送文本：
 * - Claude Code / Codex：宿主自己外置，原文在主进程内存里，`outRequest` 已还原。
 * - Pi：bridge 已把超长字符串换成 `__cindy_retained__` 占位符，原文由宿主
 *   retention 托管。若不还原，一次折叠几万字符的载荷只会被算成约 35 个字符。
 */
import type { ToolResultRetention } from '../../cindy-brain/toolResultRetention.js';
import { rehydrateModelRequestPayload } from '@cindy/maker-core/tool-lifecycle';
import { tokenMeter, type TokenMeterRouteKey } from './index.js';

const RETAINED_PREFIX = '__cindy_retained__:';
const CACHE_ENTRIES = 64;
const CACHE_CHARS = 4_000_000;

/**
 * 占位符原文缓存。
 *
 * 同一回合里每个请求都带着完整历史，同一批 token 会被反复还原；按字符数封顶，
 * 避免把多轮大载荷长期留在堆上。
 */
class RetainedTextCache {
  private readonly entries = new Map<string, string>();
  private chars = 0;

  get(token: string): string | undefined {
    const hit = this.entries.get(token);
    if (hit === undefined) return undefined;
    // 续到末尾，保持最近使用。
    this.entries.delete(token);
    this.entries.set(token, hit);
    return hit;
  }

  set(token: string, text: string): void {
    const previous = this.entries.get(token);
    if (previous !== undefined) this.chars -= previous.length;
    this.entries.set(token, text);
    this.chars += text.length;
    while (this.entries.size > CACHE_ENTRIES || this.chars > CACHE_CHARS) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      const evicted = this.entries.get(oldest.value);
      this.entries.delete(oldest.value);
      if (evicted !== undefined) this.chars -= evicted.length;
    }
  }

  clear(): void {
    this.entries.clear();
    this.chars = 0;
  }
}

const retainedTextCache = new RetainedTextCache();

/** 测试用：清空占位符原文缓存。 */
export function resetRetainedTextCache(): void {
  retainedTextCache.clear();
}

function restoreRetained(
  body: Record<string, unknown>,
  retention: ToolResultRetention,
  ownerId: string | undefined,
): { body: Record<string, unknown>; unfilled: number } {
  let unfilled = 0;
  const restored = rehydrateModelRequestPayload(body, (token) => {
    const cached = retainedTextCache.get(token);
    if (cached !== undefined) return cached;
    const meta = retention.meta(token);
    if (!meta) {
      unfilled += 1;
      return undefined;
    }
    const text = retention.readFull(token, ownerId ?? meta.ownerId);
    if (text === undefined) {
      unfilled += 1;
      return undefined;
    }
    retainedTextCache.set(token, text);
    return text;
  }) as Record<string, unknown>;
  return { body: restored, unfilled };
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
  retention: ToolResultRetention;
  ownerId: string | undefined;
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
  setImmediate(() => {
    try {
      const restore = input.restorePlaceholders
        ? (body: Record<string, unknown>) => restoreRetained(body, input.retention, input.ownerId)
        : (body: Record<string, unknown>) => ({ body, unfilled: 0 });
      const orig = input.origBody ? restore(input.origBody) : { body: {}, unfilled: 0 };
      const sent = input.sentBody ? restore(input.sentBody) : orig;
      // 占位符还原不全说明我们看不到真实发送文本；这样的样本会系统性低估，宁可不记。
      if (orig.unfilled > 0 || sent.unfilled > 0) return;
      tokenMeter().recordRequest(input.sessionId, input.route, {
        origBody: orig.body,
        sentBody: sent.body,
        unchanged: input.sentBody === undefined,
        bodyOnly: input.bodyOnly,
      });
    } catch {
      // 计量是旁路：任何失败都不影响请求本身。
    }
  });
}

/** 请求体是否只带增量（Codex Responses 续接）。 */
export function isIncrementalBody(body: Record<string, unknown> | undefined): boolean {
  if (!body) return false;
  const id = body.previous_response_id;
  return typeof id === 'string' && id.length > 0;
}

export { RETAINED_PREFIX };
