import { object, string, isoDate, PluginProtocolError } from './internal/parse.js';

export interface FeedbackRef {
  pluginId: string;
  id: string;
  revision: string;
}
export type DiscussionPage = { before: string } | { after: string } | { recent: true };
export type FeedbackOptions = DiscussionPage | { watch: string };
export interface ReviewMessage {
  id: string;
  cursor: string;
  role: 'author' | 'reviewer' | 'user' | 'cindy';
  text: string;
  time: string;
  status: 'approved' | 'pending' | 'rejected';
  anonymous?: boolean;
  author?: string;
  lead?: string;
}
export interface ReviewThread {
  revision: string;
  highlights?: true;
  items: ReviewMessage[];
  before?: string;
  after?: string;
}
export type FeedbackWrite =
  | { pluginId: string; action: 'read'; kind: 'review' | 'reply' }
  | (FeedbackRef & { action: 'message'; text: string; messageId: string; expectedHead?: string; anonymous?: boolean });
export interface ReviewFeedback extends FeedbackRef {
  kind: 'review' | 'reply' | 'public';
  canReply?: true;
  thread?: ReviewThread;
  stamp?: string;
  name?: string;
  text?: string;
  stars?: number;
  version?: string;
  updatedAt?: string;
}
function fail(): never { throw new PluginProtocolError('Invalid review feedback'); }
export function feedbackId(value: unknown): string {
  const id = string(value, 'id', 32);
  return /^[A-Za-z0-9_-]+$/.test(id) ? id : fail();
}
export function feedbackRevision(value: unknown): string {
  const id = string(value, 'revision', 36);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id : fail();
}
function ref(row: Record<string, unknown>): FeedbackRef {
  return { id: feedbackId(row.id), pluginId: feedbackId(row.pluginId), revision: feedbackRevision(row.revision) };
}
export function parseFeedbackWrite(value: unknown): FeedbackWrite {
  const row = object(value, 'feedback');
  if (row.action === 'read' && (row.kind === 'review' || row.kind === 'reply')) {
    return { pluginId: feedbackId(row.pluginId), action: 'read', kind: row.kind };
  }
  const key = ref(row);
  if (row.action !== 'message') return fail();
  const text = string(row.text, 'text', 500).trim();
  if (!text) return fail();
  if (row.anonymous !== undefined && typeof row.anonymous !== 'boolean') return fail();
  return {
    ...key, action: 'message', text, messageId: feedbackRevision(row.messageId),
    ...(row.expectedHead === undefined ? {} : { expectedHead: feedbackRevision(row.expectedHead) }),
    ...(row.anonymous === undefined ? {} : { anonymous: row.anonymous }),
  };
}
export function threadCursor(value: unknown): string {
  return typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n ? value : fail();
}
export function parseDiscussionPage(value: unknown): DiscussionPage {
  const row = object(value, 'discussion');
  if (Object.keys(row).length !== 1) return fail();
  if (row.recent === true) return { recent: true };
  if (row.before !== undefined) return { before: threadCursor(row.before) };
  return { after: threadCursor(row.after) };
}
function parseThread(value: unknown): ReviewThread {
  const row = object(value, 'thread');
  if (!Array.isArray(row.items) || row.items.length > 10) return fail();
  const items = row.items.map((raw): ReviewMessage => {
    const m = object(raw, 'message');
    if (m.role !== 'author' && m.role !== 'reviewer' && m.role !== 'user' && m.role !== 'cindy') return fail();
    if (m.status !== 'pending' && m.status !== 'approved' && m.status !== 'rejected') return fail();
    if (m.anonymous !== undefined && typeof m.anonymous !== 'boolean') return fail();
    return {
      role: m.role, id: feedbackRevision(m.id), cursor: threadCursor(m.cursor), time: isoDate(m.time, 'time'), status: m.status,
      text: string(m.text, 'text', 500),
      ...(m.anonymous === undefined ? {} : { anonymous: m.anonymous }),
      ...(m.author === undefined ? {} : { author: string(m.author, 'author', 100) }),
      ...(m.lead === undefined ? {} : { lead: string(m.lead, 'lead', 500) }),
    };
  });
  const result: ReviewThread = { items, revision: feedbackRevision(row.revision) };
  if (row.highlights === true) result.highlights = true;
  if (row.before !== undefined) result.before = threadCursor(row.before);
  if (row.after !== undefined) result.after = threadCursor(row.after);
  return result;
}
export function parseReviewFeedback(value: unknown): ReviewFeedback[] {
  if (!Array.isArray(value)) return fail();
  return value.map(raw => {
    const row = object(raw, 'feedback');
    if (row.kind !== 'review' && row.kind !== 'reply' && row.kind !== 'public') return fail();
    const item: ReviewFeedback = { ...ref(row), kind: row.kind };
    if (row.canReply === true) item.canReply = true;
    if (row.stamp !== undefined) item.stamp = string(row.stamp, 'stamp', 64);
    if (row.thread !== undefined) item.thread = parseThread(row.thread);
    if (row.name !== undefined) item.name = string(row.name, 'name', 256);
    if (row.updatedAt !== undefined) item.updatedAt = isoDate(row.updatedAt, 'updatedAt');
    if (row.text !== undefined) {
      item.text = string(row.text, 'text', 500);
      item.version = string(row.version, 'version', 32);
      if (typeof row.stars !== 'number' || !Number.isInteger(row.stars) || row.stars < 1 || row.stars > 5) return fail();
      item.stars = row.stars;
    }
    return item;
  });
}
