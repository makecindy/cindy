import type { DomesticImScope } from './im/domesticImOwnershipCore.js';
import type { IMHost } from '@cindy/im';
import { createHmac, randomBytes } from 'node:crypto';
import { OverrideSettingsError, type OverrideSettingsCommitOptions } from './maker-host/override-settings-file.js';

import {
  captureImAccountGeneration,
  ImAccountScopeClosedError,
  isImAccountGenerationCurrent,
} from './im/accountBoundary';
import { createLogger } from './logger';

const log = createLogger('wecom-group-notification');
const WEBHOOK_SECRET_NAME = 'wecom-group-webhook-url';
const ENABLED_SETTING_NAME = 'wecom-group-notification-enabled';
const WEBHOOK_HOST = 'qyapi.weixin.qq.com';
const WEBHOOK_PATH = '/cgi-bin/webhook/send';
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 16 * 1024;
const MAX_MARKDOWN_BYTES = 4_000;
const TEST_MESSAGE_INVALID = 'WECOM_GROUP_TEST_MESSAGE_INVALID';
const preferenceRevisionKey = randomBytes(32);

export interface NotificationAccount {
  capture(): number | null;
  isCurrent(token: number): boolean;
  track<T>(operation: Promise<T>): Promise<T>;
  drain(): Promise<void>;
  revision?(): string;
  withConfigLock?<T>(commit: () => T): T;
}

const desktopAccount = {
  capture: captureImAccountGeneration,
  isCurrent: isImAccountGenerationCurrent,
};

export type NotificationGuard = Pick<DomesticImScope, 'assertCurrent' | 'assertDelivery' | 'signal'> & {
  beforeDispatch?: () => Promise<void>;
};

interface WebhookBinding {
  webhook: string | null;
  override: string | null;
  staged: boolean;
}

export interface WecomGroupNotificationState {
  configured: boolean;
  enabled: boolean;
  maskedKey?: string;
}

export interface WecomGroupNotificationPublisher {
  publishMarkdown(markdown: string): Promise<void>;
}

export type FetchLike = (input: string, init: RequestInit, beforeDispatch?: () => void) => Promise<Response>;
export type SecretStore = Pick<IMHost['secrets'], 'read' | 'write' | 'remove'> & Partial<Pick<IMHost['secrets'], 'readResult' | 'removeConfirmed'>>;

function parseWebhookUrl(raw: string): URL {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2_048) {
    throw new Error('WECOM_GROUP_WEBHOOK_INVALID');
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('WECOM_GROUP_WEBHOOK_INVALID');
  }

  const queryNames = [...url.searchParams.keys()];
  const key = url.searchParams.get('key');
  if (
    url.protocol !== 'https:' ||
    url.hostname !== WEBHOOK_HOST ||
    url.port !== '' ||
    url.pathname !== WEBHOOK_PATH ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== '' ||
    queryNames.length !== 1 ||
    queryNames[0] !== 'key' ||
    !key ||
    key.length > 256
  ) {
    throw new Error('WECOM_GROUP_WEBHOOK_INVALID');
  }
  return url;
}

function maskWebhookKey(url: URL): string {
  const key = url.searchParams.get('key') ?? '';
  return key.length <= 4 ? '••••' : `••••${key.slice(-4)}`;
}

function splitUtf8(text: string, maxBytes = MAX_MARKDOWN_BYTES): string[] {
  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;

  for (const char of text) {
    const bytes = Buffer.byteLength(char, 'utf8');
    if (current && currentBytes + bytes > maxBytes) {
      chunks.push(current);
      current = '';
      currentBytes = 0;
    }
    current += char;
    currentBytes += bytes;
  }
  if (current) chunks.push(current);
  return chunks;
}

export function parseTestMessage(raw: unknown): string {
  if (typeof raw !== 'string') throw new TypeError('testMessage must be a string');
  const message = raw.trim();
  if (!message || Buffer.byteLength(message, 'utf8') > MAX_MARKDOWN_BYTES) {
    throw new Error(TEST_MESSAGE_INVALID);
  }
  return message;
}

