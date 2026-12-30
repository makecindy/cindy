import type { ReaderFixedPalette } from '@cindy/maker-shared/reader-display';

export type ThemeMode = 'light' | 'dark';

export interface ThemeColors {
  projectIconSoftPeach: string;
  projectIconSoftApricot: string;
  projectIconSoftButter: string;
  projectIconSoftLime: string;
  projectIconSoftMint: string;
  projectIconSoftAqua: string;
  projectIconSoftSky: string;
  projectIconSoftPeriwinkle: string;
  projectIconSoftLilac: string;
  projectIconSoftOrchid: string;
  projectIconSoftSakura: string;
  projectIconSoftRosy: string;
  taskTagRed: string;
  taskTagOrange: string;
  taskTagYellow: string;
  taskTagGreen: string;
  taskTagBlue: string;
  taskTagPurple: string;
  taskTagGray: string;
  taskTagPink: string;
  taskTagCoral: string;
  taskTagTeal: string;
  taskTagIndigo: string;
  taskTagWhite: string;
  taskTagWhiteCheck: string;

  surface: string;
  surfaceElevated: string;
  homeDrawerShadow: string;
  surfaceTranslucent: string;
  surfaceTranslucentSidebar: string;
  chatHeaderSurface: string;
  edgeBlurShade: string;
  edgeBlurShadeLayered: string;
  chatHeaderDivider: string;
  surfaceGlassPanel: string;
  surfaceListRow: string;
  surfaceListExpanded: string;
  activeGlyph: string;
  chatCodeSurface: string;
  chatCodeBorder: string;
  chatInlineCodeText: string;
  syntaxKeyword: string;
  syntaxString: string;
  syntaxComment: string;
  syntaxNumber: string;
  syntaxFunction: string;
  syntaxProperty: string;
  inputCaret: string;
  sheetSurface: string;
  sheetActionSurface: string;
  sheetActionBorder: string;
  sheetGrabber: string;
  brandSplashBackground: string;
  brandSplashForeground: string;
  brandSplashMuted: string;
  betaChannelBadgeBackground: string;
  betaChannelBadgeForeground: string;
  surfaceChip: string;
  border: string;
  borderTranslucent: string;
  borderStrong: string;
  textPrimary: string;
  groupMentionText: string;
  groupMentionSelfBackground: string;
  groupMentionSelfForeground: string;
  textSecondary: string;
  textTertiary: string;
  textPlaceholder: string;
  cta: string;
  ctaText: string;
  statusReady: string;
  statusConnecting: string;
  statusOffline: string;
  statusUnavailable: string;
  toolRunning: string;
  toolDone: string;
  taskDone: string;
  toolError: string;
  statusRecording: string;
  statusAccent: string;
  warningFg: string;
  quotaBarWarn: string;
  quotaWidgetPlenty: string;
  quotaBarCrit: string;
  quotaBarSpare: string;
  statusAwaiting: string;
  statusError: string;
  statusDone: string;
  permAutoAccent: string;
  botUnread: string;
  botAvatarUnreadPillBg: string;
  botAvatarUnreadPillFallback: string;
  prMerged: string;
  errorText: string;
  destructive: string;
  sharedTaskConfirmBackground: string;
  sharedTaskConfirmForeground: string;
  errorBorder: string;
  overlay: string;
  mediaPlayBackground: string;
  mediaPlayForeground: string;
  homeListFab: string;
  homeListFabBorder: string;
  swipeActionPin: string;
  swipeActionRead: string;
  swipeActionNeutral: string;
  swipeActionArchive: string;
  swipeActionText: string;
  avatarMonochromeDesaturate: string;
  avatarMonochromePhotoVeil: string;
  avatarMonochromeMonogramVeil: string;
  login: LoginSkinColors;
}

export interface LoginSkinColors {
  bgBase: string;
  brandAccent: string;
  brandAccentPressed: string;
  panelBg: string;
  panelBorder: string;
  controlBg: string;
  actionControlBg: string;
  backBorder: string;
  controlBorder: string;
  controlBorderActive: string;
  controlBorderDisabled: string;
  controlText: string;
  controlPlaceholder: string;
  titleText: string;
  secondaryText: string;
  primaryButtonBg: string;
  primaryButtonBorder: string;
  primaryButtonText: string;
  disabledButtonOverlay: string;
  disabledButtonBg: string;
  disabledButtonText: string;
  linkText: string;
  linkPressed: string;
  loginError: string;
  sloganInk: string;
  gradientTint: string;
  overlayButtonPressed: string;
  overlayControlPressed: string;
  invertedButtonBorder: string;
  loadingRingTrack: string;
  appleCircleBg: string;
  appleLogoInk: string;
  consentRadioBg: string;
  consentRadioBorder: string;
  consentRadioCheckedBg: string;
  consentRadioCheck: string;
  consentOverlay: string;
  secondaryButtonBg: string;
  secondaryButtonBorder: string;
  secondaryButtonText: string;
  overlaySecondaryPressed: string;
  deletionBubbleBg: string;
  deletionBubbleBorder: string;
}

