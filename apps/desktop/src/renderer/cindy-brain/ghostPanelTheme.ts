import { invokeWebviewAsync } from '@/lib/webviewCall';

const GHOST_THEME_TOKENS = [
  '--panel-bg',
  '--surface',
  '--surface-elevated',
  '--surface-chip',
  '--border-default',
  '--text-primary',
  '--text-secondary',
  '--text-tertiary',
  '--text-placeholder',
  '--accent-soft',
  '--accent-cta-bg',
  '--accent-pure-cta-fg',
  '--error-bg',
  '--error-border',
  '--error-fg',
  '--status-success',
  '--status-bar-accent',
  '--focus-ring',
  '--focus-ring-soft',
  '--msg-scrollbar',
  '--msg-scrollbar-hover',
  '--motion-fast',
  '--motion-ease-out',
  '--slider-track',
  '--slider-fill',
  '--slider-thumb',
  '--slider-thumb-shadow',
  '--motion-spinner-cycle',
  '--msg-tool-card-bg',
  '--msg-tool-card-border',
  '--msg-tool-card-text',
  '--msg-tool-card-chevron',
  '--text-secondary-mid',
  '--settings-theme-card-bg',
] as const;

const GHOST_FONT_STACK = `Inter, system-ui, -apple-system, "Segoe UI", sans-serif`;

const GHOST_SETTINGS_PLACEHOLDER_CSS =
  'input::placeholder, textarea::placeholder { color: var(--text-placeholder); opacity: 0.45; font-weight: 400; }';

export function isSafeGhostThemeValue(value: string): boolean {
  return !/[<>{}@;\\]/.test(value);
}

export function readHostColorScheme(): 'light' | 'dark' {
  const scheme = getComputedStyle(document.documentElement).colorScheme?.trim();
  if (scheme === 'light' || scheme === 'dark') return scheme;
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
}

export function buildGhostThemeVarsBlock(): string {
  const style = getComputedStyle(document.documentElement);
  const vars = GHOST_THEME_TOKENS.map((token) => {
    const value = style.getPropertyValue(token).trim();
    return value && isSafeGhostThemeValue(value) ? `${token}: ${value};` : '';
  })
    .filter(Boolean)
    .join(' ');
  return `:root { color-scheme: ${readHostColorScheme()}; ${vars} }`;
}

export function buildGhostThemeCss(): string {
  return buildGhostCanvasThemeCss('background');
}

function buildGhostCanvasThemeCss(backgroundProperty: 'background' | 'background-color'): string {
  return [
    buildGhostThemeVarsBlock(),
    `body { margin: 0; ${backgroundProperty}: var(--panel-bg, var(--surface)); color: var(--text-primary); font-family: ${GHOST_FONT_STACK}; font-size: 13px; }`,
  ].join('\n');
}

export function isHostCanvasImageBacked(root: HTMLElement = document.documentElement): boolean {
  return root.dataset.wallpaperActive === 'true' || root.dataset.desktopBackground === 'true';
}

export function buildGhostMainViewThemeCss(): string {
  const css = buildGhostCanvasThemeCss('background-color');
  if (!isHostCanvasImageBacked()) return css;
  return `${css}\nhtml, body { background-color: transparent !important; }`;
}

export function buildGhostSettingsThemeCss(): string {
  return [
    buildGhostThemeVarsBlock(),
    `body { margin: 0; background: var(--settings-theme-card-bg, var(--surface)); color: var(--text-primary); font-family: ${GHOST_FONT_STACK}; font-size: 13px; }`,
    GHOST_SETTINGS_PLACEHOLDER_CSS,
  ].join('\n');
}

export function buildGhostPluginSettingsThemeCss(): string {
  return [
    buildGhostThemeVarsBlock(),
    ':where(html, body) { background-color: transparent; }',
    `body { margin: 0; color: var(--text-primary); font-family: ${GHOST_FONT_STACK}; font-size: 13px; }`,
    GHOST_SETTINGS_PLACEHOLDER_CSS,
  ].join('\n');
}

export function observeHostTheme(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'style', 'data-theme', 'data-wallpaper-active', 'data-desktop-background'],
  });
  return () => observer.disconnect();
}

export interface ThemeInjectableWebview {
  insertCSS(css: string): Promise<string>;
  removeInsertedCSS(key: string): Promise<void>;
}

export function createGhostThemeInjector(
  webview: ThemeInjectableWebview,
  buildCss: () => string = buildGhostThemeCss,
): { inject(): void; onDomReady(): void; dispose(): void } {
  let disposed = false;
  const createDocumentState = () => ({ cssKey: null as string | null, lastCss: '', requestId: 0 });
  let documentState = createDocumentState();
  const removeCss = (key: string) => {
    void invokeWebviewAsync(() => webview.removeInsertedCSS(key)).catch(() => {});
  };
  const inject = () => {
    if (disposed) return;
    const css = buildCss();
    const state = documentState;
    if (css === state.lastCss) return;
    state.lastCss = css;
    const requestId = ++state.requestId;
    void invokeWebviewAsync(() => webview.insertCSS(css))
      .then((key) => {
        if (disposed || documentState !== state) return;
        if (requestId !== state.requestId) {
          if (key !== state.cssKey) removeCss(key);
          return;
        }
        const previousKey = state.cssKey;
        state.cssKey = key;
        if (previousKey && previousKey !== key) removeCss(previousKey);
      })
      .catch(() => {
        if (!disposed && documentState === state && requestId === state.requestId) state.lastCss = '';
      });
  };
  return {
    inject,
    onDomReady: () => {
      documentState = createDocumentState();
      inject();
    },
    dispose: () => {
      disposed = true;
    },
  };
}
