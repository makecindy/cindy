import { describe, expect, it } from 'vitest';

import {
  type AgentIslandCompactBadgeCounts,
  AGENT_ISLAND_CARRIER_COMPACT_INSET,
  AGENT_ISLAND_COMPACT_HARDWARE_ACTIVE_EXTRA_WIDTH,
  AGENT_ISLAND_COMPACT_HARDWARE_BADGE_RESERVED_INSET,
  AGENT_ISLAND_COMPACT_HARDWARE_HIDDEN_PULL_DISTANCE,
  AGENT_ISLAND_COMPACT_HARDWARE_IDLE_EXTRA_WIDTH,
  AGENT_ISLAND_COMPACT_IDLE_WIDTH,
  AGENT_ISLAND_MAX_RESIZABLE_WIDTH,
  getAgentIslandCompactBadgeSegments,
  getAgentIslandCompactBadgeWidth,
  getAgentIslandDefaultContentWidth,
  getAgentIslandQuotaChipWidth,
  getAgentIslandQuotaTextWidth,
  snapAgentIslandCompactHardwareContentWidth,
} from '../agentIsland';

const NATIVE_COMPACT_BADGE_WIDTH: Array<{
  label: string;
  pillSnapshot: AgentIslandCompactBadgeCounts;
  layoutWidth: number;
  renderedWidth: number;
}> = [
  { label: '单会话', pillSnapshot: { attentionCount: 0, runningSessionCount: 0, sessionCount: 1 }, layoutWidth: 22, renderedWidth: 22 },
  { label: '12 个任务', pillSnapshot: { attentionCount: 0, runningSessionCount: 0, sessionCount: 12 }, layoutWidth: 22, renderedWidth: 22 },
  { label: '1·2', pillSnapshot: { attentionCount: 1, runningSessionCount: 2, sessionCount: 3 }, layoutWidth: 30, renderedWidth: 30 },
  { label: '9·9', pillSnapshot: { attentionCount: 9, runningSessionCount: 9, sessionCount: 18 }, layoutWidth: 30, renderedWidth: 30 },
  { label: '1·12', pillSnapshot: { attentionCount: 1, runningSessionCount: 12, sessionCount: 13 }, layoutWidth: 37, renderedWidth: 33 },
  { label: '11·12', pillSnapshot: { attentionCount: 11, runningSessionCount: 12, sessionCount: 23 }, layoutWidth: 44, renderedWidth: 39 },
  { label: '10·100', pillSnapshot: { attentionCount: 10, runningSessionCount: 100, sessionCount: 110 }, layoutWidth: 51, renderedWidth: 45 },
  { label: '99·99', pillSnapshot: { attentionCount: 99, runningSessionCount: 99, sessionCount: 198 }, layoutWidth: 44, renderedWidth: 39 },
  { label: '123·456', pillSnapshot: { attentionCount: 123, runningSessionCount: 456, sessionCount: 579 }, layoutWidth: 58, renderedWidth: 51 },
];

const NOTCH_WIDTHS = [180, 200, 210, 215];

function sideWidth(contentWidth: number, notchWidth: number): number {
  return Math.max(32, (contentWidth - notchWidth) / 2);
}

function trailingInset(side: number): number {
  return Math.max(7, (Math.min(side, 40) - 22) / 2);
}

describe('getAgentIslandCompactBadgeSegments', () => {
  it('只有运行中时显示一个数;有需要关注的任务时变成「关注 · 运行中」', () => {
    const segments = (attentionCount: number, runningSessionCount: number, sessionCount: number) =>
      getAgentIslandCompactBadgeSegments({ attentionCount, runningSessionCount, sessionCount });
    expect(segments(0, 10, 10)).toEqual(['10']);
    expect(segments(2, 8, 10)).toEqual(['2', '·', '8']);
    expect(segments(3, 0, 3)).toEqual(['3']);
    expect(segments(0, 0, 2)).toEqual(['2']);
  });
});

