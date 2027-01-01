declare const MAIN_WINDOW_VITE_DEV_SERVER_URL: string;
declare const MAIN_WINDOW_VITE_NAME: string;
declare const __CINDY_MANAGED_RELEASE__: import('./src/main/releaseHandoverCore.js').ReleasePin | null;
declare const __CINDY_PACKAGED_HANDOVER__: import('./src/main/hostHandoverSwitchCore.js').PackagedHandover | null;

declare module 'electron-squirrel-startup' {
  const started: boolean;
  export default started;
}

// Side-effect font CSS packages (required by TS 7 noUncheckedSideEffectImports default).
declare module '@fontsource-variable/inter';
declare module '@fontsource-variable/jetbrains-mono';
declare module 'harmonyos-sans-sc-webfont-splitted';

interface ElectronAPI {
  platform: string;
  windowMinimize: () => void;
  windowMaximize: () => void;
  windowClose: () => void;
  anySessionInTurn: () => Promise<boolean>;
  safeStorageStore: (key: string, value: string) => Promise<boolean>;
  safeStorageRead: (key: string) => Promise<string | null>;
  safeStorageRemove: (key: string) => Promise<void>;
  openFeishuOAuth: (authUrl: string, expectedState: string) => Promise<{ code: string } | { error: string }>;
}

interface Window {
  electronAPI: ElectronAPI;
}
