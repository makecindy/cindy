export type ShellId =
  | 'auto'
  | 'zsh'
  | 'bash'
  | 'fish'
  | 'sh'
  | 'pwsh'
  | 'powershell'
  | 'cmd'
  | 'gitbash'
  | 'wsl';

export interface AvailableShell {
  id: Exclude<ShellId, 'auto'>;
  command: string;
  displayName: string;
  isAutoDetectTarget: boolean;
}

export interface TerminalCreateParams {
  id: string;
  cwd: string;
  cols?: number;
  rows?: number;
  shellPref?: ShellId | null;
}

export interface TerminalCreateResult {
  shellId: Exclude<ShellId, 'auto'>;
  shellDisplayName: string;
  pid: number;
  generation?: string;
  cols?: number;
  rows?: number;
}

export interface TerminalExitInfo {
  code: number | null;
  signal: string | null;
}

export interface TerminalDataEvent {
  id: string;
  chunk: string;
  generation?: string;
  sequence?: number;
}

export interface TerminalExitEvent {
  id: string;
  exit: TerminalExitInfo;
  generation?: string;
}

export interface TerminalReplayPage {
  generation: string;
  chunks: Array<{ sequence: number; data: string }>;
  cursor: number;
  hasMore: boolean;
  resetRequired: boolean;
  exit: TerminalExitInfo | null;
  session?: TerminalCreateResult & { cols: number; rows: number };
}

export interface TerminalBridge {
  create(params: TerminalCreateParams): Promise<TerminalCreateResult>;
  write(id: string, data: string): Promise<void>;
  resize(id: string, cols: number, rows: number): Promise<void>;
  dispose(id: string): Promise<void>;
  restart(id: string): Promise<TerminalCreateResult>;
  read(id: string, cursor?: number, generation?: string, reattach?: boolean): Promise<TerminalReplayPage>;
  listAvailableShells(): Promise<AvailableShell[]>;
  getDefaultShellPref(): Promise<ShellId>;
  setDefaultShellPref(value: ShellId): Promise<void>;
  onData(callback: (event: TerminalDataEvent) => void): () => void;
  onExit(callback: (event: TerminalExitEvent) => void): () => void;
  onRecover?(callback: (event: { id: string }) => void): () => void;
}