describe('getAgentIslandCompactBadgeWidth', () => {
  it('与 Swift PillBadge.intrinsicWidth 逐值一致(两侧公式必须同步)', () => {
    for (const { label, pillSnapshot, layoutWidth } of NATIVE_COMPACT_BADGE_WIDTH) {
      expect(getAgentIslandCompactBadgeWidth(pillSnapshot), `${label} 与 Swift 侧不一致`)
        .toBe(layoutWidth);
    }
  });

  it('标称宽度覆盖 SwiftUI 实绘宽度(否则徽标仍会被裁)', () => {
    for (const { label, pillSnapshot, renderedWidth } of NATIVE_COMPACT_BADGE_WIDTH) {
      const nominal = getAgentIslandCompactBadgeWidth(pillSnapshot);
      expect(nominal, `${label} 标称 ${nominal} < 实绘 ${renderedWidth}`)
        .toBeGreaterThanOrEqual(renderedWidth);
    }
  });

  it('单个计数在 22pt 最小宽度内不变宽,超出后同样按位数增长', () => {
    expect(getAgentIslandCompactBadgeWidth({ attentionCount: 0, runningSessionCount: 0, sessionCount: 1 })).toBe(22);
    expect(getAgentIslandCompactBadgeWidth({ attentionCount: 0, runningSessionCount: 0, sessionCount: 12 })).toBe(22);
    expect(getAgentIslandCompactBadgeWidth({ attentionCount: 0, runningSessionCount: 0, sessionCount: 1234 }))
      .toBeGreaterThan(22);
    const oneDigit = getAgentIslandCompactBadgeWidth({ attentionCount: 1, runningSessionCount: 2, sessionCount: 3 });
    const twoDigits = getAgentIslandCompactBadgeWidth({ attentionCount: 11, runningSessionCount: 12, sessionCount: 23 });
    expect(twoDigits).toBeGreaterThan(oneDigit);
  });

  it('sessionCount 为 0 时按 1 处理,不产出小于最小宽度的值', () => {
    expect(getAgentIslandCompactBadgeWidth({ attentionCount: 0, runningSessionCount: 0, sessionCount: 0 })).toBe(22);
  });
});

describe('getAgentIslandDefaultContentWidth: 刻痕机为计数徽标预留宽度', () => {
  it('预留后的侧宽足够容纳 native 徽标(扣掉 trailing inset 仍装得下)', () => {
    for (const notchWidth of NOTCH_WIDTHS) {
      for (const { label, pillSnapshot, layoutWidth } of NATIVE_COMPACT_BADGE_WIDTH) {
        const contentWidth = getAgentIslandDefaultContentWidth({
          expanded: false,
          hasSession: true,
          screenMetrics: { hasNotch: true, notchWidth },
          pillSnapshot,
        });
        const side = sideWidth(contentWidth, notchWidth);
        const available = side - trailingInset(side);
        expect(
          available,
          `notch ${notchWidth} ${label}: 可用 ${available} < 徽标 ${layoutWidth}`,
        ).toBeGreaterThanOrEqual(layoutWidth);
      }
    }
  });

  it('无会话与单会话时宽度与旧实现完全一致', () => {
    for (const notchWidth of NOTCH_WIDTHS) {
      const legacyActive = Math.max(
        AGENT_ISLAND_COMPACT_IDLE_WIDTH,
        notchWidth + AGENT_ISLAND_COMPACT_HARDWARE_ACTIVE_EXTRA_WIDTH,
      );
      const legacyIdle = Math.max(
        AGENT_ISLAND_COMPACT_IDLE_WIDTH,
        notchWidth + AGENT_ISLAND_COMPACT_HARDWARE_IDLE_EXTRA_WIDTH,
      );
      expect(getAgentIslandDefaultContentWidth({
        expanded: false,
        hasSession: true,
        screenMetrics: { hasNotch: true, notchWidth },
        pillSnapshot: { attentionCount: 0, runningSessionCount: 0, sessionCount: 1 },
      })).toBe(legacyActive);
      expect(getAgentIslandDefaultContentWidth({
        expanded: false,
        hasSession: false,
        screenMetrics: { hasNotch: true, notchWidth },
        pillSnapshot: { attentionCount: 11, runningSessionCount: 12, sessionCount: 23 },
      })).toBe(legacyIdle);
    }
  });

  it('不传 pillSnapshot 时退回旧行为,不会意外加宽', () => {
    for (const notchWidth of NOTCH_WIDTHS) {
      expect(getAgentIslandDefaultContentWidth({
        expanded: false,
        hasSession: true,
        screenMetrics: { hasNotch: true, notchWidth },
      })).toBe(Math.max(
        AGENT_ISLAND_COMPACT_IDLE_WIDTH,
        notchWidth + AGENT_ISLAND_COMPACT_HARDWARE_ACTIVE_EXTRA_WIDTH,
      ));
    }
  });

  it('预留量等于 (徽标宽 + inset 上界) * 2', () => {
    const notchWidth = 200;
    const pillSnapshot = { attentionCount: 11, runningSessionCount: 12, sessionCount: 23 };
    const badgeWidth = getAgentIslandCompactBadgeWidth(pillSnapshot);
    expect(getAgentIslandDefaultContentWidth({
      expanded: false,
      hasSession: true,
      screenMetrics: { hasNotch: true, notchWidth },
      pillSnapshot,
    })).toBe(
      notchWidth + (badgeWidth + AGENT_ISLAND_COMPACT_HARDWARE_BADGE_RESERVED_INSET) * 2,
    );
  });

  it('非刻痕机与 expanded 形态不受影响', () => {
    const pillSnapshot = { attentionCount: 11, runningSessionCount: 12, sessionCount: 23 };
    const simulated = getAgentIslandDefaultContentWidth({
      expanded: false,
      hasSession: true,
      displayWidth: 1512,
      screenMetrics: { hasNotch: false, notchWidth: 210 },
      pillSnapshot,
    });
    expect(simulated).toBe(getAgentIslandDefaultContentWidth({
      expanded: false,
      hasSession: true,
      displayWidth: 1512,
      screenMetrics: { hasNotch: false, notchWidth: 210 },
    }));
    expect(getAgentIslandDefaultContentWidth({
      expanded: true,
      hasSession: true,
      screenMetrics: { hasNotch: true, notchWidth: 200 },
      pillSnapshot,
    })).toBe(getAgentIslandDefaultContentWidth({
      expanded: true,
      hasSession: true,
      screenMetrics: { hasNotch: true, notchWidth: 200 },
    }));
  });
});

