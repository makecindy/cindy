import { describe, expect, it, vi } from "vitest";

vi.mock("expo-localization", () => ({
  getLocales: () => [{ languageTag: "zh-CN" }],
}));

import {
  createResendDeadline,
  formatResendCountdown,
  LOGIN_ACCOUNT_LIST,
  LOGIN_CONTROL,
  LOGIN_DELETION_BUBBLE,
  LOGIN_ERROR_TEXT,
  LOGIN_METHOD_ROW,
  LOGIN_PAD_LANDSCAPE_STAGE,
  LOGIN_PAD_PORTRAIT_STAGE,
  LOGIN_STAGE_LONG,
  LOGIN_STAGE_SHORT,
  LOGIN_SSO_ORG_HISTORY,
  PAD_LANDSCAPE_MIN_SCALE,
  RESEND_COUNTDOWN_SECONDS,
  resendCountdownRemaining,
  resolveDeletionBubbleFrame,
  resolveDeletionBubbleLinkHitSlop,
  resolveLoginAccountListLayout,
  resolveLoginStage,
  resolveLoginSurface,
  resolveLoginSurfaceMode,
  type LoginStageBox,
} from "@/auth/loginSkinLayout";
import { loginMessages } from "@/auth/loginMessages";
import { loginSizes } from "@/theme/tokens";

function expectBox(actual: LoginStageBox, expected: LoginStageBox) {
  expect(actual.x).toBeCloseTo(expected.x, 6);
  expect(actual.y).toBeCloseTo(expected.y, 6);
  expect(actual.w).toBeCloseTo(expected.w, 6);
  expect(actual.h).toBeCloseTo(expected.h, 6);
}

