/**
 * 测试价值
 * - 生产入口与可观察结果：`@cindy/maker-shared/botTimeline` 的 `collectBotGroupTimelineMarks`、
 *   `formatBotTimelineDate` 与 `formatBotTimelineInlineTime` 被桌面端与手机端群聊共用，决定居中日期分隔、
 *   低频稀疏日行内日期折叠、未读线防叠放、话题跨日以及 Hermes 无 `Intl.RelativeTimeFormat` 时的降级输出。
 * - Bug／规则依据：解决手机端 5 分钟时间组频繁切断消息、低频群「一天一两条消息」逐条插日期线、多日入群通知
 *   堆叠日期线、`NEW` 与日期线上下叠放，以及 Hermes 无 `Intl.RelativeTimeFormat` 报错问题。
 * - 现有覆盖缺口：原有单测仅覆盖简单自然日首条分隔与桌面 V8 默认格式，未覆盖稀疏日折叠、系统通知过滤、
 *   `unreadBoundaryId` 防叠放、话题首日抑制与 Hermes 降级路径。
 * - 最小失败输入：连续 5 天每天 1 条消息；多日纯系统通知；同日 3 条消息且首条带 `NEW`；缺失 `Intl.RelativeTimeFormat`。
 * - tier：unit（纯函数，无 IO/DOM）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  BOT_TIMELINE_DATE_DIVIDER_MIN_MESSAGES,
  collectBotGroupTimelineMarks,
  collectBotTimelineDateDividers,
  formatBotTimelineDate,
  formatBotTimelineInlineTime,
} from '../botTimeline';

describe('botTimeline group marks and formatting', () => {
  const originalRelativeTimeFormat = Intl.RelativeTimeFormat;

  afterEach(() => {
    Object.defineProperty(Intl, 'RelativeTimeFormat', {
      value: originalRelativeTimeFormat,
      configurable: true,
      writable: true,
    });
  });

  it('emits only one date divider per active local day regardless of 5-minute gaps', () => {
    const day1 = new Date(2026, 11, 3, 9, 25, 0).getTime();
    const day2 = new Date(2026, 11, 4, 8, 10, 0).getTime();
    const dividers = collectBotTimelineDateDividers([
      { clientId: 'm1', createdAt: day1 },
      { clientId: 'm2', createdAt: day1 + 8 * 60_000 },
      { clientId: 'm3', createdAt: day1 + 20 * 60_000 },
      { clientId: 'm4', createdAt: day2 },
    ]);
    expect([...dividers.keys()]).toEqual(['m1', 'm4']);

    const marks = collectBotGroupTimelineMarks([
      { clientId: 'm1', createdAt: day1 },
      { clientId: 'm2', createdAt: day1 + 8 * 60_000 },
      { clientId: 'm3', createdAt: day1 + 20 * 60_000 },
      { clientId: 'm4', createdAt: day1 + 5 * 3_600_000 },
    ]);
    expect(BOT_TIMELINE_DATE_DIVIDER_MIN_MESSAGES).toBe(3);
    expect(marks.get('m1')).toEqual({ dateDivider: day1, inlineDate: false });
    expect(marks.has('m2')).toBe(false);
    expect(marks.has('m3')).toBe(false);
    expect(marks.has('m4')).toBe(false);
  });

  it('folds dates inline with zero centered dividers when a quiet group has 1–2 messages per day', () => {
    const d1 = new Date(2026, 10, 28, 14, 20, 0).getTime();
    const d2 = new Date(2026, 10, 29, 10, 5, 0).getTime();
    const d3 = new Date(2026, 10, 30, 9, 15, 0).getTime();
    const d4 = new Date(2026, 11, 1, 18, 30, 0).getTime();
    const d5 = new Date(2026, 11, 2, 11, 0, 0).getTime();
    const marks = collectBotGroupTimelineMarks([
      { clientId: 'day1-only', createdAt: d1 },
      { clientId: 'day2-first', createdAt: d2 },
      { clientId: 'day2-second', createdAt: d2 + 12 * 60_000 },
      { clientId: 'day3-only', createdAt: d3 },
      { clientId: 'day4-only', createdAt: d4 },
      { clientId: 'day5-only', createdAt: d5 },
    ]);

    const centeredDividers = [...marks.values()].filter((mark) => mark.dateDivider !== null);
    expect(centeredDividers).toHaveLength(0);
    expect(marks.get('day1-only')).toEqual({ dateDivider: null, inlineDate: true });
    expect(marks.get('day2-first')).toEqual({ dateDivider: null, inlineDate: true });
    expect(marks.has('day2-second')).toBe(false);
    expect(marks.get('day3-only')).toEqual({ dateDivider: null, inlineDate: true });
    expect(marks.get('day4-only')).toEqual({ dateDivider: null, inlineDate: true });
    expect(marks.get('day5-only')).toEqual({ dateDivider: null, inlineDate: true });
  });

  it('ignores non-conversational system notices and avoids stacking a date divider above the NEW unread divider', () => {
    const d1 = new Date(2026, 11, 1, 10, 0, 0).getTime();
    const d2 = new Date(2026, 11, 2, 10, 0, 0).getTime();
    const d3 = new Date(2026, 11, 3, 9, 25, 0).getTime();
    const marks = collectBotGroupTimelineMarks(
      [
        { clientId: 'join-1', createdAt: d1, conversational: false },
        { clientId: 'join-2', createdAt: d2, conversational: false },
        { clientId: 'join-3', createdAt: d3 - 60_000, conversational: false },
        { clientId: 'u1', createdAt: d3, conversational: true },
        { clientId: 'u2', createdAt: d3 + 8 * 60_000, conversational: true },
        { clientId: 'u3', createdAt: d3 + 20 * 60_000, conversational: true },
      ],
      { unreadBoundaryId: 'u1' },
    );

    expect(marks.has('join-1')).toBe(false);
    expect(marks.has('join-2')).toBe(false);
    expect(marks.has('join-3')).toBe(false);
    // Because NEW lands on u1, fold Today inline on u1 instead of stacking Today + NEW.
    expect(marks.get('u1')).toEqual({ dateDivider: null, inlineDate: true });
    expect(marks.has('u2')).toBe(false);
    expect(marks.has('u3')).toBe(false);
  });

  it('suppresses same-day inline dates for thread replies while marking cross-day thread replies', () => {
    const rootAt = new Date(2026, 11, 2, 15, 0, 0).getTime();
    const nextDay = new Date(2026, 11, 3, 9, 15, 0).getTime();
    const marks = collectBotGroupTimelineMarks(
      [
        { clientId: 'r1', createdAt: rootAt + 10 * 60_000 },
        { clientId: 'r2', createdAt: rootAt + 30 * 60_000 },
        { clientId: 'r3', createdAt: nextDay },
        { clientId: 'r4', createdAt: nextDay + 5 * 60_000 },
      ],
      { allowDateDividers: false, initialDayTimestamp: rootAt },
    );

    expect(marks.has('r1')).toBe(false);
    expect(marks.has('r2')).toBe(false);
    expect(marks.get('r3')).toEqual({ dateDivider: null, inlineDate: true });
    expect(marks.has('r4')).toBe(false);
  });

  it('keeps a brand-new group with only 1–2 messages from today free of redundant Today labels', () => {
    const today = new Date(2026, 11, 3, 11, 24, 0).getTime();
    const marks = collectBotGroupTimelineMarks(
      [
        { clientId: 'm1', createdAt: today },
        { clientId: 'm2', createdAt: today + 60_000 },
      ],
      { now: today + 120_000 },
    );
    expect(marks.size).toBe(0);

    // A single-message group from an earlier day still shows its inline date.
    const past = new Date(2026, 10, 28, 14, 20, 0).getTime();
    const pastMarks = collectBotGroupTimelineMarks(
      [{ clientId: 'p1', createdAt: past }],
      { now: today },
    );
    expect(pastMarks.get('p1')).toEqual({ dateDivider: null, inlineDate: true });
  });

  it('formats dates and inline date+clock safely when Intl.RelativeTimeFormat is absent (Hermes)', () => {
    const today = new Date(2026, 11, 3, 9, 25, 0).getTime();
    const yesterday = new Date(2026, 11, 2, 18, 0, 0).getTime();
    const earlier = new Date(2026, 10, 28, 12, 0, 0).getTime();
    const prevYear = new Date(2025, 11, 10, 14, 20, 0).getTime();

    Object.defineProperty(Intl, 'RelativeTimeFormat', {
      value: undefined,
      configurable: true,
      writable: true,
    });

    expect(formatBotTimelineDate(today, 'en', today + 60_000, { today: 'Today', yesterday: 'Yesterday' })).toBe('Today');
    expect(formatBotTimelineDate(yesterday, 'zh-CN', today, { today: '今天', yesterday: '昨天' })).toBe('昨天');
    expect(formatBotTimelineInlineTime(today, 'zh-CN', today + 60_000, { today: '今天', yesterday: '昨天' })).toBe('今天 09:25');
    expect(formatBotTimelineInlineTime(yesterday, 'zh-CN', today, { today: '今天', yesterday: '昨天' })).toBe('昨天 18:00');
    expect(formatBotTimelineInlineTime(earlier, 'en', today)).toContain('28');
    expect(formatBotTimelineInlineTime(prevYear, 'en', today)).toContain('2025');
    // Without explicit labels or Intl.RelativeTimeFormat, falls back to Intl.DateTimeFormat without throwing.
    expect(formatBotTimelineDate(today, 'en', today + 60_000)).toContain('3');
    expect(formatBotTimelineInlineTime(yesterday, 'en', today)).toContain('2');
  });
});
