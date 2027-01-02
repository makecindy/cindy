export interface LoginStageBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LoginStageLayout {
  viewportWidth: number;
  viewportHeight: number;
  scale: number;
  designHeight: number;
  cindy: LoginStageBox;
  slogan: LoginStageBox;
  word: LoginStageBox;
  loginY: number;
}

export const LOGIN_STAGE_WIDTH = 750;
export const LOGIN_STAGE_MIN_DESIGN_HEIGHT = 600;
export const LOGIN_STAGE_MAX_DESIGN_HEIGHT = 1800;

export const LOGIN_STAGE_SHORT = {
  designHeight: 1334,
  cindy: { x: 75, y: 60, w: 599, h: 720 },
  slogan: { x: 462.55, y: 408.37, w: 254.01, h: 72.8 },
  word: { x: 208, y: 487, w: 335, h: 115 },
  loginY: 622,
} as const;

export const LOGIN_STAGE_LONG = {
  designHeight: 1624,
  cindy: { x: 0, y: 106, w: 750, h: 902 },
  slogan: { x: 444.9, y: 568, w: 269.66, h: 77.29 },
  word: { x: 182, y: 669.17, w: 387, h: 132.18 },
  loginY: 827,
} as const;

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
function lerpBox(a: LoginStageBox, b: LoginStageBox, t: number): LoginStageBox {
  return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t), w: lerp(a.w, b.w, t), h: lerp(a.h, b.h, t) };
}

export function resolveLoginStage(
  viewportWidth: number,
  viewportHeight: number,
): LoginStageLayout {
  const scale = viewportWidth / LOGIN_STAGE_WIDTH;
  const designHeight = Math.max(
    LOGIN_STAGE_MIN_DESIGN_HEIGHT,
    Math.min(LOGIN_STAGE_MAX_DESIGN_HEIGHT, viewportHeight / scale),
  );
  const base = { viewportWidth, viewportHeight, scale, designHeight };
  if (designHeight < LOGIN_STAGE_SHORT.designHeight) {
    const v = Math.max(0.25, (designHeight - 600) / 734);
    const cs = (b: LoginStageBox): LoginStageBox => ({
      x: 375 + (b.x - 375) * v,
      y: b.y * v,
      w: b.w * v,
      h: b.h * v,
    });
    return {
      ...base,
      cindy: cs(LOGIN_STAGE_SHORT.cindy),
      slogan: cs(LOGIN_STAGE_SHORT.slogan),
      word: cs(LOGIN_STAGE_SHORT.word),
      loginY: Math.min(LOGIN_STAGE_SHORT.loginY, Math.max(0, designHeight - 640)),
    };
  }
  const t = Math.max(
    0,
    Math.min(
      1,
      (designHeight - LOGIN_STAGE_SHORT.designHeight) /
        (LOGIN_STAGE_LONG.designHeight - LOGIN_STAGE_SHORT.designHeight),
    ),
  );
  return {
    ...base,
    cindy: lerpBox(LOGIN_STAGE_SHORT.cindy, LOGIN_STAGE_LONG.cindy, t),
    slogan: lerpBox(LOGIN_STAGE_SHORT.slogan, LOGIN_STAGE_LONG.slogan, t),
    word: lerpBox(LOGIN_STAGE_SHORT.word, LOGIN_STAGE_LONG.word, t),
    loginY: lerp(LOGIN_STAGE_SHORT.loginY, LOGIN_STAGE_LONG.loginY, t),
  };
}

export type LoginSurfaceMode = 'phone' | 'pad-portrait' | 'pad-landscape' | 'compact-wide';

export const PAD_LANDSCAPE_MIN_WIDTH = 1000;
export const PAD_LANDSCAPE_MIN_HEIGHT = 690;
export const PAD_PORTRAIT_MIN_WIDTH = 700;