export const loginPalettes: Record<ThemeMode, LoginSkinColors> = {
  light: {
    bgBase: '#EDEDED',
    brandAccent: '#DF0C27',
    brandAccentPressed: '#A61629',
    panelBg: '#FBFBFB',
    panelBorder: '#D4D4D4',
    controlBg: '#EEEEEE',
    actionControlBg: '#EEEEEE',
    backBorder: '#FFFFFF',
    controlBorder: '#D4D4D4',
    controlBorderActive: '#2A2828',
    controlBorderDisabled: '#B4B4B4',
    controlText: '#252222',
    controlPlaceholder: '#D4D4D4',
    titleText: '#252222',
    secondaryText: '#6F6F6F',
    primaryButtonBg: '#2A2828',
    primaryButtonBorder: '#434343',
    primaryButtonText: '#D4D4D4',
    disabledButtonOverlay: 'rgba(255, 255, 255, 0.7)',
    disabledButtonBg: '#2A2828',
    disabledButtonText: '#D4D4D4',
    linkText: '#2A2828',
    linkPressed: '#1A1818',
    loginError: '#D91F37',
    sloganInk: '#2A2828',
    gradientTint: '#F70121',
    overlayButtonPressed: 'rgba(0, 0, 0, 0.5)',
    overlayControlPressed: 'rgba(0, 0, 0, 0.08)',
    invertedButtonBorder: '#FFFFFF',
    loadingRingTrack: 'rgba(42, 40, 40, 0.18)',
    appleCircleBg: '#000000',
    appleLogoInk: '#FFFFFF',
    consentRadioBg: '#F1F0F1',
    consentRadioBorder: '#434343',
    consentRadioCheckedBg: '#2A2828',
    consentRadioCheck: '#FFFFFF',
    consentOverlay: 'rgba(0, 0, 0, 0.85)',
    secondaryButtonBg: '#EEEEEE',
    secondaryButtonBorder: '#FFFFFF',
    secondaryButtonText: '#2A2828',
    overlaySecondaryPressed: 'rgba(0, 0, 0, 0.1)',
    deletionBubbleBg: '#FFFFFF',
    deletionBubbleBorder: '#D7D7D4',
  },
  dark: {
    bgBase: '#1F1F1E',
    brandAccent: '#DF0C27',
    brandAccentPressed: '#A61629',
    panelBg: '#312F2F',
    panelBorder: '#434343',
    controlBg: '#2C2A2A',
    actionControlBg: '#2A2828',
    backBorder: '#434343',
    controlBorder: '#434343',
    controlBorderActive: '#EEEEEE',
    controlBorderDisabled: '#B4B4B4',
    controlText: '#EEEEEE',
    controlPlaceholder: '#6F6F6F',
    titleText: '#D4D4D4',
    secondaryText: '#6F6F6F',
    primaryButtonBg: '#EEEEEE',
    primaryButtonBorder: '#FFFFFF',
    primaryButtonText: '#2A2828',
    disabledButtonOverlay: 'rgba(255, 255, 255, 0.7)',
    disabledButtonBg: '#2A2828',
    disabledButtonText: '#D4D4D4',
    linkText: '#EEEEEE',
    linkPressed: '#C0BEBE',
    loginError: '#D91F37',
    sloganInk: '#EDEDED',
    gradientTint: '#F70121',
    overlayButtonPressed: 'rgba(0, 0, 0, 0.1)',
    overlayControlPressed: 'rgba(0, 0, 0, 0.08)',
    invertedButtonBorder: '#FFFFFF',
    loadingRingTrack: 'rgba(212, 212, 212, 0.18)',
    appleCircleBg: '#FFFFFF',
    appleLogoInk: '#000000',
    consentRadioBg: '#2A2828',
    consentRadioBorder: '#F1F0F1',
    consentRadioCheckedBg: '#F1F0F1',
    consentRadioCheck: '#2A2828',
    consentOverlay: 'rgba(0, 0, 0, 0.85)',
    secondaryButtonBg: '#434141',
    secondaryButtonBorder: '#565454',
    secondaryButtonText: '#EEEEEE',
    overlaySecondaryPressed: 'rgba(0, 0, 0, 0.2)',
    deletionBubbleBg: '#1F1F1E',
    deletionBubbleBorder: '#3C3C3A',
  },
};