describe("loginSkin 750 stage 布局引擎", () => {
  it("多身份使用独立滚动视口：两项内不滚动，超过两项无报错时露出第三项顶部，报错时避让错误槽", () => {
    const idleViewportHeight =
      LOGIN_ERROR_TEXT.y +
      LOGIN_ERROR_TEXT.height -
      LOGIN_ACCOUNT_LIST.bottomInset -
      LOGIN_METHOD_ROW.firstRowTopSsoOrg;
    const errorViewportHeight =
      LOGIN_ERROR_TEXT.y - LOGIN_METHOD_ROW.firstRowTopSsoOrg;

    for (const count of [0, 1, 2]) {
      const compact = resolveLoginAccountListLayout(count);
      expect(compact.viewportHeight).toBe(idleViewportHeight);
      expect(compact.contentHeight).toBe(idleViewportHeight);
      expect(compact.maxScrollOffset).toBe(0);
    }

    for (const count of [4, 5]) {
      const layout = resolveLoginAccountListLayout(count);
      expect(LOGIN_ACCOUNT_LIST.viewportTop).toBe(
        LOGIN_METHOD_ROW.firstRowTopSsoOrg,
      );
      expect(layout.rowTops.slice(0, 2)).toEqual([0, LOGIN_METHOD_ROW.rowStep]);
      expect(layout.viewportHeight).toBe(idleViewportHeight);
      expect(layout.viewportHeight).toBeGreaterThan(layout.rowTops[2]!);
      expect(layout.contentHeight).toBe(
        LOGIN_METHOD_ROW.height + (count - 1) * LOGIN_METHOD_ROW.rowStep,
      );
      expect(layout.maxScrollOffset).toBeGreaterThan(0);
      expect(layout.lastRowTopAtMaxScroll + LOGIN_METHOD_ROW.height).toBe(
        layout.viewportHeight,
      );

      const withError = resolveLoginAccountListLayout(count, true);
      expect(withError.viewportHeight).toBe(errorViewportHeight);
      expect(withError.lastRowTopAtMaxScroll + LOGIN_METHOD_ROW.height).toBe(
        errorViewportHeight,
      );
    }
  });

  it('keeps the full login flow inside medium landscape windows', () => {
    for (const [width, height] of [[800, 600], [900, 680], [760, 480]]) {
      const surface = resolveLoginSurface(width!, height!);
      expect(surface.mode).toBe('compact-wide');
      const left = surface.offsetX + surface.loginX * surface.scale;
      const top = surface.offsetY + surface.loginY * surface.scale;
      const scale = surface.scale * surface.loginGroupScale;
      expect(left).toBeGreaterThanOrEqual(width! / 2);
      expect(left + 680 * scale).toBeLessThanOrEqual(width!);
      expect(top).toBeGreaterThanOrEqual(100);
      expect(top + 622 * scale).toBeLessThanOrEqual(height!);
    }
  });
  it("scale 与 designHeight clamp:vw/750 缩放,dh clamp [600,1800]", () => {
    const layout = resolveLoginStage(390, 844);
    expect(layout.scale).toBeCloseTo(390 / 750, 10);
    expect(layout.designHeight).toBeCloseTo(844 / (390 / 750), 6);
    expect(resolveLoginStage(750, 500).designHeight).toBe(600);
    expect(resolveLoginStage(750, 2000).designHeight).toBe(1800);
  });

  it.each([
    ["phone 短屏", 375, 667],
    ["phone 长屏", 375, 812],
    ["pad 竖屏", 744, 1133],
    ["pad 横屏", 1180, 820],
  ])("%s 下 SSO 候选层都随输入框锚定并收在面板内", (_label, width, height) => {
    const surface = resolveLoginSurface(width, height);
    const groupScale = surface.scale * surface.loginGroupScale;
    const inputBottom = (LOGIN_CONTROL.inputY + LOGIN_CONTROL.height) * groupScale;
    const historyTop = LOGIN_SSO_ORG_HISTORY.y * groupScale;
    const historyBottom =
      (LOGIN_SSO_ORG_HISTORY.y + LOGIN_SSO_ORG_HISTORY.maxHeight) * groupScale;

    expect(historyTop - inputBottom).toBeCloseTo(8 * groupScale, 6);
    expect(historyBottom).toBeLessThanOrEqual(loginSizes.panelHeight * groupScale);
  });

  it("短屏档 1334:品牌簇 + 功能区落位逐字段等于登录改版新稿 figma 705:915 实测值(loginY 622)", () => {
    const layout = resolveLoginStage(375, 667);
    expect(layout.designHeight).toBe(1334);
    expectBox(layout.cindy, { x: 75, y: 60, w: 599, h: 720 });
    expectBox(layout.slogan, { x: 462.55, y: 408.37, w: 254.01, h: 72.8 });
    expectBox(layout.word, { x: 208, y: 487, w: 335, h: 115 });
    expect(layout.loginY).toBe(622);
  });

  it("长屏档 1624:新稿 figma 705:799 品牌簇 + 功能区落位逐字段命中(hero y=106,loginY 827)", () => {
    const layout = resolveLoginStage(375, 812);
    expect(layout.designHeight).toBe(1624);
    expectBox(layout.cindy, { x: 0, y: 106, w: 750, h: 902 });
    expectBox(layout.slogan, { x: 444.9, y: 568, w: 269.66, h: 77.29 });
    expectBox(layout.word, { x: 182, y: 669.17, w: 387, h: 132.18 });
    expect(layout.loginY).toBe(827);
  });

  it("两档间 lerp:designHeight=1479 中点全字段线性插值(含 loginY)", () => {
    const layout = resolveLoginStage(750, 1479);
    expectBox(layout.cindy, { x: 37.5, y: 83, w: 674.5, h: 811 });
    expectBox(layout.slogan, { x: 453.725, y: 488.185, w: 261.835, h: 75.045 });
    expectBox(layout.word, { x: 195, y: 578.085, w: 361, h: 123.59 });
    expect(layout.loginY).toBeCloseTo(724.5, 6);
  });

  it("两档外超长:designHeight clamp 1800 → t=1 长屏几何原样", () => {
    const layout = resolveLoginStage(750, 2400);
    expect(layout.designHeight).toBe(1800);
    expectBox(layout.cindy, LOGIN_STAGE_LONG.cindy);
    expectBox(layout.slogan, LOGIN_STAGE_LONG.slogan);
    expectBox(layout.word, LOGIN_STAGE_LONG.word);
    expect(layout.loginY).toBe(LOGIN_STAGE_LONG.loginY);
  });

  it("两档外短屏:功能区优先 v 压缩视觉区,loginY=min(SHORT.loginY, max(0,dh-640))——紧凑底距锚底 + 钳到短屏档落位", () => {
    const layout = resolveLoginStage(750, 1000);
    expect(layout.loginY).toBe(360);
    expectBox(layout.cindy, {
      x: 211.51226158038146,
      y: 32.697547683923706,
      w: 326.43051771117164,
      h: 392.3705722070845,
    });
    const floor = resolveLoginStage(750, 600);
    expect(floor.loginY).toBe(0);
    expectBox(floor.cindy, { x: 300, y: 15, w: 149.75, h: 180 });
    expect(LOGIN_STAGE_SHORT.cindy).toEqual({ x: 75, y: 60, w: 599, h: 720 });
  });

  it("品牌簇不重叠不变式:字标框底不压面板顶、slogan 不压字标(两档)", () => {
    expect(LOGIN_STAGE_SHORT.word.y + LOGIN_STAGE_SHORT.word.h).toBeLessThan(
      LOGIN_STAGE_SHORT.loginY,
    );
    expect(LOGIN_STAGE_LONG.word.y + LOGIN_STAGE_LONG.word.h).toBeLessThan(
      LOGIN_STAGE_LONG.loginY,
    );
    expect(
      LOGIN_STAGE_SHORT.slogan.y + LOGIN_STAGE_SHORT.slogan.h,
    ).toBeLessThan(LOGIN_STAGE_SHORT.word.y);
    expect(LOGIN_STAGE_LONG.slogan.y + LOGIN_STAGE_LONG.slogan.h).toBeLessThan(
      LOGIN_STAGE_LONG.word.y,
    );
    expect(
      LOGIN_STAGE_LONG.word.y -
        (LOGIN_STAGE_LONG.slogan.y + LOGIN_STAGE_LONG.slogan.h),
    ).toBeCloseTo(23.88, 2);
  });

  it("间距上界不变式:字标底↔面板顶 = 新稿标注间距(短屏 20 / 长屏 25.65),防只改一半", () => {
    expect(
      LOGIN_STAGE_SHORT.loginY -
        (LOGIN_STAGE_SHORT.word.y + LOGIN_STAGE_SHORT.word.h),
    ).toBe(20);
    expect(
      LOGIN_STAGE_LONG.loginY -
        (LOGIN_STAGE_LONG.word.y + LOGIN_STAGE_LONG.word.h),
    ).toBeCloseTo(25.65, 2);
  });

  it("锚常量连续性不变式:dh=1334 上下不跳变(短屏以下公式 ↔ SHORT.loginY 同源)", () => {
    const at1334 = resolveLoginStage(750, 1334).loginY;
    const justBelow = resolveLoginStage(750, 1333.9).loginY;
    expect(at1334).toBe(LOGIN_STAGE_SHORT.loginY);
    expect(justBelow).toBeCloseTo(LOGIN_STAGE_SHORT.loginY, 0);
  });

  it("间距不变式(短屏以下分支):dh∈[850,1334) 采样点上面板顶不得压到字标底", () => {
    const wordBottomUncompressed =
      LOGIN_STAGE_SHORT.word.y + LOGIN_STAGE_SHORT.word.h;
    for (const dh of [850, 900, 1000, 1100, 1200, 1262, 1300, 1333.9]) {
      const layout = resolveLoginStage(750, dh);
      const v = Math.max(0.25, (dh - 600) / 734);
      expect(layout.word.y + layout.word.h).toBeCloseTo(
        wordBottomUncompressed * v,
        6,
      );
      expect(layout.loginY).toBeGreaterThanOrEqual(
        layout.word.y + layout.word.h,
      );
    }
  });

  it("避脸不变式(2026-07-27 方案 B):短屏立绘上移 27 且可见发顶仍在 Status Bar 下沿之下", () => {
    expect(LOGIN_STAGE_SHORT.cindy.y).toBe(60);
    const heroScale = LOGIN_STAGE_SHORT.cindy.h / 902;
    const visibleHairTop = LOGIN_STAGE_SHORT.cindy.y + 86 * heroScale;
    expect(visibleHairTop).toBeCloseTo(128.65, 2);
    expect(visibleHairTop).toBeGreaterThan(115.67);
    expect(LOGIN_STAGE_LONG.cindy.y).toBe(106);
  });
});

