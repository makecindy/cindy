import type { DomesticImScope } from './im/domesticImOwnershipCore.js';
import { ipcMain, net } from 'electron';
import { createHmac, randomBytes } from 'node:crypto';
import { OverrideSettingsError, type OverrideSettingsCommitOptions } from './maker-host/override-settings-file.js';

import {
  captureImAccountGeneration,
  ImAccountScopeClosedError,
  isImAccountGenerationCurrent,
  runInImAccountGeneration,
} from './im/accountBoundary';
import { ownerScopedImSecrets, removeOwnerScopedImSecretStrict } from './im/ownerScopedStorage';
import { createLogger } from './logger';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer';
import { registerCloudDomainCall } from './host-settings/managementCalls.js';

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

export interface WecomGroupNotificationState {
  configured: boolean;
  enabled: boolean;
  maskedKey?: string;
}

export interface WecomGroupNotificationPublisher {
  publishMarkdown(markdown: string): Promise<void>;
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;
type SecretStore = Pick<typeof ownerScopedImSecrets, 'read' | 'write' | 'remove'> & Partial<Pick<typeof ownerScopedImSecrets, 'readResult'>>;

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

function parseTestMessage(raw: unknown): string {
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

export class WecomGroupNotificationService implements WecomGroupNotificationPublisher {
  private publishTail: Promise<void> = Promise.resolve();
  private configGeneration = 0;

  constructor(
    private readonly fetchImpl: FetchLike = (input, init) => net.fetch(input, init),
    private readonly secrets: SecretStore = ownerScopedImSecrets,
  ) {}

  private readPreferenceSecret(name: string): string | null {
    if (!this.secrets.readResult) return this.secrets.read(name);
    const result = this.secrets.readResult(name);
    if (result.kind === 'error') throw new OverrideSettingsError('UNREADABLE');
    return result.kind === 'value' ? result.value : null;
  }

  private enabledSnapshot(webhook: string | null, override: string | null) {
    if (!webhook) return { status: 'unavailable' as const, revision: null };
    try { parseWebhookUrl(webhook); } catch { return { status: 'unreadable' as const, revision: null }; }
    if (override !== null && override !== 'true' && override !== 'false') return { status: 'unreadable' as const, revision: null };
    return { status: 'ready' as const,
      revision: createHmac('sha256', preferenceRevisionKey).update(JSON.stringify([this.configGeneration, webhook, override])).digest('base64url'),
      value: { enabled: override !== 'false' }, defaults: { enabled: true }, customizedKeys: override === null ? [] : ['enabled'], isCustomized: override !== null };
  }

  inspectEnabledPreference() {
    if (captureImAccountGeneration() === null) return { status: 'unavailable' as const, revision: null };
    try { return this.enabledSnapshot(this.readPreferenceSecret(WEBHOOK_SECRET_NAME), this.readPreferenceSecret(ENABLED_SETTING_NAME)); }
    catch { return { status: 'unreadable' as const, revision: null }; }
  }

  commitEnabledPreference(value: boolean | null, options: OverrideSettingsCommitOptions) {
    const owner = captureImAccountGeneration();
    if (owner === null) throw new ImAccountScopeClosedError();
    options.assertCurrent?.();
    const webhook = this.readPreferenceSecret(WEBHOOK_SECRET_NAME);
    const before = this.enabledSnapshot(webhook, this.readPreferenceSecret(ENABLED_SETTING_NAME));
    if (before.status !== 'ready') throw new OverrideSettingsError('UNREADABLE');
    if (before.revision !== options.expectedRevision) throw new OverrideSettingsError('CONFLICT');
    options.assertCurrent?.();
    if (!isImAccountGenerationCurrent(owner)) throw new ImAccountScopeClosedError();
    if (value === null) { this.configGeneration += 1;
      if (this.secrets === ownerScopedImSecrets) removeOwnerScopedImSecretStrict(ENABLED_SETTING_NAME);
      else this.secrets.remove(ENABLED_SETTING_NAME);
    }
    else this.setEnabled(value);
    return this.enabledSnapshot(webhook, value === null ? null : String(value)) as ReturnType<typeof this.enabledSnapshot> & { status: 'ready' };
  }

  getState(): WecomGroupNotificationState {
    const stored = this.secrets.read(WEBHOOK_SECRET_NAME);
    if (!stored) return { configured: false, enabled: false };
    try {
      return {
        configured: true,
        enabled: this.secrets.read(ENABLED_SETTING_NAME) !== 'false',
        maskedKey: maskWebhookKey(parseWebhookUrl(stored)),
      };
    } catch {
      log.warn('stored webhook URL is invalid; treating it as unconfigured');
      return { configured: false, enabled: false };
    }
  }

  setEnabled(enabled: boolean, scope?: DomesticImScope): WecomGroupNotificationState {
    this.configGeneration += 1;
    const state = this.getState();
    if (!state.configured) throw new Error('WECOM_GROUP_WEBHOOK_NOT_CONFIGURED');
    scope?.assertCurrent();
    if (!this.secrets.write(ENABLED_SETTING_NAME, String(enabled))) {
      throw new Error('WECOM_GROUP_ENABLED_SAVE_FAILED');
    }
    return { ...state, enabled };
  }

  async saveAndTest(
    rawUrl: string,
    testMessage: string,
    isAccountCurrent: () => boolean = () => true,
    scope?: DomesticImScope,
  ): Promise<WecomGroupNotificationState> {
    const url = parseWebhookUrl(rawUrl);
    const message = parseTestMessage(testMessage);
    scope?.assertCurrent();
    const configGeneration = (this.configGeneration += 1);
    await this.enqueue(() => {
      scope?.assertCurrent();
      if (!isAccountCurrent()) throw new ImAccountScopeClosedError();
      if (configGeneration !== this.configGeneration) {
        throw new Error('WECOM_GROUP_CONFIG_CHANGED');
      }
      return this.send(url, message);
    });
    scope?.assertCurrent();
    if (!isAccountCurrent()) {
      throw new ImAccountScopeClosedError();
    }
    if (configGeneration !== this.configGeneration) {
      throw new Error('WECOM_GROUP_CONFIG_CHANGED');
    }
    const previousUrl = this.secrets.read(WEBHOOK_SECRET_NAME);
    const previousEnabled = this.secrets.read(ENABLED_SETTING_NAME);
    scope?.assertCurrent();
    const saved =
      this.secrets.write(WEBHOOK_SECRET_NAME, url.toString()) &&
      this.writeEnabledAfterTest(scope);
    if (!saved) {
      scope?.assertCurrent();
      this.restoreValue(WEBHOOK_SECRET_NAME, previousUrl);
      scope?.assertCurrent();
      this.restoreValue(ENABLED_SETTING_NAME, previousEnabled);
      throw new Error('WECOM_GROUP_WEBHOOK_SAVE_FAILED');
    }
    return { configured: true, enabled: true, maskedKey: maskWebhookKey(url) };
  }

  private writeEnabledAfterTest(scope?: DomesticImScope): boolean {
    scope?.assertCurrent();
    return this.secrets.write(ENABLED_SETTING_NAME, 'true');
  }

  async test(testMessage: string, isAccountCurrent: () => boolean = () => true, scope?: DomesticImScope): Promise<void> {
    const url = this.requireStoredUrl();
    const message = parseTestMessage(testMessage);
    const configGeneration = this.configGeneration;
    await this.enqueue(() => {
      scope?.assertCurrent();
      if (!isAccountCurrent()) throw new ImAccountScopeClosedError();
      if (configGeneration !== this.configGeneration) {
        throw new Error('WECOM_GROUP_CONFIG_CHANGED');
      }
      return this.send(url, message);
    });
  }

  clear(scope?: DomesticImScope): WecomGroupNotificationState {
    scope?.assertCurrent();
    this.configGeneration += 1;
    this.secrets.remove(WEBHOOK_SECRET_NAME);
    scope?.assertCurrent();
    this.secrets.remove(ENABLED_SETTING_NAME);
    return { configured: false, enabled: false };
  }

  async publishMarkdown(markdown: string): Promise<void> {
    if (!this.getState().enabled) {
      throw new Error('WECOM_GROUP_NOTIFICATIONS_DISABLED');
    }
    const accountGeneration = captureImAccountGeneration();
    if (accountGeneration === null) throw new ImAccountScopeClosedError();
    return this.enqueue(async () => {
      const chunks = splitUtf8(markdown.trim() || 'Cindy 通知');
      for (const chunk of chunks) {
        if (!isImAccountGenerationCurrent(accountGeneration)) {
          throw new ImAccountScopeClosedError();
        }
        if (!this.getState().enabled) {
          throw new Error('WECOM_GROUP_NOTIFICATIONS_DISABLED');
        }
        await this.send(this.requireStoredUrl(), chunk);
      }
    });
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const queued = this.publishTail
      .catch(() => {
      })
      .then(operation);
    this.publishTail = queued;
    return queued;
  }

  private requireStoredUrl(): URL {
    const stored = this.secrets.read(WEBHOOK_SECRET_NAME);
    if (!stored) throw new Error('WECOM_GROUP_WEBHOOK_NOT_CONFIGURED');
    return parseWebhookUrl(stored);
  }

  private restoreValue(name: string, previous: string | null): void {
    if (previous === null) this.secrets.remove(name);
    else this.secrets.write(name, previous);
  }

  private async send(url: URL, markdown: string): Promise<void> {
    const response = await this.fetchImpl(url.toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ msgtype: 'markdown', markdown: { content: markdown } }),
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status >= 300 && response.status < 400) {
      throw new Error('WECOM_GROUP_REDIRECT_REJECTED');
    }

    const responseText = await readResponseText(response);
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

export const wecomGroupNotificationService = new WecomGroupNotificationService();

export function initWecomGroupNotificationIpc(): void {
  const runAccountScoped = <T>(
    operation: (accountGeneration: number) => T | Promise<T>,
  ): Promise<T> => {
    const accountGeneration = captureImAccountGeneration();
    if (accountGeneration === null) {
      return Promise.reject(new ImAccountScopeClosedError());
    }
    return runInImAccountGeneration(accountGeneration, async () => operation(accountGeneration));
  };

  const handlers: Record<string, (...args: unknown[]) => unknown> = {
    'wecomGroupNotification:get-state': () => wecomGroupNotificationService.getState(),
    'wecomGroupNotification:save-and-test': async (webhookUrl, testMessage) => {
      if (typeof webhookUrl !== 'string') throw new TypeError('webhookUrl must be a string');
      const accountGeneration = captureImAccountGeneration();
      if (accountGeneration === null) throw new ImAccountScopeClosedError();
      return runInImAccountGeneration(accountGeneration, () =>
        wecomGroupNotificationService.saveAndTest(webhookUrl, parseTestMessage(testMessage), () =>
          isImAccountGenerationCurrent(accountGeneration),
        ),
      );
    },
    'wecomGroupNotification:test': async (testMessage) =>
      runAccountScoped(async (accountGeneration) => {
        await wecomGroupNotificationService.test(parseTestMessage(testMessage), () =>
          isImAccountGenerationCurrent(accountGeneration),
        );
        return { ok: true as const };
      }),
    'wecomGroupNotification:set-enabled': (enabled) => {
      if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean');
      return runAccountScoped(() => wecomGroupNotificationService.setEnabled(enabled));
    },
    'wecomGroupNotification:clear': () =>
      runAccountScoped(() => wecomGroupNotificationService.clear()),
  };
  for (const [channel, handler] of Object.entries(handlers)) {
    registerCloudDomainCall(channel, handler);
    ipcMain.handle(channel, (event, ...args) => {
      assertTrustedAppRendererEvent(event);
      return handler(...args);
    });
  }
}

export const __testing = {
  parseWebhookUrl,
  parseTestMessage,
  splitUtf8,
};