export function resolveLoginSurfaceMode(
  viewportWidth: number,
  viewportHeight: number,
): LoginSurfaceMode {
  const landscape = viewportWidth > viewportHeight;
  if (
    landscape &&
    viewportWidth >= PAD_LANDSCAPE_MIN_WIDTH &&
    viewportHeight >= PAD_LANDSCAPE_MIN_HEIGHT
  ) {
    return 'pad-landscape';
  }
  if (landscape && viewportWidth >= 560) return 'compact-wide';
  if (!landscape && viewportWidth >= PAD_PORTRAIT_MIN_WIDTH) return 'pad-portrait';
  return 'phone';
}

export interface LoginPadStageSpec {
  width: number;
  height: number;
  cindy: LoginStageBox;
  slogan: LoginStageBox;
  word: LoginStageBox;
  loginX: number;
  loginY: number;
  loginGroupScale: number;
  spinner: { x: number; y: number; size: number };
  splashOffset: number;
}

export const LOGIN_PAD_PORTRAIT_STAGE: LoginPadStageSpec = {
  width: 744,
  height: 1133,
  cindy: { x: 99, y: 80, w: 546, h: 656.814514 },
  slogan: { x: 465.42, y: 434.6, w: 247.03, h: 70.8 },
  word: { x: 237.6, y: 514.11, w: 269.51, h: 92.05 },
  loginX: 105,
  loginY: 621,
  loginGroupScale: 0.794117,
  spinner: { x: 352, y: 804, size: 40 },
  splashOffset: 158,
} as const;

export const LOGIN_PAD_LANDSCAPE_STAGE: LoginPadStageSpec = {
  width: 1180,
  height: 820,
  cindy: { x: 86, y: 73, w: 481.430176, h: 579.000061 },
  slogan: { x: 279.54, y: 478.53, w: 339.16, h: 97.2 },
  word: { x: 736.73, y: 192.57, w: 297.32, h: 101.55 },
  loginX: 662,
  loginY: 328,
  loginGroupScale: 0.655357,
  spinner: { x: 853, y: 479, size: 48 },
  splashOffset: 0,
} as const;

export const PAD_LANDSCAPE_MIN_SCALE = 0.85;

export interface LoginSurfaceLayout {
  mode: LoginSurfaceMode;
  viewportWidth: number;
  viewportHeight: number;
  stageWidth: number;
  stageHeight: number;
  scale: number;
  offsetX: number;
  offsetY: number;
  cindy: LoginStageBox;
  slogan: LoginStageBox;
  word: LoginStageBox;
  loginX: number;
  loginY: number;
  loginGroupScale: number;
  splashOffset: number;
  spinner: { x: number; y: number; size: number };
  phone: LoginStageLayout | null;
}

function padSurface(
  mode: 'pad-portrait' | 'pad-landscape',
  spec: LoginPadStageSpec,
  viewportWidth: number,
  viewportHeight: number,
): LoginSurfaceLayout {
  const raw = Math.min(viewportWidth / spec.width, viewportHeight / spec.height);
  const scale = mode === 'pad-landscape' ? Math.max(PAD_LANDSCAPE_MIN_SCALE, raw) : raw;
  return {
    mode,
    viewportWidth,
    viewportHeight,
    stageWidth: spec.width,
    stageHeight: spec.height,
    scale,
    offsetX: (viewportWidth - spec.width * scale) / 2,
    offsetY: (viewportHeight - spec.height * scale) / 2,
    cindy: spec.cindy,
    slogan: spec.slogan,
    word: spec.word,
    loginX: spec.loginX,
    loginY: spec.loginY,
    loginGroupScale: spec.loginGroupScale,
    splashOffset: spec.splashOffset,
    spinner: spec.spinner,
    phone: null,
  };
}

export const LOGIN_PHONE_SPLASH_SPINNER_SIZE = 64;