describe("loginSkin 60s 重发倒计时纯函数(Step 3a 契约)", () => {
  it("60s 起点:deadline=now+60000,首帧显示 60", () => {
    expect(RESEND_COUNTDOWN_SECONDS).toBe(60);
    const now = 1_000_000;
    const deadline = createResendDeadline(now);
    expect(deadline).toBe(now + 60_000);
    expect(resendCountdownRemaining(deadline, now)).toBe(60);
    expect(resendCountdownRemaining(deadline, now + 42_000)).toBe(18);
    expect(resendCountdownRemaining(deadline, now + 59_999)).toBe(1);
    expect(resendCountdownRemaining(deadline, now + 60_000)).toBe(0);
  });

  it("显示数学边界:59999/1000/1/0ms 与超时(ceil 向上,非负 clamp)", () => {
    const deadline = 100_000;
    expect(resendCountdownRemaining(deadline, deadline - 59_999)).toBe(60);
    expect(resendCountdownRemaining(deadline, deadline - 1_000)).toBe(1);
    expect(resendCountdownRemaining(deadline, deadline - 1)).toBe(1);
    expect(resendCountdownRemaining(deadline, deadline)).toBe(0);
    expect(resendCountdownRemaining(deadline, deadline + 5_000)).toBe(0);
  });

  it("重置/保持语义:新 deadline 恢复满值,旧 deadline 不受 now 回拨影响非递减假设", () => {
    const now = 50_000;
    const first = createResendDeadline(now);
    const second = createResendDeadline(now + 30_000);
    expect(resendCountdownRemaining(first, now + 30_000)).toBe(30);
    expect(resendCountdownRemaining(second, now + 30_000)).toBe(60);
    expect(resendCountdownRemaining(first, now + 59_500)).toBe(1);
  });

  it("模板渲染:{n} 占位替换,5 语 catalog resendCountdown 均带 {n}", () => {
    expect(formatResendCountdown("{n} 秒后可重新发送", 60)).toBe(
      "60 秒后可重新发送",
    );
    expect(formatResendCountdown("Resend available in {n}s", 7)).toBe(
      "Resend available in 7s",
    );
    for (const locale of ["zh-CN", "zh-TW", "en", "ja", "ko", "es", "fr", "de", "pt-PT", "pt-BR"] as const) {
      const template = loginMessages[locale].resendCountdown;
      expect(template, locale).toContain("{n}");
      expect(formatResendCountdown(template, 60), locale).toContain("60");
      expect(formatResendCountdown(template, 60), locale).not.toContain("{n}");
    }
  });
});

