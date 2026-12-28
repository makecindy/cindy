import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

export const PLUGIN_UI_NATIVE_INTEREST = 'plugin-ui:native-interest';
export const PLUGIN_UI_NATIVE_INTEREST_V2 = 'plugin-ui:native-interest:v2';
export const PLUGIN_UI_VIEWS = 'plugin-ui:views';
export const PLUGIN_UI_ACTIONS = 'plugin-ui:actions';
export const PLUGIN_UI_VIEW_READS: readonly string[] = [
  'window-state', 'yield-view-slot', 'poll', 'file-read', 'asset-read', 'cancel-open', 'context', 'display-mode',
  'suspend', 'wait-for-retention-release', 'link-result', 'authorize-link', 'plugin-action-cancel',
];

const text = (maxLength: number) => ({ type: 'string', maxLength }) as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const flag = { type: 'boolean', optional: true } as const;

const interest = object({
  instanceId: text(256), id: text(64),
  sessionId: { ...text(256), optional: true, nullable: true },
  clientId: { ...text(256), optional: true },
});

const item = object({
  id: text(256), title: text(200), icon: { ...text(64), optional: true }, disabled: flag, visible: flag,
});

const state = (badge: boolean) => object({
  title: { ...text(200), optional: true }, value: { ...text(256), optional: true }, disabled: flag, visible: flag,
  ...(badge ? {
    tone: { type: 'string', enum: ['neutral', 'success', 'warning', 'danger'], optional: true } as const,
    expiresAt: { type: 'number', integer: true, optional: true } as const,
  } : {}),
  items: { type: 'array', maxItems: 512, items: item, optional: true },
});

const interestParams = (): HostIpcEntry['params'] => [
  object({ epoch: { type: 'string', nonBlank: true, maxLength: 16 }, entries: { type: 'array', maxItems: 512, items: interest } }),
];
const interestResult = (badge: boolean): HostIpcEntry['result'] => object({
  updates: { type: 'array', maxItems: 512, items: object({ key: text(8192), revision: { type: 'number', integer: true }, state: state(badge) }) },
});

const request = object({
  action: { type: 'string', nonBlank: true, maxLength: 64 }, sessionId: { ...text(256), nullable: true }, input: { type: 'json' },
  environment: object({ region: { type: 'string', enum: ['cn', 'global'] }, window: object({ visible: { type: 'boolean' }, focused: { type: 'boolean' } }) }),
  sideWindow: { type: 'boolean' }, composerDrag: { type: 'boolean', optional: true },
});

export const PLUGIN_UI_IPC: readonly HostIpcEntry[] = [
  {
    channel: PLUGIN_UI_ACTIONS, contractVersion: 1, audience: ['local'], access: 'write', nativeOnly: true,
    sender: 'trusted-app-renderer', documentScope: 'connection', timeoutMs: 31 * 60_000,
    params: [request],
    result: { type: 'json' },
  },
  {
    channel: PLUGIN_UI_NATIVE_INTEREST, contractVersion: 1, audience: ['local'], access: 'read', nativeOnly: true,
    sender: 'trusted-app-renderer', documentScope: 'connection',
    params: interestParams(), result: interestResult(false),
  },
  {
    channel: PLUGIN_UI_NATIVE_INTEREST_V2, contractVersion: 1, audience: ['local'], access: 'read', nativeOnly: true,
    sender: 'trusted-app-renderer', documentScope: 'connection',
    params: interestParams(), result: interestResult(true),
  },
  {
    channel: PLUGIN_UI_VIEWS, contractVersion: 1, audience: ['local'], access: 'write', readActions: PLUGIN_UI_VIEW_READS, nativeOnly: true,
    sender: 'trusted-app-renderer', documentScope: 'connection', timeoutMs: 100_000,
    params: [request],
    result: { type: 'json' },
  },
];