async function readResponseText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';

  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        throw new Error('WECOM_GROUP_RESPONSE_TOO_LARGE');
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(parts).toString('utf8');
}

export class WecomGroupNotificationCore implements WecomGroupNotificationPublisher {
  private publishTail: Promise<void> = Promise.resolve();
  private configGeneration = 0;

  constructor(
    private readonly fetchImpl: FetchLike,
    private readonly secrets: SecretStore,
    private readonly removeStrict?: (name: string) => void,
    private readonly account?: NotificationAccount,
  ) {}

  private get boundary() { return this.account ?? desktopAccount; }

  async drain() {
    await this.publishTail.catch(() => {});
    await this.account?.drain();
  }

  private readPreferenceSecret(name: string): string | null {
    if (!this.secrets.readResult) return this.secrets.read(name);
    const result = this.secrets.readResult(name);
    if (result.kind === 'error') throw new OverrideSettingsError('UNREADABLE');
    return result.kind === 'value' ? result.value : null;
  }

  private binding(): WebhookBinding {
    const revision = this.account?.revision?.();
    const result = this.readBinding();
    if (revision !== this.account?.revision?.()) throw new OverrideSettingsError('CONFLICT');
    return result;
  }

  private readBinding(): WebhookBinding {
    const stored = this.readPreferenceSecret(WEBHOOK_SECRET_NAME);
    const marker = this.readPreferenceSecret(ENABLED_SETTING_NAME);
    if (marker !== null && marker !== 'true' && marker !== 'false') throw new OverrideSettingsError('UNREADABLE');
    if (!stored?.startsWith('{')) return { webhook: stored, override: marker, staged: false };
    let record: Record<string, unknown> | null;
    try { record = JSON.parse(stored); }
    catch { throw new OverrideSettingsError('UNREADABLE'); }
    if (record?.version !== 1 || typeof record.next !== 'string' ||
        (record.previous !== null && typeof record.previous !== 'string') ||
        (record.marker !== null && record.marker !== 'false')) throw new OverrideSettingsError('UNREADABLE');
    if (marker === 'true') return { webhook: record.next, override: marker, staged: true };
    if (marker !== record.marker) throw new OverrideSettingsError('UNREADABLE');
    return { webhook: record.previous, override: marker, staged: true };
  }

  private settleBinding(binding: WebhookBinding, check: () => void) {
    if (!binding.staged) return;
    check();
    if (!binding.webhook || !this.secrets.write(WEBHOOK_SECRET_NAME, binding.webhook))
      throw new Error('WECOM_GROUP_WEBHOOK_SAVE_FAILED');
  }

  private removeSecret(name: string) {
    if (this.secrets.removeConfirmed) {
      if (!this.secrets.removeConfirmed(name)) throw new Error('WECOM_GROUP_WEBHOOK_REMOVE_FAILED');
    } else {
      if (this.removeStrict) this.removeStrict(name);
      else this.secrets.remove(name);
      if (this.readPreferenceSecret(name) !== null) throw new Error('WECOM_GROUP_WEBHOOK_REMOVE_FAILED');
    }
  }

  private enabledSnapshot(webhook: string | null, override: string | null) {
    if (!webhook) return { status: 'unavailable' as const, revision: null };
    try { parseWebhookUrl(webhook); } catch { return { status: 'unreadable' as const, revision: null }; }
    if (override !== null && override !== 'true' && override !== 'false') return { status: 'unreadable' as const, revision: null };
    const fields = [this.configGeneration, webhook, override];
    if (this.account?.revision) fields.push(this.account.revision());
    return { status: 'ready' as const,
      revision: createHmac('sha256', preferenceRevisionKey).update(JSON.stringify(fields)).digest('base64url'),
      value: { enabled: override !== 'false' }, defaults: { enabled: true }, customizedKeys: override === null ? [] : ['enabled'], isCustomized: override !== null };
  }

  inspectEnabledPreference() {
    if (this.boundary.capture() === null) return { status: 'unavailable' as const, revision: null };
    try {
      const { webhook, override } = this.binding();
      return this.enabledSnapshot(webhook, override);
    } catch { return { status: 'unreadable' as const, revision: null }; }
  }

