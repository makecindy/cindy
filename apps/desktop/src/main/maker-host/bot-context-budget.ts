/**
 * 伙伴级默认上下文预算（伙伴设置 → 智能路由 →「上下文上限」）。
 *
 * 伙伴的对话页没有上下文圆环，用户只能在伙伴设置里给伙伴定一个默认窗口；它的所有
 * 会话（主任务 / 频道 / 私聊话题 / delegation）启动时都继承，任务级档位仍可覆盖。
 * 伙伴资料里没存值时回落到这台电脑的「默认上下文上限」
 * （`bot-context-window-default-store.ts`）——那一行管所有没单独设置的伙伴。
 * 读取口径与优先级见 `sessionContextBudgetCore.ts`。
 *
 * 值存在 Profile 的 `capabilitiesJson`（`capabilities.contextWindowBudget`）里，不是会话列、
 * 也不加 DB 列：它是伙伴资料的一部分，跟着 profile 版本走，旧宿主读到不认识的字段照常工作。
 *
 * 这条路径在每个会话启动时都会跑一次，但只在没有显式/任务级预算时才发生，且走的都是点查
 * （`bot_session_links.session_id` 有唯一索引）—— 因此不加内存缓存：缓存会让「改了伙伴设置
 * 但在同一进程内的下一次启动」读到旧值，而收益只是省一次索引点查。
 */

import { and, eq } from 'drizzle-orm';

import { normalizeContextWindowBudget } from '../../shared/sessionContextWindowBudget.js';
import { getDbClient } from '../localDb/client/current.js';
import { botProfileVersions, botProfiles, botSessionLinks } from '../localDb/schema.js';
import { readBuddyContextWindowDefault } from './bot-context-window-default-store.js';

function parseCapabilities(capabilitiesJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(capabilitiesJson) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * 该 Session 所属伙伴的默认预算；不是伙伴会话（join 无结果）返回 null。
 *
 * 两处来源，顺序固定：伙伴资料里自己的值 > 这台电脑的「默认上下文上限」。不是伙伴会话时
 * **不**套用全局默认：那是伙伴专用的一层，别的会话不该因为机器上设过它就换窗口。
 *
 * 任何异常都吞成 null：伙伴资料或数据库出问题不能连带让会话起不来 —— 预算缺席时引擎
 * 回退到模型级上限 / 目录默认，与旧行为一致。
 */
export async function readBotContextWindowBudget(sessionId: string): Promise<number | null> {
  try {
    // `bot_session_links.session_id` 唯一：一个 Session 最多属于一个伙伴。
    const [row] = await getDbClient().drizzle
      .select({ capabilitiesJson: botProfileVersions.capabilitiesJson })
      .from(botSessionLinks)
      .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
      .innerJoin(
        botProfileVersions,
        and(
          eq(botProfileVersions.botId, botProfiles.id),
          eq(botProfileVersions.version, botProfiles.currentVersion),
        ),
      )
      .where(eq(botSessionLinks.sessionId, sessionId))
      .limit(1);
    if (!row) return null;
    return normalizeContextWindowBudget(parseCapabilities(row.capabilitiesJson).contextWindowBudget)
      ?? readBuddyContextWindowDefault();
  } catch {
    return null;
  }
}
