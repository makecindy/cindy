import type { PluginTaskMessageRelay } from '../../shared/pluginTasks.js';

export interface PluginImTaskRoute {
  botId: string;
  routeKey: string;
}

export interface PluginImTaskBinding {
  id: string;
  botId: string;
  pluginId: string;
  generation: string;
  ownerSenderId?: string;
  ownerRouteKey?: string;
}

export interface PluginImTaskLane {
  binding: PluginImTaskBinding;
  sessionId: string;
  chatType: 'direct' | 'group';
  target: 'canonical' | 'channel';
  routeKey: string;
  isOwnerLane: boolean;
  revision: number;
  assertCurrent?(): void;
}

export interface PluginImTaskAdmission extends PluginImTaskRoute {
  bindingId: string;
  generation: string;
  target: PluginImTaskLane['target'];
  restricted: boolean;
}

export function isPluginImGuestRouteKey(routeKey: string | null | undefined): routeKey is string {
  return typeof routeKey === 'string' && /^im:plugin:[0-9a-f]{12}:guest:/.test(routeKey);
}

export function isPairedPluginImLane(lane: PluginImTaskLane): boolean {
  return lane.isOwnerLane && lane.chatType === 'direct' && lane.binding.ownerRouteKey === lane.routeKey
    && Boolean(lane.binding.ownerSenderId);
}

export function isPairedPluginImSender(lane: PluginImTaskLane, relay: PluginTaskMessageRelay | undefined): boolean {
  return isPairedPluginImLane(lane) && relay?.chatType === 'direct'
    && relay.sender.isOwner === true && relay.sender.id === lane.binding.ownerSenderId;
}

export function matchesPluginImTaskAdmission(lane: PluginImTaskLane, admission: PluginImTaskAdmission): boolean {
  return lane.binding.id === admission.bindingId && lane.binding.generation === admission.generation
    && lane.binding.botId === admission.botId && lane.routeKey === admission.routeKey
    && lane.target === admission.target && admission.restricted === !isPairedPluginImLane(lane);
}
