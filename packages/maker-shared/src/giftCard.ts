import { giftCardAmountLayoutFitsCard, type GiftCardAmountLayout } from './giftCardAmount.js';

export type GiftCardRegion = 'cn' | 'global';

export type GiftCardStatus = 'AVAILABLE' | 'CLAIMED' | 'CLAIMED_BY_YOU' | 'EXPIRED' | 'VOIDED';

export type GiftCardDestination = 'PROMOTIONAL' | 'PURCHASED';

export type GiftCardFaceStyle = {
  code: string;
  names: Readonly<Record<string, string>>;
  imageUrl: string;
  amount: GiftCardAmountLayout;
};

export type GiftCard = {
  status: GiftCardStatus;
  amount: string;
  faceCode: string;
  face: GiftCardFaceStyle | null;
  senderName: string;
  message: string | null;
  destination: GiftCardDestination;
  claimDeadline: string | null;
  validityDays: number | null;
  claimedAt: string | null;
};

export type GiftCardCredit = {
  state: 'APPLIED' | 'PENDING';
  amount: string;
  expiresAt: string | null;
};

export type GiftCardFailure =
  | 'NOT_FOUND' | 'WRONG_REGION' | 'ALREADY_CLAIMED' | 'EXPIRED' | 'VOIDED' | 'RATE_LIMITED'
  | 'PERSONAL_REQUIRED';

const CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{16}$/;

export function normalizeGiftCardCode(input: string): string | null {
  const compact = input
    .replace(/[\s-]/g, '')
    .toUpperCase()
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  return CODE_PATTERN.test(compact) ? compact : null;
}

export function formatGiftCardCode(code: string): string {
  return code.replace(/(.{4})(?=.)/g, '$1-');
}

export function giftCardCodeRegion(code: string): GiftCardRegion | null {
  return code[0] === 'C' ? 'cn' : code[0] === 'G' ? 'global' : null;
}

