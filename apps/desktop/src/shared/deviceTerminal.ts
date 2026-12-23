export const DEVICE_TERMINAL = {
  OPEN: 'device-terminal:open',
  STATE: 'device-terminal:state',
  READY: 'device-terminal:ready',
  PRESENTED: 'device-terminal:presented',
  START: 'device-terminal:start',
  WRITE: 'device-terminal:write',
  RESIZE: 'device-terminal:resize',
  ACTIVE: 'device-terminal:active',
  LOCALE: 'device-terminal:locale',
  DATA: 'device-terminal:data',
  EXIT: 'device-terminal:exit',
  STOP: 'device-terminal:stop',
} as const;

export const DEVICE_TERMINAL_RECOVERY_GRACE_MS = 60_000;
export const DEVICE_TERMINAL_OUTPUT_BUFFER_BYTES = 256 * 1024;
export const DEVICE_TERMINAL_TMUX_MISSING_MARKER = '\u001b]777;CINDY_TMUX_MISSING\u0007';

export interface DeviceTerminalTarget {
  deviceId: string;
  name: string;
}

export interface DeviceTerminalSnapshot {
  generation: number;
  target: (DeviceTerminalTarget & { alias: string }) | null;
  tmuxScope?: string;
}

export interface DeviceTerminalExit {
  code: number | null;
  signal: string | null;
}

export type DeviceTerminalStartError = 'SSH_NOT_READY' | 'SSH_NOT_FOUND' | 'SPAWN_FAILED';

export interface DeviceTerminalApi {
  state(): Promise<DeviceTerminalSnapshot>;
  rendererReady(): Promise<void>;
  presentationReady(): Promise<void>;
  start(generation: number, cols: number, rows: number, tmuxRetain?: boolean): Promise<void>;
  write(generation: number, data: string): void;
  resize(generation: number, cols: number, rows: number): void;
  onActive(cb: (snapshot: DeviceTerminalSnapshot) => void): () => void;
  onLocale(cb: (locale: string) => void): () => void;
  onData(cb: (payload: { generation: number; chunk: string }) => void): () => void;
  onExit(cb: (payload: { generation: number; exit: DeviceTerminalExit }) => void): () => void;
}