function nativeCompactContentWidth(input: {
  tsContentWidth: number;
  notchWidth: number;
  nativeBadgeWidth: number;
}): number {
  const carrierWidth = Math.round(input.tsContentWidth + AGENT_ISLAND_CARRIER_COMPACT_INSET * 2);
  const availableWidth = Math.max(1, carrierWidth - AGENT_ISLAND_CARRIER_COMPACT_INSET * 2);
  const maxWidth = Math.min(AGENT_ISLAND_MAX_RESIZABLE_WIDTH, availableWidth);
  const minWidth = Math.min(Math.max(1, input.notchWidth), maxWidth);
  const clampedWidth = Math.min(maxWidth, Math.max(minWidth, input.tsContentWidth));
  const hiddenWidth = Math.min(maxWidth, Math.max(1, input.notchWidth));
  const nativeDefault = Math.max(
    AGENT_ISLAND_COMPACT_IDLE_WIDTH,
    input.notchWidth + Math.max(
      AGENT_ISLAND_COMPACT_HARDWARE_ACTIVE_EXTRA_WIDTH,
      (input.nativeBadgeWidth + AGENT_ISLAND_COMPACT_HARDWARE_BADGE_RESERVED_INSET) * 2,
    ),
  );
  const basicWidth = Math.min(maxWidth, Math.max(hiddenWidth, nativeDefault));
  const gap = basicWidth - hiddenWidth;
  if (gap <= 8) return hiddenWidth;
  const hiddenThreshold = basicWidth - Math.min(
    AGENT_ISLAND_COMPACT_HARDWARE_HIDDEN_PULL_DISTANCE,
    Math.max(24, gap * 0.5),
  );
  if (input.tsContentWidth <= hiddenThreshold) return hiddenWidth;
  if (input.tsContentWidth <= basicWidth) return basicWidth;
  return clampedWidth;
}

describe('TS carrier 宽度 → native 宽度链路', () => {
  it('native 拿到的宽度足以完整绘制徽标(carrier 不再 clamp 掉预留)', () => {
    for (const notchWidth of NOTCH_WIDTHS) {
      for (const { label, pillSnapshot, layoutWidth } of NATIVE_COMPACT_BADGE_WIDTH) {
        const tsContentWidth = getAgentIslandDefaultContentWidth({
          expanded: false,
          hasSession: true,
          screenMetrics: { hasNotch: true, notchWidth },
          pillSnapshot,
        });
        const resolved = nativeCompactContentWidth({
          tsContentWidth,
          notchWidth,
          nativeBadgeWidth: layoutWidth,
        });
        const side = sideWidth(resolved, notchWidth);
        const available = side - trailingInset(side);
        expect(
          available,
          `notch ${notchWidth} ${label}: native 解析出 ${resolved},可用 ${available} < 徽标 ${layoutWidth}`,
        ).toBeGreaterThanOrEqual(layoutWidth);
      }
    }
  });

  it('回归:旧的 TS 宽度(notch + 64)会让 native 预留被 clamp 掉', () => {
    const notchWidth = 200;
    const nativeBadgeWidth = 44;
    const legacyTsWidth = notchWidth + AGENT_ISLAND_COMPACT_HARDWARE_ACTIVE_EXTRA_WIDTH;
    const resolved = nativeCompactContentWidth({
      tsContentWidth: legacyTsWidth,
      notchWidth,
      nativeBadgeWidth,
    });
    const side = sideWidth(resolved, notchWidth);
    expect(side - trailingInset(side)).toBeLessThan(nativeBadgeWidth);
  });
});