export const lightColors: ThemeColors = {
  surface: '#F9F9F6',
  projectIconSoftPeach: '#f49876',
  projectIconSoftApricot: '#ef9c3e',
  projectIconSoftButter: '#d5aa1a',
  projectIconSoftLime: '#88be37',
  projectIconSoftMint: '#55c38c',
  projectIconSoftAqua: '#3cbebe',
  projectIconSoftSky: '#63b8e9',
  projectIconSoftPeriwinkle: '#9baced',
  projectIconSoftLilac: '#bba0e9',
  projectIconSoftOrchid: '#d69adf',
  projectIconSoftSakura: '#ed91b9',
  projectIconSoftRosy: '#f0949d',
  taskTagRed: '#ed615f',
  taskTagOrange: '#eea34e',
  taskTagYellow: '#e5c744',
  taskTagGreen: '#70b568',
  taskTagBlue: '#609bd4',
  taskTagPurple: '#ab7bc6',
  taskTagGray: '#969696',
  taskTagPink: '#df83b0',
  taskTagCoral: '#de8970',
  taskTagTeal: '#53a89d',
  taskTagIndigo: '#7c83cf',
  taskTagWhite: '#ffffff',
  taskTagWhiteCheck: '#525252',

  surfaceElevated: '#FFFFFC',
  homeDrawerShadow: 'rgba(0, 0, 0, 0.16)',
  surfaceTranslucent: 'rgba(249, 249, 246, 0.78)',
  surfaceTranslucentSidebar: 'rgba(255, 255, 252, 0.90)',
  chatHeaderSurface: 'rgba(249, 249, 246, 0.90)',
  edgeBlurShade: 'transparent',
  edgeBlurShadeLayered: 'transparent',
  chatHeaderDivider: '#CCCCC8',
  surfaceGlassPanel: '#FFFFFC',
  surfaceListRow: '#FFFFFC',
  surfaceListExpanded: '#EAEAE6',
  activeGlyph: '#DF0C27',
  chatCodeSurface: '#F1F1EC',
  chatCodeBorder: '#CCCCC8',
  chatInlineCodeText: '#686864',
  syntaxKeyword: '#D73A49',
  syntaxString: '#032F62',
  syntaxComment: '#6A737D',
  syntaxNumber: '#005CC5',
  syntaxFunction: '#6F42C1',
  syntaxProperty: '#005CC5',
  inputCaret: '#417CDD',
  sheetSurface: 'rgba(249, 249, 246, 0.96)',
  sheetActionSurface: '#FFFFFC',
  sheetActionBorder: '#CCCCC8',
  sheetGrabber: '#C2C2BE',
  brandSplashBackground: '#DF0C27',
  brandSplashForeground: '#FFFFFF',
  brandSplashMuted: 'rgba(255, 255, 255, 0.82)',
  betaChannelBadgeBackground: '#DF0C27',
  betaChannelBadgeForeground: '#FFFFFF',
  surfaceChip: '#EAEAE6',
  border: '#CCCCC8',
  borderTranslucent: 'rgba(204, 204, 200, 0.62)',
  borderStrong: '#858581',
  textPrimary: '#0F0F0F',
  groupMentionText: '#1D4ED8',
  groupMentionSelfBackground: '#3463B1',
  groupMentionSelfForeground: '#FFFFFF',
  textSecondary: '#4D4D4A',
  textTertiary: '#686864',
  textPlaceholder: '#858581',
  cta: '#0F0F0F',
  ctaText: '#FFFFFF',
  statusReady: '#19D2C1',
  statusConnecting: '#4D4D4A',
  statusOffline: '#CCCCC8',
  statusUnavailable: '#858581',
  toolRunning: '#686864',
  toolDone: '#686864',
  taskDone: '#0F0F0F',
  toolError: '#0F0F0F',
  statusRecording: '#D91F37',
  statusAccent: '#EA6B17',
  warningFg: '#F3A115',
  quotaBarWarn: '#F3A115',
  quotaWidgetPlenty: '#14B8A6',
  quotaBarCrit: '#EF4444',
  quotaBarSpare: '#14B8A6',
  statusAwaiting: '#19D2C1',
  statusError: '#D91F37',
  statusDone: '#2AAE5B',
  permAutoAccent: '#417CDD',
  botUnread: '#417CDD',
  botAvatarUnreadPillBg: 'rgba(48, 48, 54, 0.52)',
  botAvatarUnreadPillFallback: 'rgba(112, 106, 113, 0.93)',
  prMerged: '#417CDD',
  errorText: '#0F0F0F',
  destructive: '#f43d3f',
  sharedTaskConfirmBackground: '#ac3535',
  sharedTaskConfirmForeground: '#FFFFFF',
  errorBorder: '#858581',
  overlay: 'rgba(38, 38, 38, 0.35)',
  mediaPlayBackground: 'rgba(0, 0, 0, 0.55)',
  mediaPlayForeground: '#ffffff',
  homeListFab: '#0F0F0F',
  homeListFabBorder: 'transparent',
  swipeActionPin: '#EA6B17',
  swipeActionRead: '#008579',
  swipeActionNeutral: '#8e8e93',
  swipeActionArchive: '#3b82f6',
  swipeActionText: '#fbfbfa',
  avatarMonochromeDesaturate: '#808080',
  avatarMonochromePhotoVeil: 'rgba(15, 15, 14, 0.14)',
  avatarMonochromeMonogramVeil: 'rgba(15, 15, 15, 0.06)',
  login: loginPalettes.light,
};

