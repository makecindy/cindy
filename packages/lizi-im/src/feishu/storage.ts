import { randomUUID } from 'node:crypto';
import { isFeishuMessageId } from './codec.js';
import { getHost, getLog, getScope, scopeSlot } from './moduleScope.js';
import type { BotCredentials, FeishuService } from './internal-types.js';

const KEY_APP_ID = 'feishu_bot_app_id';
const KEY_APP_SECRET = 'feishu_bot_app_secret';
const KEY_CARD_BINDING = 'feishu_bot_card_binding';
const KEY_TOPIC_ROOTS = 'feishu_bot_topic_roots';
const KEY_SERVICE = 'feishu_bot_service';
const KEY_OWNER_OPEN_ID = 'feishu_bot_owner_open_id';
const KEY_LIFECYCLE_ANNOUNCEMENT = 'feishu_bot_lifecycle_announcement';

function K(base: string): string {
  return `${getScope().secretKeyPrefix}${base}`;
}

function maskTail(s: string | null | undefined, tail = 4): string {
  if (!s) return '<null>';
  if (s.length <= tail) return `***(len=${s.length})`;
  return `***${s.slice(-tail)}(len=${s.length})`;
}

export function readAppIdentity() {
  const secrets = getHost().secrets;
  const appId = secrets.read(K(KEY_APP_ID));
  const service = secrets.read(K(KEY_SERVICE));
  if (!appId) return undefined;
  if (service === null) return { appId, service: 'feishu' as const };
  return service === 'feishu' || service === 'lark' ? { appId, service } : undefined;
}

export function readCredentials(): BotCredentials | null {
  const secrets = getHost().secrets;
  const appId = secrets.read(K(KEY_APP_ID));
  const appSecret = secrets.read(K(KEY_APP_SECRET));
  if (!appId || !appSecret) return null;
  return {
    appId,
    appSecret,
    service: normalizeService(secrets.read(K(KEY_SERVICE))),
  };
}

export function writeCredentials(creds: BotCredentials): boolean {
  const log = getLog();
  const secrets = getHost().secrets;
  if (!secrets.isAvailable()) {
    log.warn('[feishu/storage] secrets unavailable; refuse to write');
    return false;
  }
  const previous = {
    appId: secrets.read(K(KEY_APP_ID)),
    appSecret: secrets.read(K(KEY_APP_SECRET)),
    service: secrets.read(K(KEY_SERVICE)),
  };
  if (
    !secrets.write(K(KEY_SERVICE), creds.service) ||
    !secrets.write(K(KEY_APP_ID), creds.appId) ||
    !secrets.write(K(KEY_APP_SECRET), creds.appSecret)
  ) {
    restoreSecret(K(KEY_SERVICE), previous.service);
    restoreSecret(K(KEY_APP_ID), previous.appId);
    restoreSecret(K(KEY_APP_SECRET), previous.appSecret);
    return false;
  }
  if (previous.appId !== creds.appId || normalizeService(previous.service) !== creds.service) {
    clearCardBinding();
    const record = { binding: null, roots: {}, legacyBefore: 0 };
    if (getScope().scheduledTopicUpgrade && !writeTopicRoots(record))
      log.warn('[feishu/storage] topic lookup could not be initialized');
  }
  log.info(
    `[feishu/storage] wrote credentials service=${creds.service} appId=${maskTail(creds.appId)} appSecret=${maskTail(creds.appSecret)}`,
  );
  return true;
}

export function cardBindingGeneration(create: boolean): string | null {
  const current = getHost().secrets.read(K(KEY_CARD_BINDING));
  if (current || !create) return current;
  return createCardBinding();
}

function createCardBinding(): string | null {
  const id = randomUUID();
  return getHost().secrets.write(K(KEY_CARD_BINDING), id) ? id : null;
}

type TopicRoots = {
  binding: string | null;
  legacyBefore?: number;
  roots: Record<string, string | { replyTo: string } | { unavailable: true } | null>;
};

