import { isBotGroupViewTopic, type Topic } from '@cindy/device-link';
import { recoveryDeviceOrder, recoveryTopicOrder } from './foregroundRecovery';

export interface RehydratePlan {
  deviceId: string;
  openLink: boolean;
  topics: Topic[];
}

export type RemoteTopicAckMap = Map<string, Set<Topic>>;

export type SubscriptionOptions = { backgroundSessions?: boolean };

export class DeviceLinkTopicRegistry {
  private readonly openLinks = new Set<string>();
  private readonly topicOwners = new Map<string, Map<Topic, Map<string, boolean>>>();

  trackOpenLink(deviceId: string): void {
    if (deviceId) this.openLinks.add(deviceId);
  }

  untrackOpenLink(deviceId: string): void {
    this.openLinks.delete(deviceId);
  }

  trackSubscribe(owner: string, deviceId: string, topics: readonly string[], options?: SubscriptionOptions): void {
    const clean = normalizeDeviceLinkTopics(topics);
    if (!owner || !deviceId || clean.length === 0) return;
    const byTopic = this.topicOwners.get(deviceId) ?? new Map<Topic, Map<string, boolean>>();
    for (const topic of clean) {
      const owners = byTopic.get(topic) ?? new Map<string, boolean>();
      owners.set(owner, topic === 'sessions' && options?.backgroundSessions === true);
      byTopic.set(topic, owners);
    }
    this.topicOwners.set(deviceId, byTopic);
  }

  untrackSubscribe(owner: string, deviceId: string, topics?: readonly string[]): Topic[] {
    const byTopic = this.topicOwners.get(deviceId);
    if (!byTopic || !owner) return [];
    const targets = topics ? normalizeDeviceLinkTopics(topics) : [...byTopic.keys()];
    const released: Topic[] = [];
    for (const topic of targets) {
      const owners = byTopic.get(topic);
      if (!owners || !owners.delete(owner)) continue;
      if (owners.size === 0) {
        byTopic.delete(topic);
        released.push(topic);
      }
    }
    if (byTopic.size === 0) this.topicOwners.delete(deviceId);
    return released;
  }

  allowsBackgroundSubscription(deviceId: string, topics: readonly Topic[]): boolean {
    if (topics.length !== 1 || topics[0] !== 'sessions') return false;
    const owners = this.topicOwners.get(deviceId)?.get('sessions');
    return owners !== undefined && [...owners.values()].some(Boolean);
  }

  backgroundSessionDevices(targetDeviceId?: string): string[] {
    const candidates = targetDeviceId ? [targetDeviceId] : [...this.topicOwners.keys()];
    return candidates.filter(id => this.allowsBackgroundSubscription(id, ['sessions']));
  }

  snapshot(): RehydratePlan[] {
    return this.deviceIds().map((deviceId) => this.snapshotDevice(deviceId)!);
  }

  snapshotDevice(deviceId: string): RehydratePlan | null {
    const openLink = this.openLinks.has(deviceId);
    const topics = [...(this.topicOwners.get(deviceId)?.keys() ?? [])].sort();
    if (!openLink && topics.length === 0) return null;
    return { deviceId, openLink, topics: recoveryTopicOrder(deviceId, topics) };
  }

  deviceIds(): string[] {
    return recoveryDeviceOrder([...new Set<string>([...this.openLinks, ...this.topicOwners.keys()])].sort((a, b) => {
      const aHasTopics = (this.topicOwners.get(a)?.size ?? 0) > 0;
      const bHasTopics = (this.topicOwners.get(b)?.size ?? 0) > 0;
      if (aHasTopics !== bHasTopics) return aHasTopics ? -1 : 1;
      return a < b ? -1 : a > b ? 1 : 0;
    }));
  }

  hasTopic(deviceId: string, topic: string): boolean {
    const clean = normalizeDeviceLinkTopics([topic]);
    if (clean.length === 0) return false;
    return this.topicOwners.get(deviceId)?.has(clean[0]) === true;
  }

  clear(): void {
    this.openLinks.clear();
    this.topicOwners.clear();
  }
}

export function normalizeDeviceLinkTopics(topics: readonly string[]): Topic[] {
  return topics.filter((topic): topic is Topic =>
    topic === 'sessions'
    || topic.startsWith('session:')
    || topic.startsWith('fs-watch:')
    || isBotGroupViewTopic(topic));
}

export function topicsMissingRemoteAck(
  acked: RemoteTopicAckMap,
  deviceId: string,
  topics: readonly Topic[],
): Topic[] {
  const current = acked.get(deviceId);
  if (!current) return [...new Set(topics)];
  return [...new Set(topics)].filter((topic) => !current.has(topic));
}

export function markRemoteTopicsSubscribed(
  acked: RemoteTopicAckMap,
  deviceId: string,
  topics: readonly Topic[],
): void {
  if (!deviceId || topics.length === 0) return;
  const current = new Set(acked.get(deviceId));
  for (const topic of topics) current.add(topic);
  acked.set(deviceId, current);
}

export function markHeldRemoteTopicsSubscribed(
  acked: RemoteTopicAckMap,
  registry: DeviceLinkTopicRegistry,
  deviceId: string,
  topics: readonly Topic[],
): Topic[] {
  const stillHeld = topics.filter((topic) => registry.hasTopic(deviceId, topic));
  markRemoteTopicsSubscribed(acked, deviceId, stillHeld);
  return stillHeld;
}

export function markRemoteTopicsUnsubscribed(
  acked: RemoteTopicAckMap,
  deviceId: string,
  topics: readonly Topic[],
): void {
  if (!acked.has(deviceId)) return;
  const current = new Set(acked.get(deviceId));
  for (const topic of topics) current.delete(topic);
  if (current.size === 0) acked.delete(deviceId);
  else acked.set(deviceId, current);
}

export function resolvePeerRecoveryPlan(
  deviceId: string,
  durablePlan: RehydratePlan | null,
  forceOpen: boolean,
): RehydratePlan | null {
  if (!durablePlan) {
    return forceOpen ? { deviceId, openLink: true, topics: [] } : null;
  }
  if (!forceOpen || durablePlan.openLink) return durablePlan;
  return { ...durablePlan, openLink: true };
}
