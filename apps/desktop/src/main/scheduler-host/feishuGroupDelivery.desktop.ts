import type { ImOutboundAdapter } from '../mcp-integrations/imOutboundMcpServer.js';
import { createFeishuGroupDelivery } from './feishuGroupDeliveryCore.js';

let adapter: ImOutboundAdapter | undefined;
let createAdapter: (() => ImOutboundAdapter) | undefined;

export function configureFeishuGroupDelivery(factory: () => ImOutboundAdapter) {
  createAdapter = factory;
  adapter = undefined;
}

function getAdapter() {
  if (!createAdapter) throw new Error('CARD_CONNECTION_UNAVAILABLE');
  return adapter ??= createAdapter();
}

export const feishuGroupDelivery = createFeishuGroupDelivery({
  listTargets: (...args) => getAdapter().listTargets(...args),
  sendMessage: (...args) => getAdapter().sendMessage(...args),
});
