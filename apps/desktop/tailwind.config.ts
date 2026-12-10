import type { Config } from 'tailwindcss';

// BEGIN GENERATED DS-8: tailwind
const TAILWIND_FONT_SIZE: Record<string, string | [string, { lineHeight: string }]> = {
  "10": "var(--text-10)",
  "11": "var(--text-11)",
  "12": "var(--text-12)",
  "13": "var(--text-13)",
  "14": "var(--text-14)",
  "15": "var(--text-15)",
  "16": "var(--text-16)",
  "18": "var(--text-18)",
  "20": "var(--text-20)",
  "24": "var(--text-24)",
  "28": "var(--text-28)",
  "xs": [
    "var(--text-xs)",
    {
      "lineHeight": "var(--text-xs-line-height)"
    }
  ],
  "sm": [
    "var(--text-sm)",
    {
      "lineHeight": "var(--text-sm-line-height)"
    }
  ],
  "base": [
    "var(--text-base)",
    {
      "lineHeight": "var(--text-base-line-height)"
    }
  ],
  "lg": [
    "var(--text-lg)",
    {
      "lineHeight": "var(--text-lg-line-height)"
    }
  ],
  "xl": [
    "var(--text-xl)",
    {
      "lineHeight": "var(--text-xl-line-height)"
    }
  ],
  "2xl": [
    "var(--text-2xl)",
    {
      "lineHeight": "var(--text-2xl-line-height)"
    }
  ],
  "3xl": [
    "var(--text-3xl)",
    {
      "lineHeight": "var(--text-3xl-line-height)"
    }
  ],
  "4xl": [
    "var(--text-4xl)",
    {
      "lineHeight": "var(--text-4xl-line-height)"
    }
  ],
  "5xl": [
    "var(--text-5xl)",
    {
      "lineHeight": "var(--text-5xl-line-height)"
    }
  ]
};
const TAILWIND_SPACING = {
  "0": "var(--space-0)",
  "1": "var(--space-1)",
  "2": "var(--space-2)",
  "3": "var(--space-3)",
  "4": "var(--space-4)",
  "5": "var(--space-5)",
  "6": "var(--space-6)",
  "7": "var(--space-7)",
  "8": "var(--space-8)",
  "9": "var(--space-9)",
  "10": "var(--space-10)",
  "11": "var(--space-11)",
  "12": "var(--space-12)",
  "14": "var(--space-14)",
  "16": "var(--space-16)",
  "20": "var(--space-20)",
  "24": "var(--space-24)",
  "28": "var(--space-28)",
  "32": "var(--space-32)",
  "36": "var(--space-36)",
  "40": "var(--space-40)",
  "44": "var(--space-44)",
  "48": "var(--space-48)",
  "52": "var(--space-52)",
  "56": "var(--space-56)",
  "60": "var(--space-60)",
  "64": "var(--space-64)",
  "72": "var(--space-72)",
  "80": "var(--space-80)",
  "96": "var(--space-96)",
  "px": "var(--space-px)",
  "0.5": "var(--space-0_5)",
  "1.5": "var(--space-1_5)",
  "2.5": "var(--space-2_5)",
  "3.5": "var(--space-3_5)"
};
const TAILWIND_RADIUS = {
  "none": "var(--radius-none)",
  "DEFAULT": "var(--radius-default)",
  "xl": "var(--radius-xl)",
  "2xl": "var(--radius-2xl)",
  "3xl": "var(--radius-3xl)",
  "full": "var(--radius-full)",
  "lg": "var(--radius)",
  "md": "calc(var(--radius) - var(--radius-offset-md))",
  "sm": "calc(var(--radius) - var(--radius-offset-sm))"
};
const TAILWIND_FONT_WEIGHT = {
  "normal": "var(--font-weight-normal)",
  "medium": "var(--font-weight-medium)",
  "semibold": "var(--font-weight-semibold)"
};
const TAILWIND_Z_INDEX = {
  "below": "var(--z-below)",
  "raised": "var(--z-raised)",
  "page-float": "var(--z-page-float)",
  "page-overlay": "var(--z-page-overlay)",
  "page-top": "var(--z-page-top)",
  "float": "var(--z-float)",
  "float-top": "var(--z-float-top)",
  "fullscreen": "var(--z-fullscreen)",
  "modal": "var(--z-modal)",
  "modal-raised": "var(--z-modal-raised)",
  "modal-nested": "var(--z-modal-nested)",
  "dropdown": "var(--z-dropdown)",
  "tooltip": "var(--z-tooltip)",
  "modal-popover-nested": "var(--z-modal-popover-nested)",
  "modal-blocking": "var(--z-modal-blocking)",
  "toast": "var(--z-toast)",
  "toast-top": "var(--z-toast-top)",
  "blocking-gate": "var(--z-blocking-gate)"
};
const MOTION_CSS = {
  "instant": "var(--motion-instant, 80ms)",
  "fast": "var(--motion-fast, 150ms)",
  "base": "var(--motion-base, 200ms)",
  "enter": "var(--motion-enter, 250ms)",
  "exit": "var(--motion-exit, 150ms)",
  "spring-fast": "var(--motion-spring-fast, 280ms)",
  "spring-base": "var(--motion-spring-base, 360ms)",
  "spring-slow": "var(--motion-spring-slow, 300ms)",
  "spinner-cycle": "var(--motion-spinner-cycle, 1000ms)",
  "stream-word": "var(--motion-stream-word, 500ms)",
  "sidebar-title-marquee-per-viewport": "var(--motion-sidebar-title-marquee-per-viewport, 2400ms)",
  "ease-out": "var(--motion-ease-out, cubic-bezier(0.16, 1, 0.3, 1))",
  "ease-in": "var(--motion-ease-in, cubic-bezier(0.4, 0, 1, 1))",
  "ease-move": "var(--motion-ease-move, cubic-bezier(0.4, 0, 0.2, 1))",
  "ease-spring-snappy": "var(--motion-ease-spring-snappy, cubic-bezier(0.22, 1.16, 0.36, 1))",
  "ease-spring-bouncy": "var(--motion-ease-spring-bouncy, cubic-bezier(0.22, 1.28, 0.36, 1))",
  "ease-spring-smooth": "var(--motion-ease-spring-smooth, cubic-bezier(0.22, 1, 0.36, 1))"
};
// END GENERATED DS-8: tailwind

