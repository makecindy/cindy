import { httpsUrl, isoDate, nextCursor, object, PluginProtocolError, string } from './internal/parse.js';

export type PluginReviewStars = 1 | 2 | 3 | 4 | 5;
export interface PluginRatingStatistics { average: number | null; count: number }
export interface PluginRatingSummary extends PluginRatingStatistics {
  distribution: Record<`${PluginReviewStars}`, number>;
}
export interface PluginReview {
  anonymous: boolean;
  id: string;
  stars: PluginReviewStars;
  text: string;
  version: string;
  createdAt: string;
  updatedAt: string;
  author: { label: string; avatarUrl: string | null };
}
export interface PutMyPluginReview {
  anonymous: boolean;
  stars: PluginReviewStars;
  text: string;
  installedVersion: string;
  installedReleaseId?: string;
}
export interface PluginReviewsPage {
  items: (PluginReview & { isMine?: true })[];
  textCount?: number;
  unrepliedCount?: number;
  nextCursor: string | null;
  summary: PluginRatingSummary;
}
export interface MyPluginReview extends PluginReview {
  textModerationStatus?: 'pending' | 'approved' | 'rejected';
}
export interface MyPluginReviewResponse { review: MyPluginReview | null; authorPreview: PluginReview['author'] }
export interface PutMyPluginReviewResponse { review: MyPluginReview; summary: PluginRatingSummary }

function count(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new PluginProtocolError('Invalid rating count');
  return value as number;
}
function statistics(value: unknown): PluginRatingStatistics {
  const raw = object(value, 'rating');
  const total = count(raw.count);
  if (total === 0 ? raw.average !== null : typeof raw.average !== 'number' || !Number.isFinite(raw.average) || raw.average < 1 || raw.average > 5 || Math.abs(raw.average * 10 - Math.round(raw.average * 10)) > 1e-8) {
    throw new PluginProtocolError('Invalid rating average');
  }
  return { average: raw.average as number | null, count: total };
}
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
  const weighted = Object.entries(distribution).reduce((sum, [star, n]) => sum + Number(star) * n, 0);
  if (result.count > 0 && Math.round(weighted / result.count * 10) / 10 !== result.average) throw new PluginProtocolError('Rating average mismatch');
  return { ...result, distribution };
}
function stars(value: unknown): PluginReviewStars {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 5) throw new PluginProtocolError('Invalid review stars');
  return value as PluginReviewStars;
}
function text(value: unknown, trim = true): string {
  if (typeof value !== 'string') throw new PluginProtocolError('Invalid review text');
  const result = trim ? value.trim() : value;
  if (result.length > 500) throw new PluginProtocolError('Invalid review text');
  return result;
}
function version(value: unknown): string {
  const result = string(value, 'version', 32);
  if (!result.trim()) throw new PluginProtocolError('Invalid review version');
  return result;
}
export function parsePluginReview(value: unknown): PluginReview {
  const raw = object(value, 'review');
  if (typeof raw.anonymous !== 'boolean') throw new PluginProtocolError('anonymous 必须是 boolean');
  return {
    anonymous: raw.anonymous,
    id: string(raw.id, 'id', 128), stars: stars(raw.stars), text: text(raw.text, false), version: version(raw.version),
    createdAt: isoDate(raw.createdAt, 'createdAt'), updatedAt: isoDate(raw.updatedAt, 'updatedAt'),
    author: parseReviewAuthor(raw.author),
  };
}
function parseReviewAuthor(value: unknown): PluginReview['author'] {
  const author = object(value, 'author');
  return { label: string(author.label, 'author.label', 100), avatarUrl: author.avatarUrl === null ? null : httpsUrl(author.avatarUrl, 'author.avatarUrl') };
}
function anonymous(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new PluginProtocolError('Invalid anonymous selection');
  return value;
}
export function parsePutMyPluginReview(value: unknown): PutMyPluginReview {
  const raw = object(value, 'review');
  if (Object.keys(raw).some(key => !['anonymous', 'stars', 'text', 'installedVersion', 'installedReleaseId'].includes(key))) throw new PluginProtocolError('Unknown review field');
  return { anonymous: anonymous(raw.anonymous), stars: stars(raw.stars), text: text(raw.text), installedVersion: version(raw.installedVersion),
    ...(raw.installedReleaseId !== undefined ? { installedReleaseId: string(raw.installedReleaseId, 'installedReleaseId', 128) } : {}) };
}
function parseOwnedReview(value: unknown): MyPluginReview {
  const raw = object(value, 'review');
  const status = raw.textModerationStatus;
  return {
    ...parsePluginReview(raw),
    ...(status === 'pending' || status === 'approved' || status === 'rejected' ? { textModerationStatus: status } : {}),
  };
}
export function parseMyPluginReview(value: unknown): MyPluginReviewResponse {
  const raw = object(value, 'mine');
  return { review: raw.review === null ? null : parseOwnedReview(raw.review), authorPreview: parseReviewAuthor(raw.authorPreview) };
}
export function parsePutMyPluginReviewResponse(value: unknown): PutMyPluginReviewResponse {
  const raw = object(value, 'result');
  return { review: parseOwnedReview(raw.review), summary: parsePluginRatingSummary(raw.summary) };
}
export function parsePluginReviewsPage(value: unknown): PluginReviewsPage {
  const raw = object(value, 'reviews');
  if (!Array.isArray(raw.items) || raw.items.length > 50) throw new PluginProtocolError('Invalid reviews page');
  const items = raw.items.map(value => {
    const item = object(value, 'review');
    const review = parsePluginReview(item);
    return item.isMine === true ? { ...review, isMine: true as const } : review;
  });
  const summary = parsePluginRatingSummary(raw.summary);
  const textCount = raw.textCount === undefined ? undefined : count(raw.textCount);
  if (textCount !== undefined && textCount > summary.count) throw new PluginProtocolError('Invalid text review count');
  const unrepliedCount = raw.unrepliedCount === undefined ? undefined : count(raw.unrepliedCount);
  if (unrepliedCount !== undefined && unrepliedCount > summary.count) throw new PluginProtocolError('Invalid unreplied review count');
  return { items, nextCursor: nextCursor(raw.nextCursor, 'nextCursor'), summary,
    ...(textCount === undefined ? {} : { textCount }),
    ...(unrepliedCount === undefined ? {} : { unrepliedCount }) };
}
