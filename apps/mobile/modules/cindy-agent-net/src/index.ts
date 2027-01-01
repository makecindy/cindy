import { requireOptionalNativeModule } from 'expo-modules-core';

export interface AgentNetNativeModule {
  create(options: string): Promise<string>;
  command(id: string, command: string): Promise<string>;
  destroy(id: string): Promise<void>;
  wait?(id: string, maxMs: number): Promise<boolean>;
  io?(id: string, input: Uint8Array, waitMs: number, kick: boolean): Promise<Uint8Array>;
  kick?(id: string): void;
  beginNotificationScope?(): string;
  notificationScope?(): string | null;
  openNotification?(link: string): string | null;
  configureNotifications?(ticket: string, raw: string): Promise<void>;
  startLan?(port: number, txt: string): Promise<string>;
  updateLan?(id: string, txt: string): Promise<void>;
  withdrawLan?(id: string): Promise<void>;
  stopLan?(id: string): Promise<void>;
  networkInterfaceType?(): string | null;
  localIpAddresses?(): Promise<string[]>;
  resolveHost?(host: string): Promise<string | null>;
  addListener(event: 'onLanService', listener: (event: { id: string; port: number; addresses: string[]; txt: Record<string, string> }) => void): { remove(): void };
}
export const agentNetNative = requireOptionalNativeModule<AgentNetNativeModule>('CindyAgentNet');