function hslVar(name: string): string {
  const color = `hsl(var(--${name}))`;
  const withOpacity = ({ opacityValue }: { opacityValue?: string } = {}) =>
    opacityValue === undefined || opacityValue.startsWith('var(')
      ? color
      : `color-mix(in srgb, ${color} calc(${opacityValue} * 100%), transparent)`;
  return withOpacity as unknown as string;
}

const config: Config = {
  darkMode: 'class',
  content: ['./src/renderer/**/*.{ts,tsx,html}'],
  theme: {
    extend: {
      colors: {
        background: hslVar('background'),
        foreground: hslVar('foreground'),
        muted: {
          DEFAULT: hslVar('muted'),
          foreground: hslVar('muted-foreground'),
        },
        border: hslVar('border'),
        input: hslVar('input'),
        ring: hslVar('ring'),
        primary: {
          DEFAULT: hslVar('primary'),
          foreground: hslVar('primary-foreground'),
        },
        secondary: {
          DEFAULT: hslVar('secondary'),
          foreground: hslVar('secondary-foreground'),
        },
        accent: {
          DEFAULT: hslVar('accent'),
          foreground: hslVar('accent-foreground'),
        },
        popover: {
          DEFAULT: hslVar('popover'),
          foreground: hslVar('popover-foreground'),
        },
        titlebar: {
          DEFAULT: hslVar('titlebar'),
          border: hslVar('titlebar-border'),
          icon: hslVar('titlebar-icon'),
          'button-hover': hslVar('titlebar-button-hover'),
          'control-hover': hslVar('titlebar-control-hover'),
        },
        sidebar: {
          DEFAULT: hslVar('sidebar'),
          border: hslVar('sidebar-border'),
          'item-hover': hslVar('sidebar-item-hover'),
          'item-active': hslVar('sidebar-item-active'),
          'search-bg': hslVar('sidebar-search-bg'),
          muted: hslVar('sidebar-muted'),
          'action-icon': hslVar('sidebar-action-icon'),
        },
        'content-area': hslVar('content-area'),
        'welcome-text': hslVar('welcome-text'),
        'search-match': {
          bg: hslVar('search-match-bg'),
          fg: hslVar('search-match-fg'),
        },
      },
      fontFamily: {
        mono: ['var(--app-font-code, var(--app-font-code-default))'],
      },
      fontSize: TAILWIND_FONT_SIZE,
      spacing: TAILWIND_SPACING,
      borderRadius: TAILWIND_RADIUS,
      fontWeight: TAILWIND_FONT_WEIGHT,
      zIndex: TAILWIND_Z_INDEX,
      transitionDuration: { DEFAULT: MOTION_CSS.fast },
      transitionTimingFunction: { DEFAULT: MOTION_CSS['ease-move'] },
      lineClamp: {
        10: '10',
      },
      keyframes: {
        'float-in': {
          from: { opacity: '0', transform: 'translateY(-4px) scale(0.94)' },
          to: { opacity: '1', transform: 'translateY(0) scale(1)' },
        },
        'float-out': {
          from: { opacity: '1', transform: 'scale(1)' },
          to: { opacity: '0', transform: 'scale(0.94)' },
        },
        'fade-in': {
          from: { opacity: '0', transform: 'scale(0.94)' },
          to: { opacity: '1', transform: 'scale(1)' },
        },
        'confirm-overlay-in': {
          from: { opacity: '0' },
          to: { opacity: '1' },
        },
        'confirm-overlay-out': {
          from: { opacity: '1' },
          to: { opacity: '0' },
        },
        'confirm-content-in': {
          from: { opacity: '0', transform: 'translate(-50%, -50%) translateY(8px) scale(0.92)' },
          to: { opacity: '1', transform: 'translate(-50%, -50%) translateY(0) scale(1)' },
        },
        'confirm-content-out': {
          from: { opacity: '1', transform: 'translate(-50%, -50%) scale(1)' },
          to: { opacity: '0', transform: 'translate(-50%, -50%) scale(0.94)' },
        },
        'confirm-content-layout-in': {
          from: { opacity: '0', transform: 'translateY(8px) scale(0.92)' },
          to: { opacity: '1', transform: 'translateY(0) scale(1)' },
        },
        'confirm-content-layout-out': {
          from: { opacity: '1', transform: 'scale(1)' },
          to: { opacity: '0', transform: 'scale(0.94)' },
        },
      },
      animation: {
        spinner: `spin ${MOTION_CSS['spinner-cycle']} linear infinite`,
        'float-in':
          `float-in ${MOTION_CSS['spring-base']} ${MOTION_CSS['ease-spring-bouncy']}`,
        'float-out':
          `float-out ${MOTION_CSS['exit']} ${MOTION_CSS['ease-in']} forwards`,
        'fade-in':
          `fade-in ${MOTION_CSS['spring-fast']} ${MOTION_CSS['ease-spring-snappy']}`,
        'confirm-overlay-in':
          `confirm-overlay-in ${MOTION_CSS['enter']} cubic-bezier(0, 0, 0.2, 1)`,
        'confirm-overlay-out':
          `confirm-overlay-out ${MOTION_CSS['exit']} cubic-bezier(0.4, 0, 1, 1)`,
        'confirm-content-in':
          `confirm-content-in ${MOTION_CSS['spring-base']} ${MOTION_CSS['ease-spring-bouncy']}`,
        'confirm-content-out':
          `confirm-content-out ${MOTION_CSS['exit']} cubic-bezier(0.4, 0, 1, 1)`,
        'confirm-content-layout-in':
          `confirm-content-layout-in ${MOTION_CSS['spring-base']} ${MOTION_CSS['ease-spring-bouncy']}`,
        'confirm-content-layout-out':
          `confirm-content-layout-out ${MOTION_CSS['exit']} cubic-bezier(0.4, 0, 1, 1)`,
      },
    },
  },
  plugins: [],
};

export default config;