export function giftCardCodeFromInput(input: string): string | null {
  const text = input.trim();
  const direct = normalizeGiftCardCode(text);
  if (direct) return direct;
  const fragment = text.includes('#') ? text.slice(text.lastIndexOf('#') + 1) : '';
  if (fragment) {
    let decoded = fragment;
    try {
      decoded = decodeURIComponent(fragment);
    } catch {
    }
    const fromFragment = normalizeGiftCardCode(decoded);
    if (fromFragment) return fromFragment;
  }
  const path = /\/\/gift\/([^/?#]+)/i.exec(text)?.[1];
  return path ? normalizeGiftCardCode(path) : null;
}

export const GIFT_CARD_ERROR_CODES = [
  'GIFT_CARD_NOT_FOUND',
  'GIFT_CARD_WRONG_REGION',
  'GIFT_CARD_ALREADY_CLAIMED',
  'GIFT_CARD_EXPIRED',
  'GIFT_CARD_VOIDED',
  'RATE_LIMITED',
  'PERSONAL_ACCOUNT_REQUIRED',
] as const;

const FAILURE_BY_CODE: Record<string, GiftCardFailure> = {
  GIFT_CARD_NOT_FOUND: 'NOT_FOUND',
  GIFT_CARD_WRONG_REGION: 'WRONG_REGION',
  GIFT_CARD_ALREADY_CLAIMED: 'ALREADY_CLAIMED',
  GIFT_CARD_EXPIRED: 'EXPIRED',
  GIFT_CARD_VOIDED: 'VOIDED',
  RATE_LIMITED: 'RATE_LIMITED',
  PERSONAL_ACCOUNT_REQUIRED: 'PERSONAL_REQUIRED',
};

export function giftCardFailureForError(code: string, status: number): GiftCardFailure | null {
  if (status === 429) return 'RATE_LIMITED';
  return Object.hasOwn(FAILURE_BY_CODE, code) ? FAILURE_BY_CODE[code] : null;
}

const STATUSES = new Set<GiftCardStatus>(['AVAILABLE', 'CLAIMED', 'CLAIMED_BY_YOU', 'EXPIRED', 'VOIDED']);
const DECIMAL_PATTERN = /^(0|[1-9]\d{0,14})(?:\.\d{1,9})?$/;
const FACE_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const ISO_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const MAX_SENDER_LENGTH = 80;
const MAX_MESSAGE_LENGTH = 240;
const MAX_VALIDITY_DAYS = 3_650;

function invalid(): never {
  throw new Error('gift card response is invalid');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function time(value: unknown): string {
  if (typeof value !== 'string' || !ISO_TIME_PATTERN.test(value) || Number.isNaN(Date.parse(value))) {
    invalid();
  }
  return value;
}

function nullableTime(value: unknown): string | null {
  return value === null ? null : time(value);
}

function trimTrailingZeros(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 48) end -= 1;
  return value.slice(0, end);
}

function amount(value: unknown): string {
  if (typeof value !== 'string' || !DECIMAL_PATTERN.test(value)) invalid();
  if (trimTrailingZeros(value.split('.')[1] ?? '').length > 2) invalid();
  if (!/[1-9]/.test(value)) invalid();
  return value;
}

function validityDaysOf(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_VALIDITY_DAYS
  ) {
    invalid();
  }
  return value;
}

const DESTINATION_BY_SOURCE: Record<string, GiftCardDestination> = {
  PLATFORM: 'PROMOTIONAL',
  PURCHASE: 'PURCHASED',
};

function destinationOf(value: Record<string, unknown>): GiftCardDestination {
  const { destination, source } = value;
  if (source !== undefined && (typeof source !== 'string' || !Object.hasOwn(DESTINATION_BY_SOURCE, source))) invalid();
  if (destination === undefined) {
    if (source === 'PURCHASE') invalid();
    return 'PROMOTIONAL';
  }
  if (destination !== 'PROMOTIONAL' && destination !== 'PURCHASED') invalid();
  if (source !== undefined && DESTINATION_BY_SOURCE[source as string] !== destination) invalid();
  return destination;
}

function sameAmount(left: string, right: string): boolean {
  const normalize = (value: string) => {
    if (!value.includes('.')) return value;
    const trimmed = trimTrailingZeros(value);
    return trimmed.endsWith('.') ? trimmed.slice(0, -1) : trimmed;
  };
  return normalize(left) === normalize(right);
}

function projectCard(value: unknown): GiftCard {
  if (!isRecord(value)) invalid();
  const { status, faceCode, senderName, message } = value;
  if (
    typeof status !== 'string' ||
    !STATUSES.has(status as GiftCardStatus) ||
    typeof faceCode !== 'string' ||
    !FACE_PATTERN.test(faceCode) ||
    typeof senderName !== 'string' ||
    senderName.length === 0 ||
    senderName.length > MAX_SENDER_LENGTH ||
    (message !== null && (typeof message !== 'string' || message.length > MAX_MESSAGE_LENGTH))
  ) {
    invalid();
  }
  const destination = destinationOf(value);
  const purchased = destination === 'PURCHASED';
  if (purchased && (status === 'EXPIRED' || value.claimDeadline !== null || value.validityDays !== null)) invalid();
  return {
    status: status as GiftCardStatus,
    amount: amount(value.amount),
    faceCode,
    face: projectGiftCardFaceStyle(value.face, faceCode),
    senderName,
    message: message === null ? null : message,
    destination,
    claimDeadline: purchased ? null : time(value.claimDeadline),
    validityDays: purchased ? null : validityDaysOf(value.validityDays),
    claimedAt: nullableTime(value.claimedAt),
  };
}

const CANVAS_WIDTH = 1200;
const CANVAS_HEIGHT = 757;
const MAX_FACE_IMAGE_URL_LENGTH = 2_048;
const MAX_FACE_NAMES = 32;
const MAX_FACE_NAME_LENGTH = 40;
const MAX_FACE_CATALOG = 64;
const LANGUAGE_TAG_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8}){0,4}$/;
const COLOR_PATTERN = /^#[0-9A-Fa-f]{6}$/;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function faceImageUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_FACE_IMAGE_URL_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  const allowed = url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname));
  return allowed ? url.href : null;
}

