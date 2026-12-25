import type { SchedulerDesktopDeviceSnapshot } from './deviceSnapshot';
import type { ImSchedulerFrame } from '@cindy/device-link';

export type SchedulerRelayStatus = 'online' | 'offline';

export type SchedulerTransportEvent =
  | { type: 'relay-status'; status: SchedulerRelayStatus }
  | { type: 'ownership'; owner: boolean }
  | {
      type: 'snapshot';
      snapshot: SchedulerDesktopDeviceSnapshot | null;
      accountGeneration?: string;
      requestId?: string;
    }
  | { type: 'peer-presence'; deviceId: string; platform: string; online: boolean }
  | { type: 'push'; sourceDeviceId: string; payload: unknown };

export interface SchedulerTransport {
  readonly selfDeviceId: string;
  readonly platform: string;
  getStatus(): SchedulerRelayStatus;
  isOwner(): boolean;
  subscribe(listener: (event: SchedulerTransportEvent) => void): () => void;
  sendPush(peerDeviceId: string, payload: ImSchedulerFrame): void;
  requestSnapshot: (accountGeneration: string, requestId: string) => void | Promise<void>;
}