export const darkColors: ThemeColors = {
  surface: '#121212',
  projectIconSoftPeach: '#fab79e',
  projectIconSoftApricot: '#f9cf9f',
  projectIconSoftButter: '#f5e2a3',
  projectIconSoftLime: '#d2ebad',
  projectIconSoftMint: '#b0e8cc',
  projectIconSoftAqua: '#aeeaea',
  projectIconSoftSky: '#a3d7f5',
  projectIconSoftPeriwinkle: '#a4b4f4',
  projectIconSoftLilac: '#c2a8f0',
  projectIconSoftOrchid: '#e2adeb',
  projectIconSoftSakura: '#f5a3c7',
  projectIconSoftRosy: '#f6a2ab',
  taskTagRed: '#ed615f',
  taskTagOrange: '#eea34e',
  taskTagYellow: '#e5c744',
  taskTagGreen: '#70b568',
  taskTagBlue: '#609bd4',
  taskTagPurple: '#ab7bc6',
  taskTagGray: '#969696',
  taskTagPink: '#e79fc1',
  taskTagCoral: '#e6a08c',
  taskTagTeal: '#75bfb4',
  taskTagIndigo: '#999fdf',
  taskTagWhite: '#ffffff',
  taskTagWhiteCheck: '#525252',
  surfaceElevated: '#1E1E1E',
  homeDrawerShadow: 'rgba(0, 0, 0, 0.40)',
  surfaceTranslucent: 'rgba(18, 18, 18, 0.78)',
  surfaceTranslucentSidebar: 'rgba(10, 10, 10, 0.85)',
  chatHeaderSurface: 'rgba(18, 18, 18, 0.80)',
  edgeBlurShade: 'rgba(0, 0, 0, 0.18)',
  edgeBlurShadeLayered: 'rgba(0, 0, 0, 0.08)',
  chatHeaderDivider: 'rgba(255, 255, 255, 0.08)',
  surfaceGlassPanel: '#242424',
  surfaceListRow: '#1E1E1E',
  surfaceListExpanded: '#121212',
  activeGlyph: '#A61629',
  chatCodeSurface: '#1A1A1A',
  chatCodeBorder: '#383838',
  chatInlineCodeText: '#999999',
  syntaxKeyword: '#FF7B72',
  syntaxString: '#A5D6FF',
  syntaxComment: '#8B949E',
  syntaxNumber: '#79C0FF',
  syntaxFunction: '#D2A8FF',
  syntaxProperty: '#79C0FF',
  inputCaret: '#417CDD',
  sheetSurface: 'rgba(28, 28, 28, 0.96)',
  sheetActionSurface: '#262626',
  sheetActionBorder: '#383838',
  sheetGrabber: '#5C5C5C',
  brandSplashBackground: '#DF0C27',
  brandSplashForeground: '#FFFFFF',
  brandSplashMuted: 'rgba(255, 255, 255, 0.82)',
  betaChannelBadgeBackground: '#DF0C27',
  betaChannelBadgeForeground: '#FFFFFF',
  surfaceChip: '#2A2A2A',
  border: '#383838',
  borderTranslucent: 'rgba(56, 56, 56, 0.62)',
  borderStrong: '#8A8A8A',
  textPrimary: '#EDEDED',
  groupMentionText: '#93C5FD',
  groupMentionSelfBackground: '#3463B1',
  groupMentionSelfForeground: '#FFFFFF',
  textSecondary: '#BDBDBD',
  textTertiary: '#999999',
  textPlaceholder: '#757575',
  cta: '#EDEDED',
  ctaText: '#121212',
  statusReady: '#19D2C1',
  statusConnecting: '#BDBDBD',
  statusOffline: '#383838',
  statusUnavailable: '#8A8A8A',
  toolRunning: '#999999',
  toolDone: '#999999',
  taskDone: '#EDEDED',
  toolError: '#EDEDED',
  statusRecording: '#D91F37',
  statusAccent: '#EA6B17',
  warningFg: '#F3A115',
  quotaBarWarn: '#F3A115',
  quotaWidgetPlenty: '#2DD4BF',
  quotaBarCrit: '#EF4444',
  quotaBarSpare: '#2DD4BF',
  statusAwaiting: '#19D2C1',
  statusError: '#D91F37',
  statusDone: '#2AAE5B',
  permAutoAccent: '#417CDD',
  botUnread: '#417CDD',
  botAvatarUnreadPillBg: 'rgba(66, 66, 72, 0.71)',
  botAvatarUnreadPillFallback: 'rgba(55, 54, 60, 0.94)',
  prMerged: '#417CDD',
  errorText: '#EDEDED',
  destructive: '#f43d3f',
  sharedTaskConfirmBackground: '#ec9898',
  sharedTaskConfirmForeground: '#121212',
  errorBorder: '#8A8A8A',
  overlay: 'rgba(0, 0, 0, 0.45)',
  mediaPlayBackground: 'rgba(0, 0, 0, 0.55)',
  mediaPlayForeground: '#ffffff',
  homeListFab: '#E6E6E6',
  homeListFabBorder: '#FFFFFF',
  swipeActionPin: '#EA6B17',
  swipeActionRead: '#008579',
  swipeActionNeutral: '#636366',
  swipeActionArchive: '#3b82f6',
  swipeActionText: '#fbfbfa',
  avatarMonochromeDesaturate: '#808080',
  avatarMonochromePhotoVeil: 'rgba(6, 6, 6, 0.24)',
  avatarMonochromeMonogramVeil: 'rgba(255, 255, 255, 0.05)',
  login: loginPalettes.dark,
};

