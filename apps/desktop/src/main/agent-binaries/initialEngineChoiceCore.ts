export type LocalEngineChoiceKind = 'claude-code' | 'codex';

export interface InitialEngineChoicePromptOptions {
  message: string;
  detail: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
}

export interface InitialEngineChoicePorts {
  isQuitting(): boolean;
  needsChoice(): boolean;
  isUnattended(): boolean;
  isWindows: boolean;
  userDataPath(): string;
  translate(key: string): string;
  showPrompt(options: InitialEngineChoicePromptOptions): Promise<number>;
  showWarning(message: string): Promise<void>;
  chooseEngineRoot(): Promise<string | undefined>;
  chooseWindowsLocalEngine(kind: LocalEngineChoiceKind): Promise<{ path?: string }>;
  onWindowsLocalEngineError(kind: LocalEngineChoiceKind, error: unknown): void;
  selectInitialEngineRoot(directory: string): void;
  syncEngineRootProcessMarkers(): void;
  onEngineRootError(): void;
}

export function createInitialEngineChoiceRunner(ports: InitialEngineChoicePorts) {
  let inFlight: Promise<boolean> | null = null;

  const useDefaultEngineRoot = (): void => {
    try {
      ports.selectInitialEngineRoot('');
      ports.syncEngineRootProcessMarkers();
    } catch {
      ports.onEngineRootError();
    }
  };

  const run = async (assertTrustedRenderer: () => void): Promise<boolean> => {
    const localChoices = ports.isWindows
      ? ['Claude Code', 'Codex'].map(name => name + ' — ' + ports.translate('settings.about.storage.localEngine'))
      : [];
    const selected = new Map<LocalEngineChoiceKind, string>();

    while (!ports.isQuitting() && ports.needsChoice()) {
      const choice = await ports.showPrompt({
        message: ports.translate('settings.about.storage.engineRoot'),
        detail: [ports.userDataPath(), ...selected.values()].join('\n'),
        buttons: [
          ports.translate('settings.about.storage.projectsRootDefault'),
          ports.translate('settings.about.storage.taskExportDirectoryChoose'),
          ...localChoices,
        ],
        defaultId: 0,
        cancelId: 0,
      });
      if (ports.isQuitting()) return false;

      if (choice >= 2 && localChoices.length) {
        assertTrustedRenderer();
        const kind: LocalEngineChoiceKind = choice === 2 ? 'claude-code' : 'codex';
        try {
          const source = await ports.chooseWindowsLocalEngine(kind);
          if (ports.isQuitting()) return false;
          if (source.path) selected.set(kind, source.path);
        } catch (error) {
          ports.onWindowsLocalEngineError(kind, error);
          if (ports.isQuitting()) return false;
          await ports.showWarning(ports.translate('settings.about.storage.localEngineError'));
        }
        continue;
      }

      const directory = choice === 1 ? await ports.chooseEngineRoot() : '';
      if (ports.isQuitting()) return false;
      if (directory === undefined) continue;

      try {
        ports.selectInitialEngineRoot(directory);
        ports.syncEngineRootProcessMarkers();
        break;
      } catch {
        ports.onEngineRootError();
        if (ports.isQuitting()) return false;
        await ports.showWarning(ports.translate('settings.about.storage.engineRootError'));
        if (!directory) break;
      }
    }

    return !ports.isQuitting();
  };

  return {
    ensure(assertTrustedRenderer: () => void): Promise<boolean> {
      if (ports.isQuitting()) return Promise.resolve(false);
      if (!ports.needsChoice()) return Promise.resolve(true);
      if (ports.isUnattended()) {
        useDefaultEngineRoot();
        return Promise.resolve(true);
      }
      if (!inFlight) {
        inFlight = run(assertTrustedRenderer).finally(() => {
          inFlight = null;
        });
      }
      return inFlight;
    },
  };
}