export function resolveLoginSurface(
  viewportWidth: number,
  viewportHeight: number,
): LoginSurfaceLayout {
  const mode = resolveLoginSurfaceMode(viewportWidth, viewportHeight);
  if (mode === 'pad-portrait') {
    return padSurface(mode, LOGIN_PAD_PORTRAIT_STAGE, viewportWidth, viewportHeight);
  }
  if (mode === 'pad-landscape') {
    return padSurface(mode, LOGIN_PAD_LANDSCAPE_STAGE, viewportWidth, viewportHeight);
  }
  if (mode === 'compact-wide') {
    if (viewportWidth < 760 || viewportHeight < 480) {
      const groupScale = Math.min(0.58, (viewportWidth - 192) / 680);
      const groupWidth = 680 * groupScale;
      const brandWidth = Math.min(200, viewportWidth - groupWidth - 48);
      const heroHeight = brandWidth * 579 / 481.430176;
      const brandTop = Math.max(16, (viewportHeight - heroHeight - 76) / 2);
      return {
        ...padSurface('pad-landscape', LOGIN_PAD_LANDSCAPE_STAGE, viewportWidth, viewportHeight),
        mode, scale: 1, offsetX: 0, offsetY: 0,
        stageWidth: viewportWidth, stageHeight: viewportHeight,
        cindy: { x: 16, y: brandTop, w: brandWidth, h: heroHeight },
        word: { x: 16, y: brandTop + heroHeight - 8, w: brandWidth, h: brandWidth / 2.93 },
        slogan: { x: 16, y: brandTop + heroHeight + brandWidth / 2.93, w: brandWidth, h: brandWidth * 97.2 / 339.16 },
        loginX: viewportWidth - groupWidth - 16,
        loginY: Math.max(16, (viewportHeight - 622 * groupScale) / 2),
        loginGroupScale: groupScale,
        spinner: { x: 16 + brandWidth / 2 - 12, y: Math.min(viewportHeight - 32, brandTop + heroHeight + 60), size: 24 },
      };
    }
    const base = padSurface('pad-landscape', LOGIN_PAD_LANDSCAPE_STAGE, viewportWidth, viewportHeight);
    const scale = Math.min(viewportWidth / 1180, viewportHeight / 820);
    const groupScale = Math.min(0.58, (viewportWidth / 2 - 24) / 680, (viewportHeight - 120) / 622);
    const offsetX = (viewportWidth - 1180 * scale) / 2;
    const offsetY = (viewportHeight - 820 * scale) / 2;
    return { ...base, mode, scale, offsetX, offsetY,
      loginGroupScale: groupScale / scale,
      loginX: (viewportWidth * 0.75 - 340 * groupScale - offsetX) / scale,
      loginY: (Math.max(108, (viewportHeight - 622 * groupScale) / 2) - offsetY) / scale,
      word: { ...base.word, y: (32 - offsetY) / scale },
    };
  }
  const stage = resolveLoginStage(viewportWidth, viewportHeight);
  const splashHeight = viewportWidth > viewportHeight
    ? viewportHeight / stage.scale
    : stage.designHeight;
  const splashOffset = Math.round(
    (splashHeight - stage.cindy.h) / 2 - stage.cindy.y,
  );
  return {
    mode,
    viewportWidth,
    viewportHeight,
    stageWidth: LOGIN_STAGE_WIDTH,
    stageHeight: stage.designHeight,
    scale: stage.scale,
    offsetX: 0,
    offsetY: 0,
    cindy: stage.cindy,
    slogan: stage.slogan,
    word: stage.word,
    loginX: LOGIN_GROUP.x,
    loginY: stage.loginY,
    loginGroupScale: 1,
    splashOffset,
    spinner: {
      x: 343,
      y: Math.round(stage.word.y + stage.word.h + splashOffset + 44),
      size: LOGIN_PHONE_SPLASH_SPINNER_SIZE,
    },
    phone: stage,
  };
}

