export interface WebhookAccountEndpoint {
  id: string;
  url: string;
  scheduleId: string;
  scheduleName: string | null;
  deviceId: string;
  deviceName: string | null;
  currentDevice: boolean;
  status: 'active' | 'suspended';
  lastReceivedAt: string | null;
}

export interface WebhookAccountOverview {
  used: number;
  limit: number;
  endpoints: WebhookAccountEndpoint[];
}