export const palettes: Record<ThemeMode, ThemeColors> = {
  light: lightColors,
  dark: darkColors,
};

export const androidWallpaperBlurTint: Record<ThemeMode, string> = {
  light: '#F9F9F9',
  dark: '#191919',
};

const accessibleStatusInks = {
  light: { positive: '#00689E', attention: '#865300', error: '#973966', awaiting: '#00685D' },
  dark: { positive: '#56B4E9', attention: '#F0AD49', error: '#EC91BF', awaiting: '#8BD6CA' },
} as const;

function accessiblePalette(mode: ThemeMode): ThemeColors {
  const { positive, attention, error, awaiting } = accessibleStatusInks[mode];
  return {
    ...palettes[mode],
    statusReady: positive,
    statusDone: positive,
    statusAccent: attention,
    warningFg: attention,
    statusAwaiting: awaiting,
    statusError: error,
    statusRecording: error,
    statusConnecting: attention,
    statusOffline: error,
    statusUnavailable: error,
    toolRunning: attention,
    toolDone: positive,
    taskDone: positive,
    toolError: error,
  };
}

const accessiblePalettes = { light: accessiblePalette('light'), dark: accessiblePalette('dark') };

export function resolveThemeColors(mode: ThemeMode, colorBlindFriendly: boolean): ThemeColors {
  return (colorBlindFriendly ? accessiblePalettes : palettes)[mode];
}

export type ReaderPaletteColors = Pick<
  ThemeColors,
  'surface' | 'surfaceElevated' | 'surfaceChip' | 'border' | 'textPrimary' | 'textSecondary' | 'textTertiary' | 'chatInlineCodeText'
>;

export const readerPalettes: Record<ReaderFixedPalette, ReaderPaletteColors> = {
  white: {
    surface: '#FFFFFF',
    surfaceElevated: '#F6F6F6',
    surfaceChip: '#EEEEEE',
    border: '#CFCFCF',
    textPrimary: '#262626',
    textSecondary: '#5A5A5A',
    textTertiary: '#5A5A5A',
    chatInlineCodeText: '#5A5A5A',
  },
  sepia: {
    surface: '#F5ECD9',
    surfaceElevated: '#EEE5D2',
    surfaceChip: '#E7DECB',
    border: '#CFC5B2',
    textPrimary: '#4A3B28',
    textSecondary: '#736552',
    textTertiary: '#736552',
    chatInlineCodeText: '#736552',
  },
  green: {
    surface: '#DCEBD9',
    surfaceElevated: '#D5E4D2',
    surfaceChip: '#CDDDCB',
    border: '#B4C4B3',
    textPrimary: '#26382A',
    textSecondary: '#526354',
    textTertiary: '#526354',
    chatInlineCodeText: '#526354',
  },
  night: {
    surface: '#17181A',
    surfaceElevated: '#1E1F21',
    surfaceChip: '#252628',
    border: '#3E3F3F',
    textPrimary: '#C8C8C4',
    textSecondary: '#9E9E9B',
    textTertiary: '#9E9E9B',
    chatInlineCodeText: '#9E9E9B',
  },
};