const bindingSlot = Symbol('feishu.ownerBinding');
const bindingState = () => scopeSlot(bindingSlot, () => ({ revision: 0 }));

export function ownerBindingRevision(): number {
  return bindingState().revision;
}

const topicRootsSlot = Symbol('feishu.topicRoots');
const lastTopicRoots = () => scopeSlot(topicRootsSlot, (): { record?: TopicRoots } => ({}));

function clearCardBinding(): void {
  bindingState().revision++;
  getHost().secrets.remove(K(KEY_CARD_BINDING));
  delete lastTopicRoots().record;
}

function readTopicSecret(key: string): string | null {
  const secrets = getHost().secrets;
  const result = secrets.readResult?.(key);
  if (result?.kind === 'error') throw new Error('FEISHU_TOPIC_STORAGE_UNAVAILABLE');
  return result ? (result.kind === 'value' ? result.value : null) : secrets.read(key);
}

function readTopicRoots(): TopicRoots | undefined {
  const raw = readTopicSecret(K(KEY_TOPIC_ROOTS));
  if (raw === null) {
    delete lastTopicRoots().record;
    return;
  }
  const record = JSON.parse(raw);
  if ((typeof record?.binding !== 'string' && record?.binding !== null) ||
      !record.roots || typeof record.roots !== 'object' || Array.isArray(record.roots))
    throw new Error('FEISHU_TOPIC_STORAGE_INVALID');
  lastTopicRoots().record = record;
  return record;
}

function writeTopicRoots(record: TopicRoots): boolean {
  if (!getHost().secrets.write(K(KEY_TOPIC_ROOTS), JSON.stringify(record))) return false;
  lastTopicRoots().record = record;
  return true;
}

export function initializeTopicRoots(): void {
  if (!getScope().host?.secrets) return;
  try {
    const record = readTopicRoots();
    if (record?.legacyBefore !== undefined) return;
    if (!writeTopicRoots({ binding: null, roots: {}, ...record, legacyBefore: Date.now() }))
      throw new Error('FEISHU_TOPIC_STORAGE_UNAVAILABLE');
  } catch {
    getLog().warn('[feishu/storage] topic lookup could not be initialized');
  }
}

function saveTopicRoot(existing: TopicRoots | undefined, binding: string, lane: string, rootId: string): void {
  const roots = existing?.binding === binding ? existing.roots : {};
  if (roots[lane] === rootId) return;
  if (!writeTopicRoots({ ...existing, binding, roots: { ...roots, [lane]: rootId } }))
    throw new Error('FEISHU_TOPIC_STORAGE_UNAVAILABLE');
}

export function hasKnownDirectTopic(lane: string, rootId: string): boolean {
  return lastTopicRoots().record?.roots[lane] === rootId;
}

export function resolveDirectTopic(lane: string, rootId: string, initial: boolean): 'root' | 'native' | 'unavailable' {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const record = readTopicRoots();
      const current = readTopicSecret(K(KEY_CARD_BINDING));
      if (!initial) {
        if (!current || record?.binding !== current) {
          delete lastTopicRoots().record;
          return 'native';
        }
        return record.roots[lane] === rootId ? 'root' : 'native';
      }
      const binding = current ?? createCardBinding();
      if (!binding) throw new Error('FEISHU_TOPIC_STORAGE_UNAVAILABLE');
      saveTopicRoot(record, binding, lane, rootId);
      return 'root';
    } catch {
      getLog().warn('[feishu/storage] direct topic route unavailable');
    }
  }
  return 'unavailable';
}

export function rememberTopicRoot(lane: string, rootId: string): void {
  if (!getScope().host?.secrets || !isFeishuMessageId(rootId)) return;
  try {
    const existing = readTopicRoots();
    const binding = cardBindingGeneration(true);
    if (binding) saveTopicRoot(existing, binding, lane, rootId);
  } catch {
    getLog().warn('[feishu/storage] topic root could not be saved');
  }
}

