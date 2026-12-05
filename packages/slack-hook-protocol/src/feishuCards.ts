// Application-owned Feishu cards. Never feed a submission into interaction.decision.
export const HOOK_FEATURE_FEISHU_CARDS = 'feishu-cards-v1';

export const HOOK_FEATURE_FEISHU_BOUND_CARD = 'feishu-bound-card-v1';
export const FEISHU_CREATE_BOUND_CARD = 'feishu.create_bound_card';

export type CardText = string | { text: string; i18n: Record<string, string> };
export type CardFieldType = 'input' | 'select' | 'multiSelect' | 'person' | 'people' | 'date' | 'time' | 'datetime' | 'checkbox';
export interface FeishuCardField {
  name: string;
  type: CardFieldType;
  label: CardText;
  required?: boolean;
  options?: { value: string; label: CardText }[];
}
export interface FeishuCardAction {
  name: string;
  label: CardText;
  mode: 'once' | 'repeat';
  /** Omit for independent buttons. When present, submit this named form. */
  form?: string;
}
export interface FeishuCard {
  title?: CardText;
  markdown?: CardText;
  links?: { label: CardText; url: string }[];
  forms?: { name: string; fields: FeishuCardField[] }[];
  actions?: FeishuCardAction[];
}
export type FeishuCardAudience = { kind: 'respondent' | 'chat' } | { kind: 'members'; openIds: string[] };
export type FeishuCardFields = Record<string, string | boolean | string[]>;
export interface FeishuCardRef {
  /** Inbound dispatch or the logical bound:<UUID> creation; never a caller-selected recipient. */
  requestId: string;
  cardId: string;
  revision: number;
}
export type FeishuCardRequest = FeishuCardRef & { operationId: string } & (
  | { op: 'create'; card: FeishuCard; streaming?: boolean; expiresAt: number; audience?: FeishuCardAudience }
  | { op: 'update'; card: FeishuCard }
  | { op: 'stream' | 'close'; text: string }
);
export type FeishuCardResult = FeishuCardRef & { operationId: string; ok: boolean; error?: string };
export interface FeishuCardSubmission extends FeishuCardRef {
  bindingId: string;
  scopeId: string;
  actorOpenId: string;
  submissionId: string;
  action: string;
  fields: FeishuCardFields;
}
export type FeishuCardReceipt = FeishuCardRef & { submissionId: string } & (
  | { status: 'accepted'; reason?: never }
  | { status: 'rejected'; reason: 'expired' | 'revoked' | 'invalid' | 'target-gone' }
);

export type BoundCardTarget = { bindingId: string; externalKey: string };
export type BoundCardCreate = Extract<FeishuCardRequest, { op: 'create' }>;

export function parseBoundCardCreate(args: Record<string, unknown>): { target: BoundCardTarget; request: BoundCardCreate } | null {
  const { bindingId, externalKey, ...fields } = args;
  if (!short(bindingId) || !short(externalKey) || typeof fields.requestId !== 'string' ||
      !/^bound:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(fields.requestId) || !fields.requestId.startsWith('bound:')) return null;
  const allowed = ['requestId', 'operationId', 'cardId', 'revision', 'expiresAt', 'card', 'audience', 'streaming'];
  if (Object.keys(fields).some(key => !allowed.includes(key))) return null;
  // Bound the whole tool payload, including nested extension fields, before fingerprinting or persistence.
  if (new TextEncoder().encode(JSON.stringify(args)).byteLength > 64 * 1024) return null;
  const request = { ...fields, op: 'create' as const };
  if (validateFeishuCardFrame('feishu.card.request', request)) return null;
  return { target: { bindingId, externalKey }, request: request as BoundCardCreate };
}

type Obj = Record<string, unknown>;
const object = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const short = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 256;
const name = (v: unknown): v is string => short(v) && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(v) &&
  !Object.hasOwn(Object.prototype, v) && v !== 'prototype';
const positive = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const content = (v: unknown): v is string => typeof v === 'string' && v.length <= 16000;
const textValue = (v: unknown) => content(v) || object(v) && content(v.text) && object(v.i18n) &&
  Object.keys(v.i18n).length <= 16 && Object.entries(v.i18n).every(([locale, s]) => /^[a-z]{2}_[a-z]{2}$/.test(locale) && content(s));