  commitEnabledPreference(value: boolean | null, options: OverrideSettingsCommitOptions) {
    const owner = this.boundary.capture();
    if (owner === null) throw new ImAccountScopeClosedError();
    options.assertCurrent?.();
    const binding = this.binding();
    const { webhook, override } = binding;
    const before = this.enabledSnapshot(webhook, override);
    if (before.status !== 'ready') throw new OverrideSettingsError('UNREADABLE');
    if (before.revision !== options.expectedRevision) throw new OverrideSettingsError('CONFLICT');
    const check = () => {
      options.assertCurrent?.();
      if (!this.boundary.isCurrent(owner)) throw new ImAccountScopeClosedError();
    };
    check();
    this.configGeneration++;
    this.settleBinding(binding, check);
    check();
    if (value === null) this.removeSecret(ENABLED_SETTING_NAME);
    else if (!this.secrets.write(ENABLED_SETTING_NAME, String(value))) throw new Error('WECOM_GROUP_ENABLED_SAVE_FAILED');
    return this.enabledSnapshot(webhook, value === null ? null : String(value)) as ReturnType<typeof this.enabledSnapshot> & { status: 'ready' };
  }

  readState(): WecomGroupNotificationState {
    if (!this.secrets.readResult) throw new OverrideSettingsError('UNREADABLE');
    return this.projectState();
  }

  private projectState(): WecomGroupNotificationState {
    const { webhook, override } = this.binding();
    if (webhook === null) return { configured: false, enabled: false };
    return { configured: true, enabled: override !== 'false', maskedKey: maskWebhookKey(parseWebhookUrl(webhook)) };
  }

  getState(): WecomGroupNotificationState {
    if (this.account) return this.readState();
    try {
      return this.projectState();
    } catch {
      log.warn('stored webhook URL is invalid; treating it as unconfigured');
      return { configured: false, enabled: false };
    }
  }

  setEnabled(enabled: boolean, scope?: NotificationGuard): WecomGroupNotificationState {
    this.configGeneration += 1;
    const binding = this.binding();
    if (!binding.webhook) throw new Error('WECOM_GROUP_WEBHOOK_NOT_CONFIGURED');
    const maskedKey = maskWebhookKey(parseWebhookUrl(binding.webhook));
    this.settleBinding(binding, () => scope?.assertCurrent());
    scope?.assertCurrent();
    if (!this.secrets.write(ENABLED_SETTING_NAME, String(enabled))) {
      throw new Error('WECOM_GROUP_ENABLED_SAVE_FAILED');
    }
    return { configured: true, enabled, maskedKey };
  }

  async saveAndTest(
    rawUrl: string,
    testMessage: string,
    isAccountCurrent: () => boolean = () => true,
    scope?: NotificationGuard,
  ): Promise<WecomGroupNotificationState> {
    const url = parseWebhookUrl(rawUrl);
    const message = parseTestMessage(testMessage);
    scope?.assertCurrent();
    const configGeneration = (this.configGeneration += 1);
    const check = () => {
      scope?.assertCurrent();
      if (!isAccountCurrent()) throw new ImAccountScopeClosedError();
      if (configGeneration !== this.configGeneration) throw new Error('WECOM_GROUP_CONFIG_CHANGED');
    };
    await this.enqueue(() => {
      check();
      return this.send(url, message, scope, check);
    });
    const commit = () => this.commitBinding(url, check);
    return this.account?.withConfigLock ? this.account.withConfigLock(commit) : commit();
  }

  private commitBinding(url: URL, check: () => void): WecomGroupNotificationState {
    check();
    const { webhook: previous, override: marker } = this.binding();
    const next = url.toString();
    const value = marker === 'true' ? next : JSON.stringify({ version: 1, previous, marker, next });
    check();
    if (!this.secrets.write(WEBHOOK_SECRET_NAME, value)) throw new Error('WECOM_GROUP_WEBHOOK_SAVE_FAILED');
    if (marker !== 'true') {
      check();
      if (!this.secrets.write(ENABLED_SETTING_NAME, 'true')) throw new Error('WECOM_GROUP_WEBHOOK_SAVE_FAILED');
    }
    return { configured: true, enabled: true, maskedKey: maskWebhookKey(url) };
  }