export interface HomeAvatarCometPalette {
  spectrum: readonly string[];
  headRim: string;
  headBloom: string;
  rimOpacity: number;
  washOpacity: number;
  headRimOpacity: number;
  headBloomOpacity: number;
}

export interface HomeAvatarRingPalette {
  comet: HomeAvatarCometPalette;
}

const HOME_AVATAR_BEAM_SPECTRUM = [
  '#32C850', '#1EB9AA', '#288CFF', '#6446FF', '#B428F0', '#F032B4', '#FF3264', '#FF7828',
] as const;

const homeAvatarRingPalettes: Record<'standard' | 'friendly', Record<ThemeMode, HomeAvatarRingPalette>> = {
  standard: {
    light: {
      comet: {
        spectrum: HOME_AVATAR_BEAM_SPECTRUM,
        headRim: '#FFFFFF', headBloom: '#FF7828',
        rimOpacity: 0.90, washOpacity: 0.56, headRimOpacity: 0.62, headBloomOpacity: 0.40,
      },
    },
    dark: {
      comet: {
        spectrum: HOME_AVATAR_BEAM_SPECTRUM,
        headRim: '#FFFFFF', headBloom: '#FF7828',
        rimOpacity: 0.94, washOpacity: 0.64, headRimOpacity: 0.68, headBloomOpacity: 0.44,
      },
    },
  },
  friendly: {
    light: {
      comet: {
        spectrum: ['#7A480A', accessibleStatusInks.light.attention, '#9B5304', '#995E05'],
        headRim: '#FFFFFF', headBloom: accessibleStatusInks.light.attention,
        rimOpacity: 0.90, washOpacity: 0.54, headRimOpacity: 0.60, headBloomOpacity: 0.38,
      },
    },
    dark: {
      comet: {
        spectrum: ['#D98B31', accessibleStatusInks.dark.attention, '#F6B734', '#FCEDAF'],
        headRim: '#FFFFFF', headBloom: accessibleStatusInks.dark.attention,
        rimOpacity: 0.94, washOpacity: 0.62, headRimOpacity: 0.66, headBloomOpacity: 0.42,
      },
    },
  },
};

export function resolveHomeAvatarRingPalette(mode: ThemeMode, colorBlindFriendly: boolean): HomeAvatarRingPalette {
  return homeAvatarRingPalettes[colorBlindFriendly ? 'friendly' : 'standard'][mode];
}

export const READING_SCALE_VALUES = { xs: 0.88, sm: 0.94, md: 1, lg: 1.12, xl: 1.25 } as const;
export type ReadingScale = keyof typeof READING_SCALE_VALUES;
export const READING_SCALES = Object.keys(READING_SCALE_VALUES) as ReadingScale[];
export const DEFAULT_READING_SCALE: ReadingScale = 'md';
export const MAX_SYSTEM_FONT_SCALE = 1.2;

export const retroKeyboardMaterials = {
  iceblue: {
    ink: '#354c55',
    secondaryInk: '#495e68',
    wellTint: 'rgba(179, 197, 201, 0.88)',
    contact: 'rgba(65, 86, 96, 0.40)',
    skirtLight: '#edf3f3',
    skirtMid: '#c0ced2',
    skirtShade: '#9aaeb5',
    skirtFoot: '#81969e',
    faceShade: '#cad7da',
    face: '#e9eff0',
    faceLight: '#f4f7f6',
    modifierTint: 'transparent',
  },
  ivory: {
    ink: '#483d30',
    secondaryInk: '#615546',
    wellTint: 'rgba(128, 111, 83, 0.52)',
    contact: 'rgba(62, 50, 33, 0.50)',
    skirtLight: '#eee4cf',
    skirtMid: '#c2b398',
    skirtShade: '#a49479',
    skirtFoot: '#8a7b62',
    faceShade: '#d2c5ad',
    face: '#e7dcc6',
    faceLight: '#f3ead6',
    modifierTint: 'rgba(116, 90, 51, 0.14)',
  },
  platinum: {
    ink: '#3d3e3b',
    secondaryInk: '#555852',
    wellTint: 'rgba(122, 122, 114, 0.63)',
    contact: 'rgba(54, 55, 49, 0.48)',
    skirtLight: '#e1e1d8',
    skirtMid: '#b9b9ae',
    skirtShade: '#97998d',
    skirtFoot: '#7c7e75',
    faceShade: '#c0c2b7',
    face: '#d9dad1',
    faceLight: '#e9eae1',
    modifierTint: 'rgba(70, 75, 60, 0.13)',
  },
  powerbook: {
    ink: '#ece5d9',
    secondaryInk: '#d0cabd',
    wellTint: 'rgba(57, 54, 57, 0.48)',
    contact: 'rgba(15, 14, 18, 0.75)',
    skirtLight: '#5c5b60',
    skirtMid: '#39383d',
    skirtShade: '#2e2c31',
    skirtFoot: '#232226',
    faceShade: '#414045',
    face: '#504e53',
    faceLight: '#626065',
    modifierTint: 'transparent',
  },
  thinkpad: {
    ink: '#e4e6df',
    secondaryInk: '#adc3cd',
    wellTint: 'rgba(33, 35, 37, 0.47)',
    contact: 'rgba(5, 8, 10, 0.85)',
    skirtLight: '#45484b',
    skirtMid: '#292b2e',
    skirtShade: '#1b1e20',
    skirtFoot: '#161819',
    faceShade: '#292b2c',
    face: '#333638',
    faceLight: '#45484a',
    modifierTint: 'transparent',
  },
  macbook: {
    ink: '#edf0ef',
    secondaryInk: '#c6cdce',
    wellTint: '#a1a3a3',
    contact: 'rgba(36, 39, 40, 0.68)',
    skirtLight: '#4a4c4d',
    skirtMid: '#313335',
    skirtShade: '#242628',
    skirtFoot: '#1c1e20',
    faceShade: '#303234',
    face: '#343638',
    faceLight: '#414345',
    modifierTint: 'transparent',
  },
} as const;

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
} as const;

