import { compareTaskTags, type TaskTag } from '@cindy/maker-shared';
import type { Session } from '@/lib/ccAgent.types';

export type TagChoice = 'untagged' | readonly [deviceId: string | null, tagId: string];
export type FilterTags = 'all' | TagChoice[];
export type TagSession = Pick<Session, 'deviceLinkDeviceId' | 'deviceLinkDeviceName' | 'tags'>;

function isTagChoice(item: unknown): item is TagChoice {
  return item === 'untagged' || (
    Array.isArray(item) && item.length === 2
    && (item[0] === null || (typeof item[0] === 'string' && item[0].length > 0))
    && typeof item[1] === 'string' && item[1].length > 0
  );
}

export function parseFilterTags(value: unknown): FilterTags {
  if (!Array.isArray(value)) return 'all';
  const choices = new Map<string, TagChoice>();
  for (const item of value) {
    if (isTagChoice(item)) choices.set(JSON.stringify(item), item);
  }
  return choices.size ? [...choices.values()] : 'all';
}

export function tagFilterPredicate(filter: FilterTags = 'all') {
  if (filter === 'all') return null;
  const byDevice = new Map<string | null, Set<string>>();
  const untagged = filter.includes('untagged');
  for (const choice of filter) {
    if (choice === 'untagged') continue;
    const [deviceId, tagId] = choice;
    const ids = byDevice.get(deviceId) ?? new Set<string>();
    ids.add(tagId);
    byDevice.set(deviceId, ids);
  }
  return ({ deviceLinkDeviceId, tags }: TagSession) => {
    if (!tags?.length) return untagged;
    const ids = byDevice.get(deviceLinkDeviceId ?? null);
    return !!ids && tags.some(tag => ids.has(tag.id));
  };
}

export function sidebarTagOptions(sessions: readonly TagSession[]) {
  const devices = new Map<string | null, { name?: string; tags: Map<string, TaskTag> }>();
  for (const session of sessions) {
    const deviceId = session.deviceLinkDeviceId ?? null;
    if (!deviceId && !session.tags?.length) continue;
    let device = devices.get(deviceId);
    if (!device) {
      device = { name: session.deviceLinkDeviceName, tags: new Map() };
      devices.set(deviceId, device);
    }
    for (const tag of session.tags ?? []) {
      const previous = device.tags.get(tag.id);
      if (!previous || tag.revision > previous.revision) device.tags.set(tag.id, tag);
    }
  }
  return [...devices].map(([deviceId, { name, tags }]) => ({
    deviceId, name, tags: [...tags.values()].sort(compareTaskTags),
  }));
}
