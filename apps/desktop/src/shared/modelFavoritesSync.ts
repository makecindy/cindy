import type { ModelFavoriteMutation, RemoteModelFavorite } from '@cindy/device-link';
import type { DataOwnerPushStamp } from './dataOwnerPush';
export const FAVORITE_HOST_READY = 'model-favorites:host-ready';
export const FAVORITE_HOST_REQUEST = 'model-favorites:host-request';
export const FAVORITE_HOST_REPLY = 'model-favorites:host-reply';
export const FAVORITE_HOST_CHANGED = 'model-favorites:host-changed';
export type RecentModelHostItem = Omit<RemoteModelFavorite, 'uid'>;
export interface FavoriteHostRequest {
  requestId: string;
  expiresAt: number;
  ownerStamp: DataOwnerPushStamp;
  mutation?: ModelFavoriteMutation;
  recents?: true;
}
export interface FavoriteHostReply {
  requestId: string;
  items?: RemoteModelFavorite[];
  recents?: RecentModelHostItem[];
  failed?: true;
}
export interface ModelFavoritesHostApi {
  ready(): void;
  changed(stamp: DataOwnerPushStamp): void;
  reply(reply: FavoriteHostReply): void;
  onRequest(listener: (request: FavoriteHostRequest) => void): () => void;
}
export interface HostModelFavoritesApi {
  get(): Promise<RemoteModelFavorite[]>;
  apply(mutation: ModelFavoriteMutation): Promise<RemoteModelFavorite[]>;
  importFromWindow(items: readonly RemoteModelFavorite[]): Promise<RemoteModelFavorite[]>;
  onChanged(listener: (stamp?: DataOwnerPushStamp) => void): () => void;
}
export interface HostNewMakerDefaultsApi {
  getSnapshot(): Promise<Record<string, unknown>>;
  importFromWindow(snapshot: Record<string, unknown>): Promise<Record<string, unknown>>;
  onChanged(listener: (defaults: unknown, stamp?: DataOwnerPushStamp) => void): () => void;
}
