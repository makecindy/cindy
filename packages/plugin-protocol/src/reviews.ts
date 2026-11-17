import { isoDate, nextCursor, object, PluginProtocolError, string } from './internal/parse.js';

export type PluginReviewStars = 1 | 2 | 3 | 4 | 5;
export interface PluginRatingStatistics { average: number | null; count: number }
export interface PluginRatingSummary extends PluginRatingStatistics {
  distribution: Record<`${PluginReviewStars}`, number>;
}
export interface PluginReview {
  id: string;
  stars: PluginReviewStars;
  text: string;
  version: string;
  createdAt: string;
  updatedAt: string;
  author: { label: string; avatarUrl: string | null };
}
export interface PutMyPluginReview {
  stars: PluginReviewStars;
  text: string;
  installedVersion: string;
  installedReleaseId?: string;
}
export interface PluginReviewsPage {
  items: PluginReview[];
  nextCursor: string | null;
  summary: PluginRatingSummary;
}
export interface MyPluginReview { review: PluginReview | null }
export interface PutMyPluginReviewResponse { review: PluginReview; summary: PluginRatingSummary }

function count(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new PluginProtocolError('Invalid rating count');
  return value as number;
}
function statistics(value: unknown): PluginRatingStatistics {
  const raw = object(value, 'rating');
  const total = count(raw.count);
  if (total === 0 ? raw.average !== null : typeof raw.average !== 'number' || !Number.isFinite(raw.average) || raw.average < 1 || raw.average > 5) {
    throw new PluginProtocolError('Invalid rating average');
  }
  return { average: raw.average as number | null, count: total };
}
/** Optional additions must never break old marketplace list/detail readers. */
export function parsePluginRatingStatistics(value: unknown): PluginRatingStatistics | undefined {
  if (value === undefined) return undefined;
  try { return statistics(value); } catch { return undefined; }
}
export function parsePluginRatingSummary(value: unknown): PluginRatingSummary {
  const raw = object(value, 'summary');
  const result = statistics(raw);
  const buckets = object(raw.distribution, 'distribution');
  const distribution = { '1': count(buckets['1']), '2': count(buckets['2']), '3': count(buckets['3']), '4': count(buckets['4']), '5': count(buckets['5']) };
  if (Object.values(distribution).reduce((sum, n) => sum + n, 0) !== result.count) throw new PluginProtocolError('Rating distribution mismatch');
  return { ...result, distribution };
}
function stars(value: unknown): PluginReviewStars {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 5) throw new PluginProtocolError('Invalid review stars');
  return value as PluginReviewStars;
}
function text(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length > 500) throw new PluginProtocolError('Invalid review text');
  return value.trim();
}
function version(value: unknown): string {
  const result = string(value, 'version', 32);
  if (!result.trim()) throw new PluginProtocolError('Invalid review version');
  return result;
}
export function parsePluginReview(value: unknown): PluginReview {
  const raw = object(value, 'review');
  const author = object(raw.author, 'author');
  // Do not expose auth attributes or accept executable avatar schemes.
  const avatarUrl = author.avatarUrl === null ? null : string(author.avatarUrl, 'avatarUrl', 8192);
  if (avatarUrl !== null && new URL(avatarUrl).protocol !== 'https:') throw new PluginProtocolError('Invalid avatar URL');
  return { id: string(raw.id, 'id'), stars: stars(raw.stars), text: text(raw.text), version: version(raw.version),
    createdAt: isoDate(raw.createdAt, 'createdAt'), updatedAt: isoDate(raw.updatedAt, 'updatedAt'),
    author: { label: string(author.label, 'label'), avatarUrl } };
}
export function parsePutMyPluginReview(value: unknown): PutMyPluginReview {
  const raw = object(value, 'review');
  return { stars: stars(raw.stars), text: text(raw.text), installedVersion: version(raw.installedVersion),
    ...(raw.installedReleaseId !== undefined ? { installedReleaseId: string(raw.installedReleaseId, 'installedReleaseId') } : {}) };
}
export function parseMyPluginReview(value: unknown): MyPluginReview {
  const raw = object(value, 'mine');
  return { review: raw.review === null ? null : parsePluginReview(raw.review) };
}
export function parsePutMyPluginReviewResponse(value: unknown): PutMyPluginReviewResponse {
  const raw = object(value, 'result');
  return { review: parsePluginReview(raw.review), summary: parsePluginRatingSummary(raw.summary) };
}
export function parsePluginReviewsPage(value: unknown): PluginReviewsPage {
  const raw = object(value, 'reviews');
  if (!Array.isArray(raw.items) || raw.items.length > 50) throw new PluginProtocolError('Invalid reviews page');
  return { items: raw.items.map(parsePluginReview), nextCursor: nextCursor(raw.nextCursor, 'nextCursor'), summary: parsePluginRatingSummary(raw.summary) };
}
