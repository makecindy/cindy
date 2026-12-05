/**
 * 设备终端窗口：从「我的设备」点「终端」，在一扇独立窗口里用这台电脑的 OpenSSH 运行
 * `ssh <别名>` 连到那台设备。别名就是设备详情里 SSH 一行显示的 `ssh cindy-…`，由
 * main 按设备查出（ssh-access 控制端），界面只传设备 ID，不传命令或别名。
 *
 * 窗口复用辅助窗口的统一生命周期（预热、隐藏复用、双阶段就绪）；每台设备一扇，
 * 关窗即结束这次 SSH 会话。本机功能，不进 device-link 白名单。
 */

export const DEVICE_TERMINAL = {
  /** 主窗口 → main：为某台设备打开（或聚焦）终端窗口。 */
  OPEN: 'device-terminal:open',
  /** 终端窗口 → main：读当前绑定的设备。 */
  STATE: 'device-terminal:state',
  READY: 'device-terminal:ready',
  PRESENTED: 'device-terminal:presented',
  /** 终端窗口 → main：按当前尺寸（重新）启动 ssh。 */
  START: 'device-terminal:start',
  WRITE: 'device-terminal:write',
  RESIZE: 'device-terminal:resize',
  /** main → 终端窗口：绑定的设备或会话代号变了（含解绑为 null）。 */
  ACTIVE: 'device-terminal:active',
  LOCALE: 'device-terminal:locale',
  DATA: 'device-terminal:data',
  EXIT: 'device-terminal:exit',
} as const;

export interface DeviceTerminalTarget {
  deviceId: string;
  /** 设备列表里显示的名字，只用于窗口标题。 */
  name: string;
}

export interface DeviceTerminalSnapshot {
  /** 每次绑定新设备递增；迟到的输出、退出与请求按它丢弃。 */
  generation: number;
  target: (DeviceTerminalTarget & { alias: string }) | null;
}

export interface DeviceTerminalExit {
  code: number | null;
  signal: string | null;
}

/** 启动失败的原因：别名还不可用、本机没有 ssh、或进程起不来。 */
export type DeviceTerminalStartError = 'SSH_NOT_READY' | 'SSH_NOT_FOUND' | 'SPAWN_FAILED';

/** 终端窗口专用 preload 暴露的能力；主窗口只有 `openDeviceTerminal`。 */
export interface DeviceTerminalApi {
  state(): Promise<DeviceTerminalSnapshot>;
  rendererReady(): Promise<void>;
  presentationReady(): Promise<void>;
  start(generation: number, cols: number, rows: number): Promise<void>;
  write(generation: number, data: string): void;
  resize(generation: number, cols: number, rows: number): void;
  onActive(cb: (snapshot: DeviceTerminalSnapshot) => void): () => void;
  onLocale(cb: (locale: string) => void): () => void;
  onData(cb: (payload: { generation: number; chunk: string }) => void): () => void;
  onExit(cb: (payload: { generation: number; exit: DeviceTerminalExit }) => void): () => void;
}