export const radius = {
  micro: 4,
  control: 8,
  container: 12,
  pill: 9999,
} as const;

export const typeScale = {
  micro: 11,
  caption: 12,
  footnote: 13,
  bodySmall: 15,
  body: 16,
  bodyLarge: 17,
  subtitle: 18,
  title: 20,
  inviteTitle: 22,
  headline: 24,
  largeTitle: 30,
  hero: 40,
} as const;

export const lineHeight = {
  micro: 16,
  caption: 18,
  bodySmall: 20,
  body: 22,
  bodyRelaxed: 24,
  bodyLarge: 26,
  title: 25,
  subtitle: 26,
  listTitle: 28,
  headline: 30,
  largeTitle: 36,
  hero: 44,
} as const;

export const fontWeight = {
  regular: '400',
  medium: '500',
  semibold: '600',
  bold: '700',
} as const;

export const textStyles = {
  unreadDivider: { fontSize: typeScale.micro, lineHeight: lineHeight.micro, fontWeight: fontWeight.medium, letterSpacing: typeScale.micro * 0.08 },
  micro: { fontSize: typeScale.micro, lineHeight: lineHeight.micro },
  caption: { fontSize: typeScale.caption, lineHeight: lineHeight.caption },
  footnote: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  bodySmall: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
  body: { fontSize: typeScale.body, lineHeight: lineHeight.body },
  bodyRelaxed: { fontSize: typeScale.body, lineHeight: lineHeight.bodyRelaxed },
  bodyLarge: { fontSize: typeScale.bodyLarge, lineHeight: lineHeight.bodyLarge },
  subtitle: { fontSize: typeScale.subtitle, lineHeight: lineHeight.subtitle },
  title: { fontSize: typeScale.title, lineHeight: lineHeight.title },
  headline: { fontSize: typeScale.headline, lineHeight: lineHeight.headline },
  largeTitle: { fontSize: typeScale.largeTitle, lineHeight: lineHeight.largeTitle },
  hero: { fontSize: typeScale.hero, lineHeight: lineHeight.hero },
} as const;

export const teammateAvatarBadgeText = {
  fontSize: 9,
  lineHeight: 10,
  fontWeight: fontWeight.semibold,
} as const;

export const teammateAvatarBadgeOverflowText = {
  fontSize: 8.5,
  lineHeight: 10,
  fontWeight: fontWeight.semibold,
  letterSpacing: -0.35,
} as const;

export const teammateAvatarBadgePlusText = {
  fontSize: 7.2,
  lineHeight: 9,
  fontWeight: fontWeight.bold,
} as const;

export const iconSize = {
  xxs: 10,
  xs: 12,
  sm: 14,
  md: 16,
  lg: 18,
  action: 20,
  listGlyph: 21,
  xl: 22,
  swipeAction: 23,
  xxl: 26,
  display: 32,
  hero: 44,
  glyph: 64,
} as const;

export const iconStroke = {
  project: 1.6,
  thin: 1.75,
  regular: 2,
  medium: 2.2,
  bold: 2.5,
} as const;

export const homeAvatarRingGeometry = {
  compact: {
    inset: 0,
    cometRim: 1.75,
    washInnerOffset: 2.2,
    washInnerStroke: 2.4,
    washOuterOffset: 4.0,
    washOuterStroke: 2.6,
  },
  regular: {
    inset: 0,
    cometRim: 2.0,
    washInnerOffset: 2.8,
    washInnerStroke: 3.0,
    washOuterOffset: 5.2,
    washOuterStroke: 3.4,
  },
} as const;