export const LOGIN_GROUP = { x: 35, width: 680, height: 560 } as const;
export const LOGIN_TITLE = { y: 31, height: 38, font: 32 } as const;
export const LOGIN_COPY_LINE_HEIGHT = 23;
export const LOGIN_SUBTITLE = { x: 70, y: 75, width: 540, height: LOGIN_COPY_LINE_HEIGHT, font: 20, maxLines: 2 } as const;
export const LOGIN_CONTROL = {
  x: 70,
  inputY: 158,
  buttonY: 300,
  width: 540,
  height: 80,
  radius: 40,
  font: 24,
  textPadLeft: 31,
} as const;
export const LOGIN_SPINNER = { size: 24, x: 487, y: 27 } as const;
export const LOGIN_SOCIAL = { y: 480, size: 80, gap: 70, icon: 48 } as const;
export const LOGIN_BACK = { x: 20, y: 20, size: 60, radius: 40, icon: 24 } as const;
export const LOGIN_ERROR_TEXT = { y: 380, width: 680, height: 60, font: 20 } as const;
export const LOGIN_METHOD_ROW = {
  x: 70,
  width: 540,
  height: 100,
  radius: 60,
  textX: 67,
  textWidth: 409,
  titleFont: 24,
  subtitleFont: 20,
  leftIcon: { x: 27, y: 37, size: 24 },
  personIcon: { x: 30, y: 39, width: 18, height: 20 },
  rightIcon: { x: 490, y: 40, size: 18 },
  firstRowTopDefault: 158,
  firstRowTopSsoOrg: 148,
  rowStep: 120,
} as const;
export const LOGIN_ACCOUNT_LIST = {
  viewportTop: LOGIN_METHOD_ROW.firstRowTopSsoOrg,
  bottomInset: 24,
  viewportHeight:
    LOGIN_ERROR_TEXT.y +
    LOGIN_ERROR_TEXT.height -
    24 -
    LOGIN_METHOD_ROW.firstRowTopSsoOrg,
  viewportHeightWithError:
    LOGIN_ERROR_TEXT.y - LOGIN_METHOD_ROW.firstRowTopSsoOrg,
  fadingEdgeLength: 28,
  visibleRowCount: 2,
} as const;

export interface LoginAccountListLayout {
  viewportHeight: number;
  contentHeight: number;
  maxScrollOffset: number;
  lastRowTopAtMaxScroll: number;
  rowTops: number[];
}

export function resolveLoginAccountListLayout(
  accountCount: number,
  hasError = false,
): LoginAccountListLayout {
  const count = Math.max(0, Math.floor(accountCount));
  const viewportHeight = hasError
    ? LOGIN_ACCOUNT_LIST.viewportHeightWithError
    : LOGIN_ACCOUNT_LIST.viewportHeight;
  const rowTops = Array.from(
    { length: count },
    (_, index) => index * LOGIN_METHOD_ROW.rowStep,
  );
  const rowsHeight =
    count === 0
      ? 0
      : LOGIN_METHOD_ROW.height + (count - 1) * LOGIN_METHOD_ROW.rowStep;
  const contentHeight = Math.max(viewportHeight, rowsHeight);
  const maxScrollOffset = contentHeight - viewportHeight;
  const lastRowTop = rowTops.at(-1) ?? 0;

  return {
    viewportHeight,
    contentHeight,
    maxScrollOffset,
    lastRowTopAtMaxScroll: lastRowTop - maxScrollOffset,
    rowTops,
  };
}
export const LOGIN_LOADING_RING = { x: 308, yBrowser: 158, yPreparing: 193, size: 64 } as const;
export const LOGIN_TEXT_LINK = { x: 70, y: 238, width: 540, height: 50, font: 20, lineHeight: LOGIN_COPY_LINE_HEIGHT } as const;
export const LOGIN_SSO_ORG_HINT_TOP = 244;
export const LOGIN_SSO_ORG_HISTORY = {
  x: LOGIN_CONTROL.x,
  y: LOGIN_CONTROL.inputY + LOGIN_CONTROL.height + 8,
  width: LOGIN_CONTROL.width,
  maxHeight:
    LOGIN_ERROR_TEXT.y +
    LOGIN_ERROR_TEXT.height -
    (LOGIN_CONTROL.inputY + LOGIN_CONTROL.height + 8) -
    10,
  rowMinHeight: 88,
  radius: 22,
  rowRadius: 16,
  font: 20,
  lineHeight: LOGIN_COPY_LINE_HEIGHT,
  paddingX: LOGIN_CONTROL.textPadLeft,
  paddingY: 16,
} as const;