describe('snapAgentIslandCompactHardwareContentWidth', () => {
  it('吸附点跟随预留后的默认宽度', () => {
    const notchWidth = 200;
    const pillSnapshot = { attentionCount: 11, runningSessionCount: 12, sessionCount: 23 };
    const screenMetrics = { hasNotch: true, notchWidth };
    const basicWidth = getAgentIslandDefaultContentWidth({
      expanded: false,
      hasSession: true,
      screenMetrics,
      pillSnapshot,
    });
    expect(snapAgentIslandCompactHardwareContentWidth({
      desiredWidth: notchWidth + AGENT_ISLAND_COMPACT_HARDWARE_ACTIVE_EXTRA_WIDTH,
      clampedWidth: notchWidth + AGENT_ISLAND_COMPACT_HARDWARE_ACTIVE_EXTRA_WIDTH,
      maxWidth: 920,
      hasSession: true,
      screenMetrics,
      pillSnapshot,
    })).toBe(basicWidth);
  });

  it('用户拖到很窄时仍吸附回隐藏宽度(拖窄是显式意图)', () => {
    const notchWidth = 200;
    expect(snapAgentIslandCompactHardwareContentWidth({
      desiredWidth: notchWidth,
      clampedWidth: notchWidth,
      maxWidth: 920,
      hasSession: true,
      screenMetrics: { hasNotch: true, notchWidth },
      pillSnapshot: { attentionCount: 11, runningSessionCount: 12, sessionCount: 23 },
    })).toBe(notchWidth);
  });

  it('计数变多不会把此前停在 basic 的持久化宽度判成 hidden(灵动岛不塌缩)', () => {
    const notchWidth = 200;
    const persistedBasicWidth = notchWidth + AGENT_ISLAND_COMPACT_HARDWARE_ACTIVE_EXTRA_WIDTH;
    const screenMetrics = { hasNotch: true, notchWidth };
    for (const pillSnapshot of [
      { attentionCount: 10, runningSessionCount: 100, sessionCount: 110 },
      { attentionCount: 11, runningSessionCount: 12, sessionCount: 23 },
      { attentionCount: 123, runningSessionCount: 456, sessionCount: 579 },
    ]) {
      const widened = getAgentIslandDefaultContentWidth({
        expanded: false,
        hasSession: true,
        screenMetrics,
        pillSnapshot,
      });
      const resolved = snapAgentIslandCompactHardwareContentWidth({
        desiredWidth: persistedBasicWidth,
        clampedWidth: persistedBasicWidth,
        maxWidth: 920,
        hasSession: true,
        screenMetrics,
        pillSnapshot,
      });
      expect(resolved, `${pillSnapshot.attentionCount}·${pillSnapshot.runningSessionCount} 塌缩到了 ${resolved}`)
        .not.toBe(notchWidth);
      expect(resolved).toBe(widened);
    }
  });

  it('hidden 阈值与旧实现一致:略窄于旧 basic 仍吸附到 basic,更窄才隐藏', () => {
    const notchWidth = 200;
    const screenMetrics = { hasNotch: true, notchWidth };
    const pillSnapshot = { attentionCount: 11, runningSessionCount: 12, sessionCount: 23 };
    const widened = getAgentIslandDefaultContentWidth({
      expanded: false,
      hasSession: true,
      screenMetrics,
      pillSnapshot,
    });
    expect(snapAgentIslandCompactHardwareContentWidth({
      desiredWidth: 240,
      clampedWidth: 240,
      maxWidth: 920,
      hasSession: true,
      screenMetrics,
      pillSnapshot,
    })).toBe(widened);
    expect(snapAgentIslandCompactHardwareContentWidth({
      desiredWidth: 230,
      clampedWidth: 230,
      maxWidth: 920,
      hasSession: true,
      screenMetrics,
      pillSnapshot,
    })).toBe(notchWidth);
  });

  it('持久化的是与徽标无关的 basic 宽度时,计数升降都能正确跟随', () => {
    const notchWidth = 200;
    const screenMetrics = { hasNotch: true, notchWidth };
    const persisted = notchWidth + AGENT_ISLAND_COMPACT_HARDWARE_ACTIVE_EXTRA_WIDTH;
    const resolveFor = (pillSnapshot: AgentIslandCompactBadgeCounts) =>
      snapAgentIslandCompactHardwareContentWidth({
        desiredWidth: persisted,
        clampedWidth: persisted,
        maxWidth: 920,
        hasSession: true,
        screenMetrics,
        pillSnapshot,
      });

    const wide = resolveFor({ attentionCount: 11, runningSessionCount: 12, sessionCount: 23 });
    const narrow = resolveFor({ attentionCount: 0, runningSessionCount: 0, sessionCount: 1 });
    expect(wide).toBeGreaterThan(persisted);
    expect(narrow).toBe(persisted);
    expect(narrow).toBeLessThan(wide);
  });

  it('介于旧 basic 与新 basic 之间的自由宽度不被吞掉', () => {
    const notchWidth = 200;
    const screenMetrics = { hasNotch: true, notchWidth };
    const baseBasic = notchWidth + AGENT_ISLAND_COMPACT_HARDWARE_ACTIVE_EXTRA_WIDTH;
    for (const pillSnapshot of [
      { attentionCount: 11, runningSessionCount: 12, sessionCount: 23 },
      { attentionCount: 123, runningSessionCount: 456, sessionCount: 579 },
    ]) {
      const widened = getAgentIslandDefaultContentWidth({
        expanded: false,
        hasSession: true,
        screenMetrics,
        pillSnapshot,
      });
      for (const freeWidth of [baseBasic + 16, widened - 4]) {
        expect(
          snapAgentIslandCompactHardwareContentWidth({
            desiredWidth: freeWidth,
            clampedWidth: freeWidth,
            maxWidth: 920,
            hasSession: true,
            screenMetrics,
            pillSnapshot,
          }),
          `自由宽度 ${freeWidth} 被吸附掉了`,
        ).toBe(freeWidth);
      }
      expect(snapAgentIslandCompactHardwareContentWidth({
        desiredWidth: baseBasic,
        clampedWidth: baseBasic,
        maxWidth: 920,
        hasSession: true,
        screenMetrics,
        pillSnapshot,
      })).toBe(widened);
    }
  });

  it('不传 pillSnapshot 时吸附行为与旧实现完全一致', () => {
    const notchWidth = 200;
    const screenMetrics = { hasNotch: true, notchWidth };
    const legacyBasic = notchWidth + AGENT_ISLAND_COMPACT_HARDWARE_ACTIVE_EXTRA_WIDTH;
    for (const [desiredWidth, expected] of [
      [legacyBasic, legacyBasic],
      [240, legacyBasic],
      [230, notchWidth],
      [notchWidth, notchWidth],
    ] as Array<[number, number]>) {
      expect(snapAgentIslandCompactHardwareContentWidth({
        desiredWidth,
        clampedWidth: desiredWidth,
        maxWidth: 920,
        hasSession: true,
        screenMetrics,
      })).toBe(expected);
    }
  });
});

describe('getAgentIslandQuotaChipWidth', () => {
  it('标称宽度覆盖 SwiftUI 实绘宽度,含中日文标签', () => {
    const rendered: Array<[string, number]> = [
      ['0%', 26], ['100%', 38], ['$12.30', 51], ['¥1,234.56', 69], ['credits', 57], ['额度', 33], ['クレジット', 61],
    ];
    for (const [text, width] of rendered) {
      expect(getAgentIslandQuotaChipWidth(text), text).toBeGreaterThanOrEqual(width);
    }
  });

  it('只显示最低百分比时同样覆盖实绘,且两位数放得进刘海屏默认宽度的一侧(32pt 减最小 inset 7)', () => {
    for (const [text, width] of [['9%', 13], ['72%', 19], ['100%', 25]] as const) {
      expect(getAgentIslandQuotaTextWidth(text), text).toBeGreaterThanOrEqual(width);
    }
    expect(getAgentIslandQuotaTextWidth('72%')).toBeLessThanOrEqual(32 - 7);
  });
});
