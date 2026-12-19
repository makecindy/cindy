import assert from 'node:assert/strict';
import test from 'node:test';
import { checkHostIpcValue, findHostIpcEntry, HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';

function contract(channel: string, valid: object, ...invalid: unknown[]) {
  const entry = findHostIpcEntry(channel);
  assert.ok(entry, channel);
  const check = (value: unknown) => checkHostIpcValue(entry.result, value, channel);
  assert.equal(check(valid), null, channel);
  for (const bad of [{}, { ...valid, unexpected: true }, ...invalid]) {
    assert.notEqual(check(bad), null, channel + ' accepted ' + JSON.stringify(bad));
  }
}

test('personal IM receipts distinguish redacted status, save errors and clear acknowledgement', () => {
  const telegram = { status: { kind: 'idle', appId: null, code: null }, botUsername: null, ownerUserId: null };
  const discord = { status: { kind: 'connected', appId: '42' }, lifecycleAnnouncement: false, ownerUserId: null };
  const error = { kind: 'error', reason: 'unavailable' };
  for (const op of ['disconnect', 'set-config', 'set-online']) {
    contract('telegramBot:' + op, telegram, { ...telegram, status: { kind: 'idle' } }, { ...telegram, ownerUserId: undefined });
  }
  for (const op of ['disconnect', 'set-config', 'reconnect']) {
    contract('discordBot:' + op, discord, { ...discord, status: { kind: 'error' } }, { ...discord, lifecycleAnnouncement: true });
  }
  contract('telegramBot:set-config', { ...telegram, saveTimedOut: true,
    saveErrorStatus: { kind: 'error', appId: null, code: 'network' } }, { ...telegram, saveErrorStatus: error });
  contract('discordBot:set-config', { ...discord, status: error, saveErrorStatus: error }, { ...discord, saveErrorStatus: {} });
  contract('feishuBot:clear', { ok: true }, { ok: false });
});

test('official settings validate the manager view down to each binding and preserve workspace aliases', () => {
  const lane = { enabled: false, status: 'disabled', url: '', lastError: null, available: false,
    capabilityPending: false, binding: null, defaultWorkspace: null };
  const hook = { enabled: false, status: 'disabled', url: '', lastError: null, lifecycleAnnouncement: false,
    workspaces: { project: '/project' }, binding: null, bindings: [], pendingBind: null, serverMultiTeam: false,
    telegram: lane, feishu: lane, discord: lane, x: lane, wecom: lane, dingtalk: lane };
  const withoutWecom = Object.fromEntries(Object.entries(hook).filter(([key]) => key !== 'wecom'));
  const withoutDingtalk = Object.fromEntries(Object.entries(hook).filter(([key]) => key !== 'dingtalk'));
  const codeOnly = { provider: 'wecom', state: 'pending', attemptId: 'attempt', bindingId: null, principalId: null,
    principalName: null, scopeId: null, scopeName: null, connectUrl: null, bindCode: 'ABCD-EFGH', expiresAt: 1,
    reason: null, remediationUrl: null, actions: ['cancel'] };
  for (const { channel } of HOST_IPC_FAMILIES['wave4-im-settings']) {
    if (channel.startsWith('maker:hook-control:')) {
      contract(channel, { hook }, { hook: null }, { hook: { ...hook, workspaces: { project: 7 } } },
        { hook: { ...hook, feishu: { ...lane, bindings: [{ state: 'pending' }] } } }, { hook: withoutWecom },
        { hook: { ...hook, wecom: { ...lane, binding: { provider: 'wecom', state: 'pending' } } } });
      contract(channel, { hook: { ...hook, wecom: { ...lane, enabled: true, binding: codeOnly } } },
        { hook: { ...hook, wecom: { ...lane, binding: { ...codeOnly, provider: 'wechat' } } } });
      contract(channel, { hook: { ...hook, dingtalk: { ...lane, enabled: true, binding: { ...codeOnly, provider: 'dingtalk' } } } },
        { hook: withoutDingtalk },
        { hook: { ...hook, dingtalk: { ...lane, binding: { ...codeOnly, provider: 'dingding' } } } });
    }
  }
});

test('provider import distinguishes missing sources and incomplete local edits from accepted previews', () => {
  const source = { source: 'codex', issue: 'missing' };
  const item = { importId: 'draft', source: 'codex', name: 'test', endpoints: [
    { agent: 'codex', baseUrl: '', hasCredential: false },
  ] };
  contract('maker:provider:import:local-scan', { items: [item], sources: [source] }, { items: [], sources: [{}] });
  contract('maker:provider:import:local-edit', item, { ...item, endpoints: [{ ...item.endpoints[0], apiKey: 'unexpected' }] });
  const preview = { importId: 'draft', kind: 'custom', name: 'test', authMethod: 'oauth', action: 'create',
    providerId: 'test', runtimes: [], updateTargets: [], oauth: { flow: 'device-code', authorizeHost: 'auth', tokenHost: 'token' } };
  contract('maker:provider:import:preview', preview, { ...preview, updateTargets: [{ id: 'test' }] });
  contract('maker:provider:import:cancel', { ok: true }, { ok: false });
});

test('provider probes keep cancellation, partial listings, protocol attempts and failure receipts', () => {
  const model = { id: 'm', name: 'test', discoveredMetadata: { nativeApi: null, defaultEffort: null },
    discoveredCost: { tiers: [{ inputTokensAbove: 1 }] } };
  const catalog = { ok: true, models: [model] };
  const detection = { candidates: [], reason: 'insufficient_evidence' };
  contract('maker:provider:detect', detection, { ...detection, catalog: { ok: true, models: [{}] } });
  contract('maker:provider:detect', { ...detection, catalog }, { ...detection, reason: 'unknown' });
  contract('maker:provider:models-fetch', { ...catalog, complete: false, listingReceipt: 'receipt' },
    { ok: true, models: [{ ...model, discoveredCost: { tiers: [{}] } }] });
  contract('maker:provider:models-fetch', { ok: false, code: 'TIMEOUT' }, { ok: false, status: '500' });
  const cancelled = { ok: false, decision: 'cancelled', latencyMs: 0 };
  const attempt = { baseUrl: 'local', wireProtocol: 'openai-chat', decision: 'blocked', status: 403 };
  contract('maker:provider:test-connection', cancelled, { ok: false });
  contract('maker:provider:test-connection', { ...cancelled, attempts: [attempt] }, { ...cancelled, selected: attempt });
  const admissionRejected = { ok: false, code: 'PROVIDER_CLIENT_ADMISSION_REJECTED', latencyMs: 12 };
  contract('maker:provider:test-connection', admissionRejected,
    { ...admissionRejected, code: 'PROVIDER_CLIENT_ADMISSION_REJECTED_OTHER' });
  contract('maker:provider:models-auto-refresh', { ok: true }, { ok: false });
  contract('maker:provider:models-refresh', { ok: true, providerId: 'xd' }, { ok: true });
  const failure = { kind: 'network', at: 'time' };
  contract('maker:provider:models-rediscover', { ok: true }, { ok: false }, { ok: true, failure });
  contract('maker:provider:models-rediscover', { ok: false, failure }, { ok: false, failure: { ...failure, detail: 'private' } });
  const rotate = { state: 'failed', errorCode: 'offline', source: null, endpoint: null, accountTier: null };
  contract('model-access:rotate', rotate, { ...rotate, endpoint: undefined });
});

test('draft results preserve arbitrary document nodes but reject malformed attachments and tombstones', () => {
  const attachment = { id: 'a', name: 'one', mimeType: 'text/plain', size: 1, ext: 'txt', category: 'text', addedAt: 1 };
  const record = { sessionKey: 's', text: '', attachments: [attachment], revision: 2, updatedAt: 1,
    richDoc: { content: [{ type: 'paragraph', attrs: { custom: true } }] } };
  const list = { drafts: [record], revision: 2 };
  contract('maker:composer-draft:list', list, { ...list, clearedBySessionKey: { s: null } },
    { ...list, drafts: [{ ...record, attachments: [{ ...attachment, extra: true }] }] });
  const clear = { applied: false, draft: null, revision: 2 };
  contract('maker:composer-draft:mutate', clear, { ...clear, draft: undefined });
  contract('maker:composer-draft:mutate', { ...clear, applied: true, draft: { ...record, richDoc: null }, attachment },
    { ...clear, attachment: { ...attachment, category: 'other' } });
});