export const docThumbSnippetType = {
  fontSize: 4,
  lineHeight: 6,
} as const;

export const loginColors = loginPalettes.light;

export const loginGradients = {
  radial: { centerX: 1.28, centerY: 0.07, alphaStop: 0.747, layerOpacity: 0.06 },
  linear: { fromX: 0.865, fromY: 0.858, toX: 0, toY: 1.007, layerOpacity: 0.05 },
} as const;

export const loginSizes = {
  stageWidth: 750,
  stageTallHeight: 1624,
  stageShortHeight: 1334,
  panelWidth: 680,
  panelHeight: 440,
  panelRadius: 36,
  flowHeight: 560,
  controlWidth: 540,
  controlHeight: 80,
  controlRadius: 40,
  socialSize: 80,
  socialGap: 70,
  backSize: 60,
  methodRowHeight: 100,
  methodRowRadius: 60,
  panelSocialGap: 40,
} as const;

export const motionDuration = {
  instant: 80,
  fast: 150,
  base: 200,
  enter: 250,
  exit: 150,
  spinnerCycle: 1000,
  homeAvatarBeamCycle: 3400,
  workGroupOrbit: 1100,
  workStepSweep: 2400,
  planStepBreath: 2400,
  streamWord: 500,
  sidebarTitleMarqueePerViewport: 2400,
} as const;

export const motionEasing = {
  out: [0.16, 1, 0.3, 1],
  in: [0.4, 0, 1, 1],
  move: [0.4, 0, 0.2, 1],
} as const;

export const listDisclosureMotion = {
  duration: 225,
} as const;

export const mobileDrawerSpring = {
  mass: 1,
  stiffness: 320,
  damping: 36,
  overshootClamping: true,
} as const;

export const navigationChrome = {
  target: 44,
  clear: {
    light: {
      foreground: '#000000',
      scrim: 'rgba(255, 255, 255, 0.35)',
      selected: 'rgba(0, 0, 0, 0.10)',
    },
    dark: {
      foreground: '#FFFFFF',
      scrim: 'rgba(0, 0, 0, 0.35)',
      selected: 'rgba(255, 255, 255, 0.18)',
    },
  },
  pageTint: {
    light: '#FFFFFCB3',
    dark: '#1E1E1EB3',
  },
} as const;

export const projectIconGradientStops = {
  'light': {
    'gradient-sunset': [
      '#ff7a1a',
      '#ff2d87'
    ],
    'gradient-glow': [
      '#ffa64d',
      '#ff5c8a',
      '#c86bff'
    ],
    'gradient-grape': [
      '#7b3dff',
      '#ff4fa8'
    ],
    'gradient-ocean': [
      '#2563ff',
      '#12c8a0'
    ],
    'gradient-forest': [
      '#1f6f6a',
      '#8fd16a'
    ],
    'gradient-lime': [
      '#9ccf00',
      '#0fb989'
    ],
    'gradient-rainbow': [
      '#ff4d6d',
      '#ffb02e',
      '#2ecf8b',
      '#3a7bff'
    ],
    'gradient-holo': [
      '#2fd3f5',
      '#8a7dff',
      '#ff6fd8',
      '#ffb84d'
    ],
    'gradient-polar': [
      '#1fd17a',
      '#1fb6ff',
      '#6a5cff',
      '#e04dff'
    ],
    'gradient-tropic': [
      '#ff4f7b',
      '#ffc61a',
      '#16c9a0'
    ]
  },
  'dark': {
    'gradient-sunset': [
      '#ff7a1a',
      '#ff2d87'
    ],
    'gradient-glow': [
      '#ffa64d',
      '#ff5c8a',
      '#c86bff'
    ],
    'gradient-grape': [
      '#8e5cff',
      '#ff5fb2'
    ],
    'gradient-ocean': [
      '#4a82ff',
      '#1fd3ab'
    ],
    'gradient-forest': [
      '#3fa596',
      '#a6e07f'
    ],
    'gradient-lime': [
      '#b6e000',
      '#19d39b'
    ],
    'gradient-rainbow': [
      '#ff5c7a',
      '#ffbb40',
      '#3ad897',
      '#5a8fff'
    ],
    'gradient-holo': [
      '#4fdcf8',
      '#9d92ff',
      '#ff85de',
      '#ffc266'
    ],
    'gradient-polar': [
      '#2fdc88',
      '#33c0ff',
      '#8478ff',
      '#e86bff'
    ],
    'gradient-tropic': [
      '#ff6a8e',
      '#ffd040',
      '#24d6ad'
    ]
  }
} as const;
