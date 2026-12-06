/**
 * 模型选择器里收藏的自定义智能路由(model-groups.md §5)。
 *
 * 唯一真相是既有 `modelFavorites` 跨端同步通道（`providerId = "model-group-favorite:"`, `modelId = routeId`），
 * 与手机端实时双向同步；模式被删后显示时按现有配置过滤，不报错。
 *
 * 旧版按账号存在本机 localStorage(`cindy:modelGroupFavorites:v1:<owner>`)的记录只做一次性迁移：
 * 有人订阅或切换收藏时搬进同步通道并删掉旧键。迁移前显示时并上旧记录，避免升级瞬间收藏消失；
 * 迁移后不再读旧键 —— 否则手机上取消的收藏会被这台电脑的旧记录一直顶回来。
 */
import { useSyncExternalStore } from 'react';
import {
  isModelGroupFavoriteProviderId,
  MODEL_GROUP_FAVORITE_PROVIDER_ID,
  MODEL_GROUP_FAVORITE_WIRE_AGENT,
} from '@cindy/device-link';

import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  addModelFavorite,
  listModelFavorites,
  readDurableModelFavorites,
  removeModelFavorite,
  subscribeModelFavorites,
} from '@/state/modelFavorites';

const LEGACY_STORAGE_KEY = 'cindy:modelGroupFavorites:v1';
const MAX_FAVORITES = 64;

const listeners = new Set<() => void>();
let cache: { sig: string; ids: readonly string[] } | null = null;

function legacyStorageKey(): string {
  const owner = getDataOwnerGeneration().dataOwnerId;
  return owner ? `${LEGACY_STORAGE_KEY}:${encodeURIComponent(owner)}` : LEGACY_STORAGE_KEY;
}

function readLegacy(key: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((id): id is string => typeof id === 'string' && id.length > 0))].slice(0, MAX_FAVORITES);
  } catch {
    return [];
  }
}

function readSynced(): readonly string[] {
  try {
    return [...new Set(listModelFavorites()
      .filter((item) => isModelGroupFavoriteProviderId(item.providerId) && item.modelId.length > 0)
      .map((item) => item.modelId))];
  } catch {
    return [];
  }
}

function addSynced(id: string): void {
  addModelFavorite({ providerId: MODEL_GROUP_FAVORITE_PROVIDER_ID, modelId: id, agent: MODEL_GROUP_FAVORITE_WIRE_AGENT });
}

let migrating = false;

/** 把本账号的旧本机收藏搬进同步通道，确认落盘后再删旧键；写不动(存储不可用)就留着下次再试。 */
function migrateLegacy(): void {
  // 写失败时同步通道仍会同步通知订阅者；不挡重入，迁移会在自己的通知里反复重迁直到爆栈。
  if (migrating) return;
  migrating = true;
  try {
    migrateLegacyOnce();
  } finally {
    migrating = false;
  }
}

function migrateLegacyOnce(): void {
  const key = legacyStorageKey();
  let rawLegacy: string | null = null;
  try {
    rawLegacy = localStorage.getItem(key);
  } catch {
    return;
  }
  if (rawLegacy === null) return;
  const legacy = readLegacy(key);
  try {
    if (legacy.length > 0) {
      const synced = new Set(readSynced());
      for (const id of legacy) if (!synced.has(id)) addSynced(id);
      const durable = readDurableModelFavorites();
      if (!durable) return;
      const durableIds = new Set(
        durable.filter((item) => isModelGroupFavoriteProviderId(item.providerId)).map((item) => item.modelId),
      );
      if (legacy.some((id) => !durableIds.has(id))) return;
    }
    localStorage.removeItem(key);
  } catch {
    // 留着旧键，显示时照样并上，下次订阅再迁。
  }
}

function snapshot(): readonly string[] {
  const ids = [...new Set([...readSynced(), ...readLegacy(legacyStorageKey())])].slice(0, MAX_FAVORITES);
  const sig = ids.join('\u0000');
  if (!cache || cache.sig !== sig) cache = { sig, ids };
  return cache.ids;
}

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // 同步通道自己常驻监听其它窗口和账号切换；收到通知时顺手检查新账号是否有旧本机键待迁(常规仅一次空读)。
  const onSyncedChange = () => {
    migrateLegacy();
    listener();
  };
  const unsubscribeSynced = subscribeModelFavorites(onSyncedChange);
  migrateLegacy();
  return () => {
    listeners.delete(listener);
    unsubscribeSynced();
  };
}

/** 收藏或取消收藏一个模式；写进跨端同步的收藏，写失败不影响选择器。 */
export function toggleModelGroupFavorite(id: string): void {
  migrateLegacy();
  const current = snapshot();
  const removing = current.includes(id);
  if (!removing && current.length >= MAX_FAVORITES) return;
  try {
    if (removing) {
      for (const item of listModelFavorites()) {
        if (isModelGroupFavoriteProviderId(item.providerId) && item.modelId === id) removeModelFavorite(item.uid);
      }
    } else {
      addSynced(id);
    }
  } catch {
    // 存储不可用时这次改动不生效，选择器照常可用。
  }
  emit();
}

/** 收藏的模式 id，按收藏的先后。 */
export function useModelGroupFavorites(): readonly string[] {
  return useSyncExternalStore(subscribe, snapshot, () => []);
}