function faceAmountLayout(value: unknown): GiftCardAmountLayout | null {
  if (!isRecord(value)) return null;
  const { x, baseline, size, maxWidth, color } = value;
  if (
    !finite(x) || x < 0 || x >= CANVAS_WIDTH ||
    !finite(baseline) || baseline <= 0 || baseline > CANVAS_HEIGHT ||
    !finite(size) || size <= 0 || size > CANVAS_HEIGHT ||
    !finite(maxWidth) || maxWidth <= 0 || maxWidth > CANVAS_WIDTH - x ||
    typeof color !== 'string' || !COLOR_PATTERN.test(color)
  ) {
    return null;
  }
  const layout = { x, baseline, size, maxWidth, color };
  return giftCardAmountLayoutFitsCard(layout) ? layout : null;
}

function faceNames(value: unknown): Readonly<Record<string, string>> | null {
  if (!isRecord(value)) return null;
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > MAX_FACE_NAMES) return null;
  for (const [tag, name] of entries) {
    if (!LANGUAGE_TAG_PATTERN.test(tag) || typeof name !== 'string') return null;
    const length = Array.from(name.trim()).length;
    if (length < 1 || length > MAX_FACE_NAME_LENGTH) return null;
  }
  return Object.fromEntries(entries.map(([tag, name]) => [tag, (name as string).trim()]));
}

export function projectGiftCardFaceStyle(value: unknown, faceCode?: string): GiftCardFaceStyle | null {
  if (!isRecord(value)) return null;
  const { code } = value;
  if (typeof code !== 'string' || !FACE_PATTERN.test(code)) return null;
  if (faceCode !== undefined && code !== faceCode) return null;
  const names = faceNames(value.names);
  const imageUrl = faceImageUrl(value.imageUrl);
  const amount = faceAmountLayout(value.amount);
  if (!names || !imageUrl || !amount) return null;
  return { code, names, imageUrl, amount };
}

export function projectGiftCardFaceCatalog(value: unknown, faces: readonly string[]): GiftCardFaceStyle[] {
  if (!Array.isArray(value)) return [];
  const allowed = new Set(faces);
  const seen = new Set<string>();
  const catalog: GiftCardFaceStyle[] = [];
  for (const item of value.slice(0, MAX_FACE_CATALOG)) {
    const face = projectGiftCardFaceStyle(item);
    if (!face || !allowed.has(face.code) || seen.has(face.code)) continue;
    seen.add(face.code);
    catalog.push(face);
  }
  return catalog;
}

export function giftCardFaceName(names: Readonly<Record<string, string>>, locale: string): string | null {
  const tags = Object.keys(names);
  if (tags.length === 0) return null;
  const find = (tag: string) => tags.find((candidate) => candidate.toLowerCase() === tag.toLowerCase());
  const wanted = locale.toLowerCase();
  const language = wanted.split('-')[0];
  const chinese = language === 'zh'
    ? (/^zh-(hant|tw|hk|mo)\b/.test(wanted) ? find('zh-TW') : find('zh-CN'))
    : undefined;
  const tag =
    find(locale) ??
    chinese ??
    tags.find((candidate) => candidate.toLowerCase().split('-')[0] === language) ??
    find('en') ??
    tags[0];
  return names[tag] ?? null;
}

function projectCredit(value: unknown): GiftCardCredit {
  if (!isRecord(value) || (value.state !== 'APPLIED' && value.state !== 'PENDING')) invalid();
  return {
    state: value.state,
    amount: amount(value.amount),
    expiresAt: nullableTime(value.expiresAt),
  };
}

export function projectGiftCardPreview(value: unknown): { card: GiftCard } {
  if (!isRecord(value)) invalid();
  return { card: projectCard(value.card) };
}

export function projectGiftCardRedemption(value: unknown): { card: GiftCard; credit: GiftCardCredit } {
  if (!isRecord(value)) invalid();
  const card = projectCard(value.card);
  const credit = projectCredit(value.credit);
  if (card.destination === 'PURCHASED' && (credit.expiresAt !== null || !sameAmount(card.amount, credit.amount))) invalid();
  return { card, credit };
}