const unique = (values: unknown[]) => new Set(values).size === values.length;
const list = (v: unknown, limit: number): v is Obj[] => Array.isArray(v) && v.length <= limit && v.every(object);
const namesUnique = (rows: Obj[]) => unique(rows.map(row => row.name));
const types: CardFieldType[] = ['input', 'select', 'multiSelect', 'person', 'people', 'date', 'time', 'datetime', 'checkbox'];
function safeLink(v: unknown) {
  if (typeof v !== 'string' || v.length > 2048) return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch { return false; }
}
function field(v: Obj) {
  if (!name(v.name) || !textValue(v.label) || !types.includes(v.type as CardFieldType) ||
      (v.required !== undefined && typeof v.required !== 'boolean')) return false;
  if (v.type !== 'select' && v.type !== 'multiSelect') return v.options === undefined;
  return list(v.options, 50) && v.options.length > 0 && unique(v.options.map(o => o.value)) &&
    v.options.every(o => short(o.value) && textValue(o.label));
}
export function isFeishuCard(v: unknown): v is FeishuCard {
  if (!object(v) || v.title !== undefined && !textValue(v.title) ||
      v.markdown !== undefined && !textValue(v.markdown)) return false;
  const { forms = [], actions = [], links = [] } = v;
  if (!list(forms, 12) || !namesUnique(forms) || !list(actions, 30) || !namesUnique(actions) ||
      !list(links, 20) || !links.every(l => safeLink(l.url) && textValue(l.label))) return false;
  return forms.every(f => name(f.name) && list(f.fields, 30) && f.fields.length > 0 &&
      namesUnique(f.fields) && f.fields.every(field) && actions.some(a => a.form === f.name)) &&
    actions.every(a => name(a.name) && textValue(a.label) && (a.mode === 'once' || a.mode === 'repeat') &&
      (a.form === undefined || forms.some(f => f.name === a.form)));
}
function validAudience(v: unknown) {
  if (!object(v)) return false;
  if (v.kind === 'chat' || v.kind === 'respondent') return v.openIds === undefined;
  return v.kind === 'members' && Array.isArray(v.openIds) && v.openIds.length > 0 && v.openIds.length <= 100 &&
    unique(v.openIds) && v.openIds.every(short);
}
function namedValues(v: unknown): v is FeishuCardFields {
  return object(v) && Object.keys(v).length <= 30 && Object.entries(v).every(([key, value]) =>
    name(key) && (content(value) || typeof value === 'boolean' || Array.isArray(value) && value.length <= 50 && value.every(short)));
}
const clockTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
function calendarDate(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const instant = new Date(v + 'T00:00:00Z');
  return Number.isFinite(instant.getTime()) && instant.toISOString().slice(0, 10) === v;
}
/** Apply the definition registered for this revision before persisting or delivering callback values. */
export function validateFeishuCardAnswers(card: FeishuCard, action: string, fields: FeishuCardFields): boolean {
  const button = card.actions?.find(a => a.name === action);
  if (!button || !namedValues(fields)) return false;
  const form = button.form && card.forms?.find(f => f.name === button.form);
  if (!form) return !button.form && Object.keys(fields).length === 0;
  if (Object.keys(fields).some(key => !form.fields.some(f => f.name === key))) return false;
  return form.fields.every(f => {
    const value = fields[f.name];
    if (value === undefined || value === '' || Array.isArray(value) && !value.length) return !f.required;
    switch (f.type) {
      case 'checkbox': return typeof value === 'boolean';
      case 'select': return f.options!.some(o => o.value === value);
      case 'multiSelect': return Array.isArray(value) && unique(value) && value.every(v => f.options!.some(o => o.value === v));
      case 'person': return short(value);
      case 'people': return Array.isArray(value) && unique(value) && value.every(short);
      case 'date': return calendarDate(value);
      case 'time': return typeof value === 'string' && clockTime.test(value);
      case 'datetime': return typeof value === 'string' && value.length === 16 && /[T ]/.test(value[10]!) &&
        calendarDate(value.slice(0, 10)) && clockTime.test(value.slice(11));
      default: return content(value);
    }
  });
}

export function validateFeishuCardFrame(type: string, p: Obj): string | null {
  if (!short(p.requestId) || !short(p.cardId) || !positive(p.revision)) return type + ': invalid card reference';
  let valid = false;
  switch (type) {
    case 'feishu.card.request':
      if (!short(p.operationId)) break;
      if (p.op === 'create') valid = p.revision === 1 && positive(p.expiresAt) && isFeishuCard(p.card) &&
        (p.streaming === undefined || typeof p.streaming === 'boolean') && (p.audience === undefined || validAudience(p.audience));
      if (p.op === 'update') valid = isFeishuCard(p.card);
      if (p.op === 'stream' || p.op === 'close') valid = content(p.text);
      break;
    case 'feishu.card.result':
      valid = short(p.operationId) && typeof p.ok === 'boolean' && (p.ok ? p.error === undefined : short(p.error));
      break;
    case 'feishu.card.submit':
      valid = [p.bindingId, p.scopeId, p.actorOpenId, p.submissionId].every(short) && name(p.action) && namedValues(p.fields);
      break;
    case 'feishu.card.receipt':
      valid = short(p.submissionId) && ((p.status === 'accepted' && p.reason === undefined) ||
        (p.status === 'rejected' && ['expired', 'revoked', 'invalid', 'target-gone'].includes(String(p.reason))));
      break;
  }
  return valid ? null : type + ': invalid payload';
}