describe("loginSkin §3.6 平板/横竖屏 surface 构图(PR4b Step 5b.3;adaptation §3.6 + demo resolveMobileStage/ipadPortrait/ipadLandscape 仲裁)", () => {
  it.each([
    [667, 375],
    [812, 375],
    [852, 393],
    [932, 430],
    [1100, 600],
    [375, 667],
    [393, 852],
  ])("%i×%i 启动立绘按实际视口居中，字标与加载圈不越出屏幕", (width, height) => {
    const surface = resolveLoginSurface(width, height);
    const { scale, splashOffset, cindy, word, spinner } = surface;
    if (surface.mode === 'compact-wide') {
      expect(surface.offsetY + cindy.y * scale).toBeGreaterThanOrEqual(0);
      expect(surface.offsetY + (cindy.y + cindy.h) * scale).toBeLessThanOrEqual(height);
      expect(surface.offsetY + (spinner.y + spinner.size) * scale).toBeLessThanOrEqual(height);
      return;
    }
    expect(surface.mode).toBe("phone");
    const heroTop = (cindy.y + splashOffset) * scale;
    const heroBottom = heroTop + cindy.h * scale;
    expect(Math.abs((heroTop + heroBottom) / 2 - height / 2)).toBeLessThanOrEqual(
      scale / 2,
    );
    expect(heroTop).toBeGreaterThanOrEqual(0);
    expect(heroBottom).toBeLessThanOrEqual(height);
    expect((word.y + splashOffset) * scale).toBeGreaterThanOrEqual(0);
    expect((word.y + word.h + splashOffset) * scale).toBeLessThanOrEqual(height);
    expect(spinner.y * scale).toBeGreaterThanOrEqual(0);
    expect((spinner.y + spinner.size) * scale).toBeLessThanOrEqual(height);
    expect(Math.abs(spinner.y - (word.y + word.h + splashOffset + 44))).toBeLessThanOrEqual(0.5);
  });

  it.each([
    [375, 667, 247, 893],
    [393, 852, 256, 1101],
    [430, 932, 256, 1101],
    [320, 768, 343, 1188],
    [320, 1000, 343, 1188],
    [600, 600, 270, 465],
    [744, 1133, 158, 804],
    [820, 1180, 158, 804],
  ])("%i×%i 竖屏保留修复前的启动落位", (width, height, splashOffset, spinnerY) => {
    const surface = resolveLoginSurface(width, height);
    expect(surface.splashOffset).toBe(splashOffset);
    expect(surface.spinner.y).toBe(spinnerY);
  });

  it("断点三分支:landscape∧w≥1000∧h≥690→pad-landscape;portrait∧w≥700→pad-portrait;其余→phone", () => {
    expect(resolveLoginSurfaceMode(1180, 820)).toBe("pad-landscape");
    expect(resolveLoginSurfaceMode(744, 1133)).toBe("pad-portrait");
    expect(resolveLoginSurfaceMode(393, 852)).toBe("phone");
    expect(resolveLoginSurfaceMode(852, 393)).toBe("compact-wide");
    expect(resolveLoginSurfaceMode(1100, 600)).toBe("compact-wide");
    expect(resolveLoginSurfaceMode(320, 768)).toBe("phone");
    expect(resolveLoginSurfaceMode(1000, 690)).toBe("pad-landscape");
    expect(resolveLoginSurfaceMode(700, 1000)).toBe("pad-portrait");
    expect(resolveLoginSurfaceMode(999, 690)).toBe("compact-wide");
    expect(resolveLoginSurfaceMode(699, 1000)).toBe("phone");
  });

  it("竖屏 scale = min(w/744, h/1133) 等比居中;loginGroupScale=0.794117;splashOffset=158", () => {
    const s = resolveLoginSurface(744, 1133);
    expect(s.mode).toBe("pad-portrait");
    expect(s.scale).toBeCloseTo(1, 10);
    expect(s.offsetX).toBeCloseTo(0, 6);
    expect(s.offsetY).toBeCloseTo(0, 6);
    expect(s.loginGroupScale).toBeCloseTo(0.794117, 6);
    expect(s.splashOffset).toBe(158);
    expect(s.loginY + 622 * s.loginGroupScale).toBeCloseTo(1114.94, 2);
    expect(s.phone).toBeNull();
    const tall = resolveLoginSurface(744, 1000);
    expect(tall.scale).toBeCloseTo(Math.min(744 / 744, 1000 / 1133), 10);
    expect(tall.offsetY).toBeCloseTo((1000 - 1133 * tall.scale) / 2, 6);
  });

  it("横屏 scale = max(0.85, min(w/1180, h/820))——仅下限 0.85、无 1.30 上限(权威链收口项)", () => {
    const base = resolveLoginSurface(1180, 820);
    expect(base.mode).toBe("pad-landscape");
    expect(base.scale).toBeCloseTo(1, 10);
    expect(base.loginGroupScale).toBeCloseTo(0.655357, 6);
    expect(base.splashOffset).toBe(0);
    expect(base.loginY + 622 * base.loginGroupScale).toBeLessThan(820);
    expect(base.phone).toBeNull();
    const floor = resolveLoginSurface(1100, 690);
    expect(floor.mode).toBe("pad-landscape");
    expect(floor.scale).toBe(PAD_LANDSCAPE_MIN_SCALE);
    expect(floor.scale).toBeCloseTo(0.85, 10);
    const over = resolveLoginSurface(1534, 1066);
    expect(over.scale).toBeCloseTo(1.3, 10);
    const far = resolveLoginSurface(1770, 1230);
    expect(far.scale).toBeCloseTo(1.5, 10);
  });

  it("pad 同源性不变式:两档「字标底↔面板顶」间距钉值(竖 14.84 / 横 33.88),换稿只改一半即红", () => {
    const portrait = LOGIN_PAD_PORTRAIT_STAGE;
    expect(portrait.loginY - (portrait.word.y + portrait.word.h)).toBeCloseTo(
      14.84,
      2,
    );

    const landscape = LOGIN_PAD_LANDSCAPE_STAGE;
    expect(
      landscape.loginY - (landscape.word.y + landscape.word.h),
    ).toBeCloseTo(33.88, 2);

    expect(portrait.loginY).toBeGreaterThan(portrait.word.y + portrait.word.h);
    expect(landscape.loginY).toBeGreaterThan(
      landscape.word.y + landscape.word.h,
    );
  });

  it("横屏居中偏移:offsetX/Y = (viewport - stage*scale)/2(画布居中锚)", () => {
    const s = resolveLoginSurface(1300, 900);
    expect(s.scale).toBeCloseTo(Math.min(1300 / 1180, 900 / 820), 10);
    expect(s.offsetX).toBeCloseTo((1300 - 1180 * s.scale) / 2, 6);
    expect(s.offsetY).toBeCloseTo((900 - 820 * s.scale) / 2, 6);
  });

  it("phone fallback:手机横屏/窄窗落 phone 构图,loginGroupScale=1,复用 resolveLoginStage(非 pad)", () => {
    const s = resolveLoginSurface(393, 852);
    expect(s.mode).toBe("phone");
    expect(s.loginGroupScale).toBe(1);
    expect(s.phone).toBeDefined();
    expect(s.scale).toBeCloseTo(393 / 750, 10);
    const horiz = resolveLoginSurface(852, 393);
    expect(horiz.mode).toBe("compact-wide");
    expect(horiz.scale * horiz.loginGroupScale * LOGIN_CONTROL.height).toBeGreaterThanOrEqual(44);
    expect(horiz.phone).toBeNull();
  });
});