  async test(testMessage: string, isAccountCurrent: () => boolean = () => true, scope?: NotificationGuard): Promise<void> {
    const url = this.requireStoredUrl();
    const message = parseTestMessage(testMessage);
    const configGeneration = this.configGeneration;
    const check = () => {
      scope?.assertCurrent();
      if (!isAccountCurrent()) throw new ImAccountScopeClosedError();
      if (configGeneration !== this.configGeneration) throw new Error('WECOM_GROUP_CONFIG_CHANGED');
    };
    await this.enqueue(() => {
      check();
      return this.send(url, message, scope, check);
    });
  }

  clear(scope?: NotificationGuard): WecomGroupNotificationState {
    scope?.assertCurrent();
    this.configGeneration += 1;
    this.removeSecret(WEBHOOK_SECRET_NAME);
    scope?.assertCurrent();
    this.removeSecret(ENABLED_SETTING_NAME);
    return { configured: false, enabled: false };
  }

  async publishMarkdown(markdown: string, scope?: NotificationGuard): Promise<void> {
    if (this.account && !scope) throw new Error('Missing IM write admission');
    scope?.assertCurrent();
    const generation = this.configGeneration;
    if (!this.getState().enabled) {
      throw new Error('WECOM_GROUP_NOTIFICATIONS_DISABLED');
    }
    const accountGeneration = this.boundary.capture();
    if (accountGeneration === null) throw new ImAccountScopeClosedError();
    const check = () => {
      scope?.assertCurrent();
      if (!this.boundary.isCurrent(accountGeneration)) throw new ImAccountScopeClosedError();
      if (scope && generation !== this.configGeneration) throw new Error('WECOM_GROUP_CONFIG_CHANGED');
    };
    return this.enqueue(async () => {
      let dispatched = false;
      for (const chunk of splitUtf8(markdown.trim() || 'Cindy 通知')) {
        check();
        if (!this.getState().enabled) throw new Error('WECOM_GROUP_NOTIFICATIONS_DISABLED');
        const url = this.requireStoredUrl();
        if (!dispatched && scope?.beforeDispatch) {
          await scope.beforeDispatch();
          dispatched = true;
          check();
        }
        await this.send(url, chunk, scope, check);
      }
    });
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const queued = this.publishTail
      .catch(() => {
      })
      .then(operation);
    this.publishTail = queued;
    return this.account ? this.account.track(queued) : queued;
  }

  private requireStoredUrl(): URL {
    const { webhook: stored } = this.binding();
    if (!stored) throw new Error('WECOM_GROUP_WEBHOOK_NOT_CONFIGURED');
    return parseWebhookUrl(stored);
  }

  private async send(url: URL, markdown: string, scope: NotificationGuard | undefined, check: () => void): Promise<void> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const init: RequestInit = {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ msgtype: 'markdown', markdown: { content: markdown } }),
      redirect: 'manual',
      signal: scope ? AbortSignal.any([timeout, scope.signal]) : timeout,
    };
    check();
    const response = scope ? await this.fetchImpl(url.toString(), init, check) : await this.fetchImpl(url.toString(), init);
    if (response.status >= 300 && response.status < 400) {
      throw new Error('WECOM_GROUP_REDIRECT_REJECTED');
    }

    const responseText = await readResponseText(response);
    if (scope) (scope.assertDelivery ?? scope.assertCurrent).call(scope);
    let result: { errcode?: unknown; errmsg?: unknown } = {};
    try {
      result = JSON.parse(responseText) as typeof result;
    } catch {
      throw new Error('WECOM_GROUP_RESPONSE_INVALID');
    }
    if (!response.ok || result.errcode !== 0) {
      const code = typeof result.errcode === 'number' ? result.errcode : response.status;
      throw new Error(`WECOM_GROUP_SEND_FAILED:${code}`);
    }
  }
}

export const __testing = {
  parseWebhookUrl,
  parseTestMessage,
  splitUtf8,
};
