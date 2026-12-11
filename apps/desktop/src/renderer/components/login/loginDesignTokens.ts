export const STAGE = { width: 1819, height: 2098 } as const;

export const SPLASH_HERO = { size: 608, gap: 56 } as const;
export const HERO = { x: 443, y: 275, size: 934 } as const;
export const WORDMARK = {
  frame: { x: 570, y: 1029, width: 680, height: 180 },
  inner: { x: 698, y: 1046, width: 423, height: 145 },
} as const;
export const SLOGAN = {
  x: 1194,
  y: 866,
  width: 453.22,
  height: 129.12,
} as const;

export const LOGIN_GROUP = {
  x: 570,
  yDefault: 1229,
  ySsoOrg: 1227,
  width: 680,
  height: 620,
} as const;

export const LOGIN_DELETION_BUBBLE = {
  top: 72,
  width: 670,
  radius: 22,
  padding: 20,
  font: 20,
  lineHeight: 23,
  titleBodyGap: 5,
  bodyLinkGap: 22,
  linkHitPadding: 11,
} as const;

export const LOGIN_LOCAL_MODE = {
  gap: 16,
  reservedHeight: 124,
  descriptionLineHeight: 18,
} as const;

export const PANEL = { width: 680, height: 500, radius: 36 } as const;

export const ACCOUNT_LIST = {
  top: 136,
  bottom: 12,
  rowTop: 12,
  rowStep: 120,
  bottomPadding: 12,
} as const;
export const TITLE = { y: 31, height: 38, fontSize: 32 } as const;
export const SUBTITLE = { x: 70, y: 75, width: 540, fontSize: 20, lineHeight: 23, maxLines: 2 } as const;
export const REGION_PILL = { height: 30, radius: 40, gap: 2, paddingX: 11, fontSize: 16 } as const;
export const CONTROL = {
  x: 70,
  inputY: 158,
  buttonY: 300,
  width: 540,
  height: 80,
  radius: 40,
  fontSize: 24,
  textPadLeft: 31,
} as const;
export const SPINNER = { size: 24, x: 487, y: 27 } as const;
export const SOCIAL = { y: 540, size: 80, gap: 70, radius: 50, iconSize: 48 } as const;
export const BACK = { x: 20, y: 20, size: 60, radius: 40 } as const;
export const ERROR_TEXT = { y: 380, width: 680, height: 50, fontSize: 20 } as const;
export const METHOD_ROW = {
  x: 70,
  width: 540,
  height: 100,
  radius: 60,
  textX: 67,
  textWidth: 409,
  leftIcon: { x: 27, y: 37, size: 24 },
  personIcon: { x: 30, y: 39, width: 18, height: 20 },
  rightIcon: { x: 490, y: 40, size: 18 },
} as const;
export const LOADING_RING = { x: 308, yBrowser: 158, yPreparing: 193, size: 64 } as const;
export const TEXT_LINK = { x: 70, y: 238, width: 540, height: 50, fontSize: 20 } as const;
export const SKIP_ENTRY = {
  x: 0,
  y: 430,
  width: 680,
  height: 60,
  fontSize: 24,
  hitPaddingX: 30,
} as const;
export const SSO_ORG_HINT = { x: 70, y: 244, width: 540, fontSize: 20, lineHeight: 23, maxLines: 2 } as const;
export const SSO_ORG_HISTORY = {
  x: CONTROL.x,
  y: CONTROL.inputY + CONTROL.height + 8,
  width: CONTROL.width,
  maxHeight: PANEL.height - (CONTROL.inputY + CONTROL.height + 8) - 10,
  rowMinHeight: 88,
  radius: 22,
  rowRadius: 16,
  fontSize: 20,
  lineHeight: 23,
  paddingX: CONTROL.textPadLeft,
  paddingY: 16,
} as const;

export const CONSENT_ROW = {
  y: 642,
  width: 680,
  height: 40,
  gap: 6.5,
  fontSize: 20,
  radio: {
    hitSize: 24,
    ringSize: 20,
    ringRadius: 9,
    ringStroke: 2,
  },
} as const;

export const CONSENT_DIALOG = {
  width: 680,
  height: 380,
  radius: 36,
  title: { y: 31, height: 38, fontSize: 32 },
  body: { x: 41, y: 122, width: 599, fontSize: 26, lineHeight: 40 },
  button: { y: 260, width: 260, height: 80, radius: 40, fontSize: 24, disagreeX: 70, agreeX: 350 },
} as const;

export const DRAG_BAR_HEIGHT = 46;

export const RESEND_COUNTDOWN_MS = 60_000;

export const SPLASH_PANEL = {
  height: 440,
  spinner: { x: 308, y: 188, size: 64 },
  progress: { x: 90, y: 346, width: 501, height: 16, radius: 12 },
  stats: { x: 41, y: 375, width: 599, height: 23, fontSize: 20 },
  databaseCleanup: {
    progressY: 160,
    statsY: 190,
    actionY: 235,
    actionHeight: 50,
    hint: { x: 70, y: 315, width: 540, height: 48, fontSize: 16, lineHeight: 22 },
  },
} as const;

export const LOGIN_COLORS = {
  bgBase: 'var(--login-bg-base)',
  gradientRadial: 'var(--login-bg-gradient-radial)',
  gradientLinear: 'var(--login-bg-gradient-linear)',
  panelBg: 'var(--login-panel-bg)',
  panelBorder: 'var(--login-panel-border)',
  controlBg: 'var(--login-control-bg)',
  actionControlBg: 'var(--login-action-control-bg)',
  backBorder: 'var(--login-back-border)',
  controlBorder: 'var(--login-control-border)',
  controlBorderActive: 'var(--login-control-border-active)',
  controlBorderDisabled: 'var(--login-control-border-disabled)',
  controlText: 'var(--login-control-text)',
  controlPlaceholder: 'var(--login-control-placeholder)',
  titleText: 'var(--login-title-text)',
  secondaryText: 'var(--login-secondary-text)',
  primaryButtonBg: 'var(--login-primary-button-bg)',
  primaryButtonBorder: 'var(--login-primary-button-border)',
  primaryButtonText: 'var(--login-primary-button-text)',
  disabledButtonBg: 'var(--login-disabled-button-bg)',
  disabledButtonText: 'var(--login-disabled-button-text)',
  invertedButtonBorder: 'var(--login-inverted-button-border)',
  errorFg: 'var(--login-error-fg)',
  brandAccent: 'var(--login-brand-accent)',
  linkText: 'var(--login-link-text)',
  linkPressed: 'var(--login-link-pressed)',
  splashProgressTrack: 'var(--login-splash-progress-track)',
  splashProgressFill: 'var(--login-splash-progress-fill)',
  linkHover: 'var(--login-link-hover)',
  appleCircleBg: 'var(--login-apple-circle-bg)',
  consentRadioBg: 'var(--login-consent-radio-bg)',
  consentRadioBorder: 'var(--login-consent-radio-border)',
  consentRadioCheckedBg: 'var(--login-consent-radio-checked-bg)',
  consentRadioCheck: 'var(--login-consent-radio-check)',
  consentOverlay: 'var(--login-consent-overlay)',
  secondaryButtonBg: 'var(--login-secondary-button-bg)',
  secondaryButtonBorder: 'var(--login-secondary-button-border)',
  secondaryButtonText: 'var(--login-secondary-button-text)',
} as const;
