import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

export const PLUGIN_UI_NATIVE_INTEREST = 'plugin-ui:native-interest';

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

const state = object({
  title: { ...text(200), optional: true }, value: { ...text(256), optional: true }, disabled: flag, visible: flag,
  items: { type: 'array', maxItems: 512, items: item, optional: true },
});

export const PLUGIN_UI_IPC: readonly HostIpcEntry[] = [{
  channel: PLUGIN_UI_NATIVE_INTEREST, contractVersion: 1, audience: ['local'], access: 'read', nativeOnly: true,
  sender: 'trusted-app-renderer', documentScope: 'connection',
  params: [object({ epoch: { type: 'string', nonBlank: true, maxLength: 16 }, entries: { type: 'array', maxItems: 512, items: interest } })],
  result: object({ updates: { type: 'array', maxItems: 512, items: object({ key: text(8192), revision: { type: 'number', integer: true }, state }) } }),
}];