export function readTopicAnchor(lane: string): { id: string; isRoot: boolean } | null | undefined {
  if (!getScope().host?.secrets) return;
  try {
    const record = readTopicRoots();
    const anchor = record && record.binding === cardBindingGeneration(false) ? record.roots[lane] : undefined;
    if (isFeishuMessageId(anchor)) return { id: anchor, isRoot: true };
    if (anchor && typeof anchor === 'object') {
      if ('unavailable' in anchor && anchor.unavailable === true) return null;
      if ('replyTo' in anchor && isFeishuMessageId(anchor.replyTo)) return { id: anchor.replyTo, isRoot: false };
    }
  } catch {
    return undefined;
  }
}

export function legacyTopicLookupBinding(lane: string, createdAt: number): string | undefined {
  if (!getScope().host?.secrets) return;
  try {
    const record = readTopicRoots();
    if (!record?.legacyBefore || createdAt >= record.legacyBefore) return;
    const binding = cardBindingGeneration(true);
    if (binding && (record.binding !== binding || record.roots[lane] == null)) return binding;
  } catch {
    return undefined;
  }
}

export function completeLegacyTopicLookup(lane: string, binding: string, replyTo?: string): boolean {
  try {
    const record = readTopicRoots();
    if (!record || cardBindingGeneration(false) !== binding) return false;
    const roots = record.binding === binding ? record.roots : {};
    if (roots[lane] != null) return Boolean(readTopicAnchor(lane));
    const result = replyTo ? { replyTo } : { unavailable: true } as const;
    return writeTopicRoots({ ...record, binding, roots: { ...roots, [lane]: result } });
  } catch {
    return false;
  }
}

export function clearAll(): void {
  const secrets = getHost().secrets;
  clearCardBinding();
  secrets.remove(K(KEY_TOPIC_ROOTS));
  secrets.remove(K(KEY_APP_ID));
  secrets.remove(K(KEY_APP_SECRET));
  secrets.remove(K(KEY_SERVICE));
  secrets.remove(K(KEY_OWNER_OPEN_ID));
}

export function readAppId(): string | null {
  return getHost().secrets.read(K(KEY_APP_ID));
}

export function readOwnerOpenId(): string | null {
  return getHost().secrets.read(K(KEY_OWNER_OPEN_ID));
}

export function writeOwnerOpenId(openId: string): boolean {
  const log = getLog();
  const secrets = getHost().secrets;
  if (!secrets.isAvailable()) {
    log.warn('[feishu/storage] secrets unavailable; refuse to write owner');
    return false;
  }
  if (secrets.read(K(KEY_OWNER_OPEN_ID)) !== openId) clearCardBinding();
  const ok = secrets.write(K(KEY_OWNER_OPEN_ID), openId);
  if (ok) log.info(`[feishu/storage] wrote owner ...${openId.slice(-8)}`);
  return ok;
}

export function clearOwnerOpenId(): void {
  clearCardBinding();
  getHost().secrets.remove(K(KEY_OWNER_OPEN_ID));
}

export function readLifecycleAnnouncement(): boolean {
  const raw = getHost().secrets.read(K(KEY_LIFECYCLE_ANNOUNCEMENT));
  return raw !== 'false';
}

export function writeLifecycleAnnouncement(enabled: boolean): boolean {
  const secrets = getHost().secrets;
  return secrets.isAvailable() && secrets.write(K(KEY_LIFECYCLE_ANNOUNCEMENT), String(enabled));
}

function normalizeService(value: string | null): FeishuService {
  return value === 'lark' ? 'lark' : 'feishu';
}

function restoreSecret(key: string, value: string | null): void {
  const secrets = getHost().secrets;
  if (value === null) {
    secrets.remove(key);
    return;
  }
  secrets.write(key, value);
}