export const LOGIN_CONSENT_ROW = {
  y: 582,
  width: 680,
  height: 40,
  gap: 6.5,
  font: 20,
  lineHeight: 23,
  bottomOverflow: 62,
  pressTopExpand: 22,
  pressBottomExpand: 26,
  hitBottomOverflow: 88,
  radio: { hitSize: 24, ringSize: 20, ringRadius: 9, ringStroke: 2, checkStroke: 3, pressSize: 88 },
} as const;

export const LOGIN_CONSENT_DIALOG = {
  width: 680,
  height: 380,
  radius: 36,
  title: { y: 31, height: 38, font: 32 },
  body: { x: 41, y: 122, width: 599, font: 26, lineHeight: 40 },
  button: { y: 260, width: 260, height: 80, radius: 40, font: 24, disagreeX: 70, agreeX: 350 },
} as const;

export interface LoginDeletionBubbleFrame {
  top: number;
  left: number;
  width: number;
  scale: number;
}

export const LOGIN_DELETION_BUBBLE = {
  radius: 22,
  padding: 20,
  borderWidth: 1,
  font: 20,
  lineHeight: LOGIN_COPY_LINE_HEIGHT,
  titleBodyGap: 5,
  bodyLinkGap: 22,
  phone: { width: 670, x: 40, stageWidth: LOGIN_STAGE_WIDTH },
  padLandscape: { width: 556, x: 607, top: 72 },
  padPortrait: { width: 504, top: 72 },
} as const;

export function resolveDeletionBubbleLinkHitSlop(scale: number): {
  top: number;
  bottom: number;
  left: number;
  right: number;
} {
  const { bodyLinkGap, padding } = LOGIN_DELETION_BUBBLE;
  return {
    top: Math.min(18, bodyLinkGap * scale),
    bottom: Math.min(18, padding * scale),
    left: 20,
    right: 20,
  };
}

export function resolveDeletionBubbleFrame(
  surface: LoginSurfaceLayout,
  safeTop: number,
): LoginDeletionBubbleFrame {
  const { phone, padLandscape, padPortrait } = LOGIN_DELETION_BUBBLE;
  const { scale } = surface;
  const clampLeft = (left: number, width: number) =>
    Math.max(0, Math.min(left, surface.viewportWidth - width));

  if (surface.mode === 'phone') {
    const width = phone.width * scale;
    return {
      left: clampLeft(surface.offsetX + phone.x * scale, width),
      top: safeTop,
      width,
      scale,
    };
  }
  if (surface.mode === 'compact-wide') {
    const groupScale = surface.scale * surface.loginGroupScale;
    const width = 680 * groupScale;
    return { left: clampLeft(surface.offsetX + surface.loginX * scale, width),
      top: Math.max(safeTop, 8), width, scale: width / padLandscape.width };
  }
  if (surface.mode === 'pad-landscape') {
    const width = padLandscape.width * scale;
    const left = surface.offsetX + padLandscape.x * scale;
    return {
      left: clampLeft(left, width),
      top: surface.offsetY + padLandscape.top * scale,
      width,
      scale,
    };
  }
  const width = padPortrait.width * scale;
  return {
    left: clampLeft((surface.viewportWidth - width) / 2, width),
    top: surface.offsetY + padPortrait.top * scale,
    width,
    scale,
  };
}

export const LOGIN_DISABLED_TEXT_OPACITY = 0.8;

export const RESEND_COUNTDOWN_SECONDS = 60;
export const RESEND_COUNTDOWN_TICK_MS = 1000;

export function createResendDeadline(now: number): number {
  return now + RESEND_COUNTDOWN_SECONDS * 1000;
}

export function resendCountdownRemaining(deadline: number, now: number): number {
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}

export function formatResendCountdown(template: string, remaining: number): string {
  return template.replace('{n}', String(remaining));
}