describe("loginSkin 注销提示气泡浮层布局(figma 678:1075;**stage 设计单位** × surface.scale)", () => {
  it("常量契约:内部几何为设计单位,各端落位参数命中 figma 实读值", () => {
    expect(LOGIN_DELETION_BUBBLE.radius).toBe(22);
    expect(LOGIN_DELETION_BUBBLE.padding).toBe(20);
    expect(LOGIN_DELETION_BUBBLE.borderWidth).toBe(1);
    expect(LOGIN_DELETION_BUBBLE.font).toBe(20);
    expect(LOGIN_DELETION_BUBBLE.lineHeight).toBe(23);
    expect(LOGIN_DELETION_BUBBLE.titleBodyGap).toBe(5);
    expect(LOGIN_DELETION_BUBBLE.bodyLinkGap).toBe(22);
    const { padding, lineHeight, titleBodyGap } = LOGIN_DELETION_BUBBLE;
    expect(padding + lineHeight + titleBodyGap + lineHeight + padding).toBe(91);
    expect(LOGIN_DELETION_BUBBLE.phone).toEqual({
      width: 670,
      x: 40,
      stageWidth: 750,
    });
    expect(LOGIN_DELETION_BUBBLE.padLandscape).toEqual({
      width: 556,
      x: 607,
      top: 72,
    });
    expect(
      LOGIN_DELETION_BUBBLE.padLandscape.x +
        LOGIN_DELETION_BUBBLE.padLandscape.width / 2,
    ).toBe(885);
    expect(LOGIN_DELETION_BUBBLE.padPortrait).toEqual({ width: 504, top: 72 });
    expect(Math.round(269.51 * (556 / 297.32))).toBe(504);
    const s52 = resolveDeletionBubbleLinkHitSlop(0.52);
    expect(s52.top).toBeCloseTo(11.44, 10);
    expect(s52.bottom).toBeCloseTo(10.4, 10);
    expect(s52.left).toBe(20);
    expect(s52.right).toBe(20);
    expect(resolveDeletionBubbleLinkHitSlop(1)).toEqual({
      top: 18,
      bottom: 18,
      left: 20,
      right: 20,
    });
    const narrow = resolveDeletionBubbleLinkHitSlop(320 / 750);
    expect(narrow.top).toBeCloseTo(22 * (320 / 750), 6);
    expect(narrow.bottom).toBeCloseTo(20 * (320 / 750), 6);
  });

  it("phone:宽 = 670 × 屏宽/750(随屏缩放,不写死),水平居中,top 原样带 safe-area", () => {
    const frame = resolveDeletionBubbleFrame(resolveLoginSurface(390, 844), 47);
    expect(frame.scale).toBeCloseTo(0.52, 10);
    expect(frame.width).toBeCloseTo(348.4, 6);
    expect(frame.left).toBeCloseTo(20.8, 6);
    expect(frame.left).toBeCloseTo(
      LOGIN_DELETION_BUBBLE.phone.x * frame.scale,
      6,
    );
    expect(frame.top).toBe(47);
    const big = resolveDeletionBubbleFrame(resolveLoginSurface(393, 852), 59);
    expect(big.width).toBeCloseTo(670 * (393 / 750), 6);
    expect(big.width).toBeCloseTo(351.08, 6);
    expect(big.top).toBe(59);
    expect(
      resolveDeletionBubbleFrame(resolveLoginSurface(390, 844), 0).top,
    ).toBe(0);
    const narrow = resolveDeletionBubbleFrame(
      resolveLoginSurface(320, 768),
      20,
    );
    expect(narrow.width).toBeCloseTo(670 * (320 / 750), 6);
    expect(narrow.left).toBeCloseTo(40 * (320 / 750), 6);
    expect(narrow.left + narrow.width).toBeLessThanOrEqual(320);
  });

  it("pad-portrait:宽 = 504 × scale,水平居中(= 字标轴),top = 72 × scale", () => {
    const frame = resolveDeletionBubbleFrame(
      resolveLoginSurface(744, 1133),
      24,
    );
    expect(frame.scale).toBe(1);
    expect(frame.width).toBe(504);
    expect(frame.left).toBe(120);
    expect(frame.top).toBe(72);
    const wide = resolveDeletionBubbleFrame(resolveLoginSurface(820, 1180), 24);
    const k = 1180 / 1133;
    expect(wide.scale).toBeCloseTo(k, 10);
    expect(wide.width).toBeCloseTo(504 * k, 6);
    expect(wide.left).toBeCloseTo((820 - 504 * k) / 2, 6);
    expect(wide.top).toBeCloseTo(72 * k, 6);
  });

  it("pad-landscape:宽 = 556 × scale,与字标同轴,top = offsetY + 72 × scale", () => {
    const frame = resolveDeletionBubbleFrame(
      resolveLoginSurface(1180, 820),
      24,
    );
    expect(frame).toEqual({ left: 607, top: 72, width: 556, scale: 1 });
    const mini = resolveDeletionBubbleFrame(resolveLoginSurface(1133, 744), 24);
    const k = 744 / 820;
    expect(mini.scale).toBeCloseTo(k, 10);
    expect(mini.width).toBeCloseTo(556 * k, 6);
    expect(mini.left).toBeCloseTo((1133 - 1180 * k) / 2 + 607 * k, 4);
    expect(mini.left + mini.width / 2).toBeCloseTo(834.1585, 3);
    expect(mini.top).toBeCloseTo(72 * k, 6);
    expect(mini.left + mini.width).toBeLessThanOrEqual(1133);
  });

  it("pad-landscape 断点底线(1000×690,scale clamp 0.85):几何随之缩小,气泡不越右缘", () => {
    const frame = resolveDeletionBubbleFrame(
      resolveLoginSurface(1000, 690),
      24,
    );
    expect(frame.scale).toBeCloseTo(0.85, 10);
    expect(frame.width).toBeCloseTo(472.6, 6);
    expect(frame.left).toBeCloseTo(514.45, 6);
    expect(frame.left + frame.width).toBeLessThanOrEqual(1000);
    expect(frame.top).toBeCloseTo(57.7, 6);
  });
});
