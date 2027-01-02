import type { EnsureReadyErrorCode } from './fatalDialogPolicy';

export interface LocalDbSlimmingResult {
  handled: boolean;
  originalDatabaseReady: boolean;
}

export interface LocalDbHostUi {
  isPackaged(): boolean;
  prepareBetaRecovery?: (file: string, writer: boolean) => Promise<void>;
  isSoleDesktop?: (profile: string) => boolean;
  ownerDatabaseReady?: (file: string) => void;
  reportFatal(title: string, detail: string, code: EnsureReadyErrorCode): void;
  broadcast(channel: string, payload: unknown): void;
  exitApp(code: number): void;
  showMessageBoxSync(options: { buttons: string[]; defaultId?: number; cancelId?: number }): number;
  showInfo(title: string, message: string): void;
  runStartupSlimming?: (args: {
    dbFilePath: string;
    ownerId: string;
    leaseKind: 'reader' | 'writer';
    userDataDir: string;
  }) => Promise<{ handled: boolean; originalDatabaseReady: boolean }>;
}

const headlessUi: LocalDbHostUi = {
  isPackaged: () => false,
  reportFatal: (title, detail, code) => {
    console.error(`[localDb] ${code}: ${title} — ${detail}`);
  },
  broadcast: () => {},
  showMessageBoxSync: (options) => options.cancelId ?? options.defaultId ?? 0,
  showInfo: (title, message) => {
    console.error(`[localDb] ${title} — ${message}`);
  },
  exitApp: (code) => {
    process.exitCode = code;
  },
};

let ui: LocalDbHostUi = headlessUi;

export function configureLocalDbHostUi(next: LocalDbHostUi): void {
  ui = next;
}

export function localDbHostUi(): LocalDbHostUi {
  return ui;
}
