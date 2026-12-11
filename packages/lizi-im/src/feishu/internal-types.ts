export type FeishuConnectionStatus =
  'idle' | 'testing' | 'connected' | 'reconnecting' | 'conflict' | 'error';

export interface FeishuStatusUpdate {
  status: FeishuConnectionStatus;
  error?: string;
  botAppId: string | null;
  ownerOpenId: string | null;
}

export type ConnectVerdict =
  { kind: 'connected' } | { kind: 'conflict' } | { kind: 'error'; message: string };

export interface FeishuPublicState {
  status: FeishuConnectionStatus;
  appId: string | null;
  appSecret: string | null;
  hasSecret: boolean;
  ownerOpenId: string | null;
  error?: string;
  lifecycleAnnouncement: boolean;
  service: FeishuService;
}

export type FeishuService = 'feishu' | 'lark';

export interface BotCredentials {
  appId: string;
  appSecret: string;
  service: FeishuService;
}
